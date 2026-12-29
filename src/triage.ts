// Inbox triage: how soon each "needs reply" message should be answered. After every inbox poll, the
// messages without a verdict are classified in the background (classify.ts: Haiku first; code decides
// when Sonnet takes a second look), once per Message-ID. Verdicts, the owner's overrides and snoozes live in
// data/triage.json. A verdict only sorts the Inbox, labels it and drives reminders: it never changes a
// message or a mail. See docs/decisions.md, "Inbox triage".
import fs from 'node:fs';
import path from 'node:path';
import { config, findProfile } from './config.ts';
import { CATEGORIES, ClaudeError, classify, cleanText, deadlineTime, InvalidVerdict, PRIORITIES, type Category, type ClassifyInput, type Hint, type Priority, type Verdict } from './classify.ts';
import { emitChange } from './events.ts';
import type { InboxItem } from './inbox.ts';
import { bareOf, getMessage, stripQuoted, type ScannedMessage } from './mailbox.ts';
import { notify } from './notify.ts';

export interface StoredVerdict extends Verdict {
  /** The model whose verdict this is (after an escalation: the second one). */
  model: string;
  at: string;
  /** The first model's opinion, when a second one decided. */
  first?: Hint & { why: string };
  /** Why it went to the second model. */
  escalated?: string[];
  /** The second model was asked but failed: this is the first model's verdict, unchecked. */
  notVerified?: boolean;
  /** A calendar invitation is attached (found by code, not the model). */
  calendar?: boolean;
}

interface Entry {
  verdict?: StoredVerdict;
  /** The owner's choice in the UI; wins over the verdict and is never overwritten. */
  override?: { priority: Priority; at: string };
  /** No reminders about it until then. */
  snoozedUntil?: string;
  /** The "new urgent mail" notification went out for it. */
  notified?: boolean;
}

interface TriageFile {
  entries: Record<string, Entry>;
  lastReminderAt?: string;
}

export type TriageStatus = 'queued' | 'running' | 'escalating' | 'done' | 'failed' | 'skipped';

/** What the Inbox shows for a message. */
export interface TriageView {
  status: TriageStatus;
  /** Effective priority: the owner's override, else the verdict raised by a close deadline. */
  priority?: Priority;
  /** The verdict's own priority, before the deadline and before the owner's override. */
  modelPriority?: Priority;
  category?: Category | 'system';
  deadline?: string | null;
  why?: string;
  /** "haiku", "sonnet", "owner" (the owner's override) or "code". */
  by?: string;
  first?: StoredVerdict['first'];
  escalated?: string[];
  notVerified?: boolean;
  suspicious?: boolean;
  unsure?: string | null;
  confidence?: string;
  calendar?: boolean;
  overridden?: boolean;
  snoozedUntil?: string;
  at?: string;
  /** For "failed"/"skipped": why. */
  error?: string;
}

export interface TriageOverview {
  enabled: boolean;
  running: boolean;
  /** Messages waiting for a verdict in this pass, and how many of them are done. */
  progress?: { done: number; total: number };
  queued: number;
  failed: number;
  /** The CLI is backing off after an error until then. */
  pausedUntil?: string;
  lastError?: string;
  model: string;
  escalateModel: string;
  /** How many stored verdicts went to the second model (to judge whether the first one is worth it). */
  escalation: { escalated: number; total: number };
  urgent: number;
  high: number;
}

const RANK: Record<Priority, number> = { urgent: 3, high: 2, normal: 1, low: 0 };
/** Categories that can make a message urgent; anything else ("it says URGENT") can't on its own. */
const CONCRETE: Category[] = ['meeting', 'deadline', 'offer', 'bug', 'payment'];
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const TEXT_BUDGET = { first: 3_000, second: 8_000 };
/** Messages whose answer was invalid this many times are left alone until a restart. */
const MAX_INVALID = 3;

export const CATEGORY_LABEL: Record<Category | 'system', string> = {
  meeting: 'Meeting', deadline: 'Deadline', offer: 'Offer', bug: 'Bug report', payment: 'Payment', partnership: 'Partnership',
  question: 'Question', feature: 'Feature request', data: 'Data', thanks: 'Thanks', other: 'Other', system: 'Delivery failure',
};

const isCalendar = (m: ScannedMessage) => m.attachments.some((a) => /calendar/i.test(a.type) || /\.ics$/i.test(a.filename));
const isBounce = (from?: string) => !!from && /^(mailer-daemon|postmaster)([+.@-]|$)/i.test(bareOf(from));
const shortName = (from?: string) => cleanText((from ?? '?').replace(/<[^>]*>/, '').replace(/"/g, '').trim() || from, 40) || '?';

const LOCAL_PARTS = new Intl.DateTimeFormat('en-GB', { timeZone: config.owner.timezone, hour: 'numeric', weekday: 'short', hourCycle: 'h23' });

/** A profile with `triage: false` keeps its mail away from the model. */
const triaged = (item: Pick<InboxItem, 'profile' | 'report'>) => !item.report && findProfile(item.profile)?.triage !== false;

/** Reminders only within TRIAGE_HOURS (owner.timezone), and on weekends only with TRIAGE_WEEKENDS. */
export function inWorkingHours(at = new Date()): boolean {
  const parts = Object.fromEntries(LOCAL_PARTS.formatToParts(at).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour);
  if (!config.triage.weekends && (parts.weekday === 'Sat' || parts.weekday === 'Sun')) return false;
  return hour >= config.triage.hours.from && hour < config.triage.hours.to;
}

/** The verdict's priority, one step higher when its deadline is within 48 hours (never to urgent when suspicious). */
function withDeadline(v: StoredVerdict, now = Date.now()): Priority {
  if (!v.deadline) return v.priority;
  const at = deadlineTime(v.deadline);
  if (Number.isNaN(at) || at - now > 48 * HOUR || now - at > DAY) return v.priority;
  const raised = PRIORITIES[Math.max(0, PRIORITIES.indexOf(v.priority) - 1)];
  return raised === 'urgent' && v.suspicious ? v.priority : raised;
}

export class Triage {
  private data: TriageFile = { entries: {} };
  private readonly file = path.join(config.dataDir, 'triage.json');
  /** Messages in the current pass and where they are. */
  private live = new Map<string, TriageStatus>();
  private invalid = new Map<string, { count: number; error: string }>();
  private running = false;
  private again = false;
  private pass?: { done: number; total: number };
  private pausedUntil = 0;
  private failures = 0;
  private lastError?: string;
  private timer?: NodeJS.Timeout;
  private urgentBatch: string[] = [];
  private urgentTimer?: NodeJS.Timeout;
  private readonly items: () => InboxItem[];
  private readonly polling: () => boolean;
  private readonly noteOf: (address: string) => string | undefined;

  constructor(opts: { items: () => InboxItem[]; polling: () => boolean; noteOf: (address: string) => string | undefined }) {
    this.items = opts.items;
    this.polling = opts.polling;
    this.noteOf = opts.noteOf;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<TriageFile>;
      this.data = { entries: raw.entries ?? {}, lastReminderAt: raw.lastReminderAt };
    } catch {
      // nothing triaged yet
    }
  }

  start() {
    if (!config.triage.enabled) return;
    // Reminders are checked every 5 minutes; the 2-hour spacing survives restarts (lastReminderAt is stored).
    this.timer = setInterval(() => this.remind(), 5 * 60_000);
  }

  stop() {
    clearInterval(this.timer);
  }

  private save() {
    // Keep the file small: entries of messages no longer in the inbox go after 30 days.
    const present = new Set(this.items().map((i) => i.messageId));
    const cutoff = Date.now() - 30 * DAY;
    for (const [id, e] of Object.entries(this.data.entries)) {
      const at = Date.parse(e.verdict?.at ?? e.override?.at ?? '') || 0;
      if (!present.has(id) && at < cutoff) delete this.data.entries[id];
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
  }

  /** Which "needs reply" messages still want a verdict (newest first). */
  private wanted(): InboxItem[] {
    const oldest = Date.now() - config.triage.maxAgeDays * DAY;
    return this.items().filter((i) => i.state === 'needs-reply' && !!i.messageId && triaged(i) && !this.data.entries[i.messageId]?.verdict
      && (this.invalid.get(i.messageId)?.count ?? 0) < MAX_INVALID && (!i.date || Date.parse(i.date) >= oldest));
  }

  /** After each inbox poll: classify what's new. Runs in the background; a second call during a run queues one more pass. */
  schedule() {
    if (!config.triage.enabled) return;
    if (this.running) {
      this.again = true;
      return;
    }
    void this.runPasses();
  }

  private async runPasses() {
    this.running = true;
    try {
      do {
        this.again = false;
        await this.runPass();
      } while (this.again && Date.now() >= this.pausedUntil);
    } catch (err) {
      console.error('Triage:', err);
    } finally {
      this.running = false;
      this.pass = undefined;
      this.live.clear();
      emitChange();
    }
  }

  private async runPass() {
    if (Date.now() < this.pausedUntil) return;
    const todo = this.wanted();
    if (!todo.length) return;
    // Background work on the mailboxes waits for a running poll (reading bodies needs the connection).
    for (let i = 0; i < 60 && this.polling(); i++) await new Promise((r) => setTimeout(r, 1_000));
    this.pass = { done: 0, total: todo.length };
    for (const i of todo) this.live.set(i.messageId!, 'queued');
    emitChange();
    let next = 0;
    const worker = async () => {
      while (next < todo.length && Date.now() >= this.pausedUntil) {
        const item = todo[next++];
        await this.triageOne(item);
        this.pass!.done++;
        emitChange();
      }
    };
    await Promise.all(Array.from({ length: Math.min(config.triage.concurrency, todo.length) }, worker));
    // Whatever the backoff stopped is retried at a later poll.
    for (const [id, s] of this.live) if (s === 'queued') this.live.delete(id);
  }

  private async triageOne(item: InboxItem) {
    const id = item.messageId!;
    this.live.set(id, 'running');
    emitChange();
    try {
      const verdict = await this.decide(item);
      // The owner may have overridden it meanwhile; the override stays, the verdict is stored beside it.
      const entry = (this.data.entries[id] ??= {});
      entry.verdict = verdict;
      this.save();
      this.live.set(id, 'done');
      this.failures = 0;
      this.lastError = undefined;
      this.invalid.delete(id);
      if (this.effective(entry) === 'urgent') this.urgentArrived(id);
    } catch (err) {
      this.live.set(id, 'failed');
      if (err instanceof ClaudeError) {
        // Trouble with the CLI itself (login, limits): every message would fail, so back off. 5 min, 15, 45, … 6 h.
        this.failures++;
        this.pausedUntil = Date.now() + Math.min(6 * HOUR, 5 * 60_000 * 3 ** (this.failures - 1));
        this.lastError = err.message;
        console.warn(`Triage paused until ${new Date(this.pausedUntil).toLocaleTimeString()}: ${err.message}`);
      } else {
        // This message only (an invalid answer, or it can't be read now). Not logged with its content.
        const prev = this.invalid.get(id)?.count ?? 0;
        const msg = err instanceof InvalidVerdict ? `invalid answer: ${err.message}` : (err as Error).message;
        this.invalid.set(id, { count: prev + 1, error: msg });
        console.warn(`Triage of ${item.ref} failed (${prev + 1}/${MAX_INVALID}): ${msg}`);
      }
    }
  }

  /** The model's verdict, a second opinion when code says so, then the rules that don't trust the model. */
  private async decide(item: InboxItem): Promise<StoredVerdict> {
    const message = await getMessage(item.messageId!);
    const calendar = isCalendar(item);
    const sender = item.author ?? item.from;
    const vip = !!sender && /\bVIP\b/i.test(this.noteOf(bareOf(sender)) ?? '');
    const context: string[] = [];
    if (calendar) context.push('A calendar invitation is attached.');
    if (vip) context.push(`${config.owner.name}'s note marks this sender as VIP (an important partner).`);
    const previous = this.previousInConversation(item);
    if (previous) context.push(`The previous message in this conversation was rated ${previous.priority} (${previous.category}).`);
    const input = (budget: number): ClassifyInput => ({
      mailbox: item.mailbox,
      from: item.from,
      author: item.author,
      date: item.date,
      subject: item.subject,
      attachments: item.attachments.filter((a) => !a.inline).map((a) => ({ filename: a.filename, type: a.type })),
      text: textFor(message.text, budget),
      context,
      profile: item.profile,
    });

    const firstModel = config.triage.model;
    let verdict: StoredVerdict = { ...(await classify(firstModel, input(TEXT_BUDGET.first))), model: firstModel, at: new Date().toISOString() };
    const reasons = this.escalationReasons(verdict, { vip, truncated: message.text.length > TEXT_BUDGET.first });
    const second = config.triage.escalateModel;
    if (reasons.length && second && second !== firstModel) {
      this.live.set(item.messageId!, 'escalating');
      emitChange();
      const hint: Hint = { model: firstModel, priority: verdict.priority, category: verdict.category, confidence: verdict.confidence, unsure: verdict.unsure };
      try {
        const final = await classify(second, input(TEXT_BUDGET.second), hint);
        verdict = { ...final, model: second, at: new Date().toISOString(), first: { ...hint, why: verdict.why }, escalated: reasons };
      } catch (err) {
        // Keep the first verdict, marked unchecked; a CLI problem still pauses triage for the next ones.
        verdict = { ...verdict, escalated: reasons, notVerified: true };
        if (err instanceof ClaudeError) {
          this.lastError = err.message;
          console.warn(`Triage: second opinion failed: ${err.message}`);
        }
      }
    }
    return applyRules(verdict, calendar);
  }

  /** When the first verdict isn't good enough on its own. Decided here, never by the model or the mail. */
  private escalationReasons(v: Verdict, { vip, truncated }: { vip: boolean; truncated: boolean }): string[] {
    const reasons: string[] = [];
    if (v.confidence === 'low') reasons.push('low confidence');
    // A doubt it's still confident about (Haiku notes small ones too) isn't worth a second call.
    if (v.unsure && v.confidence !== 'high') reasons.push('unsure');
    // An urgent verdict starts reminders, so it's checked before it bothers the owner.
    if (v.priority === 'urgent') reasons.push('urgent');
    if (v.category === 'payment') reasons.push('payment');
    if (vip) reasons.push('VIP sender');
    // It only saw the start: worth a fuller read when that start already looks important.
    if (truncated && v.priority === 'high') reasons.push('long message');
    if (v.suspicious) reasons.push('suspicious');
    return reasons;
  }

  /** The verdict of an earlier message of the same conversation that's still in the inbox. */
  private previousInConversation(item: InboxItem): StoredVerdict | undefined {
    const ids = [item.inReplyTo, ...item.references].filter(Boolean) as string[];
    const all = this.items();
    for (const ref of item.earlier) {
      const m = all.find((x) => x.ref === ref);
      if (m?.messageId) ids.push(m.messageId);
    }
    for (const id of ids.reverse()) {
      const v = this.data.entries[id]?.verdict;
      if (v) return v;
    }
    return undefined;
  }

  private effective(e: Entry): Priority | undefined {
    if (e.override) return e.override.priority;
    return e.verdict ? withDeadline(e.verdict) : undefined;
  }

  /** What the Inbox shows; `undefined` for messages triage doesn't look at. */
  view(item: Pick<InboxItem, 'messageId' | 'state' | 'from' | 'date' | 'profile' | 'report'>): TriageView | undefined {
    if (!config.triage.enabled || !triaged(item)) return undefined;
    // A bounce is no reply mail, but a burst of them can mean the owner's mail isn't delivered.
    if (item.state === 'automated' && isBounce(item.from)) {
      return { status: 'done', priority: 'high', category: 'system', by: 'code', why: 'A message could not be delivered (bounce). Nothing to reply; check why.' };
    }
    if (!item.messageId) return undefined;
    const e = this.data.entries[item.messageId];
    const live = this.live.get(item.messageId);
    if (!e?.verdict && !e?.override) {
      if (item.state !== 'needs-reply') return undefined;
      if (live && live !== 'done') return { status: live, error: live === 'failed' ? this.invalid.get(item.messageId)?.error ?? this.lastError : undefined };
      const invalid = this.invalid.get(item.messageId);
      if (invalid && invalid.count >= MAX_INVALID) return { status: 'failed', error: invalid.error };
      if (item.date && Date.parse(item.date) < Date.now() - config.triage.maxAgeDays * DAY) return { status: 'skipped', error: `older than ${config.triage.maxAgeDays} days` };
      return { status: 'queued', error: Date.now() < this.pausedUntil ? this.lastError : undefined };
    }
    const v = e.verdict;
    return {
      status: 'done',
      priority: this.effective(e),
      modelPriority: v?.priority,
      category: v?.category,
      deadline: v?.deadline,
      why: v?.why,
      by: e.override ? 'owner' : v?.model,
      first: v?.first,
      escalated: v?.escalated,
      notVerified: v?.notVerified,
      suspicious: v?.suspicious,
      unsure: v?.unsure,
      confidence: v?.confidence,
      calendar: v?.calendar,
      overridden: !!e.override,
      snoozedUntil: e.snoozedUntil && Date.parse(e.snoozedUntil) > Date.now() ? e.snoozedUntil : undefined,
      at: v?.at ?? e.override?.at,
    };
  }

  /** The owner's priority for a message (`null`: back to the model's verdict). */
  setOverride(messageId: string, priority: Priority | null) {
    const entry = (this.data.entries[messageId] ??= {});
    if (priority) entry.override = { priority, at: new Date().toISOString() };
    else delete entry.override;
    this.save();
    emitChange();
  }

  /** No reminders about this message until `until` (`null`: remind again). */
  snooze(messageId: string, until: Date | null) {
    const entry = (this.data.entries[messageId] ??= {});
    if (until) entry.snoozedUntil = until.toISOString();
    else delete entry.snoozedUntil;
    this.save();
    emitChange();
  }

  /** Classify this message again (e.g. after the owner cleared a wrong verdict). */
  retriage(messageId: string) {
    const entry = this.data.entries[messageId];
    if (entry) delete entry.verdict;
    this.invalid.delete(messageId);
    this.pausedUntil = 0;
    this.save();
    this.schedule();
  }

  /** Waiting urgent/high messages that reminders are about. */
  private waiting(): { item: InboxItem; priority: Priority; entry: Entry }[] {
    const now = Date.now();
    return this.items().flatMap((item) => {
      const entry = item.messageId ? this.data.entries[item.messageId] : undefined;
      const priority = entry && this.effective(entry);
      if (item.state !== 'needs-reply' || !entry || !priority || RANK[priority] < RANK.high) return [];
      if (entry.snoozedUntil && Date.parse(entry.snoozedUntil) > now) return [];
      return [{ item, priority, entry }];
    }).sort((a, b) => RANK[b.priority] - RANK[a.priority]);
  }

  /** A new urgent message: notified right away within working hours (a burst becomes one notification). */
  private urgentArrived(messageId: string) {
    const entry = this.data.entries[messageId];
    if (!entry || entry.notified || !inWorkingHours()) return;
    entry.notified = true;
    this.save();
    this.urgentBatch.push(messageId);
    clearTimeout(this.urgentTimer);
    this.urgentTimer = setTimeout(() => {
      const ids = this.urgentBatch;
      this.urgentBatch = [];
      const items = ids.flatMap((id) => this.items().find((i) => i.messageId === id && i.state === 'needs-reply') ?? []);
      if (!items.length) return;
      // Built from the sender, subject and category only, never from the model's text.
      const line = (i: InboxItem) => `${CATEGORY_LABEL[this.data.entries[i.messageId!]?.verdict?.category ?? 'other']} from ${shortName(i.author ?? i.from)}`;
      if (items.length === 1) notify(`${line(items[0])}: ${cleanText(items[0].subject, 80)}`, { title: 'Mailordomo — urgent mail', hash: `i/${encodeURIComponent(items[0].messageId!)}` });
      else notify(`${items.length} urgent: ${items.map(line).join('; ')}`, { title: 'Mailordomo — urgent mail', hash: 'inbox' });
    }, 5_000);
  }

  /** Every TRIAGE_REMIND_HOURS within working hours, one notification while urgent/high mail waits. */
  private remind() {
    if (!config.triage.remindHours || !inWorkingHours()) return;
    const last = Date.parse(this.data.lastReminderAt ?? '') || 0;
    if (Date.now() - last < config.triage.remindHours * HOUR - 60_000) return;
    const waiting = this.waiting();
    if (!waiting.length) return;
    this.data.lastReminderAt = new Date().toISOString();
    this.save();
    const urgent = waiting.filter((w) => w.priority === 'urgent').length;
    const counts = [urgent && `${urgent} urgent`, waiting.length - urgent && `${waiting.length - urgent} high`].filter(Boolean).join(', ');
    const line = (w: (typeof waiting)[number]) => `${CATEGORY_LABEL[w.entry.verdict?.category ?? 'other']} from ${shortName(w.item.author ?? w.item.from)}`;
    const shown = waiting.slice(0, 3).map(line).join('; ');
    notify(`${counts} waiting: ${shown}${waiting.length > 3 ? `; +${waiting.length - 3} more` : ''}`, { title: 'Mailordomo — waiting for your reply', hash: 'inbox' });
  }

  overview(): TriageOverview {
    const items = this.items();
    const views = items.map((i) => this.view(i)).filter((v): v is TriageView => !!v);
    const stored = Object.values(this.data.entries).flatMap((e) => (e.verdict ? [e.verdict] : []));
    return {
      enabled: config.triage.enabled,
      running: this.running,
      progress: this.pass,
      queued: views.filter((v) => v.status === 'queued').length,
      failed: views.filter((v) => v.status === 'failed').length,
      pausedUntil: Date.now() < this.pausedUntil ? new Date(this.pausedUntil).toISOString() : undefined,
      lastError: this.lastError,
      model: config.triage.model,
      escalateModel: config.triage.escalateModel,
      escalation: { escalated: stored.filter((v) => v.first).length, total: stored.length },
      urgent: items.filter((i, n) => i.state === 'needs-reply' && views[n]?.priority === 'urgent').length,
      high: items.filter((i, n) => i.state === 'needs-reply' && views[n]?.priority === 'high').length,
    };
  }
}

/** Rules code applies whatever the model said (it can be fooled; these can't). */
function applyRules(v: StoredVerdict, calendar: boolean): StoredVerdict {
  const out = { ...v, calendar: calendar || undefined };
  // A calendar invitation needs an accept/decline: urgent, unless the mail looks like it's playing games.
  if (calendar && !v.suspicious) {
    out.priority = 'urgent';
    out.category = 'meeting';
  }
  // "URGENT!!!" alone doesn't make anything urgent: it needs a concrete reason or a date.
  if (out.priority === 'urgent' && !calendar && !CONCRETE.includes(out.category) && !out.deadline) out.priority = 'high';
  // Never urgent on the word of a mail that tries to instruct the model.
  if (out.suspicious && out.priority === 'urgent') out.priority = 'high';
  if (!CATEGORIES.includes(out.category)) out.category = 'other';
  return out;
}

/**
 * The text the model gets: the new part of the message; for a short reply ("Thursday works?") the quoted
 * conversation too, so it has context. Cut to `budget` characters.
 */
function textFor(full: string, budget: number): string {
  const fresh = stripQuoted(full).trim();
  const text = fresh.length < 300 ? full.trim() : fresh;
  return text.length > budget ? `${text.slice(0, budget)}\n[… cut, ${text.length - budget} more characters]` : text;
}
