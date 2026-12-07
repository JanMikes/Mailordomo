import fs from 'node:fs';
import path from 'node:path';
import { canSend, cantSendReason, config, findMailbox, mailboxOf, primaryMailbox, type MailboxConfig } from './config.ts';
import { buildMessage, envelopeFor, newMessageId } from './compose.ts';
import { sendFromProblem } from './profiles.ts';
import { emitChange } from './events.ts';
import { appendToSent, ConnectError, findInSent, markAnswered } from './mailbox.ts';
import { notify } from './notify.ts';
import type { Mail, Store } from './store.ts';
import { inspectResponse, sendRaw, SendError } from './transport.ts';

interface PersistedState {
  paused: boolean;
  pauseReason?: string;
  /** Mailboxes paused on their own (an SMTP problem with one account), by id. */
  mailboxes?: Record<string, { pauseReason: string }>;
}

export interface MailboxQueueStatus {
  id: string;
  /** This mailbox's sending is paused (the rest goes on). */
  paused: boolean;
  pauseReason?: string;
  /** It can't send at all (not set up); its queued mails wait. */
  blocked?: string;
  queued: number;
}

export interface QueueStatus {
  state: 'paused' | 'sending' | 'waiting' | 'idle';
  paused: boolean;
  pauseReason?: string;
  currentId?: number;
  nextSendAt?: string;
  queued: number;
  /** Queued mails that wait for a paused or blocked mailbox. */
  held: number;
  mailboxes: MailboxQueueStatus[];
  dryRun: boolean;
}

const randomDelayMs = ({ min, max } = { min: config.queue.delayMinSeconds, max: config.queue.delayMaxSeconds }) =>
  Math.round((min + Math.random() * (max - min)) * 1000);

// When the steps after sending that failed are tried again (minutes after the previous try).
const AFTER_SEND_RETRY_MINUTES = [1, 5, 15];

/**
 * Single in-process sender for all mailboxes. Mails go out one at a time in approval order, with a
 * random pause between sends. Anything unexpected from a mailbox's SMTP server pauses that mailbox
 * for a human to look at; the others keep sending. Pausing the queue (the UI's button, an internal
 * error) stops everything.
 */
export class Queue {
  private state: PersistedState = { paused: false };
  private readonly stateFile = path.join(config.dataDir, 'queue.json');
  private currentId?: number;
  /** No send at all before this (the global gap after every send). */
  private nextSendAt = 0;
  /** No send from a mailbox before this (its own gap, MAILBOX_<ID>_QUEUE_DELAY_MIN/MAX), by id. */
  private mailboxNextAt = new Map<string, number>();
  /** Per mailbox id. */
  private consecutiveTransientFailures = new Map<string, number>();
  private timer?: NodeJS.Timeout;
  /** The next try of a sent mail's failed after-send steps, by mail id. */
  private afterSendTimers = new Map<number, NodeJS.Timeout>();
  private afterSendRunning = new Set<number>();

  private readonly store: Store;
  /** Called after a reply was sent and its original flagged (the inbox view re-polls). */
  onReplySent?: () => void;
  /** Archives a sent reply's conversation (the inbox view does it); returns how many messages moved. */
  archiveConversation?: (mail: Mail) => Promise<number>;
  /** Where a mailbox that files sent mail itself put the copy (undefined: not there yet). Replaceable in tests. */
  findSentCopy: (mailbox: MailboxConfig, messageId: string) => Promise<string | undefined> = findInSent;
  /** Called once SMTP accepted a mail (its follow-ups start). Errors are logged, never fatal. */
  onSent?: (mail: Mail) => void;

  constructor(store: Store) {
    this.store = store;
    try {
      this.state = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
    } catch {
      // first run
    }
    this.recover();
  }

  start() {
    this.timer = setInterval(() => void this.tick(), 500);
  }

  stop() {
    clearInterval(this.timer);
    for (const timer of this.afterSendTimers.values()) clearTimeout(timer);
    this.afterSendTimers.clear();
  }

  status(): QueueStatus {
    const queuedMails = this.store.all().filter((m) => m.status === 'queued');
    const next = this.nextEligible(Number.POSITIVE_INFINITY);
    let nextSendAt: number | undefined;
    if (next) {
      nextSendAt = Math.max(this.nextSendAt, this.eligibleAt(next));
    }
    // Every configured mailbox, plus any no longer configured that still has queued mail.
    const ids = [...new Set([...config.mailboxes.map((m) => m.id), ...queuedMails.map((m) => mailboxOf(m).id)])];
    const mailboxes = ids.map((id): MailboxQueueStatus => {
      const mb = mailboxOf({ mailbox: id });
      const pause = this.state.mailboxes?.[id];
      return { id, paused: !!pause, pauseReason: pause?.pauseReason, blocked: cantSendReason(mb), queued: queuedMails.filter((m) => mailboxOf(m).id === id).length };
    });
    const held = queuedMails.filter((m) => !this.canSendFrom(mailboxOf(m)) || this.isHeld(m)).length;
    return {
      state: this.state.paused ? 'paused' : this.currentId !== undefined ? 'sending' : queuedMails.length ? 'waiting' : 'idle',
      paused: this.state.paused,
      pauseReason: this.state.pauseReason,
      currentId: this.currentId,
      nextSendAt: nextSendAt && !this.state.paused ? new Date(nextSendAt).toISOString() : undefined,
      queued: queuedMails.length,
      held,
      mailboxes,
      dryRun: config.dryRun,
    };
  }

  /** Pauses everything, or with `mailbox`, only that mailbox's sending. */
  pause(reason?: string, mailbox?: MailboxConfig) {
    if (mailbox) {
      this.state.mailboxes = { ...this.state.mailboxes, [mailbox.id]: { pauseReason: reason ?? 'Paused' } };
    } else {
      this.state = { ...this.state, paused: true, pauseReason: reason };
    }
    this.saveState();
    if (reason) {
      const label = mailbox && config.mailboxes.length > 1 ? ` (${mailbox.from.address})` : '';
      console.warn(`${mailbox ? `Mailbox ${mailbox.id}` : 'Queue'} paused: ${reason}`);
      notify(reason, { title: `Mailordomo — ${mailbox ? 'sending paused' : 'queue paused'}${label}` });
    }
  }

  /** Resumes the queue, or with `mailbox`, that mailbox's sending. */
  resume(mailbox?: string) {
    if (mailbox) {
      const { [mailbox]: _resumed, ...rest } = this.state.mailboxes ?? {};
      this.state.mailboxes = rest;
      this.consecutiveTransientFailures.delete(mailbox);
    } else {
      this.state = { ...this.state, paused: false, pauseReason: undefined };
      this.consecutiveTransientFailures.clear();
    }
    this.saveState();
  }

  /** Re-attempts storing an already sent message in the Sent folder. */
  async retrySentFolder(mail: Mail) {
    const raw = this.store.readEml(mail.id);
    if (!raw || !mail.sentAt) throw new Error(`Mail #${mail.id} has no stored sent message`);
    // A server that files sent mail itself may have done it by now: look before storing a second copy.
    if (!mailboxOf(mail).imap.appendSent && (await this.checkServerCopy(mail))) return;
    await this.appendSent(mail, raw, new Date(mail.sentAt));
  }

  /**
   * For a mailbox whose server files sent mail itself: looks for the copy in its Sent folder. Found: `ok`.
   * Not found (or IMAP failed): stays `checking`, and afterSendDone tries again later. Returns whether found.
   */
  private async checkServerCopy(mail: Mail): Promise<boolean> {
    if (!mail.messageId) return false;
    try {
      const folder = await this.findSentCopy(mailboxOf(mail), mail.messageId);
      if (folder) {
        mail.sentFolder = { status: 'ok', folder, byServer: true };
        this.store.record(mail, 'sent-folder', `${folder} (filed by the server)`);
        return true;
      }
      if (mail.sentFolder?.status !== 'failed') mail.sentFolder = { status: 'checking', error: 'not in the Sent folder yet' };
    } catch (err) {
      if (mail.sentFolder?.status !== 'failed') mail.sentFolder = { status: 'checking', error: (err as Error).message };
    }
    this.store.record(mail, 'sent-folder-check', mail.sentFolder?.error);
    return false;
  }

  private canSendFrom(mailbox: MailboxConfig): boolean {
    return canSend(mailbox) && !this.state.mailboxes?.[mailbox.id];
  }

  private saveState() {
    fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2));
    emitChange();
  }

  private recover() {
    for (const mail of this.store.all()) {
      if (mail.status === 'sending') {
        // We cannot know whether the server accepted it before the process died.
        mail.status = 'failed';
        mail.lastError = 'Interrupted while sending — it may or may not have gone out. Check your Sent folder / the recipient before retrying.';
        this.store.record(mail, 'interrupted');
      }
      if (mail.status === 'sent' && mail.sentFolder?.status === 'pending') {
        void this.retrySentFolder(mail).catch(() => undefined);
      }
      if (mail.status === 'sent' && mail.sentFolder?.status === 'checking' && !mail.afterSend?.retryAt) {
        this.scheduleAfterSend(mail, Date.now() + 30_000);
      }
      if (mail.status === 'sent' && mail.afterSend?.retryAt) {
        this.scheduleAfterSend(mail, Math.max(Date.parse(mail.afterSend.retryAt), Date.now() + 30_000));
      }
    }
  }

  /** What failed after sending and can safely run again (the Sent copy only if it never reached the server). */
  private leftAfterSend(mail: Mail): { step: string; error?: string }[] {
    if (mail.status !== 'sent') return [];
    const left = [
      mail.sentFolder?.status === 'failed' && mail.sentFolder.retryable && { step: 'saving to Sent', error: mail.sentFolder.error },
      mail.sentFolder?.status === 'checking' && { step: 'finding the copy in Sent', error: mail.sentFolder.error ?? 'not there yet' },
      mail.reply && mail.answeredFlag?.status === 'failed' && { step: 'marking the original as answered', error: mail.answeredFlag.error },
      mail.reply && mail.archived?.status === 'failed' && { step: 'archiving the conversation', error: mail.archived.error },
    ];
    return left.filter((s) => !!s);
  }

  /** Runs the steps after sending that failed once more (the timer, or the owner's "Try again"). */
  async retryAfterSend(mail: Mail) {
    if (this.afterSendRunning.has(mail.id)) return;
    this.afterSendRunning.add(mail.id);
    try {
      clearTimeout(this.afterSendTimers.get(mail.id));
      this.afterSendTimers.delete(mail.id);
      if (mail.sentFolder?.status === 'failed' && mail.sentFolder.retryable) await this.retrySentFolder(mail);
      if (mail.sentFolder?.status === 'checking') await this.checkServerCopy(mail);
      if (mail.reply && mail.answeredFlag?.status === 'failed') await this.markAnswered(mail);
      if (mail.reply && mail.archived?.status === 'failed') await this.archive(mail);
      this.afterSendDone(mail, (mail.afterSend?.tries ?? 0) + 1);
    } finally {
      this.afterSendRunning.delete(mail.id);
    }
  }

  /**
   * After the steps that follow sending (`tries`: how many times they were tried again so far):
   * schedules another try of what failed, or once there are no tries left, tells the owner.
   */
  private afterSendDone(mail: Mail, tries: number) {
    const left = this.leftAfterSend(mail);
    const minutes = AFTER_SEND_RETRY_MINUTES[tries];
    if (left.length && minutes !== undefined) {
      const at = Date.now() + minutes * 60_000;
      mail.afterSend = { tries, retryAt: new Date(at).toISOString() };
      this.store.record(mail, 'after-send-retry', `${left.map((l) => l.step).join(', ')} failed — trying again in ${minutes} min`);
      this.scheduleAfterSend(mail, at);
      emitChange();
      return;
    }
    if (left.length && mail.sentFolder?.status === 'checking') {
      // Never stored by us automatically: the server may still file it, and a second copy would be a duplicate.
      mail.sentFolder = { status: 'failed', error: `the mail server did not file it in Sent (${mail.sentFolder.error ?? 'not found'}); "Save to Sent" stores our copy` };
      this.store.record(mail, 'sent-folder-failed', mail.sentFolder.error);
    }
    if (mail.afterSend) {
      mail.afterSend = { tries };
      this.store.record(mail, left.length ? 'after-send-gave-up' : 'after-send-done', left.map((l) => l.step).join(', ') || undefined);
      emitChange();
    }
    if (left.length) {
      notify(`#${mail.id} was sent, but ${left.map((l) => l.step).join(' and ')} failed${tries ? ` (tried ${tries + 1} times)` : ''}: ${left[0].error}`, { id: mail.id });
    }
  }

  private scheduleAfterSend(mail: Mail, at: number) {
    clearTimeout(this.afterSendTimers.get(mail.id));
    const timer = setTimeout(() => {
      this.afterSendTimers.delete(mail.id);
      const current = this.store.get(mail.id) ?? mail;
      void this.retryAfterSend(current).catch((err) => console.error(`Retrying the steps after sending #${mail.id}:`, err));
    }, Math.max(0, at - Date.now()));
    this.afterSendTimers.set(mail.id, timer);
  }

  private eligibleAt(mail: Mail): number {
    const approved = Date.parse(mail.approvedAt ?? mail.updatedAt) + config.queue.undoSeconds * 1000;
    const retry = mail.nextAttemptAt ? Date.parse(mail.nextAttemptAt) : 0;
    return Math.max(approved, retry, this.mailboxNextAt.get(mailboxOf(mail).id) ?? 0);
  }

  /**
   * Held since its last approval (send() found its profile doesn't send from its mailbox, recorded it and
   * paused the mailbox) and still in that state. It's skipped from then on, so once the owner resumes the
   * mailbox its other mails go out; it's never sent unless the problem goes away (config fixed, or the mail
   * edited and approved again).
   */
  private isHeld(mail: Mail): boolean {
    const since = mail.approvedAt ?? '';
    return mail.events.some((e) => e.type === 'held' && e.at >= since) && !!sendFromProblem(config, mail.profile, mailboxOf(mail).id);
  }

  private nextEligible(now = Date.now()): Mail | undefined {
    return this.store
      .all()
      .filter((m) => m.status === 'queued' && this.eligibleAt(m) <= now && this.canSendFrom(mailboxOf(m)) && !this.isHeld(m))
      .sort((a, b) => (a.approvedAt ?? '').localeCompare(b.approvedAt ?? '') || a.id - b.id)[0];
  }

  private async tick() {
    if (this.state.paused || this.currentId !== undefined || Date.now() < this.nextSendAt) return;
    const mail = this.nextEligible();
    if (!mail) return;
    this.currentId = mail.id;
    const mailbox = mailboxOf(mail);
    try {
      await this.send(mail);
    } catch (err) {
      console.error(`Unhandled error while sending #${mail.id}:`, err);
      this.pause(`Internal error while sending #${mail.id}: ${(err as Error).message}`);
    } finally {
      this.currentId = undefined;
      this.nextSendAt = Date.now() + randomDelayMs();
      // The mailbox's own spacing; other mailboxes only wait for the global gap above.
      this.mailboxNextAt.set(mailbox.id, Date.now() + randomDelayMs(mailbox.delaySeconds));
      emitChange();
    }
  }

  private async send(mail: Mail) {
    const mailbox = mailboxOf(mail);
    // Fail closed: a mail whose profile doesn't send from this mailbox (config changed since approval, a
    // hand-edited file) stays queued, and the mailbox pauses until a human looks. Covers retries too.
    const problem = sendFromProblem(config, mail.profile, mailbox.id);
    if (problem) {
      this.store.record(mail, 'held', problem);
      this.pause(`#${mail.id} held, not sent: ${problem}`, mailbox);
      return;
    }
    mail.status = 'sending';
    mail.attempts++;
    mail.messageId ??= newMessageId(mail);
    this.store.record(mail, 'sending', `attempt ${mail.attempts}`);

    const date = new Date();
    const envelope = envelopeFor(mail);
    let raw: Buffer;
    try {
      raw = await buildMessage(mail, { messageId: mail.messageId, date, keepBcc: false });
    } catch (err) {
      return this.fail(mail, `Could not build message: ${(err as Error).message}`, true);
    }

    try {
      const result = await sendRaw(mailbox, envelope, raw);
      this.consecutiveTransientFailures.delete(mailbox.id);
      const warnings = inspectResponse(result, envelope.to);
      mail.status = 'sent';
      mail.sentAt = date.toISOString();
      mail.smtp = { ...result, warnings };
      mail.lastError = undefined;
      mail.nextAttemptAt = undefined;
      mail.sentFolder = { status: mailbox.imap.appendSent ? 'pending' : 'checking' };
      this.store.record(mail, 'sent', [result.response, ...warnings].filter(Boolean).join(' | '));
      if (warnings.length) this.pause(`#${mail.id} was sent, but the server response looked off: ${warnings.join('; ')}`, mailbox);
      try {
        this.onSent?.(mail);
      } catch (err) {
        console.error(`After sending #${mail.id}:`, err);
      }
    } catch (err) {
      if (!(err instanceof SendError)) throw err;
      this.handleSendError(mail, err);
      return;
    }

    // The Sent-folder copy keeps Bcc so the history shows who was blind-copied.
    try {
      const copy = await buildMessage(mail, { messageId: mail.messageId, date, keepBcc: true });
      this.store.saveEml(mail.id, copy);
      if (mailbox.imap.appendSent) await this.appendSent(mail, copy, date);
      else await this.checkServerCopy(mail);
    } catch (err) {
      mail.sentFolder = { status: 'failed', error: (err as Error).message };
      this.store.record(mail, 'sent-folder-failed', (err as Error).message);
    }
    if (mail.reply) {
      await this.markAnswered(mail);
      if (mail.archive || mail.archiveSender) await this.archive(mail);
      if (!config.dryRun) this.onReplySent?.();
    }
    this.afterSendDone(mail, 0);
  }

  /**
   * Sets \Answered on the original so Mail shows the reply arrow, as when replying from Mail. That's
   * in the mailbox the original was read from, which may not be the one the reply was sent from.
   * Cosmetic: a failure is recorded on the mail but never pauses the queue.
   */
  private async markAnswered(mail: Mail) {
    if (!mail.reply || config.dryRun) return;
    try {
      const original = mail.reply.mailbox ? findMailbox(mail.reply.mailbox) : primaryMailbox();
      if (!original) throw new Error(`mailbox "${mail.reply.mailbox}" is no longer configured`);
      const folder = await markAnswered(original, mail.reply.messageId, mail.reply.folder);
      mail.answeredFlag = { status: 'ok', folder };
      this.store.record(mail, 'answered-flag', folder);
    } catch (err) {
      mail.answeredFlag = { status: 'failed', error: (err as Error).message };
      this.store.record(mail, 'answered-flag-failed', (err as Error).message);
    }
    // The other messages it answers get the arrow too; each result is only an event.
    for (const c of mail.covers ?? []) {
      try {
        const mailbox = c.mailbox ? findMailbox(c.mailbox) : primaryMailbox();
        if (!mailbox) throw new Error(`mailbox "${c.mailbox}" is no longer configured`);
        const folder = await markAnswered(mailbox, c.messageId, c.folder);
        this.store.record(mail, 'answered-flag', `${c.messageId} (covered) in ${folder}`);
      } catch (err) {
        this.store.record(mail, 'answered-flag-failed', `${c.messageId} (covered): ${(err as Error).message}`);
      }
    }
  }

  /**
   * Moves the conversation to the archive folder, as the owner asked when approving (after \Answered, which
   * the move keeps). Like the flag, a failure is recorded on the mail, tried again later (afterSendDone)
   * and never pauses the queue.
   */
  private async archive(mail: Mail) {
    if (!this.archiveConversation) return;
    try {
      const messages = await this.archiveConversation(mail);
      mail.archived = { status: 'ok', messages };
      this.store.record(mail, 'archived', `${messages} message${messages === 1 ? '' : 's'}${config.dryRun ? ' (dry run: hidden until the next poll)' : ''}`);
    } catch (err) {
      mail.archived = { status: 'failed', error: (err as Error).message };
      this.store.record(mail, 'archive-failed', (err as Error).message);
    }
  }

  private handleSendError(mail: Mail, err: SendError) {
    const mailbox = mailboxOf(mail);
    if (err.kind === 'transient') {
      const failures = (this.consecutiveTransientFailures.get(mailbox.id) ?? 0) + 1;
      this.consecutiveTransientFailures.set(mailbox.id, failures);
      if (mail.attempts < config.queue.maxAttempts) {
        const waitMs = 60_000 * 2 ** (mail.attempts - 1);
        mail.status = 'queued';
        mail.lastError = err.message;
        mail.nextAttemptAt = new Date(Date.now() + waitMs).toISOString();
        this.store.record(mail, 'retry-scheduled', `${err.message} — retry in ${waitMs / 1000}s`);
      } else {
        this.fail(mail, `${err.message} (gave up after ${mail.attempts} attempts)`, false);
      }
      if (failures >= 3) this.pause(`${failures} connection failures in a row: ${err.message}`, mailbox);
      return;
    }

    if (err.kind === 'fatal' && (err.responseCode || err.code === 'EAUTH')) {
      // The server refused before accepting the message, so it is safe to keep it queued.
      mail.status = 'queued';
      mail.attempts--;
      mail.lastError = err.message;
      this.store.record(mail, 'requeued', err.message);
      this.pause(err.message, mailbox);
      return;
    }

    this.fail(mail, err.message, err.kind === 'fatal');
  }

  private fail(mail: Mail, message: string, pauseMailbox: boolean) {
    mail.status = 'failed';
    mail.lastError = message;
    mail.nextAttemptAt = undefined;
    this.store.record(mail, 'failed', message);
    if (pauseMailbox) this.pause(`#${mail.id} failed: ${message}`, mailboxOf(mail));
    else notify(`#${mail.id} "${mail.subject}" failed: ${message}`, { id: mail.id, title: 'Mailordomo — send failed' });
  }

  private async appendSent(mail: Mail, raw: Buffer, date: Date) {
    try {
      const folder = await appendToSent(mailboxOf(mail), raw, date);
      mail.sentFolder = { status: 'ok', folder };
      this.store.record(mail, 'sent-folder', folder);
    } catch (err) {
      // Only a failed connect is tried again by itself; after that, the server may already have the copy.
      const retryable = err instanceof ConnectError;
      mail.sentFolder = { status: 'failed', error: (err as Error).message, ...(retryable ? { retryable } : {}) };
      this.store.record(mail, 'sent-folder-failed', (err as Error).message);
      if (!retryable) notify(`#${mail.id} was sent but could not be saved to the Sent folder`, { id: mail.id });
    }
  }
}
