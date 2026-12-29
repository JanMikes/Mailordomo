// Who works on what: a status the Claude session (or the owner) puts on a conversation or a mail ("In
// progress", "Waiting for you", "Done"), and the Claude Code sessions that worked on it, so the owner can
// find the one to go back to. It is only a marker next to the mail's and the inbox's own states: it never
// hides, archives, approves or sends anything. Stored in <data>/work.json, one record per conversation
// (matched by Message-ID) or new mail (by its id). A record outlives its status: the sessions stay findable.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';
import { answeredBy } from './duplicates.ts';
import { emitChange } from './events.ts';
import type { Mail } from './store.ts';

export type WorkStatus = 'in-progress' | 'waiting' | 'done';
export const WORK_STATUSES: WorkStatus[] = ['in-progress', 'waiting', 'done'];
const ACTIVE: (WorkStatus | undefined)[] = ['in-progress', 'waiting'];

/** A Claude Code session: `claude --resume <id>` in `cwd` opens it again. */
export interface SessionRef {
  id: string;
  cwd: string;
}

export interface WorkSession extends SessionRef {
  startedAt: string;
  lastAt: string;
}

export interface WorkRecord {
  id: number;
  status?: WorkStatus;
  /** When the status was set. */
  since?: string;
  /** The session that set it; none = the owner, or Mailordomo (the mail was sent). */
  by?: string;
  /** What the session says it's doing or waiting for. */
  note?: string;
  /** Messages of the conversation: worked on, or sent by us. */
  messageIds: string[];
  /** Mailordomo mails made or changed by the sessions. */
  mailIds: number[];
  sessions: WorkSession[];
  subject: string;
  /** The first message's sender and mailbox, for working out its profile when there is no mail. */
  from?: string;
  mailbox?: string;
  profile?: string;
  /** One of its messages was in the inbox view: when they're all gone from it, the work is over. */
  inInbox?: boolean;
  updatedAt: string;
}

/** What the API shows on a message or mail. */
export type WorkView = Pick<WorkRecord, 'id' | 'status' | 'since' | 'by' | 'note' | 'sessions'>;

/** The message a status is set on. `own`: the owner wrote it (then what it replies to is the same conversation). */
export interface WorkMessage {
  messageId: string;
  inReplyTo?: string;
  references?: string[];
  from?: string;
  subject: string;
  mailbox?: string;
  own?: boolean;
}

const KEEP_MS = 90 * 86_400_000;
const MAX_SESSIONS = 20;
const now = () => new Date().toISOString();
const add = <T>(list: T[], ...values: (T | undefined)[]) => {
  for (const v of values) if (v !== undefined && !list.includes(v)) list.push(v);
};

/** Both end up in a command the owner pastes into a terminal, so they're checked strictly. Undefined when they aren't valid. */
export function sessionRef(id: string | undefined, cwd: string | undefined): SessionRef | undefined {
  if (!id || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return undefined;
  if (!cwd || !path.isAbsolute(cwd) || cwd.length > 1000 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(cwd)) return undefined;
  return { id, cwd };
}

export class Work {
  private records: WorkRecord[] = [];
  /** Records by Message-ID and by mail id, newest first: every listed mail and message is looked up. Rebuilt after a save. */
  private index: { messages: Map<string, WorkRecord[]>; mails: Map<number, WorkRecord> } | undefined;
  private readonly file: string;
  private readonly auditFile: string;
  /** A record's profile (set by the server: its mail's, else its message's). */
  profileOf: (r: WorkRecord) => string | undefined = (r) => r.profile;

  constructor(dataDir = config.dataDir) {
    this.file = path.join(dataDir, 'work.json');
    this.auditFile = path.join(dataDir, 'audit.jsonl');
    try {
      this.records = (JSON.parse(fs.readFileSync(this.file, 'utf8')) as { records?: WorkRecord[] }).records ?? [];
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        // Keep the damaged file: the next save would overwrite it.
        console.error('Unreadable work.json, starting empty (kept as work.json.bad):', err);
        fs.renameSync(this.file, `${this.file}.bad`);
      }
    }
  }

  all(): WorkRecord[] {
    return [...this.records].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private lookup() {
    if (this.index) return this.index;
    const index = { messages: new Map<string, WorkRecord[]>(), mails: new Map<number, WorkRecord>() };
    for (const r of this.all()) {
      for (const id of r.messageIds) index.messages.set(id, [...(index.messages.get(id) ?? []), r]);
      for (const id of r.mailIds) if (!index.mails.has(id)) index.mails.set(id, r);
    }
    return (this.index = index);
  }

  private save(r: WorkRecord, event: string, detail?: string) {
    r.updatedAt = now();
    this.index = undefined;
    const oldest = Date.now() - KEEP_MS;
    this.records = this.records.filter((x) => Date.parse(x.updatedAt) >= oldest);
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ records: this.records }, null, 2), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
    fs.appendFileSync(this.auditFile, JSON.stringify({ at: r.updatedAt, type: event, ...(detail ? { detail } : {}), work: r.id, subject: r.subject }) + '\n');
    emitChange();
  }

  private create(fields: Partial<WorkRecord> & { subject: string }): WorkRecord {
    const r: WorkRecord = { messageIds: [], mailIds: [], sessions: [], updatedAt: now(), ...fields, id: this.records.reduce((n, x) => Math.max(n, x.id), 0) + 1 };
    this.records.push(r);
    return r;
  }

  /**
   * The conversation's record in this profile: by the message itself, else by what it replies to (only
   * ids the record holds, so answers to one mass mailing don't share a record). The newest one wins.
   */
  private byMessage(m: { messageId?: string; inReplyTo?: string; references?: string[] }, profile: string | undefined): WorkRecord | undefined {
    const { messages } = this.lookup();
    const newest = (ids: (string | undefined)[]) =>
      ids
        .flatMap((id) => (id && messages.get(id)) || [])
        .filter((r) => !profile || this.profileOf(r) === profile)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    return newest([m.messageId]) ?? newest([m.inReplyTo, ...(m.references ?? [])]);
  }

  private byMail(mail: Mail, profile: string | undefined): WorkRecord | undefined {
    return (
      this.lookup().mails.get(mail.id) ??
      (mail.reply ? this.byMessage({ messageId: mail.reply.messageId, references: [...(mail.covers ?? []).map((c) => c.messageId), ...mail.reply.references] }, profile) : undefined)
    );
  }

  private view(r: WorkRecord, status: WorkStatus | undefined): WorkView {
    return { id: r.id, status, ...(status ? { since: r.since, by: r.by, note: r.note } : {}), sessions: r.sessions };
  }

  /** For a mailbox message. "Done" belongs to the messages it was done for: a newer one in the conversation is new work. */
  forMessage(m: { messageId?: string; inReplyTo?: string; references?: string[] }, profile: string | undefined): WorkView | undefined {
    const r = this.records.length ? this.byMessage(m, profile) : undefined;
    if (!r) return undefined;
    return this.view(r, r.status === 'done' && !r.messageIds.includes(m.messageId ?? '') ? undefined : r.status);
  }

  /** For a mail. One that's sent or discarded isn't what's being worked on when its conversation is in progress again. */
  forMail(mail: Mail, profile: string | undefined): WorkView | undefined {
    const r = this.records.length ? this.byMail(mail, profile) : undefined;
    const over = mail.status === 'sent' || mail.status === 'discarded';
    return r && this.view(r, over && ACTIVE.includes(r.status) ? undefined : r.status);
  }

  private touch(r: WorkRecord, session: SessionRef | undefined): boolean {
    if (!session) return false;
    const known = r.sessions.find((s) => s.id === session.id);
    if (known) {
      known.lastAt = now();
      return false;
    }
    r.sessions = [...r.sessions, { ...session, startedAt: now(), lastAt: now() }].slice(-MAX_SESSIONS);
    return true;
  }

  /** New messages in a finished conversation: what was done doesn't cover them. */
  private addMessages(r: WorkRecord, ids: (string | undefined)[]) {
    const before = r.messageIds.length;
    add(r.messageIds, ...ids);
    if (r.messageIds.length > before && r.status === 'done') this.setStatus(r, undefined);
  }

  private setStatus(r: WorkRecord, status: WorkStatus | undefined, by?: string, note?: string) {
    if (r.status !== status || r.by !== by) r.since = status ? now() : undefined;
    r.status = status;
    r.by = status ? by : undefined;
    r.note = status ? note : undefined;
  }

  private recordFor(target: { mail: Mail } | { message: WorkMessage; inInbox: boolean }, profile: string): WorkRecord {
    if ('mail' in target) {
      const { mail } = target;
      const r = this.byMail(mail, profile) ?? this.create({ subject: mail.subject, profile, mailbox: mail.reply?.mailbox, from: mail.reply?.from });
      if (!r.mailIds.includes(mail.id)) {
        r.mailIds.push(mail.id);
        if (r.status === 'done') this.setStatus(r, undefined);
      }
      this.addMessages(r, answeredBy(mail));
      return r;
    }
    const { message: m, inInbox } = target;
    const r = this.byMessage(m, profile) ?? this.create({ subject: m.subject, profile, mailbox: m.mailbox, from: m.from });
    this.addMessages(r, [m.messageId, m.own ? m.inReplyTo : undefined]);
    if (inInbox) r.inInbox = true;
    return r;
  }

  /**
   * Sets the status (null clears it; the sessions stay). Returns the view and, when another session had
   * it in progress, that one's: the caller should know it isn't alone.
   */
  set(target: { mail: Mail } | { message: WorkMessage; inInbox: boolean }, profile: string, status: WorkStatus | null, { session, note }: { session?: SessionRef; note?: string } = {}): { work: WorkView; other?: WorkSession } {
    const r = this.recordFor(target, profile);
    const other = r.status === 'in-progress' && r.by && session && r.by !== session.id ? r.sessions.find((s) => s.id === r.by) : undefined;
    this.touch(r, session);
    this.setStatus(r, status ?? undefined, session?.id, note?.replace(/\s+/g, ' ').trim().slice(0, 300) || undefined);
    this.save(r, 'work', [status ?? 'cleared', session ? `session ${session.id}` : 'by the owner'].join(' · '));
    return { work: this.view(r, r.status), other };
  }

  /** A session made or changed this mail: remembered without touching the status. */
  link(mail: Mail, profile: string, session: SessionRef | undefined) {
    if (!session) return;
    const r = this.recordFor({ mail }, profile);
    const added = this.touch(r, session);
    this.save(r, 'work', added ? `session ${session.id} linked to #${mail.id}` : `session ${session.id} worked on #${mail.id}`);
  }

  /** The mail went out: the work it answers is done. Its Message-ID joins, so their next reply finds the sessions. */
  onMailSent(mail: Mail) {
    const answered = answeredBy(mail);
    for (const r of this.records.filter((x) => x.mailIds.includes(mail.id) || x.messageIds.some((id) => answered.includes(id)))) {
      add(r.messageIds, mail.messageId);
      if (ACTIVE.includes(r.status)) this.setStatus(r, 'done', undefined, `#${mail.id} sent`);
      this.save(r, 'work', `${r.status ?? 'no status'} · #${mail.id} sent`);
    }
  }

  /** The draft it waited on was discarded, and no other mail for it is open: nothing waits for the owner any more. */
  onMailDiscarded(mail: Mail, openMail: (id: number) => boolean) {
    const r = this.lookup().mails.get(mail.id);
    if (r?.status !== 'waiting' || r.mailIds.some(openMail)) return;
    this.setStatus(r, undefined);
    this.save(r, 'work', `cleared · #${mail.id} discarded`);
  }

  /** The owner settled the message another way ("No reply needed", archived). */
  finish(m: { messageId?: string; inReplyTo?: string; references?: string[] }, profile: string | undefined, note: string) {
    const r = this.byMessage(m, profile);
    if (!r || !ACTIVE.includes(r.status)) return;
    add(r.messageIds, m.messageId);
    this.setStatus(r, 'done', undefined, note);
    this.save(r, 'work', `done · ${note}`);
  }

  /** finish() taken back: what it said before isn't known any more, so there's no status. */
  unfinish(m: { messageId?: string }, profile: string | undefined, note: string) {
    const r = this.byMessage(m, profile);
    if (r?.status !== 'done' || r.by || r.note !== note) return;
    this.setStatus(r, undefined);
    this.save(r, 'work', 'cleared · undone');
  }

  /**
   * After a poll that read every inbox: work on messages that have left it (answered and archived in the
   * mail app) is over, unless a mail for it still waits (`openMail`).
   */
  checkInbox(messages: { messageId?: string; inReplyTo?: string; references?: string[] }[], openMail: (id: number) => boolean) {
    const present = new Set(messages.flatMap((m) => [m.messageId, m.inReplyTo, ...(m.references ?? [])]));
    for (const r of this.records.filter((x) => x.inInbox && ACTIVE.includes(x.status))) {
      if (r.messageIds.some((id) => present.has(id)) || r.mailIds.some(openMail)) continue;
      this.setStatus(r, 'done', undefined, 'no longer in the inbox');
      this.save(r, 'work', 'done · no longer in the inbox');
    }
  }
}
