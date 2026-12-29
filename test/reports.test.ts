// `mailordomo report`: a job's report goes into the owner's own INBOX. What matters: it can't become a mail to
// somebody else, it shows in "Needs reply", and a stranger's look-alike isn't taken for one.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { makeHome, REPO, removeHome, testEnv } from './helpers.ts';

const home = makeHome();
Object.assign(process.env, testEnv(home));
const { buildReport, parseReport, Reports, REPORT_DOMAIN } = await import('../src/reports.ts');
const { config, ownAddresses } = await import('../src/config.ts');
const { InboxWatcher } = await import('../src/inbox.ts');
const { AUTO_REPLY_SUBJECT, NO_REPLY_SENDER } = await import('../src/mailbox.ts');
const { Store } = await import('../src/store.ts');
const { Triage } = await import('../src/triage.ts');

const port = 40_000 + Math.floor(Math.random() * 9_000);
const env = testEnv(home, { MAILER_PORT: String(port), MAILORDOMO_URL: `http://127.0.0.1:${port}` });
let server: ChildProcess;
let log = '';

before(async () => {
  server = spawn(process.execPath, [path.join(REPO, 'src', 'server.ts')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout!.on('data', (d) => (log += d));
  server.stderr!.on('data', (d) => (log += d));
  for (let i = 0; i < 100 && !log.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(log, /listening/, log);
});

after(() => {
  server?.kill('SIGKILL');
  removeHome(home);
});

const report = { name: 'Nightly check', subject: '3 new things', body: 'One\nTwo: „ž“\n' };
const post = async (body: unknown) => {
  const res = await fetch(`http://127.0.0.1:${port}/api/reports`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, data: (await res.json()) as any };
};
const known = () => JSON.parse(fs.readFileSync(path.join(config.dataDir, 'reports.json'), 'utf8')).reports as Record<string, { name: string; handoff?: string }>;

describe('the message', () => {
  const main = config.mailboxes.find((m) => m.id === 'main')!;
  const headersOf = async (name: string) => {
    const { raw, messageId } = await buildReport(main, { ...report, name }, new Date('2026-12-29T08:10:00Z'));
    return { text: raw.toString(), messageId, from: /^From: .*<(.+)>\r?$/m.exec(raw.toString())![1] };
  };

  it('is from an address nobody has, to the mailbox itself, plain text, with nothing that marks it automated', async () => {
    const { text, from, messageId } = await headersOf('Nightly check');
    assert.equal(from, `report-nightly-check@${REPORT_DOMAIN}`);
    assert.match(REPORT_DOMAIN, /\.invalid$/);
    assert.ok(!ownAddresses().has(from));
    assert.match(text, /^To: .*alice@acme\.example/m);
    assert.match(text, /^Content-Type: text\/plain/m);
    assert.ok(text.includes(messageId));
    assert.doesNotMatch(text, /^(Cc|Bcc|List-|Precedence|Auto-Submitted)/im);
  });

  it('no job name makes it a no-reply sender or an address of its own', async () => {
    for (const name of ['Alerts', 'no-reply', 'Notifications', 'x@evil.example', '日本']) {
      const { from } = await headersOf(name);
      assert.ok(from.endsWith(`@${REPORT_DOMAIN}`), from);
      assert.doesNotMatch(from, NO_REPLY_SENDER);
    }
    assert.doesNotMatch(report.subject, AUTO_REPLY_SUBJECT);
  });

  it('line breaks (header injection) and a recipient are refused', () => {
    assert.throws(() => parseReport({ ...report, subject: 'Hi\r\nBcc: bob@example.com' }), /one line/);
    assert.throws(() => parseReport({ ...report, name: 'a\nb' }), /one line/);
    assert.throws(() => parseReport({ ...report, handoff: '/x\nrm' }), /one line/);
    for (const field of ['to', 'cc', 'bcc', 'mailbox', 'replyTo']) assert.throws(() => parseReport({ ...report, [field]: 'bob@example.com' }), /Unknown field/);
    assert.throws(() => parseReport({ ...report, body: ' ' }), /"body" is required/);
  });
});

describe('POST /api/reports', () => {
  it("goes to the profile's own mailbox and is remembered with its handoff", async () => {
    const r = await post({ ...report, profile: 'acme', handoff: '/check' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.mailbox, 'main');
    assert.deepEqual({ ...known()[r.data.messageId], at: '' }, { name: 'Nightly check', handoff: '/check', at: '' });
  });

  it('in a mailbox two profiles share, it belongs to the one asked for', async () => {
    const r = await post({ ...report, profile: 'side' });
    assert.equal(r.data.mailbox, 'shared');
    const routing = JSON.parse(fs.readFileSync(path.join(config.dataDir, 'routing.json'), 'utf8'));
    assert.equal(routing.messages[r.data.messageId], 'side');
  });

  it('needs a profile, takes no recipient, and creates no mail', async () => {
    assert.equal((await post(report)).status, 400);
    assert.equal((await post({ ...report, profile: 'nope' })).status, 400);
    assert.equal((await post({ ...report, profile: 'acme', to: 'bob@example.com' })).status, 400);
    const mails = await (await fetch(`http://127.0.0.1:${port}/api/mails?status=all`)).json();
    assert.deepEqual(mails, []);
  });
});

describe('in the inbox view', () => {
  const messageId = `<one@${REPORT_DOMAIN}>`;
  const message = (id: string) => ({
    ref: 'inbox:1', mailbox: 'main', folder: 'INBOX', uid: 1, messageId: id, date: new Date().toISOString(), from: `"Nightly check" <report-nightly-check@${REPORT_DOMAIN}>`,
    to: ['alice@acme.example'], cc: [], subject: id, seen: false, answered: false, flagged: false, attachments: [], references: [],
  });
  const overviewOf = (...ids: string[]) => {
    const inbox = new InboxWatcher(new Store());
    const reports = new Reports(config.dataDir);
    reports.add(messageId, { ...report, handoff: '/check' }, 'main');
    inbox.reportFor = (m) => reports.get(m.messageId);
    inbox.profileFor = () => 'acme';
    (inbox as any).messages = ids.map(message);
    return inbox.overview().items;
  };

  it('needs attention, carries the handoff, and is never triaged; a look-alike from outside is ordinary mail', () => {
    const [own, stranger] = overviewOf(messageId, `<two@${REPORT_DOMAIN}>`);
    assert.equal(own.state, 'needs-reply');
    assert.equal(own.report?.handoff, '/check');
    assert.equal(stranger.report, undefined);
    const triage = new Triage({ items: () => [own, stranger], polling: () => false, noteOf: () => undefined });
    assert.deepEqual((triage as any).wanted().map((i: any) => i.messageId), [stranger.messageId]);
    assert.equal(triage.view(own), undefined);
  });
});

describe('the CLI', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [path.join(REPO, 'bin', 'mailordomo.ts'), 'report', ...args], { env, input: 'From stdin\n', encoding: 'utf8' });

  it('takes the body from stdin; --to is an error, not ignored', () => {
    const ok = run('--profile', 'acme', '--name', 'Nightly check', '--subject', 'Done', '--body', '-', '--handoff', '/check');
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /inbox of main \(dry run/);
    const bad = run('--profile', 'acme', '--name', 'x', '--subject', 'y', '--body', '-', '--to', 'bob@example.com');
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--to doesn't work/);
  });
});
