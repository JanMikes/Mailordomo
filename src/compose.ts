import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import MailComposer from 'nodemailer/lib/mail-composer';
import { config, defaultProfileId, mailboxOf } from './config.ts';
import { resolveSignature } from './profiles.ts';
import { quoteHtml, quoteText } from './reply.ts';
import { attachmentFile, bareAddress, type Mail, type ReplyRef } from './store.ts';

interface Signature {
  html: string;
  text: string;
  /** cid → absolute file path, for every `cid:` reference in signature.html */
  inline: Map<string, string>;
}

/**
 * The signature name a mail gets: its stored `signature` (set when the draft was made), else the chain
 * profile → mailbox (mails from before signatures were stored). null = none.
 */
export function signatureNameOf(mail: Pick<Mail, 'signature' | 'profile' | 'mailbox'>): string | null {
  const mailbox = mailboxOf(mail).id;
  return resolveSignature(config, { signature: mail.signature, profile: mail.profile ?? defaultProfileId(mailbox), mailbox });
}

const NO_SIGNATURE: Signature = { html: '', text: '', inline: new Map() };

/** A named signature (config `signatures`). Read on every build so signature edits apply without a restart. */
function loadSignature(name: string | null): Signature {
  if (name === null) return NO_SIGNATURE;
  const dir = config.signatures[name]?.dir;
  if (!dir) throw new Error(`Signature "${name}" is not configured in config.json (have: ${Object.keys(config.signatures).join(', ') || 'none'})`);
  const read = (file: string) => {
    const full = path.join(dir, file);
    return fs.existsSync(full) ? fs.readFileSync(full, 'utf8').trim() : '';
  };
  const html = read('signature.html');
  const inline = new Map<string, string>();
  for (const [, cid] of html.matchAll(/cid:([^"'\s)]+)/g)) {
    const file = path.join(dir, path.basename(cid));
    if (!fs.existsSync(file)) throw new Error(`Signature references cid:${cid} but ${file} does not exist`);
    inline.set(cid, file);
  }
  return { html, text: read('signature.txt'), inline };
}

const escapeHtml = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');

const LINK = /\b(https?:\/\/[^\s<]*[^\s<.,;:!?)\]'"]|www\.[^\s<]*[^\s<.,;:!?)\]'"]|[\w.+-]+@[\w-]+(?:\.[\w-]+)+)/g;

/**
 * Plain text → HTML the way Apple Mail writes it: one <div> per line, <div><br></div> for blank
 * lines. In a reply Apple Mail leaves the first line bare (the cursor starts outside any <div>).
 */
export function bodyToHtml(body: string, { bareFirstLine = false } = {}): string {
  return body
    .split('\n')
    .map((line, i) => {
      if (line.trim() === '') return i === 0 && bareFirstLine ? '<br>' : '<div><br></div>';
      const html = escapeHtml(line).replace(LINK, (match) => {
        const href = match.includes('@') && !match.includes('://') ? `mailto:${match}` : match.startsWith('www.') ? `https://${match}` : match;
        return `<a href="${href}">${match}</a>`;
      });
      return i === 0 && bareFirstLine ? html : `<div>${html}</div>`;
    })
    .join('');
}

const HTML_OPEN = '<html aria-label="message body"><head><meta http-equiv="content-type" content="text/html; charset=utf-8"></head><body style="overflow-wrap: break-word; -webkit-nbsp-mode: space; line-break: after-white-space;">';

/** Mirrors the HTML Apple Mail sends, so mails look the same as ones sent by hand. */
function renderHtml(body: string, signatureHtml: string, reply?: ReplyRef): string {
  if (!reply) {
    const signature = signatureHtml ? `<div><br id="lineBreakAtBeginningOfSignature"><div>\n${signatureHtml}\n</div>\n<br></div>` : '';
    return `${HTML_OPEN}${bodyToHtml(body)}${signature}</body></html>`;
  }
  // A reply: bare first line, the signature opened by "lineBreakAtBeginningOfMessage", and the
  // quoted original inside the same wrapper, right before its closing <br>.
  const quote = reply.quote ? quoteHtml(reply) : '';
  const signature = signatureHtml ? `<div><br id="lineBreakAtBeginningOfMessage"><div>\n${signatureHtml}\n</div>\n${quote}<br></div>` : quote;
  return `${HTML_OPEN}${bodyToHtml(body, { bareFirstLine: true })}${signature}</body></html>`;
}

export function renderText(mail: Pick<Mail, 'body' | 'reply' | 'mailbox' | 'profile' | 'signature'>): string {
  const { text } = loadSignature(signatureNameOf(mail));
  const parts = [mail.body, text, mail.reply?.quote ? quoteText(mail.reply) : ''].filter(Boolean);
  return `${parts.join('\n\n')}\n`;
}

/** Origins the mail's signature loads images from (the hotlinked logo); the preview allows only these. */
export function signatureImageOrigins(mail: Pick<Mail, 'mailbox' | 'profile' | 'signature'>): string[] {
  const origins = new Set<string>();
  for (const [, src] of loadSignature(signatureNameOf(mail)).html.matchAll(/<img\b[^>]*\bsrc\s*=\s*["'](https?:\/\/[^"']+)["']/gi)) {
    try {
      origins.add(new URL(src).origin);
    } catch {
      // not a URL
    }
  }
  return [...origins];
}

/**
 * HTML exactly as sent, with cid: images rewritten to URLs the local UI can load. The only
 * addition is the reader's default font (Apple Mail shows unstyled text in Helvetica), which
 * is not part of the sent message.
 */
export function renderPreview(mail: Mail): string {
  const name = signatureNameOf(mail);
  const signature = loadSignature(name);
  const html = signature.html.replace(/cid:([^"'\s)]+)/g, (_, cid: string) => `/signatures/${encodeURIComponent(name ?? '')}/${encodeURIComponent(path.basename(cid))}`);
  // Quotes are drawn the way Apple Mail shows them: a blue bar and blue text.
  return renderHtml(mail.body, html, mail.reply).replace(
    '<head>',
    '<head><base target="_blank"><style>body { font-family: Helvetica, Arial, sans-serif; font-size: 15px; margin: 16px; } blockquote[type=cite] { margin: 0 0 0 5px; padding-left: 10px; border-left: 2px solid #3478F6; color: #3478F6; } img { max-width: 100%; }</style>',
  );
}

export function newMessageId(mail: Pick<Mail, 'mailbox'>): string {
  const domain = mailboxOf(mail).from.address.split('@')[1] ?? 'localhost';
  return `<${randomUUID()}@${domain}>`;
}

export function envelopeFor(mail: Mail) {
  return {
    from: mailboxOf(mail).from.address,
    to: [...mail.to, ...mail.cc, ...mail.bcc].map(bareAddress),
  };
}

function readAttachment(mail: Mail, id: string, filename: string): Buffer {
  try {
    return fs.readFileSync(attachmentFile(mail.id, id));
  } catch {
    throw new Error(`Attachment "${filename}" is missing from data/attachments`);
  }
}

/**
 * Builds the raw RFC 822 message. `keepBcc` is only for the copy stored in the Sent folder;
 * the copy handed to SMTP never carries a Bcc header.
 */
export async function buildMessage(mail: Mail, opts: { messageId: string; date: Date; keepBcc: boolean }): Promise<Buffer> {
  const mailbox = mailboxOf(mail);
  const signature = loadSignature(signatureNameOf(mail));
  const composer = new MailComposer({
    from: { name: mailbox.from.name, address: mailbox.from.address },
    to: mail.to,
    cc: mail.cc.length ? mail.cc : undefined,
    bcc: mail.bcc.length ? mail.bcc : undefined,
    replyTo: mail.replyTo,
    subject: mail.subject,
    inReplyTo: mail.reply?.messageId,
    references: mail.reply?.references,
    text: renderText(mail),
    html: renderHtml(mail.body, signature.html, mail.reply),
    attachments: [
      ...[...signature.inline].map(([cid, file]) => ({
        filename: path.basename(file),
        path: file,
        cid,
        contentDisposition: 'inline' as const,
      })),
      // The owner's files: after the text (multipart/mixed), as Apple Mail lists them at the end.
      ...(mail.attachments ?? []).map((a) => ({
        filename: a.filename,
        content: readAttachment(mail, a.id, a.filename),
        contentType: a.type,
        contentDisposition: 'attachment' as const,
      })),
    ],
    messageId: opts.messageId,
    date: opts.date,
  });
  const node = composer.compile();
  node.keepBcc = opts.keepBcc;
  return node.build();
}
