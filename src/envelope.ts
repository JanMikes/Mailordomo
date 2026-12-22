// Fetching messages by UID so that none is silently left out. iCloud omits some old messages from any
// FETCH that asks for ENVELOPE (no error, the UID is just missing from the answer), while it returns
// their headers, structure and content normally. For those the envelope is built from the headers here.
import type { FetchMessageObject, FetchQueryObject, ImapFlow, MessageAddressObject, MessageEnvelopeObject } from 'imapflow';
import parseAddresses from 'nodemailer/lib/addressparser';

const ENVELOPE_HEADERS = ['date', 'subject', 'from', 'sender', 'reply-to', 'to', 'cc', 'bcc', 'message-id', 'in-reply-to'];

function decodeBytes(bytes: Buffer, charset: string): string {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return bytes.toString('utf8'); // a charset nobody knows
  }
}

/** RFC 2047 encoded words ("=?iso-8859-2?Q?...?=") as text. */
export function decodeWords(value: string): string {
  // Whitespace between two encoded words isn't part of the text.
  const joined = value.replace(/(\?=)\s+(?==\?[^?\s]+\?[bq]\?[^?]*\?=)/gi, '$1');
  return joined.replace(/(?:=\?[^?\s]+\?[bq]\?[^?]*\?=)+/gi, (run) => {
    // Neighbours in one charset are decoded together: some senders split a character between them.
    const chunks: { charset: string; bytes: Buffer[] }[] = [];
    for (const [, name, encoding, data] of run.matchAll(/=\?([^?\s]+)\?([bq])\?([^?]*)\?=/gi)) {
      const charset = name.split('*')[0].toLowerCase();
      const bytes = encoding.toLowerCase() === 'b'
        ? Buffer.from(data, 'base64')
        : Buffer.from(data.replaceAll('_', ' ').replace(/=([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'latin1');
      const last = chunks.at(-1);
      if (last?.charset === charset) last.bytes.push(bytes);
      else chunks.push({ charset, bytes: [bytes] });
    }
    return chunks.map((c) => decodeBytes(Buffer.concat(c.bytes), c.charset)).join('');
  });
}

/** What the server's ENVELOPE would say, from the message's headers. A missing or broken header is left out. */
export function envelopeFromHeaders(headers: Buffer | undefined): MessageEnvelopeObject {
  const unfolded = headers?.toString('utf8').replace(/\r?\n(?=[ \t])/g, '') ?? '';
  const raw = (name: string) => unfolded.match(new RegExp(`^${name}:[ \\t]*(.*)$`, 'im'))?.[1].trim() || undefined;
  // Addresses are split before their names are decoded: a decoded name may contain a comma.
  const list = (name: string): MessageAddressObject[] =>
    parseAddresses(raw(name) ?? '', { flatten: true }).filter((a) => a.address).map((a) => ({ name: decodeWords(a.name ?? ''), address: a.address }));
  const date = new Date(raw('date') ?? NaN);
  const subject = raw('subject');
  return {
    ...(Number.isNaN(date.getTime()) ? {} : { date }),
    ...(subject ? { subject: decodeWords(subject) } : {}),
    messageId: raw('message-id')?.match(/<[^<>\s]+>/)?.[0],
    inReplyTo: raw('in-reply-to'),
    from: list('from'),
    sender: list('sender'),
    replyTo: list('reply-to'),
    to: list('to'),
    cc: list('cc'),
    bcc: list('bcc'),
  };
}

/**
 * The messages with these UIDs in the open folder, their envelope included. All are collected before
 * this returns, so the caller may run other commands on the connection. One that's gone is left out.
 */
export async function fetchMessages(client: Pick<ImapFlow, 'fetch'>, uids: number[], query: FetchQueryObject): Promise<FetchMessageObject[]> {
  if (!uids.length) return [];
  const found: FetchMessageObject[] = [];
  for await (const m of client.fetch(uids, { ...query, uid: true, envelope: true }, { uid: true })) found.push(m);
  const got = new Set(found.map((m) => m.uid));
  const left = uids.filter((u) => !got.has(u));
  if (left.length) {
    const headers = [...new Set([...(Array.isArray(query.headers) ? query.headers : []), ...ENVELOPE_HEADERS])];
    for await (const m of client.fetch(left, { ...query, uid: true, envelope: false, headers }, { uid: true })) {
      found.push({ ...m, envelope: envelopeFromHeaders(m.headers) });
    }
  }
  return found;
}

/** One message by UID, as fetchMessages; undefined when it's gone. */
export const fetchMessage = async (client: Pick<ImapFlow, 'fetch'>, uid: number, query: FetchQueryObject) => (await fetchMessages(client, [uid], query))[0] as FetchMessageObject | undefined;
