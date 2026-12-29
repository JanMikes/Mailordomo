// `mailordomo report`: a job's report is kept for the Reports tab, with a copy in the owner's own INBOX. What matters:
// it can't become a mail to somebody else, none gets lost, and a stranger's look-alike isn't taken for one.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { makeHome, REPO, removeHome, testEnv } from './helpers.ts';

const home = makeHome();
Object.assign(process.env, testEnv(home));
const { buildReport, numeric, parseReport, Reports, REPORT_DOMAIN } = await import('../src/reports.ts');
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
const get = async (path: string) => (await (await fetch(`http://127.0.0.1:${port}${path}`)).json()) as any;
const change = async (path: string, body: unknown = {}) => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: res.status, data: (await res.json()) as any };
};
/** A store of its own, for what depends on time and earlier runs. */
const freshReports = () => new Reports(fs.mkdtempSync(path.join(home, 'reports-')));
const at = (day: number) => new Date(Date.UTC(2026, 11, day, 5));

describe('the message', () => {
  const main = config.mailboxes.find((m) => m.id === 'main')!;
  const headersOf = async (name: string) => {
    const messageId = `<x1@${REPORT_DOMAIN}>`;
    const raw = await buildReport(main, { ...report, name, messageId, actions: [{ text: 'Call Bob' }] }, [{ label: 'New', value: '12', delta: 3 }], new Date('2026-12-29T08:10:00Z'));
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
    assert.match(text, /New: 12 \(\+3\)[\s\S]*1\. Call Bob[\s\S]*One/);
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
    const kept = await get(`/api/reports/R${r.data.id}`);
    assert.equal(kept.body, report.body);
    assert.equal(kept.handoff, '/check');
    assert.equal(kept.mail.status, 'ok');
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

describe('what a report says', () => {
  it('numbers and actions are checked like the rest', () => {
    const r = parseReport({ ...report, numbers: [{ label: 'New', value: 12 }], actions: [{ text: 'Call Bob', handoff: '/call' }], status: 'attention', every: '1D', key: '2026-12-29' });
    assert.deepEqual([r.numbers, r.actions, r.status, r.every, r.mail], [[{ label: 'New', value: '12' }], [{ text: 'Call Bob', handoff: '/call' }], 'attention', '1d', true]);
    assert.throws(() => parseReport({ ...report, status: 'fine' }), /"status"/);
    assert.throws(() => parseReport({ ...report, every: 'daily' }), /"every"/);
    assert.throws(() => parseReport({ ...report, every: '0d' }), /"every"/);
    assert.throws(() => parseReport({ ...report, numbers: [{ label: 'a', value: '1\n2' }] }), /one line/);
    assert.throws(() => parseReport({ ...report, numbers: [{ label: 'a', value: '1' }, { label: 'a', value: '2' }] }), /twice/);
    assert.throws(() => parseReport({ ...report, actions: [{ text: 'x', to: 'bob@example.com' }] }), /unknown field/);
  });

  it('reads numbers as people write them, and leaves times and dates alone', () => {
    assert.deepEqual(['12', '1 234', '1,234', '4,2 %', '−3', '87 €', '1.5 GB'].map((v) => numeric(v)?.n), [12, 1234, 1234, 4.2, -3, 87, 1.5]);
    assert.deepEqual(['05:00', '2026-12-29', '3/12', 'none', ''].map(numeric), [undefined, undefined, undefined, undefined, undefined]);
  });

  it('shows the change since the run before, and a trend from three runs on', () => {
    const reports = freshReports();
    const run = (day: number, value: string, name = 'Check') => reports.create(parseReport({ ...report, name, numbers: [{ label: 'New', value }] }), 'acme', 'main', at(day));
    run(1, '10');
    const second = run(2, '7');
    run(2, '99', 'Another job');
    const third = run(3, '7');
    assert.deepEqual(reports.numbers(second), [{ label: 'New', value: '7', previous: '10', delta: -3 }]);
    const [n] = reports.numbers(third);
    assert.equal(n.delta, 0);
    assert.deepEqual(n.trend?.map((t) => t.value), [10, 7, 7]);
    // Another unit isn't comparable.
    assert.equal(reports.numbers(run(4, '2 GB'))[0].delta, undefined);
  });
});

describe('what stays listed', () => {
  const make = (reports: InstanceType<typeof Reports>, day: number, extra = {}) => reports.create(parseReport({ ...report, ...extra }), 'acme', 'main', at(day));

  it('a newer run only replaces one that was read and has nothing left to do', () => {
    const reports = freshReports();
    const unread = make(reports, 1);
    const todo = make(reports, 2, { actions: [{ text: 'Call Bob' }] });
    const read = make(reports, 3);
    const latest = make(reports, 4);
    for (const r of [todo, read, latest]) reports.seen(r);
    assert.deepEqual([unread, todo, read, latest].map((r) => reports.view(r).earlier), [false, false, true, false]);
    reports.tick(todo, 1, true);
    assert.equal(reports.view(todo).earlier, true);
    // Done on the latest takes those along, not the unread one; undo brings back exactly them.
    const changed = reports.handle([latest], true);
    assert.deepEqual(changed.map((r) => r.id).sort(), [todo.id, read.id, latest.id]);
    reports.handle(changed, false);
    assert.ok([unread, todo, read, latest].every((r) => !r.handledAt));
  });

  it('survives a restart; a copy that was being stored is not repeated', () => {
    const dir = fs.mkdtempSync(path.join(home, 'reports-'));
    const r = make(new Reports(dir), 1);
    const again = new Reports(dir).get(r.id)!;
    assert.equal(again.body, report.body);
    assert.equal(again.mail.status, 'failed');
    assert.equal(make(new Reports(dir), 2).id, r.id + 1);
  });

  it('a job that stops reporting is noticed once, at the second look, until it reports or is not expected', () => {
    const reports = freshReports();
    const daily = make(reports, 1, { every: '1d' });
    const hour = 3_600_000;
    assert.deepEqual(reports.newlyMissed(at(2).getTime() + 2 * hour), []);
    const late = at(2).getTime() + 7 * hour;
    assert.deepEqual(reports.newlyMissed(late), []);
    assert.deepEqual(reports.newlyMissed(late).map((r) => r.id), [daily.id]);
    assert.deepEqual(reports.newlyMissed(late), []);
    assert.ok(reports.view(daily, undefined, late).missed);
    const next = make(reports, 3, { every: '1d' });
    assert.equal(reports.view(daily, undefined, late).missed, undefined);
    reports.stopExpecting(next);
    assert.equal(reports.view(next, undefined, late * 2).missed, undefined);
  });
});

describe('the Reports API', () => {
  it('lists without the text, per profile; the same key is the same report', async () => {
    const first = await post({ ...report, name: 'Keyed', profile: 'acme', key: 'run-1', numbers: [{ label: 'New', value: '3' }] });
    const again = await post({ ...report, name: 'Keyed', profile: 'acme', key: 'run-1' });
    assert.deepEqual([first.status, again.status, again.data.duplicate, again.data.id], [201, 200, true, first.data.id]);
    const list = (await get('/api/reports?profile=acme')).filter((r: any) => r.name === 'Keyed');
    assert.equal(list.length, 1);
    assert.equal(list[0].body, undefined);
    assert.ok(!(await get('/api/reports?profile=side')).some((r: any) => r.name === 'Keyed'));
  });

  it('seen, ticked, done with undo; and work on it by its number', async () => {
    const { data } = await post({ ...report, name: 'Life', profile: 'acme', actions: [{ text: 'Call Bob' }] });
    const before = (await get('/api/status')).reports;
    assert.ok((await change(`/api/reports/R${data.id}/seen`)).data.seenAt);
    assert.deepEqual((await get('/api/status')).reports, { ...before, unread: before.unread - 1, todo: before.todo + 1 });
    assert.equal((await change(`/api/reports/${data.id}/action`, { n: 1 })).data.openActions, 0);
    assert.equal((await change(`/api/reports/${data.id}/action`, { n: 2 })).status, 400);
    assert.equal((await change('/api/work', { ref: `R${data.id}`, status: 'in-progress', profile: 'acme' })).status, 200);
    assert.equal((await get(`/api/reports/${data.id}`)).work.status, 'in-progress');
    assert.deepEqual((await change('/api/reports/handled', { ids: [data.id] })).data.ids, [data.id]);
    assert.equal((await get(`/api/reports/${data.id}`)).work.status, 'done');
    await change('/api/reports/handled', { ids: [data.id], handled: false });
    const back = await get(`/api/reports/${data.id}`);
    assert.deepEqual([back.handledAt, back.work.status], [undefined, undefined]);
  });
});

describe('in the inbox view', () => {
  const message = (id: string) => ({
    ref: 'inbox:1', mailbox: 'main', folder: 'INBOX', uid: 1, messageId: id, date: new Date().toISOString(), from: `"Nightly check" <report-nightly-check@${REPORT_DOMAIN}>`,
    to: ['alice@acme.example'], cc: [], subject: id, seen: false, answered: false, flagged: false, attachments: [], references: [],
  });
  const overviewOf = (reports: InstanceType<typeof Reports>, ...ids: string[]) => {
    const inbox = new InboxWatcher(new Store());
    inbox.reportFor = (m) => reports.info(m.messageId);
    inbox.profileFor = () => 'acme';
    (inbox as any).messages = ids.map(message);
    return inbox.overview().items;
  };

  it("its copy isn't in Needs reply: it has the Reports tab; a look-alike from outside is ordinary mail", () => {
    const reports = freshReports();
    const kept = reports.create(parseReport({ ...report, handoff: '/check' }), 'acme', 'main');
    const [own, stranger] = overviewOf(reports, kept.messageId, `<two@${REPORT_DOMAIN}>`);
    assert.equal(own.state, 'report');
    assert.equal(own.report?.id, kept.id);
    assert.equal(stranger.report, undefined);
    assert.equal(stranger.state, 'needs-reply');
  });

  it('one from before the tab stays in Needs reply, with its handoff, and is never triaged', () => {
    const dir = fs.mkdtempSync(path.join(home, 'reports-'));
    const messageId = `<old@${REPORT_DOMAIN}>`;
    fs.writeFileSync(path.join(dir, 'reports.json'), JSON.stringify({ reports: { [messageId]: { name: 'Nightly check', handoff: '/check', at: new Date().toISOString() } } }));
    const [old, stranger] = overviewOf(new Reports(dir), messageId, `<two@${REPORT_DOMAIN}>`);
    assert.equal(old.state, 'needs-reply');
    assert.equal(old.report?.handoff, '/check');
    const triage = new Triage({ items: () => [old, stranger], polling: () => false, noteOf: () => undefined });
    assert.deepEqual((triage as any).wanted().map((i: any) => i.messageId), [stranger.messageId]);
    assert.equal(triage.view(old), undefined);
  });
});

describe('the CLI', () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [path.join(REPO, 'bin', 'mailordomo.ts'), 'report', ...args], { env, input: 'From stdin\n', encoding: 'utf8' });

  it('takes the body from stdin; --to is an error, not ignored', () => {
    const ok = run('--profile', 'acme', '--name', 'Nightly check', '--subject', 'Done', '--body', '-', '--handoff', '/check');
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /inbox of main \(dry run/);
    const full = run('--profile', 'acme', '--name', 'CLI', '--subject', 'Done', '--body', '-', '--number', 'New orders=12', '--action', 'Call Bob => /call bob', '--every', '1d', '--no-mail', '--json');
    assert.equal(full.status, 0, full.stderr);
    const id = JSON.parse(full.stdout).id;
    const shown = spawnSync(process.execPath, [path.join(REPO, 'bin', 'mailordomo.ts'), 'reports', 'show', `R${id}`], { env, encoding: 'utf8' });
    assert.match(shown.stdout, /New orders: 12[\s\S]*1\. \[ \] Call Bob {2}=> \/call bob[\s\S]*From stdin/);
    const bad = run('--profile', 'acme', '--name', 'x', '--subject', 'y', '--body', '-', '--to', 'bob@example.com');
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--to doesn't work/);
  });

  it('keeps the report while the server is down, and the server takes it in once', async () => {
    const other = makeHome();
    const otherPort = String(port + 1);
    const down = testEnv(other, { MAILER_PORT: otherPort, MAILORDOMO_URL: `http://127.0.0.1:${otherPort}` });
    const args = [path.join(REPO, 'bin', 'mailordomo.ts'), 'report', '--profile', 'acme', '--name', 'Night', '--subject', 'While down', '--body', '-'];
    const r = spawnSync(process.execPath, args, { env: down, input: 'Text\n', encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /next start/);
    fs.writeFileSync(path.join(other, 'report-outbox', '9999999999999-broken.json'), '{"payload":');
    const late = spawn(process.execPath, [path.join(REPO, 'src', 'server.ts')], { env: down, stdio: 'ignore' });
    try {
      let list: any[] = [];
      for (let i = 0; i < 100 && list.length < 2; i++) {
        await new Promise((ok) => setTimeout(ok, 100));
        list = await fetch(`http://127.0.0.1:${otherPort}/api/reports`).then((res) => res.json() as Promise<any[]>, () => []);
      }
      assert.deepEqual(list.map((x) => [x.name, x.subject]).sort(), [['Night', 'While down'], ['Unknown job', 'A report could not be read']]);
      assert.deepEqual(fs.readdirSync(path.join(other, 'report-outbox')), []);
    } finally {
      late.kill('SIGKILL');
      removeHome(other);
    }
  });
});
