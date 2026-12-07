// A mailbox whose server files sent mail itself (Gmail, appendSent off): the queue checks the copy is in Sent
// instead of reporting "skipped", and never stores a second copy unless the owner asks.
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { makeHome, removeHome, useHome } from './helpers.ts';

const home = makeHome();
useHome(home, { QUEUE_UNDO_SECONDS: '0' });
after(() => removeHome(home));

const { Store } = await import('../src/store.ts');
const { Queue } = await import('../src/queue.ts');
const { config } = await import('../src/config.ts');

type Q = InstanceType<typeof Queue>;
const tick = (queue: Q) => (queue as unknown as { tick(): Promise<void> }).tick();

function serverFiled() {
  const mailbox = config.mailboxes.find((m) => m.id === 'shared');
  assert.ok(mailbox);
  mailbox.imap.appendSent = false;
}

function sendOne(store: InstanceType<typeof Store>, queue: Q) {
  (queue as unknown as { nextSendAt: number }).nextSendAt = 0;
  (queue as unknown as { mailboxNextAt: Map<string, number> }).mailboxNextAt.clear();
  const mail = store.create({ profile: 'side', mailbox: 'shared', to: 'bob@example.com', subject: 'Hi', body: 'Hello' });
  mail.status = 'queued';
  mail.approvedAt = new Date(Date.now() - 60_000).toISOString();
  store.record(mail, 'approved');
  return mail;
}

describe('Sent copy filed by the mail server', () => {
  serverFiled();

  it('is checked right after sending and reported as filed by the server', async () => {
    const store = new Store();
    const queue = new Queue(store);
    const looked: string[] = [];
    queue.findSentCopy = async (_mailbox, messageId) => (looked.push(messageId), '[Gmail]/Sent Mail');
    const mail = sendOne(store, queue);
    await tick(queue);
    assert.equal(mail.status, 'sent');
    assert.deepEqual(mail.sentFolder, { status: 'ok', folder: '[Gmail]/Sent Mail', byServer: true });
    assert.deepEqual(looked, [mail.messageId]);
    assert.equal(mail.afterSend, undefined, 'nothing left to retry');
    queue.stop();
  });

  it('keeps checking when the copy is not there yet, then finds it', async () => {
    const store = new Store();
    const queue = new Queue(store);
    let filed = false;
    queue.findSentCopy = async () => (filed ? '[Gmail]/Sent Mail' : undefined);
    const mail = sendOne(store, queue);
    await tick(queue);
    assert.equal(mail.sentFolder?.status, 'checking');
    assert.ok(mail.afterSend?.retryAt, 'a later check is scheduled');

    filed = true;
    await queue.retryAfterSend(mail);
    assert.deepEqual(mail.sentFolder, { status: 'ok', folder: '[Gmail]/Sent Mail', byServer: true });
    assert.equal(mail.afterSend?.retryAt, undefined);
    queue.stop();
  });

  it('gives up without storing a copy, and stores one only when the owner asks', async () => {
    const store = new Store();
    const queue = new Queue(store);
    queue.findSentCopy = async () => {
      throw new Error('IMAP down');
    };
    const mail = sendOne(store, queue);
    await tick(queue);
    for (let i = 0; i < 3; i++) await queue.retryAfterSend(mail);
    assert.equal(mail.sentFolder?.status, 'failed');
    assert.match(mail.sentFolder?.error ?? '', /did not file it in Sent \(IMAP down\)/);
    assert.equal(mail.afterSend?.retryAt, undefined, 'no more automatic tries');
    assert.equal(mail.events.filter((e) => e.type === 'sent-folder').length, 0, 'never stored by itself');

    // The owner's "Save to Sent": still not filed by the server, so our copy is stored (dry run: "(dry-run)").
    queue.findSentCopy = async () => undefined;
    await queue.retrySentFolder(mail);
    assert.deepEqual(mail.sentFolder, { status: 'ok', folder: '(dry-run)' });
    queue.stop();
  });

  it('does not store a second copy when the server filed it meanwhile', async () => {
    const store = new Store();
    const queue = new Queue(store);
    queue.findSentCopy = async () => undefined;
    const mail = sendOne(store, queue);
    await tick(queue);
    for (let i = 0; i < 3; i++) await queue.retryAfterSend(mail);
    assert.equal(mail.sentFolder?.status, 'failed');

    queue.findSentCopy = async () => '[Gmail]/Sent Mail';
    await queue.retrySentFolder(mail);
    assert.deepEqual(mail.sentFolder, { status: 'ok', folder: '[Gmail]/Sent Mail', byServer: true });
    queue.stop();
  });
});
