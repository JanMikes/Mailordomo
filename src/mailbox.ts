// Reading the owner's mailboxes over IMAP: list folders and messages, read one message, find its thread.
// Everything here is read-only (EXAMINE + BODY.PEEK), so nothing gets marked as read. The
// exceptions: appendToSent() stores a sent mail in the Sent folder, markAnswered() sets \Answered on
// an original after its reply was sent, and moveMessages() archives inbox mail when the owner clicks
// "Mark as done" (or undoes it).
// With several mailboxes, a ref names its mailbox ("support/inbox:12"; the primary one has no
// prefix), a Message-ID is looked up in all of them, and a thread is collected from all of them.
import type { FetchMessageObject, ImapFlow, MessageAddressObject, MessageStructureObject } from 'imapflow';
import { config, ownAddresses, primaryMailbox, readableMailboxes, type MailboxConfig } from './config.ts';
import { mailIndex, type FolderIndex, type IndexEntry, type Located as IndexLocated } from './mailindex.ts';
import { fingerprintOf, messageCache, unfold, type CacheEntry } from './msgcache.ts';
import { fetchMessage, fetchMessages } from './envelope.ts';
import { OAuthError } from './oauth.ts';
import { findSentFolder, imapClient } from './transport.ts';

export class MailboxError extends Error {}

export interface MessageSummary {
  /** "inbox:12" or "support/inbox:7": [mailbox/]folder:UID. Changes when the message is moved; the Message-ID doesn't. */
  ref: string;
  /** Id of the mailbox it was read from. */
  mailbox: string;
  folder: string;
  uid: number;
  messageId?: string;
  date?: string;
  from?: string;
  to: string[];
  cc: string[];
  subject: string;
  seen: boolean;
  answered: boolean;
  flagged: boolean;
  attachments: Attachment[];
  /** Who really wrote it, when one of the owner's read-only app mailboxes sent it on someone's behalf (see formAuthor). */
  author?: string;
}

export interface Attachment {
  /** IMAP body part, e.g. "2" or "1.2". */
  part: string;
  filename: string;
  type: string;
  size?: number;
  inline: boolean;
}

export interface Message extends MessageSummary {
  replyTo: string[];
  /** Delivered-To / X-Original-To addresses (profile routing, `match.to`). */
  deliveredTo?: string[];
  inReplyTo?: string;
  references: string[];
  /** The text/plain part, or text derived from the HTML part when there is none. */
  text: string;
  html?: string;
}

export interface Folder {
  path: string;
  specialUse?: string;
  messages?: number;
  unseen?: number;
}

export interface ListOptions {
  /** One mailbox (id or address); all readable ones when not given. */
  mailbox?: string;
  folder?: string;
  limit?: number;
  unread?: boolean;
  search?: string;
  from?: string;
  since?: string;
  /** Only these mailboxes (a profile's); `mailbox` narrows further. */
  mailboxes?: string[];
}

// Seznam's ENVELOPE leaves out In-Reply-To, so threading headers are always fetched explicitly.
const THREAD_HEADERS = ['message-id', 'in-reply-to', 'references', 'reply-to'];
const MAX_PART_BYTES = 2 * 1024 * 1024;
// Bounds one request (incl. a thread lookup) so a hung server can't hold up the queue's \Answered step.
const REQUEST_TIMEOUT_MS = 90_000;
// Folders that are never part of a conversation.
const SKIP_SPECIAL = new Set(['\\Junk', '\\Drafts', '\\Trash', '\\All', '\\Flagged']);

// One IMAP connection at a time per mailbox: Claude may run several CLI commands in parallel,
// and the provider limits concurrent logins. Different mailboxes are independent.
const chains = new Map<string, Promise<unknown>>();
/** Requests waiting for a mailbox's connection: background work (warming the cache) gives way to them. */
const waiting = new Map<string, number>();
const othersWaiting = (mailboxId: string) => (waiting.get(mailboxId) ?? 0) > 0;

/**
 * A connect failure, as opposed to an error inside the request (multi-mailbox lookups skip the former).
 * Nothing reached the mailbox, so whatever the request was, it's safe to run it again.
 */
export class ConnectError extends MailboxError {}

// Seznam drops connections (an "Unexpected close", or during the TLS handshake) when one address
// logs in too often, and a sent reply alone used to cost five or more logins. So a mailbox's
// connection stays open for IMAP_KEEP_SECONDS after a request and the next one reuses it (polls, a
// reply's steps after sending, a series of reads), logins to the same server are spaced out, and a
// failed connect is tried again a few times. A failed login (wrong password) isn't.
const KEEP_MS = config.imap.keepSeconds * 1000;
const LOGIN_GAP_MS = 1_500;
const CONNECT_RETRY_MS = [2_000, 6_000, 15_000];
const NOOP_TIMEOUT_MS = 10_000;

/** Connections kept open between requests, by mailbox id. */
const kept = new Map<string, { client: ImapFlow; timer: NodeJS.Timeout }>();
/** The earliest next login per IMAP server (several mailboxes share imap.seznam.cz). */
const nextLoginAt = new Map<string, number>();
let shuttingDown = false;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function loginSlot(host: string): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, nextLoginAt.get(host) ?? 0);
  nextLoginAt.set(host, at + LOGIN_GAP_MS);
  return at > now ? sleep(at - now) : Promise.resolve();
}

async function login(mailbox: MailboxConfig): Promise<ImapFlow> {
  let refusedToken = false;
  for (let attempt = 1; ; attempt++) {
    await loginSlot(mailbox.imap.host);
    let client;
    try {
      // An OAuth mailbox needs a token first; after a refused login, a fresh one (tried once).
      client = await imapClient(mailbox, { fresh: refusedToken });
    } catch (err) {
      if (err instanceof OAuthError && err.kind === 'transient' && CONNECT_RETRY_MS[attempt - 1] !== undefined && !shuttingDown) {
        console.warn(`IMAP ${mailbox.id}: ${err.message}, trying again`);
        await sleep(CONNECT_RETRY_MS[attempt - 1]);
        continue;
      }
      throw new ConnectError(`Could not connect to IMAP ${mailbox.imap.host} (mailbox ${mailbox.id}): ${(err as Error).message}`);
    }
    try {
      await client.connect();
      client.on('close', () => {
        const k = kept.get(mailbox.id);
        if (k?.client !== client) return;
        clearTimeout(k.timer);
        kept.delete(mailbox.id);
      });
      return client;
    } catch (err) {
      client.close();
      const reason = (err as Error).message || (err as { code?: string }).code || 'connection failed';
      const wait = CONNECT_RETRY_MS[attempt - 1];
      const refused = (err as { authenticationFailed?: boolean }).authenticationFailed;
      if (refused && mailbox.oauth && !refusedToken) {
        refusedToken = true;
        continue;
      }
      if (wait === undefined || shuttingDown || refused) {
        throw new ConnectError(`Could not connect to IMAP ${mailbox.imap.host} (mailbox ${mailbox.id}): ${reason}${attempt > 1 ? ` (tried ${attempt} times)` : ''}`);
      }
      const ms = Math.round(wait * (1 + Math.random() * 0.3));
      console.warn(`IMAP ${mailbox.id}: could not connect (${reason}), trying again in ${Math.round(ms / 1000)} s`);
      await sleep(ms);
    }
  }
}

/** The kept connection if the server still answers on it, else a new login. */
async function connection(mailbox: MailboxConfig): Promise<ImapFlow> {
  const k = kept.get(mailbox.id);
  if (k) {
    kept.delete(mailbox.id);
    clearTimeout(k.timer);
    let timer: NodeJS.Timeout | undefined;
    const alive =
      k.client.usable &&
      (await Promise.race([
        k.client.noop().then(() => k.client.usable, () => false),
        new Promise<boolean>((resolve) => (timer = setTimeout(() => resolve(false), NOOP_TIMEOUT_MS))),
      ]));
    clearTimeout(timer);
    if (alive) return k.client;
    k.client.close();
  }
  return login(mailbox);
}

/** Keeps a connection whose request went fine for the mailbox's next one; logs out after KEEP_MS unused. */
function keep(mailbox: MailboxConfig, client: ImapFlow) {
  if (KEEP_MS <= 0 || shuttingDown || !client.usable) return client.logout().catch(() => client.close());
  const timer = setTimeout(() => {
    if (kept.get(mailbox.id)?.client !== client) return;
    kept.delete(mailbox.id);
    void client.logout().catch(() => client.close());
  }, KEEP_MS);
  timer.unref();
  kept.set(mailbox.id, { client, timer });
}

/** Logs out the connections kept open, and keeps none from now on (shutdown). */
export async function closeConnections() {
  shuttingDown = true;
  const open = [...kept.values()];
  kept.clear();
  await Promise.race([
    Promise.all(open.map(({ client, timer }) => (clearTimeout(timer), client.logout().catch(() => client.close())))),
    sleep(3_000),
  ]);
}

function withImap<T>(mailbox: MailboxConfig, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  if (mailbox.problem) return Promise.reject(new ConnectError(`Mailbox ${mailbox.id} is ${mailbox.problem}`));
  waiting.set(mailbox.id, (waiting.get(mailbox.id) ?? 0) + 1);
  const run = (chains.get(mailbox.id) ?? Promise.resolve()).then(async () => {
    waiting.set(mailbox.id, (waiting.get(mailbox.id) ?? 1) - 1);
    const client = await connection(mailbox);
    let timedOut = false;
    let ok = false;
    const timer = setTimeout(() => {
      timedOut = true;
      client.close();
    }, REQUEST_TIMEOUT_MS);
    try {
      const result = await fn(client);
      ok = true;
      return result;
    } catch (err) {
      if (timedOut) throw new MailboxError(`IMAP request took longer than ${REQUEST_TIMEOUT_MS / 1000}s and was aborted`);
      throw err;
    } finally {
      clearTimeout(timer);
      // After an error the connection may be in any state: the next request gets a new one.
      if (ok) await keep(mailbox, client);
      else if (!timedOut) await client.logout().catch(() => client.close());
    }
  });
  chains.set(mailbox.id, run.catch(() => undefined));
  return run;
}

/**
 * One connection to each mailbox at the same time (for a thread that runs through several). Mailboxes
 * that can't be reached are left out and listed in `skipped`. Inside `fn`, use only the given clients:
 * calling withImap() for one of these mailboxes would wait for this very request.
 */
function withImaps<T>(mailboxes: MailboxConfig[], fn: (clients: Map<MailboxConfig, ImapFlow>, skipped: string[]) => Promise<T>): Promise<T> {
  // Always acquired in config order, so two of these can't wait for each other.
  const ordered = config.mailboxes.filter((m) => mailboxes.includes(m));
  const step = (i: number, clients: Map<MailboxConfig, ImapFlow>, skipped: string[]): Promise<T> => {
    if (i === ordered.length) return fn(clients, skipped);
    const mb = ordered[i];
    let connected = false;
    return withImap(mb, (client) => {
      connected = true;
      return step(i + 1, new Map(clients).set(mb, client), skipped);
    }).catch((err) => {
      if (connected || !(err instanceof ConnectError)) throw err;
      return step(i + 1, clients, [...skipped, err.message]);
    });
  };
  return step(0, new Map(), []);
}

/** Runs `fn` on each mailbox (in parallel: separate accounts), collecting results and per-mailbox errors. */
async function eachMailbox<T>(mailboxes: MailboxConfig[], fn: (mb: MailboxConfig, client: ImapFlow) => Promise<T>) {
  const settled = await Promise.allSettled(mailboxes.map((mb) => withImap(mb, (client) => fn(mb, client))));
  const results: [MailboxConfig, T][] = [];
  const errors: { mailbox: string; error: string }[] = [];
  settled.forEach((r, i) => (r.status === 'fulfilled' ? results.push([mailboxes[i], r.value]) : errors.push({ mailbox: mailboxes[i].id, error: (r.reason as Error).message })));
  return { results, errors };
}

/** The mailboxes a request covers: the named one (id or address), else every readable one. */
function mailboxesFor(idOrAddress?: string): MailboxConfig[] {
  if (!idOrAddress) return readableMailboxes();
  const wanted = idOrAddress.trim().toLowerCase();
  const mb = config.mailboxes.find((m) => m.id === wanted || m.from.address.toLowerCase() === wanted);
  if (!mb) throw new MailboxError(`No mailbox "${idOrAddress}" (have: ${config.mailboxes.map((m) => m.id).join(', ')})`);
  return [mb];
}

async function inFolder<T>(client: ImapFlow, folder: string, fn: () => Promise<T>, readOnly = true): Promise<T> {
  const lock = await client.getMailboxLock(folder, { readOnly });
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

// ---------- formatting ----------

export const formatAddress = (a: MessageAddressObject): string =>
  a.name && a.name !== a.address ? `"${a.name.replaceAll('"', '')}" <${a.address}>` : (a.address ?? '');

const addresses = (list?: MessageAddressObject[]) => (list ?? []).filter((a) => a.address).map(formatAddress);

const refName = (folder: string) => (folder.toUpperCase() === 'INBOX' ? 'inbox' : folder);

/** "inbox:12" in the primary mailbox, "support/inbox:7" in another one. */
export const refFor = (mailbox: MailboxConfig | string, folder: string, uid: number) => {
  const id = typeof mailbox === 'string' ? mailbox : mailbox.id;
  return `${id === primaryMailbox().id ? '' : `${id}/`}${refName(folder)}:${uid}`;
};

/** Splits off a mailbox prefix ("support/inbox:12", "support/<id@x>"). Only configured ids count as one. */
export function parseRef(ref: string): { mailbox?: MailboxConfig; rest: string } {
  const trimmed = ref.trim();
  const m = trimmed.match(/^([a-z][a-z0-9-]*)\/(.+)$/i);
  const mailbox = m ? config.mailboxes.find((x) => x.id === m[1].toLowerCase()) : undefined;
  return mailbox ? { mailbox, rest: m![2].trim() } : { rest: trimmed };
}

const headerValue = (headers: Buffer | undefined, name: string): string | undefined => {
  const unfolded = headers?.toString('utf8').replace(/\r?\n[ \t]+/g, ' ') ?? '';
  return unfolded.match(new RegExp(`^${name}:[ \\t]*(.*)$`, 'im'))?.[1].trim() || undefined;
};

export const messageIds = (value: string | undefined): string[] => value?.match(/<[^<>\s]+>/g) ?? [];

// Where a message was delivered: used by profile routing (`match.to`), e.g. mail to an alias that forwards.
const DELIVERY_HEADERS = ['delivered-to', 'x-original-to'];

/** The addresses in every Delivered-To / X-Original-To header, or with `only` in one of them (both may appear several times). */
function deliveredTo(headers: Buffer | undefined, only?: 'delivered-to' | 'x-original-to'): string[] {
  const unfolded = headers?.toString('utf8').replace(/\r?\n[ \t]+/g, ' ') ?? '';
  const name = only ?? '(?:delivered-to|x-original-to)';
  const found = [...unfolded.matchAll(new RegExp(`^${name}:[ \\t]*(.*)$`, 'gim'))].flatMap((m) => m[1].match(/[^\s<>"@,;]+@[^\s<>"@,;]+/g) ?? []);
  return [...new Set(found.map((a) => a.toLowerCase()))];
}

// What the header index fetches: threading plus delivery headers (routing reads both from the index).
const INDEX_HEADERS = [...THREAD_HEADERS, ...DELIVERY_HEADERS];

function walkParts(node: MessageStructureObject, visit: (n: MessageStructureObject) => void) {
  visit(node);
  // Don't descend into attached messages: their text is not this message's body.
  if (node.type === 'message/rfc822') return;
  for (const child of node.childNodes ?? []) walkParts(child, visit);
}

/** One piece of the body in reading order: a text or HTML part, or an attachment shown in between. */
type Segment = { kind: 'text' | 'html'; part: string } | { kind: 'attachment'; index: number };

interface Parts {
  attachments: Attachment[];
  /** The body as a plain-text reader shows it (text/plain preferred in multipart/alternative). */
  text: Segment[];
  /** The body as an HTML reader shows it (text/html preferred). */
  html: Segment[];
  /** Attachment index by Content-ID (without <>), for `cid:` references in the body. */
  cids: Map<string, number>;
}

/**
 * Stands for an attachment in the body text, where the sender put it, e.g. "[Attachment 1: image0.jpeg]"
 * (1-based, the same numbering as `mailordomo attachments`).
 */
export const ATTACHMENT_LINE = /^\[Attachment (\d+): [^\]\n]*\]$/;
const attachmentLine = (index: number, a: Attachment) => `[Attachment ${index + 1}: ${a.filename.replace(/[\]\n]/g, '')}]`;

const isBodyPart = (n: MessageStructureObject) =>
  (n.type === 'text/plain' || n.type === 'text/html') && n.disposition !== 'attachment' && !n.dispositionParameters?.filename && !n.parameters?.name;

/**
 * The body in reading order. iPhone Mail sends text, image, text as siblings in multipart/mixed
 * (and Apple Mail sends html, image, html), so every inline text part counts, not just the first.
 */
function layout(n: MessageStructureObject, prefer: 'text' | 'html', indexOf: Map<string, number>): Segment[] {
  // An attached message is an attachment, not part of this body.
  if (n.type === 'message/rfc822') {
    const index = indexOf.get(n.part ?? '1');
    return index === undefined ? [] : [{ kind: 'attachment', index }];
  }
  const children = n.childNodes ?? [];
  if (n.type === 'multipart/alternative') {
    const options = children.map((c) => layout(c, prefer, indexOf));
    const has = (o: Segment[], kind: Segment['kind']) => o.some((s) => s.kind === kind);
    // The plain-text alternative comes first, the richest one last.
    const chosen = prefer === 'text' ? options.find((o) => has(o, 'text')) : options.findLast((o) => has(o, 'html'));
    return chosen ?? options.findLast((o) => has(o, 'text') || has(o, 'html')) ?? [];
  }
  // The first part is the document; the rest are resources it references (cid: images).
  if (n.type === 'multipart/related') return children[0] ? layout(children[0], prefer, indexOf) : [];
  if (n.type.startsWith('multipart/')) return children.flatMap((c) => layout(c, prefer, indexOf));
  if (isBodyPart(n)) return [{ kind: n.type === 'text/plain' ? 'text' : 'html', part: n.part ?? '1' }];
  if (/pkcs7-signature|pgp-signature/.test(n.type)) return [];
  const index = indexOf.get(n.part ?? '1');
  return index === undefined ? [] : [{ kind: 'attachment', index }];
}

function findParts(structure: MessageStructureObject | undefined): Parts {
  const parts: Parts = { attachments: [], text: [], html: [], cids: new Map() };
  if (!structure) return parts;
  const indexOf = new Map<string, number>();
  walkParts(structure, (n) => {
    if (n.type.startsWith('multipart/') || isBodyPart(n)) return;
    const filename = n.dispositionParameters?.filename ?? n.parameters?.name;
    indexOf.set(n.part ?? '1', parts.attachments.length);
    if (n.id) parts.cids.set(n.id.replace(/^<|>$/g, ''), parts.attachments.length);
    parts.attachments.push({ part: n.part ?? '1', filename: filename ?? n.type, type: n.type, size: n.size, inline: n.disposition !== 'attachment' && !!n.id });
  });
  parts.text = layout(structure, 'text', indexOf);
  parts.html = layout(structure, 'html', indexOf);
  return parts;
}

// Quoted history in an HTML part: Apple Mail's blockquote, Gmail's quote div, Outlook's reply header.
const HTML_QUOTE = /<blockquote[^>]*type=["']?cite[\s\S]*$|<div[^>]*class=["'][^"']*gmail_quote[\s\S]*$|<div[^>]*id=["']?(divRplyFwdMsg|appendonsend)[\s\S]*$/i;

/** An `<img src="cid:…">` of an attachment becomes its `[Attachment N: name]` line (htmlToText drops images). */
function placeHtmlImages(html: string, parts: Parts, placed: Set<number>): string {
  return html.replace(/<img\b[^>]*?\bsrc\s*=\s*["']?cid:([^"'\s>]+)[^>]*>/gi, (img, cid: string) => {
    let index: number | undefined;
    try {
      index = parts.cids.get(decodeURIComponent(cid));
    } catch {
      return img;
    }
    if (index === undefined || placed.has(index)) return img;
    placed.add(index);
    return `<div>${attachmentLine(index, parts.attachments[index])}</div>`;
  });
}

/**
 * Inline images in a plain-text part: Gmail writes `[image: <alt>]` (the alt is the filename of a
 * pasted screenshot), Outlook `[cid:<Content-ID>]`. Each that matches an attachment becomes its
 * `[Attachment N: name]` line, so the UI shows the image there and Claude knows to look at it.
 * Other placeholders (a signature logo's alt text) stay as they are.
 */
function placeTextImages(text: string, parts: Parts, placed: Set<number>): string {
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim();
  return text.replace(/\[(?:image: ([^\]]+)|cid:([^\]\s]+))\]/g, (match, alt: string | undefined, cid: string | undefined, offset: number) => {
    const before = text.slice(text.lastIndexOf('\n', offset - 1) + 1, offset);
    // Quoted history keeps its placeholders: a line of its own there would break the quote.
    if (before.trimStart().startsWith('>')) return match;
    const index = cid !== undefined
      ? parts.cids.get(cid)
      : parts.attachments.findIndex((a, i) => !placed.has(i) && norm(a.filename) === norm(alt!));
    if (index === undefined || index < 0 || placed.has(index)) return match;
    placed.add(index);
    // On a line of its own, whatever surrounds the placeholder.
    const end = text.indexOf('\n', offset + match.length);
    const after = text.slice(offset + match.length, end < 0 ? undefined : end);
    return `${before.trim() ? '\n' : ''}${attachmentLine(index, parts.attachments[index])}${after.trim() ? '\n' : ''}`;
  });
}

/**
 * The body as text, all parts in order, with an `[Attachment N: name]` line where an attachment sits
 * between them. With `withoutQuote`, HTML parts lose their quoted history before conversion, and
 * once a part had some, the parts after it are part of the quote too.
 */
/** Gives a text part's decoded content: from the message cache, or downloaded (and then cached). */
type GetPart = (part: string) => Promise<string>;

async function bodyText(get: GetPart, parts: Parts, { withoutQuote = false } = {}): Promise<string> {
  const render = async (segments: Segment[]) => {
    const out: string[] = [];
    const placed = new Set<number>();
    for (const s of segments) {
      if (s.kind === 'attachment') {
        placed.add(s.index);
        out.push(attachmentLine(s.index, parts.attachments[s.index]));
        continue;
      }
      let content = await get(s.part);
      let quoted = false;
      if (s.kind === 'html') {
        if (withoutQuote && HTML_QUOTE.test(content)) {
          content = content.replace(HTML_QUOTE, '');
          quoted = true;
        }
        content = htmlToText(placeHtmlImages(content, parts, placed));
      } else content = placeTextImages(content, parts, placed);
      out.push(content.replace(/^\s*\n|\s+$/g, ''));
      if (quoted) break;
    }
    return out.filter((s) => s.trim()).join('\n\n');
  };
  const hasText = (segments: Segment[]) => segments.some((s) => s.kind !== 'attachment');
  // An empty text/plain alternative (some senders) means: read the HTML one.
  const text = hasText(parts.text) ? await render(parts.text) : '';
  const empty = !text.replace(new RegExp(ATTACHMENT_LINE.source, 'gm'), '').trim();
  return empty && hasText(parts.html) ? render(parts.html) : text;
}

/**
 * The HTML body. Several HTML parts (Apple Mail splits it around an inline attachment) are joined
 * into one document; plain-text parts in between are escaped. Undefined when there's no HTML part.
 */
async function bodyHtml(get: GetPart, parts: Parts): Promise<string | undefined> {
  const segments = parts.html.filter((s) => s.kind !== 'attachment') as { kind: 'text' | 'html'; part: string }[];
  if (!segments.some((s) => s.kind === 'html')) return undefined;
  if (segments.length === 1) return get(segments[0].part);
  let head = '';
  let bodyAttrs = '';
  const bodies: string[] = [];
  for (const s of segments) {
    const content = await get(s.part);
    if (s.kind === 'text') {
      bodies.push(content.split('\n').map((l) => `<div>${l.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;') || '<br>'}</div>`).join(''));
      continue;
    }
    const m = content.match(/<body\b([^>]*)>([\s\S]*?)(<\/body\s*>|$)/i);
    if (!bodies.length) {
      head = content.match(/<head\b[^>]*>[\s\S]*?<\/head\s*>/i)?.[0] ?? '';
      bodyAttrs = m?.[1] ?? '';
    }
    bodies.push(m ? m[2] : content.replace(/<head\b[\s\S]*?<\/head\s*>/i, '').replace(/<\/?(html|body)\b[^>]*>/gi, ''));
  }
  return `<html>${head}<body${bodyAttrs}>${bodies.join('')}</body></html>`;
}

/** Mails on someone else's behalf: one of the owner's read-only app mailboxes, or a FORM_SENDERS address. */
export function isFormSender(address: string): boolean {
  const bare = bareOf(address);
  return config.formSenders.includes(bare) || config.mailboxes.some((mb) => !mb.send && [mb.from.address, mb.smtp.user].some((x) => x.toLowerCase() === bare));
}

/**
 * The person a mail was written by when a form sender sent it for them: a contact form
 * mails From robot@ with the user in Reply-To. That person, not the owner, is its sender for "needs reply",
 * conversations and replies. The owner's own mail (from a mailbox that sends) never has one.
 */
export function formAuthor(from: string | undefined, replyTo: string[]): string | undefined {
  if (!from || !isFormSender(from)) return undefined;
  const own = ownAddresses();
  return replyTo.find((a) => !own.has(bareOf(a)));
}

function summarize(mailbox: MailboxConfig, folder: string, m: FetchMessageObject): MessageSummary {
  const env = m.envelope ?? {};
  const date = env.date ? new Date(env.date) : m.internalDate ? new Date(m.internalDate) : undefined;
  const from = addresses(env.from)[0];
  // Some servers fill the ENVELOPE reply-to with From when the header is missing: own addresses are skipped anyway.
  const author = formAuthor(from, addresses(env.replyTo));
  return {
    ref: refFor(mailbox, folder, m.uid),
    mailbox: mailbox.id,
    folder,
    uid: m.uid,
    messageId: env.messageId ?? messageIds(headerValue(m.headers, 'message-id'))[0],
    date: date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined,
    from,
    to: addresses(env.to),
    cc: addresses(env.cc),
    subject: unfold(env.subject ?? ''),
    seen: m.flags?.has('\\Seen') ?? false,
    answered: m.flags?.has('\\Answered') ?? false,
    flagged: m.flags?.has('\\Flagged') ?? false,
    attachments: findParts(m.bodyStructure).attachments,
    ...(author ? { author } : {}),
  };
}

async function downloadBytes(client: ImapFlow, uid: number, part: string, maxBytes: number): Promise<Buffer> {
  const { content } = await client.download(String(uid), part, { uid: true, maxBytes });
  // No content means the message is gone (expunged since it was fetched): never pass that off as an empty part.
  if (!content) throw new MailboxError(`Part ${part} of UID ${uid} could not be downloaded (moved or deleted?)`);
  const chunks: Buffer[] = [];
  for await (const chunk of content) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

// download() already decodes the transfer encoding and converts text parts to UTF-8.
const download = async (client: ImapFlow, uid: number, part: string): Promise<string> =>
  (await downloadBytes(client, uid, part, MAX_PART_BYTES)).toString('utf8').replace(/\r\n?/g, '\n');

// ---------- HTML → text ----------

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', bdquo: '„', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', copy: '©', reg: '®', euro: '€', zwnj: '' };

export const decodeEntities = (s: string): string =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : match;
    }
    return ENTITIES[code.toLowerCase()] ?? match;
  });

const BLOCK = /<\/?(p|div|li|tr|h[1-6]|table|ul|ol|dl|dt|dd|section|article|header|footer|center|hr)\b[^>]*>/gi;

/**
 * A readable plain-text version of an HTML body, for Claude and for quoting. Follows the basic
 * rendering rules (whitespace collapses, a block starts a new line, <br> breaks a line) without
 * being a full renderer. With `quoteMarks`, text inside <blockquote> gets "> " per level, like
 * Apple Mail's text part.
 */
export function htmlToText(html: string, { quoteMarks = false } = {}): string {
  const [BREAK, OPEN, CLOSE] = ['\u0003', '\u0001', '\u0002'];
  const marked = decodeEntities(
    html
      .replace(/<(head|style|script|title)\b[\s\S]*?<\/\1\s*>/gi, '')
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\s+/g, ' ')
      .replace(/<blockquote\b[^>]*>/gi, OPEN)
      .replace(/<\/blockquote\s*>/gi, CLOSE)
      .replace(/<br\b[^>]*>/gi, '\n')
      .replace(/<li\b[^>]*>/gi, `${BREAK}- `)
      .replace(BLOCK, BREAK)
      .replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, inner: string) => {
        const text = inner.replace(/<[^>]+>/g, '').trim();
        return /^https?:/i.test(href) && !text.includes(href.replace(/^https?:\/\//i, '').replace(/\/$/, '')) ? `${inner} <${href}>` : inner;
      })
      .replace(/<[^>]+>/g, ''),
  );

  // A block boundary ends the current line, but never adds an empty one; <br> always breaks.
  const lines: string[] = [];
  let line = '';
  let depth = 0;
  const flush = (force: boolean) => {
    const text = line.replace(/^[ \t]+|[ \t]+$/g, '').replace(/\u00a0/g, ' ');
    if (force || text) {
      const prefix = quoteMarks && depth ? `${'>'.repeat(depth)} ` : '';
      lines.push(prefix + text);
    }
    line = '';
  };
  for (const ch of marked) {
    if (ch === '\n') flush(true);
    else if (ch === BREAK) flush(false);
    else if (ch === OPEN || ch === CLOSE) {
      flush(false);
      depth = Math.max(0, depth + (ch === OPEN ? 1 : -1));
    } else line += ch;
  }
  flush(false);
  const out: string[] = [];
  for (const l of lines) {
    // Collapse runs of empty lines to one.
    if (/^>* ?$/.test(l) && (out.length === 0 || /^>* ?$/.test(out.at(-1)!))) continue;
    out.push(l);
  }
  return out.join('\n').trim();
}

// Lines that introduce quoted history: "On … wrote:", "Dne … napsal(a):", "Am … schrieb …:", Outlook headers.
const ATTRIBUTION = /^(On\b.*\bwrote:|Dne\b.*\bnapsal.*:|Am\b.*\bschrieb\b.*:|Le\b.*\ba écrit\s*:|El\b.*\bescribió:|Il\b.*\bha scritto:|Op\b.*\bschreef\b.*:|-{2,}\s*(Original Message|Původní zpráva|Ursprüngliche Nachricht)\s*-{2,}|From:\s.+|Od:\s.+)\s*$/i;

/**
 * The new part of a message, without the quoted history below it. Used by the thread view,
 * where every earlier message is shown on its own anyway.
 */
export function stripQuoted(text: string): string {
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    // Gmail wraps a long attribution over two or three lines.
    const joined = lines.slice(i, i + 3).map((l) => l.trim()).join(' ');
    const isAttribution = ATTRIBUTION.test(line) || (/^On\b/.test(line) && /\bwrote:\s*$/.test(joined) && joined.length < 300);
    if (line.startsWith('>') || (isAttribution && i > 0)) return lines.slice(0, i).join('\n').trim();
  }
  return text.trim();
}

/** The cache fingerprint of a fetched message: envelope date (not the per-copy INTERNALDATE), sender, subject. */
const fingerprintFor = (m: FetchMessageObject) => {
  const date = m.envelope?.date ? new Date(m.envelope.date) : undefined;
  return fingerprintOf({ date: date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined, from: addresses(m.envelope?.from)[0], subject: m.envelope?.subject ?? '' });
};

/** A message has every part `bodyText`/`bodyHtml` will ask for in the cache. */
class CacheMiss extends Error {}

/** Parts from the cache only; throws CacheMiss for one that isn't there (then the message is read over IMAP). */
const cachedParts = (entry: CacheEntry | undefined): GetPart => async (part) => {
  const content = entry?.parts[part];
  if (content === undefined) throw new CacheMiss(part);
  return content;
};

/**
 * Parts of a message just fetched by UID in the open folder `m` came from: the cache first, else
 * downloaded and added to the cache (unless the mailbox has MAILBOX_<ID>_CACHE=0). Because `m` was
 * fetched by this UID right now, a part downloaded here really belongs to `m`'s Message-ID.
 */
function liveParts(mailbox: MailboxConfig, client: ImapFlow, m: FetchMessageObject): GetPart {
  const messageId = m.envelope?.messageId ?? messageIds(headerValue(m.headers, 'message-id'))[0];
  const fingerprint = fingerprintFor(m);
  const store = mailbox.cache && !!messageId && !!m.bodyStructure;
  let entry = store ? messageCache.get(messageId, fingerprint) : undefined;
  return async (part) => {
    const hit = entry?.parts[part];
    if (hit !== undefined) return hit;
    const content = await download(client, m.uid, part);
    if (store) {
      messageCache.put(messageId, fingerprint, { structure: m.bodyStructure, parts: { [part]: content } });
      entry = messageCache.get(messageId, fingerprint);
    }
    return content;
  };
}

/** A message's new text, without quoted history (thread view, snippets). The folder must be open. */
async function threadText(mailbox: MailboxConfig, client: ImapFlow, m: FetchMessageObject): Promise<string> {
  // Quoted history in HTML is dropped before converting, so it isn't mistaken for new text.
  return stripQuoted(await bodyText(liveParts(mailbox, client, m), findParts(m.bodyStructure), { withoutQuote: true }));
}

const snippetOf = (textNew: string) => textNew.replace(new RegExp(ATTACHMENT_LINE.source, 'gm'), '').replace(/\s+/g, ' ').trim().slice(0, 280);

// ---------- public API ----------

export interface MailboxErrors {
  /** Mailboxes that couldn't be read; the rest of the result is still valid. */
  errors: { mailbox: string; error: string }[];
}

/** Folders of one mailbox, or of all of them. */
/** `among`: only these mailbox ids (a profile's). */
export async function listFolders(mailbox?: string, among?: string[]): Promise<{ folders: (Folder & { mailbox: string })[] } & MailboxErrors> {
  const { results, errors } = await eachMailbox(mailboxesFor(mailbox).filter((mb) => !among || among.includes(mb.id)), async (mb, client) => {
    const boxes = await client.list({ statusQuery: { messages: true, unseen: true } });
    return boxes
      .filter((b) => !b.flags?.has('\\Noselect'))
      .map((b) => ({ mailbox: mb.id, path: b.path, specialUse: b.specialUse || undefined, messages: b.status?.messages, unseen: b.status?.unseen }));
  });
  if (!results.length && errors.length) throw new MailboxError(errors.map((e) => e.error).join('; '));
  return { folders: results.flatMap(([, folders]) => folders), errors };
}

async function resolveFolder(client: ImapFlow, name: string): Promise<string> {
  const boxes = await client.list();
  const wanted = name.toLowerCase();
  const match =
    boxes.find((b) => b.path.toLowerCase() === wanted) ??
    boxes.find((b) => b.specialUse?.toLowerCase() === `\\${wanted}`) ??
    boxes.find((b) => b.name.toLowerCase() === wanted);
  if (!match) throw new MailboxError(`No folder "${name}" (have: ${boxes.map((b) => b.path).join(', ')})`);
  return match.path;
}

/** Folders a conversation can live in, most likely first: inbox, archive, sent, then the rest. */
async function conversationFolders(client: ImapFlow): Promise<string[]> {
  const boxes = (await client.list()).filter((b) => !b.flags?.has('\\Noselect') && !SKIP_SPECIAL.has(b.specialUse ?? ''));
  const rank = (b: (typeof boxes)[number]) =>
    b.path.toUpperCase() === 'INBOX' ? 0 : b.specialUse === '\\Archive' ? 1 : b.specialUse === '\\Sent' ? 2 : 3;
  return boxes.sort((a, b) => rank(a) - rank(b)).map((b) => b.path);
}

/**
 * Newest messages of a folder ("inbox", "archive", "sent", or a path), in one mailbox or across all of
 * them (merged by date). A mailbox without that folder or that can't be reached is listed in `errors`.
 */
export async function listMessages(opts: ListOptions = {}): Promise<{ messages: MessageSummary[] } & MailboxErrors> {
  const limit = Math.max(1, opts.limit ?? 20);
  let since: Date | undefined;
  if (opts.since) {
    since = new Date(opts.since);
    if (Number.isNaN(since.getTime())) throw new MailboxError(`Invalid date "${opts.since}"`);
  }
  const only = opts.mailboxes;
  const targets = opts.mailbox || !only ? mailboxesFor(opts.mailbox) : readableMailboxes().filter((m) => only.includes(m.id));
  const { results, errors } = await eachMailbox(targets, async (mb, client) => {
    const folder = await resolveFolder(client, opts.folder ?? 'INBOX');
    return inFolder(client, folder, async () => {
      const query: Record<string, unknown> = {};
      if (opts.unread) query.seen = false;
      if (opts.from) query.from = opts.from;
      if (since) query.since = since;
      if (opts.search) query.or = [{ subject: opts.search }, { from: opts.search }, { body: opts.search }];
      if (!Object.keys(query).length) query.all = true;
      const found = await client.search(query, { uid: true });
      if (!Array.isArray(found)) throw new MailboxError(`The server rejected the search in ${folder}`);
      // Higher UID = arrived later.
      const uids = found.sort((a, b) => b - a).slice(0, limit);
      if (!uids.length) return [];
      const messages: MessageSummary[] = [];
      for (const m of await fetchMessages(client, uids, { flags: true, bodyStructure: true, internalDate: true, headers: ['message-id'] })) {
        messages.push(summarize(mb, folder, m));
      }
      return messages.sort((a, b) => b.uid - a.uid);
    });
  });
  if (!results.length && errors.length) throw new MailboxError(errors.map((e) => e.error).join('; '));
  if (results.length === 1) return { messages: results[0][1], errors };
  // A message sent to two of the owner's addresses is listed once, from the earlier mailbox (the primary first).
  const seen = new Set<string>();
  const merged = results
    .flatMap(([, list]) => list)
    .filter((m) => !m.messageId || (!seen.has(m.messageId) && !!seen.add(m.messageId)))
    .sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
  return { messages: merged.slice(0, limit), errors };
}

const normalizeMessageId = (raw: string) => {
  const id = raw.trim();
  return id.startsWith('<') ? id : `<${id}>`;
};

const isMessageId = (rest: string) => rest.includes('@');

/** "folder:uid" (without a mailbox prefix) → the folder's path and the UID. */
async function locateUid(client: ImapFlow, rest: string, ref: string): Promise<{ folder: string; uid: number }> {
  const at = rest.lastIndexOf(':');
  const uid = Number(rest.slice(at + 1));
  if (at <= 0 || !Number.isInteger(uid) || uid <= 0) {
    throw new MailboxError(`Expected a message ref like "inbox:12", "support/inbox:7" or a Message-ID, got "${ref}"`);
  }
  return { folder: await resolveFolder(client, rest.slice(0, at)), uid };
}

/** Where a message with this Message-ID is in one mailbox (every conversation folder), if anywhere. */
async function findById(client: ImapFlow, id: string): Promise<{ folder: string; uid: number } | undefined> {
  for (const folder of await conversationFolders(client)) {
    const uids = await inFolder(client, folder, () => client.search({ header: { 'message-id': id } }, { uid: true }));
    if (Array.isArray(uids) && uids.length) return { folder, uid: Math.max(...uids) };
  }
  return undefined;
}

type Located = { mailbox: MailboxConfig; client: ImapFlow; folder: string; uid: number };

/**
 * Runs `fn` on the message a ref names: "[mailbox/]folder:uid" (no prefix = the primary mailbox), or a
 * Message-ID, looked up in each mailbox in turn (the primary one first) until found.
 */
async function onMessage<T>(ref: string, fn: (at: Located) => Promise<T>): Promise<T> {
  const { mailbox, rest } = parseRef(ref);
  if (!isMessageId(rest)) {
    const mb = mailbox ?? primaryMailbox();
    return withImap(mb, async (client) => fn({ mailbox: mb, client, ...(await locateUid(client, rest, ref)) }));
  }
  const id = normalizeMessageId(rest);
  // Where the index says it is, checked over IMAP (it may have moved since the last sync).
  for (const l of indexed(id).filter((x) => !mailbox || x.mailbox === mailbox.id)) {
    const mb = findMailboxById(l.mailbox);
    if (!mb || mb.problem) continue;
    try {
      const result = await withImap(mb, async (client) => {
        const here = await inFolder(client, l.folder.path, async () => {
          const m = await client.fetchOne(String(l.entry.uid), { uid: true, headers: ['message-id'] }, { uid: true });
          return !!m && messageIds(headerValue(m.headers, 'message-id'))[0] === id;
        });
        return here ? { value: await fn({ mailbox: mb, client, folder: l.folder.path, uid: l.entry.uid }) } : undefined;
      });
      if (result) return result.value;
      mailIndex.invalidate(mb.id, l.folder.path);
    } catch (err) {
      if (!(err instanceof ConnectError)) throw err;
    }
  }
  const skipped: string[] = [];
  for (const mb of mailbox ? [mailbox] : readableMailboxes()) {
    let connected = false;
    try {
      const result = await withImap(mb, async (client) => {
        connected = true;
        const found = await findById(client, id);
        return found ? { value: await fn({ mailbox: mb, client, ...found }) } : undefined;
      });
      if (result) return result.value;
    } catch (err) {
      // An unreachable mailbox doesn't stop the search in the others (unless it was named).
      if (connected || mailbox || !(err instanceof ConnectError)) throw err;
      skipped.push((err as Error).message);
    }
  }
  const searched = (mailbox ? [mailbox] : readableMailboxes()).map((m) => m.id).join(', ');
  throw new MailboxError(`No message with Message-ID ${id} in ${config.mailboxes.length > 1 ? `mailboxes ${searched}` : 'any folder'}${skipped.length ? ` (not searched: ${skipped.join('; ')})` : ''}`);
}

/** Inside a multi-mailbox request: like onMessage(), with the clients already open. */
async function locateIn(clients: Map<MailboxConfig, ImapFlow>, ref: string): Promise<Located> {
  const { mailbox, rest } = parseRef(ref);
  const client = (mb: MailboxConfig) => {
    const c = clients.get(mb);
    if (!c) throw new MailboxError(mb.problem ? `Mailbox ${mb.id} is ${mb.problem}` : `Mailbox ${mb.id} can't be reached right now`);
    return c;
  };
  if (!isMessageId(rest)) {
    const mb = mailbox ?? primaryMailbox();
    return { mailbox: mb, client: client(mb), ...(await locateUid(client(mb), rest, ref)) };
  }
  const id = normalizeMessageId(rest);
  for (const mb of mailbox ? [mailbox] : [...clients.keys()]) {
    const found = await findById(client(mb), id);
    if (found) return { mailbox: mb, client: client(mb), ...found };
  }
  throw new MailboxError(`No message with Message-ID ${id} in ${mailbox ? mailbox.id : [...clients.keys()].map((m) => m.id).join(', ')}`);
}

async function readMessage(mailbox: MailboxConfig, client: ImapFlow, folder: string, uid: number): Promise<Message> {
  return inFolder(client, folder, async () => {
    const m = await fetchMessage(client, uid, { flags: true, bodyStructure: true, internalDate: true, headers: [...THREAD_HEADERS, ...DELIVERY_HEADERS] });
    if (!m) throw new MailboxError(`No message ${refFor(mailbox, folder, uid)} (it may have been moved or deleted; use its Message-ID)`);
    const summary = summarize(mailbox, folder, m);
    const parts = findParts(m.bodyStructure);
    // The content never changes: downloaded once, then from the cache.
    const get = liveParts(mailbox, client, m);
    const html = await bodyHtml(get, parts);
    const text = await bodyText(get, parts);
    // Some servers fill the ENVELOPE reply-to with From when the header is missing; trust it only
    // when the message really has a Reply-To header.
    const replyTo = headerValue(m.headers, 'reply-to') ? addresses(m.envelope?.replyTo) : [];
    return {
      ...summary,
      replyTo: replyTo.filter((a) => a.toLowerCase() !== summary.from?.toLowerCase()),
      inReplyTo: messageIds(headerValue(m.headers, 'in-reply-to'))[0],
      references: messageIds(headerValue(m.headers, 'references')),
      deliveredTo: deliveredTo(m.headers),
      text,
      html: html || undefined,
    };
  });
}

export function getMessage(ref: string): Promise<Message> {
  return onMessage(ref, ({ mailbox, client, folder, uid }) => readMessage(mailbox, client, folder, uid));
}

/** One attachment's content (by its index in `attachments`), so Claude can look at screenshots etc. */
export function getAttachment(ref: string, index: number): Promise<Attachment & { content: Buffer }> {
  return onMessage(ref, ({ mailbox, client, folder, uid }) =>
    inFolder(client, folder, async () => {
      const m = await client.fetchOne(String(uid), { uid: true, bodyStructure: true }, { uid: true });
      if (!m) throw new MailboxError(`No message ${refFor(mailbox, folder, uid)}`);
      const attachment = findParts(m.bodyStructure).attachments[index];
      if (!attachment) throw new MailboxError(`${refFor(mailbox, folder, uid)} has no attachment #${index + 1}`);
      return { ...attachment, content: await downloadBytes(client, uid, attachment.part, 50 * 1024 * 1024) };
    }),
  );
}

export interface ThreadMessage extends MessageSummary {
  /** Only from getCachedThread: the text isn't on this Mac yet. */
  pending?: true;
  inReplyTo?: string;
  references: string[];
  /** Only the new part of the message; quoted history is removed. */
  text: string;
}

export const baseSubject = (subject: string) =>
  subject.replace(/^(\s*(re|fwd?|fw|odp|aw|wg|sv|vs|tr|rif)\s*(\[\d+\])?\s*:\s*)+/i, '').trim().toLowerCase();

export { ownAddresses };

export const bareOf = (formatted: string) => (formatted.match(/<([^>]+)>$/)?.[1] ?? formatted).toLowerCase();

interface Candidate {
  mailbox: MailboxConfig;
  folder: string;
  m: FetchMessageObject;
  summary: MessageSummary;
  inReplyTo?: string;
  references: string[];
}

/**
 * The old way to get a thread, straight from IMAP (`source: 'imap'`, and the fallback while the index
 * isn't complete): the whole conversation a message belongs to, oldest first, across inbox, archive,
 * sent and the other folders of every mailbox.
 *
 * Seznam's SUBJECT search is a fuzzy full-text match and misses messages, and a HEADER search on
 * In-Reply-To or References makes it drop the connection. Address and Message-ID searches are
 * exact, so: every message to or from the thread's participants is a candidate, candidates are
 * linked through Message-ID / In-Reply-To / References or the same subject, and referenced
 * messages from anyone else are looked up by Message-ID.
 */
function imapThread(ref: string, limit: number): Promise<ThreadMessage[]> {
  return withImaps(readableMailboxes(), async (clients, skipped) => {
    if (skipped.length) console.warn(`Thread of ${ref} without: ${skipped.join('; ')}`);
    const start = await locateIn(clients, ref);
    const target = await readMessage(start.mailbox, start.client, start.folder, start.uid);
    const own = ownAddresses();
    // A form sender (robot@) isn't a participant, its form's author is: all of robot@'s mails share one subject.
    const participants = [...new Set([target.from, ...target.to, ...target.cc, formAuthor(target.from, target.replyTo)].filter(Boolean).map((a) => bareOf(a!)))]
      .filter((a) => !own.has(a) && !isFormSender(a))
      .slice(0, 6);
    // The target's mailbox first: when a message sits in several mailboxes, its copy there is the one shown.
    const order = [start.mailbox, ...[...clients.keys()].filter((m) => m !== start.mailbox)];
    const folders = new Map<MailboxConfig, string[]>();

    const fetchSummaries = async (mb: MailboxConfig, folder: string, uids: number[]) => {
      const found: Candidate[] = [];
      if (!uids.length) return found;
      for (const m of await fetchMessages(clients.get(mb)!, uids, { flags: true, bodyStructure: true, internalDate: true, headers: THREAD_HEADERS })) {
        found.push({ mailbox: mb, folder, m, summary: summarize(mb, folder, m), inReplyTo: messageIds(headerValue(m.headers, 'in-reply-to'))[0], references: messageIds(headerValue(m.headers, 'references')) });
      }
      return found;
    };
    // Each mailbox is searched on its own connection, all of them at once.
    const perMailbox = async (search: (mb: MailboxConfig, client: ImapFlow, folder: string) => Promise<number[]>, cap = Infinity) => {
      const lists = await Promise.all(
        order.map(async (mb) => {
          const client = clients.get(mb)!;
          if (!folders.has(mb)) folders.set(mb, await conversationFolders(client));
          const found: Candidate[] = [];
          for (const folder of folders.get(mb)!) {
            await inFolder(client, folder, async () => {
              const uids = await search(mb, client, folder);
              found.push(...(await fetchSummaries(mb, folder, uids.sort((a, b) => b - a).slice(0, cap))));
            });
          }
          return found;
        }),
      );
      return lists.flat();
    };

    const candidates = new Map<string, Candidate>();
    const add = (list: Candidate[]) => {
      for (const c of list) {
        // The same message can sit in several folders or mailboxes (e.g. a mail sent to yourself, or to two of your addresses).
        const key = c.summary.messageId ?? c.summary.ref;
        if (!candidates.has(key)) candidates.set(key, c);
      }
    };
    add(
      await perMailbox(async (_mb, client) => {
        const uids = new Set<number>();
        for (const p of participants) {
          const found = await client.search({ or: [{ from: p }, { to: p }, { cc: p }] }, { uid: true });
          if (Array.isArray(found)) found.forEach((u) => uids.add(u));
        }
        return [...uids];
      }, 300),
    );
    const targetKey = target.messageId ?? target.ref;
    // E.g. a mail between the owner's own addresses has no other participants to search for.
    if (!candidates.has(targetKey)) add(await inFolder(start.client, start.folder, () => fetchSummaries(start.mailbox, start.folder, [start.uid])));

    // A form mail always starts a conversation: only In-Reply-To / References join it, never the subject.
    const subject = target.from && isFormSender(target.from) ? '' : baseSubject(target.subject);
    const grow = () => {
      // Start from the target; a candidate joins when it shares any Message-ID with the thread.
      const ids = new Set([target.messageId, target.inReplyTo, ...target.references].filter(Boolean) as string[]);
      const thread = new Set<Candidate>();
      for (let changed = true; changed; ) {
        changed = false;
        for (const c of candidates.values()) {
          if (thread.has(c)) continue;
          const links = [c.summary.messageId, c.inReplyTo, ...c.references].filter(Boolean) as string[];
          // Some clients (e.g. AOL on iPhone) drop In-Reply-To; like Gmail, fall back to the subject.
          // Candidates all involve the same people, so a generic subject can't pull in strangers.
          // Not for form mails: every one has the same subject, each is its own conversation.
          const sameSubject = subject.length > 3 && baseSubject(c.summary.subject) === subject && !(c.summary.from && isFormSender(c.summary.from));
          if (links.some((id) => ids.has(id)) || sameSubject) {
            thread.add(c);
            links.forEach((id) => ids.add(id));
            changed = true;
          }
        }
      }
      return { thread, ids };
    };

    let { thread, ids } = grow();
    // Earlier messages from people outside the participant list (e.g. someone who was cc'd).
    const have = new Set([...candidates.values()].map((c) => c.summary.messageId));
    const missing = [...ids].filter((id) => !have.has(id)).slice(-15);
    if (missing.length) {
      add(
        await perMailbox(async (_mb, client) => {
          const uids = new Set<number>();
          for (const id of missing) {
            const found = await client.search({ header: { 'message-id': id } }, { uid: true });
            if (Array.isArray(found)) found.forEach((u) => uids.add(u));
          }
          return [...uids];
        }),
      );
      ({ thread } = grow());
    }

    const chosen = [...thread].sort((a, b) => (a.summary.date ?? '').localeCompare(b.summary.date ?? '')).slice(-limit);
    const texts = new Map<Candidate, string>();
    await Promise.all(
      order.map(async (mb) => {
        for (const c of chosen.filter((x) => x.mailbox === mb)) {
          texts.set(c, await inFolder(clients.get(mb)!, c.folder, () => threadText(mb, clients.get(mb)!, c.m)));
        }
      }),
    );
    return chosen.map((c) => ({ ...c.summary, inReplyTo: c.inReplyTo, references: c.references, text: texts.get(c) ?? '' }));
  });
}

// ---------- the local index (see mailindex.ts) ----------

/** New messages are fetched in chunks this big, newest first, and saved after each. */
const INDEX_CHUNK = 500;

/**
 * How old an index may be before a lookup syncs it first. Interactive lookups (the owner's or Claude's
 * `thread`) want the owner's own replies from Apple Mail, which land in a sending mailbox's Sent folder.
 */
const INDEX_MAX_AGE = {
  interactive: { send: 20_000, readOnly: 300_000 },
  background: { send: 120_000, readOnly: 900_000 },
};

const findMailboxById = (id: string) => config.mailboxes.find((m) => m.id === id);

/** Index locations of a Message-ID, in config order of the mailboxes. */
function indexed(messageId: string): IndexLocated[] {
  const order = config.mailboxes.map((m) => m.id);
  return [...mailIndex.find(messageId)].sort((a, b) => order.indexOf(a.mailbox) - order.indexOf(b.mailbox));
}

const isoDate = (d: Date | string | undefined) => {
  const date = d ? new Date(d) : undefined;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : undefined;
};

function indexEntryOf(m: FetchMessageObject): IndexEntry {
  const env = m.envelope ?? {};
  const from = addresses(env.from)[0];
  return {
    uid: m.uid,
    messageId: env.messageId ?? messageIds(headerValue(m.headers, 'message-id'))[0],
    inReplyTo: messageIds(headerValue(m.headers, 'in-reply-to'))[0],
    references: messageIds(headerValue(m.headers, 'references')),
    from,
    to: addresses(env.to),
    cc: addresses(env.cc),
    // As in readMessage: only a real Reply-To header counts (some servers fill the envelope's with From).
    replyTo: headerValue(m.headers, 'reply-to') ? addresses(env.replyTo).filter((a) => a.toLowerCase() !== from?.toLowerCase()) : [],
    // Only from a fetch that asked for them (INDEX_HEADERS): an entry with these says "none" when they're empty.
    deliveredTo: deliveredTo(m.headers, 'delivered-to'),
    xOriginalTo: deliveredTo(m.headers, 'x-original-to'),
    subject: unfold(env.subject ?? ''),
    date: isoDate(env.date) ?? isoDate(m.internalDate),
    envelopeDate: isoDate(env.date),
    seen: m.flags?.has('\\Seen') ?? false,
    answered: m.flags?.has('\\Answered') ?? false,
    flagged: m.flags?.has('\\Flagged') ?? false,
  };
}

/**
 * Brings a mailbox's index up to date over an open connection: per conversation folder, one UID
 * SEARCH ALL (cheap; done every time, because Seznam's UIDNEXT is per account and says nothing about
 * a folder), vanished UIDs dropped, new ones fetched newest first in chunks until `deadline`. A folder
 * whose UIDVALIDITY changed starts over. (Exported for the tests.)
 */
export async function syncIndex(mailbox: MailboxConfig, client: ImapFlow, deadline: number) {
  const started = Date.now();
  const boxes = (await client.list({ statusQuery: { uidValidity: true } })).filter((b) => !b.flags?.has('\\Noselect') && !SKIP_SPECIAL.has(b.specialUse ?? ''));
  let fetched = 0;
  let removed = 0;
  let checkedAll = true;
  for (const b of boxes) {
    if (Date.now() > deadline) {
      checkedAll = false;
      break;
    }
    const old = mailIndex.folder(mailbox.id, b.path);
    try {
      const complete = await inFolder(client, b.path, async () => {
        // UIDVALIDITY of the folder as opened now (not from the earlier LIST): when it changed, every
        // UID means a different message, so the folder starts over.
        const uidValidity = String((client.mailbox && client.mailbox.uidValidity) ?? b.status?.uidValidity ?? '');
        if (!uidValidity) throw new MailboxError(`no UIDVALIDITY for ${b.path}`);
        const same = !!old && old.uidValidity === uidValidity;
        const folder: FolderIndex = { path: b.path, name: b.name, specialUse: b.specialUse || undefined, uidValidity, entries: same ? { ...old.entries } : {}, complete: false };
        const uids = await client.search({ all: true }, { uid: true });
        if (!Array.isArray(uids)) throw new MailboxError(`The server rejected listing ${b.path}`);
        const present = new Set(uids);
        let changed = !same || old.name !== folder.name || old.specialUse !== folder.specialUse;
        for (const uid of Object.keys(folder.entries)) {
          if (present.has(Number(uid))) continue;
          delete folder.entries[uid];
          removed++;
          changed = true;
        }
        const missing = uids.filter((u) => !folder.entries[u]).sort((a, z) => z - a);
        let done = 0;
        let savedComplete = old?.complete;
        while (done < missing.length && Date.now() <= deadline) {
          const chunk = missing.slice(done, done + INDEX_CHUNK);
          let got = 0;
          for (const m of await fetchMessages(client, chunk, { flags: true, internalDate: true, headers: INDEX_HEADERS })) {
            folder.entries[m.uid] = indexEntryOf(m);
            got++;
          }
          done += chunk.length;
          folder.complete = done >= missing.length;
          // A UID the server lists but won't hand out is asked for again next time, without rewriting the
          // index for it (every save makes the views derived from it start over).
          if (!got) continue;
          fetched += got;
          // Progress is kept even if the next chunk runs out of time.
          mailIndex.saveFolder(mailbox.id, folder);
          savedComplete = folder.complete;
          changed = false;
        }
        folder.complete = done >= missing.length;
        if (changed || savedComplete !== folder.complete) mailIndex.saveFolder(mailbox.id, folder);
        // Entries indexed before Reply-To or the delivery headers were kept get them now, with the time
        // left. They're complete without them (threads don't need them), so this never holds up a lookup;
        // until then scope.ts doesn't memoize a profile routed from such an entry.
        const upgrade = uids.filter((u) => folder.entries[u] && (folder.entries[u].replyTo === undefined || folder.entries[u].deliveredTo === undefined)).sort((a, z) => z - a);
        for (let i = 0; i < upgrade.length && Date.now() <= deadline; i += INDEX_CHUNK) {
          let got = 0;
          for (const m of await fetchMessages(client, upgrade.slice(i, i + INDEX_CHUNK), { flags: true, internalDate: true, headers: INDEX_HEADERS })) {
            folder.entries[m.uid] = indexEntryOf(m);
            got++;
          }
          if (!got) continue;
          fetched += got;
          mailIndex.saveFolder(mailbox.id, folder);
        }
        return folder.complete;
      });
      if (!complete) checkedAll = false;
    } catch (err) {
      // A folder the server won't open or list doesn't hold up the others; the mailbox stays incomplete.
      checkedAll = false;
      if (!client.usable) throw err;
      console.warn(`Index ${mailbox.id}: ${b.path} skipped: ${(err as Error).message}`);
    }
  }
  mailIndex.finishSync(mailbox.id, boxes.map((b) => b.path), { checkedAll: checkedAll && boxes.every((b) => mailIndex.folder(mailbox.id, b.path)?.complete) });
  if (fetched || removed) console.log(`Index ${mailbox.id}: +${fetched} −${removed} in ${Date.now() - started} ms${checkedAll ? '' : ' (continues next sync)'}`);
}

const indexFresh = (mb: MailboxConfig, maxAgeMs: number) => {
  const at = mailIndex.syncedAt(mb.id);
  return !!at && Date.now() - Date.parse(at) < maxAgeMs && mailIndex.complete(mb.id);
};

/**
 * Syncs the indexes older than allowed, before a lookup. Accounts on the same IMAP server one after
 * another (Seznam throttles overlapping logins), servers in parallel. Never throws: an index that can't
 * be synced stays as it is (and the lookup may fall back to IMAP).
 */
export async function ensureIndex(mailboxes: MailboxConfig[], mode: keyof typeof INDEX_MAX_AGE, budgetMs = 30_000) {
  const maxAge = (mb: MailboxConfig) => (mb.send ? INDEX_MAX_AGE[mode].send : INDEX_MAX_AGE[mode].readOnly);
  const stale = mailboxes.filter((mb) => !mb.problem && !indexFresh(mb, maxAge(mb)));
  const byHost = new Map<string, MailboxConfig[]>();
  for (const mb of stale) byHost.set(mb.imap.host, [...(byHost.get(mb.imap.host) ?? []), mb]);
  await Promise.all(
    [...byHost.values()].map(async (group) => {
      for (const mb of group) {
        try {
          await withImap(mb, async (client) => {
            // Someone else (the poll) may have synced it while this waited for the connection.
            if (!indexFresh(mb, maxAge(mb))) await syncIndex(mb, client, Date.now() + budgetMs);
          });
        } catch (err) {
          console.warn(`Index ${mb.id}: sync failed: ${(err as Error).message}`);
        }
      }
    }),
  );
}

/** When each readable mailbox's index was last synced. */
export const indexSyncedAt = () => Object.fromEntries(readableMailboxes().map((mb) => [mb.id, mailIndex.syncedAt(mb.id) ?? null]));

/** The message a ref names, in the index; undefined when the index doesn't know it (e.g. a Junk ref). */
function locateInIndex(ref: string, order: string[]): IndexLocated | undefined {
  const { mailbox, rest } = parseRef(ref);
  if (isMessageId(rest)) {
    const id = normalizeMessageId(rest);
    return indexed(id).find((l) => order.includes(l.mailbox) && (!mailbox || l.mailbox === mailbox.id));
  }
  const at = rest.lastIndexOf(':');
  const uid = Number(rest.slice(at + 1));
  if (at <= 0 || !Number.isInteger(uid)) return undefined;
  const mb = mailbox ?? primaryMailbox();
  const wanted = rest.slice(0, at).toLowerCase();
  const folders = mailIndex.folderList(mb.id);
  // The same rules as resolveFolder: path, special use ("sent", "archive"), name.
  const folder =
    folders.find((f) => f.path.toLowerCase() === wanted) ??
    folders.find((f) => f.specialUse?.toLowerCase() === `\\${wanted}`) ??
    folders.find((f) => f.name.toLowerCase() === wanted);
  const entry = folder?.entries[uid];
  return folder && entry && order.includes(mb.id) ? { mailbox: mb.id, folder, entry } : undefined;
}

const entryFingerprint = (e: IndexEntry) => fingerprintOf({ date: e.envelopeDate, from: e.from, subject: e.subject });

type Body = { text: string; structure?: MessageStructureObject; flags?: { seen: boolean; answered: boolean; flagged: boolean } };

/**
 * The new text (quoted history removed) of indexed messages: from the message cache, the rest read over
 * IMAP by UID and checked against the index (one connection per mailbox; accounts on one host one after
 * another). `stale`: a UID turned out moved or deleted (forgotten, so the next sync re-reads it);
 * `unreachable`: a mailbox couldn't be connected to. With `partial`, a stale message or an unreachable
 * mailbox is only left out, and at most `maxFetch` messages are read over IMAP (the rest: `skipped`).
 */
async function loadBodies(chosen: IndexLocated[], { partial = false, maxFetch = Infinity } = {}) {
  const bodies = new Map<IndexLocated, Body>();
  const misses: IndexLocated[] = [];
  for (const l of chosen) {
    const mb = findMailboxById(l.mailbox)!;
    const cached = mb.cache ? messageCache.get(l.entry.messageId, entryFingerprint(l.entry)) : undefined;
    try {
      if (!cached?.structure) throw new CacheMiss('structure');
      const text = stripQuoted(await bodyText(cachedParts(cached), findParts(cached.structure), { withoutQuote: true }));
      bodies.set(l, { text, structure: cached.structure });
    } catch (err) {
      if (!(err instanceof CacheMiss)) throw err;
      misses.push(l);
    }
  }
  const fetching = misses.slice(0, maxFetch);
  let stale = false;
  let unreachable = false;
  const stop = () => !partial && (stale || unreachable);
  const byHost = new Map<string, MailboxConfig[]>();
  for (const id of new Set(fetching.map((l) => l.mailbox))) {
    const mb = findMailboxById(id)!;
    byHost.set(mb.imap.host, [...(byHost.get(mb.imap.host) ?? []), mb]);
  }
  await Promise.all(
    [...byHost.values()].map(async (group) => {
      for (const mb of group) {
        if (stop()) return;
        await withImap(mb, async (client) => {
          for (const l of fetching.filter((x) => x.mailbox === mb.id)) {
            await inFolder(client, l.folder.path, async () => {
              const m = await fetchMessage(client, l.entry.uid, { flags: true, bodyStructure: true, internalDate: true, headers: THREAD_HEADERS });
              const sameMessage = !!m && (l.entry.messageId ? indexEntryOf(m).messageId === l.entry.messageId : fingerprintFor(m) === entryFingerprint(l.entry));
              if (!m || !sameMessage) {
                // Moved or deleted since the last sync (or a wrong entry): re-read at the next sync.
                stale = true;
                mailIndex.forget(mb.id, l.folder.path, l.entry.uid);
                return;
              }
              const flags = { seen: m.flags?.has('\\Seen') ?? false, answered: m.flags?.has('\\Answered') ?? false, flagged: m.flags?.has('\\Flagged') ?? false };
              try {
                bodies.set(l, { text: await threadText(mb, client, m), structure: m.bodyStructure, flags });
              } catch (err) {
                // Expunged between the fetch and the download.
                if (!(err instanceof MailboxError) || !client.usable) throw err;
                stale = true;
                mailIndex.forget(mb.id, l.folder.path, l.entry.uid);
              }
            });
            if (stop()) return;
          }
        }).catch((err) => {
          if (!(err instanceof ConnectError)) throw err;
          unreachable = true;
        });
      }
    }),
  );
  return { bodies, stale, unreachable, skipped: misses.length - fetching.length };
}

/**
 * The thread from the index: same rules as imapThread, without searching. Participant messages join
 * through Message-ID links or the same subject; anyone else's only when the thread references them
 * (so replies of other recipients of a mass mailing, which all reference it, stay out). Bodies come
 * from the message cache; missing ones are read over IMAP. Undefined when the index can't answer (the
 * ref isn't indexed, or a UID turned out stale): the caller falls back to IMAP. `cachedOnly`: nothing is read
 * over IMAP; messages without a cached body are `pending`.
 */
async function indexThread(ref: string, limit: number, { cachedOnly = false } = {}): Promise<ThreadMessage[] | undefined> {
  const readable = readableMailboxes().map((m) => m.id);
  const target = locateInIndex(ref, readable);
  if (!target) return undefined;
  const own = ownAddresses();
  const t = target.entry;
  const participants = new Set([...new Set([t.from, ...t.to, ...t.cc, formAuthor(t.from, t.replyTo ?? [])].filter(Boolean).map((a) => bareOf(a!)))].filter((a) => !own.has(a) && !isFormSender(a)).slice(0, 6));
  const involves = (e: IndexEntry) => [e.from, ...e.to, ...e.cc].some((a) => a && participants.has(bareOf(a)));
  // The target's mailbox first: when a message sits in several mailboxes, its copy there is the one shown.
  const order = [target.mailbox, ...readable.filter((m) => m !== target.mailbox)];
  const all = [...mailIndex.all(order)];
  const keyOf = (l: IndexLocated) => l.entry.messageId ?? `${l.mailbox}/${l.folder.path}:${l.entry.uid}`;
  // A form mail always starts a conversation: only In-Reply-To / References join it, never the subject.
  const subject = t.from && isFormSender(t.from) ? '' : baseSubject(t.subject);
  const ids = new Set([t.messageId, t.inReplyTo, ...t.references].filter(Boolean) as string[]);
  const thread = new Map<string, IndexLocated>([[keyOf(target), target]]);
  for (let changed = true; changed; ) {
    changed = false;
    for (const l of all) {
      const key = keyOf(l);
      if (thread.has(key)) continue;
      const e = l.entry;
      const links = [e.messageId, e.inReplyTo, ...e.references].filter(Boolean) as string[];
      const joins = involves(e)
        ? links.some((id) => ids.has(id)) || (subject.length > 3 && baseSubject(e.subject) === subject && !(e.from && isFormSender(e.from)))
        : !!e.messageId && ids.has(e.messageId);
      if (!joins) continue;
      thread.set(key, l);
      links.forEach((id) => ids.add(id));
      changed = true;
    }
  }
  const chosen = [...thread.values()].sort((a, b) => (a.entry.date ?? '').localeCompare(b.entry.date ?? '')).slice(-limit);

  const { bodies, stale, unreachable } = await loadBodies(chosen, cachedOnly ? { partial: true, maxFetch: 0 } : {});
  // A mailbox that can't be reached: let the IMAP lookup (which skips it) answer instead.
  if (stale || unreachable) return undefined;
  return chosen.map((l) => {
    const e = l.entry;
    const body: Body = bodies.get(l) ?? { text: '' };
    return {
      ...(bodies.has(l) ? {} : { pending: true as const }),
      ref: refFor(l.mailbox, l.folder.path, e.uid),
      mailbox: l.mailbox,
      folder: l.folder.path,
      uid: e.uid,
      messageId: e.messageId,
      date: e.date,
      from: e.from,
      to: e.to,
      cc: e.cc,
      subject: e.subject,
      seen: body.flags?.seen ?? e.seen,
      answered: body.flags?.answered ?? e.answered,
      flagged: body.flags?.flagged ?? e.flagged,
      attachments: findParts(body.structure).attachments,
      inReplyTo: e.inReplyTo,
      references: e.references,
      text: body.text,
    };
  });
}

/**
 * The whole conversation a message belongs to, oldest first, across every folder of every mailbox
 * (a question sent to support@ may have been answered from the owner's own address), each message without its quoted
 * history. From the local index and message cache once they're complete; otherwise, or with
 * `source: 'imap'`, straight from IMAP. `background` callers accept an older index.
 */
export async function getThread(ref: string, limit = 30, opts: { source?: 'imap'; background?: boolean; synced?: boolean } = {}): Promise<ThreadMessage[]> {
  if (opts.source !== 'imap') {
    const mailboxes = readableMailboxes();
    if (!opts.synced) await ensureIndex(mailboxes, opts.background ? 'background' : 'interactive');
    // Within a batch (synced up front): only a mailbox a stale UID just invalidated is synced again.
    else await ensureIndex(mailboxes.filter((mb) => !mailIndex.complete(mb.id)), 'interactive');
    if (mailboxes.length && mailboxes.every((mb) => mailIndex.complete(mb.id))) {
      const thread = await indexThread(ref, limit);
      if (thread) return thread;
      console.log(`Thread ${ref}: not answerable from the index (not indexed, or a UID was stale); read over IMAP`);
    }
  }
  return imapThread(ref, limit);
}

/**
 * The conversation as far as it's on this Mac: the index as it is and cached bodies, no sync, no IMAP. A
 * message never changes, so this can be shown at once; whether there's a newer one only getThread knows.
 * [] when the index doesn't have the message.
 */
export const getCachedThread = async (ref: string, limit = 30): Promise<ThreadMessage[]> => (await indexThread(ref, limit, { cachedOnly: true })) ?? [];

/**
 * Several threads at once (the batch `mailordomo threads`): one index sync up front, then each from the
 * index and cache. A ref whose message already showed up in an earlier thread is listed in `skipped`.
 */
export async function getThreads(refs: string[], limit = 30) {
  await ensureIndex(readableMailboxes(), 'interactive');
  const seen = new Map<string, string>();
  const threads: { ref: string; messages: ThreadMessage[] }[] = [];
  const skipped: { ref: string; inThreadOf: string }[] = [];
  const errors: { ref: string; error: string }[] = [];
  for (const ref of refs) {
    const id = isMessageId(parseRef(ref).rest) ? normalizeMessageId(parseRef(ref).rest) : undefined;
    if (id && seen.has(id)) {
      skipped.push({ ref, inThreadOf: seen.get(id)! });
      continue;
    }
    try {
      const messages = await getThread(ref, limit, { synced: true });
      for (const m of messages) if (m.messageId && !seen.has(m.messageId)) seen.set(m.messageId, ref);
      threads.push({ ref, messages });
    } catch (err) {
      errors.push({ ref, error: (err as Error).message });
    }
  }
  return { threads, skipped, errors, syncedAt: indexSyncedAt() };
}

/**
 * Downloads messages' bodies into the message cache in the background (the person view's history, every
 * Sent message), in the given order, folder by folder, until `deadline`, and stops early as soon as
 * another request waits for this mailbox's connection. Returns how many were stored and whether all were
 * looked at. Only for mailboxes with the cache on.
 */
export async function warmBodies(mailbox: MailboxConfig, locs: IndexLocated[], deadline: number): Promise<{ stored: number; failed: string[]; done: boolean }> {
  if (!mailbox.cache || mailbox.problem || !locs.length) return { stored: 0, failed: [], done: true };
  const byFolder = new Map<string, IndexLocated[]>();
  for (const l of locs) byFolder.set(l.folder.path, [...(byFolder.get(l.folder.path) ?? []), l]);
  const yieldNow = () => Date.now() > deadline || othersWaiting(mailbox.id);
  return withImap(mailbox, async (client) => {
    let stored = 0;
    const failed: string[] = [];
    for (const [folderPath, list] of byFolder) {
      if (yieldNow()) return { stored, failed, done: false };
      const finished = await inFolder(client, folderPath, async () => {
        for (let i = 0; i < list.length; i += WARM_CHUNK) {
          if (yieldNow()) return false;
          const chunk = list.slice(i, i + WARM_CHUNK);
          const fetched = await fetchMessages(client, chunk.map((l) => l.entry.uid), { bodyStructure: true, headers: ['message-id'] });
          for (const m of fetched) {
            if (yieldNow()) return false;
            const l = chunk.find((x) => x.entry.uid === m.uid);
            const messageId = indexEntryOf(m).messageId;
            // Moved, or another message under this UID: the next sync sorts it out.
            if (!l || !messageId || messageId !== l.entry.messageId) continue;
            const parts = findParts(m.bodyStructure);
            const wanted = [...new Set([...parts.text, ...parts.html].flatMap((seg) => (seg.kind === 'attachment' ? [] : [seg.part])))];
            try {
              const get = liveParts(mailbox, client, m);
              for (const part of wanted) await get(part);
              // A body without any text part: its structure alone is what a reader needs.
              if (!wanted.length) messageCache.put(messageId, fingerprintFor(m), { structure: m.bodyStructure });
              stored++;
            } catch (err) {
              // Expunged meanwhile, or a part the server won't hand out: left for a live read.
              if (!(err instanceof MailboxError) || !client.usable) throw err;
              failed.push(messageId);
            }
          }
        }
        return true;
      });
      if (!finished) return { stored, failed, done: false };
    }
    return { stored, failed, done: true };
  });
}

/**
 * The new text (quoted history removed) and attachments of indexed messages, for the person view: from
 * the cache, at most `maxFetch` of the rest over IMAP. Ones that can't be read now are left out (`missing`).
 */
export async function textsOf(locs: IndexLocated[], maxFetch: number) {
  const { bodies } = await loadBodies(locs, { partial: true, maxFetch });
  const texts = new Map([...bodies].map(([l, b]) => [l, { text: b.text, attachments: findParts(b.structure).attachments }]));
  return { texts, missing: locs.length - texts.size };
}

/** Messages per FETCH while warming the cache. */
const WARM_CHUNK = 25;

/** The message cache has (some of) this indexed message's body. */
export const isCached = (mailbox: MailboxConfig, e: IndexEntry) => !mailbox.cache || !e.messageId || messageCache.has(e.messageId, entryFingerprint(e));

/** Index and message-cache figures, per mailbox. */
export const indexStats = () => Object.fromEntries(config.mailboxes.map((mb) => [mb.id, mailIndex.stats(mb.id)]));

export interface ScannedMessage extends MessageSummary {
  /** The same message in other mailboxes (it was sent to several of the owner's addresses); set by the Inbox view. */
  alsoIn?: { mailbox: string; ref: string }[];
  /** Why it looks machine-sent (newsletter, auto-reply, no-reply sender), if it does. */
  automated?: string;
  /** First lines of the new text (quoted history removed); only for messages not seen before. */
  snippet?: string;
  inReplyTo?: string;
  references: string[];
  /** Delivered-To / X-Original-To addresses (profile routing). */
  deliveredTo?: string[];
}

export interface InboxScan {
  messages: ScannedMessage[];
  /** Message-IDs that a mail in the Sent folder replies to (In-Reply-To / References). */
  repliedTo: string[];
}

const SCAN_HEADERS = ['message-id', 'in-reply-to', 'references', 'list-unsubscribe', 'list-id', 'precedence', 'auto-submitted', 'x-autoreply', 'x-autorespond', ...DELIVERY_HEADERS];
export const NO_REPLY_SENDER = /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|notifications?|bounces?|alerts?)([+.@-]|$)/i;
// Out-of-office replies that come without Auto-Submitted (seen from various senders, Outlook, Gmail and Seznam).
// Matched against the subject, and against the start of the text (some keep the "Re:" subject).
export const AUTO_REPLY_SUBJECT = /^(automatick[áa] odpov[ěe]ď|automatic reply|auto(matic)?[- ]?reply|auto:|out of (the )?office|abwesenheit|r[ée]ponse automatique|automatisch antwoord|nep[řr][íi]tomnost)/i;

function automatedReason(m: FetchMessageObject, from?: string): string | undefined {
  if (headerValue(m.headers, 'list-unsubscribe') || headerValue(m.headers, 'list-id')) return 'mailing list';
  const precedence = headerValue(m.headers, 'precedence')?.toLowerCase();
  if (precedence && /bulk|list|junk/.test(precedence)) return `precedence: ${precedence}`;
  const auto = headerValue(m.headers, 'auto-submitted')?.toLowerCase();
  if (auto && auto !== 'no') return `auto-submitted: ${auto}`;
  if (headerValue(m.headers, 'x-autoreply') || headerValue(m.headers, 'x-autorespond')) return 'auto-reply';
  if (from && NO_REPLY_SENDER.test(bareOf(from))) return 'no-reply sender';
  if (AUTO_REPLY_SUBJECT.test(m.envelope?.subject?.trim() ?? '')) return 'auto-reply (subject)';
  return undefined;
}

/**
 * One pass over a mailbox's inbox for the "Needs reply" view: every INBOX message (newest `limit`),
 * the Message-IDs the owner's sent mail replies to, and a snippet for each message whose Message-ID
 * isn't in `known` (bodies never change, so snippets are fetched once).
 */
export function scanInbox(
  mailbox: MailboxConfig,
  opts: {
    limit: number;
    sentLimit: number;
    known: Set<string>;
    /** At most this many new snippets per scan (newest first), so a slow server can't stall the poll; the rest come next time. */
    maxSnippets?: number;
    /** Each snippet as soon as it's downloaded, so they're kept even if the scan later fails or times out. */
    onSnippet?: (messageId: string, snippet: string) => void;
    /** Also bring the mailbox's index up to date on the same connection (time-boxed; its errors don't fail the scan). */
    syncIndex?: boolean;
  },
): Promise<InboxScan> {
  return withImap(mailbox, async (client) => {
    const started = Date.now();
    const boxes = await client.list();
    const inbox = boxes.find((b) => b.path.toUpperCase() === 'INBOX')?.path ?? 'INBOX';
    const sent = mailbox.imap.sentFolder ?? boxes.find((b) => b.specialUse === '\\Sent')?.path;

    const fetched: { m: FetchMessageObject; summary: ScannedMessage }[] = [];
    await inFolder(client, inbox, async () => {
      const uids = await client.search({ all: true }, { uid: true });
      if (!Array.isArray(uids) || !uids.length) return;
      const newest = uids.sort((a, b) => b - a).slice(0, opts.limit);
      for (const m of await fetchMessages(client, newest, { flags: true, bodyStructure: true, internalDate: true, headers: SCAN_HEADERS })) {
        const summary: ScannedMessage = {
          ...summarize(mailbox, inbox, m),
          inReplyTo: messageIds(headerValue(m.headers, 'in-reply-to'))[0],
          references: messageIds(headerValue(m.headers, 'references')),
          deliveredTo: deliveredTo(m.headers),
        };
        summary.automated = automatedReason(m, summary.from);
        fetched.push({ m, summary });
      }
      // Snippets only after the fetch loop: imapflow can't run commands inside it. Newest first.
      let budget = opts.maxSnippets ?? Infinity;
      for (const { m, summary } of [...fetched].sort((a, b) => b.m.uid - a.m.uid)) {
        if (!summary.messageId || opts.known.has(summary.messageId)) continue;
        // After a restart the snippets come back from the message cache without a download.
        let textNew: string | undefined;
        try {
          const cached = mailbox.cache ? messageCache.get(summary.messageId, fingerprintFor(m)) : undefined;
          textNew = stripQuoted(await bodyText(cachedParts(cached), findParts(m.bodyStructure), { withoutQuote: true }));
        } catch (err) {
          if (!(err instanceof CacheMiss)) throw err;
        }
        if (textNew === undefined) {
          if (budget-- <= 0) continue;
          textNew = await threadText(mailbox, client, m);
        }
        summary.snippet = snippetOf(textNew);
        opts.onSnippet?.(summary.messageId, summary.snippet);
      }
    });

    const repliedTo = new Set<string>();
    if (sent) {
      await inFolder(client, sent, async () => {
        const uids = await client.search({ all: true }, { uid: true });
        if (!Array.isArray(uids) || !uids.length) return;
        const newest = uids.sort((a, b) => b - a).slice(0, opts.sentLimit);
        for await (const m of client.fetch(newest, { uid: true, headers: ['in-reply-to', 'references'] }, { uid: true })) {
          for (const id of [...messageIds(headerValue(m.headers, 'in-reply-to')), ...messageIds(headerValue(m.headers, 'references'))]) repliedTo.add(id);
        }
      });
    }
    if (opts.syncIndex) {
      try {
        // Within the request timeout, with room to spare for the chunk in flight.
        await syncIndex(mailbox, client, started + REQUEST_TIMEOUT_MS - 25_000);
      } catch (err) {
        console.warn(`Index ${mailbox.id}: sync after the poll failed: ${(err as Error).message}`);
      }
    }
    return { messages: fetched.map((f) => f.summary).sort((a, b) => b.uid - a.uid), repliedTo: [...repliedTo] };
  });
}

/**
 * Stores a sent message in the mailbox's Sent folder so it shows up in every mail client. Not safe to
 * repeat after a failure other than a ConnectError: the server may have stored it before the connection broke.
 */
export function appendToSent(mailbox: MailboxConfig, raw: Buffer, date: Date): Promise<string> {
  if (config.dryRun) return Promise.resolve('(dry-run)');
  return withImap(mailbox, async (client) => {
    const folder = await findSentFolder(mailbox, client);
    await client.append(folder, raw, ['\\Seen'], date);
    return folder;
  });
}

/**
 * Puts one of the owner's own reports (reports.ts) into the mailbox's INBOX, unread. Like the Sent copy, not
 * safe to repeat after a failure other than a ConnectError.
 */
export function appendToInbox(mailbox: MailboxConfig, raw: Buffer, date: Date): Promise<void> {
  if (config.dryRun) return Promise.resolve();
  return withImap(mailbox, async (client) => {
    await client.append('INBOX', raw, [], date);
  });
}

/**
 * For a mailbox whose server files sent mail itself (Gmail, `appendSent` off): the Sent folder if the
 * message is there, else undefined. Read-only.
 */
export function findInSent(mailbox: MailboxConfig, messageId: string): Promise<string | undefined> {
  if (config.dryRun) return Promise.resolve('(dry-run)');
  return withImap(mailbox, async (client) => {
    const folder = await findSentFolder(mailbox, client);
    const found = await inFolder(
      client,
      folder,
      async () => {
        const uids = await client.search({ header: { 'message-id': messageId } }, { uid: true });
        return Array.isArray(uids) && uids.length > 0;
      },
    );
    return found ? folder : undefined;
  });
}

/**
 * Sets \Answered on the original after its reply was sent, as Apple Mail does (the reply arrow).
 * Looks in the mailbox and folder the original was read from first; it may have been archived since.
 */
export function markAnswered(mailbox: MailboxConfig, messageId: string, hintFolder?: string): Promise<string> {
  return withImap(mailbox, async (client) => {
    const folders = await conversationFolders(client);
    const ordered = hintFolder && folders.includes(hintFolder) ? [hintFolder, ...folders.filter((f) => f !== hintFolder)] : folders;
    for (const folder of ordered) {
      const done = await inFolder(
        client,
        folder,
        async () => {
          const uids = await client.search({ header: { 'message-id': messageId } }, { uid: true });
          if (!Array.isArray(uids) || !uids.length) return false;
          await client.messageFlagsAdd(uids, ['\\Answered'], { uid: true });
          return true;
        },
        false,
      );
      if (done) return folder;
    }
    throw new MailboxError(`Original ${messageId} not found (deleted?)`);
  });
}

/** Where "Mark as done" puts mail in this mailbox: its configured folder, its \Archive one, or one named Archive. */
function archiveFolder(mailbox: MailboxConfig, boxes: { path: string; name: string; specialUse?: string }[]): string {
  if (mailbox.imap.archiveFolder) return mailbox.imap.archiveFolder;
  const found = boxes.find((b) => b.specialUse === '\\Archive') ?? boxes.find((b) => b.name.toLowerCase() === 'archive');
  if (!found) {
    throw new MailboxError(`Mailbox ${mailbox.id} has no archive folder (have: ${boxes.map((b) => b.path).join(', ')}); set mailboxes.${mailbox.id}.archiveFolder in config.json`);
  }
  return found.path;
}

/**
 * Moves messages (by Message-ID) from INBOX to the archive folder, or back for an undo. Only for
 * The owner's clicks in the UI: "Mark as done", and "Archive conversation" on a reply they approved (`source`
 * then takes the sent reply from the Sent folder). Returns the Message-IDs that were found and moved.
 */
export function moveMessages(mailbox: MailboxConfig, ids: string[], to: 'archive' | 'inbox', source?: string): Promise<string[]> {
  return withImap(mailbox, async (client) => {
    // Without MOVE, imapflow copies, flags \Deleted and expunges; without UIDPLUS that expunge would
    // also remove any other message already flagged \Deleted in the folder.
    if (!client.capabilities.has('MOVE') && !client.capabilities.has('UIDPLUS')) {
      throw new MailboxError(`The IMAP server of mailbox ${mailbox.id} can't move messages safely (no MOVE or UIDPLUS)`);
    }
    const boxes = await client.list();
    const inbox = boxes.find((b) => b.path.toUpperCase() === 'INBOX')?.path ?? 'INBOX';
    const archive = archiveFolder(mailbox, boxes);
    const [from, target] = to === 'archive' ? [source ?? inbox, archive] : [archive, inbox];
    return inFolder(
      client,
      from,
      async () => {
        const candidates = new Set<number>();
        for (const id of ids) {
          const uids = await client.search({ header: { 'message-id': id } }, { uid: true });
          if (Array.isArray(uids)) uids.forEach((uid) => candidates.add(uid));
        }
        if (!candidates.size) return [];
        // The header search matches substrings; move only exact Message-ID matches.
        const wanted = new Set(ids);
        const uids: number[] = [];
        const moved = new Set<string>();
        for await (const m of client.fetch([...candidates], { uid: true, headers: ['message-id'] }, { uid: true })) {
          const id = messageIds(headerValue(m.headers, 'message-id'))[0];
          if (id && wanted.has(id)) {
            uids.push(m.uid);
            moved.add(id);
          }
        }
        if (!uids.length) return [];
        if (!(await client.messageMove(uids, target, { uid: true }))) throw new MailboxError(`Moving to ${target} failed in mailbox ${mailbox.id}`);
        // Both folders changed: the next lookup syncs before trusting the index.
        mailIndex.invalidate(mailbox.id, from);
        mailIndex.invalidate(mailbox.id, target);
        return [...moved];
      },
      false,
    );
  });
}
