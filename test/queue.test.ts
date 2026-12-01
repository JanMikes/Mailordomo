// The queue re-checks the sendFrom rule right before SMTP and fails closed.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { makeHome, removeHome, useHome } from './helpers.ts';

const home = makeHome();
useHome(home, { QUEUE_UNDO_SECONDS: '0' });
after(() => removeHome(home));

const { Store } = await import('../src/store.ts');
const { Queue } = await import('../src/queue.ts');

const tick = (queue: InstanceType<typeof Queue>) => (queue as unknown as { tick(): Promise<void> }).tick();
const pause = () => new Promise((r) => setTimeout(r, 5));

describe('queue sendFrom guard', () => {
  it('holds a queued mail whose profile does not send from its mailbox, pauses that mailbox, and never sends it', async () => {
    const store = new Store();
    const queue = new Queue(store);
    // Valid when made; then the profile changed (e.g. config.json edited after approval).
    const mail = store.create({ profile: 'acme', mailbox: 'main', to: 'bob@example.com', subject: 'Hi', body: 'Hello' });
    mail.profile = 'side';
    mail.status = 'queued';
    mail.approvedAt = new Date(Date.now() - 60_000).toISOString();
    store.record(mail, 'approved');

    await tick(queue);
    assert.equal(mail.status, 'queued');
    assert.equal(mail.messageId, undefined, 'nothing was built for SMTP');
    assert.deepEqual(mail.events.filter((e) => e.type === 'held').map((e) => e.detail), ['mailbox main is not one profile side sends from (sendFrom: shared)']);
    const status = queue.status();
    assert.equal(status.mailboxes.find((m) => m.id === 'main')?.paused, true);
    assert.match(status.mailboxes.find((m) => m.id === 'main')?.pauseReason ?? '', /#\d+ held, not sent/);
    assert.equal(status.held, 1);
    assert.equal(status.paused, false, 'only that mailbox pauses');

    // Not picked again while the mailbox is paused; other mailboxes keep sending.
    const other = store.create({ profile: 'side', mailbox: 'shared', to: 'carol@example.com', subject: 'Hi', body: 'Hello' });
    other.status = 'queued';
    other.approvedAt = new Date(Date.now() - 60_000).toISOString();
    store.record(other, 'approved');
    await pause();
    await tick(queue);
    assert.equal(other.status, 'sent');
    assert.equal(mail.status, 'queued');
    assert.equal(mail.events.filter((e) => e.type === 'held').length, 1);

    // The owner resumes the mailbox: the held mail no longer blocks it. The next mail from main goes out,
    // the held one stays queued, is never sent and isn't held (or paused about) again.
    queue.resume('main');
    const next = store.create({ profile: 'acme', mailbox: 'main', to: 'dave@example.com', subject: 'Next', body: 'Hello' });
    next.status = 'queued';
    next.approvedAt = new Date(Date.now() - 30_000).toISOString();
    store.record(next, 'approved');
    (queue as unknown as { nextSendAt: number }).nextSendAt = 0;
    (queue as unknown as { mailboxNextAt: Map<string, number> }).mailboxNextAt.clear();
    await tick(queue);
    assert.equal(next.status, 'sent');
    assert.equal(mail.status, 'queued');
    assert.equal(mail.messageId, undefined);
    assert.equal(mail.events.filter((e) => e.type === 'held').length, 1);
    assert.equal(queue.status().mailboxes.find((m) => m.id === 'main')?.paused, false);
    assert.equal(queue.status().held, 1, 'still counted as held');
    queue.stop();
  });
});
