// Reports: what one of the owner's own scheduled jobs found or did (`mailordomo report`). Each one is kept here
// (<data>/reports/000012.json, shown as R12) and has its own tab: the text, the job's key numbers with how they
// changed since its last run, and the actions it suggests. A copy goes unread into the profile's own INBOX for
// the phone. Nothing is ever sent: no SMTP, no recipient to choose, only an IMAP APPEND. Which messages are
// reports is known by Message-ID, never read off the message: anybody could mail one with the same sender.
// See docs/decisions.md, "Reports in the own inbox" and "A tab for reports".
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import MailComposer from 'nodemailer/lib/mail-composer';
import type { MailboxConfig } from './config.ts';
import { emitChange } from './events.ts';
import { ValidationError } from './store.ts';

/** `.invalid` never resolves (RFC 2606): an answer to a report can't reach anybody. */
export const REPORT_DOMAIN = 'reports.invalid';
export const REPORT_MAX_BYTES = 512 * 1024;
const MAX_NUMBERS = 24;
const MAX_ACTIONS = 30;
/** Runs in a number's trend, this one included. */
const TREND_RUNS = 14;
const MINUTE = 60_000;

export const REPORT_STATUSES = ['ok', 'attention', 'failed'] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

export interface ReportNumber {
  label: string;
  /** As the job wrote it: "12", "4.2 %", "87 €". */
  value: string;
}

export interface ReportAction {
  text: string;
  /** What "Copy for Claude" starts with for this action, e.g. a slash command. */
  handoff?: string;
  doneAt?: string;
}

export interface ReportInput {
  /** The job, shown as the sender ("Nightly check"). Its runs belong together by this name (and profile). */
  name: string;
  subject: string;
  /** Plain text. */
  body: string;
  /** First line of "Copy for Claude", e.g. a slash command of the skill that handles these reports. */
  handoff?: string;
  /** A label only: every report is listed, whatever it says. */
  status?: ReportStatus;
  numbers: ReportNumber[];
  actions: ReportAction[];
  /** The run, e.g. a date: a second report of the job with the same key is the same report. */
  key?: string;
  /** How often the job reports ("1d"): when it doesn't, the owner is told. */
  every?: string;
  /** false: only in Mailordomo, no copy in the inbox. */
  mail: boolean;
}

/** `ok`: in the inbox. `off`: not asked for. `failed` may still have arrived when the connection broke midway. */
export interface MailCopy {
  status: 'pending' | 'ok' | 'failed' | 'off';
  mailbox?: string;
  error?: string;
  /** Moved to the archive when the report was handled. */
  archived?: boolean;
}

export interface Report extends Omit<ReportInput, 'mail'> {
  id: number;
  profile: string;
  messageId: string;
  mail: MailCopy;
  createdAt: string;
  /** First opened in the UI, or read in the mail app. */
  seenAt?: string;
  /** "Done" by the owner. */
  handledAt?: string;
  /** The owner was told that the run after this one is missing. */
  missedAt?: string;
}

export interface NumberView extends ReportNumber {
  /** The value in the job's run before, when there was one. */
  previous?: string;
  delta?: number;
  /** The last runs, oldest first, when there are at least three comparable ones. */
  trend?: { value: number; at: string }[];
}

/** What a list needs: no body. */
export interface ReportView extends Omit<Report, 'body' | 'numbers'> {
  numbers: NumberView[];
  snippet: string;
  openActions: number;
  /** Read, nothing left to do, and the job has reported again since: only in the job's history. */
  earlier: boolean;
  /** The job should have reported again by now; only on its latest report. */
  missed?: { since: string };
}

/** What the inbox view says about a message that is a report (`id`: kept here; none for ones from before the tab). */
export interface ReportInfo {
  id?: number;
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
const optional = <T>(value: unknown, parse: (v: unknown) => T): T | undefined => (value === undefined || value === null || value === '' ? undefined : parse(value));

function list(raw: unknown, field: string, max: number): Record<string, unknown>[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || !raw.every((x) => x && typeof x === 'object' && !Array.isArray(x))) throw new ValidationError(`"${field}" must be an array of objects`);
  if (raw.length > max) throw new ValidationError(`"${field}" can have at most ${max} items`);
  return raw;
}

const only = (item: Record<string, unknown>, allowed: string[], where: string) => {
  const unknown = Object.keys(item).filter((k) => !allowed.includes(k));
  if (unknown.length) throw new ValidationError(`${where}: unknown field(s) ${unknown.join(', ')} (allowed: ${allowed.join(', ')})`);
};

/** "12h", "1d", "2w" in ms. */
export function everyMs(every: string): number {
  const m = /^(\d{1,3})(h|d|w)$/.exec(every);
  const ms = m ? Number(m[1]) * { h: 60, d: 1440, w: 10_080 }[m[2] as 'h' | 'd' | 'w'] * MINUTE : 0;
  if (!ms) throw new ValidationError('"every" must be like 12h, 1d or 1w');
  return ms;
}

const FIELDS = ['name', 'subject', 'body', 'handoff', 'status', 'numbers', 'actions', 'key', 'every', 'mail'];

export function parseReport(input: Record<string, unknown>): ReportInput {
  const unknown = Object.keys(input).filter((k) => !FIELDS.includes(k));
  if (unknown.length) throw new ValidationError(`Unknown field(s): ${unknown.join(', ')} (allowed: profile, ${FIELDS.join(', ')}). A report always goes to the owner, nowhere else`);
  const { body, status, mail } = input;
  if (typeof body !== 'string' || !body.trim()) throw new ValidationError('"body" is required');
  if (Buffer.byteLength(body) > REPORT_MAX_BYTES) throw new ValidationError(`"body" can be at most ${REPORT_MAX_BYTES / 1024} KB`);
  if (status !== undefined && !REPORT_STATUSES.includes(status as ReportStatus)) throw new ValidationError(`"status" must be one of ${REPORT_STATUSES.join(', ')}`);
  if (mail !== undefined && typeof mail !== 'boolean') throw new ValidationError('"mail" must be true or false');
  const numbers = list(input.numbers, 'numbers', MAX_NUMBERS).map((n, i) => {
    only(n, ['label', 'value'], `numbers[${i}]`);
    const value = typeof n.value === 'number' && Number.isFinite(n.value) ? String(n.value) : n.value;
    return { label: line(n.label, `numbers[${i}].label`, 60), value: line(value, `numbers[${i}].value`, 40) };
  });
  const twice = numbers.find((n, i) => numbers.findIndex((x) => x.label === n.label) !== i);
  if (twice) throw new ValidationError(`numbers: "${twice.label}" is there twice`);
  const actions = list(input.actions, 'actions', MAX_ACTIONS).map((a, i) => {
    only(a, ['text', 'handoff'], `actions[${i}]`);
    const handoff = optional(a.handoff, (v) => line(v, `actions[${i}].handoff`, 200));
    return { text: line(a.text, `actions[${i}].text`, 300), ...(handoff ? { handoff } : {}) };
  });
  const handoff = optional(input.handoff, (v) => line(v, 'handoff', 200));
  const key = optional(input.key, (v) => line(v, 'key', 100));
  const every = optional(input.every, (v) => line(v, 'every', 10).toLowerCase());
  if (every) everyMs(every);
  return {
    name: line(input.name, 'name', 60),
    subject: line(input.subject, 'subject', 200),
    body: body.replace(/\r\n?/g, '\n'),
    ...(handoff ? { handoff } : {}),
    ...(status ? { status: status as ReportStatus } : {}),
    numbers,
    actions,
    ...(key ? { key } : {}),
    ...(every ? { every } : {}),
    mail: mail !== false,
  };
}

/** "1 234", "1,234", "4,2 %", "87 €" → the number and what follows it. Undefined for "05:00", "3/12", "none". */
export function numeric(value: string): { n: number; unit: string } | undefined {
  const m = /^([-+−]?)(\d[\d.,]*)(\D*)$/.exec(value.replace(/[\s\u00a0\u202f]/g, ''));
  if (!m || /[:/–-]/.test(m[3])) return undefined;
  const digits = m[2].replace(/[.,]$/, '');
  // Groups of three after a comma are thousands ("1,234"); a single other comma is a decimal one ("4,2").
  const plain = /^\d{1,3}(,\d{3})+(\.\d+)?$/.test(digits) ? digits.replaceAll(',', '') : digits.replace(',', '.');
  const n = Number(plain);
  if (Number.isNaN(n)) return undefined;
  return { n: m[1] === '-' || m[1] === '−' ? -n : n, unit: m[3] };
}

const deltaText = (d: number) => (d > 0 ? `+${d}` : `−${Math.abs(d)}`);

/** The text of the mail copy: numbers and actions first, then the report. */
function mailText(report: Pick<Report, 'body' | 'actions'>, numbers: NumberView[]): string {
  const parts = [
    numbers.map((n) => `${n.label}: ${n.value}${n.delta ? ` (${deltaText(n.delta)})` : ''}`).join('\n'),
    report.actions.length ? `To do:\n${report.actions.map((a, i) => `${i + 1}. ${a.text}`).join('\n')}` : '',
  ].filter(Boolean);
  return [...parts, report.body].join('\n\n');
}

/** The raw message: from the job, to the mailbox itself, plain text only (what it quotes from the web stays text). */
export async function buildReport(mailbox: MailboxConfig, report: Pick<Report, 'name' | 'subject' | 'body' | 'actions' | 'messageId'>, numbers: NumberView[], date: Date): Promise<Buffer> {
  const slug = report.name.normalize('NFD').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'job';
  // "report-" first: a job called "Alerts" would otherwise count as a no-reply sender.
  return new MailComposer({
    from: { name: report.name, address: `report-${slug}@${REPORT_DOMAIN}` },
    to: { name: mailbox.from.name, address: mailbox.from.address },
    subject: report.subject,
    text: mailText(report, numbers),
    messageId: report.messageId,
    date,
  })
    .compile()
    .build();
}

/** "R12", "r12" or "12". */
export const parseReportId = (ref: unknown): number => {
  const m = /^r?(\d{1,9})$/i.exec(String(ref ?? '').trim());
  if (!m) throw new ValidationError(`Invalid report id "${String(ref)}" (e.g. R12)`);
  return Number(m[1]);
};

export class Reports {
  private items = new Map<number, Report>();
  private byMessage = new Map<string, Report>();
  /** Reports from before they were kept here: only which message is one. */
  private legacy: Record<string, ReportInfo> = {};
  private nextId = 1;
  private readonly dir: string;
  private readonly auditFile: string;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'reports');
    this.auditFile = path.join(dataDir, 'audit.jsonl');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    try {
      this.legacy = (JSON.parse(fs.readFileSync(path.join(dataDir, 'reports.json'), 'utf8')) as { reports?: Record<string, ReportInfo> }).reports ?? {};
    } catch {
      // none
    }
    for (const file of fs.readdirSync(this.dir)) {
      // An unreadable one keeps its number: the next report must not overwrite it.
      const number = Number(/^(\d+)\.json$/.exec(file)?.[1]);
      if (!number) continue;
      this.nextId = Math.max(this.nextId, number + 1);
      try {
        const r = JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf8')) as Report;
        // Mailordomo stopped while storing the copy: nobody knows whether it arrived, so it isn't repeated.
        if (r.mail.status === 'pending') r.mail = { ...r.mail, status: 'failed', error: 'Mailordomo stopped while the copy was being stored; it may be in the inbox' };
        this.items.set(r.id, r);
        this.byMessage.set(r.messageId, r);
      } catch (err) {
        console.error(`Skipping unreadable report file ${file}:`, err);
      }
    }
  }

  /** Newest first. */
  all(): Report[] {
    return [...this.items.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id);
  }

  get(id: number): Report | undefined {
    return this.items.get(id);
  }

  /** By "R12" or Message-ID. */
  find(ref: string): Report | undefined {
    const id = ref.trim();
    return /^r\d+$/i.test(id) ? this.items.get(parseReportId(id)) : this.byMessage.get(id);
  }

  info(messageId: string | undefined): ReportInfo | undefined {
    if (!messageId) return undefined;
    const r = this.byMessage.get(messageId);
    if (r) return { id: r.id, name: r.name, ...(r.handoff ? { handoff: r.handoff } : {}), at: r.createdAt };
    return Object.hasOwn(this.legacy, messageId) ? this.legacy[messageId] : undefined;
  }

  /** The job's report of the same run, if it's here already. */
  twin(profile: string, input: Pick<ReportInput, 'name' | 'key'>): Report | undefined {
    return input.key ? this.all().find((r) => r.profile === profile && r.name === input.name && r.key === input.key) : undefined;
  }

  /** Kept on disk before anything else happens with it, so whatever goes wrong with the mail copy, it's in the tab. */
  create(input: ReportInput, profile: string, mailbox: string | undefined, at = new Date()): Report {
    const { mail, ...fields } = input;
    const r: Report = {
      id: this.nextId++,
      profile,
      ...fields,
      messageId: `<${randomUUID()}@${REPORT_DOMAIN}>`,
      mail: mail && mailbox ? { status: 'pending', mailbox } : { status: 'off' },
      createdAt: at.toISOString(),
    };
    this.items.set(r.id, r);
    this.byMessage.set(r.messageId, r);
    this.record(r, 'report', `${r.name}: ${r.subject}`);
    return r;
  }

  mailed(r: Report, error?: string) {
    r.mail = { ...r.mail, status: error ? 'failed' : 'ok', ...(error ? { error } : {}) };
    this.record(r, error ? 'report-mail-failed' : 'report-mailed', error ?? r.mail.mailbox);
  }

  /** Opened in the UI, or read in the mail app. */
  seen(r: Report, seen = true) {
    if (!!r.seenAt === seen) return;
    r.seenAt = seen ? new Date().toISOString() : undefined;
    this.record(r, seen ? 'report-seen' : 'report-unseen');
  }

  /** Ticks an action (1-based) off, or opens it again. */
  tick(r: Report, n: number, done: boolean) {
    const action = Number.isInteger(n) ? r.actions[n - 1] : undefined;
    if (!action) throw new ValidationError(`R${r.id} has no action ${n} (it has ${r.actions.length})`);
    if (!!action.doneAt === done) return;
    action.doneAt = done ? new Date().toISOString() : undefined;
    this.record(r, done ? 'report-action-done' : 'report-action-open', `${n}. ${action.text}`);
  }

  /**
   * "Done" on reports, or its undo. The job's earlier runs that were only waiting in its history go along;
   * returns every report that changed.
   */
  handle(list: Report[], handled: boolean): Report[] {
    const all = this.all();
    const earlier = handled ? all.filter((r) => this.isEarlier(r, all) && list.some((x) => sameJob(x, r) && x.createdAt > r.createdAt)) : [];
    const changed = [...new Set([...list, ...earlier])].filter((r) => !!r.handledAt !== handled);
    for (const r of changed) {
      r.handledAt = handled ? new Date().toISOString() : undefined;
      if (handled) r.seenAt ??= r.handledAt;
      this.record(r, handled ? 'report-done' : 'report-reopened');
    }
    return changed;
  }

  /** The mail copy went to the archive folder, or came back. */
  archived(r: Report, archived: boolean) {
    if (!!r.mail.archived === archived) return;
    r.mail = { ...r.mail, archived };
    this.record(r, archived ? 'report-mail-archived' : 'report-mail-unarchived');
  }

  /** The job isn't expected any more (it was removed). */
  stopExpecting(r: Report) {
    for (const x of this.all().filter((o) => sameJob(o, r) && o.every)) {
      x.every = undefined;
      this.record(x, 'report-not-expected');
    }
  }

  private isLatest = (r: Report, all: Report[]) => all.find((x) => sameJob(x, r)) === r;

  private isEarlier(r: Report, all: Report[]): boolean {
    return !r.handledAt && !!r.seenAt && !r.actions.some((a) => !a.doneAt) && !this.isLatest(r, all);
  }

  /** Since when the job's next report is overdue: its interval and a quarter of it (a Mac that slept starts jobs late). */
  private missedSince(r: Report, all: Report[], now: number): string | undefined {
    if (!r.every || !this.isLatest(r, all)) return undefined;
    const due = Date.parse(r.createdAt) + Math.max(everyMs(r.every) * 1.25, everyMs(r.every) + 60 * MINUTE);
    return due < now ? new Date(Date.parse(r.createdAt) + everyMs(r.every)).toISOString() : undefined;
  }

  private overdue = new Set<number>();

  /** Jobs that are newly overdue. Only at the second look: right after the Mac wakes up, launchd still starts the missed ones. */
  newlyMissed(now = Date.now()): Report[] {
    const all = this.all();
    const missing = all.filter((r) => !r.missedAt && this.missedSince(r, all, now));
    const told = missing.filter((r) => this.overdue.has(r.id));
    this.overdue = new Set(missing.map((r) => r.id));
    for (const r of told) {
      r.missedAt = new Date(now).toISOString();
      this.record(r, 'report-missed', `${r.name}: no report since`);
    }
    return told;
  }

  /** The numbers with what they were in the job's run before, and the last runs. */
  numbers(r: Report, all = this.all()): NumberView[] {
    if (!r.numbers.length) return [];
    const runs = all.filter((x) => sameJob(x, r) && (x.createdAt < r.createdAt || (x.createdAt === r.createdAt && x.id <= r.id)));
    const before = runs[1];
    return r.numbers.map((n) => {
      const value = numeric(n.value);
      const previous = before?.numbers.find((x) => x.label === n.label)?.value;
      const was = previous === undefined ? undefined : numeric(previous);
      const trend = runs
        .slice(0, TREND_RUNS)
        .flatMap((x) => {
          const v = numeric(x.numbers.find((y) => y.label === n.label)?.value ?? '');
          return value && v?.unit === value.unit ? [{ value: v.n, at: x.createdAt }] : [];
        })
        .reverse();
      return {
        ...n,
        ...(previous === undefined ? {} : { previous }),
        ...(value && was?.unit === value.unit ? { delta: Number((value.n - was.n).toPrecision(12)) } : {}),
        ...(trend.length >= 3 ? { trend } : {}),
      };
    });
  }

  view(r: Report, all = this.all(), now = Date.now()): ReportView {
    const { body, ...rest } = r;
    const missed = this.missedSince(r, all, now);
    return {
      ...rest,
      numbers: this.numbers(r, all),
      snippet: body.replace(/\s+/g, ' ').trim().slice(0, 200),
      openActions: r.handledAt ? 0 : r.actions.filter((a) => !a.doneAt).length,
      earlier: this.isEarlier(r, all),
      ...(missed ? { missed: { since: missed } } : {}),
    };
  }

  private record(r: Report, type: string, detail?: string) {
    const file = path.join(this.dir, `${String(r.id).padStart(6, '0')}.json`);
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(r, null, 2), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
    fs.appendFileSync(this.auditFile, JSON.stringify({ at: new Date().toISOString(), type, report: r.id, ...(detail ? { detail } : {}) }) + '\n');
    emitChange();
  }
}

const sameJob = (a: Pick<Report, 'profile' | 'name'>, b: Pick<Report, 'profile' | 'name'>) => a.profile === b.profile && a.name === b.name;
