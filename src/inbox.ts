// The "Needs reply" view: polls the INBOX of every mailbox over IMAP and works out which messages
// still need an answer. IMAP is the source of truth. Every poll replaces the whole picture, so
// whatever the owner archives, deletes or answers in Mail drops out at the next poll. The mailboxes make
// one list: a message sent to two of the owner's addresses shows once, and a reply sent from any of them
// counts. The picture itself lives in memory (snippets also come from the message cache,
// msgcache.ts, and each poll syncs the header index, mailindex.ts). The only state kept here is the owner's
// "No reply needed" choices (Message-IDs, data/inbox.json). "Mark as done" is the one action that
// changes the mailbox: it moves the conversation's inbox messages to the archive folder. A reply the owner
// approved with "Archive conversation" does the same once it's sent, and takes the reply along.
import fs from 'node:fs';
import path from 'node:path';
import { config, effectiveProfile, findMailbox, mailboxOf, ownAddresses, primaryMailbox, type MailboxConfig } from './config.ts';
import { emitChange } from './events.ts';
import { AUTO_REPLY_SUBJECT, bareOf, baseSubject, MailboxError, moveMessages, parseRef, scanInbox, type ScannedMessage } from './mailbox.ts';
import { answeredBy, bareAddresses } from './duplicates.ts';
import { personOf } from './people.ts';
import type { Mail, Store } from './store.ts';
import type { TriageView } from './triage.ts';
import type { ReportInfo } from './reports.ts';
import type { WorkView } from './work.ts';

export type InboxState = 'needs-reply' | 'drafted' | 'answered' | 'automated' | 'done' | 'own' | 'earlier' | 'report';

export interface InboxItem extends ScannedMessage {
  state: InboxState;
  /** The profile it belongs to (profiles.ts › profileOf). */
  profile?: string;
  /** Why it's not in "needs reply", e.g. "answered (↩ flag)", "mailing list". */
  reason?: string;
  snippet: string;
  replies: { id: number; status: string }[];
  /** Other (older) inbox messages of the same conversation; they're listed under this one. */
  earlier: string[];
  /** Open follow-ups of this conversation (e.g. this is the answer the owner was waiting for). */
  followUps: { id: number; kind: string; what: string; state: string }[];
  /** Who works on it (work.ts): a status and the Claude sessions. Not part of `state`: it still needs a reply. */
  work?: WorkView;
  /** The newest messages of the same person's other conversations in the inbox (Message-IDs; not automated ones). */
  samePerson: string[];
  /** Put here by one of the owner's own scheduled jobs (reports.ts): nobody to answer. */
  report?: ReportInfo;
  /** Priority from triage (triage.ts), or where triaging it stands. */
  triage?: TriageView;
}

export interface InboxOverview {
  items: InboxItem[];
  counts: Record<InboxState, number>;
  checkedAt?: string;
  checking: boolean;
  /** All mailbox errors in one line (kept for simple clients). */
  error?: string;
  /** Per mailbox: a failed poll keeps that mailbox's previous messages; one not set up has none. */
  errors: { mailbox: string; error: string }[];
  /** Mailboxes in the view. */
  mailboxes: string[];
  pollSeconds: number;
}

/** What one "Mark as done" moved, per mailbox; the undo moves exactly these back. */
export type Archived = { mailbox: string; messageIds: string[] }[];

interface MailboxScan {
  messages: ScannedMessage[];
  repliedTo: string[];
  error?: string;
}

const STATES: InboxState[] = ['needs-reply', 'drafted', 'answered', 'automated', 'done', 'own', 'earlier', 'report'];

/**
 * Groups inbox messages into conversations: linked through In-Reply-To/References, or from
 * the same sender with the same subject. Returns, per Message-ID, the newest message of its group.
 * A conversation never spans profiles: only messages of the same `profileOf` are joined.
 */
export function newestOfConversation(messages: ScannedMessage[], profileOf: (m: ScannedMessage) => string | undefined = () => undefined): Map<string, ScannedMessage> {
  const parent = new Map<ScannedMessage, ScannedMessage>();
  const root = (m: ScannedMessage): ScannedMessage => {
    let r = m;
    while (parent.get(r) && parent.get(r) !== r) r = parent.get(r)!;
    return r;
  };
  const profiles = new Map(messages.map((m) => [m, profileOf(m)]));
  const join = (a: ScannedMessage, b: ScannedMessage) => {
    if (profiles.get(a) === profiles.get(b)) parent.set(root(a), root(b));
  };
  const byId = new Map(messages.filter((m) => m.messageId).map((m) => [m.messageId!, m]));
  const bySenderSubject = new Map<string, ScannedMessage>();
  const own = ownAddresses();
  for (const m of messages) {
    for (const id of [m.inReplyTo, ...m.references]) {
      const other = id && byId.get(id);
      if (other && other !== m) join(m, other);
    }
    const subject = baseSubject(m.subject);
    // By author for form mails: every feedback form has the same sender and subject. Not for the owner's own
    // mail: their "Re: Contact form" answers to different people would join their conversations.
    const sender = m.author ?? m.from;
    if (sender && !own.has(bareOf(sender)) && subject.length > 3) {
      const key = `${profiles.get(m) ?? ''}|${bareOf(sender)}|${subject}`;
      const other = bySenderSubject.get(key);
      if (other) join(m, other);
      else bySenderSubject.set(key, m);
    }
  }
  const newest = new Map<ScannedMessage, ScannedMessage>();
  for (const m of messages) {
    const r = root(m);
    const best = newest.get(r);
    if (!best || (m.date ?? '') > (best.date ?? '')) newest.set(r, m);
  }
  return new Map(messages.filter((m) => m.messageId).map((m) => [m.messageId!, newest.get(root(m))!]));
}

/** The inbox mailboxes' messages as one list, newest first; a message in several of them shows once. */
function merge(scans: MailboxScan[]): ScannedMessage[] {
  const byId = new Map<string, ScannedMessage>();
  const out: ScannedMessage[] = [];
  for (const scan of scans) {
    for (const m of scan.messages) {
      const first = m.messageId ? byId.get(m.messageId) : undefined;
      if (!first) {
        const copy = { ...m };
        if (m.messageId) byId.set(m.messageId, copy);
        out.push(copy);
        continue;
      }
      // The copy in the earlier mailbox (the primary first) is shown; read/answered in any of them counts.
      first.alsoIn = [...(first.alsoIn ?? []), { mailbox: m.mailbox, ref: m.ref }];
      first.seen ||= m.seen;
      first.answered ||= m.answered;
      first.flagged ||= m.flagged;
    }
  }
  return out.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
}

/** Message-IDs per mailbox: each message in the mailbox it was read from and every other one with a copy. */
function groupByMailbox(messages: ScannedMessage[]): (Archived[number] & { source?: string })[] {
  const byMailbox = new Map<string, Set<string>>();
  for (const m of messages) {
    if (!m.messageId) continue;
    for (const mailbox of [m.mailbox, ...(m.alsoIn ?? []).map((c) => c.mailbox)]) {
      byMailbox.set(mailbox, (byMailbox.get(mailbox) ?? new Set()).add(m.messageId));
    }
  }
  return [...byMailbox].map(([mailbox, ids]) => ({ mailbox, messageIds: [...ids] }));
}

// New snippets per mailbox and poll. A first poll of a big inbox fills in over a few polls instead of
// downloading hundreds of bodies at once, which on a slow server ran past the request timeout.
const SNIPPETS_PER_POLL = 25;

export class InboxWatcher {
  private scans = new Map<string, MailboxScan>();
  private messages: ScannedMessage[] = [];
  private repliedTo = new Set<string>();
  private snippets = new Map<string, string>();
  private done = new Set<string>();
  /** Message-IDs archived from here, with when: hidden until a poll that started later no longer sees them. */
  private archived = new Map<string, number>();
  private checkedAt?: string;
  private running?: Promise<void>;
  /** The running poll covers every mailbox in the view. */
  private runningAll = false;
  /** When each mailbox's last poll started (ms). */
  private polledAt = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  private readonly file = path.join(config.dataDir, 'inbox.json');
  private readonly store: Store;
  /** After each successful poll, with the snippets (follow-ups look for answers). */
  onScan?: (messages: (ScannedMessage & { snippet?: string })[]) => void;
  /** Open follow-ups a message belongs to, shown on the item. */
  followUpsFor?: (m: ScannedMessage) => InboxItem['followUps'];
  /** The work status and sessions of a message's conversation. */
  workFor?: (m: ScannedMessage) => WorkView | undefined;
  /** Triage's verdict or status for an item. */
  triageFor?: (i: Omit<InboxItem, 'samePerson' | 'triage'>) => TriageView | undefined;
  /** What's known about a message that is one of the owner's reports. */
  reportFor?: (m: ScannedMessage) => ReportInfo | undefined;
  /** The profile of a message (set by the server: profiles.ts › Router). */
  profileFor?: (m: ScannedMessage) => string | undefined;

  constructor(store: Store) {
    this.store = store;
    try {
      this.done = new Set((JSON.parse(fs.readFileSync(this.file, 'utf8')) as { done?: string[] }).done ?? []);
    } catch {
      // nothing dismissed yet
    }
  }

  start() {
    // INBOX_POLL_SECONDS=0 (and no mailbox with its own interval): only polled on Refresh.
    if (!this.mailboxes().some((mb) => mb.pollSeconds > 0)) return;
    setTimeout(() => void this.refresh({ all: true }), 2_000);
    // Ticks often; each mailbox is polled when its own interval (MAILBOX_<ID>_INBOX_POLL_SECONDS) is up.
    this.timer = setInterval(() => void this.refresh(), 15_000);
  }

  stop() {
    clearInterval(this.timer);
  }

  /** A poll is running (background work on the mailboxes waits for it). */
  get polling(): boolean {
    return !!this.running;
  }

  /** The mailboxes in the Inbox view (send-only ones are left out with MAILBOX_<ID>_INBOX=0). */
  private mailboxes(): MailboxConfig[] {
    return config.mailboxes.filter((m) => m.inbox);
  }

  /** Mailboxes whose poll interval is up (0 = only polled on Refresh). */
  private due(): MailboxConfig[] {
    const now = Date.now();
    // A little slack, so a 120 s interval isn't missed by one 15 s tick.
    return this.mailboxes().filter((mb) => mb.pollSeconds > 0 && now - (this.polledAt.get(mb.id) ?? 0) >= mb.pollSeconds * 1000 - 5_000);
  }

  /**
   * Polls the mailboxes that are due, or with `all` every one (Refresh, after a reply was sent).
   * Accounts on the same IMAP server are polled one after another (Seznam slows down or drops
   * connections when several logins from one address overlap); different servers in parallel.
   * Concurrent calls share one poll. Never throws: errors are shown in the overview.
   */
  refresh({ all = false } = {}): Promise<void> {
    // A full refresh asked for during a partial poll runs right after it.
    if (this.running && all && !this.runningAll) return this.running.then(() => this.refresh({ all }));
    if (this.running) return this.running;
    const polled = all ? this.mailboxes() : this.due();
    if (!polled.length) return Promise.resolve();
    this.runningAll = all || polled.length === this.mailboxes().length;
    this.running = (async () => {
      const started = Date.now();
      emitChange();
      const known = new Set(this.snippets.keys());
      const byHost = new Map<string, MailboxConfig[]>();
      for (const mb of polled) byHost.set(mb.imap.host, [...(byHost.get(mb.imap.host) ?? []), mb]);
      await Promise.all(
        [...byHost.values()].map(async (group) => {
          for (const mb of group) await this.poll(mb, known);
        }),
      );
      try {
        const inView = this.mailboxes();
        const scans = inView.flatMap((mb) => this.scans.get(mb.id) ?? []);
        for (const m of scans.flatMap((s) => s.messages)) if (m.messageId && m.snippet !== undefined) this.snippets.set(m.messageId, m.snippet);
        this.messages = merge(scans);
        // Forget snippets of messages that left the inbox.
        const present = new Set(this.messages.map((m) => m.messageId));
        for (const id of this.snippets.keys()) if (!present.has(id)) this.snippets.delete(id);
        this.repliedTo = new Set(scans.flatMap((s) => s.repliedTo));
        // Archived messages stay hidden until they're gone from the picture, or a full, clean poll that
        // started after the move still has them (then the move didn't happen and they show again).
        const fullAndClean = polled.length === inView.length && polled.every((mb) => !this.scans.get(mb.id)?.error);
        for (const [id, at] of this.archived) if (at < started && (fullAndClean || !present.has(id))) this.archived.delete(id);
        if (polled.some((mb) => !this.scans.get(mb.id)?.error)) this.onScan?.(this.messages.map((m) => ({ ...m, snippet: (m.messageId && this.snippets.get(m.messageId)) || m.snippet })));
      } catch (err) {
        console.error('After the inbox poll:', err);
      } finally {
        this.checkedAt = new Date().toISOString();
        this.running = undefined;
      }
      emitChange();
    })();
    return this.running;
  }

  /** One mailbox's scan. A failed one keeps that mailbox's last good picture, marked as stale. */
  private async poll(mb: MailboxConfig, known: Set<string>) {
    this.polledAt.set(mb.id, Date.now());
    const previous = this.scans.get(mb.id) ?? { messages: [], repliedTo: [] };
    if (mb.problem) {
      this.scans.set(mb.id, { messages: [], repliedTo: [], error: mb.problem });
      return;
    }
    try {
      const scan = await scanInbox(mb, {
        limit: config.inbox.limit,
        sentLimit: config.inbox.sentLimit,
        known,
        maxSnippets: SNIPPETS_PER_POLL,
        onSnippet: (id, snippet) => this.snippets.set(id, snippet),
        syncIndex: true,
      });
      this.scans.set(mb.id, { messages: scan.messages, repliedTo: scan.repliedTo });
    } catch (err) {
      this.scans.set(mb.id, { ...previous, error: (err as Error).message });
      console.warn(`Inbox poll of ${mb.id} failed: ${(err as Error).message}`);
    }
  }

  /** "No reply needed" (or undo). Local only: the mailbox isn't touched. */
  setDone(messageId: string, done: boolean) {
    if (done) this.done.add(messageId);
    else this.done.delete(messageId);
    // Keep the file small: only ids still in the inbox (plus the one just set).
    const present = new Set(this.messages.map((m) => m.messageId));
    const kept = [...this.done].filter((id) => id === messageId || present.has(id));
    this.done = new Set(kept);
    fs.writeFileSync(this.file, JSON.stringify({ done: kept }, null, 2));
    emitChange();
  }

  /**
   * "Mark as done": moves the message and the older inbox messages of its conversation (those listed
   * under it) to the archive folder, in every mailbox that has a copy. They disappear from the view
   * at once; the next poll confirms it. Messages already gone from INBOX (archived or deleted in Mail
   * since the last poll) are what the owner wanted anyway: they're hidden too, not an error. If a later full
   * poll still finds them in INBOX, they show again.
   */
  async archive(item: ScannedMessage): Promise<Archived> {
    const visible = this.visible();
    const newest = newestOfConversation(visible, this.profileKey());
    const messages = [item, ...visible.filter((o) => o !== item && o.messageId && newest.get(o.messageId) === item)];
    const archived = await this.move(groupByMailbox(messages), 'archive');
    const now = Date.now();
    for (const m of messages) if (m.messageId) this.archived.set(m.messageId, now);
    emitChange();
    void this.refresh({ all: true });
    return archived;
  }

  /**
   * "Archive conversation", ticked when the owner approved this reply, after it was sent: moves the original
   * and the rest of its conversation in the inbox to the archive folder (every mailbox with a copy), the
   * messages the reply covers with theirs, and the reply itself from the Sent folder. With
   * `archiveSender` (their second tick), every other inbox message from the recipients goes too. Inbox
   * messages dated after the approval stay: the owner hasn't seen them. The original and the covered messages
   * are looked for even when they're not in the view (a mailbox outside the Inbox tab, or beyond
   * INBOX_LIMIT). Finding nothing to move is fine (they may have archived it in Mail). Only messages of
   * the reply's profile are swept along (a shared mailbox holds other profiles' mail from the same people);
   * the original and the covered messages themselves always go, they're what the reply answers.
   */
  async archiveReplied(mail: Mail): Promise<Archived> {
    if (!mail.reply) return [];
    const profile = effectiveProfile(mail);
    const key = this.profileKey();
    const visible = this.visible().filter((m) => !this.profileFor || key(m) === profile);
    const newest = newestOfConversation(visible, key);
    const approved = Date.parse(mail.approvedAt ?? mail.updatedAt);
    const answered = new Set(answeredBy(mail));
    const heads = new Set<ScannedMessage>();
    for (const m of visible) {
      if (!m.messageId) continue;
      if (answered.has(m.messageId)) heads.add(newest.get(m.messageId)!);
    }
    if (mail.archiveSender) {
      const people = new Set(bareAddresses([...mail.to, ...mail.cc]));
      const own = ownAddresses();
      for (const m of visible) {
        const sender = m.author ?? m.from;
        if (!m.messageId || !sender || own.has(bareOf(sender))) continue;
        if (people.has(bareOf(sender)) && (!m.date || Date.parse(m.date) <= approved)) heads.add(newest.get(m.messageId)!);
      }
    }
    const conversation = visible.filter((m) => m.messageId && heads.has(newest.get(m.messageId)!) && (answered.has(m.messageId) || !m.date || Date.parse(m.date) <= approved));
    const groups = groupByMailbox(conversation);
    // The answered messages in the mailbox they were read from, also when the view doesn't have them.
    const wherever = [
      { messageId: mail.reply.messageId, mailbox: mail.reply.mailbox },
      ...(mail.covers ?? []).map((c) => ({ messageId: c.messageId, mailbox: c.mailbox })),
    ];
    for (const { messageId, mailbox } of wherever) {
      const id = (mailbox ? findMailbox(mailbox) : primaryMailbox())?.id;
      if (!id || groups.some((g) => g.mailbox === id && g.messageIds.includes(messageId))) continue;
      const group = groups.find((g) => g.mailbox === id && !g.source);
      if (group) group.messageIds.push(messageId);
      else groups.push({ mailbox: id, messageIds: [messageId] });
    }
    // Only a copy we stored: a mailbox that keeps its own (Gmail) files the reply itself.
    if (mail.messageId && mail.sentFolder?.status === 'ok' && mail.sentFolder.folder) {
      groups.push({ mailbox: mailboxOf(mail).id, messageIds: [mail.messageId], source: mail.sentFolder.folder });
    }
    const archived = await this.move(groups, 'archive');
    for (const { messageIds } of archived) for (const id of messageIds) this.archived.set(id, Date.now());
    emitChange();
    return archived;
  }

  /** Undo of archive(): moves exactly those messages back to INBOX, then polls so they show again. */
  async unarchive(archived: Archived): Promise<Archived> {
    const restored = await this.move(archived, 'inbox');
    if (!restored.length) throw new MailboxError('Not in the archive folder any more');
    for (const { messageIds } of archived) for (const id of messageIds) this.archived.delete(id);
    await this.refresh({ all: true });
    return restored;
  }

  /** The inbox copies of reports the owner marked as done, or an undo of that. */
  async moveReports(groups: Archived, to: 'archive' | 'inbox'): Promise<Archived> {
    const moved = await this.move(groups, to);
    for (const id of moved.flatMap((g) => g.messageIds)) to === 'archive' ? this.archived.set(id, Date.now()) : this.archived.delete(id);
    emitChange();
    return moved;
  }

  /**
   * Moves per mailbox and source folder (in parallel; INBOX unless `source` says otherwise); fails with
   * what did and didn't move when a mailbox fails. A dry run moves nothing: archived messages are only
   * hidden until the next poll.
   */
  private async move(groups: (Archived[number] & { source?: string })[], to: 'archive' | 'inbox'): Promise<Archived> {
    if (config.dryRun) return groups.map(({ mailbox, messageIds }) => ({ mailbox, messageIds }));
    const settled = await Promise.allSettled(
      groups.map(async ({ mailbox, messageIds, source }) => {
        const mb = config.mailboxes.find((m) => m.id === mailbox);
        if (!mb) throw new MailboxError(`No mailbox "${mailbox}"`);
        return { mailbox, messageIds: await moveMessages(mb, messageIds, to, source) };
      }),
    );
    const moved = settled.flatMap((r) => (r.status === 'fulfilled' && r.value.messageIds.length ? [r.value] : []));
    const failed = settled.flatMap((r, i) => (r.status === 'rejected' ? [`${groups[i].mailbox}: ${(r.reason as Error).message}`] : []));
    if (failed.length) {
      if (to === 'archive') for (const { messageIds } of moved) for (const id of messageIds) this.archived.set(id, Date.now());
      const count = moved.reduce((n, g) => n + g.messageIds.length, 0);
      throw new MailboxError(`${count ? `Moved ${count} message(s), but ` : ''}${failed.join('; ')}`);
    }
    return moved;
  }

  /** Each message's profile, computed once per call (grouping asks for it many times). */
  private profileKey(): (m: ScannedMessage) => string | undefined {
    const known = new Map<ScannedMessage, string | undefined>();
    return (m) => {
      if (!known.has(m)) known.set(m, this.profileFor?.(m));
      return known.get(m);
    };
  }

  /** The last poll without what was archived since. */
  private visible(): ScannedMessage[] {
    return this.archived.size ? this.messages.filter((m) => !m.messageId || !this.archived.has(m.messageId)) : this.messages;
  }

  /** Finds a message in the last poll by ref ("inbox:12", "support/inbox:7") or Message-ID. */
  find(refOrId: string): ScannedMessage | undefined {
    const wanted = refOrId.trim();
    // A Message-ID may come with a mailbox prefix ("support/<id@x>"); the list has each message once anyway.
    const { rest } = parseRef(wanted);
    const id = rest.includes('@') ? (rest.startsWith('<') ? rest : `<${rest}>`) : undefined;
    const sameRef = (ref: string) => ref.toLowerCase() === wanted.toLowerCase();
    return this.visible().find((m) => (id ? m.messageId === id : sameRef(m.ref) || !!m.alsoIn?.some((c) => sameRef(c.ref))));
  }

  /**
   * Everything about an item stays within its profile: its conversation, the Mailordomo mails that count
   * as its replies (a mail's `profile`), the same person's other conversations and its follow-ups. So a
   * profile's scoped view never shows a state or link that points into another profile.
   */
  overview(): InboxOverview {
    const own = ownAddresses();
    const messages = this.visible();
    const profileOf = this.profileKey();
    // Mails of the item's profile (all of them when profiles aren't known, e.g. in a bare test).
    const sameProfile = (mail: Mail, m: ScannedMessage) => !this.profileFor || effectiveProfile(mail) === profileOf(m);
    const mails = this.store.all().filter((m) => m.reply && m.status !== 'discarded');
    // Mails that aren't threaded replies (e.g. written as a plain draft when replying failed) still
    // answer whoever they went to: a message from that person before the mail counts as handled.
    const plain = this.store.all().filter((m) => !m.reply && m.status !== 'discarded');
    const plainTo = (m: ScannedMessage) => {
      const sender = m.author ?? m.from;
      if (!sender || !m.date) return [];
      const who = bareOf(sender);
      return plain.filter((p) => sameProfile(p, m) && (p.sentAt ?? p.createdAt) > m.date! && bareAddresses([...p.to, ...p.cc]).includes(who));
    };
    const newest = newestOfConversation(messages, profileOf);
    const items = messages.map((m): Omit<InboxItem, 'samePerson' | 'triage'> => {
      const replies = mails.filter((r) => !!m.messageId && sameProfile(r, m) && answeredBy(r).includes(m.messageId)).map((r) => ({ id: r.id, status: r.status }));
      const latest = m.messageId ? newest.get(m.messageId) : undefined;
      const earlier = messages.filter((o) => o !== m && o.messageId && newest.get(o.messageId) === m).map((o) => o.ref);
      const base = { ...m, profile: profileOf(m), snippet: (m.messageId && this.snippets.get(m.messageId)) ?? '', replies, earlier, followUps: this.followUpsFor?.(m) ?? [], work: this.workFor?.(m), report: this.reportFor?.(m) };
      if (m.from && own.has(bareOf(m.from)) && !m.author) return { ...base, state: 'own', reason: 'from you' };
      // The copy of a report that has its place in the Reports tab.
      if (base.report?.id) return { ...base, state: 'report', reason: `report R${base.report.id} of your job "${base.report.name}"` };
      // Only the newest message of a conversation needs an answer; replying to it covers the rest.
      if (latest && latest !== m) return { ...base, state: 'earlier', reason: `newer message in this conversation: ${latest.ref}` };
      if (m.answered) return { ...base, state: 'answered', reason: 'answered (↩ flag)' };
      if (m.messageId && this.repliedTo.has(m.messageId)) return { ...base, state: 'answered', reason: 'a mail in Sent replies to it' };
      if (replies.some((r) => r.status === 'sent')) return { ...base, state: 'answered', reason: 'replied from Mailordomo' };
      if (replies.length) return { ...base, state: 'drafted', reason: `Mailordomo ${replies.map((r) => `#${r.id} ${r.status}`).join(', ')}` };
      const later = plainTo(m);
      const laterText = later.map((p) => `#${p.id} ${p.status}`).join(', ');
      if (later.some((p) => p.status === 'sent')) return { ...base, state: 'answered', reason: `${laterText} went to them after this message (not threaded to it)` };
      if (later.length) return { ...base, state: 'drafted', reason: `${laterText} goes to them (not threaded to this message)` };
      if (m.messageId && this.done.has(m.messageId)) return { ...base, state: 'done', reason: 'marked "no reply needed"' };
      if (m.automated) return { ...base, state: 'automated', reason: m.automated };
      if (AUTO_REPLY_SUBJECT.test(base.snippet)) return { ...base, state: 'automated', reason: 'auto-reply (text)' };
      return { ...base, state: 'needs-reply' };
    });
    // The same person's other conversations: the newest message of each (not automated mail, not the owner's).
    const heads = new Map<string, Omit<InboxItem, 'samePerson' | 'triage'>[]>();
    for (const i of items) {
      if (i.state === 'own' || i.state === 'earlier' || i.state === 'automated' || i.state === 'report' || !i.messageId) continue;
      const who = personOf(i);
      if (who) heads.set(`${i.profile ?? ''}|${who}`, [...(heads.get(`${i.profile ?? ''}|${who}`) ?? []), i]);
    }
    const withPeople = items.map((i): InboxItem => {
      const who = i.state === 'own' ? undefined : personOf(i);
      const head = i.messageId ? newest.get(i.messageId) : undefined;
      const same = (who ? (heads.get(`${i.profile ?? ''}|${who}`) ?? []) : []).filter((o) => o !== i && o !== head && o.messageId !== head?.messageId).map((o) => o.messageId!);
      return { ...i, samePerson: same, triage: this.triageFor?.(i) };
    });
    const counts = Object.fromEntries(STATES.map((s) => [s, items.filter((i) => i.state === s).length])) as Record<InboxState, number>;
    const mailboxes = this.mailboxes();
    const errors = mailboxes.flatMap((mb) => {
      const error = this.scans.get(mb.id)?.error;
      return error ? [{ mailbox: mb.id, error }] : [];
    });
    const error = errors.map((e) => (mailboxes.length > 1 ? `${e.mailbox}: ${e.error}` : e.error)).join('; ') || undefined;
    return { items: withPeople, counts, checkedAt: this.checkedAt, checking: !!this.running, error, errors, mailboxes: mailboxes.map((m) => m.id), pollSeconds: config.inbox.pollSeconds };
  }
}
