// The HTTP API with profiles: a dry-run server on a test home (fake mailboxes, no Keychain, a random port).
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { makeHome, REPO, removeHome, testEnv } from './helpers.ts';

const home = makeHome();
const port = 40_000 + Math.floor(Math.random() * 9_000);
const base = `http://127.0.0.1:${port}`;
let server: ChildProcess;
let log = '';

const mailFile = (id: number, fields: Record<string, unknown>) => {
  const dir = path.join(home, 'data', 'mails');
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  const mail = { id, status: 'draft', to: ['bob@example.com'], cc: [], bcc: [], subject: `Test ${id}`, body: 'Hello', createdAt: now, updatedAt: now, attempts: 0, events: [], ...fields };
  fs.writeFileSync(path.join(dir, `${String(id).padStart(6, '0')}.json`), JSON.stringify(mail));
};

before(async () => {
  // Written by hand before the start: one outside its profile's sending mailboxes, one from before profiles.
  mailFile(50, { profile: 'side', mailbox: 'main' });
  mailFile(51, { mailbox: 'main' });
  server = spawn(process.execPath, [path.join(REPO, 'src', 'server.ts')], { env: testEnv(home, { MAILER_PORT: String(port), QUEUE_UNDO_SECONDS: '0' }), stdio: ['ignore', 'pipe', 'pipe'] });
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
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    // HTML or text
  }
  return { status: res.status, data };
}

// Every draft goes to the same person; allowDuplicate keeps the duplicate check out of these tests.
const draft = { to: 'bob@example.com', subject: 'Hi', body: 'Hello Bob', allowDuplicate: true };

describe('profiles API', () => {
  it('GET /api/profiles lists ids, labels, descriptions, expanded repos, mailboxes, sendFrom and aliases', async () => {
    const { status, data } = await api('GET', '/api/profiles');
    assert.equal(status, 200);
    assert.deepEqual(data.profiles.map((p: { id: string }) => p.id), ['acme', 'personal', 'side']);
    const acme = data.profiles[0];
    assert.equal(acme.label, 'Acme');
    assert.equal(acme.description, 'Acme support and partners');
    assert.deepEqual(acme.mailboxes, ['main', 'helper']);
    assert.deepEqual(acme.sendFrom, ['main']);
    assert.deepEqual(acme.aliases, ['acme-mail']);
    assert.deepEqual([...acme.repos].sort(), [path.join(home, 'repos', 'a'), path.join(home, 'repos', 'b'), path.join(process.env.HOME!, 'acme-does-not-exist')].sort());
    assert.deepEqual(data.profiles[2].aliases, ['side-mail']);
    assert.deepEqual(data.cliAliases, { 'acme-mail': 'acme', 'side-mail': 'side' });
    assert.ok(!JSON.stringify(data).includes('pass'), 'no credentials');
  });
});

describe('new drafts and the sendFrom guard', () => {
  it('several profiles and none given: 400 "which profile?"', async () => {
    const { status, data } = await api('POST', '/api/mails', draft);
    assert.equal(status, 400);
    assert.match(data.error, /Which profile\?/);
  });

  it("a profile's draft goes from its first sending mailbox, with the profile's signature stored", async () => {
    const { status, data } = await api('POST', '/api/mails', { ...draft, profile: 'acme' });
    assert.equal(status, 201, JSON.stringify(data));
    const m = data.created[0];
    assert.equal(m.profile, 'acme');
    assert.equal(m.mailbox, 'main');
    assert.equal(m.signature, 'acme');
    const side = (await api('POST', '/api/mails', { ...draft, profile: 'side' })).data.created[0];
    assert.deepEqual([side.mailbox, side.signature], ['shared', 'short']);
    const personal = (await api('POST', '/api/mails', { ...draft, profile: 'personal' })).data.created[0];
    assert.deepEqual([personal.mailbox, personal.signature], ['shared', null]);
  });

  it('from a mailbox outside the profile: 409, also inside a batch (nothing created)', async () => {
    const before = (await api('GET', '/api/mails?status=all')).data.length;
    const one = await api('POST', '/api/mails', { ...draft, profile: 'acme', from: 'shared' });
    assert.equal(one.status, 409);
    assert.match(one.data.error, /mailbox shared is not one profile acme sends from/);
    const batch = await api('POST', '/api/mails', [{ ...draft, profile: 'acme' }, { ...draft, profile: 'personal', from: 'alice@acme.example' }]);
    assert.equal(batch.status, 409);
    assert.match(batch.data.error, /^Mail 2 of 2: /);
    assert.equal((await api('GET', '/api/mails?status=all')).data.length, before);
  });

  it('from alone picks the profile only when exactly one sends from it', async () => {
    assert.equal((await api('POST', '/api/mails', { ...draft, from: 'main' })).data.created[0].profile, 'acme');
    assert.equal((await api('POST', '/api/mails', { ...draft, from: 'shared' })).status, 400);
  });

  it('an unknown profile or signature is a 400', async () => {
    assert.equal((await api('POST', '/api/mails', { ...draft, profile: 'nope' })).status, 400);
    const bad = await api('POST', '/api/mails', { ...draft, profile: 'acme', signature: 'fancy' });
    assert.equal(bad.status, 400);
    assert.match(bad.data.error, /Unknown signature "fancy"/);
  });
});

describe('signatures', () => {
  it('the preview shows the stored signature, its cid image served from /signatures/<name>/', async () => {
    const m = (await api('POST', '/api/mails', { ...draft, profile: 'acme' })).data.created[0];
    const preview = await api('GET', `/api/mails/${m.id}/preview`);
    assert.match(preview.data, /ACME-SIGNATURE/);
    assert.match(preview.data, /src="\/signatures\/acme\/logo\.png"/);
    assert.match((await api('GET', `/api/mails/${m.id}/text`)).data, /ACME-SIGNATURE/);
    const img = await fetch(`${base}/signatures/acme/logo.png`);
    assert.equal(img.status, 200);
    assert.equal(img.headers.get('content-type'), 'image/png');
    assert.equal((await fetch(`${base}/signatures/nope/logo.png`)).status, 404);
    assert.equal((await fetch(`${base}/signatures/acme/signature.html`)).status, 404);
    assert.equal((await fetch(`${base}/signatures/acme/..%2F..%2Fconfig.json`)).status, 404);
    assert.equal((await fetch(`${base}/signatures/constructor/x.png`)).status, 404);
  });

  it('signature null (or "none") gives no signature', async () => {
    for (const signature of [null, 'none']) {
      const m = (await api('POST', '/api/mails', { ...draft, profile: 'acme', signature })).data.created[0];
      assert.equal(m.signature, null);
      const preview = (await api('GET', `/api/mails/${m.id}/preview`)).data;
      assert.ok(!/SIGNATURE/.test(preview), 'no signature in the preview');
      assert.equal((await api('GET', `/api/mails/${m.id}/text`)).data, 'Hello Bob\n');
    }
  });
});

describe('updates', () => {
  it('a new mailbox outside the profile, or a profile that does not send from the mailbox: 409', async () => {
    const m = (await api('POST', '/api/mails', { ...draft, profile: 'acme' })).data.created[0];
    const from = await api('PATCH', `/api/mails/${m.id}`, { from: 'shared' });
    assert.equal(from.status, 409);
    const profile = await api('PATCH', `/api/mails/${m.id}`, { profile: 'side' });
    assert.equal(profile.status, 409);
    assert.match(profile.data.error, /mailbox main is not one profile side sends from/);
    assert.equal((await api('GET', `/api/mails/${m.id}`)).data.profile, 'acme', 'unchanged');
  });

  it('moving profile and mailbox together re-resolves the signature; resending the same from keeps a chosen one', async () => {
    const m = (await api('POST', '/api/mails', { ...draft, profile: 'acme' })).data.created[0];
    const moved = await api('PATCH', `/api/mails/${m.id}`, { profile: 'side', from: 'shared' });
    assert.equal(moved.status, 200, JSON.stringify(moved.data));
    assert.deepEqual([moved.data.profile, moved.data.mailbox, moved.data.signature], ['side', 'shared', 'short']);
    assert.equal((await api('PATCH', `/api/mails/${m.id}`, { signature: 'none' })).data.signature, null);
    const same = await api('PATCH', `/api/mails/${m.id}`, { from: 'shared', subject: 'Hi again' });
    assert.equal(same.data.signature, null, 'the UI resends "from" on every save');
  });
});

describe('approve', () => {
  it('sending from the CLI is off unless CLI_SEND is "1"', async () => {
    const id = (await api('POST', '/api/mails', { ...draft, profile: 'acme' })).data.created[0].id;
    const check = await api('GET', `/api/mails/${id}/send`);
    assert.equal(check.status, 403);
    assert.match(check.data.error, /CLI_SEND/);
    assert.equal((await api('POST', `/api/mails/${id}/send`, { code: '000000' })).status, 403);
    assert.equal((await api('GET', `/api/mails/${id}`)).data.status, 'draft');
  });

  it('a mail outside its profile sending mailboxes (hand-edited file) is refused with 409', async () => {
    const one = await api('POST', '/api/mails/50/approve', {});
    assert.equal(one.status, 409);
    assert.match(one.data.error, /Cannot approve #50: mailbox main is not one profile side sends from/);
    const bulk = await api('POST', '/api/approve', { ids: [50] });
    assert.equal(bulk.status, 409);
  });

  it('a mail from before profiles gets its mailbox default profile and goes out (dry run)', async () => {
    assert.equal((await api('GET', '/api/mails/51')).data.profile, 'acme');
    const res = await api('POST', '/api/mails/51/approve', {});
    assert.equal(res.status, 200, JSON.stringify(res.data));
    let status = '';
    for (let i = 0; i < 50 && status !== 'sent'; i++) {
      await new Promise((r) => setTimeout(r, 200));
      status = (await api('GET', '/api/mails/51')).data.status;
    }
    assert.equal(status, 'sent');
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'data', 'mails', '000051.json'), 'utf8'));
    assert.equal(saved.profile, 'acme', 'the derived profile is saved with the next record');
    assert.match(fs.readFileSync(path.join(home, 'data', 'mails', '000051.eml'), 'utf8'), /ACME-SIGNATURE/);
  });
});

describe('routing', () => {
  it('POST /api/routing validates and stores an override', async () => {
    assert.equal((await api('POST', '/api/routing', { messageId: 'not-an-id', profile: 'side' })).status, 400);
    assert.equal((await api('POST', '/api/routing', { messageId: '<a@b.example>', profile: 'nope' })).status, 400);
    assert.equal((await api('POST', '/api/routing', { messageId: '<a@b.example>', profile: 'side', rememberSender: true })).status, 404, 'unknown sender');
    const ok = await api('POST', '/api/routing', { messageId: 'a@b.example', profile: 'side' });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.messageId, '<a@b.example>');
    const stored = JSON.parse(fs.readFileSync(path.join(home, 'data', 'routing.json'), 'utf8'));
    assert.deepEqual(stored, { messages: { '<a@b.example>': 'side' }, senders: {} });
  });
});

describe('quick replies API', () => {
  it('is off on a dry-run instance unless QUICK_REPLY=1, and says so; the presets are in the status', async () => {
    const { data } = await api('GET', '/api/status');
    assert.equal(data.quickReply.enabled, false);
    assert.equal(data.quickReply.preset, 'opus-low');
    assert.ok(data.quickReply.presets.some((p: { id: string }) => p.id === 'opus-medium'));
    assert.equal(data.quickReply.running, 0);
    const off = await api('POST', '/api/quick-replies', { ref: '<a@b.example>', notes: 'Thanks' });
    assert.equal(off.status, 409);
    assert.match(off.data.error, /Quick replies are off/);
    assert.deepEqual((await api('GET', '/api/quick-replies')).data, { runs: [] });
  });

  it('validates the request before anything runs', async () => {
    assert.equal((await api('POST', '/api/quick-replies', { ref: '<a@b.example>', to: 'eve@example.com' })).status, 400, 'no recipients from the client');
    assert.equal((await api('POST', '/api/quick-replies', { notes: 'x' })).status, 400, 'a ref is needed');
    assert.equal((await api('POST', '/api/mails/50/quick-reply', { instruction: 'shorter', body: 'x' })).status, 400);
    assert.equal((await api('POST', '/api/quick-replies/nope/cancel', {})).status, 404);
    const res = await fetch(`${base}/api/quick-replies`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
    assert.equal(res.status, 415, 'mutating routes stay JSON-only');
  });
});
