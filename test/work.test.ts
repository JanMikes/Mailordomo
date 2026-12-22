// Who works on what (src/work.ts): the rules on a bare store, then the API and the CLI on a dry-run server
// with a seeded header index and message cache (also the cache-only thread the UI shows first).
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { Mail } from '../src/store.ts';
import { makeHome, REPO, removeHome, testEnv, useHome } from './helpers.ts';

const home = makeHome();
useHome(home);
const { sessionRef, Work } = await import('../src/work.ts');
const { claudeSession } = await import('../src/cliprofile.ts');
const { fingerprintOf } = await import('../src/msgcache.ts');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const msg = (messageId: string, extra = {}) => ({ messageId, subject: 'Question', references: [], ...extra });
const mail = (id: number, extra = {}) => ({ id, status: 'draft', subject: 'Re: Question', to: ['bob@example.com'], cc: [], ...extra }) as unknown as Mail;
const answers = (messageId: string, references: string[] = []) => ({ reply: { messageId, references } });
const dirs: string[] = [];
const fresh = () => {
  dirs.push(fs.mkdtempSync(path.join(os.tmpdir(), 'mailordomo-work-')));
  return new Work(dirs.at(-1));
};

describe('work records', () => {
  after(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

  it('a session sets a status, a second one learns about the first, both stay linked after clearing and reloading', () => {
    const work = fresh();
    const target = { message: msg('<q@x.example>'), inInbox: true };
    assert.equal(work.set(target, 'acme', 'in-progress', { session: { id: A, cwd: '/repo/a' } }).other, undefined);
    assert.equal(work.set(target, 'acme', 'in-progress', { session: { id: A, cwd: '/repo/a' } }).other, undefined, 'its own mark is no conflict');
    const second = work.set(target, 'acme', 'in-progress', { session: { id: B, cwd: '/repo/b' } });
    assert.equal(second.other?.id, A);
    work.set(target, 'acme', null, { session: { id: B, cwd: '/repo/b' } });
    const view = new Work(dirs.at(-1)).forMessage(msg('<q@x.example>'), 'acme');
    assert.equal(view?.status, undefined);
    assert.deepEqual(view?.sessions.map((s) => [s.id, s.cwd]), [[A, '/repo/a'], [B, '/repo/b']]);
  });

  it('sending the reply finishes it; their next message finds the sessions but is new work', () => {
    const work = fresh();
    work.set({ message: msg('<q@x.example>'), inInbox: true }, 'acme', 'in-progress', { session: { id: A, cwd: '/repo/a' } });
    const reply = mail(12, answers('<q@x.example>'));
    work.link(reply, 'acme', { id: A, cwd: '/repo/a' });
    assert.equal(work.forMail(reply, 'acme')?.status, 'in-progress');
    Object.assign(reply, { status: 'sent', messageId: '<sent@x.example>' });
    work.onMailSent(reply);
    assert.equal(work.forMessage(msg('<q@x.example>'), 'acme')?.status, 'done');
    const next = msg('<q2@x.example>', { inReplyTo: '<sent@x.example>', references: ['<q@x.example>', '<sent@x.example>'] });
    const seen = work.forMessage(next, 'acme');
    assert.equal(seen?.status, undefined);
    assert.equal(seen?.sessions[0].id, A);
    // Drafting an answer to it doesn't inherit "done", and the sent mail doesn't show the new round.
    work.link(mail(13, answers('<q2@x.example>', ['<q@x.example>'])), 'acme', { id: B, cwd: '/repo/b' });
    assert.equal(work.forMessage(next, 'acme')?.status, undefined);
    work.set({ message: next, inInbox: true }, 'acme', 'waiting');
    assert.equal(work.forMail(reply, 'acme')?.status, undefined);
    assert.equal(work.all().length, 1);
  });

  it('drafting alone links the session without a status, also for a new mail', () => {
    const work = fresh();
    work.link(mail(5), 'acme', { id: A, cwd: '/repo/a' });
    const view = work.forMail(mail(5), 'acme');
    assert.equal(view?.status, undefined);
    assert.equal(view?.sessions.length, 1);
    work.link(mail(6), 'acme', undefined);
    assert.equal(work.forMail(mail(6), 'acme'), undefined, 'the UI and a plain terminal leave no trace');
  });

  it('answers to one mass mailing, and profiles, stay apart', () => {
    const work = fresh();
    const answer = (id: string) => msg(id, { inReplyTo: '<news@x.example>', references: ['<news@x.example>'] });
    work.set({ message: answer('<bob@x.example>'), inInbox: true }, 'acme', 'in-progress');
    assert.equal(work.forMessage(answer('<carol@x.example>'), 'acme'), undefined);
    assert.equal(work.forMessage(answer('<bob@x.example>'), 'side'), undefined);
  });

  it('work on a message that left the inbox is over, unless a mail for it still waits', () => {
    const work = fresh();
    work.set({ message: msg('<gone@x.example>'), inInbox: true }, 'acme', 'in-progress');
    work.set({ message: msg('<drafted@x.example>'), inInbox: true }, 'acme', 'in-progress');
    work.link(mail(7, answers('<drafted@x.example>')), 'acme', { id: A, cwd: '/r' });
    work.set({ message: msg('<archive@x.example>'), inInbox: false }, 'acme', 'in-progress');
    work.set({ message: msg('<here@x.example>'), inInbox: true }, 'acme', 'waiting');
    work.checkInbox([msg('<here@x.example>')], (id) => id === 7);
    const status = (id: string) => work.forMessage(msg(id), 'acme')?.status;
    assert.deepEqual(['<gone@x.example>', '<drafted@x.example>', '<archive@x.example>', '<here@x.example>'].map(status), ['done', 'in-progress', 'in-progress', 'waiting']);
  });

  it('discarding the draft it waited on clears "waiting", unless another mail is open; "in progress" stays', () => {
    const work = fresh();
    const [a, b] = [mail(1, answers('<q@x.example>')), mail(2, answers('<q@x.example>'))];
    const session = { id: A, cwd: '/r' };
    for (const m of [a, b]) work.link(m, 'acme', session);
    work.set({ mail: a }, 'acme', 'waiting', { session });
    const status = () => work.forMessage(msg('<q@x.example>'), 'acme')?.status;
    work.onMailDiscarded(a, (id) => id === 2);
    assert.equal(status(), 'waiting');
    work.onMailDiscarded(b, () => false);
    assert.equal(status(), undefined);
    work.set({ mail: b }, 'acme', 'in-progress', { session });
    work.onMailDiscarded(b, () => false);
    assert.equal(status(), 'in-progress');
  });

  it('only a real session id and an absolute, printable directory are stored (they end up in a shell command)', () => {
    assert.ok(sessionRef(A, "/Users/alice/it's here"));
    for (const [id, cwd] of [['x; rm -rf ~', '/a'], [`${A}\n`, '/a'], [A, 'a'], [A, '/a\nb'], [A, undefined], [undefined, '/a']]) assert.equal(sessionRef(id, cwd), undefined);
  });

  it("the session's directory is where it started, from its transcript, not the shell's", () => {
    const dir = path.join(home, 'claude', 'projects', '-repo');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${A}.jsonl`), `{"type":"mode"}\n{"type":"user","cwd":"/repo"}\n{"type":"user","cwd":"/repo/deep"}\n`);
    const env = { CLAUDE_CODE_SESSION_ID: A, CLAUDE_CONFIG_DIR: path.join(home, 'claude') };
    assert.deepEqual(claudeSession(env, '/repo/deep'), { id: A, cwd: '/repo' });
    assert.deepEqual(claudeSession({ ...env, CLAUDE_CODE_SESSION_ID: B }, '/here'), { id: B, cwd: '/here' });
    assert.equal(claudeSession({}, '/here'), undefined);
  });
});

describe('over HTTP and the CLI', () => {
  const servers: ChildProcess[] = [];
  let base = '';
  let readable = '';
  let plain = '';
  /** A dry-run server on the home; `extra` env. Returns its URL. */
  const start = async (extra: Record<string, string>) => {
    const port = 40_000 + Math.floor(Math.random() * 9_000);
    let log = '';
    const server = spawn(process.execPath, [path.join(REPO, 'src', 'server.ts')], { env: testEnv(home, { MAILER_PORT: String(port), ...extra }), stdio: ['ignore', 'pipe', 'pipe'] });
    servers.push(server);
    server.stdout!.on('data', (d) => (log += d));
    server.stderr!.on('data', (d) => (log += d));
    for (let i = 0; i < 100 && !log.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(log, /listening/, log);
    return `http://127.0.0.1:${port}`;
  };

  const api = async (method: string, p: string, body?: unknown, headers = {}): Promise<{ status: number; data: any }> => {
    const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, data: await res.json() };
  };
  const cli = (args: string[], env: Record<string, string> = {}) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
      const p = spawn(process.execPath, [path.join(REPO, 'bin', 'mailordomo.ts'), ...args], { cwd: home, env: { ...testEnv(home), CLAUDE_CONFIG_DIR: path.join(home, 'claude'), MAILORDOMO_URL: base, ...env } });
      let out = '';
      p.stdout.on('data', (d) => (out += d));
      p.stderr.on('data', (d) => (out += d));
      p.on('close', (code) => resolve({ code, out }));
    });

  before(async () => {
    const date = new Date(Date.now() - 86_400_000).toISOString();
    const entry = (uid: number, fields: Record<string, unknown>) => ({ uid, references: [], to: ['alice@acme.example'], cc: [], subject: 'Question', seen: true, answered: false, flagged: false, date, envelopeDate: date, from: 'Bob <bob@example.com>', ...fields });
    const later = new Date(Date.now() - 80_000_000).toISOString();
    const entries = [entry(1, { messageId: '<q1@example.com>' }), entry(2, { date: later, envelopeDate: later, messageId: '<q2@example.com>', inReplyTo: '<q1@example.com>', references: ['<q1@example.com>'] })];
    const index = path.join(home, 'data', 'cache', 'index', 'main');
    fs.mkdirSync(index, { recursive: true });
    fs.writeFileSync(path.join(index, `${crypto.createHash('sha1').update('INBOX').digest('hex').slice(0, 16)}.json`), JSON.stringify({ path: 'INBOX', name: 'INBOX', uidValidity: '1', complete: true, entries: Object.fromEntries(entries.map((e) => [e.uid, e])) }));
    // Synced long ago: the normal lookup would connect to the mailbox first.
    fs.writeFileSync(path.join(index, 'meta.json'), JSON.stringify({ folders: ['INBOX'], syncedAt: date }));
    const fingerprint = fingerprintOf({ date, from: 'Bob <bob@example.com>', subject: 'Question' });
    const messages = path.join(home, 'data', 'cache', 'messages');
    fs.mkdirSync(messages, { recursive: true });
    fs.writeFileSync(path.join(messages, `${crypto.createHash('sha1').update(`<q1@example.com>\n${fingerprint}`).digest('hex')}.json`), JSON.stringify({ v: 1, messageId: '<q1@example.com>', fingerprint, structure: { type: 'text/plain' }, parts: { 1: 'Does it export?' }, cachedAt: date, usedAt: new Date().toISOString() }));
    // A fake password makes the mailbox readable (the index is only used for those); its host is 127.0.0.1,
    // where nothing answers. Drafting would wait for that connection, so it has a server without one.
    readable = await start({ MAILBOX_MAIN_PASSWORD: 'x' });
    plain = await start({});
    base = readable;
  });
  after(() => {
    servers.forEach((s) => s.kill('SIGKILL'));
    removeHome(home);
  });

  it('?cached=1 shows what is on this Mac at once; a text not downloaded yet is pending, an unknown message is []', async () => {
    const { status, data } = await api('GET', `/api/thread?cached=1&ref=${encodeURIComponent('<q2@example.com>')}`);
    assert.equal(status, 200);
    assert.deepEqual(data.map((m: any) => [m.messageId, m.text, m.pending]), [['<q1@example.com>', 'Does it export?', undefined], ['<q2@example.com>', '', true]]);
    assert.deepEqual((await api('GET', `/api/thread?cached=1&ref=${encodeURIComponent('<nope@example.com>')}`)).data, []);
    assert.deepEqual((await api('GET', `/api/thread?cached=1&profile=side&ref=${encodeURIComponent('<q2@example.com>')}`)).status, 404);
  });

  it('work start / waiting / done from a session, listed and shown on the message', async () => {
    const start = await cli(['work', 'start', '<q2@example.com>'], { CLAUDE_CODE_SESSION_ID: A });
    assert.equal(start.code, 0, start.out);
    assert.match(start.out, /Marked in progress: Question/);
    const other = await cli(['work', 'start', '<q2@example.com>'], { CLAUDE_CODE_SESSION_ID: B });
    assert.match(other.out, new RegExp(`Another Claude session had it in progress \\(${A} in /repo`));
    await cli(['work', 'waiting', '<q2@example.com>', '--note', 'which plan?'], { CLAUDE_CODE_SESSION_ID: B });
    const thread = (await api('GET', `/api/thread?cached=1&ref=${encodeURIComponent('<q2@example.com>')}`)).data;
    assert.equal(thread[1].work.status, 'waiting');
    assert.equal(thread[1].work.note, 'which plan?');
    assert.equal(thread[1].work.sessions.length, 2);
    assert.match((await cli(['work', '--profile', 'acme'])).out, /waiting for the user/);
    assert.deepEqual((await api('GET', '/api/work?profile=side')).data, []);
    assert.equal((await cli(['work', 'done', '<q2@example.com>', '--profile', 'side'])).code, 1, 'another profile');
    await cli(['work', 'done', '<q2@example.com>']);
    assert.deepEqual((await api('GET', '/api/work')).data, []);
  });

  it('a draft made in a session carries it; approving and the statuses are untouched', async () => {
    base = plain;
    const made = await cli(['draft', '--profile', 'acme', '--to', 'eve@example.com', '--subject', 'Hello', '--body', 'Hi', '--json'], { CLAUDE_CODE_SESSION_ID: A });
    const id = JSON.parse(made.out)[0].id;
    const { data } = await api('GET', `/api/mails/${id}`);
    assert.equal(data.status, 'draft');
    assert.deepEqual(data.work.sessions.map((s: any) => [s.id, s.cwd]), [[A, '/repo']]);
    assert.equal(data.work.status, undefined);
    await api('PATCH', `/api/mails/${id}`, { body: 'Hi there' });
    await api('POST', '/api/work', { mailId: id, status: 'done' });
    assert.equal((await api('GET', `/api/mails/${id}`)).data.status, 'draft', 'a marker never approves');
    assert.equal((await api('GET', `/api/mails/${id}`)).data.work.sessions.length, 1);
  });

  it('refuses a bad status, both or no targets, unknown fields', async () => {
    for (const body of [{ mailId: 1, status: 'sent' }, { mailId: 1 }, { status: 'done' }, { mailId: 1, ref: 'inbox:1', status: 'done' }, { mailId: 1, status: 'done', session: A }]) {
      assert.equal((await api('POST', '/api/work', body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await api('POST', '/api/work', { mailId: 999, status: 'done' })).status, 404);
  });
});
