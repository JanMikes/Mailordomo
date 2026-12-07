import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import addressparser from 'nodemailer/lib/addressparser';
import { detectMimeType } from 'nodemailer/lib/mime-funcs/mime-types';
import { config, defaultProfileId, findMailbox, findProfile, primaryMailbox } from './config.ts';
import { emitChange } from './events.ts';

export type Status = 'draft' | 'queued' | 'sending' | 'sent' | 'failed' | 'discarded';
export const STATUSES: Status[] = ['draft', 'queued', 'sending', 'sent', 'failed', 'discarded'];

export interface MailEvent {
  at: string;
  type: string;
  detail?: string;
}

/** The message a reply answers: threading headers plus a snapshot of it for the quote. */
export interface ReplyRef {
  /** Message-ID of the original → In-Reply-To. */
  messageId: string;
  /** → References: the original's chain plus its Message-ID. */
  references: string[];
  /** Original sender, formatted, for the "On …, Name <addr> wrote:" line. */
  from: string;
  /** Original Date header (ISO). */
  date: string;
  subject: string;
  /** Where the original was when the draft was made: mailbox id (none = the primary one), e.g. "INBOX" 12. */
  mailbox?: string;
  folder?: string;
  uid?: number;
  /** Quote the original below the signature, as Apple Mail does by default. */
  quote: boolean;
  /** The original's text, and its sanitized HTML body, for the quote. */
  text: string;
  html: string;
}

/** Another message a reply answers too: one mail for several of the same person's messages. */
export interface CoveredMessage {
  messageId: string;
  /** Where it was when it was added: mailbox id (none = the primary one), folder and UID. */
  mailbox?: string;
  folder?: string;
  uid?: number;
  from?: string;
  subject: string;
  date?: string;
}

/** A file sent with the mail. The bytes are in `data/attachments/<mail id>/<id>`, copied when it was attached. */
export interface Attachment {
  /** Random, names the file on disk (never the user's filename). */
  id: string;
  filename: string;
  type: string;
  size: number;
}

/** An attachment being added: already decoded, not stored yet. */
export interface NewAttachment {
  filename: string;
  type?: string;
  content: Buffer;
}

/** Above this in total the UI and the CLI warn; many servers refuse messages of 10–25 MB. */
export const ATTACHMENTS_WARN_BYTES = 10 * 1024 * 1024;
/** Hard limit for all attachments of one mail (base64 makes the message about a third bigger). */
export const ATTACHMENTS_MAX_BYTES = 25 * 1024 * 1024;

/** A quick reply's Claude session (src/quickreply.ts), so the draft can be changed by continuing it. */
export interface QuickReplySession {
  session: string;
  /** Where the session ran: the profile's repo, so `claude --resume` from there lists it. */
  cwd: string;
  /** The model and effort it last ran with (QUICK_REPLY_PRESETS id). */
  preset: string;
}

export interface Mail {
  id: number;
  status: Status;
  /** Id of the mailbox it's sent from (identity, SMTP, signature, Sent folder). None = the primary one (mails from before there were several). */
  mailbox?: string;
  /** The profile it belongs to (signature, sending rules). Mails from before profiles get their mailbox's default one when loaded. */
  profile?: string;
  /** Signature name resolved when the draft was made (preview == sent); null = none; none set (old mails) = resolved at build. */
  signature?: string | null;
  tag?: string;
  /** Internal note for the owner (who, why, what to check). Shown in the UI, never sent. */
  context?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  replyTo?: string;
  subject: string;
  body: string;
  attachments?: Attachment[];
  /** Set when this mail is a reply; it is then threaded to the original. */
  reply?: ReplyRef;
  /** Other messages this reply answers too (set by the server from `covers`): flagged ↩ and archived with the conversation once sent. */
  covers?: CoveredMessage[];
  /** Result of setting \Answered on the original after sending. */
  answeredFlag?: { status: 'ok' | 'failed'; folder?: string; error?: string };
  /** Archive the conversation once this reply is sent: the owner's "Archive conversation" tick when approving. */
  archive?: boolean;
  /** Also archive every other inbox message from the recipient once sent: the owner's second tick when approving. */
  archiveSender?: boolean;
  /** Result of that: how many messages went to the archive folder. */
  archived?: { status: 'ok' | 'failed'; messages?: number; error?: string };
  createdAt: string;
  updatedAt: string;
  approvedAt?: string;
  sentAt?: string;
  attempts: number;
  nextAttemptAt?: string;
  messageId?: string;
  lastError?: string;
  smtp?: { response?: string; accepted: string[]; rejected: string[]; warnings: string[] };
  /**
   * The copy in the Sent folder. `retryable`: the failure happened before the server got the copy (a failed connect), so
   * storing it again can't duplicate it. A mailbox whose server files sent mail itself (Gmail, `appendSent` off):
   * `checking` until the copy is found there, then `ok` with `byServer`; `skipped` = sent before that check existed.
   */
  sentFolder?: { status: 'pending' | 'checking' | 'ok' | 'failed' | 'skipped'; folder?: string; error?: string; retryable?: boolean; byServer?: boolean };
  /** Steps after sending that failed (Sent copy, \Answered, archive) are tried again in the background: tries so far, and when the next one runs. */
  afterSend?: { tries: number; retryAt?: string };
  /** Made or changed by a quick reply: its Claude session. */
  quickReply?: QuickReplySession;
  events: MailEvent[];
}

export interface MailInput {
  /** The mailbox to send from: its id or address (the API's `from`). */
  mailbox?: string;
  /** Profile id. The server checks that `mailbox` is one the profile sends from. */
  profile?: string;
  /** Signature name, or null for none. */
  signature?: string | null;
  to?: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  replyTo?: string | null;
  subject?: string;
  body?: string;
  tag?: string | null;
  context?: string | null;
  /** Internal: filled by the server from `inReplyTo`, never accepted from the API directly. */
  reply?: ReplyRef;
  /** Internal: resolved by the server from the API's `covers` (refs or Message-IDs); [] removes them. */
  covers?: CoveredMessage[];
  /** Turn quoting of the original on or off (replies only). */
  quote?: boolean;
  /** Files to add (after `detach`, so "detach x.pdf, attach x.pdf" replaces it). */
  attach?: NewAttachment[];
  /** Attachments to remove: id, filename or 1-based position. */
  detach?: (string | number)[];
}

export class ValidationError extends Error {}

/** Normalizes "a@example.com, Name <c@example.com>" or arrays thereof into formatted, validated addresses. */
export function parseAddresses(input: string | string[] | undefined, field: string): string[] {
  if (input === undefined) return [];
  const raw = Array.isArray(input) ? input.join(', ') : input;
  if (raw.trim() === '') return [];
  return addressparser(raw, { flatten: true }).map((entry) => {
    const address = entry.address?.trim() ?? '';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      throw new ValidationError(`Invalid ${field} address: "${entry.name || address || raw}"`);
    }
    return entry.name ? `"${entry.name.replaceAll('"', '')}" <${address}>` : address;
  });
}

export const bareAddress = (formatted: string): string => formatted.match(/<([^>]+)>$/)?.[1] ?? formatted;

const now = () => new Date().toISOString();

export const totalSize = (mail: Pick<Mail, 'attachments'>) => (mail.attachments ?? []).reduce((n, a) => n + a.size, 0);

export const formatSize = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.ceil(n / 1024))} KB`);

/** Where an attachment's bytes are. */
export const attachmentFile = (mailId: number, attachmentId: string, dataDir = config.dataDir) =>
  path.join(dataDir, 'attachments', String(mailId).padStart(6, '0'), path.basename(attachmentId));

/** Types detectMimeType doesn't know (iPhone photos). */
const EXTRA_TYPES: Record<string, string> = { heic: 'image/heic', heif: 'image/heif' };

/** A safe display name: no directories or control characters. */
function cleanFilename(raw: unknown): string {
  const name = path.basename(String(raw ?? '').replaceAll('\\', '/')).replace(/[\u0000-\u001f\u007f"]/g, '').trim();
  if (!name || name === '.' || name === '..') throw new ValidationError('Every attachment needs a filename');
  if (name.length > 200) throw new ValidationError(`Attachment filename is too long: "${name.slice(0, 40)}…"`);
  return name;
}

function attachmentType(filename: string, given?: string): string {
  if (given && /^[\w.+-]+\/[\w.+-]+$/.test(given)) return given.toLowerCase();
  const ext = path.extname(filename).slice(1).toLowerCase();
  return EXTRA_TYPES[ext] ?? detectMimeType(filename);
}

export class Store {
  private mails = new Map<number, Mail>();
  private nextId = 1;
  private readonly mailDir: string;
  private readonly auditFile: string;
  private readonly dataDir: string;

  constructor(dataDir = config.dataDir) {
    this.dataDir = dataDir;
    this.mailDir = path.join(dataDir, 'mails');
    this.auditFile = path.join(dataDir, 'audit.jsonl');
    fs.mkdirSync(this.mailDir, { recursive: true });
    this.load();
  }

  private load() {
    for (const file of fs.readdirSync(this.mailDir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const mail = JSON.parse(fs.readFileSync(path.join(this.mailDir, file), 'utf8')) as Mail;
        // From before profiles: its mailbox's default profile (saved with the next record()).
        mail.profile ??= defaultProfileId(mail.mailbox);
        this.mails.set(mail.id, mail);
        this.nextId = Math.max(this.nextId, mail.id + 1);
      } catch (err) {
        console.error(`Skipping unreadable mail file ${file}:`, err);
      }
    }
  }

  private file(id: number, ext: string) {
    return path.join(this.mailDir, `${String(id).padStart(6, '0')}.${ext}`);
  }

  private persist(mail: Mail) {
    const target = this.file(mail.id, 'json');
    const tmp = `${target}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(mail, null, 2));
    fs.renameSync(tmp, target);
  }

  /** Records an event on the mail and in the global append-only audit log, then saves the mail. */
  record(mail: Mail, type: string, detail?: string) {
    const event: MailEvent = { at: now(), type, ...(detail ? { detail } : {}) };
    mail.events.push(event);
    mail.updatedAt = event.at;
    this.persist(mail);
    fs.appendFileSync(this.auditFile, JSON.stringify({ ...event, id: mail.id, status: mail.status, subject: mail.subject }) + '\n');
    emitChange();
  }

  saveEml(id: number, raw: Buffer) {
    fs.writeFileSync(this.file(id, 'eml'), raw);
  }

  readEml(id: number): Buffer | undefined {
    const file = this.file(id, 'eml');
    return fs.existsSync(file) ? fs.readFileSync(file) : undefined;
  }

  get(id: number): Mail | undefined {
    return this.mails.get(id);
  }

  all(): Mail[] {
    return [...this.mails.values()].sort((a, b) => a.id - b.id);
  }

  /** Throws a ValidationError when the input would not make a complete mail. */
  validate(input: MailInput) {
    const mail = blankMail(0);
    applyInput(mail, input);
    validateComplete(mail);
  }

  create(input: MailInput, source?: string): Mail {
    const mail = blankMail(this.nextId);
    const files = new Map<string, Buffer>();
    applyInput(mail, input, files);
    validateComplete(mail);
    this.nextId++;
    this.writeAttachments(mail, files);
    this.mails.set(mail.id, mail);
    this.record(mail, 'created', source);
    return mail;
  }

  update(mail: Mail, input: MailInput): string[] {
    // Validate on a copy so a rejected update leaves the mail untouched.
    const next = structuredClone(mail);
    const files = new Map<string, Buffer>();
    const changed = applyInput(next, input, files);
    validateComplete(next);
    this.writeAttachments(next, files);
    const kept = new Set((next.attachments ?? []).map((a) => a.id));
    const removed = (mail.attachments ?? []).filter((a) => !kept.has(a.id));
    Object.assign(mail, next);
    if (!mail.attachments?.length) delete mail.attachments;
    // The mail is saved by the caller's record(); a crash before that leaves only an orphaned file.
    for (const a of removed) fs.rmSync(this.attachmentPath(mail.id, a), { force: true });
    return changed;
  }

  attachmentPath(mailId: number, attachment: Pick<Attachment, 'id'>): string {
    return attachmentFile(mailId, attachment.id, this.dataDir);
  }

  readAttachment(mail: Mail, attachment: Attachment): Buffer {
    return fs.readFileSync(this.attachmentPath(mail.id, attachment));
  }

  /** Copies new attachments in place before the mail that lists them is saved. */
  private writeAttachments(mail: Mail, files: Map<string, Buffer>) {
    for (const [id, content] of files) {
      const file = this.attachmentPath(mail.id, { id });
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, content);
      fs.renameSync(`${file}.tmp`, file);
    }
  }
}

function blankMail(id: number): Mail {
  // The server always sets mailbox and profile; these defaults are for mails made without it (tests).
  return { id, status: 'draft', mailbox: primaryMailbox().id, profile: defaultProfileId(primaryMailbox().id), to: [], cc: [], bcc: [], subject: '', body: '', createdAt: now(), updatedAt: now(), attempts: 0, events: [] };
}

/** `files` collects the bytes of added attachments by id, for the store to write once the input is valid. */
function applyInput(mail: Mail, input: MailInput, files = new Map<string, Buffer>()): string[] {
  const changed: string[] = [];
  const set = <K extends keyof Mail>(key: K, value: Mail[K]) => {
    if (JSON.stringify(mail[key]) !== JSON.stringify(value)) changed.push(key);
    mail[key] = value;
  };
  if (input.mailbox !== undefined) {
    const mailbox = findMailbox(String(input.mailbox));
    const senders = config.mailboxes.filter((m) => m.send).map((m) => `${m.id} <${m.from.address}>`).join(', ');
    if (!mailbox) throw new ValidationError(`Unknown mailbox "${String(input.mailbox)}" for "from" (have: ${senders})`);
    if (!mailbox.send) throw new ValidationError(`Mailbox ${mailbox.id} is read-only: nothing is sent from it (have: ${senders})`);
    set('mailbox', mailbox.id);
  }
  if (input.profile !== undefined) {
    if (!findProfile(String(input.profile))) throw new ValidationError(`Unknown profile "${String(input.profile)}" (have: ${config.profiles.map((p) => p.id).join(', ')})`);
    set('profile', String(input.profile));
  }
  if (input.signature !== undefined) {
    if (input.signature !== null && !config.signatures[String(input.signature)]) {
      throw new ValidationError(`Unknown signature "${String(input.signature)}" (have: ${Object.keys(config.signatures).join(', ') || 'none'}; or "none")`);
    }
    set('signature', input.signature === null ? null : String(input.signature));
  }
  if (input.to !== undefined) set('to', parseAddresses(input.to, 'to'));
  if (input.cc !== undefined) set('cc', parseAddresses(input.cc, 'cc'));
  if (input.bcc !== undefined) set('bcc', parseAddresses(input.bcc, 'bcc'));
  if (input.replyTo !== undefined) set('replyTo', input.replyTo ? parseAddresses(input.replyTo, 'reply-to')[0] : undefined);
  if (input.subject !== undefined) set('subject', String(input.subject).replace(/\s*\n\s*/g, ' ').trim());
  if (input.body !== undefined) set('body', normalizeBody(String(input.body)));
  if (input.tag !== undefined) set('tag', input.tag ? String(input.tag).trim() : undefined);
  if (input.context !== undefined) set('context', normalizeBody(String(input.context ?? '')) || undefined);
  if (input.reply !== undefined) set('reply', input.reply);
  if (input.covers !== undefined) {
    if (input.covers.length && !mail.reply) throw new ValidationError('"covers" only applies to replies: it names other messages the reply answers too');
    set('covers', input.covers.length ? input.covers : undefined);
  }
  if (input.quote !== undefined) {
    if (!mail.reply) throw new ValidationError('"quote" only applies to replies');
    if (mail.reply.quote !== Boolean(input.quote)) {
      mail.reply = { ...mail.reply, quote: Boolean(input.quote) };
      changed.push('quote');
    }
  }
  if (input.detach?.length || input.attach?.length) {
    const before = mail.attachments ?? [];
    const list = [...before];
    const removed: string[] = [];
    for (const ref of input.detach ?? []) {
      const a = findAttachment(before, ref);
      if (list.includes(a)) {
        list.splice(list.indexOf(a), 1);
        removed.push(a.filename);
      }
    }
    const added: string[] = [];
    for (const item of input.attach ?? []) {
      const filename = cleanFilename(item.filename);
      if (!Buffer.isBuffer(item.content) || item.content.length === 0) throw new ValidationError(`Attachment "${filename}" is empty`);
      if (list.some((a) => a.filename.toLowerCase() === filename.toLowerCase())) {
        throw new ValidationError(`"${filename}" is already attached (detach it first to replace it, or rename the file)`);
      }
      const id = randomUUID();
      list.push({ id, filename, type: attachmentType(filename, item.type), size: item.content.length });
      files.set(id, item.content);
      added.push(filename);
    }
    const total = list.reduce((n, a) => n + a.size, 0);
    if (total > ATTACHMENTS_MAX_BYTES) throw new ValidationError(`Attachments total ${formatSize(total)}, over the ${formatSize(ATTACHMENTS_MAX_BYTES)} limit. Send a link instead.`);
    mail.attachments = list.length ? list : undefined;
    if (added.length || removed.length) changed.push(`attachments (${[...added.map((f) => `+${f}`), ...removed.map((f) => `−${f}`)].join(', ')})`);
  }
  return changed;
}

/** By id, filename (case-insensitive) or 1-based position. */
function findAttachment(list: Attachment[], ref: string | number): Attachment {
  const key = String(ref).trim();
  const match =
    list.find((a) => a.id === key) ??
    list.filter((a) => a.filename.toLowerCase() === key.toLowerCase())[0] ??
    (/^\d+$/.test(key) ? list[Number(key) - 1] : undefined);
  if (!match) {
    const have = list.map((a, i) => `${i + 1}. ${a.filename}`).join(', ');
    throw new ValidationError(`No attachment "${key}" to detach (${have ? `have: ${have}` : 'the mail has none'})`);
  }
  return match;
}

function normalizeBody(body: string): string {
  return body.replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '');
}

function validateComplete(mail: Mail) {
  if (mail.to.length === 0) throw new ValidationError('At least one "to" recipient is required');
  if (!mail.subject) throw new ValidationError('Subject is required');
  if (!mail.body) throw new ValidationError('Body is required');
}
