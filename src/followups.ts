// Follow-ups: what the owner promised in a mail ("I'll send the price list by Friday") and answers they are
// waiting for ("let me know by the 15th"). A follow-up belongs to a conversation, either through an
// Mailordomo mail or through a message in the mailbox. One added to a draft is a draft too: it starts when
// the mail is sent, and a relative due date ("5wd") counts from that moment. When it's due, the owner gets
// a notification. Replies from the other side are picked up from the inbox poll.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';
import { emitChange } from './events.ts';
import { AUTO_REPLY_SUBJECT, bareOf, baseSubject, getThread, ownAddresses, type Message, type ScannedMessage } from './mailbox.ts';
import { notify } from './notify.ts';
import { ValidationError, type Mail, type MailEvent, type Store } from './store.ts';

/** `promise`: the owner owes them something. `expect`: they owe the owner an answer. */
export type FollowUpKind = 'promise' | 'expect';
export type FollowUpStatus = 'draft' | 'open' | 'done' | 'cancelled';
/** Derived for display: `after-send` (draft), `due` (due or overdue), `today` (due later today), `upcoming`, `replied`. */
export type FollowUpState = 'after-send' | 'due' | 'today' | 'upcoming' | 'replied' | 'done' | 'cancelled';

export const KINDS: FollowUpKind[] = ['promise', 'expect'];

export interface FollowUpThread {
  subject: string;
  /** The other people in the conversation, formatted ("Name <a@example.com>"). */
  people: string[];
  /** Known Message-IDs of the conversation; a message referencing one of them belongs to it. */
  messageIds: string[];
  /** The newest known message, for `mailordomo thread`, "Open in Mail" and replying. */
  anchor?: string;
}

export interface FollowUp {
  id: number;
  kind: FollowUpKind;
  status: FollowUpStatus;
  /** What is promised or expected, e.g. "send the price list". */
  what: string;
  /** The due date as given: "5wd", "3d", "fri", "2026-10-12", "2026-10-12 14:00". */
  due: string;
  /** When it's due. For a draft with a relative `due` it's provisional until the mail is sent. */
  dueAt: string;
  /** Internal note (why, what was agreed). */
  note?: string;
  /** The Mailordomo mail this belongs to. A draft follow-up starts when that mail is sent. */
  mailId?: number;
  thread: FollowUpThread;
  /** For one created on a mailbox message: the mailbox it was in (none = the primary one). */
  mailbox?: string;
  /** For one created on a mailbox message: that message's profile. One on a mail follows the mail's profile. */
  profile?: string;
  /** A Mailordomo mail that delivers it (or nudges): when that mail is sent, this follow-up is done. */
  resolvedBy?: number;
  /** For `expect`: a message from the other side that arrived after `replySince`. */
  reply?: { ref: string; messageId?: string; from?: string; date?: string; snippet?: string };
  /** Only messages newer than this count as a reply (moved forward when a reply is set aside). */
  replySince?: string;
  /** Replies the owner set aside by snoozing (by Message-ID; their Date may be ahead of this Mac's clock). */
  setAside?: string[];
  /** Set when it was cancelled because its mail was discarded; restoring the mail brings it back. */
  cancelledWithMail?: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  remindedAt?: string;
  closedAt?: string;
  resolution?: string;
  events: MailEvent[];
}

export interface FollowUpInput {
  kind?: unknown;
  what?: unknown;
  due?: unknown;
  note?: unknown;
  resolvedBy?: unknown;
}

const now = () => new Date().toISOString();
const DUE_HOUR = 9;
const WEEKDAYS: Record<string, number> = { sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tuesday: 2, wed: 3, wednesday: 3, thu: 4, thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6 };

const atHour = (d: Date, hour: number, minute = 0) => {
  const r = new Date(d);
  r.setHours(hour, minute, 0, 0);
  return r;
};
const addDays = (d: Date, n: number) => {
  const r = new Date(d);
  r.setDate(r.getDate() + n);
  return r;
};

/** `5d`, `2w`, `3wd` (working days) and `4h` count from `base` (when the mail is sent); everything else is a date. */
export const isRelativeDue = (spec: string) => /^\+?\d{1,3}\s*(h|d|w|wd|bd)$/i.test(spec.trim());

/**
 * When something is due. Days without a time mean 9:00 local time (the Mac's).
 * Accepts `Nh`, `Nd`, `Nw`, `Nwd`; `today` (17:00), `tomorrow`, weekday names (the next one,
 * never today); `2026-10-12` or `2026-10-12 14:00`; and `12. 10.` / `12. 10. 2026`.
 */
export function parseDue(spec: string, base = new Date()): Date {
  const s = spec.trim().toLowerCase();
  const bad = () => new ValidationError(`Invalid due "${spec}". Use e.g. 3d, 5wd (working days), 2w, 4h, tomorrow, fri, 2026-10-12, "2026-10-12 14:00" or "12. 10."`);
  const rel = s.match(/^\+?(\d{1,3})\s*(h|d|w|wd|bd)$/);
  if (rel) {
    const n = Number(rel[1]);
    if (n < 1) throw bad();
    if (rel[2] === 'h') return new Date(base.getTime() + n * 3_600_000);
    if (rel[2] === 'd' || rel[2] === 'w') return atHour(addDays(base, rel[2] === 'w' ? n * 7 : n), DUE_HOUR);
    let d = new Date(base);
    for (let left = n; left > 0; ) {
      d = addDays(d, 1);
      if (d.getDay() !== 0 && d.getDay() !== 6) left--;
    }
    return atHour(d, DUE_HOUR);
  }
  if (s === 'today') return atHour(base, 17);
  if (s === 'tomorrow') return atHour(addDays(base, 1), DUE_HOUR);
  if (s in WEEKDAYS) return atHour(addDays(base, (WEEKDAYS[s] - base.getDay() + 7) % 7 || 7), DUE_HOUR);
  const make = (y: number, mo: number, d: number, h = DUE_HOUR, mi = 0) => {
    const date = new Date(y, mo - 1, d, h, mi);
    if (date.getMonth() !== mo - 1 || date.getDate() !== d || h > 23 || mi > 59) throw bad();
    return date;
  };
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ t](\d{1,2}):(\d{2}))?$/);
  if (iso) return make(+iso[1], +iso[2], +iso[3], iso[4] ? +iso[4] : undefined, iso[5] ? +iso[5] : undefined);
  const cz = s.match(/^(\d{1,2})\.\s*(\d{1,2})\.(?:\s*(\d{4}))?(?:\s+(\d{1,2}):(\d{2}))?$/);
  if (cz) {
    const h = cz[4] ? +cz[4] : undefined;
    const mi = cz[5] ? +cz[5] : undefined;
    if (cz[3]) return make(+cz[3], +cz[2], +cz[1], h, mi);
    const date = make(base.getFullYear(), +cz[2], +cz[1], h, mi);
    // "12. 10." without a year is the next 12 October.
    return date.getTime() < atHour(base, 0).getTime() ? make(base.getFullYear() + 1, +cz[2], +cz[1], h, mi) : date;
  }
  throw bad();
}

const sameDay = (a: Date, b: Date) => a.toDateString() === b.toDateString();

export function stateOf(f: FollowUp, at = Date.now()): FollowUpState {
  if (f.status === 'draft') return 'after-send';
  if (f.status === 'done' || f.status === 'cancelled') return f.status;
  if (f.reply) return 'replied';
  const due = Date.parse(f.dueAt);
  if (due <= at) return 'due';
  return sameDay(new Date(due), new Date(at)) ? 'today' : 'upcoming';
}

export const parseFollowUpId = (raw: unknown): number => {
  const id = Number(String(raw ?? '').trim().replace(/^f/i, ''));
  if (!Number.isInteger(id) || id <= 0) throw new ValidationError(`Expected a follow-up id like F3, got "${String(raw ?? '')}"`);
  return id;
};

const nameOf = (addr: string) => addr.match(/^"?([^"<]+?)"?\s*</)?.[1] ?? addr;
const unique = (values: (string | undefined)[]) => [...new Set(values.filter(Boolean) as string[])];
const others = (addresses: (string | undefined)[]) => {
  const own = ownAddresses();
  const seen = new Set<string>();
  return addresses.filter((a): a is string => {
    if (!a || own.has(bareOf(a)) || seen.has(bareOf(a))) return false;
    seen.add(bareOf(a));
    return true;
  });
};

export function threadOfMail(mail: Mail): FollowUpThread {
  const sent = mail.status === 'sent' ? mail.messageId : undefined;
  return {
    subject: mail.subject,
    people: others([...mail.to, ...mail.cc]),
    messageIds: unique([...(mail.reply?.references ?? []), mail.reply?.messageId, sent]),
    anchor: sent ?? mail.reply?.messageId,
  };
}

export function threadOfMessage(m: Message): FollowUpThread {
  return {
    subject: m.subject,
    people: others([m.from, ...m.to, ...m.cc]),
    messageIds: unique([...m.references, m.inReplyTo, m.messageId]),
    anchor: m.messageId,
  };
}

/** A mailbox message that belongs to the follow-up's conversation (by Message-ID links, or same person and subject). */
function inThread(t: FollowUpThread, m: { messageId?: string; inReplyTo?: string; references: string[]; from?: string; subject: string }): boolean {
  if ([m.messageId, m.inReplyTo, ...m.references].some((id) => id && t.messageIds.includes(id))) return true;
  const subject = baseSubject(t.subject);
  return !!m.from && subject.length > 3 && baseSubject(m.subject) === subject && t.people.some((p) => bareOf(p) === bareOf(m.from!));
}

export class FollowUps {
  private items = new Map<number, FollowUp>();
  private nextId = 1;
  private readonly dir: string;
  private readonly auditFile: string;
  private readonly store: Store;
  private timer?: NodeJS.Timeout;
  private ticking = false;
  /** A follow-up's profile (set by the server: its mail's, else the message's it was made on). */
  profileOf?: (f: FollowUp) => string;
  /** A mailbox message's profile (set by the server: scope.ts). Only a message of the follow-up's profile is its reply. */
  messageProfileOf?: (m: ScannedMessage | Message) => string;

  constructor(store: Store, dataDir = config.dataDir) {
    this.store = store;
    this.dir = path.join(dataDir, 'followups');
    this.auditFile = path.join(dataDir, 'audit.jsonl');
    fs.mkdirSync(this.dir, { recursive: true });
    for (const file of fs.readdirSync(this.dir)) {
      if (!file.endsWith('.json')) continue;
      try {
        const f = JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf8')) as FollowUp;
        this.items.set(f.id, f);
        this.nextId = Math.max(this.nextId, f.id + 1);
      } catch (err) {
        console.error(`Skipping unreadable follow-up file ${file}:`, err);
      }
    }
  }

  start() {
    setTimeout(() => void this.tick(), 5_000);
    this.timer = setInterval(() => void this.tick(), 60_000);
  }

  stop() {
    clearInterval(this.timer);
  }

  all(): FollowUp[] {
    return [...this.items.values()].sort((a, b) => a.id - b.id);
  }

  get(id: number): FollowUp | undefined {
    return this.items.get(id);
  }

  forMail(mailId: number): FollowUp[] {
    return this.all().filter((f) => f.mailId === mailId || f.resolvedBy === mailId);
  }

  /** Open follow-ups whose conversation this message belongs to; with `profile`, only that profile's. */
  forMessage(m: { messageId?: string; inReplyTo?: string; references: string[]; from?: string; subject: string }, profile?: string): FollowUp[] {
    return this.all().filter((f) => f.status === 'open' && inThread(f.thread, m) && (!profile || !this.profileOf || this.profileOf(f) === profile));
  }

  /** The message may be a reply to `f`: same profile (when profiles are known). */
  private sameProfile(f: FollowUp, m: ScannedMessage | Message): boolean {
    return !this.profileOf || !this.messageProfileOf || this.profileOf(f) === this.messageProfileOf(m);
  }

  /** Follow-ups that are open or waiting for their mail to be sent. */
  active(): FollowUp[] {
    return this.all().filter((f) => f.status === 'open' || f.status === 'draft');
  }

  counts() {
    const states = this.all().map((f) => stateOf(f));
    const n = (s: FollowUpState) => states.filter((x) => x === s).length;
    return { due: n('due'), today: n('today'), replied: n('replied'), upcoming: n('upcoming'), afterSend: n('after-send'), attention: n('due') + n('replied') };
  }

  private persist(f: FollowUp) {
    const target = path.join(this.dir, `${String(f.id).padStart(6, '0')}.json`);
    fs.writeFileSync(`${target}.tmp`, JSON.stringify(f, null, 2));
    fs.renameSync(`${target}.tmp`, target);
  }

  /** Like `Store.record`: history on the follow-up, a line in audit.jsonl, saved, UI notified. */
  record(f: FollowUp, type: string, detail?: string) {
    const event: MailEvent = { at: now(), type, ...(detail ? { detail } : {}) };
    f.events.push(event);
    f.updatedAt = event.at;
    this.persist(f);
    fs.appendFileSync(this.auditFile, JSON.stringify({ ...event, followUp: f.id, status: f.status, what: f.what }) + '\n');
    emitChange();
  }

  /**
   * Validates kind/what/due/note/resolvedBy and applies them to `f`. Returns the changed fields.
   * An unchanged `due` is left alone: re-parsing "5wd" would count it again from now, and an old
   * date would fail the past check. `rescheduled` (a snooze) recomputes it anyway.
   */
  private apply(f: FollowUp, input: FollowUpInput, { base = new Date(), rescheduled = false } = {}): string[] {
    const changed: string[] = [];
    if (input.kind !== undefined) {
      const kind = String(input.kind).trim().toLowerCase() as FollowUpKind;
      if (!KINDS.includes(kind)) throw new ValidationError(`Follow-up kind must be "promise" (you owe them) or "expect" (they owe you), got "${String(input.kind)}"`);
      if (kind !== f.kind) changed.push('kind');
      f.kind = kind;
    }
    if (input.what !== undefined) {
      const what = String(input.what ?? '').replace(/\s+/g, ' ').trim();
      if (!what) throw new ValidationError('Follow-up "what" is required: what is promised or expected');
      if (what !== f.what) changed.push('what');
      f.what = what;
    }
    if (input.due !== undefined) {
      const due = String(input.due ?? '').trim();
      if (!due) throw new ValidationError('Follow-up "due" is required, e.g. 5wd, fri or 2026-10-12');
      if (due !== f.due || rescheduled) {
        // A relative due on a draft counts from sending; it's recomputed when the mail goes out.
        const at = parseDue(due, base);
        if (!isRelativeDue(due) && at.getTime() < Date.now() - 86_400_000) throw new ValidationError(`Due "${due}" is in the past`);
        if (due !== f.due || at.toISOString() !== f.dueAt) changed.push('due');
        f.due = due;
        f.dueAt = at.toISOString();
      }
    }
    if (input.note !== undefined) {
      const note = String(input.note ?? '').replace(/\r\n?/g, '\n').trim() || undefined;
      if (note !== f.note) changed.push('note');
      f.note = note;
    }
    if (input.resolvedBy !== undefined) {
      const id = input.resolvedBy === null || input.resolvedBy === '' ? undefined : Number(String(input.resolvedBy).replace(/^#/, ''));
      if (id !== undefined) {
        const mail = this.store.get(id);
        if (!mail) throw new ValidationError(`Mail #${String(input.resolvedBy)} not found`);
        if (mail.status === 'discarded' || mail.status === 'sent') throw new ValidationError(`Mail #${id} is ${mail.status}; only an unsent mail can resolve a follow-up`);
      }
      if (id !== f.resolvedBy) changed.push('resolvedBy');
      f.resolvedBy = id;
    }
    if (!f.what) throw new ValidationError('Follow-up "what" is required: what is promised or expected');
    if (!f.due) throw new ValidationError('Follow-up "due" is required, e.g. 5wd, fri or 2026-10-12');
    return changed;
  }

  /** Throws a ValidationError when the input would not make a follow-up. */
  validate(input: FollowUpInput) {
    if (input.kind === undefined) throw new ValidationError('Follow-up "kind" is required: "promise" or "expect"');
    this.apply(blank(0), input);
  }

  /**
   * A follow-up on a Mailordomo mail (a draft one if the mail isn't sent yet) or on a mailbox message
   * (open right away; e.g. something the owner promised in a mail they sent from Apple Mail).
   */
  create(input: FollowUpInput, link: { mail?: Mail; message?: Message; profile?: string }, source?: string): FollowUp {
    this.validate(input);
    const f = blank(this.nextId);
    if (link.mail) {
      const mail = link.mail;
      if (mail.status === 'discarded') throw new ValidationError(`Mail #${mail.id} is discarded`);
      f.mailId = mail.id;
      f.thread = threadOfMail(mail);
      this.apply(f, input);
      if (mail.status === 'sent') {
        f.status = 'open';
        f.startedAt = now();
        f.replySince = mail.sentAt ?? now();
      }
    } else if (link.message) {
      const m = link.message;
      this.apply(f, input);
      f.thread = threadOfMessage(m);
      f.mailbox = m.mailbox;
      if (link.profile) f.profile = link.profile;
      f.status = 'open';
      f.startedAt = now();
      // The owner's own mail: anything that came back since counts. Someone else's: only what comes next.
      const own = !!m.from && ownAddresses().has(bareOf(m.from));
      f.replySince = own && m.date ? m.date : now();
    } else {
      throw new ValidationError('A follow-up belongs to a Mailordomo mail (mailId) or a mailbox message (ref)');
    }
    this.nextId++;
    this.items.set(f.id, f);
    this.record(f, 'created', [f.status === 'draft' ? 'starts when the mail is sent' : undefined, source].filter(Boolean).join(' · ') || undefined);
    return f;
  }

  /** Edits; `rescheduled` = a snooze: the due date counts from now even when the spec is the same. */
  update(f: FollowUp, input: FollowUpInput, { rescheduled = false } = {}): string[] {
    const next = structuredClone(f);
    const changed = this.apply(next, input, { rescheduled });
    // A new due date re-arms the reminder; a reply already seen is set aside (the owner decided to wait longer).
    if (changed.includes('due') && next.status === 'open' && next.reply) {
      if (next.reply.messageId) next.setAside = unique([...(next.setAside ?? []), next.reply.messageId]);
      next.reply = undefined;
      next.replySince = now();
    }
    Object.assign(f, next);
    const detail = changed.map((k) => (k === 'resolvedBy' ? (f.resolvedBy ? `resolved by #${f.resolvedBy}` : 'no longer resolved by a mail') : k === 'due' ? `due ${f.due}` : k));
    this.record(f, 'edited', detail.join(', ') || 'no changes');
    return changed;
  }

  /** Follow-ups as they were before their last snooze, for Undo; not kept over a restart. */
  private beforeSnooze = new Map<number, { before: FollowUp; updatedAt: string }>();

  snooze(f: FollowUp, due: string) {
    const before = structuredClone(f);
    this.update(f, { due }, { rescheduled: true });
    this.beforeSnooze.set(f.id, { before, updatedAt: f.updatedAt });
  }

  /**
   * Undoes the last snooze: the due date as it was (also one in the past), and the reply that the snooze set
   * aside. Refused when the follow-up changed since, e.g. another reply came.
   */
  unsnooze(f: FollowUp) {
    const saved = this.beforeSnooze.get(f.id);
    if (!saved || saved.updatedAt !== f.updatedAt) throw new ValidationError(`F${f.id} changed since it was snoozed, so there is nothing to undo`);
    const { due, dueAt, reply, replySince, setAside, remindedAt } = saved.before;
    Object.assign(f, { due, dueAt, reply, replySince, setAside, remindedAt });
    this.beforeSnooze.delete(f.id);
    this.record(f, 'unsnoozed', `due ${f.due}`);
  }

  close(f: FollowUp, status: 'done' | 'cancelled', resolution?: string) {
    if (f.status === 'done' || f.status === 'cancelled') throw new ValidationError(`F${f.id} is already ${f.status}`);
    f.status = status;
    f.closedAt = now();
    f.resolution = resolution?.trim() || undefined;
    f.cancelledWithMail = undefined;
    this.record(f, status, f.resolution);
  }

  reopen(f: FollowUp) {
    if (f.status !== 'done' && f.status !== 'cancelled') throw new ValidationError(`F${f.id} is ${f.status}, not closed`);
    const mail = f.mailId ? this.store.get(f.mailId) : undefined;
    f.status = mail && mail.status !== 'sent' ? 'draft' : 'open';
    f.closedAt = undefined;
    f.resolution = undefined;
    f.cancelledWithMail = undefined;
    // Don't fire a reminder for a date that has already passed; it shows as due in the UI.
    f.remindedAt = now();
    this.record(f, 'reopened');
  }

  /** The mail was sent: its draft follow-ups start, the ones it resolves are done. */
  onMailSent(mail: Mail) {
    const touched: string[] = [];
    for (const f of this.all()) {
      if (f.status === 'draft' && f.mailId === mail.id) {
        const sentAt = new Date(mail.sentAt ?? Date.now());
        f.status = 'open';
        f.startedAt = sentAt.toISOString();
        f.replySince = f.startedAt;
        f.thread = threadOfMail(mail);
        if (isRelativeDue(f.due)) f.dueAt = parseDue(f.due, sentAt).toISOString();
        this.record(f, 'started', `#${mail.id} sent; due ${f.dueAt}`);
        touched.push(`F${f.id} started`);
        // The mail meant to resolve it went out first: it's settled already.
        const resolver = f.resolvedBy ? this.store.get(f.resolvedBy) : undefined;
        if (resolver?.status === 'sent') {
          this.close(f, 'done', `sent #${resolver.id}`);
          touched.push(`F${f.id} done`);
        }
      } else if (f.status === 'open' && f.resolvedBy === mail.id) {
        this.close(f, 'done', `sent #${mail.id}`);
        touched.push(`F${f.id} done`);
      }
    }
    if (touched.length) this.store.record(mail, 'follow-ups', touched.join(', '));
  }

  /**
   * The mail was discarded: its draft follow-ups go with it. A follow-up it would resolve keeps the
   * link (shown only while the mail isn't discarded), so restoring the mail restores everything.
   */
  onMailDiscarded(mail: Mail) {
    for (const f of this.all()) {
      if (f.status === 'draft' && f.mailId === mail.id) {
        f.status = 'cancelled';
        f.closedAt = now();
        f.resolution = `#${mail.id} discarded`;
        f.cancelledWithMail = true;
        this.record(f, 'cancelled', f.resolution);
      }
    }
  }

  onMailRestored(mail: Mail) {
    for (const f of this.all()) {
      if (f.mailId === mail.id && f.cancelledWithMail) {
        f.status = 'draft';
        f.closedAt = undefined;
        f.resolution = undefined;
        f.cancelledWithMail = undefined;
        this.record(f, 'restored', `#${mail.id} restored`);
      }
    }
  }

  /** The mail's subject or recipients changed while it's a draft: keep the conversation in sync. */
  onMailEdited(mail: Mail) {
    for (const f of this.all()) {
      if (f.status !== 'draft' || f.mailId !== mail.id) continue;
      const thread = threadOfMail(mail);
      if (JSON.stringify(thread) === JSON.stringify(f.thread)) continue;
      f.thread = thread;
      this.persist(f);
    }
  }

  private setReply(f: FollowUp, r: NonNullable<FollowUp['reply']>) {
    f.reply = r;
    if (r.messageId) {
      f.thread.messageIds = unique([...f.thread.messageIds, r.messageId]);
      f.thread.anchor = r.messageId;
    }
    this.record(f, 'reply', `${r.from ?? '?'} · ${r.ref}`);
  }

  /** After each inbox poll: an answer from the other side settles nothing by itself, but the owner should look. */
  checkInbox(messages: (ScannedMessage & { snippet?: string })[]) {
    const own = ownAddresses();
    for (const f of this.all()) {
      if (f.status !== 'open' || f.kind !== 'expect' || f.reply) continue;
      const since = Date.parse(f.replySince ?? f.startedAt ?? f.createdAt);
      const reply = messages
        .filter((m) => m.from && !own.has(bareOf(m.from)) && Date.parse(m.date ?? '') > since)
        .filter((m) => !m.automated && !AUTO_REPLY_SUBJECT.test(m.snippet ?? '') && !f.setAside?.includes(m.messageId ?? ''))
        .filter((m) => inThread(f.thread, m) && this.sameProfile(f, m))
        .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''))[0];
      if (reply) this.setReply(f, { ref: reply.ref, messageId: reply.messageId, from: reply.from, date: reply.date, snippet: reply.snippet?.slice(0, 200) });
    }
  }

  /**
   * Before reminding about an `expect`, look at the whole conversation: the owner may have archived the
   * answer before the inbox poll saw it.
   */
  private async lookForReply(f: FollowUp) {
    const anchor = f.thread.anchor ?? f.thread.messageIds.at(-1);
    if (!anchor) return;
    try {
      const own = ownAddresses();
      const since = Date.parse(f.replySince ?? f.startedAt ?? f.createdAt);
      const reply = (await getThread(anchor, 30, { background: true }))
        .filter((m) => m.from && !own.has(bareOf(m.from)) && Date.parse(m.date ?? '') > since)
        .filter((m) => !AUTO_REPLY_SUBJECT.test(m.subject) && !AUTO_REPLY_SUBJECT.test(m.text.trim()) && !f.setAside?.includes(m.messageId ?? ''))
        .filter((m) => this.sameProfile(f, m))
        .at(-1);
      if (reply) this.setReply(f, { ref: reply.ref, messageId: reply.messageId, from: reply.from, date: reply.date, snippet: reply.text.replace(/\s+/g, ' ').trim().slice(0, 200) });
    } catch (err) {
      console.warn(`F${f.id}: couldn't look for a reply: ${(err as Error).message}`);
    }
  }

  /** Every minute: notify about follow-ups that just became due (once per due date). */
  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const due = this.all().filter(
        (f) => f.status === 'open' && Date.parse(f.dueAt) <= Date.now() && (!f.remindedAt || Date.parse(f.remindedAt) < Date.parse(f.dueAt)),
      );
      const remind: FollowUp[] = [];
      for (const f of due) {
        if (f.kind === 'expect' && !f.reply) await this.lookForReply(f);
        // The thread lookup can take a while: the owner may have closed or snoozed it meanwhile.
        if (f.status !== 'open' || Date.parse(f.dueAt) > Date.now()) continue;
        f.remindedAt = now();
        if (f.reply) {
          // They answered; the Follow-ups tab shows it as "replied". Mail already notified about the message.
          this.persist(f);
          continue;
        }
        this.record(f, 'reminded');
        remind.push(f);
      }
      if (remind.length === 1) {
        const f = remind[0];
        const who = f.thread.people.map(nameOf).join(', ') || f.thread.subject;
        notify(f.kind === 'promise' ? `You promised ${who}: ${f.what}` : `No answer from ${who} yet: ${f.what}`, { title: 'Mailordomo — follow-up due', hash: `f${f.id}` });
      } else if (remind.length > 1) {
        notify(`${remind.length} follow-ups are due: ${remind.map((f) => f.what).join('; ')}`, { title: 'Mailordomo — follow-ups due', hash: 'followups' });
      }
    } finally {
      this.ticking = false;
    }
  }
}

function blank(id: number): FollowUp {
  return { id, kind: 'expect', status: 'draft', what: '', due: '', dueAt: '', thread: { subject: '', people: [], messageIds: [] }, createdAt: now(), updatedAt: now(), events: [] };
}
