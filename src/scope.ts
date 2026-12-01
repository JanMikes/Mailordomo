// Scoping by profile: which profile a mailbox message is in, for every view that lists messages
// (inbox, threads, a person's history, follow-ups). profileOf (profiles.ts) decides from headers; this
// adds what it can't see from one message alone, without any IMAP round-trip (header index + stored mails):
// - A message that exists in several mailboxes has one profile: that of its copy in the first mailbox of
//   config.json (the inbox view shows that copy too).
// - The owner's own outgoing mail: a stored mail (sent from here) keeps the mail's profile; one sent from
//   another client (Apple Mail) takes the profile of the message it answers. Sender rules can't route it
//   (the sender is the owner), so without this the owner's half of a conversation would fall to the
//   mailbox's default profile and vanish from the conversation's scoped views.
// Every view routes a message from the same headers, whatever it passes in: the inbox view's copy, else the
// header index entry, else what the caller has. Results are memoized until the index or the mails change,
// except one routed from a source that may still change (the caller's own copy, or an index entry from
// before the delivery headers were indexed: a later sync fills them in).

import type { InboxOverview } from './inbox.ts';
import type { IndexEntry } from './mailindex.ts';
import { bareAddress, type RoutedMessage } from './profiles.ts';

/** A message with the mailbox it was found in (any shape: summary, scanned, full, thread message, index entry). */
export type ScopedMessage = RoutedMessage & { mailbox: string };

export interface ScopeDeps {
  /** Mailbox ids in config.json order. */
  mailboxOrder: () => string[];
  /** profiles.ts › Router.profileOf */
  route: (m: RoutedMessage, mailbox: string) => string;
  /** The owner's override for a Message-ID (routing.json). */
  override: (messageId: string) => string | undefined;
  /** Profile ids that contain the mailbox. */
  candidates: (mailbox: string) => string[];
  /** Indexed copies of a Message-ID (mailindex.ts › find). */
  copies: (messageId: string) => { mailbox: string; entry: IndexEntry }[];
  /** The inbox view's copy (it has every routing header, Delivered-To too). */
  scanned?: (messageId: string) => ScopedMessage | undefined;
  /** The profile of a stored mail with this Message-ID (a sent one). */
  storedProfile: (messageId: string) => string | undefined;
  /** The owner's addresses. */
  own: () => Set<string>;
  /** A form mail's real author (mailbox.ts › formAuthor). */
  formAuthor: (from: string | undefined, replyTo: string[]) => string | undefined;
  /** Goes up when anything routing depends on changes (index version). */
  version: () => number;
}

/** The routing headers of an index entry. */
export function entryRoute(e: IndexEntry, formAuthor: ScopeDeps['formAuthor']): RoutedMessage {
  const author = formAuthor(e.from, e.replyTo ?? []);
  const deliveredTo = [...new Set([...(e.deliveredTo ?? []), ...(e.xOriginalTo ?? [])])];
  return { messageId: e.messageId, inReplyTo: e.inReplyTo, references: e.references, from: e.from, ...(author ? { author } : {}), to: e.to, cc: e.cc, deliveredTo, subject: e.subject };
}

/** An entry indexed before the delivery headers were kept: routing from it may change once a sync fills them in. */
const lacksDelivery = (e: IndexEntry) => e.deliveredTo === undefined || e.xOriginalTo === undefined;

/** A profile, and whether it may be memoized (it came only from sources that won't change by themselves). */
type Decided = { profile: string; stable: boolean };

const MAX_DEPTH = 20;

export class Scope {
  private readonly deps: ScopeDeps;
  private memo = new Map<string, string>();
  private memoVersion = -1;

  constructor(deps: ScopeDeps) {
    this.deps = deps;
  }

  /** Call when mails or routing overrides change. */
  invalidate() {
    this.memo.clear();
  }

  /** The profile of an index entry in a mailbox. */
  ofEntry(mailbox: string, entry: IndexEntry): string {
    return this.ofMessage({ ...entryRoute(entry, this.deps.formAuthor), mailbox });
  }

  /** The profile a message belongs to (see the top of this file). */
  ofMessage(m: ScopedMessage): string {
    if (this.memoVersion !== this.deps.version()) {
      this.memo.clear();
      this.memoVersion = this.deps.version();
    }
    return this.resolve(m, new Set()).profile;
  }

  private rank(mailbox: string): number {
    const i = this.deps.mailboxOrder().indexOf(mailbox);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  }

  private resolve(m: ScopedMessage, seen: Set<string>): Decided {
    const id = m.messageId;
    if (!id) return { profile: this.deps.route(m, m.mailbox), stable: false };
    const copies = this.deps.copies(id);
    const mailbox = [m.mailbox, ...copies.map((c) => c.mailbox)].reduce((a, b) => (this.rank(b) < this.rank(a) ? b : a));
    const key = `${mailbox}|${id}`;
    const known = this.memo.get(key);
    if (known) return { profile: known, stable: true };
    const { headers, stable } = this.headers(m, mailbox, copies);
    const decided = this.decide(id, mailbox, headers, seen);
    const result = { profile: decided.profile, stable: stable && decided.stable };
    if (result.stable) this.memo.set(key, result.profile);
    return result;
  }

  /**
   * The headers a message is routed by, the same in every view: the inbox view's copy (it has every
   * routing header), else the index entry of the chosen mailbox (or any copy), else the caller's copy.
   * `stable`: not the caller's copy, and not an entry still missing the delivery headers.
   */
  private headers(m: ScopedMessage, mailbox: string, copies: { mailbox: string; entry: IndexEntry }[]): { headers: RoutedMessage; stable: boolean } {
    const scanned = m.messageId ? this.deps.scanned?.(m.messageId) : undefined;
    if (scanned) return { headers: scanned, stable: true };
    const entry = (copies.find((c) => c.mailbox === mailbox) ?? copies[0])?.entry;
    if (entry) return { headers: entryRoute(entry, this.deps.formAuthor), stable: !lacksDelivery(entry) };
    return { headers: m, stable: false };
  }

  private decide(id: string, mailbox: string, h: RoutedMessage, seen: Set<string>): Decided {
    const candidates = this.deps.candidates(mailbox);
    const ok = (p: string | undefined): p is string => !!p && candidates.includes(p);
    // The owner's override for this very message wins (as in profileOf).
    const override = this.deps.override(id);
    if (ok(override)) return { profile: override, stable: true };
    // A mail sent from here: its own profile.
    const stored = this.deps.storedProfile(id);
    if (ok(stored)) return { profile: stored, stable: true };
    // The owner's mail sent from elsewhere: the profile of the message it answers (newest reference first).
    const sender = bareAddress(h.author ?? h.from);
    let stable = true;
    if (!h.author && sender && this.deps.own().has(sender) && seen.size < MAX_DEPTH) {
      seen.add(id);
      for (const ref of [h.inReplyTo, ...[...(h.references ?? [])].reverse()]) {
        if (!ref || seen.has(ref)) continue;
        const where = this.deps.copies(ref)[0]?.mailbox ?? this.deps.scanned?.(ref)?.mailbox;
        if (!where) continue;
        const parent = this.resolve({ messageId: ref, mailbox: where }, seen);
        stable &&= parent.stable;
        if (ok(parent.profile)) return { profile: parent.profile, stable };
      }
    }
    return { profile: this.deps.route(h, mailbox), stable };
  }
}

/**
 * The "Needs reply" overview of one profile: its items (by each item's profile), counts of those, and only
 * the profile's mailboxes and their errors. Links to items outside it (same person, earlier) are dropped.
 */
export function scopeOverview<O extends InboxOverview>(overview: O, profile: { id: string; mailboxes: string[] }): O {
  const items = overview.items.filter((i) => i.profile === profile.id);
  const ids = new Set(items.flatMap((i) => (i.messageId ? [i.messageId] : [])));
  const refs = new Set(items.map((i) => i.ref));
  const kept = items.map((i) => ({ ...i, samePerson: i.samePerson.filter((id) => ids.has(id)), earlier: i.earlier.filter((r) => refs.has(r)) }));
  const counts = Object.fromEntries(Object.keys(overview.counts).map((s) => [s, items.filter((i) => i.state === s).length])) as O['counts'];
  const mailboxes = overview.mailboxes.filter((m) => profile.mailboxes.includes(m));
  const errors = overview.errors.filter((e) => profile.mailboxes.includes(e.mailbox));
  const error = errors.map((e) => (mailboxes.length > 1 ? `${e.mailbox}: ${e.error}` : e.error)).join('; ') || undefined;
  return { ...overview, items: kept, counts, mailboxes, errors, error };
}

/**
 * A scoped list from a source that can't filter by profile (IMAP): asks for more each round (bounded) until
 * `limit` items pass `keep`, or the source has no more, or `max` / `rounds` is reached.
 */
export async function fillScoped<T, E>(
  fetch: (count: number) => Promise<{ messages: T[]; errors: E[] }>,
  keep: (m: T) => boolean,
  limit: number,
  { max = 200, rounds = 4 }: { max?: number; rounds?: number } = {},
): Promise<{ messages: T[]; errors: E[] }> {
  let count = Math.min(max, limit * 3);
  for (let round = 1; ; round++) {
    const { messages, errors } = await fetch(count);
    const kept = messages.filter(keep);
    if (kept.length >= limit || messages.length < count || count >= max || round >= rounds) return { messages: kept.slice(0, limit), errors };
    count = Math.min(max, count * 2);
  }
}
