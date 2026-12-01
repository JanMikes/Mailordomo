import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';
import { config, type MailboxConfig } from './config.ts';

export interface SendResult {
  response?: string;
  accepted: string[];
  rejected: string[];
}

/** An SMTP failure classified so the queue knows whether to retry, fail, or stop everything. */
export class SendError extends Error {
  /** retry later | give up on this mail | give up and pause the whole queue */
  readonly kind: 'transient' | 'permanent' | 'fatal';
  readonly code?: string;
  readonly responseCode?: number;

  constructor(message: string, kind: SendError['kind'], code?: string, responseCode?: number) {
    super(message);
    this.kind = kind;
    this.code = code;
    this.responseCode = responseCode;
  }
}

// One SMTP transport per mailbox, created on first use.
const transports = new Map<string, ReturnType<typeof nodemailer.createTransport>>();

function smtpFor(mailbox: MailboxConfig) {
  let smtp = transports.get(mailbox.id);
  if (!smtp) {
    smtp = nodemailer.createTransport({
      host: mailbox.smtp.host,
      port: mailbox.smtp.port,
      secure: mailbox.smtp.port === 465,
      auth: { user: mailbox.smtp.user, pass: mailbox.smtp.pass },
      connectionTimeout: 20_000,
      greetingTimeout: 20_000,
      socketTimeout: 60_000,
    });
    transports.set(mailbox.id, smtp);
  }
  return smtp;
}

const TRANSIENT_CODES = new Set(['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS', 'ECONNRESET', 'ECONNREFUSED', 'EPROTOCOL']);
// Responses that suggest the account is being throttled or flagged — keep going would make it worse.
const THROTTLE_PATTERN = /rate|limit|too many|quota|spam|blocked|blacklist|suspend|policy/i;

export async function sendRaw(mailbox: MailboxConfig, envelope: { from: string; to: string[] }, raw: Buffer): Promise<SendResult> {
  if (config.dryRun) {
    console.log(`[dry-run] would send ${raw.length} bytes from ${envelope.from} (${mailbox.id}) to ${envelope.to.join(', ')}`);
    return { response: '250 2.0.0 Ok: dry-run', accepted: envelope.to, rejected: [] };
  }
  // The queue never picks a mail from a mailbox that isn't set up; this is the last guard.
  if (mailbox.problem) throw new SendError(`Mailbox ${mailbox.id} is ${mailbox.problem}`, 'fatal');
  try {
    const info = await smtpFor(mailbox).sendMail({ envelope, raw });
    return {
      response: info.response,
      accepted: (info.accepted ?? []).map(String),
      rejected: (info.rejected ?? []).map(String),
    };
  } catch (err) {
    throw classify(err as { message: string; code?: string; responseCode?: number; response?: string });
  }
}

function classify(err: { message: string; code?: string; responseCode?: number; response?: string }): SendError {
  const text = err.response ?? err.message;
  const { code, responseCode } = err;
  if (code === 'EAUTH' || responseCode === 535 || responseCode === 534) {
    return new SendError(`SMTP authentication failed: ${text}`, 'fatal', code, responseCode);
  }
  if (responseCode && THROTTLE_PATTERN.test(text)) {
    return new SendError(`SMTP server is throttling or blocking: ${text}`, 'fatal', code, responseCode);
  }
  if (responseCode && responseCode >= 400 && responseCode < 500) {
    return new SendError(`Temporary SMTP error: ${text}`, 'transient', code, responseCode);
  }
  if (responseCode && responseCode >= 500) {
    return new SendError(`SMTP rejected the message: ${text}`, 'permanent', code, responseCode);
  }
  if (code && TRANSIENT_CODES.has(code)) {
    return new SendError(`Connection problem (${code}): ${err.message}`, 'transient', code);
  }
  // Unknown territory — stop and let a human look.
  return new SendError(`Unexpected error${code ? ` (${code})` : ''}: ${err.message}`, 'fatal', code, responseCode);
}

/** Things in an otherwise successful SMTP response worth surfacing. */
export function inspectResponse(result: SendResult, expected: string[]): string[] {
  const warnings: string[] = [];
  if (!result.response || !/^250[ -]/.test(result.response)) warnings.push(`Unexpected SMTP response: ${result.response ?? '(none)'}`);
  if (result.rejected.length) warnings.push(`Rejected recipients: ${result.rejected.join(', ')}`);
  const accepted = new Set(result.accepted.map((a) => a.toLowerCase()));
  const missing = expected.filter((a) => !accepted.has(a.toLowerCase()) && !result.rejected.includes(a));
  if (missing.length) warnings.push(`Recipients not confirmed by server: ${missing.join(', ')}`);
  return warnings;
}

export function imapClient(mailbox: MailboxConfig) {
  const client = new ImapFlow({
    host: mailbox.imap.host,
    port: mailbox.imap.port,
    secure: true,
    auth: { user: mailbox.smtp.user, pass: mailbox.smtp.pass },
    logger: false,
    // The default is 90 s; a server that hasn't answered in 30 s is better tried again (mailbox.ts retries).
    connectionTimeout: 30_000,
  });
  // A connection that breaks between commands (one kept open for reuse) reports it as an 'error'
  // event, which would crash the process without a listener. imapflow closes it either way.
  client.on('error', (err: Error) => console.warn(`IMAP ${mailbox.id}: ${err.message || 'connection error'}`));
  return client;
}

export async function findSentFolder(mailbox: MailboxConfig, client: ImapFlow): Promise<string> {
  if (mailbox.imap.sentFolder) return mailbox.imap.sentFolder;
  const boxes = await client.list();
  const sent =
    boxes.find((b) => b.specialUse === '\\Sent') ??
    boxes.find((b) => /^(sent|odeslan[aá]|sent items|sent messages)$/i.test(b.name));
  if (!sent) throw new Error(`No Sent folder found in ${mailbox.id} (have: ${boxes.map((b) => b.path).join(', ')}). Set its IMAP_SENT_FOLDER.`);
  return sent.path;
}

/** Verifies a mailbox's SMTP and IMAP login without sending anything. */
export async function checkConnections(mailbox: MailboxConfig): Promise<{ smtp: string; imap: string }> {
  const result = { smtp: '', imap: '' };
  if (mailbox.problem) return { smtp: `FAILED: ${mailbox.problem}`, imap: `FAILED: ${mailbox.problem}` };
  if (config.dryRun) return { smtp: 'dry-run', imap: 'dry-run' };
  try {
    if (!mailbox.send) {
      result.smtp = 'not used (read-only mailbox)';
    } else {
      await smtpFor(mailbox).verify();
      result.smtp = `ok (${mailbox.smtp.host}:${mailbox.smtp.port})`;
    }
  } catch (err) {
    result.smtp = `FAILED: ${(err as Error).message}`;
  }
  const client = imapClient(mailbox);
  try {
    await client.connect();
    const sent = !mailbox.send ? 'read-only' : mailbox.imap.appendSent ? `Sent folder: "${await findSentFolder(mailbox, client)}"` : 'the server files sent mail itself';
    result.imap = `ok (${mailbox.imap.host}:${mailbox.imap.port}, ${sent})`;
  } catch (err) {
    result.imap = `FAILED: ${(err as Error).message}`;
  } finally {
    await client.logout().catch(() => client.close());
  }
  return result;
}
