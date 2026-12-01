// What the web UI (public/index.html) relies on, over HTTP on a dry-run server with the fake test home:
// the page itself, the profiles and signature names, the per-profile counts of /api/status, the signature
// picker's PATCH, the errors the "Move to profile…" form shows, and `replies` on inbox items.
// Nothing reaches a mail server (fake mailboxes without passwords, MAILORDOMO_KEYCHAIN=0).
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { foreignAddresses, makeHome, REPO, removeHome, testEnv } from './helpers.ts';

const home = makeHome();
const port = 40_000 + Math.floor(Math.random() * 9_000);
const base = `http://127.0.0.1:${port}`;
let server: ChildProcess;
let log = '';

before(async () => {
  server = spawn(process.execPath, [path.join(REPO, 'src', 'server.ts')], { env: testEnv(home, { MAILER_PORT: String(port) }), stdio: ['ignore', 'pipe', 'pipe'] });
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
  try {
    return { status: res.status, data: JSON.parse(text) };
  } catch {
    return { status: res.status, data: text };
  }
}

const draft = (profile: string, to: string) => ({ to, subject: `Hi from ${profile}`, body: 'Hello', profile, allowDuplicate: true });
const created = async (body: unknown) => {
  const r = await api('POST', '/api/mails', body);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.created[0];
};

describe('the page', () => {
  it('is Mailordomo, with no real address or local path in it', async () => {
    const page = await api('GET', '/');
    assert.equal(page.status, 200);
    assert.match(page.data, /<title>Mailordomo<\/title>/);
    assert.deepEqual(foreignAddresses(page.data), []);
    assert.ok(!page.data.includes('/Users/'));
  });
});

describe('profiles for the switcher, badges and pickers', () => {
  it('/api/profiles has each profile label, mailboxes and sending mailboxes, and the signature names; no credentials', async () => {
    const { data } = await api('GET', '/api/profiles');
    const byId = Object.fromEntries(data.profiles.map((p: any) => [p.id, p]));
    assert.deepEqual(Object.keys(byId), ['acme', 'personal', 'side']);
    assert.equal(byId.side.label, 'Side project');
    assert.deepEqual(byId.acme.mailboxes, ['main', 'helper']);
    assert.deepEqual(byId.acme.sendFrom, ['main']);
    // "Move to profile…" offers the profiles that contain the message's mailbox.
    assert.deepEqual(data.profiles.filter((p: any) => p.mailboxes.includes('shared')).map((p: any) => p.id), ['personal', 'side']);
    assert.deepEqual(data.signatures, ['acme', 'short']);
    assert.doesNotMatch(JSON.stringify(data), /password|"pass"|smtpPass/i);
  });

  it('/api/status stays unscoped (every mailbox) and counts each profile', async () => {
    await created(draft('acme', 'bob@example.com'));
    await created(draft('side', 'carol@side.example'));
    await created(draft('side', 'dave@side.example'));
    const { data } = await api('GET', '/api/status');
    assert.deepEqual(data.mailboxes.map((mb: any) => mb.id), ['main', 'helper', 'shared']);
    assert.equal(data.profiles.acme.label, 'Acme');
    assert.equal(data.profiles.acme.counts.draft, 1);
    assert.equal(data.profiles.side.counts.draft, 2);
    assert.equal(data.profiles.personal.counts.draft, 0);
    for (const p of Object.values<any>(data.profiles)) {
      assert.equal(typeof p.inbox.needsReply, 'number');
      assert.equal(typeof p.followUps.attention, 'number');
    }
  });

  it('every listed mail says its profile and signature, and ?profile= lists only that one', async () => {
    const side = (await api('GET', '/api/mails?status=all&profile=side')).data;
    assert.equal(side.length, 2);
    assert.ok(side.every((m: any) => m.profile === 'side' && m.signature === 'short' && m.mailbox === 'shared'));
  });
});

describe('the signature picker', () => {
  it('PATCH {signature} changes the preview (and updatedAt, which reloads it); null removes it', async () => {
    const m = await created(draft('acme', 'erin@example.com'));
    assert.equal(m.signature, 'acme');
    assert.match((await api('GET', `/api/mails/${m.id}/preview`)).data, /ACME-SIGNATURE/);

    const short = (await api('PATCH', `/api/mails/${m.id}`, { signature: 'short' })).data;
    assert.equal(short.signature, 'short');
    assert.notEqual(short.updatedAt, m.updatedAt);
    const preview = (await api('GET', `/api/mails/${m.id}/preview`)).data;
    assert.match(preview, /SHORT-SIGNATURE/);
    assert.doesNotMatch(preview, /ACME-SIGNATURE/);

    const none = (await api('PATCH', `/api/mails/${m.id}`, { signature: null })).data;
    assert.equal(none.signature, null);
    assert.doesNotMatch((await api('GET', `/api/mails/${m.id}/preview`)).data, /SIGNATURE/);
  });

  it('a From outside the profile sending mailboxes is a 409 with a reason the editor shows', async () => {
    const m = await created(draft('acme', 'frank@example.com'));
    const r = await api('PATCH', `/api/mails/${m.id}`, { from: 'shared', body: 'Changed' });
    assert.equal(r.status, 409);
    assert.match(r.data.error, /shared/);
    assert.equal((await api('GET', `/api/mails/${m.id}`)).data.body, 'Hello');
  });
});

describe('"Move to profile…"', () => {
  it('routes a message; "always for this sender" needs it in the inbox view, else a 404 with the reason', async () => {
    const remember = await api('POST', '/api/routing', { messageId: '<gone@side.example>', profile: 'side', rememberSender: true });
    assert.equal(remember.status, 404);
    assert.match(remember.data.error, /not in the inbox view/);
    assert.equal((await api('POST', '/api/routing', { messageId: '<gone@side.example>', profile: 'nope' })).status, 400);
    const moved = await api('POST', '/api/routing', { messageId: '<gone@side.example>', profile: 'side', rememberSender: false });
    assert.equal(moved.status, 200);
    assert.equal(moved.data.profile, 'side');
    assert.equal((await api('POST', '/api/routing', { messageId: '<gone@side.example>', profile: null })).status, 200);
  });
});

describe('replies on inbox items', () => {
  // Without IMAP the inbox view stays empty here, so this only pins the shape the UI reads.
  it('every overview item carries `replies`', async () => {
    for (const p of ['/api/inbox/overview', '/api/inbox/overview?profile=side']) {
      const { status, data } = await api('GET', p);
      assert.equal(status, 200);
      assert.ok(Array.isArray(data.items));
      for (const i of data.items) assert.ok(Array.isArray(i.replies));
    }
  });
});
