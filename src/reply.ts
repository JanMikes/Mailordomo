// Replies: what a reply to a given message looks like, and the quoted original below the signature.
// The format is copied from the owner's real Apple Mail replies (Mac OS X Mail 16), so a reply sent
// from here is indistinguishable from one they type in Mail. See docs/decisions.md.
import { config, ownAddresses } from './config.ts';
import { ATTACHMENT_LINE, bareOf, decodeEntities, getMessage, htmlToText, type Message } from './mailbox.ts';
import type { RoutedMessage } from './profiles.ts';
import type { ReplyRef } from './store.ts';

const escapeHtml = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

/** "Re: <subject>", keeping an existing "Re:" as Apple Mail does (no "Re: Re:"). */
export function replySubject(subject: string): string {
  const trimmed = subject.trim();
  return /^re\s*:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}

/** Apple Mail's attribution with an English UI and Czech region: "On 5. 10. 2026, at 23:10, Name <a@b.c> wrote:". */
export function attribution(reply: Pick<ReplyRef, 'from' | 'date'>): string {
  const d = new Date(reply.date);
  const two = (n: number) => String(n).padStart(2, '0');
  // Local time of this Mac, like Apple Mail.
  const when = `${d.getDate()}. ${d.getMonth() + 1}. ${d.getFullYear()}, at ${two(d.getHours())}:${two(d.getMinutes())}`;
  const m = reply.from.match(/^"?(.*?)"?\s*<([^>]+)>$/);
  const who = m && m[1] ? `${m[1]} <${m[2]}>` : bareOf(reply.from);
  return `On ${when}, ${who} wrote:`;
}

/**
 * The original's HTML body, made safe to embed: only what's inside <body>, without scripts,
 * styles, forms, event handlers or `cid:` images (inline images aren't carried over). Like Apple
 * Mail it keeps the original's content-type <meta> and turns <body dir/style> into a wrapping
 * <div>; it also drops <style> blocks when quoting (inline styles stay).
 */
export function sanitizeQuoteHtml(html: string): { html: string; droppedImages: number } {
  let droppedImages = 0;
  const bodyMatch = html.match(/<body\b([^>]*)>([\s\S]*?)(<\/body\s*>|$)/i);
  const body = bodyMatch?.[2] ?? html.replace(/<head\b[\s\S]*?<\/head\s*>/i, '').replace(/<\/?(html|body)\b[^>]*>/gi, '');
  const clean = body
    .replace(/<(script|style|title|iframe|object|embed|form|noscript|template|svg|math)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(script|style|link|meta|base|iframe|object|embed|form|input|button|textarea|select|option|frame|frameset|html|head|body|svg|math)\b[^>]*>/gi, '')
    .replace(/<img\b[^>]*\bsrc\s*=\s*["']?\s*cid:[^>]*>/gi, () => {
      droppedImages++;
      return '';
    })
    // Attributes are cleaned tag by tag, so text that merely looks like `onload=` stays.
    .replace(/<([a-z][\w:-]*)([^>]*)>/gi, (_, tag: string, attrs: string) => `<${tag}${cleanAttributes(attrs)}>`)
    .trim();
  const keep = [...(bodyMatch?.[1] ?? '').matchAll(/(?<![\w-])(dir|style)\s*=\s*("[^"]*"|'[^']*')/gi)].map((m) => ` ${m[1].toLowerCase()}=${m[2]}`).join('');
  const wrapped = keep ? `<div${keep}>${clean}</div>` : clean;
  const meta = /<meta\b[^>]*http-equiv\s*=\s*["']?content-type/i.test(html) ? '<meta http-equiv="content-type" content="text/html; charset=utf-8">' : '';
  return { html: meta + wrapped, droppedImages };
}

const URL_ATTRIBUTES = new Set(['href', 'src', 'action', 'formaction', 'background', 'poster', 'xlink:href', 'lowsrc', 'dynsrc']);

/** Drops event handlers, srcdoc and script/data URLs (also entity-encoded or unquoted ones). */
function cleanAttributes(attrs: string): string {
  let out = '';
  for (const m of attrs.matchAll(/([^\s"'=\/>]+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]*))?/g)) {
    const name = m[1].toLowerCase();
    if (name.startsWith('on') || name === 'srcdoc') continue;
    if (URL_ATTRIBUTES.has(name) && m[2]) {
      const value = decodeEntities(m[2].replace(/^["']|["']$/g, '')).replace(/[\s\u0000-\u001f]+/g, '').toLowerCase();
      if (/^(javascript|vbscript|data):/.test(value) && !/^data:image\/(png|gif|jpe?g|webp);/.test(value)) continue;
    }
    out += ` ${m[0]}`;
  }
  return out;
}

/** The text without the "[Attachment N: name]" lines, which are for Claude and the UI, not for the quote. */
const withoutAttachmentLines = (text: string) =>
  text.split('\n').filter((line) => !ATTACHMENT_LINE.test(line.trim())).join('\n').replace(/\n{3,}/g, '\n\n').trim();

/** A text-only original as HTML: escaped, one <br> per line break. */
const textToHtml = (text: string) => escapeHtml(text).replace(/\n/g, '<br>');

export interface PreparedReply {
  /** The mailbox the original was addressed to (see addressedMailbox), if it's one of ours. */
  addressed?: string;
  /** The mailbox the original was found in. */
  foundIn: string;
  /** The original's routing headers, for its profile (profiles.ts). */
  original: RoutedMessage;
  to: string[];
  cc: string[];
  subject: string;
  reply: ReplyRef;
  /** Things Claude should mention in the context, e.g. dropped inline images. */
  notes: string[];
}

/**
 * Which of the owner's mailboxes the original was addressed to: its To, then Cc (for the owner's own sent
 * mail, the one it was sent from). A message sent to support@ that lands in another mailbox's inbox through forwarding
 * is still answered from support@ when the profile sends from it. The server picks the sending mailbox
 * within the reply's profile from this (profiles.ts › replySendingMailbox).
 */
export function addressedMailbox(original: Pick<Message, 'from' | 'to' | 'cc'>, fromSelf: boolean): string | undefined {
  const addressed = fromSelf ? [original.from ?? ''] : [...original.to, ...original.cc];
  for (const a of addressed) {
    const mb = config.mailboxes.find((m) => [m.from.address, m.smtp.user].some((x) => x.toLowerCase() === bareOf(a)));
    if (mb) return mb.id;
  }
  return undefined;
}

/**
 * Everything a reply to `ref` needs: recipients (Reply-To, else From; reply-all adds the other
 * To/Cc recipients minus the owner), the subject, threading headers and a snapshot of the original
 * for the quote. The snapshot keeps the reply buildable even if the original is deleted later.
 */
export async function prepareReply(ref: string, opts: { all?: boolean; quote?: boolean } = {}): Promise<PreparedReply> {
  const original = await getMessage(ref);
  if (!original.messageId) throw new Error(`${original.ref} has no Message-ID, so a reply can't be threaded to it`);
  const own = ownAddresses();
  const isOwn = (a: string) => own.has(bareOf(a));
  // A website form mail comes From one of the owner's app mailboxes but was written by its author (Reply-To).
  const fromSelf = !!original.from && isOwn(original.from) && !original.author;

  // A reply to one of the owner's own sent mails is a follow-up to its recipients.
  const to = fromSelf ? original.to : original.replyTo.length ? original.replyTo : original.from ? [original.from] : [];
  let cc: string[] = fromSelf ? original.cc : [];
  // Reply-all where the original had a Reply-To: keep its sender in the conversation too.
  if (opts.all && !fromSelf) cc = [...(original.replyTo.length && original.from ? [original.from] : []), ...original.to, ...original.cc];
  const seen = new Set(to.map(bareOf));
  cc = cc.filter((a) => {
    const bare = bareOf(a);
    if (isOwn(a) || seen.has(bare)) return false;
    seen.add(bare);
    return true;
  });
  const recipients = to.filter((a) => !isOwn(a));
  if (!recipients.length) throw new Error(`Can't tell whom to reply to: ${original.ref} is from and to ${[...own].join(', ')} only`);

  const notes: string[] = [];
  if (original.author) notes.push(`written by ${original.author} through a form (sent by ${bareOf(original.from ?? '')}): the reply goes to them`);
  const sanitized = original.html ? sanitizeQuoteHtml(original.html) : undefined;
  if (sanitized?.droppedImages) notes.push(`${sanitized.droppedImages} inline image(s) from the original are not included in the quote`);
  if (original.attachments.some((a) => !a.inline)) notes.push(`the original has attachments (${original.attachments.filter((a) => !a.inline).map((a) => a.filename).join(', ')}); replies don't carry them`);

  // References: the original's chain (or its In-Reply-To when a client dropped References) + its id.
  const chain = original.references.length ? original.references : original.inReplyTo ? [original.inReplyTo] : [];
  const references = [...new Set([...chain, original.messageId])];

  return {
    addressed: addressedMailbox(original, fromSelf),
    foundIn: original.mailbox,
    original: {
      messageId: original.messageId,
      inReplyTo: original.inReplyTo,
      references: original.references,
      from: original.from,
      author: original.author,
      to: original.to,
      cc: original.cc,
      deliveredTo: original.deliveredTo,
      subject: original.subject,
    },
    to: recipients,
    cc,
    subject: replySubject(original.subject),
    notes,
    reply: {
      messageId: original.messageId,
      references,
      from: original.from ?? '',
      date: original.date ?? new Date().toISOString(),
      subject: original.subject,
      mailbox: original.mailbox,
      folder: original.folder,
      uid: original.uid,
      quote: opts.quote ?? true,
      // Apple Mail's text part is made from the HTML, so nested quotes become ">>".
      text: original.html ? htmlToText(original.html, { quoteMarks: true }) : withoutAttachmentLines(original.text),
      html: sanitized?.html || (original.text ? textToHtml(withoutAttachmentLines(original.text)) : ''),
    },
  };
}

/** The HTML quote block exactly as Apple Mail writes it after the signature. */
export function quoteHtml(reply: ReplyRef): string {
  return `<div><br><blockquote type="cite"><div>${escapeHtml(attribution(reply))}</div><br class="Apple-interchange-newline"><div>${reply.html}</div></blockquote></div>`;
}

/** The plain-text quote: attribution, then every line prefixed with "> " (">" for already quoted lines). */
export function quoteText(reply: ReplyRef): string {
  const lines = reply.text.replace(/\s+$/, '').split('\n');
  const quoted = lines.map((line) => (line.startsWith('>') ? `>${line}` : `> ${line}`));
  return [`> ${attribution(reply)}`, '> ', ...quoted].join('\n');
}
