// People: everything about one correspondent across every mailbox, so a reply is written knowing the
// history. Their conversations come from the header index (no IMAP), the text of the last HISTORY_DAYS
// from the message cache, plus what of theirs is still in the inbox, the Mailordomo mails to them, open
// follow-ups and the owner's note about them. Only the notes are stored (data/people.json); the rest is
// derived on request. A background job keeps the cache warm: the bodies of the last HISTORY_DAYS and of
// every Sent message, so the history is there without waiting for IMAP.
import fs from 'node:fs';
import path from 'node:path';
import { config, effectiveProfile, ownAddresses, readableMailboxes, type MailboxConfig } from './config.ts';
import { bareAddresses } from './duplicates.ts';
import { emitChange } from './events.ts';
import type { FollowUp, FollowUps } from './followups.ts';
import type { InboxItem, InboxWatcher } from './inbox.ts';
import { bareOf, baseSubject, ensureIndex, formAuthor, isCached, NO_REPLY_SENDER, refFor, textsOf, warmBodies, type Attachment } from './mailbox.ts';
import { mailIndex, type IndexEntry, type Located } from './mailindex.ts';
import { ValidationError, type Mail, type Store } from './store.ts';

const DAY = 86_400_000;
/** "Recent" for "you mailed them … ago" in the notes on a new draft. */
const RECENT_DAYS = 14;
/** Per person view, at most this many messages are read over IMAP (the rest come once the cache is warm). */
const MAX_FETCH = 30;
/** At most this many of the newest messages carry their text. */
const MAX_TEXTS = 200;
const WARM_EVERY_MS = 60_000;
/** One warming run per mailbox; it stops earlier as soon as a request waits for the connection. */
const WARM_BUDGET_MS = 20_000;

/**
 * Who a message is about, as a bare address: its sender (a form's author), or for the owner's own mail its
 * first recipient who isn't the owner.
 */
export function personOf(m: { from?: string; author?: string; to: string[]; cc: string[] }): string | undefined {
  const own = ownAddresses();
  const sender = m.author ?? m.from;
  if (sender && !own.has(bareOf(sender))) return bareOf(sender);
  return [...m.to, ...m.cc].map(bareOf).find((a) => !own.has(a));
}

/** A plausible address (what the API accepts as a person). */
export const isAddress = (s: string) => /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(s);

export interface PersonMessage {
  ref: string;
  mailbox: string;
  messageId?: string;
  date?: string;
  from?: string;
  /** The form's author, for a mail one of the owner's app mailboxes sent for them. */
  author?: string;
  to: string[];
  cc: string[];
  subject: string;
  /** From them (`in`) or from the owner (`out`). */
  direction: 'in' | 'out';
  /** The new text, without quoted history: only within the history period, and only once it could be read. */
  text?: string;
  attachments?: Attachment[];
}

export interface PersonConversation {
  subject: string;
  first?: string;
  last?: string;
  count: number;
  /** Who wrote the newest message. */
  lastDirection: 'in' | 'out';
  /** Message-ID (else ref) of the newest message: for `mailordomo thread` and replying. */
  anchor: string;
  /** Oldest first; only with `messages`. */
  messages?: PersonMessage[];
}

export interface PersonInboxItem {
  ref: string;
  messageId?: string;
  mailbox: string;
  date?: string;
  subject: string;
  state: InboxItem['state'];
  reason?: string;
  snippet: string;
  replies: InboxItem['replies'];
  earlier: string[];
}

export interface PersonMail {
  id: number;
  status: Mail['status'];
  subject: string;
  to: string[];
  /** When it was sent, else created. */
  at: string;
  /** Message-ID of the message it replies to, and those it answers too. */
  reply?: string;
  covers?: string[];
}

export interface Person {
  address: string;
  /** Display names they were seen with, most used first. */
  names: string[];
  note?: { text: string; updatedAt: string };
  stats: { messages: number; conversations: number; first?: string; lastIn?: string; lastOut?: string };
  /** Their messages in the inbox view (any state but "from you"), newest first. */
  inbox: PersonInboxItem[];
  /** Mailordomo mails to them (To/Cc), not discarded, newest first. */
  mails: PersonMail[];
  followUps: { id: number; kind: string; status: string; what: string; dueAt: string }[];
  /** Newest first. */
  conversations: PersonConversation[];
  /** With `text`: from when messages carry their text, and how many of those couldn't be read yet. */
  text?: { since: string; missing: number };
  /** Every mailbox's index is complete: otherwise older history may be missing. */
  indexComplete: boolean;
}

interface Note {
  text: string;
  updatedAt: string;
}

const time = (iso?: string) => (iso ? Date.parse(iso) || 0 : 0);
const nameOf = (formatted: string) => formatted.match(/^"?([^"<]+?)"?\s*</)?.[1]?.trim();

export class People {
  private readonly store: Store;
  private readonly inbox: InboxWatcher;
  private readonly followUps: FollowUps;
  private readonly file = path.join(config.dataDir, 'people.json');
  private notes: Record<string, Note> = {};
  /** Person → their indexed messages; rebuilt when the index changed. */
  private byPerson = new Map<string, Located[]>();
  private builtAt = -1;
  private timer?: NodeJS.Timeout;
  private warming = false;
  /** Messages whose body couldn't be downloaded: not tried again until a restart. */
  private warmFailed = new Set<string>();
  /** The profile of an indexed message (set by the server: scope.ts). */
  profileOf?: (l: Located) => string;
  /** The profile of a follow-up (set by the server). */
  followUpProfileOf?: (f: FollowUp) => string;

  constructor(deps: { store: Store; inbox: InboxWatcher; followUps: FollowUps }) {
    this.store = deps.store;
    this.inbox = deps.inbox;
    this.followUps = deps.followUps;
    try {
      this.notes = (JSON.parse(fs.readFileSync(this.file, 'utf8')) as { notes?: Record<string, Note> }).notes ?? {};
    } catch {
      // no notes yet
    }
  }

  // ---------- notes ----------

  note(address: string): Note | undefined {
    return this.notes[address.toLowerCase()];
  }

  /** The owner's note about a person (empty text removes it). */
  setNote(address: string, text: string): Note | undefined {
    const key = address.trim().toLowerCase();
    if (!isAddress(key)) throw new ValidationError(`"${address}" is not an email address`);
    if (text.length > 5000) throw new ValidationError('A note can be at most 5000 characters');
    if (text.trim()) this.notes[key] = { text: text.trim(), updatedAt: new Date().toISOString() };
    else delete this.notes[key];
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ notes: this.notes }, null, 2), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
    emitChange();
    return this.notes[key];
  }

  // ---------- the person index ----------

  /** Who an indexed message involves: its sender (or form author) and recipients, without the owner. */
  private static involved(e: IndexEntry, own: Set<string>) {
    const author = formAuthor(e.from, e.replyTo ?? []);
    const list = [author ?? e.from, ...e.to, ...e.cc].filter((a): a is string => !!a).map(bareOf).filter((a) => !own.has(a));
    return { author, people: new Set(list) };
  }

  private index(): Map<string, Located[]> {
    if (this.builtAt === mailIndex.version) return this.byPerson;
    const own = ownAddresses();
    const map = new Map<string, Located[]>();
    for (const l of mailIndex.all(config.mailboxes.map((m) => m.id))) {
      for (const p of People.involved(l.entry, own).people) {
        const list = map.get(p);
        if (list) list.push(l);
        else map.set(p, [l]);
      }
    }
    this.byPerson = map;
    this.builtAt = mailIndex.version;
    return map;
  }

  /**
   * Their indexed messages, each once (the first copy: primary mailbox first, then inbox, archive, sent).
   * With `profile`, only those whose (first) copy belongs to it.
   */
  private messagesOf(address: string, profile?: string): (Located & { message: PersonMessage })[] {
    const own = ownAddresses();
    const seen = new Set<string>();
    const out: (Located & { message: PersonMessage })[] = [];
    for (const l of this.index().get(address) ?? []) {
      const e = l.entry;
      const key = e.messageId ?? `${l.mailbox}/${l.folder.path}:${e.uid}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (profile && this.profileOf && this.profileOf(l) !== profile) continue;
      const author = formAuthor(e.from, e.replyTo ?? []);
      const mine = !author && !!e.from && own.has(bareOf(e.from));
      out.push({
        ...l,
        message: {
          ref: refFor(l.mailbox, l.folder.path, e.uid),
          mailbox: l.mailbox,
          messageId: e.messageId,
          date: e.date,
          from: e.from,
          ...(author ? { author } : {}),
          to: e.to,
          cc: e.cc,
          subject: e.subject,
          direction: mine ? 'out' : 'in',
        },
      });
    }
    return out.sort((a, b) => time(a.message.date) - time(b.message.date));
  }

  /**
   * Their messages as conversations: linked by Message-ID / In-Reply-To / References, or the same
   * subject. Not by subject for form mails ("Contact form" every time): separate forms are
   * separate topics, and the owner's answers join them through In-Reply-To.
   */
  private static conversations(list: (Located & { message: PersonMessage })[]) {
    const parent = list.map((_, i) => i);
    const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i])));
    const join = (a: number, b: number) => {
      parent[root(a)] = root(b);
    };
    const formSubjects = new Set(list.filter((l) => l.message.author).map((l) => baseSubject(l.entry.subject)));
    const byId = new Map<string, number>();
    const bySubject = new Map<string, number>();
    list.forEach((l, i) => {
      const e = l.entry;
      for (const id of [e.messageId, e.inReplyTo, ...e.references]) {
        if (!id) continue;
        const other = byId.get(id);
        if (other === undefined) byId.set(id, i);
        else join(i, other);
      }
      const subject = baseSubject(e.subject);
      if (subject.length > 3 && !formSubjects.has(subject)) {
        const other = bySubject.get(subject);
        if (other === undefined) bySubject.set(subject, i);
        else join(i, other);
      }
    });
    const groups = new Map<number, (Located & { message: PersonMessage })[]>();
    list.forEach((l, i) => groups.set(root(i), [...(groups.get(root(i)) ?? []), l]));
    // Each group is oldest first (the list is); newest conversation first.
    return [...groups.values()].sort((a, b) => time(b.at(-1)!.message.date) - time(a.at(-1)!.message.date));
  }

  // ---------- the view ----------

  /**
   * Everything about a person. `messages`: each conversation's messages; `text`: also their text for
   * the last HISTORY_DAYS (cache first, a few over IMAP). `fresh`: sync a stale index first, so a mail
   * The owner just sent from Apple Mail is in. `profile`: only that profile's messages, mails and follow-ups.
   */
  async view(address: string, { messages = false, text = false, fresh = true, profile }: { messages?: boolean; text?: boolean; fresh?: boolean; profile?: string } = {}): Promise<Person> {
    const who = address.trim().toLowerCase();
    if (!isAddress(who)) throw new ValidationError(`"${address}" is not an email address`);
    if (fresh) await ensureIndex(readableMailboxes(), 'interactive');
    const list = this.messagesOf(who, profile);
    const groups = People.conversations(list);

    const texts = new Map<Located, { text: string; attachments: Attachment[] }>();
    let missing = 0;
    const since = new Date(Date.now() - config.history.days * DAY).toISOString();
    if (text) {
      const recent = list.filter((l) => time(l.message.date) >= Date.parse(since)).slice(-MAX_TEXTS);
      const read = await textsOf(recent, MAX_FETCH);
      read.texts.forEach((v, k) => texts.set(k, v));
      missing = read.missing;
    }

    const names = new Map<string, number>();
    for (const l of list) {
      for (const a of [l.message.author ?? l.message.from, ...l.message.to, ...l.message.cc]) {
        const name = a && bareOf(a) === who ? nameOf(a) : undefined;
        if (name) names.set(name, (names.get(name) ?? 0) + 1);
      }
    }
    const mails = this.mailsTo(who, profile);
    const lastSent = mails.find((m) => m.status === 'sent')?.at;
    const ins = list.filter((l) => l.message.direction === 'in');
    const outs = list.filter((l) => l.message.direction === 'out');
    const lastOut = [outs.at(-1)?.message.date, lastSent].filter(Boolean).sort().at(-1);

    return {
      address: who,
      names: [...names].sort((a, b) => b[1] - a[1]).map(([n]) => n),
      note: this.note(who),
      stats: { messages: list.length, conversations: groups.length, first: list[0]?.message.date, lastIn: ins.at(-1)?.message.date, lastOut },
      inbox: this.inboxOf(who, profile),
      mails,
      followUps: this.followUps
        .active()
        .filter((f) => f.thread.people.some((p) => bareOf(p) === who))
        .filter((f) => !profile || !this.followUpProfileOf || this.followUpProfileOf(f) === profile)
        .map((f) => ({ id: f.id, kind: f.kind, status: f.status, what: f.what, dueAt: f.dueAt })),
      conversations: groups.map((g) => {
        const last = g.at(-1)!.message;
        return {
          subject: last.subject || g[0].message.subject,
          first: g[0].message.date,
          last: last.date,
          count: g.length,
          lastDirection: last.direction,
          anchor: last.messageId ?? last.ref,
          ...(messages ? { messages: g.map((l) => ({ ...l.message, ...texts.get(l) })) } : {}),
        };
      }),
      ...(text ? { text: { since, missing } } : {}),
      indexComplete: readableMailboxes().every((mb) => mailIndex.complete(mb.id)),
    };
  }

  /** Their messages in the inbox view (not the owner's own), newest first; with `profile`, only that profile's. */
  inboxOf(address: string, profile?: string): PersonInboxItem[] {
    return this.inbox
      .overview()
      .items.filter((i) => i.state !== 'own' && personOf(i) === address && (!profile || i.profile === profile))
      .map((i) => ({ ref: i.ref, messageId: i.messageId, mailbox: i.mailbox, date: i.date, subject: i.subject, state: i.state, reason: i.reason, snippet: i.snippet, replies: i.replies, earlier: i.earlier }));
  }

  /** Mailordomo mails to them (To or Cc), not discarded, newest first; with `profile`, only that profile's. */
  mailsTo(address: string, profile?: string): PersonMail[] {
    return this.store
      .all()
      .filter((m) => m.status !== 'discarded' && (!profile || effectiveProfile(m) === profile) && bareAddresses([...m.to, ...m.cc]).includes(address))
      .map((m) => ({ id: m.id, status: m.status, subject: m.subject, to: m.to, at: m.sentAt ?? m.createdAt, reply: m.reply?.messageId, covers: m.covers?.map((c) => c.messageId) }))
      .sort((a, b) => b.at.localeCompare(a.at));
  }

  /** When they last wrote (as sender or a form's author), by the header index; undefined if never. */
  lastWrote(address: string): string | undefined {
    const a = address.toLowerCase();
    let last: string | undefined;
    for (const { entry: e } of this.index().get(a) ?? []) {
      const sender = formAuthor(e.from, e.replyTo ?? []) ?? e.from;
      if (sender && bareOf(sender) === a && time(e.date) > time(last)) last = e.date;
    }
    return last;
  }

  /**
   * What Claude should know when drafting to this person, as notes on the new draft: their other
   * messages still in the inbox (not this conversation, not covered by this draft), the last mail the owner
   * sent them if it's recent, the owner's note, and how much history there is. `exclude`: Message-IDs of the
   * conversation being answered and the messages the draft covers. `profile`: the draft's; only that
   * profile's history counts.
   */
  async draftNotes(address: string, { exclude = new Set<string>(), reply = false, profile }: { exclude?: Set<string>; reply?: boolean; profile?: string } = {}): Promise<string[]> {
    const p = await this.view(address, { profile });
    const notes: string[] = [];
    // Each other conversation once, by its newest message ("earlier" ones come along with it), and not
    // the one being answered (its messages reference the original, or are in `exclude`).
    const excludedRefs = new Set(p.inbox.filter((i) => i.messageId && exclude.has(i.messageId)).map((i) => i.ref));
    const others = p.inbox.filter((i) => i.state !== 'earlier' && (!i.messageId || !exclude.has(i.messageId)) && !i.earlier.some((r) => excludedRefs.has(r)));
    const line = (i: PersonInboxItem) => `${i.messageId ?? i.ref} "${i.subject}" (${day(i.date)}${i.earlier.length ? `, +${i.earlier.length} earlier` : ''})`;
    const open = others.filter((i) => i.state === 'needs-reply');
    const drafted = others.filter((i) => i.state === 'drafted');
    const handled = others.length - open.length - drafted.length;
    if (open.length) {
      const how = reply
        ? `Answer ${open.length === 1 ? 'it' : 'them'} in this mail too and pass covers: ${open.map((i) => i.messageId ?? i.ref).join(', ')} (CLI --covers), or say in the context why not.`
        : 'Answer them in one mail where it makes sense (a reply with --covers), or say in the context why not.';
      notes.push(`${p.address} has ${open.length} other unanswered conversation${open.length === 1 ? '' : 's'} in the inbox: ${open.map(line).join('; ')}. ${how}`);
    }
    for (const i of drafted) notes.push(`another conversation of ${p.address} already has a draft: ${line(i)} → ${i.replies.map((r) => `#${r.id} ${r.status}`).join(', ')}. Don't write twice: put both into one mail if they belong together`);
    if (handled) notes.push(`${p.address} has ${handled} more conversation${handled === 1 ? '' : 's'} in the inbox that ${handled === 1 ? 'is' : 'are'} answered or need no reply`);
    const recent = Date.now() - RECENT_DAYS * DAY;
    const lastMail = p.mails.find((m) => m.status === 'sent');
    if (p.stats.lastOut && time(p.stats.lastOut) >= recent) {
      const via = lastMail && lastMail.at === p.stats.lastOut ? ` (#${lastMail.id} "${lastMail.subject}")` : '';
      notes.push(`the user last mailed ${p.address} ${ago(p.stats.lastOut)}${via}: write as a follow-on, not as a first contact`);
    }
    if (p.note) notes.push(`the user's note about ${p.address}: ${p.note.text}`);
    if (p.stats.conversations > 1) notes.push(`history: ${p.stats.conversations} conversations since ${day(p.stats.first)}; see mailordomo person ${p.address}`);
    return notes;
  }

  // ---------- warming the cache ----------

  start() {
    if (!config.history.warm) return;
    setTimeout(() => void this.warm(), 30_000);
    this.timer = setInterval(() => void this.warm(), WARM_EVERY_MS);
  }

  stop() {
    clearInterval(this.timer);
  }

  /** What to download for a mailbox: Sent entirely, the rest of the history period; people in the inbox first, then newest first. */
  private toWarm(mb: MailboxConfig, priority: Set<string>): Located[] {
    const since = Date.now() - config.history.days * DAY;
    const own = ownAddresses();
    const out: (Located & { first: boolean })[] = [];
    for (const folder of mailIndex.folderList(mb.id)) {
      const sent = folder.specialUse === '\\Sent' || folder.path === mb.imap.sentFolder;
      for (const entry of Object.values(folder.entries)) {
        if (!entry.messageId || this.warmFailed.has(entry.messageId)) continue;
        if (!sent && time(entry.date) < since) continue;
        if (entry.from && NO_REPLY_SENDER.test(bareOf(entry.from))) continue;
        if (isCached(mb, entry)) continue;
        const people = People.involved(entry, own).people;
        out.push({ mailbox: mb.id, folder, entry, first: [...people].some((p) => priority.has(p)) });
      }
    }
    return out.sort((a, b) => Number(b.first) - Number(a.first) || time(b.entry.date) - time(a.entry.date));
  }

  /**
   * One warming round: each mailbox with something left, accounts on one host one after another (as
   * the inbox poll), never while the inbox is being polled. Each run gives way to any request waiting
   * for that mailbox.
   */
  private async warm() {
    if (this.warming || this.inbox.polling) return;
    this.warming = true;
    try {
      const priority = new Set(
        this.inbox
          .overview()
          .items.filter((i) => i.state === 'needs-reply' || i.state === 'drafted')
          .flatMap((i) => personOf(i) ?? []),
      );
      const byHost = new Map<string, MailboxConfig[]>();
      for (const mb of readableMailboxes().filter((m) => m.cache)) byHost.set(mb.imap.host, [...(byHost.get(mb.imap.host) ?? []), mb]);
      await Promise.all(
        [...byHost.values()].map(async (group) => {
          for (const mb of group) {
            if (this.inbox.polling) return;
            const todo = this.toWarm(mb, priority);
            if (!todo.length) continue;
            try {
              const { stored, failed } = await warmBodies(mb, todo, Date.now() + WARM_BUDGET_MS);
              failed.forEach((id) => this.warmFailed.add(id));
              if (stored) console.log(`History ${mb.id}: cached ${stored} message(s), ${todo.length - stored - failed.length} left`);
            } catch (err) {
              console.warn(`History ${mb.id}: warming the cache failed: ${(err as Error).message}`);
            }
          }
        }),
      );
    } finally {
      this.warming = false;
    }
  }

  /** How far the warming got: per mailbox, how many messages it still wants to download. */
  warmStatus(): Record<string, number> {
    return Object.fromEntries(readableMailboxes().map((mb) => [mb.id, mb.cache ? this.toWarm(mb, new Set()).length : 0]));
  }
}

const day = (iso?: string) => (iso ? new Date(iso).toLocaleDateString(config.owner.locale, { day: 'numeric', month: 'numeric', year: 'numeric' }) : '?');

function ago(iso: string): string {
  const min = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  if (min < 60) return `${Math.max(1, min)} min ago`;
  if (min < 48 * 60) return `${Math.round(min / 60)} h ago`;
  return `${Math.round(min / 1440)} days ago (${day(iso)})`;
}
