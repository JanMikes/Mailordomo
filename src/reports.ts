// Reports: a text one of the owner's own scheduled jobs puts straight into the owner's inbox (`mailordomo report`).
// Nothing is sent: no SMTP, no recipient to choose, only an IMAP APPEND into the profile's own INBOX. Which
// messages are reports is remembered here by Message-ID (<data>/reports.json), never read off the message:
// anybody could mail one with the same sender. See docs/decisions.md, "Reports in the own inbox".
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import MailComposer from 'nodemailer/lib/mail-composer';
import type { MailboxConfig } from './config.ts';
import { ValidationError } from './store.ts';

/** `.invalid` never resolves (RFC 2606): an answer to a report can't reach anybody. */
export const REPORT_DOMAIN = 'reports.invalid';
export const REPORT_MAX_BYTES = 512 * 1024;
const KEEP_MS = 180 * 86_400_000;

export interface ReportInput {
  /** The job, shown as the sender ("Nightly check"). */
  name: string;
  subject: string;
  /** Plain text. */
  body: string;
  /** First line of "Copy for Claude", e.g. a slash command of the skill that handles these reports. */
  handoff?: string;
}

export interface ReportInfo {
  name: string;
  handoff?: string;
  at: string;
}

const line = (value: unknown, field: string, max: number): string => {
  if (typeof value !== 'string' || !value.trim()) throw new ValidationError(`"${field}" is required`);
  const text = value.trim();
  if (text.length > max) throw new ValidationError(`"${field}" can be at most ${max} characters`);
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(text)) throw new ValidationError(`"${field}" must be one line of plain text`);
  return text;
};

export function parseReport(input: Record<string, unknown>): ReportInput {
  const { name, subject, body, handoff, ...unknown } = input;
  if (Object.keys(unknown).length) throw new ValidationError(`Unknown field(s): ${Object.keys(unknown).join(', ')} (allowed: profile, name, subject, body, handoff). A report always goes to the profile's own inbox`);
  if (typeof body !== 'string' || !body.trim()) throw new ValidationError('"body" is required');
  if (Buffer.byteLength(body) > REPORT_MAX_BYTES) throw new ValidationError(`"body" can be at most ${REPORT_MAX_BYTES / 1024} KB`);
  return {
    name: line(name, 'name', 60),
    subject: line(subject, 'subject', 200),
    body,
    ...(handoff === undefined || handoff === '' ? {} : { handoff: line(handoff, 'handoff', 200) }),
  };
}

/** The raw message: from the job, to the mailbox itself, plain text only (what it quotes from the web stays text). */
export async function buildReport(mailbox: MailboxConfig, report: ReportInput, date: Date): Promise<{ raw: Buffer; messageId: string }> {
  const messageId = `<${randomUUID()}@${REPORT_DOMAIN}>`;
  const slug = report.name.normalize('NFD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'job';
  // "report-" first: a job called "Alerts" would otherwise count as a no-reply sender.
  const raw = await new MailComposer({
    from: { name: report.name, address: `report-${slug}@${REPORT_DOMAIN}` },
    to: { name: mailbox.from.name, address: mailbox.from.address },
    subject: report.subject,
    text: report.body,
    messageId,
    date,
  })
    .compile()
    .build();
  return { raw, messageId };
}

export class Reports {
  private entries: Record<string, ReportInfo> = {};
  private readonly file: string;
  private readonly auditFile: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'reports.json');
    this.auditFile = path.join(dataDir, 'audit.jsonl');
    try {
      this.entries = (JSON.parse(fs.readFileSync(this.file, 'utf8')) as { reports?: Record<string, ReportInfo> }).reports ?? {};
    } catch {
      // no report yet
    }
  }

  get(messageId: string | undefined): ReportInfo | undefined {
    return messageId && Object.hasOwn(this.entries, messageId) ? this.entries[messageId] : undefined;
  }

  add(messageId: string, report: ReportInput, mailbox: string) {
    const at = new Date().toISOString();
    const oldest = Date.now() - KEEP_MS;
    this.entries = Object.fromEntries(Object.entries(this.entries).filter(([, r]) => Date.parse(r.at) >= oldest));
    this.entries[messageId] = { name: report.name, ...(report.handoff ? { handoff: report.handoff } : {}), at };
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify({ reports: this.entries }, null, 2), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
    fs.appendFileSync(this.auditFile, JSON.stringify({ at, type: 'report', mailbox, name: report.name, subject: report.subject, messageId }) + '\n');
  }
}
