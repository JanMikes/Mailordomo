// `mailordomo send`: a draft the owner asked for in chat, approved from the CLI with the code of its preview.
// A dry-run server on a test home with CLI_SEND=1; the long undo window keeps approved mails queued.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { makeHome, REPO, removeHome, testEnv } from './helpers.ts';

const home = makeHome();
const port = 40_000 + Math.floor(Math.random() * 9_000);
const base = `http://127.0.0.1:${port}`;
let server: ChildProcess;
let log = '';

before(async () => {
  server = spawn(process.execPath, [path.join(REPO, 'src', 'server.ts')], { env: testEnv(home, { MAILER_PORT: String(port), QUEUE_UNDO_SECONDS: '600', CLI_SEND: '1' }), stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout!.on('data', (d) => (log += d));
  server.stderr!.on('data', (d) => (log += d));
  for (let i = 0; i < 100 && !log.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(log, /listening/, log);
});

after(() => {
  server?.kill('SIGKILL');
  removeHome(home);
});

async function api(method: string, p: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
}

const cli = (...args: string[]) =>
  spawnSync(process.execPath, [path.join(REPO, 'bin', 'mailordomo.ts'), ...args], { env: { ...testEnv(home), MAILORDOMO_URL: base }, encoding: 'utf8' });

let n = 0;
const newDraft = async (fields: Record<string, unknown> = {}) => {
  n++;
  const { data } = await api('POST', '/api/mails', { profile: 'acme', to: `bob${n}@example.com`, subject: `Offer ${n}`, body: 'Hello Bob', ...fields });
  return data.created[0].id as number;
};
const events = (id: number) => JSON.parse(fs.readFileSync(path.join(home, 'data', 'mails', `${String(id).padStart(6, '0')}.json`), 'utf8')).events as { type: string; detail?: string }[];

describe('send from the CLI', () => {
  it('approves a draft with the code of its preview and records where it came from', async () => {
    const id = await newDraft();
    const check = await api('GET', `/api/mails/${id}/send`);
    assert.equal(check.status, 200);
    assert.match(check.data.code, /^[0-9a-f]{6}$/);
    assert.deepEqual(check.data.problems, []);
    const res = await api('POST', `/api/mails/${id}/send`, { code: check.data.code });
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.equal(res.data.status, 'queued');
    assert.equal(res.data.archive, undefined, 'the CLI never archives');
    const approved = events(id).find((e) => e.type === 'approved');
    assert.match(approved?.detail ?? '', /from the CLI on the owner's confirmed request/);
  });

  it('refuses without a code, with a wrong one, and after the draft changed since the preview', async () => {
    const id = await newDraft();
    const { code } = (await api('GET', `/api/mails/${id}/send`)).data;
    assert.equal((await api('POST', `/api/mails/${id}/send`, {})).status, 409);
    assert.equal((await api('POST', `/api/mails/${id}/send`, { code: code === '000000' ? '111111' : '000000' })).status, 409);
    assert.equal((await api('PATCH', `/api/mails/${id}`, { body: 'Hello Bob, changed' })).status, 200);
    const stale = await api('POST', `/api/mails/${id}/send`, { code });
    assert.equal(stale.status, 409);
    assert.match(stale.data.error, /changed since the preview/);
    assert.equal((await api('GET', `/api/mails/${id}`)).data.status, 'draft');
  });

  it('only sends drafts, one at a time', async () => {
    const id = await newDraft();
    const { code } = (await api('GET', `/api/mails/${id}/send`)).data;
    assert.equal((await api('POST', `/api/mails/${id}/send`, { code })).status, 200);
    const again = await api('POST', `/api/mails/${id}/send`, { code });
    assert.equal(again.status, 409);
    assert.match(again.data.error, /it is queued/);
    assert.match((await api('GET', `/api/mails/${id}/send`)).data.problems.join(), /only a draft can be sent/);
  });

  it('never confirms a possible duplicate on its own', async () => {
    const first = await newDraft({ to: 'carol@example.com' });
    await api('POST', `/api/mails/${first}/send`, { code: (await api('GET', `/api/mails/${first}/send`)).data.code });
    const second = await newDraft({ to: 'carol@example.com', allowDuplicate: true });
    const check = (await api('GET', `/api/mails/${second}/send`)).data;
    assert.equal(check.duplicates.length, 1);
    const refused = await api('POST', `/api/mails/${second}/send`, { code: check.code });
    assert.equal(refused.status, 409);
    assert.equal(refused.data.duplicate, true);
    assert.equal((await api('POST', `/api/mails/${second}/send`, { code: check.code, confirmDuplicate: true })).status, 200);
  });

  it('the CLI prints the preview and the code, then approves only with it', async () => {
    const id = await newDraft({ body: 'Hello Bob,\nthe offer is attached.' });
    const preview = cli('send', String(id));
    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /Show the owner ALL of this/);
    assert.match(preview.stdout, /the offer is attached\./);
    const code = preview.stdout.match(/--confirm ([0-9a-f]{6})/)?.[1];
    assert.ok(code, preview.stdout);
    assert.equal((await api('GET', `/api/mails/${id}`)).data.status, 'draft', 'the preview changes nothing');
    const wrong = cli('send', String(id), '--confirm', 'abcdef' === code ? 'fedcba' : 'abcdef');
    assert.notEqual(wrong.status, 0);
    const ok = cli('send', String(id), '--confirm', code);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, new RegExp(`Approved #${id}`));
    assert.equal((await api('GET', `/api/mails/${id}`)).data.status, 'queued');
    assert.notEqual(cli('send', String(id), String(id + 1)).status, 0, 'one mail per call');
  });
});
