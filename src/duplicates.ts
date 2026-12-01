// Guards against mailing someone twice by accident: a second reply to the same message, or another
// mail to the same person a few days after the last one (e.g. a reply written as a plain draft
// because threading failed, then a threaded one in another session). Creating such a mail needs an
// explicit `allowDuplicate`, and approving one while the earlier mail is queued or sent needs
// The owner's confirmation. A sent mail stops counting for a person once they have written since: replying
// again then continues the conversation. See docs/decisions.md (2026-10-06 and 2026-10-19, duplicate replies).
import addressparser from 'nodemailer/lib/addressparser';
import { config } from './config.ts';
import type { Mail } from './store.ts';

/** A mail to the same recipient within this many days counts as a possible duplicate. */
export const RECENT_DAYS = 14;

export interface Overlap {
  id: number;
  status: Mail['status'];
  subject: string;
  to: string[];
  /** When it was sent, else created. */
  at: string;
  /** The same message is answered twice, or the same person is mailed again. */
  why: 'same-message' | 'same-recipient';
  /** The shared recipients (same-recipient). */
  shared: string[];
}

/** What a mail (or a draft about to be created) is compared by. */
export interface Candidate {
  id?: number;
  to: string[] | string | undefined;
  cc?: string[] | string | undefined;
  /** Message-ID of the original, for a reply. */
  replyTo?: string;
  /** Message-IDs of the other messages the reply answers too. */
  covers?: string[];
  /** Its profile: the same-recipient rule compares only mails of the same profile (none given: all). */
  profile?: string;
}

/** Bare lowercase addresses from "Name <a@b>, c@d" strings or arrays. */
export function bareAddresses(value: string[] | string | undefined): string[] {
  const list = Array.isArray(value) ? value.join(', ') : (value ?? '');
  const flat = (items: ReturnType<typeof addressparser>): string[] => items.flatMap((a) => (a.group ? flat(a.group) : a.address ? [a.address.toLowerCase()] : []));
  return [...new Set(flat(addressparser(list)))];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** What's compared of an existing mail (a stored one, or one earlier in the same batch). */
export type Existing = Pick<Mail, 'id' | 'status' | 'subject' | 'to' | 'cc' | 'createdAt' | 'sentAt'> & { reply?: { messageId: string }; covers?: { messageId: string }[]; profile?: string };

/** The messages a mail answers: the one it replies to and those it covers. */
export const answeredBy = (m: { reply?: { messageId: string }; covers?: { messageId: string }[] }): string[] =>
  m.reply ? [m.reply.messageId, ...(m.covers ?? []).map((c) => c.messageId)] : [];

/** When an address last wrote to the owner (ISO), if known. */
export type LastWrote = (address: string) => string | undefined;

/**
 * Mails (not discarded) that answer the same message, or went or go to the same To/Cc recipient recently.
 * A sent mail doesn't count for the recipients who wrote after it was sent (`lastWrote`); a reply to the
 * same message doesn't count once any of its recipients has. "Same message" is checked across every
 * profile (one message has one answer); "same recipient" only within the candidate's profile, when it
 * has one (another profile mailing the same person is no duplicate).
 */
export function overlapsOf(candidate: Candidate, mails: Existing[], lastWrote: LastWrote = () => undefined, now = Date.now()): Overlap[] {
  const mine = new Set([...bareAddresses(candidate.to), ...bareAddresses(candidate.cc)]);
  const answers = new Set([candidate.replyTo, ...(candidate.covers ?? [])].filter(Boolean));
  const out: Overlap[] = [];
  for (const m of mails) {
    if (m.id === candidate.id || m.status === 'discarded') continue;
    const at = m.sentAt ?? m.createdAt;
    const base = { id: m.id, status: m.status, subject: m.subject, to: m.to, at };
    const sentAt = m.status === 'sent' ? Date.parse(at) : NaN;
    const wroteSince = (a: string) => Date.parse(lastWrote(a) ?? '') > sentAt;
    if (answeredBy(m).some((id) => answers.has(id))) {
      if ([...m.to, ...m.cc].flatMap((a) => bareAddresses(a)).some(wroteSince)) continue;
      out.push({ ...base, why: 'same-message', shared: [] });
      continue;
    }
    if (candidate.profile !== undefined && m.profile !== candidate.profile) continue;
    if (Math.abs(now - Date.parse(at)) > RECENT_DAYS * DAY_MS) continue;
    const shared = [...m.to, ...m.cc].flatMap((a) => bareAddresses(a)).filter((a) => mine.has(a) && !wroteSince(a));
    if (shared.length) out.push({ ...base, why: 'same-recipient', shared: [...new Set(shared)] });
  }
  return out;
}

/** Overlaps that are already on their way or out: approving another one needs the owner's confirmation. */
export const goneOut = (overlaps: Overlap[]) => overlaps.filter((o) => o.status === 'queued' || o.status === 'sending' || o.status === 'sent');

const when = (iso: string) => new Date(iso).toLocaleString(config.owner.locale, { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });

/** `#12 (sent 10/6, 01:41 PM) "Your question", also to alice@example.com` (owner.locale's date format). */
export function describe(o: Overlap): string {
  const why = o.why === 'same-message' ? 'replies to the same message' : `also to ${o.shared.join(', ')}`;
  return `#${o.id} (${o.status} ${when(o.at)}) "${o.subject}", ${why}`;
}
