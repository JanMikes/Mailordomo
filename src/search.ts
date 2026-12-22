// "Find a conversation" (the UI's `/`): people and subjects from the local header index. No message text and no
// mail server; the results open what already exists (the inbox message, or the person page at that conversation).

import { config, ownAddresses } from './config.ts';
import { bareOf, formAuthor, refFor } from './mailbox.ts';
import { mailIndex, type Located } from './mailindex.ts';

export interface FoundPerson {
  address: string;
  name?: string;
  messages: number;
  last?: string;
}

export interface FoundConversation {
  /** Message-ID (else ref) of the newest matching message. */
  anchor: string;
  /** Whose person page shows it: the sender, or for the owner's own mail its first other recipient. */
  person: string;
  name?: string;
  subject: string;
  date?: string;
  /** Matching messages in it. */
  count: number;
  mailbox: string;
  profile?: string;
}

export interface SearchResult {
  people: FoundPerson[];
  conversations: FoundConversation[];
  /** There are more conversations than returned. */
  more: boolean;
  /** False while a mailbox's index is still filling in: older mail may be missing. */
  indexComplete: boolean;
}

const MAX_PEOPLE = 6;
const MAX_CONVERSATIONS = 40;

/** Lowercase and without accents, so "novak" finds "Novák". */
export const fold = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

const nameIn = (formatted: string) => formatted.match(/^"?([^"<]+?)"?\s*</)?.[1]?.trim();

interface Row {
  located: Located;
  text: string;
}

export class Search {
  private readonly profileOf: (l: Located) => string;
  /** Every indexed message once (its first copy), newest first; rebuilt when the index changed. */
  private rows: Row[] = [];
  private builtAt = -1;

  constructor(deps: { profileOf: (l: Located) => string }) {
    this.profileOf = deps.profileOf;
  }

  private index(): Row[] {
    if (this.builtAt === mailIndex.version) return this.rows;
    const seen = new Set<string>();
    const rows: Row[] = [];
    for (const located of mailIndex.all(config.mailboxes.map((m) => m.id))) {
      const e = located.entry;
      if (e.messageId) {
        if (seen.has(e.messageId)) continue;
        seen.add(e.messageId);
      }
      rows.push({ located, text: fold([e.from ?? '', ...(e.replyTo ?? []), ...e.to, ...e.cc, e.subject].join('\n')) });
    }
    const at = (r: Row) => Date.parse(r.located.entry.date ?? '') || 0;
    this.rows = rows.sort((a, b) => at(b) - at(a));
    this.builtAt = mailIndex.version;
    return this.rows;
  }

  /** Every word must appear in the message's people or subject. With `profile`, only that profile's messages. */
  find(query: string, profile?: string): SearchResult {
    const words = fold(query).split(/\s+/).filter(Boolean);
    const own = ownAddresses();
    const people = new Map<string, FoundPerson>();
    const conversations: FoundConversation[] = [];
    const byId = new Map<string, FoundConversation>();
    let more = false;
    for (const { located, text } of this.index()) {
      if (!words.every((w) => text.includes(w))) continue;
      const itsProfile = this.profileOf(located);
      if (profile && itsProfile !== profile) continue;
      const e = located.entry;
      const author = formAuthor(e.from, e.replyTo ?? []);
      const involved = [author ?? e.from, ...e.to, ...e.cc].filter((a): a is string => !!a && !own.has(bareOf(a)));
      for (const a of involved) {
        if (!words.every((w) => fold(a).includes(w))) continue;
        const address = bareOf(a);
        const p = people.get(address) ?? { address, messages: 0, last: e.date };
        p.messages++;
        p.name ??= nameIn(a);
        people.set(address, p);
      }
      if (!involved.length) continue;
      const ids = [e.messageId, e.inReplyTo, ...e.references].filter((id): id is string => !!id);
      let conversation = ids.map((id) => byId.get(id)).find((c) => c);
      if (!conversation) {
        if (conversations.length >= MAX_CONVERSATIONS) {
          more = true;
          continue;
        }
        conversation = {
          anchor: e.messageId ?? refFor(located.mailbox, located.folder.path, e.uid),
          person: bareOf(involved[0]),
          name: nameIn(involved[0]),
          subject: e.subject,
          date: e.date,
          count: 0,
          mailbox: located.mailbox,
          profile: itsProfile,
        };
        conversations.push(conversation);
      }
      conversation.count++;
      for (const id of ids) byId.set(id, conversation);
    }
    return {
      people: [...people.values()].sort((a, b) => b.messages - a.messages).slice(0, MAX_PEOPLE),
      conversations,
      more,
      indexComplete: config.mailboxes.every((m) => mailIndex.complete(m.id)),
    };
  }
}
