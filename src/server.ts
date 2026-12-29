import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { serve } from '@hono/node-server';
import { streamSSE } from 'hono/streaming';
import { canSend, cantSendReason, config, defaultProfileId, effectiveProfile, findMailbox, findProfile, mailboxOf, ownAddresses, primaryMailbox, sendingMailbox, type ProfileConfig } from './config.ts';
import { QUICK_REPLY_PRESETS } from './configload.ts';
import { bareAddress, candidateProfiles, newDraftRoute, readContext, repoPaths, ProfileError, replySendingMailbox, resolveSignature, Router, SendFromError, sendFromProblem } from './profiles.ts';
import { buildMessage, newMessageId, renderPreview, renderText, signatureImageOrigins } from './compose.ts';
import { changes, emitChange } from './events.ts';
import { FollowUps, parseFollowUpId, stateOf, type FollowUp, type FollowUpInput } from './followups.ts';
import { InboxWatcher, type Archived } from './inbox.ts';
import { appendToInbox, closeConnections, formAuthor, getAttachment, getCachedThread, getMessage, getThread, getThreads, indexStats, listFolders, listMessages, MailboxError, refFor, type MessageSummary } from './mailbox.ts';
import { mailIndex } from './mailindex.ts';
import { messageCache } from './msgcache.ts';
import { notify, notifyNewDraft } from './notify.ts';
import { isAddress, People, personOf } from './people.ts';
import { Queue } from './queue.ts';
import { prepareReply } from './reply.ts';
import { queuedReports } from './reportoutbox.ts';
import { buildReport, parseReport, parseReportId, Reports, type Report } from './reports.ts';
import { ATTACHMENTS_WARN_BYTES, formatSize, STATUSES, Store, totalSize, ValidationError, type CoveredMessage, type Mail, type MailInput, type NewAttachment, type ReplyRef, type Status } from './store.ts';
import { checkConnections } from './transport.ts';
import { Triage } from './triage.ts';
import { PRIORITIES, type Priority } from './classify.ts';
import { answeredBy, bareAddresses, describe as describeOverlap, goneOut, overlapsOf, type Existing, type Overlap } from './duplicates.ts';
import { fillScoped, Scope, scopeOverview, type ScopedMessage } from './scope.ts';
import { Search } from './search.ts';
import { Backup, DEFAULT_BACKUP_DIR, ICLOUD_DRIVE } from './backup.ts';
import { sessionRef, Work, WORK_STATUSES, type SessionRef, type WorkMessage, type WorkRecord, type WorkStatus } from './work.ts';
import { QuickReplies, QuickReplyError, type QuickMessage, type QuickOriginal } from './quickreply.ts';

class HttpError extends Error {
  readonly status: 400 | 403 | 404 | 409;
  /** Extra fields for the JSON error body (e.g. the overlaps of a possible duplicate). */
  readonly details?: Record<string, unknown>;

  constructor(status: HttpError['status'], message: string, details?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const store = new Store();
const router = new Router({ world: config, dataDir: config.dataDir, mails: () => store.all() });
const queue = new Queue(store);
const inbox = new InboxWatcher(store);
const followUps = new FollowUps(store);
const people = new People({ store, inbox, followUps });
const work = new Work();
const reports = new Reports(config.dataDir);
inbox.reportFor = (m) => reports.info(m.messageId);
const search = new Search({ profileOf: (l) => scope.ofEntry(l.mailbox, l.entry) });
/** Stored mails' profiles by Message-ID (sent ones): their copies in Sent keep the mail's profile. */
let storedProfiles: Map<string, string> | undefined;
const storedProfile = (messageId: string) =>
  (storedProfiles ??= new Map(store.all().flatMap((m) => (m.messageId ? [[m.messageId, effectiveProfile(m)] as const] : [])))).get(messageId);
// Which profile a mailbox message is in, for every scoped view (scope.ts); only headers, no IMAP.
const scope = new Scope({
  mailboxOrder: () => config.mailboxes.map((m) => m.id),
  route: (m, mailbox) => router.profileOf(m, mailbox),
  override: (messageId) => router.routing().messages[messageId],
  candidates: (mailbox) => candidateProfiles(config, mailbox).map((p) => p.id),
  copies: (messageId) => mailIndex.find(messageId),
  scanned: (messageId) => inbox.find(messageId),
  storedProfile,
  own: ownAddresses,
  formAuthor,
  version: () => mailIndex.version,
});
// Sent mails' Message-IDs feed the thread rule of profileOf; routing overrides and mails change scopes.
changes.on('change', () => {
  router.invalidate();
  storedProfiles = undefined;
  scope.invalidate();
});
const triage = new Triage({ items: () => inbox.overview().items, polling: () => inbox.polling, noteOf: (address) => people.note(address)?.text });
// Every mailbox is polled once the replies have stopped going out for a while, not after each one
// (that cost a login per mailbox per reply; Seznam drops connections when there are too many).
let repollTimer: NodeJS.Timeout | undefined;
queue.onReplySent = () => {
  clearTimeout(repollTimer);
  repollTimer = setTimeout(() => void inbox.refresh({ all: true }), 30_000);
};
// How many messages went to the archive; a copy in each of several mailboxes counts once.
queue.archiveConversation = async (mail) => new Set((await inbox.archiveReplied(mail)).flatMap((g) => g.messageIds)).size;
queue.onSent = (mail) => {
  followUps.onMailSent(mail);
  work.onMailSent(mail);
};
inbox.onScan = (messages) => {
  // Read on the phone: read here too.
  for (const m of messages) {
    const report = m.seen && m.messageId ? reports.find(m.messageId) : undefined;
    if (report) reports.seen(report);
  }
  followUps.checkInbox(messages);
  // Only when every inbox was read: one that failed may show an old picture or none.
  if (!inbox.overview().errors.some((e) => !findMailbox(e.mailbox)?.problem)) {
    work.checkInbox(messages, openMail);
  }
  // In the background: the inbox shows at once, each message gets its priority when it's ready.
  triage.schedule();
};
inbox.triageFor = (i) => triage.view(i);
inbox.profileFor = (m) => scope.ofMessage(m);
people.profileOf = (l) => scope.ofEntry(l.mailbox, l.entry);
people.followUpProfileOf = (f) => followUpProfile(f);
followUps.profileOf = (f) => followUpProfile(f);
followUps.messageProfileOf = (m) => scope.ofMessage(m);
work.profileOf = (r) => workProfile(r);
inbox.workFor = (m) => work.forMessage(m, scope.ofMessage(m));
inbox.followUpsFor = (m) => followUps.forMessage(m, scope.ofMessage(m)).map((f) => ({ id: f.id, kind: f.kind, what: f.what, state: stateOf(f) }));
const app = new Hono();

const allowedHosts = [`127.0.0.1:${config.port}`, `localhost:${config.port}`];

// Bound to localhost only; these checks stop other websites (CSRF, DNS rebinding) from driving the API.
app.use('*', async (c, next) => {
  if (!allowedHosts.includes(c.req.header('host') ?? '')) return c.text('Forbidden host', 403);
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    const origin = c.req.header('origin');
    if (origin && !allowedHosts.some((h) => origin === `http://${h}`)) return c.json({ error: 'Forbidden origin' }, 403);
    if (!c.req.header('content-type')?.includes('application/json')) {
      return c.json({ error: 'Content-Type must be application/json' }, 415);
    }
  }
  await next();
});

app.onError((err, c) => {
  if (err instanceof HttpError) return c.json({ error: err.message, ...err.details }, err.status);
  if (err instanceof ValidationError) return c.json({ error: err.message }, 400);
  if (err instanceof SyntaxError) return c.json({ error: `Invalid JSON: ${err.message}` }, 400);
  if (err instanceof MailboxError) return c.json({ error: err.message }, 400);
  if (err instanceof SendFromError) return c.json({ error: err.message }, 409);
  if (err instanceof ProfileError) return c.json({ error: err.message }, 400);
  if (err instanceof QuickReplyError) return c.json({ error: err.message }, err.status);
  console.error(err);
  return c.json({ error: err.message }, 500);
});

/** The mail of `:id`; with `?profile=`, a mail of another profile doesn't exist (404). */
const findMail = (c: Context): Mail => {
  const id = Number(c.req.param('id'));
  const mail = store.get(id);
  if (!mail) throw new HttpError(404, `Mail #${c.req.param('id')} not found`);
  const profile = scopeOf(c);
  if (profile && mailProfile(mail) !== profile.id) throw new HttpError(404, `Mail #${mail.id} is not in profile ${profile.id}`);
  return mail;
};

const requireStatus = (mail: Mail, allowed: Status[], action: string) => {
  if (!allowed.includes(mail.status)) {
    throw new HttpError(409, `Cannot ${action} #${mail.id}: it is ${mail.status} (allowed when ${allowed.join(' or ')})`);
  }
};

/** `?profile=<id>`: the profile a read is scoped to; none = every profile. An unknown one is a 400. */
function profileParam(raw: unknown): ProfileConfig | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const profile = typeof raw === 'string' ? findProfile(raw) : undefined;
  if (!profile) throw new ProfileError(`Unknown profile ${JSON.stringify(raw)} (have: ${config.profiles.map((p) => p.id).join(', ')})`);
  return profile;
}

const scopeOf = (c: Context) => profileParam(c.req.query('profile'));

/** A mail's profile for reads (one from before profiles, or with a profile no longer configured: its mailbox's default). */
const mailProfile = (m: Pick<Mail, 'profile' | 'mailbox'>): string => effectiveProfile(m);

const messageProfile = (m: ScopedMessage): string => scope.ofMessage(m);

/** A follow-up's profile: its mail's (it follows the mail), else the message's it was created on. */
function followUpProfile(f: FollowUp): string {
  const mail = f.mailId ? store.get(f.mailId) : undefined;
  if (mail) return mailProfile(mail);
  if (f.profile && findProfile(f.profile)) return f.profile;
  const mailbox = f.mailbox ?? primaryMailbox().id;
  return f.thread.anchor ? messageProfile({ messageId: f.thread.anchor, mailbox, subject: f.thread.subject }) : defaultProfileId(mailbox);
}

/** A mail that still waits to go out. */
const openMail = (id: number) => ['draft', 'queued', 'sending', 'failed'].includes(store.get(id)?.status ?? '');

/** A work record's profile: its mail's, else its message's (as it's routed now). */
function workProfile(r: WorkRecord): string | undefined {
  const mail = r.mailIds.map((id) => store.get(id)).find((m) => !!m);
  if (mail) return mailProfile(mail);
  const report = r.messageIds[0] ? reports.find(r.messageIds[0]) : undefined;
  if (report) return report.profile;
  return r.messageIds[0] && r.mailbox ? messageProfile({ messageId: r.messageIds[0], mailbox: r.mailbox, from: r.from, subject: r.subject }) : r.profile;
}

const mailWork = (mail: Mail) => work.forMail(mail, mailProfile(mail));

/** The Claude Code session a CLI call comes from (its headers); none for the UI or a plain terminal. */
const sessionOf = (c: Context): SessionRef | undefined => {
  try {
    return sessionRef(c.req.header('x-mailer-session'), decodeURIComponent(c.req.header('x-mailer-session-cwd') ?? ''));
  } catch {
    return undefined; // not URI-encoded
  }
};

/** 404 for a message outside the requested profile: in a scoped view it doesn't exist. */
const requireInScope = <T extends ScopedMessage & { ref?: string }>(m: T, profile: ProfileConfig | undefined): T => {
  if (profile && messageProfile(m) !== profile.id) throw new HttpError(404, `${m.messageId ?? m.ref ?? 'The message'} is not in profile ${profile.id}`);
  return m;
};

/**
 * `from` ("Name <address>") and `mailbox` (its id) of the mailbox a mail is sent from, and for a
 * reply the original's ref as it was when the draft was made ("support/inbox:7").
 */
const withFrom = <T extends { mailbox?: string; reply?: Pick<ReplyRef, 'mailbox' | 'folder' | 'uid'> }>(mail: T) => {
  const mb = mailboxOf(mail);
  const r = mail.reply;
  const reply = r && r.folder && r.uid ? { ...r, ref: refFor(r.mailbox ?? primaryMailbox().id, r.folder, r.uid) } : r;
  return { ...mail, mailbox: mb.id, from: `${mb.from.name} <${mb.from.address}>`, reply };
};

const lastWrote = (address: string) => people.lastWrote(address);

/** Mails as the duplicate check compares them: each with its effective profile. */
const comparable = (mails: Mail[]): Existing[] => mails.map((m) => ({ ...m, profile: mailProfile(m) }));

/**
 * Other mails that answer the same message (any profile: one message gets one answer) or go to the same
 * people (same profile only: another profile's mail to the same person is no duplicate). See
 * duplicates.ts; only for mails not sent yet.
 */
const overlapsFor = (mail: Mail, mails: Mail[] = store.all()): Overlap[] =>
  mail.status === 'sent' || mail.status === 'sending' || mail.status === 'discarded'
    ? []
    : overlapsOf(
        { id: mail.id, to: mail.to, cc: mail.cc, replyTo: mail.reply?.messageId, covers: mail.covers?.map((c) => c.messageId), profile: mailProfile(mail) },
        comparable(mails),
        lastWrote,
      );

/** `profile` as reads see it; a stored profile that is no longer configured is kept as `staleProfile`. */
const profileFields = (mail: Mail) => ({ profile: mailProfile(mail), ...(mail.profile && mail.profile !== mailProfile(mail) ? { staleProfile: mail.profile } : {}) });

/** A mail without its history and without the (possibly large) quoted original. */
const summary = ({ events: _events, ...mail }: Mail) =>
  withFrom({ ...(mail.reply ? { ...mail, reply: { ...mail.reply, text: undefined, html: undefined } } : mail), ...profileFields(mail as Mail), overlaps: overlapsFor(mail as Mail), work: mailWork(mail as Mail) });

const readJson = async <T>(c: Context): Promise<T> => {
  const text = await c.req.text();
  return (text ? JSON.parse(text) : {}) as T;
};

const MAIL_FIELDS = ['from', 'profile', 'signature', 'to', 'cc', 'bcc', 'replyTo', 'subject', 'body', 'tag', 'context', 'quote', 'attach'];

const inputFields = (raw: Record<string, unknown>, allowed = MAIL_FIELDS): MailInput => {
  const unknown = Object.keys(raw).filter((k) => !allowed.includes(k) && k !== 'id');
  if (unknown.length) throw new ValidationError(`Unknown field(s): ${unknown.join(', ')} (allowed: ${allowed.join(', ')})`);
  // `from` picks the mailbox to send from (its id or address); the display name comes with it.
  const { from, attach, detach, profile, signature, ...fields } = raw;
  const input = (from === undefined || from === null || from === '' ? fields : { ...fields, mailbox: String(from) }) as MailInput;
  if (profile !== undefined && profile !== null && profile !== '') {
    if (typeof profile !== 'string') throw new ValidationError('"profile" must be a profile id');
    input.profile = profile;
  }
  // `signature`: a name from config.json, or null / "none" for no signature.
  if (signature !== undefined) {
    if (signature !== null && typeof signature !== 'string') throw new ValidationError('"signature" must be a signature name, or null / "none" for none');
    input.signature = signature === null || signature === 'none' || signature === '' ? null : signature;
  }
  if (attach !== undefined && attach !== null) input.attach = attachInput(attach);
  if (detach !== undefined && detach !== null) {
    if (!Array.isArray(detach) || !detach.every((d) => typeof d === 'string' || typeof d === 'number')) {
      throw new ValidationError('"detach" must be an array of attachment ids, filenames or 1-based positions');
    }
    input.detach = detach;
  }
  return input;
};

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** `attach: [{filename, content: base64, type?}]`. Files are read by the CLI (or the UI); the server never opens a path. */
function attachInput(raw: unknown): NewAttachment[] {
  if (!Array.isArray(raw)) throw new ValidationError('"attach" must be an array of {filename, content (base64), type?}');
  return raw.map((item, i) => {
    if (typeof item === 'string') throw new ValidationError(`attach[${i}] is a string; pass {filename, content (base64)}. mailordomo --attach <path> reads the file for you`);
    if (!item || typeof item !== 'object') throw new ValidationError(`attach[${i}] must be {filename, content (base64), type?}`);
    const { filename, content, type, ...unknown } = item as Record<string, unknown>;
    if (Object.keys(unknown).length) throw new ValidationError(`attach[${i}]: unknown field(s) ${Object.keys(unknown).join(', ')} (allowed: filename, content, type)`);
    if (typeof content !== 'string' || !BASE64.test(content.replace(/\s+/g, ''))) throw new ValidationError(`attach[${i}] (${String(filename ?? '?')}): "content" must be base64`);
    return { filename: String(filename ?? ''), type: typeof type === 'string' ? type : undefined, content: Buffer.from(content, 'base64') };
  });
}

/** Said when a mail's attachments are big enough that a server may refuse it. */
const sizeNote = (mail: Mail): string[] => {
  const total = totalSize(mail);
  return total > ATTACHMENTS_WARN_BYTES ? [`attachments total ${formatSize(total)}; many servers refuse mails over 10–25 MB, so consider a link`] : [];
};

/** Said when a draft's mailbox can't send yet, so Claude passes it on to the owner. */
const mailboxNote = (input: MailInput): string[] => {
  const mb = input.mailbox ? findMailbox(input.mailbox) : undefined;
  return mb && !canSend(mb) ? [`mailbox ${mb.id} <${mb.from.address}> is ${cantSendReason(mb)}; the draft can't be approved until it is`] : [];
};

/** Mails (not discarded) that reply to the message with this Message-ID, or cover it. */
const repliesTo = (messageId: string | undefined) =>
  messageId ? store.all().filter((m) => m.status !== 'discarded' && answeredBy(m).includes(messageId)) : [];

/**
 * `covers` of a reply: other messages (refs or Message-IDs) it answers too, e.g. the same person's other
 * mails in the inbox. Each is looked up (the inbox view first, else the mailbox) and kept with where it
 * was, so it can be flagged ↩ and archived after sending. Notes say when one is from someone else.
 */
async function coversInput(raw: unknown, original: { messageId: string; person?: string; profile: string }): Promise<{ covers: CoveredMessage[]; notes: string[] }> {
  if (raw === undefined || raw === null) return { covers: [], notes: [] };
  const refs = Array.isArray(raw) ? raw : [raw];
  if (!refs.every((r) => typeof r === 'string' && r.trim())) throw new ValidationError('"covers" must be an array of refs or Message-IDs (other messages this reply answers too)');
  const covers: CoveredMessage[] = [];
  const notes: string[] = [];
  for (const ref of refs as string[]) {
    const m = inbox.find(ref) ?? (await getMessage(ref));
    if (!m.messageId) throw new ValidationError(`covers: ${ref} has no Message-ID, so it can't be tracked`);
    if (m.messageId === original.messageId) throw new ValidationError(`covers: ${ref} is the message this mail replies to`);
    if (covers.some((c) => c.messageId === m.messageId)) continue;
    const profile = messageProfile(m);
    if (profile !== original.profile) throw new ValidationError(`covers: ${ref} belongs to profile ${profile}; this reply is in ${original.profile}. A reply only answers messages of its own profile`);
    covers.push({ messageId: m.messageId, mailbox: m.mailbox, folder: m.folder, uid: m.uid, from: m.author ?? m.from, subject: m.subject, date: m.date });
    const who = personOf(m);
    if (original.person && who !== original.person) notes.push(`covers ${m.messageId}, which is from ${who ?? 'someone else'}, not ${original.person}`);
  }
  return { covers, notes };
}

/**
 * A new draft, possibly a reply: `inReplyTo` (a ref like "inbox:12" or a Message-ID) fills in
 * recipients, subject, threading headers and the quote; explicitly given fields win.
 */
interface DraftInput {
  input: MailInput;
  notes: string[];
  followUps: FollowUpInput[];
  resolves: FollowUp[];
  /** Created even though it may duplicate another mail (CLI --again). */
  allowDuplicate: boolean;
}

/** `followUps` of a new mail: what it promises or expects. Each starts when the mail is sent. */
function followUpInputs(raw: unknown): FollowUpInput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new ValidationError('"followUps" must be an array of {kind: "promise"|"expect", what, due, note?}');
  return raw.map((item, i) => {
    if (!item || typeof item !== 'object') throw new ValidationError(`followUps[${i}] must be an object`);
    const { kind, what, due, note, ...unknown } = item as Record<string, unknown>;
    if (Object.keys(unknown).length) throw new ValidationError(`followUps[${i}]: unknown field(s) ${Object.keys(unknown).join(', ')} (allowed: kind, what, due, note)`);
    try {
      followUps.validate({ kind, what, due, note });
    } catch (err) {
      throw new ValidationError(`followUps[${i}]: ${(err as Error).message}`);
    }
    return { kind, what, due, note };
  });
}

/** `resolves` of a new mail: open follow-ups that are done once it is sent (it delivers, or it nudges). */
function resolvesInput(raw: unknown): FollowUp[] {
  if (raw === undefined || raw === null) return [];
  return (Array.isArray(raw) ? raw : [raw]).map((ref) => {
    const f = followUps.get(parseFollowUpId(ref));
    if (!f) throw new ValidationError(`Follow-up ${String(ref)} not found`);
    if (f.status !== 'open' && f.status !== 'draft') throw new ValidationError(`F${f.id} is ${f.status}; only an open follow-up can be resolved by a mail`);
    return f;
  });
}

/** A mail only settles follow-ups of its own profile. */
function requireSameProfile(resolves: FollowUp[], profile: string) {
  for (const f of resolves) {
    const theirs = followUpProfile(f);
    if (theirs !== profile) throw new ValidationError(`F${f.id} belongs to profile ${theirs}; a mail of profile ${profile} can't resolve it`);
  }
}

/** What Claude should know about the people a new mail goes to (see People.draftNotes); never fails the draft. */
async function personNotes(addresses: string[], opts: { exclude?: Set<string>; reply?: boolean; profile: string }): Promise<string[]> {
  // A mass mail (many recipients) gets none: too noisy, and it isn't a conversation.
  if (addresses.length > 3) return [];
  const notes: string[] = [];
  for (const a of addresses) {
    try {
      notes.push(...(await people.draftNotes(a, opts)));
    } catch (err) {
      console.warn(`Person notes for ${a}: ${(err as Error).message}`);
    }
  }
  return notes;
}

/** A mailbox named by `from` (id or address); unknown → 400. */
function requireMailbox(idOrAddress: string) {
  const mb = findMailbox(idOrAddress);
  if (!mb) throw new ValidationError(`Unknown mailbox "${idOrAddress}" for "from" (have: ${config.mailboxes.filter((m) => m.send).map((m) => `${m.id} <${m.from.address}>`).join(', ')})`);
  return mb;
}

/** The draft's profile and mailbox, and its signature resolved now (unless given), so the preview is what gets sent. */
const withRoute = (input: MailInput, route: { profile: string; mailbox: string }): MailInput => ({
  ...input,
  profile: route.profile,
  mailbox: route.mailbox,
  signature: input.signature !== undefined ? input.signature : resolveSignature(config, { profile: route.profile, mailbox: route.mailbox }),
});

async function draftInput(raw: Record<string, unknown>): Promise<DraftInput> {
  const { inReplyTo, replyAll, followUps: rawFollowUps, resolves: rawResolves, allowDuplicate, covers: rawCovers, ...rest } = raw;
  if (allowDuplicate !== undefined && typeof allowDuplicate !== 'boolean') throw new ValidationError('"allowDuplicate" must be true or false');
  const input = inputFields(rest);
  const extra = { followUps: followUpInputs(rawFollowUps), resolves: resolvesInput(rawResolves), allowDuplicate: allowDuplicate === true };
  if (inReplyTo === undefined || inReplyTo === null || inReplyTo === '') {
    if (replyAll !== undefined) throw new ValidationError('"replyAll" needs "inReplyTo"');
    if (input.quote !== undefined) throw new ValidationError('"quote" needs "inReplyTo"');
    if (rawCovers !== undefined && rawCovers !== null) throw new ValidationError('"covers" needs "inReplyTo": only a reply answers other messages too');
    const from = input.mailbox ? requireMailbox(input.mailbox) : undefined;
    const route = newDraftRoute(config, { profile: input.profile, from });
    requireSameProfile(extra.resolves, route.profile);
    const routed = withRoute(input, route);
    return { input: routed, notes: [...mailboxNote(routed), ...(await personNotes(bareAddresses(input.to), { profile: route.profile }))], ...extra };
  }
  const prepared = await prepareReply(String(inReplyTo), { all: Boolean(replyAll), quote: input.quote === undefined ? undefined : Boolean(input.quote) });
  const report = reports.info(prepared.original.messageId);
  if (report) throw new HttpError(409, `This is a report of your own job "${report.name}": there is nobody to answer`);
  const person = bareAddresses(prepared.to)[0];
  // The reply's profile is the original's (unless given); it goes from a mailbox of that profile.
  const originalProfile = messageProfile({ ...prepared.original, mailbox: prepared.foundIn });
  const profile = input.profile ?? originalProfile;
  if (!findProfile(profile)) throw new ProfileError(`Unknown profile "${profile}" (have: ${config.profiles.map((p) => p.id).join(', ')})`);
  requireSameProfile(extra.resolves, profile);
  const { covers, notes: coverNotes } = await coversInput(rawCovers, { messageId: prepared.reply.messageId, person, profile });
  const notes = [...prepared.notes, ...coverNotes];
  // Open follow-ups in this conversation that the reply doesn't say it resolves: Claude should decide.
  const resolving = new Set(extra.resolves.map((f) => f.id));
  const original = { messageId: prepared.reply.messageId, references: prepared.reply.references, from: prepared.to[0], subject: prepared.reply.subject };
  for (const f of followUps.forMessage(original, profile)) {
    if (!resolving.has(f.id)) notes.push(`follow-up F${f.id} is open in this conversation (${f.kind}: ${f.what}); pass resolves: F${f.id} if this mail settles it`);
  }
  const { quote: _quote, ...fields } = input;
  const chosen = replySendingMailbox(config, profile, { addressed: prepared.addressed, foundIn: prepared.foundIn });
  const mailbox = fields.mailbox ? requireMailbox(fields.mailbox).id : chosen;
  const problem = sendFromProblem(config, profile, mailbox);
  if (problem) throw new SendFromError(`Can't reply from ${mailbox} in profile ${profile}: ${problem}`);
  const replyInput: MailInput = withRoute({ to: prepared.to, cc: prepared.cc, subject: prepared.subject, ...fields, reply: prepared.reply, ...(covers.length ? { covers } : {}) }, { profile, mailbox });
  const answered = new Set([prepared.reply.messageId, ...covers.map((c) => c.messageId)]);
  notes.push(...(await personNotes(bareAddresses(replyInput.to), { exclude: answered, reply: true, profile })));
  // Answering from another mailbox than the one the rules pick is allowed (within the profile), but worth a look.
  if (mailbox !== chosen) notes.push(`the reply would go from mailbox ${chosen}; it goes from ${mailbox} as asked`);
  if (input.profile && input.profile !== originalProfile) {
    notes.push(`the original belongs to profile ${originalProfile}; this reply is in ${input.profile} as asked`);
  }
  return { input: replyInput, notes: [...notes, ...mailboxNote(replyInput)], ...extra };
}

/** A follow-up for the API: with its display state and the mails it belongs to / is resolved by. */
const followUpView = (f: FollowUp, { events = false } = {}) => {
  const mailRef = (id?: number) => {
    const m = id ? store.get(id) : undefined;
    return m ? { id: m.id, status: m.status, subject: m.subject } : undefined;
  };
  const { events: history, ...rest } = f;
  // A discarded mail doesn't resolve anything (until it's restored).
  const resolving = mailRef(f.resolvedBy);
  // The mailboxes it belongs to, for the UI's mailbox filter: its mail's sender and the mailbox that mail
  // answers, or the mailbox of the message it was created on.
  const mail = f.mailId ? store.get(f.mailId) : undefined;
  const mailboxes = mail ? [...new Set([mailboxOf(mail).id, ...(mail.reply ? [mail.reply.mailbox ?? primaryMailbox().id] : [])])] : [f.mailbox ?? primaryMailbox().id];
  return { ...rest, profile: followUpProfile(f), mailboxes, state: stateOf(f), mail: mailRef(f.mailId), resolvingMail: resolving?.status === 'discarded' ? undefined : resolving, ...(events ? { events: history } : {}) };
};

// ---- UI ----

app.get('/', (c) => c.html(fs.readFileSync(path.join(config.publicDir, 'index.html'), 'utf8')));

const PUBLIC_FILES: Record<string, string> = {
  'favicon.svg': 'image/svg+xml',
  'favicon-32.png': 'image/png',
  'apple-touch-icon.png': 'image/png',
};
for (const [file, type] of Object.entries(PUBLIC_FILES)) {
  app.get(`/${file}`, (c) => c.body(fs.readFileSync(path.join(config.publicDir, file)), 200, { 'content-type': type }));
}

/** A signature's image (cid: in signature.html), for the preview. Only names from config.json; only the file name counts. */
app.get('/signatures/:name/:file', (c) => {
  const signature = config.signatures[c.req.param('name')];
  if (!signature || !Object.hasOwn(config.signatures, c.req.param('name'))) return c.notFound();
  const file = path.join(signature.dir, path.basename(c.req.param('file')));
  if (!/\.(png|jpe?g|gif|svg|webp)$/i.test(file) || !fs.existsSync(file)) return c.notFound();
  const ext = path.extname(file).slice(1).toLowerCase();
  const type = ext === 'svg' ? 'image/svg+xml' : ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
  return c.body(fs.readFileSync(file), 200, { 'content-type': type });
});

// ---- API ----

/** Server-sent events: pushes "change" so the UI refreshes instantly (background tabs throttle polling). */
app.get('/api/events', (c) =>
  streamSSE(c, async (stream) => {
    const push = () => void stream.writeSSE({ event: 'change', data: String(Date.now()) }).catch(() => undefined);
    changes.on('change', push);
    stream.onAbort(() => {
      changes.off('change', push);
    });
    await stream.writeSSE({ event: 'ready', data: '' });
    while (!stream.aborted) {
      await stream.sleep(25_000);
      if (!stream.aborted) await stream.writeSSE({ event: 'ping', data: '' });
    }
    changes.off('change', push);
  }),
);

/** Mails per status, the inbox's "needs reply"/"drafted" and follow-ups needing attention, for one profile. */
/** Reports for the counts: new ones, read ones with something left to do, and jobs that should have reported. */
const reportCounts = (profile?: ProfileConfig) => {
  const all = reports.all();
  const views = all.filter((r) => !profile || r.profile === profile.id).map((r) => reports.view(r, all));
  const open = views.filter((r) => !r.handledAt && !r.earlier);
  return { unread: open.filter((r) => !r.seenAt).length, todo: open.filter((r) => r.seenAt && r.openActions).length, missed: views.filter((r) => r.missed).length };
};

const profileCounts = (profile: ProfileConfig, overview = inbox.overview()) => {
  const mails = store.all().filter((m) => mailProfile(m) === profile.id);
  const items = overview.items.filter((i) => i.profile === profile.id);
  const active = followUps.all().filter((f) => followUpProfile(f) === profile.id).map((f) => stateOf(f));
  return {
    label: profile.label,
    counts: Object.fromEntries(STATUSES.map((s) => [s, mails.filter((m) => m.status === s).length])),
    inbox: { needsReply: items.filter((i) => i.state === 'needs-reply').length, drafted: items.filter((i) => i.state === 'drafted').length },
    followUps: { due: active.filter((s) => s === 'due').length, replied: active.filter((s) => s === 'replied').length, attention: active.filter((s) => s === 'due' || s === 'replied').length },
    reports: reportCounts(profile),
  };
};

/**
 * Mails whose stored profile is no longer configured: they're listed under their mailbox's default profile,
 * but can't be approved or sent until they're moved to a configured one (edit the profile).
 */
const staleProfileWarnings = (): string[] => {
  const stale = store.all().filter((m) => m.profile && !findProfile(m.profile) && m.status !== 'discarded');
  const byProfile = new Map<string, number[]>();
  for (const m of stale) byProfile.set(m.profile!, [...(byProfile.get(m.profile!) ?? []), m.id]);
  return [...byProfile].map(([id, mails]) => `profile "${id}" is not configured: ${mails.map((n) => `#${n}`).join(', ')} ${mails.length === 1 ? 'is' : 'are'} shown under ${[...new Set(mails.map((n) => mailProfile(store.get(n)!)))].join(', ')} (its mailbox's default) and can't be sent until moved to a configured profile`);
};

/** `?profile=<id>`: counts, tags, inbox, follow-ups and mailboxes of that profile only. `profiles`: counts per profile, always. */
app.get('/api/status', (c) => {
  const profile = scopeOf(c);
  const mails = store.all().filter((m) => !profile || mailProfile(m) === profile.id);
  const counts = Object.fromEntries(STATUSES.map((s) => [s, mails.filter((m) => m.status === s).length]));
  const tags: Record<string, Partial<Record<Status, number>>> = {};
  for (const mail of mails) {
    if (!mail.tag) continue;
    tags[mail.tag] ??= {};
    tags[mail.tag][mail.status] = (tags[mail.tag][mail.status] ?? 0) + 1;
  }
  const fullOverview = inbox.overview();
  const { counts: inboxCounts, checkedAt, checking, error, errors } = profile ? scopeOverview(fullOverview, profile) : fullOverview;
  const queueStatus = queue.status();
  const states = profile ? followUps.all().filter((f) => followUpProfile(f) === profile.id).map((f) => stateOf(f)) : undefined;
  const n = (s: string) => states?.filter((x) => x === s).length ?? 0;
  return c.json({
    queue: queueStatus,
    counts,
    tags,
    inbox: { needsReply: inboxCounts['needs-reply'], drafted: inboxCounts.drafted, checkedAt, checking, error },
    triage: triage.overview(),
    quickReply: {
      enabled: config.quickReply.enabled,
      preset: config.quickReply.preset,
      presets: QUICK_REPLY_PRESETS.map(({ id, label }) => ({ id, label })),
      running: quickReplies.running(),
    },
    followUps: states ? { due: n('due'), today: n('today'), replied: n('replied'), upcoming: n('upcoming'), afterSend: n('after-send'), attention: n('due') + n('replied') } : followUps.counts(),
    reports: reportCounts(profile),
    profile: profile?.id,
    profiles: Object.fromEntries(config.profiles.map((p) => [p.id, profileCounts(p, fullOverview)])),
    // Configuration problems the owner should fix, e.g. mails whose profile is no longer in config.json.
    warnings: staleProfileWarnings(),
    // Every mailbox: identity, whether it's set up, its sending state and inbox poll errors. Never credentials.
    mailboxes: config.mailboxes.filter((mb) => !profile || profile.mailboxes.includes(mb.id)).map((mb) => {
      const q = queueStatus.mailboxes.find((x) => x.id === mb.id);
      return {
        id: mb.id,
        label: mb.label,
        primary: mb.primary,
        from: `${mb.from.name} <${mb.from.address}>`,
        address: mb.from.address,
        problem: mb.problem,
        canSend: canSend(mb),
        // Read-only: only read; its mail is answered from `replyFrom`.
        send: mb.send,
        replyFrom: mb.send ? undefined : sendingMailbox(mb)?.id,
        profile: mb.defaultProfile,
        delaySeconds: [mb.delaySeconds.min, mb.delaySeconds.max],
        inbox: mb.inbox,
        inboxError: errors.find((e) => e.mailbox === mb.id)?.error,
        paused: q?.paused ?? false,
        pauseReason: q?.pauseReason,
        queued: q?.queued ?? 0,
        drafts: mails.filter((m) => m.status === 'draft' && mailboxOf(m).id === mb.id).length,
      };
    }),
    config: {
      from: `${primaryMailbox().from.name} <${primaryMailbox().from.address}>`,
      delaySeconds: [config.queue.delayMinSeconds, config.queue.delayMaxSeconds],
      undoSeconds: config.queue.undoSeconds,
      dryRun: config.dryRun,
      // The owner's addresses that aren't mailboxes (OWN_ADDRESSES): the UI shows mail from them as "You".
      ownAddresses: config.ownExtra,
    },
  });
});

app.get('/api/mails', (c) => {
  const profile = scopeOf(c);
  const status = c.req.query('status');
  const tag = c.req.query('tag');
  const statuses = !status || status === 'all' ? undefined : status.split(',');
  const mails = store
    .all()
    .filter((m) => (statuses ? statuses.includes(m.status) : m.status !== 'discarded'))
    .filter((m) => !tag || m.tag === tag)
    .filter((m) => !profile || mailProfile(m) === profile.id);
  return c.json(mails.map(summary));
});

app.get('/api/mails/:id', (c) => {
  const mail = findMail(c);
  return c.json(withFrom({ ...mail, ...profileFields(mail), overlaps: overlapsFor(mail), work: mailWork(mail) }));
});

/** A draft earlier in the same batch, for the duplicate check among the batch's items. */
const batchMail = (d: DraftInput, i: number): Existing => ({
  id: -1 - i,
  status: 'draft',
  subject: d.input.subject ?? '',
  to: bareAddresses(d.input.to),
  cc: bareAddresses(d.input.cc),
  reply: d.input.reply,
  covers: d.input.covers,
  profile: d.input.profile,
  createdAt: new Date().toISOString(),
});

/** Accepts a single mail object, an array of them, or `{ mails: [...] }`. Each one becomes a draft. */
/**
 * Creates drafts (a batch is all-or-nothing): the API's POST /api/mails, and the quick reply's draft.
 * Every check is here: profile and sending mailbox, duplicates, follow-ups.
 */
async function createDrafts(items: Record<string, unknown>[], source: string | undefined) {
  if (items.length === 0) throw new ValidationError('No mails given');
  // Validate everything first so a batch is all-or-nothing and can simply be resubmitted.
  const drafts: DraftInput[] = [];
  const overlaps: string[][] = [];
  for (const [i, item] of items.entries()) {
    try {
      const draft = await draftInput(item);
      store.validate(draft.input);
      // Another mail to the same message or person (also earlier in this batch) is refused unless asked for.
      // The same message answered twice counts across profiles; the same person only within the draft's profile.
      const candidate = { to: draft.input.to, cc: draft.input.cc, replyTo: draft.input.reply?.messageId, covers: draft.input.covers?.map((c) => c.messageId), profile: draft.input.profile };
      const found = [
        ...overlapsOf(candidate, comparable(store.all()), lastWrote).map(describeOverlap),
        ...drafts.flatMap((d, j) => (overlapsOf(candidate, [batchMail(d, j)]).length ? [`mail ${j + 1} of this batch`] : [])),
      ];
      if (found.length && !draft.allowDuplicate) {
        throw new ValidationError(
          `possible duplicate of ${found.join('; ')}. Check that one first (mailordomo show <id>): if this is really another mail, pass --again (JSON: "allowDuplicate": true) and say why in the context.`,
        );
      }
      drafts.push(draft);
      overlaps.push(found);
    } catch (err) {
      const message = `Mail ${i + 1} of ${items.length}: ${(err as Error).message}`;
      // A mail outside its profile's sending mailboxes stays a 409.
      if (err instanceof SendFromError) throw new SendFromError(message);
      if (err instanceof HttpError) throw new HttpError(err.status, message, err.details);
      throw new ValidationError(message);
    }
  }
  const created = drafts.map(({ input }) => store.create(input, source));
  created.forEach((mail, i) => {
    if (overlaps[i].length) store.record(mail, 'duplicate-allowed', overlaps[i].join('; '));
  });
  const createdFollowUps: Record<number, ReturnType<typeof followUpView>[]> = {};
  created.forEach((mail, i) => {
    const added = drafts[i].followUps.map((input) => followUps.create(input, { mail }, source));
    for (const f of drafts[i].resolves) followUps.update(f, { resolvedBy: mail.id });
    const all = [...added, ...drafts[i].resolves];
    if (all.length) {
      createdFollowUps[mail.id] = all.map((f) => followUpView(f));
      store.record(mail, 'follow-ups', [...added.map((f) => `F${f.id} ${f.kind}: ${f.what}`), ...drafts[i].resolves.map((f) => `resolves F${f.id}`)].join(', '));
    }
  });
  created.forEach((m) => notifyNewDraft(m.id));
  const notes: Record<number, string[]> = {};
  created.forEach((m, i) => {
    const all = [...drafts[i].notes, ...sizeNote(m), ...overlaps[i].map((o) => `created with --again although it may duplicate ${o}; the user confirms it when approving`)];
    if (all.length) notes[m.id] = all;
  });
  return { created, notes, followUps: createdFollowUps };
}

app.post('/api/mails', async (c) => {
  const body = await readJson<Record<string, unknown> | Record<string, unknown>[]>(c);
  const items = Array.isArray(body) ? body : Array.isArray(body.mails) ? (body.mails as Record<string, unknown>[]) : [body];
  const { created, notes, followUps: createdFollowUps } = await createDrafts(items, c.req.header('x-mailer-source'));
  for (const m of created) work.link(m, mailProfile(m), sessionOf(c));
  return c.json({ created: created.map(summary), notes, followUps: createdFollowUps }, 201);
});

app.patch('/api/mails/:id', async (c) => {
  const mail = findMail(c);
  await editMail(mail, await readJson<Record<string, unknown>>(c));
  work.link(mail, mailProfile(mail), sessionOf(c));
  return c.json(mail);
});

/** Changes a mail (PATCH /api/mails/:id, and a quick reply's revision): the same rules for every caller. */
async function editMail(mail: Mail, raw: Record<string, unknown>): Promise<void> {
  if ('inReplyTo' in raw || 'replyAll' in raw) {
    throw new ValidationError('What a mail replies to is set when it is created. Discard it and create a new reply instead.');
  }
  const { covers: rawCovers, ...fields } = raw;
  const input = inputFields(fields, [...MAIL_FIELDS, 'detach']);
  if (rawCovers !== undefined) {
    if (!mail.reply) throw new ValidationError('"covers" only applies to replies: it names other messages the reply answers too');
    requireStatus(mail, ['draft', 'failed'], 'edit');
    input.covers = (await coversInput(rawCovers, { messageId: mail.reply.messageId, person: bareAddresses(mail.to)[0], profile: input.profile ?? mailProfile(mail) })).covers;
  }
  // The context is an internal note, never sent: it can be changed in any status and
  // doesn't send a failed mail back to review.
  if ('context' in input && Object.keys(input).every((k) => k === 'context' || k === 'id')) {
    const changed = store.update(mail, input);
    store.record(mail, 'context', changed.length ? 'updated' : 'no changes');
    return;
  }
  requireStatus(mail, ['draft', 'failed'], 'edit');
  // A new profile or mailbox must still be one the profile sends from; the signature follows them unless given.
  const before = { profile: mail.profile ?? defaultProfileId(mail.mailbox), mailbox: mailboxOf(mail).id };
  const next = { profile: input.profile ?? before.profile, mailbox: input.mailbox !== undefined ? requireMailbox(input.mailbox).id : before.mailbox };
  if (input.profile !== undefined || input.mailbox !== undefined) {
    const problem = sendFromProblem(config, next.profile, next.mailbox);
    if (problem) throw new SendFromError(`Cannot edit #${mail.id}: ${problem}`);
    // What the mail answers or settles must move with it: refuse a profile its covered messages or the
    // follow-ups it resolves aren't in (they'd point into another profile).
    if (next.profile !== mailProfile(mail)) {
      const covers = input.covers ?? mail.covers ?? [];
      const foreign = covers.filter((c) => messageProfile({ messageId: c.messageId, mailbox: c.mailbox ?? primaryMailbox().id, from: c.from, subject: c.subject }) !== next.profile).map((c) => c.messageId);
      const resolves = followUps.all().filter((f) => f.resolvedBy === mail.id && f.status !== 'done' && f.status !== 'cancelled' && followUpProfile(f) !== next.profile).map((f) => `F${f.id}`);
      if (foreign.length || resolves.length) {
        throw new HttpError(409, `Cannot move #${mail.id} to profile ${next.profile}: ${[foreign.length ? `it covers ${foreign.join(', ')}` : '', resolves.length ? `it resolves ${resolves.join(', ')}` : ''].filter(Boolean).join(' and ')}, of another profile. Remove those first (covers / the follow-up's resolvedBy).`);
      }
    }
    if (input.signature === undefined && (next.profile !== before.profile || next.mailbox !== before.mailbox)) {
      input.signature = resolveSignature(config, next);
    }
  }
  const changed = store.update(mail, input);
  followUps.onMailEdited(mail);
  if (mail.status === 'failed') {
    // An edited failed mail goes back to draft so it gets reviewed again.
    mail.status = 'draft';
    mail.lastError = undefined;
    mail.attempts = 0;
    mail.messageId = undefined;
  }
  store.record(mail, 'edited', changed.join(', ') || 'no changes');
}

/**
 * Mails already queued or sent (or approved together with this one) that this one may duplicate.
 * Approving it anyway needs `confirmDuplicate`.
 */
const duplicateCheck = (mail: Mail, together: Set<number>, confirmed: boolean): Overlap[] => {
  const mails = store.all().map((m) => (together.has(m.id) && m.id !== mail.id ? { ...m, status: 'queued' as const } : m));
  const out = goneOut(overlapsFor(mail, mails));
  if (out.length && !confirmed) {
    throw new HttpError(409, `#${mail.id} may duplicate ${out.map(describeOverlap).join('; ')}`, { duplicate: true, id: mail.id, overlaps: out });
  }
  return out;
};

/**
 * `archive`: archive the conversation once the reply is sent (only replies have one); `archiveSender`:
 * also every other inbox message from its recipients (it implies `archive`).
 */
const approve = (mail: Mail, duplicates: Overlap[], archive: boolean, archiveSender = false, via?: string) => {
  requireStatus(mail, ['draft'], 'approve');
  const mb = mailboxOf(mail);
  if (!canSend(mb)) throw new HttpError(409, `Cannot approve #${mail.id}: mailbox ${mb.id} <${mb.from.address}> is ${cantSendReason(mb)}`);
  const problem = sendFromProblem(config, mail.profile, mb.id);
  if (problem) throw new HttpError(409, `Cannot approve #${mail.id}: ${problem}`);
  if (duplicates.length) store.record(mail, 'duplicate-confirmed', duplicates.map(describeOverlap).join('; '));
  mail.status = 'queued';
  mail.approvedAt = new Date().toISOString();
  mail.attempts = 0;
  mail.nextAttemptAt = undefined;
  mail.lastError = undefined;
  mail.archive = mail.reply ? archive || archiveSender : undefined;
  mail.archiveSender = mail.reply && archiveSender ? true : undefined;
  const detail = mail.archiveSender ? "archive the conversation and the recipient's other inbox messages after sending" : mail.archive ? 'archive the conversation after sending' : undefined;
  store.record(mail, 'approved', [via, detail].filter(Boolean).join('; ') || undefined);
};

app.post('/api/mails/:id/approve', async (c) => {
  const mail = findMail(c);
  const { confirmDuplicate, archive, archiveSender } = await readJson<{ confirmDuplicate?: boolean; archive?: boolean; archiveSender?: boolean }>(c);
  requireStatus(mail, ['draft'], 'approve');
  approve(mail, duplicateCheck(mail, new Set(), confirmDuplicate === true), archive === true, archiveSender === true);
  return c.json(mail);
});

app.post('/api/approve', async (c) => {
  // archive: the ids (of those) whose conversation is archived once they're sent; archiveSender: also
  // their recipients' other inbox messages.
  const { ids, confirmDuplicate, archive, archiveSender } = await readJson<{ ids?: number[]; confirmDuplicate?: boolean; archive?: number[]; archiveSender?: number[] }>(c);
  if (!Array.isArray(ids) || ids.length === 0) throw new ValidationError('Pass the ids to approve: {"ids": [1, 2]}');
  const mails = ids.map((id) => {
    const mail = store.get(Number(id));
    if (!mail) throw new HttpError(404, `Mail #${id} not found`);
    return mail;
  });
  mails.forEach((m) => {
    requireStatus(m, ['draft'], 'approve');
    const mb = mailboxOf(m);
    if (!canSend(mb)) throw new HttpError(409, `Cannot approve #${m.id}: mailbox ${mb.id} <${mb.from.address}> is ${cantSendReason(mb)}`);
    const problem = sendFromProblem(config, m.profile, mb.id);
    if (problem) throw new HttpError(409, `Cannot approve #${m.id}: ${problem}`);
  });
  const together = new Set(mails.map((m) => m.id));
  const duplicates = mails.map((m) => duplicateCheck(m, together, confirmDuplicate === true));
  const archived = new Set(Array.isArray(archive) ? archive.map(Number) : []);
  const senders = new Set(Array.isArray(archiveSender) ? archiveSender.map(Number) : []);
  mails.forEach((m, i) => approve(m, duplicates[i], archived.has(m.id), senders.has(m.id)));
  return c.json({ approved: mails.map((m) => m.id) });
});

/**
 * Sending from the CLI (settings.CLI_SEND = "1", off by default): the owner asked Claude in chat to send
 * this draft and said yes to its preview, typically over Remote Control where the UI is out of reach.
 * The code is a hash of everything that decides what goes out, so a draft changed after the preview is
 * refused. One mail per call, never archives, and a possible duplicate needs its own confirmation.
 * The owner's yes itself is the skill's rule; the server can't tell it apart (docs/decisions.md).
 */
const sendCode = (mail: Mail) =>
  createHash('sha256')
    .update(JSON.stringify([
      mail.id, mailboxOf(mail).id, mailProfile(mail), mail.signature ?? null, mail.to, mail.cc, mail.bcc, mail.replyTo ?? null,
      mail.subject, mail.body, (mail.attachments ?? []).map((a) => [a.id, a.filename, a.size]),
      mail.reply?.messageId ?? null, mail.reply?.quote ?? null, (mail.covers ?? []).map((cv) => cv.messageId),
    ]))
    .digest('hex')
    .slice(0, 6);

const requireCliSend = () => {
  if (!config.cliSend) throw new HttpError(403, 'Sending from the CLI is off (settings.CLI_SEND in config.json). The owner approves it in the UI.');
};

app.get('/api/mails/:id/send', (c) => {
  requireCliSend();
  const mail = findMail(c);
  const mb = mailboxOf(mail);
  const problems = [
    mail.status === 'draft' ? '' : `it is ${mail.status}, only a draft can be sent`,
    canSend(mb) ? '' : `mailbox ${mb.id} <${mb.from.address}> is ${cantSendReason(mb)}`,
    sendFromProblem(config, mail.profile, mb.id) ?? '',
  ].filter(Boolean);
  const duplicates = goneOut(overlapsFor(mail, store.all()));
  return c.json({ id: mail.id, code: sendCode(mail), problems, duplicates: duplicates.map(describeOverlap), undoSeconds: config.queue.undoSeconds });
});

app.post('/api/mails/:id/send', async (c) => {
  requireCliSend();
  const mail = findMail(c);
  const { code, confirmDuplicate } = await readJson<{ code?: string; confirmDuplicate?: boolean }>(c);
  requireStatus(mail, ['draft'], 'send');
  if (typeof code !== 'string' || code.trim().toLowerCase() !== sendCode(mail)) {
    throw new HttpError(409, `The code does not match #${mail.id} as it is now: it changed since the preview, or the code is wrong. Show it to the owner again (mailordomo send ${mail.id}).`);
  }
  approve(mail, duplicateCheck(mail, new Set(), confirmDuplicate === true), false, false, `from the CLI on the owner's confirmed request (code ${sendCode(mail)})`);
  work.link(mail, mailProfile(mail), sessionOf(c));
  notify(`#${mail.id} to ${mail.to.join(', ')} "${mail.subject}" was approved from Claude Code`, { id: mail.id, title: 'Mailordomo — sending' });
  return c.json({ ...withFrom({ ...mail, ...profileFields(mail) }), undoSeconds: config.queue.undoSeconds });
});

app.post('/api/mails/:id/unapprove', (c) => {
  const mail = findMail(c);
  requireStatus(mail, ['queued'], 'unapprove');
  mail.status = 'draft';
  mail.approvedAt = undefined;
  mail.archive = undefined;
  mail.archiveSender = undefined;
  mail.nextAttemptAt = undefined;
  store.record(mail, 'unapproved');
  return c.json(mail);
});

app.post('/api/mails/:id/discard', (c) => {
  const mail = findMail(c);
  requireStatus(mail, ['draft', 'queued', 'failed'], 'discard');
  mail.status = 'discarded';
  store.record(mail, 'discarded');
  followUps.onMailDiscarded(mail);
  work.onMailDiscarded(mail, openMail);
  return c.json(mail);
});

app.post('/api/mails/:id/restore', (c) => {
  const mail = findMail(c);
  requireStatus(mail, ['discarded'], 'restore');
  mail.status = 'draft';
  mail.approvedAt = undefined;
  store.record(mail, 'restored');
  followUps.onMailRestored(mail);
  return c.json(mail);
});

app.post('/api/mails/:id/retry', (c) => {
  const mail = findMail(c);
  requireStatus(mail, ['failed'], 'retry');
  mail.status = 'queued';
  mail.approvedAt = new Date().toISOString();
  mail.attempts = 0;
  mail.nextAttemptAt = undefined;
  store.record(mail, 'retried', mail.lastError);
  return c.json(mail);
});

app.post('/api/mails/:id/sent-folder', async (c) => {
  const mail = findMail(c);
  requireStatus(mail, ['sent'], 'save to Sent folder');
  await queue.retrySentFolder(mail);
  return c.json(mail);
});

/** The owner's "Try again" on a sent reply whose conversation wasn't archived (or original not flagged). */
app.post('/api/mails/:id/after-send', async (c) => {
  const mail = findMail(c);
  requireStatus(mail, ['sent'], 'retry the steps after sending');
  await queue.retryAfterSend(mail);
  const failed = [mail.archived, mail.answeredFlag].find((step) => step?.status === 'failed');
  if (failed) throw new MailboxError(failed.error ?? 'Failed again');
  return c.json(mail);
});

/** Rendered HTML body exactly as it will be sent (cid images rewritten for the browser). */
// Images load only from the signature's origin: remote images in a quoted original (often
// tracking pixels) would otherwise fire again, from this Mac's IP, every time a draft is previewed.
app.get('/api/mails/:id/preview', (c) =>
  c.html(renderPreview(findMail(c)), 200, {
    'content-security-policy': `default-src 'none'; img-src 'self' data: ${signatureImageOrigins(findMail(c)).join(' ')}; style-src 'unsafe-inline'`,
  }),
);

app.get('/api/mails/:id/text', (c) => c.text(renderText(findMail(c))));

/** One of the mail's own attachments. Same safety headers as /api/attachment (a file must not run script here). */
app.get('/api/mails/:id/attachments/:aid', (c) => {
  const mail = findMail(c);
  const a = mail.attachments?.find((x) => x.id === c.req.param('aid'));
  if (!a) throw new HttpError(404, `#${mail.id} has no attachment ${c.req.param('aid')}`);
  const raster = /^image\/(png|jpe?g|gif|webp)$/i.test(a.type);
  const inline = raster && c.req.query('inline') === '1';
  return c.body(new Uint8Array(store.readAttachment(mail, a)), 200, {
    'content-type': a.type.includes('/') ? a.type : 'application/octet-stream',
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(a.filename)}`,
    'content-security-policy': "default-src 'none'; sandbox",
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, max-age=600',
  });
});

/** The stored sent message, or a freshly built one for unsent mails. */
app.get('/api/mails/:id/eml', async (c) => {
  const mail = findMail(c);
  const raw =
    store.readEml(mail.id) ??
    (await buildMessage(mail, { messageId: mail.messageId ?? newMessageId(mail), date: new Date(), keepBcc: true }));
  return c.body(new Uint8Array(raw), 200, {
    'content-type': 'message/rfc822',
    'content-disposition': `inline; filename="mailordomo-${mail.id}.eml"`,
  });
});

// ---- profiles ----

/** Every profile with what the CLI needs to pick one (aliases, repos) and to explain it. Never credentials. */
app.get('/api/profiles', (c) =>
  c.json({
    owner: { name: config.owner.name, timezone: config.owner.timezone, locale: config.owner.locale },
    cliAliases: config.cliAliases,
    profiles: config.profiles.map((p) => ({
      id: p.id,
      label: p.label,
      description: p.description,
      repos: repoPaths(p.repos, config.home),
      mailboxes: p.mailboxes,
      sendFrom: p.sendFrom,
      aliases: Object.entries(config.cliAliases).filter(([, id]) => id === p.id).map(([a]) => a),
      signature: p.signature,
      signatures: p.signatures,
      triage: p.triage,
    })),
    signatures: Object.keys(config.signatures),
  }),
);

/**
 * A profile's instructions for Claude: `<home>/profiles/<id>/context.md` (`text: null` when there is none).
 * Only a configured profile's id names a file.
 */
app.get('/api/profiles/:id/context', (c) => {
  const profile = findProfile(c.req.param('id'));
  if (!profile) throw new HttpError(404, `Unknown profile "${c.req.param('id')}" (have: ${config.profiles.map((p) => p.id).join(', ')})`);
  return c.json({ profile: profile.id, ...readContext(config.home, config, profile.id) });
});

/**
 * The owner's routing choice: `{messageId, profile, rememberSender?}` puts a message (with `rememberSender`, all
 * mail from its sender) into a profile; `profile: null` removes the override. A message known locally (the
 * inbox view) must be in a mailbox of that profile; the sender comes from that view, never a fresh fetch.
 */
app.post('/api/routing', async (c) => {
  const { messageId: rawId, profile, rememberSender, ...unknown } = await readJson<{ messageId?: string; profile?: string | null; rememberSender?: boolean }>(c);
  if (Object.keys(unknown).length) throw new ValidationError(`Unknown field(s): ${Object.keys(unknown).join(', ')} (allowed: messageId, profile, rememberSender)`);
  if (typeof rawId !== 'string' || !rawId.trim()) throw new ValidationError('Pass {"messageId": "<id@host>", "profile": "<profile id>" | null, "rememberSender": true|false}');
  const id = rawId.trim();
  const messageId = id.startsWith('<') ? id : `<${id}>`;
  if (!/^<[^<>\s]+@[^<>\s]+>$/.test(messageId)) throw new ValidationError(`"${rawId}" is not a Message-ID`);
  if (profile !== null && (typeof profile !== 'string' || !findProfile(profile))) throw new ValidationError(`Unknown profile ${JSON.stringify(profile)} (have: ${config.profiles.map((p) => p.id).join(', ')})`);
  if (rememberSender !== undefined && typeof rememberSender !== 'boolean') throw new ValidationError('"rememberSender" must be true or false');
  const message = inbox.find(messageId);
  // Routed by the mailbox the inbox view shows it in (its first copy), so the profile must contain that one.
  if (message && profile && !candidateProfiles(config, message.mailbox).some((p) => p.id === profile)) {
    throw new HttpError(409, `Profile ${profile} doesn't contain mailbox ${message.mailbox}, where ${messageId} is (profiles there: ${candidateProfiles(config, message.mailbox).map((p) => p.id).join(', ')})`);
  }
  let sender: string | undefined;
  if (rememberSender) {
    if (!message) throw new HttpError(404, `${messageId} is not in the inbox view, so its sender isn't known here. Refresh, or route the message alone.`);
    sender = bareAddress(message.author ?? message.from);
    if (!sender) throw new ValidationError(`${messageId} has no sender`);
  }
  router.setOverride(messageId, profile ?? null, sender);
  emitChange();
  return c.json({ messageId, profile: profile ?? null, sender: sender ?? null, routed: message ? messageProfile(message) : undefined });
});

// ---- reports ----

/**
 * Takes in a report of one of the owner's own jobs: it's kept, the owner is told, and a copy goes unread into the
 * INBOX of the profile's first sending mailbox. Not a send: the recipient can't be chosen and SMTP isn't used.
 * The same `key` again is the same report. The copy is never tried twice: after an error it may be there already.
 */
async function takeReport(raw: Record<string, unknown>, { at, kept }: { at?: Date; kept?: () => void } = {}): Promise<{ report: Report; duplicate: boolean }> {
  const { profile: rawProfile, ...input } = raw;
  const profile = profileParam(rawProfile) ?? (config.profiles.length === 1 ? config.profiles[0] : undefined);
  if (!profile) throw new ValidationError(`Which profile? Pass "profile" (have: ${config.profiles.map((p) => p.id).join(', ')})`);
  const parsed = parseReport(input);
  const twin = reports.twin(profile.id, parsed);
  if (twin) return { report: twin, duplicate: true };
  const mailbox = profile.sendFrom[0] ? findMailbox(profile.sendFrom[0]) : undefined;
  // Known before the copy is in the inbox: a poll in between must not take it for a stranger's mail.
  const report = reports.create(parsed, profile.id, mailbox?.id, at);
  kept?.();
  notify(report.subject, { title: `${report.name}${report.status === 'failed' ? ' — failed' : report.status === 'attention' ? ' — needs you' : ''}`, hash: `r${report.id}` });
  if (mailbox && report.mail.status === 'pending') {
    try {
      if (router.profileOf({ messageId: report.messageId }, mailbox.id) !== profile.id) router.setOverride(report.messageId, profile.id);
      const date = new Date(report.createdAt);
      await appendToInbox(mailbox, await buildReport(mailbox, report, reports.numbers(report), date), date);
      reports.mailed(report);
      if (!config.dryRun) void inbox.refresh({ all: true });
    } catch (err) {
      reports.mailed(report, (err as Error).message);
      console.warn(`Report R${report.id}: its copy isn't in the inbox of ${mailbox.id}: ${(err as Error).message}`);
    }
  }
  return { report, duplicate: false };
}

/** Reports that jobs left while Mailordomo wasn't running. One that can't be taken in still shows up, as a failed one. */
let takingQueued = false;
async function takeQueued() {
  if (takingQueued) return;
  takingQueued = true;
  try {
    for (const q of queuedReports(config.home)) {
      try {
        if (!q.payload) throw new ValidationError('it is not valid JSON');
        await takeReport(q.payload, { at: q.at, kept: () => fs.rmSync(q.file, { force: true }) });
      } catch (err) {
        const name = typeof q.payload?.name === 'string' ? q.payload.name.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 60) : '';
        reports.create(parseReport({ name: name || 'Unknown job', subject: 'A report could not be read', status: 'failed', body: `${(err as Error).message}\n\nWhat the job sent:\n${q.raw.slice(0, 100_000)}`, mail: false }), config.profiles[0].id, undefined, q.at);
      }
      fs.rmSync(q.file, { force: true });
    }
  } catch (err) {
    console.error('Reports left by jobs could not be taken in:', err);
  } finally {
    takingQueued = false;
  }
}

/** One the owner can see in this profile; the id may be "R12". */
const findReport = (c: Context): Report => {
  const report = reports.get(parseReportId(c.req.param('id')));
  const profile = scopeOf(c);
  if (!report || (profile && report.profile !== profile.id)) throw new HttpError(404, `Report ${c.req.param('id')} not found${report ? ` in profile ${profile!.id}` : ''}`);
  return report;
};

const reportView = (r: Report, all?: Report[]) => ({ ...reports.view(r, all), work: work.forMessage({ messageId: r.messageId }, r.profile) });

/** `{profile, name, subject, body, handoff?, status?, numbers?, actions?, key?, every?, mail?}`: see takeReport. */
app.post('/api/reports', async (c) => {
  const { report, duplicate } = await takeReport(await readJson<Record<string, unknown>>(c));
  return c.json({ id: report.id, messageId: report.messageId, profile: report.profile, mailbox: report.mail.mailbox, mail: report.mail, duplicate, dryRun: config.dryRun }, duplicate ? 200 : 201);
});

const REPORTS_LISTED = 500;

/** Everything open, and the newest others (`?profile=<id>`); without their text. */
app.get('/api/reports', (c) => {
  const profile = scopeOf(c);
  const all = reports.all();
  let others = 0;
  const views = all.filter((r) => !profile || r.profile === profile.id).map((r) => reportView(r, all));
  return c.json(views.filter((r) => (!r.handledAt && !r.earlier) || others++ < REPORTS_LISTED));
});

app.get('/api/reports/:id', (c) => {
  const r = findReport(c);
  return c.json({ ...reportView(r), body: r.body });
});

app.post('/api/reports/:id/seen', async (c) => {
  const { seen = true } = await readJson<{ seen?: boolean }>(c);
  const r = findReport(c);
  reports.seen(r, Boolean(seen));
  return c.json(reportView(r));
});

/** `{n, done}`: ticks the n-th action (from 1). Only a marker. */
app.post('/api/reports/:id/action', async (c) => {
  const { n, done = true } = await readJson<{ n?: number; done?: boolean }>(c);
  const r = findReport(c);
  reports.tick(r, Number(n), Boolean(done));
  return c.json(reportView(r));
});

/** The owner stops expecting this job. */
app.post('/api/reports/:id/stop-expecting', (c) => {
  const r = findReport(c);
  reports.stopExpecting(r);
  return c.json(reportView(r));
});

// The mail copies follow behind, one batch after another, so an undo comes after the move it undoes.
let movingReports = Promise.resolve();
const moveCopies = (list: Report[], archive: boolean) => {
  movingReports = movingReports.then(async () => {
    const copies = list.filter((r) => r.mail.mailbox && (archive ? r.mail.status !== 'off' && !r.mail.archived : r.mail.archived));
    for (const mailbox of new Set(copies.map((r) => r.mail.mailbox!))) {
      const messageIds = copies.filter((r) => r.mail.mailbox === mailbox).map((r) => r.messageId);
      try {
        const moved = await inbox.moveReports([{ mailbox, messageIds }], archive ? 'archive' : 'inbox');
        for (const id of moved.flatMap((g) => g.messageIds)) reports.archived(reports.find(id)!, archive);
      } catch (err) {
        console.warn(`Reports: moving their copies in ${mailbox} failed: ${(err as Error).message}`);
        notify(`Their copies are still in the ${archive ? 'inbox' : 'archive'} of ${mailbox}: ${(err as Error).message}`, { title: 'Mailordomo — reports', hash: 'reports' });
      }
    }
  });
};

/**
 * The owner's "Done" on reports (`{ids, handled: true}`) or its undo. The job's earlier, already read runs go along;
 * `ids` in the answer are all that changed. Their mail copies move to the archive folder (or back) behind it.
 */
app.post('/api/reports/handled', async (c) => {
  const { ids, handled = true } = await readJson<{ ids?: unknown; handled?: boolean }>(c);
  if (!Array.isArray(ids) || !ids.length) throw new ValidationError('Pass {"ids": [12, …], "handled": true|false}');
  const list = ids.map((id) => {
    const r = reports.get(parseReportId(id));
    if (!r) throw new HttpError(404, `Report ${String(id)} not found`);
    return r;
  });
  const changed = reports.handle(list, Boolean(handled));
  for (const r of changed) handled ? work.finish({ messageId: r.messageId }, r.profile, 'report done') : work.unfinish({ messageId: r.messageId }, r.profile, 'report done');
  moveCopies(changed, Boolean(handled));
  return c.json({ ids: changed.map((r) => r.id) });
});

const checkMissed = () => {
  for (const r of reports.newlyMissed()) {
    notify(`It reports every ${r.every}, the last time ${new Date(r.createdAt).toLocaleString('en-GB', { timeZone: config.owner.timezone, dateStyle: 'medium', timeStyle: 'short' })}`, { title: `${r.name} — no report`, hash: `r${r.id}` });
  }
};

// ---- mailbox (read-only IMAP) ----

/** Adds our mails that reply to each message, so Claude sees what is already handled, and the message's profile. */
const withReplies = (m: MessageSummary) => ({ ...m, profile: messageProfile(m), replies: repliesTo(m.messageId).map((r) => ({ id: r.id, status: r.status })), work: work.forMessage(m, messageProfile(m)) });

/** `?mailbox=<id>` for one mailbox; all of them otherwise (with `?profile=`, the profile's). Unreachable mailboxes are in `errors`. */
app.get('/api/folders', async (c) => {
  const profile = scopeOf(c);
  const mailbox = c.req.query('mailbox') || undefined;
  if (profile && mailbox && !profile.mailboxes.includes(findMailbox(mailbox)?.id ?? mailbox)) throw new HttpError(404, `Mailbox "${mailbox}" is not in profile ${profile.id}`);
  return c.json(await listFolders(mailbox, profile?.mailboxes));
});

app.get('/api/inbox', async (c) => {
  const q = (name: string) => c.req.query(name) || undefined;
  const limit = Number(q('limit') ?? 20);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ValidationError('limit must be 1–200');
  // With a profile: only its mailboxes, and of those only its messages (a shared mailbox has others' too,
  // so more are fetched to fill the page).
  const profile = scopeOf(c);
  const mailbox = q('mailbox');
  if (profile && mailbox && !profile.mailboxes.includes(findMailbox(mailbox)?.id ?? mailbox)) {
    throw new ValidationError(`Mailbox "${mailbox}" is not in profile ${profile.id} (its mailboxes: ${profile.mailboxes.join(', ')})`);
  }
  const list = (count: number) => listMessages({ mailbox, mailboxes: profile?.mailboxes, folder: q('folder'), limit: count, unread: q('unread') === '1', search: q('q'), from: q('from'), since: q('since') });
  if (!profile) {
    const { messages, errors } = await list(limit);
    return c.json({ messages: messages.map(withReplies), errors });
  }
  const { messages, errors } = await fillScoped(async (count) => {
    const r = await list(count);
    return { messages: r.messages.map(withReplies), errors: r.errors };
  }, (m) => m.profile === profile.id, limit);
  return c.json({ messages, errors: errors.filter((e) => profile.mailboxes.includes(e.mailbox)) });
});

/** The "Needs reply" view (`?profile=` for one profile's): the last poll of INBOX, classified (needs reply, drafted, answered, …). */
const overviewFor = (profile: ProfileConfig | undefined) => ({ ...(profile ? scopeOverview(inbox.overview(), profile) : inbox.overview()), triage: triage.overview() });

app.get('/api/inbox/overview', (c) => c.json(overviewFor(scopeOf(c))));

app.post('/api/inbox/refresh', async (c) => {
  const profile = scopeOf(c);
  await inbox.refresh({ all: true });
  return c.json(overviewFor(profile));
});

/**
 * The owner's priority for a message: `{ref, priority: "urgent"|"high"|"normal"|"low"}`, `priority: null` to go
 * back to the model's verdict, or `{ref, retriage: true}` to have it classified again.
 */
app.post('/api/inbox/priority', async (c) => {
  const { ref, priority, retriage } = await readJson<{ ref?: string; priority?: Priority | null; retriage?: boolean }>(c);
  if (!ref) throw new ValidationError('Pass {"ref": "<inbox:uid or Message-ID>", "priority": "urgent"|"high"|"normal"|"low"|null}');
  const message = inbox.find(ref);
  if (!message?.messageId) throw new HttpError(404, `${ref} is not in the inbox (any more). Refresh and try again.`);
  if (retriage) triage.retriage(message.messageId);
  else {
    if (priority !== null && !PRIORITIES.includes(priority as Priority)) throw new ValidationError(`priority must be one of ${PRIORITIES.join(', ')} or null`);
    triage.setOverride(message.messageId, priority ?? null);
  }
  return c.json(inbox.overview().items.find((i) => i.messageId === message.messageId));
});

/** No reminders about a message for `hours` (default: until tomorrow morning); `hours: 0` ends the snooze. */
app.post('/api/inbox/snooze', async (c) => {
  const { ref, hours } = await readJson<{ ref?: string; hours?: number }>(c);
  if (!ref) throw new ValidationError('Pass {"ref": "<inbox:uid or Message-ID>", "hours": <number, optional>}');
  if (hours !== undefined && !(typeof hours === 'number' && hours >= 0 && hours <= 24 * 30)) throw new ValidationError('hours must be 0–720');
  const message = inbox.find(ref);
  if (!message?.messageId) throw new HttpError(404, `${ref} is not in the inbox (any more). Refresh and try again.`);
  let until: Date | null;
  if (hours === 0) until = null;
  else if (hours) until = new Date(Date.now() + hours * 3_600_000);
  else {
    // Tomorrow at the start of the reminder hours (local time: the Mac's).
    until = new Date();
    until.setDate(until.getDate() + 1);
    until.setHours(config.triage.hours.from, 0, 0, 0);
  }
  triage.snooze(message.messageId, until);
  return c.json(inbox.overview().items.find((i) => i.messageId === message.messageId));
});

/** "No reply needed" for a message (`{ref, done: true}`), or undo it (`done: false`). Local only. */
app.post('/api/inbox/done', async (c) => {
  const { ref, done = true } = await readJson<{ ref?: string; done?: boolean }>(c);
  if (!ref) throw new ValidationError('Pass {"ref": "<inbox:uid or Message-ID>", "done": true|false}');
  const message = inbox.find(ref);
  if (!message?.messageId) throw new HttpError(404, `${ref} is not in the inbox (any more). Refresh and try again.`);
  inbox.setDone(message.messageId, Boolean(done));
  if (done) work.finish(message, messageProfile(message), 'no reply needed');
  return c.json(inbox.overview().items.find((i) => i.messageId === message.messageId));
});

/**
 * "Mark as done": moves the message and the older inbox messages of its conversation to the archive
 * folder (every mailbox with a copy). Returns `{archived}`, which `/api/inbox/unarchive` takes to undo it.
 */
app.post('/api/inbox/archive', async (c) => {
  const { ref } = await readJson<{ ref?: string }>(c);
  if (!ref) throw new ValidationError('Pass {"ref": "<inbox:uid or Message-ID>"}');
  const message = inbox.find(ref);
  if (!message?.messageId) throw new HttpError(404, `${ref} is not in the inbox (any more). Refresh and try again.`);
  const profile = messageProfile(message);
  const archived = await inbox.archive(message);
  work.finish(message, profile, 'archived');
  // The copy of a report, archived from the Inbox tab: the report is done too.
  for (const r of archived.flatMap((g) => g.messageIds).flatMap((id) => reports.find(id) ?? [])) {
    reports.handle([r], true);
    reports.archived(r, true);
  }
  return c.json({ archived, dryRun: config.dryRun });
});

app.post('/api/inbox/unarchive', async (c) => {
  const { archived } = await readJson<{ archived?: Archived }>(c);
  const valid =
    Array.isArray(archived) &&
    archived.length > 0 &&
    archived.every((g) => typeof g?.mailbox === 'string' && Array.isArray(g.messageIds) && g.messageIds.length > 0 && g.messageIds.every((id) => typeof id === 'string' && /^<[^<>\s]+>$/.test(id)));
  if (!valid) throw new ValidationError('Pass {"archived": [{"mailbox": "<id>", "messageIds": ["<Message-ID>", …]}]} as returned by /api/inbox/archive');
  const restored = await inbox.unarchive(archived);
  for (const r of restored.flatMap((g) => g.messageIds).flatMap((id) => reports.find(id) ?? [])) {
    reports.handle([r], false);
    reports.archived(r, false);
  }
  return c.json({ restored });
});

// The ref goes in the query string: Message-IDs may contain "/".
const refParam = (c: Context) => {
  const ref = c.req.query('ref');
  if (!ref) throw new ValidationError('Pass ?ref=<folder:uid or Message-ID>');
  return ref;
};

app.get('/api/message', async (c) => {
  const profile = scopeOf(c);
  return c.json(withReplies(requireInScope(await getMessage(refParam(c)), profile)));
});

app.get('/api/attachment', async (c) => {
  const index = Number(c.req.query('index') ?? 0);
  if (!Number.isInteger(index) || index < 0) throw new ValidationError('index must be 0 or more');
  const profile = scopeOf(c);
  if (profile) requireInScope(inbox.find(refParam(c)) ?? (await getMessage(refParam(c))), profile);
  const a = await getAttachment(refParam(c), index);
  // Shown in the page only for raster images (thumbnails in the conversation). Anything else
  // downloads, and the sandbox CSP + nosniff keep a crafted file (e.g. SVG or HTML) from
  // running script on this origin, where it could approve mails.
  const raster = /^image\/(png|jpe?g|gif|webp)$/i.test(a.type);
  const inline = raster && c.req.query('inline') === '1';
  return c.body(new Uint8Array(a.content), 200, {
    'content-type': raster || a.type.includes('/') ? a.type : 'application/octet-stream',
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(a.filename)}`,
    'content-security-policy': "default-src 'none'; sandbox",
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, max-age=600',
  });
});

/**
 * The conversation (from the local index + cache; `source=imap` reads it straight from IMAP). `cached=1`: at
 * once, only what's already on this Mac, without looking for newer mail; the UI shows it while the normal
 * request runs. Messages whose text isn't downloaded yet have `pending`; an unknown conversation is [].
 */
/** With `?profile=`: the asked-for message must be in it (else 404), and only the profile's messages are listed. */
app.get('/api/thread', async (c) => {
  const profile = scopeOf(c);
  const ref = refParam(c);
  const thread = (await (c.req.query('cached') === '1' ? getCachedThread(ref) : getThread(ref, 30, { source: c.req.query('source') === 'imap' ? 'imap' : undefined }))).map(withReplies);
  if (!profile) return c.json(thread);
  const asked = inbox.find(ref) ?? thread.find((m) => m.ref.toLowerCase() === ref.trim().toLowerCase() || m.messageId === ref.trim() || m.messageId === `<${ref.trim()}>`);
  if (asked) requireInScope(asked, profile);
  return c.json(thread.filter((m) => m.profile === profile.id));
});

/**
 * Many conversations at once, for "answer all": `{needsReply: true, mailbox?, limit?, offset?}` takes the
 * inbox's "needs reply" + "drafted" items (newest first, a page of them); `{refs: [...]}` takes given ones.
 * One index sync up front; a conversation already returned for an earlier item is listed in `skipped`.
 */
app.post('/api/threads', async (c) => {
  const { needsReply, refs, mailbox, limit = 20, offset = 0, profile: rawProfile } = await readJson<{ needsReply?: boolean; refs?: string[]; mailbox?: string; limit?: number; offset?: number; profile?: string }>(c);
  // `profile` (body, or ?profile=): only that profile's conversations and messages.
  const profile = profileParam(rawProfile ?? c.req.query('profile'));
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new ValidationError('limit must be 1–50 (page through with offset)');
  if (mailbox !== undefined && typeof mailbox !== 'string') throw new ValidationError('mailbox must be a mailbox id');
  if (refs !== undefined && (!Array.isArray(refs) || !refs.every((r) => typeof r === 'string'))) throw new ValidationError('refs must be an array of refs or Message-IDs');
  if (!Number.isInteger(offset) || offset < 0) throw new ValidationError('offset must be 0 or more');
  let items: { ref: string; messageId?: string; mailbox?: string; state?: string; from?: string; author?: string; subject?: string; person?: string }[];
  if (needsReply) {
    const mb = mailbox?.toLowerCase();
    const list = inbox
      .overview()
      .items.filter((i) => i.state === 'needs-reply' || i.state === 'drafted')
      .filter((i) => !profile || i.profile === profile.id)
      .filter((i) => !mb || i.mailbox === mb || !!i.alsoIn?.some((x) => x.mailbox === mb));
    // One person's conversations next to each other (at the place of their newest), so a page has them
    // together and they can be answered in one mail.
    const order = new Map<string, number>();
    list.forEach((i, n) => order.set(personOf(i) ?? `#${n}`, order.get(personOf(i) ?? `#${n}`) ?? n));
    items = list
      .map((i, n) => ({ i, n, at: order.get(personOf(i) ?? `#${n}`)! }))
      .sort((a, b) => a.at - b.at || a.n - b.n)
      .map(({ i }) => ({ ref: i.messageId ?? i.ref, messageId: i.messageId, mailbox: i.mailbox, state: i.state, from: i.from, author: i.author, subject: i.subject, person: personOf(i) }));
  } else if (Array.isArray(refs) && refs.length) {
    items = refs.map((ref) => ({ ref: String(ref) }));
  } else {
    throw new ValidationError('Pass {"needsReply": true} (optionally "mailbox") or {"refs": ["<ref or Message-ID>", …]}');
  }
  const page = items.slice(offset, offset + limit);
  const result = await getThreads(page.map((i) => i.ref));
  const byRef = new Map(page.map((i) => [i.ref, i]));
  const threads = result.threads.map((t) => ({ ...byRef.get(t.ref), messages: t.messages.map(withReplies) }));
  // Given refs: a conversation of another profile is an error entry, not a silently filtered one.
  const outside = profile ? threads.filter((t) => !t.messages.some((m) => m.profile === profile.id)) : [];
  return c.json({
    total: items.length,
    offset,
    limit,
    next: offset + limit < items.length ? offset + limit : null,
    syncedAt: result.syncedAt,
    threads: threads.filter((t) => !outside.includes(t)).map((t) => (profile ? { ...t, messages: t.messages.filter((m) => m.profile === profile.id) } : t)),
    skipped: result.skipped,
    errors: [...result.errors, ...outside.map((t) => ({ ref: t.ref, error: `not in profile ${profile!.id}` }))],
  });
});

/** The local index and message cache: sizes, sync state, and per mailbox how many history bodies are still to download. */
app.get('/api/cache', (c) => {
  // With `?profile=`: only that profile's mailboxes (the message cache's totals aren't per mailbox).
  const profile = scopeOf(c);
  const only = <T>(byMailbox: Record<string, T>) => (profile ? Object.fromEntries(Object.entries(byMailbox).filter(([id]) => profile.mailboxes.includes(id))) : byMailbox);
  return c.json({ messages: messageCache.stats(), index: only(indexStats()), history: { days: config.history.days, warm: config.history.warm, left: only(people.warmStatus()) }, ...(profile ? { profile: profile.id } : {}) });
});

// ---- people ----

/** The person a request names: `?address=`, or `?ref=` (a message: its sender, or for the owner's own mail its recipient). */
async function personParam(c: Context, profile?: ProfileConfig): Promise<string> {
  const address = c.req.query('address');
  if (address) {
    const bare = address.trim().replace(/^.*<([^>]+)>$/, '$1').toLowerCase();
    if (!isAddress(bare)) throw new ValidationError(`"${address}" is not an email address`);
    return bare;
  }
  const ref = c.req.query('ref');
  if (!ref) throw new ValidationError('Pass ?address=<email> or ?ref=<ref or Message-ID>');
  const who = personOf(requireInScope(inbox.find(ref) ?? (await getMessage(ref)), profile));
  if (!who) throw new ValidationError(`${ref} has no sender or recipient other than you`);
  return who;
}

/**
 * Everything about one person (see people.ts). `messages=1`: each conversation's messages; `text=1`: and
 * their text for the history period; `fresh=1`: sync a stale index first (the owner's latest mail from Apple Mail).
 */
app.get('/api/person', async (c) => {
  const profile = scopeOf(c);
  const flag = (name: string) => c.req.query(name) === '1';
  const text = flag('text');
  return c.json({ ...(await people.view(await personParam(c, profile), { messages: text || flag('messages'), text, fresh: flag('fresh'), profile: profile?.id })), profile: profile?.id });
});

/** People and conversations whose names, addresses or subject contain every word of `q`, from the local index (search.ts). */
app.get('/api/search', (c) => {
  const profile = scopeOf(c);
  const q = (c.req.query('q') ?? '').trim();
  if (q.length < 2) throw new ValidationError('Pass ?q= with at least 2 characters');
  if (q.length > 200) throw new ValidationError('The search text can have at most 200 characters');
  return c.json(search.find(q, profile?.id));
});

/** The owner's note about a person, shown to Claude with every draft to them: `{address, note}` (empty removes it). */
app.post('/api/person/note', async (c) => {
  const { address, note } = await readJson<{ address?: string; note?: string }>(c);
  if (typeof address !== 'string' || typeof note !== 'string') throw new ValidationError('Pass {"address": "<email>", "note": "<text>"} (an empty note removes it)');
  return c.json({ address: address.trim().toLowerCase(), note: people.setNote(address, note) ?? null });
});

/** Empties the message cache (`{index: true}`: the index too; it's rebuilt by the next syncs). */
app.post('/api/cache/clear', async (c) => {
  const { index } = await readJson<{ index?: boolean }>(c);
  const removed = messageCache.clear();
  if (index) mailIndex.clear();
  return c.json({ removed, index: !!index });
});

// ---- work: who works on what (src/work.ts) ----

const workEntry = (r: WorkRecord) => ({ ...r, profile: workProfile(r), mails: r.mailIds.flatMap((id) => { const m = store.get(id); return m ? [{ id: m.id, status: m.status, subject: m.subject }] : []; }) });

/** Conversations and mails being worked on, newest first (`?all=1`: also finished ones and ones only linked to a session). */
app.get('/api/work', (c) => {
  const profile = scopeOf(c);
  const all = c.req.query('all') === '1';
  return c.json(work.all().filter((r) => all || (r.status && r.status !== 'done')).map(workEntry).filter((r) => !profile || r.profile === profile.id));
});

/** A message by ref or Message-ID, without IMAP when the inbox view or the index knows it. */
async function workMessage(ref: string): Promise<{ message: WorkMessage; inInbox: boolean; profile: string }> {
  const id = ref.trim();
  const report = reports.find(id);
  // Not `inInbox`: archiving its mail copy on the phone doesn't finish the work on it.
  if (report) return { message: { messageId: report.messageId, subject: report.subject, mailbox: report.mail.mailbox }, inInbox: false, profile: report.profile };
  const shown = inbox.find(id);
  const located = shown ? undefined : mailIndex.find(id.startsWith('<') ? id : `<${id}>`)[0];
  const m = shown ?? (located ? { ...located.entry, mailbox: located.mailbox } : await getMessage(id));
  if (!m.messageId) throw new ValidationError(`${ref} has no Message-ID, so it can't be tracked`);
  const own = !!m.from && ownAddresses().has(bareAddress(m.from));
  const { messageId, inReplyTo, references, from, subject, mailbox } = m;
  return { message: { messageId, inReplyTo, references, from, subject, mailbox, own }, inInbox: !!shown, profile: located ? scope.ofEntry(located.mailbox, located.entry) : messageProfile(m as ScopedMessage) };
}

/**
 * `{ref | mailId, status: "in-progress"|"waiting"|"done"|null, note?, profile?}`: only a marker, the mail
 * and the mailbox stay as they are. From the CLI in a Claude Code session, the session is linked too;
 * `other` is another session that had it in progress.
 */
app.post('/api/work', async (c) => {
  const { ref, mailId, status, note, profile: rawProfile, ...unknown } = await readJson<Record<string, unknown>>(c);
  if (Object.keys(unknown).length) throw new ValidationError(`Unknown field(s): ${Object.keys(unknown).join(', ')} (allowed: ref or mailId, status, note, profile)`);
  if ((ref === undefined) === (mailId === undefined)) throw new ValidationError('Pass exactly one of "ref" (a mailbox message) or "mailId" (a Mailordomo mail)');
  if (status !== null && !WORK_STATUSES.includes(status as WorkStatus)) throw new ValidationError(`status must be one of ${WORK_STATUSES.join(', ')} or null`);
  if (note !== undefined && typeof note !== 'string') throw new ValidationError('"note" must be text');
  const expected = profileParam(rawProfile);
  const sameProfile = (actual: string, what: string) => {
    if (expected && actual !== expected.id) throw new HttpError(409, `${what} belongs to profile ${actual}, not ${expected.id} (pass --profile ${actual} if that's meant)`);
  };
  const options = { session: sessionOf(c), note };
  if (mailId !== undefined) {
    const mail = store.get(Number(mailId));
    if (!mail) throw new HttpError(404, `Mail #${String(mailId)} not found`);
    sameProfile(mailProfile(mail), `Mail #${mail.id}`);
    return c.json({ subject: mail.subject, ...work.set({ mail }, mailProfile(mail), status as WorkStatus | null, options) });
  }
  if (typeof ref !== 'string' || !ref.trim()) throw new ValidationError('"ref" must be a ref or Message-ID');
  const { message, inInbox, profile } = await workMessage(ref);
  sameProfile(profile, ref);
  return c.json({ subject: message.subject, ...work.set({ message, inInbox }, profile, status as WorkStatus | null, options) });
});

// ---- follow-ups ----

const findFollowUp = (c: Context, profile?: ProfileConfig): FollowUp => {
  const f = followUps.get(parseFollowUpId(c.req.param('id')));
  if (!f || (profile && followUpProfile(f) !== profile.id)) throw new HttpError(404, `Follow-up ${c.req.param('id')} not found${f ? ` in profile ${profile!.id}` : ''}`);
  return f;
};

/** `?status=open,draft` (default: open and draft; `all` for everything), `?mailId=12`, `?profile=<id>`. */
app.get('/api/followups', (c) => {
  const profile = scopeOf(c);
  const status = c.req.query('status');
  const mailId = c.req.query('mailId');
  const statuses = status === 'all' ? undefined : (status ?? 'open,draft').split(',');
  const list = followUps
    .all()
    .filter((f) => !statuses || statuses.includes(f.status))
    .filter((f) => !mailId || f.mailId === Number(mailId) || f.resolvedBy === Number(mailId))
    .filter((f) => !profile || followUpProfile(f) === profile.id)
    .sort((a, b) => a.dueAt.localeCompare(b.dueAt) || a.id - b.id);
  return c.json(list.map((f) => followUpView(f)));
});

app.get('/api/followups/:id', (c) => c.json(followUpView(findFollowUp(c, scopeOf(c)), { events: true })));

/** A follow-up on a Mailordomo mail (`mailId`) or on a message in the mailbox (`ref`: inbox:12 or a Message-ID). */
app.post('/api/followups', async (c) => {
  const { mailId, ref, profile: rawProfile, ...rest } = await readJson<Record<string, unknown>>(c);
  const allowed = ['kind', 'what', 'due', 'note', 'resolvedBy'];
  const unknown = Object.keys(rest).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new ValidationError(`Unknown field(s): ${unknown.join(', ')} (allowed: mailId or ref, profile, ${allowed.join(', ')})`);
  if ((mailId === undefined) === (ref === undefined)) throw new ValidationError('Pass exactly one of "mailId" (a Mailordomo mail) or "ref" (a mailbox message)');
  // `profile`: the one the caller works in. The follow-up takes its mail's or message's profile; another one is refused.
  const expected = profileParam(rawProfile);
  const sameProfile = (actual: string, what: string) => {
    if (expected && actual !== expected.id) throw new HttpError(409, `${what} belongs to profile ${actual}, not ${expected.id}; a follow-up stays in its mail's profile (pass --profile ${actual} if that's meant)`);
  };
  const resolving = rest.resolvedBy === undefined || rest.resolvedBy === null || rest.resolvedBy === '' ? undefined : store.get(Number(String(rest.resolvedBy).replace(/^#/, '')));
  let f: FollowUp;
  if (mailId !== undefined) {
    const mail = store.get(Number(String(mailId).replace(/^#/, '')));
    if (!mail) throw new HttpError(404, `Mail #${String(mailId)} not found`);
    sameProfile(mailProfile(mail), `Mail #${mail.id}`);
    if (resolving && mailProfile(resolving) !== mailProfile(mail)) throw new ValidationError(`Mail #${resolving.id} is in profile ${mailProfile(resolving)}; it can't resolve a follow-up of profile ${mailProfile(mail)}`);
    f = followUps.create(rest, { mail }, c.req.header('x-mailer-source'));
    store.record(mail, 'follow-ups', `F${f.id} ${f.kind}: ${f.what}`);
  } else {
    followUps.validate(rest);
    const message = await getMessage(String(ref));
    const profile = messageProfile(message);
    sameProfile(profile, String(ref));
    if (resolving && mailProfile(resolving) !== profile) throw new ValidationError(`Mail #${resolving.id} is in profile ${mailProfile(resolving)}; it can't resolve a follow-up of profile ${profile}`);
    f = followUps.create(rest, { message, profile }, c.req.header('x-mailer-source'));
  }
  return c.json(followUpView(f), 201);
});

/** Edit what/due/kind/note/resolvedBy. A new `due` is also how a follow-up is snoozed. */
app.patch('/api/followups/:id', async (c) => {
  const f = findFollowUp(c);
  if (f.status === 'done' || f.status === 'cancelled') throw new HttpError(409, `F${f.id} is ${f.status}; reopen it first`);
  const raw = await readJson<Record<string, unknown>>(c);
  const allowed = ['kind', 'what', 'due', 'note', 'resolvedBy'];
  const unknown = Object.keys(raw).filter((k) => !allowed.includes(k) && k !== 'id');
  if (unknown.length) throw new ValidationError(`Unknown field(s): ${unknown.join(', ')} (allowed: ${allowed.join(', ')})`);
  // Only a mail of the follow-up's own profile resolves it.
  const resolving = raw.resolvedBy === undefined || raw.resolvedBy === null || raw.resolvedBy === '' ? undefined : store.get(Number(String(raw.resolvedBy).replace(/^#/, '')));
  if (resolving && mailProfile(resolving) !== followUpProfile(f)) throw new ValidationError(`Mail #${resolving.id} is in profile ${mailProfile(resolving)}; it can't resolve F${f.id} (profile ${followUpProfile(f)})`);
  followUps.update(f, raw);
  return c.json(followUpView(f));
});

/** A new due date counted from now (`{due: "3wd"}`), even when the spec is the same as before. */
app.post('/api/followups/:id/snooze', async (c) => {
  const f = findFollowUp(c);
  if (f.status !== 'open') throw new HttpError(409, `F${f.id} is ${f.status}; only an open follow-up can be snoozed`);
  const { due } = await readJson<{ due?: string }>(c);
  if (!due) throw new ValidationError('Pass {"due": "<when>"}, e.g. 3wd, mon or 2026-10-20');
  followUps.snooze(f, due);
  return c.json(followUpView(f));
});

/** Undo of the last snooze: the old due date, and the reply it set aside. */
app.post('/api/followups/:id/unsnooze', (c) => {
  const f = findFollowUp(c);
  followUps.unsnooze(f);
  return c.json(followUpView(f));
});

app.post('/api/followups/:id/done', async (c) => {
  const f = findFollowUp(c);
  const { resolution } = await readJson<{ resolution?: string }>(c);
  followUps.close(f, 'done', resolution);
  return c.json(followUpView(f));
});

app.post('/api/followups/:id/cancel', async (c) => {
  const f = findFollowUp(c);
  const { resolution } = await readJson<{ resolution?: string }>(c);
  followUps.close(f, 'cancelled', resolution);
  return c.json(followUpView(f));
});

app.post('/api/followups/:id/reopen', (c) => {
  const f = findFollowUp(c);
  followUps.reopen(f);
  return c.json(followUpView(f));
});

/** `{mailbox}` pauses or resumes only that mailbox's sending; without it, the whole queue. */
const queueMailbox = async (c: Context) => {
  const { mailbox } = await readJson<{ mailbox?: string }>(c);
  if (!mailbox) return undefined;
  const mb = findMailbox(mailbox) ?? (queue.status().mailboxes.some((m) => m.id === mailbox) ? mailboxOf({ mailbox }) : undefined);
  if (!mb) throw new ValidationError(`No mailbox "${mailbox}"`);
  return mb;
};

app.post('/api/queue/pause', async (c) => {
  const mb = await queueMailbox(c);
  queue.pause(mb ? 'Paused by you' : undefined, mb);
  return c.json(queue.status());
});

app.post('/api/queue/resume', async (c) => {
  queue.resume((await queueMailbox(c))?.id);
  return c.json(queue.status());
});

/** SMTP + IMAP login of every mailbox (or `{mailbox}`), sending nothing. */
app.post('/api/check', async (c) => {
  const { mailbox } = await readJson<{ mailbox?: string }>(c);
  const list = mailbox ? [findMailbox(mailbox)] : config.mailboxes;
  if (list.some((m) => !m)) throw new ValidationError(`No mailbox "${mailbox}"`);
  const results = await Promise.all(list.map(async (mb) => ({ mailbox: mb!.id, address: mb!.from.address, ...(await checkConnections(mb!)) })));
  return c.json({ mailboxes: results });
});

// ---- backup (src/backup.ts) ----

const backup = new Backup({
  home: config.home,
  dataDir: config.dataDir,
  dir: config.backup.dir ?? DEFAULT_BACKUP_DIR,
  // The default folder is on iCloud Drive: without it the backup fails instead of making the folder.
  requireDir: config.backup.dir ? undefined : ICLOUD_DRIVE,
  keep: config.backup.keep,
  timezone: config.owner.timezone,
  notify: (message) => notify(message, { title: 'Mailordomo — backup' }),
});

/** Last backup and where they go. */
app.get('/api/backup', (c) => c.json({ enabled: config.backup.enabled, dir: config.backup.dir ?? DEFAULT_BACKUP_DIR, keep: config.backup.keep, last: backup.last }));

/** A backup now (`mailordomo backup`). Refused when backups are off (BACKUP=0, or a dry run without BACKUP=1). */
app.post('/api/backup', async (c) => {
  if (!config.backup.enabled) throw new HttpError(409, 'Backups are off on this instance (BACKUP=0, or a dry run: set BACKUP=1 and a BACKUP_DIR of its own)');
  try {
    return c.json(await backup.run());
  } catch (err) {
    return c.json({ error: (err as Error).message }, 500);
  }
});

// ---- quick replies (src/quickreply.ts) ----

const quickMessage = (m: { messageId?: string; date?: string; from?: string; author?: string; to: string[]; subject: string; text: string; attachments: { filename: string }[] }): QuickMessage => ({
  messageId: m.messageId,
  date: m.date,
  from: m.from,
  author: m.author,
  to: m.to,
  subject: m.subject,
  text: m.text,
  attachments: m.attachments.map((a) => ({ filename: a.filename })),
});

// The model only writes words: every read and write below is Mailordomo's own code, with its checks.
const quickReplies = new QuickReplies({
  original: async (ref): Promise<QuickOriginal> => {
    const m = await getMessage(ref);
    if (!m.messageId) throw new QuickReplyError(400, `${ref} has no Message-ID, so a reply can't be threaded to it`);
    const report = reports.info(m.messageId);
    if (report) throw new QuickReplyError(400, `This is a report of your own job "${report.name}": there is nobody to answer`);
    return { ...quickMessage(m), messageId: m.messageId, profile: messageProfile(m), inReplyTo: m.inReplyTo, references: m.references };
  },
  thread: async (original) => (await getThread(original.messageId, 30)).filter((m) => messageProfile(m) === original.profile).map(quickMessage),
  followUps: (original) =>
    followUps.forMessage({ messageId: original.messageId, inReplyTo: original.inReplyTo, references: original.references, from: original.author ?? original.from, subject: original.subject }, original.profile)
      .map((f) => ({ id: f.id, kind: f.kind, what: f.what })),
  existingReply: (messageId) => repliesTo(messageId)[0],
  personNote: (address) => people.note(address)?.text,
  createReply: async ({ inReplyTo, profile, body, context, resolves }) =>
    (await createDrafts([{ inReplyTo, profile, body, context, resolves: resolves.map((id) => `F${id}`) }], 'quick-reply')).created[0],
  updateDraft: (mail, fields) => editMail(mail, fields),
  mail: (id) => store.get(id),
  mails: () => store.all(),
  remember: (mail, session, detail) => {
    mail.quickReply = session;
    store.record(mail, 'quick-reply', detail);
    work.link(mail, mailProfile(mail), sessionRef(session.session, session.cwd));
  },
});

const presetParam = (v: unknown) => {
  if (v !== undefined && v !== null && typeof v !== 'string') throw new ValidationError('"preset" must be a preset id');
  return (v as string | undefined) || undefined;
};

/** Running and recent quick replies (the last hour), for the UI. */
app.get('/api/quick-replies', (c) => c.json({ runs: quickReplies.list() }));

/** `{ref, notes?, preset?}`: Claude drafts a reply to that message; the draft appears in Drafts. */
app.post('/api/quick-replies', async (c) => {
  const { ref, notes, preset, ...unknown } = await readJson<Record<string, unknown>>(c);
  if (Object.keys(unknown).length) throw new ValidationError(`Unknown field(s): ${Object.keys(unknown).join(', ')} (allowed: ref, notes, preset)`);
  if (typeof ref !== 'string' || !ref.trim()) throw new ValidationError('"ref" must name the message to answer (a ref or Message-ID)');
  return c.json(await quickReplies.start(ref.trim(), (notes ?? '') as string, presetParam(preset)), 202);
});

app.post('/api/quick-replies/:id/cancel', (c) => c.json(quickReplies.cancel(c.req.param('id'))));

/** `{instruction, preset?}`: Claude changes this reply draft (continuing its session when it has one). */
app.post('/api/mails/:id/quick-reply', async (c) => {
  const mail = findMail(c);
  const { instruction, preset, ...unknown } = await readJson<Record<string, unknown>>(c);
  if (Object.keys(unknown).length) throw new ValidationError(`Unknown field(s): ${Object.keys(unknown).join(', ')} (allowed: instruction, preset)`);
  return c.json(quickReplies.revise(mail.id, instruction as string, presetParam(preset)), 202);
});

// ---- lifecycle ----

// A cached message is dropped once it's in none of the (fully indexed) mailboxes any more.
messageCache.isGone = (messageId) => config.mailboxes.every((mb) => mb.problem || mailIndex.complete(mb.id)) && !mailIndex.has(messageId);
messageCache.start();
queue.start();
inbox.start();
followUps.start();
people.start();
triage.start();
if (config.backup.enabled) backup.start();
void takeQueued();
const reportTimers = [setInterval(() => void takeQueued(), 60_000), setInterval(checkMissed, 15 * 60_000)];
const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  console.log(`Mailordomo listening on http://localhost:${info.port}${config.dryRun ? ' (DRY RUN — nothing is really sent)' : ''}`);
});

const shutdown = async () => {
  queue.stop();
  reportTimers.forEach((t) => clearInterval(t));
  messageCache.stop();
  inbox.stop();
  followUps.stop();
  people.stop();
  triage.stop();
  quickReplies.stop();
  backup.stop();
  // Let an in-flight send finish so it does not end up "interrupted".
  for (let i = 0; i < 120 && queue.status().state === 'sending'; i++) await new Promise((r) => setTimeout(r, 500));
  server.close();
  await closeConnections();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
