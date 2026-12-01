import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';
import { config, type MailboxConfig } from './config.ts';
import { OAuthError, TokenSource } from './oauth.ts';

/** Access tokens of the `auth: "google"` mailboxes (refreshed from the stored refresh token). */
export const tokens = new TokenSource();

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

// One SMTP transport per password mailbox, created on first use. An OAuth mailbox gets a new one per
// use, carrying the current access token (they live an hour).
const transports = new Map<string, ReturnType<typeof nodemailer.createTransport>>();

const smtpOptions = (mailbox: MailboxConfig) => ({
  host: mailbox.smtp.host,
  port: mailbox.smtp.port,
  secure: mailbox.smtp.port === 465,
  connectionTimeout: 20_000,
  greetingTimeout: 20_000,
  socketTimeout: 60_000,
});

async function smtpFor(mailbox: MailboxConfig) {
  if (mailbox.oauth) {
    const accessToken = await tokens.accessToken(mailbox);
    return nodemailer.createTransport({ ...smtpOptions(mailbox), auth: { type: 'OAuth2', user: mailbox.smtp.user, accessToken } });
  }
  let smtp = transports.get(mailbox.id);
  if (!smtp) {
    smtp = nodemailer.createTransport({ ...smtpOptions(mailbox), auth: { user: mailbox.smtp.user, pass: mailbox.smtp.pass } });
    transports.set(mailbox.id, smtp);
  }
  return smtp;
}

/**
 * A token problem as the queue understands it. Nothing reached SMTP yet, so both kinds are safe to
 * keep queued: "sign in again" / a rejected client pauses the mailbox (like a refused password);
 * network trouble is retried later.
 */
const tokenSendError = (err: OAuthError): SendError =>
  err.kind === 'transient' ? new SendError(`Could not get a sign-in token: ${err.message}`, 'transient', 'ECONNECTION') : new SendError(err.message, 'fatal', 'EAUTH');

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
  let smtp;
  try {
    smtp = await smtpFor(mailbox);
  } catch (err) {
    if (err instanceof OAuthError) throw tokenSendError(err);
    throw err;
  }
  try {
    const info = await smtp.sendMail({ envelope, raw });
    return {
      response: info.response,
      accepted: (info.accepted ?? []).map(String),
      rejected: (info.rejected ?? []).map(String),
    };
  } catch (err) {
    const e = classify(err as { message: string; code?: string; responseCode?: number; response?: string });
    // A refused token: the next try (after the owner resumes) gets a fresh one.
    if (mailbox.oauth && e.code === 'EAUTH') tokens.invalidate(mailbox.id);
    throw e;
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

/** A new (not yet connected) IMAP client; an OAuth mailbox's carries a current access token. `fresh`: refresh it first. */
export async function imapClient(mailbox: MailboxConfig, opts: { fresh?: boolean } = {}) {
  const auth = mailbox.oauth
    ? { user: mailbox.smtp.user, accessToken: await tokens.accessToken(mailbox, opts) }
    : { user: mailbox.smtp.user, pass: mailbox.smtp.pass };
  const client = new ImapFlow({
    host: mailbox.imap.host,
    port: mailbox.imap.port,
    secure: true,
    auth,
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
      await (await smtpFor(mailbox)).verify();
      result.smtp = `ok (${mailbox.smtp.host}:${mailbox.smtp.port})`;
    }
  } catch (err) {
    result.smtp = `FAILED: ${(err as Error).message}`;
  }
  let client;
  try {
    client = await imapClient(mailbox);
  } catch (err) {
    result.imap = `FAILED: ${(err as Error).message}`;
    return result;
  }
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
