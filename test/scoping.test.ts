// Scoped reads over HTTP (?profile=<id>) on a dry-run server: two profiles (personal, side) share the
// fake mailbox "shared". Mailbox data is seeded on disk before the start (header index, a follow-up on
// a message); nothing reaches a mail server. Also the CLI's profile resolution end to end.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { makeHome, REPO, removeHome, testEnv } from './helpers.ts';

const home = makeHome();
const port = 40_000 + Math.floor(Math.random() * 9_000);
const base = `http://127.0.0.1:${port}`;
let server: ChildProcess;
let log = '';

const entry = (uid: number, fields: Record<string, unknown>) => ({ uid, references: [], to: [], cc: [], subject: '', seen: true, answered: false, flagged: false, ...fields });
const day = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();

/** The header index of "shared": a question from a side.example address, the owner's reply to it (from Apple Mail), mom's mail. */
function seedIndex() {
  const dir = path.join(home, 'data', 'cache', 'index', 'shared');
  fs.mkdirSync(dir, { recursive: true });
  const entries = [
    entry(1, { messageId: '<q@side.example>', from: 'Carol <carol@side.example>', to: ['alice@mail.example'], subject: 'Question', date: day(5) }),
    entry(2, { messageId: '<r@mail.example>', inReplyTo: '<q@side.example>', references: ['<q@side.example>'], from: 'Alice <alice@mail.example>', to: ['Carol <carol@side.example>'], subject: 'Re: Question', date: day(4) }),
    entry(3, { messageId: '<m@example.net>', from: 'Mom <mom@example.net>', to: ['alice@mail.example'], subject: 'Sunday', date: day(3) }),
  ];
  const folder = { path: 'INBOX', name: 'INBOX', uidValidity: '1', complete: true, entries: Object.fromEntries(entries.map((e) => [e.uid, e])) };
  const file = `${crypto.createHash('sha1').update('INBOX').digest('hex').slice(0, 16)}.json`;
  fs.writeFileSync(path.join(dir, file), JSON.stringify(folder));
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ folders: ['INBOX'], syncedAt: new Date().toISOString() }));
}

/** F1: waiting for Carol's answer, made on her message (before follow-ups stored a profile). */
function seedFollowUp() {
  const dir = path.join(home, 'data', 'followups');
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  const f = {
    id: 1, kind: 'expect', status: 'open', what: "Carol's answer", due: '5d', dueAt: new Date(Date.now() + 5 * 86_400_000).toISOString(),
    thread: { subject: 'Question', people: ['Carol <carol@side.example>'], messageIds: ['<q@side.example>'], anchor: '<q@side.example>' },
    mailbox: 'shared', createdAt: now, updatedAt: now, startedAt: now, replySince: now, events: [],
  };
  fs.writeFileSync(path.join(dir, '000001.json'), JSON.stringify(f));
  // F2: long overdue, and Carol has answered.
  const answered = { ...f, id: 2, what: 'the signed offer', due: '2026-01-05', dueAt: '2026-01-05T08:00:00.000Z', reply: { ref: 'shared:INBOX:1', messageId: '<q@side.example>', from: 'Carol <carol@side.example>', date: now, snippet: 'Signed.' } };
  fs.writeFileSync(path.join(dir, '000002.json'), JSON.stringify(answered));
}

/** Mails stored before the start: a sent personal reply and a side draft answering the same message, a
 * mail whose profile is no longer configured, and a side reply that covers a side message. */
function seedMails() {
  const dir = path.join(home, 'data', 'mails');
  fs.mkdirSync(dir, { recursive: true });
  const now = new Date().toISOString();
  const reply = (messageId: string) => ({ messageId, references: [], from: 'Carol <carol@side.example>', date: day(6), subject: 'Order', mailbox: 'shared', quote: false, text: '', html: '' });
  const mail = (id: number, fields: Record<string, unknown>) =>
    fs.writeFileSync(path.join(dir, `${String(id).padStart(6, '0')}.json`), JSON.stringify({ id, status: 'draft', mailbox: 'shared', cc: [], bcc: [], body: 'x', createdAt: now, updatedAt: now, attempts: 0, events: [], ...fields }));
  mail(900, { profile: 'personal', status: 'sent', sentAt: now, messageId: '<sent900@mail.example>', to: ['olga@example.com'], subject: 'Re: Order', reply: reply('<order@side.example>') });
  mail(901, { profile: 'side', to: ['pat@example.com'], subject: 'Re: Order', reply: reply('<order@side.example>') });
  mail(902, { profile: 'retired', to: ['quinn@example.com'], subject: 'Old profile' });
  mail(903, { profile: 'side', to: ['tom@example.com'], subject: 'Re: Order', reply: reply('<order2@side.example>'), covers: [{ messageId: '<q@side.example>', mailbox: 'shared', subject: 'Question' }] });
}

before(async () => {
  seedIndex();
  seedFollowUp();
  seedMails();
  fs.mkdirSync(path.join(home, 'profiles', 'acme'), { recursive: true });
  fs.writeFileSync(path.join(home, 'profiles', 'acme', 'context.md'), 'ACME-CONTEXT: sign off as Alice.\n');
  fs.mkdirSync(path.join(home, 'profiles', 'personal'), { recursive: true });
  fs.symlinkSync('/etc/hosts', path.join(home, 'profiles', 'personal', 'context.md'));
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
    // text
  }
  return { status: res.status, data };
}

const draft = (profile: string, to = 'bob@example.com', extra: Record<string, unknown> = {}) => ({ to, subject: `Hi from ${profile}`, body: 'Hello', profile, allowDuplicate: true, ...extra });
const created = async (body: unknown) => {
  const r = await api('POST', '/api/mails', body);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  return r.data.created[0];
};

describe('?profile on read endpoints', () => {
  it('an unknown profile is a 400 everywhere (before any mailbox is touched)', async () => {
    const gets = ['/api/search?q=carol', '/api/mails', '/api/inbox', '/api/inbox/overview', '/api/thread?ref=inbox:1', '/api/threads', '/api/person?address=carol@side.example', '/api/followups', '/api/followups/1', '/api/message?ref=inbox:1', '/api/status'];
    for (const p of gets) {
      const r = p === '/api/threads' ? await api('POST', p, { needsReply: true, profile: 'nope' }) : await api('GET', `${p}${p.includes('?') ? '&' : '?'}profile=nope`);
      assert.equal(r.status, 400, `${p}: ${JSON.stringify(r.data)}`);
      assert.match(r.data.error, /Unknown profile "nope"/);
    }
  });

  it('/api/inbox refuses a mailbox outside the profile', async () => {
    const r = await api('GET', '/api/inbox?profile=side&mailbox=main');
    assert.equal(r.status, 400);
    assert.match(r.data.error, /not in profile side/);
  });

  it('/api/inbox/overview without a profile has every mailbox, with one only its own', async () => {
    assert.deepEqual((await api('GET', '/api/inbox/overview')).data.mailboxes, ['main', 'helper', 'shared']);
    assert.deepEqual((await api('GET', '/api/inbox/overview?profile=side')).data.mailboxes, ['shared']);
  });
});

describe('/api/mails', () => {
  it('lists only the profile mails; without a profile, all of them', async () => {
    const ids = { acme: (await created(draft('acme'))).id, side: (await created(draft('side'))).id, personal: (await created(draft('personal'))).id };
    const side = (await api('GET', '/api/mails?profile=side')).data;
    assert.ok(side.length >= 1);
    assert.ok(side.every((m: { profile: string }) => m.profile === 'side'));
    assert.ok(side.some((m: { id: number }) => m.id === ids.side));
    const all = (await api('GET', '/api/mails')).data.map((m: { id: number }) => m.id);
    for (const id of Object.values(ids)) assert.ok(all.includes(id));
  });
});

describe('the duplicate check stays within a profile', () => {
  it("another profile's mail to the same person is no duplicate; the same profile's is", async () => {
    await created(draft('personal', 'dave@example.com', { allowDuplicate: false }));
    await created(draft('side', 'dave@example.com', { allowDuplicate: false }));
    const again = await api('POST', '/api/mails', draft('side', 'dave@example.com', { allowDuplicate: false }));
    assert.equal(again.status, 400);
    assert.match(again.data.error, /possible duplicate of #\d+/);
  });

  it('within a batch too', async () => {
    const both = await api('POST', '/api/mails', [draft('side', 'erin@example.com', { allowDuplicate: false }), draft('personal', 'erin@example.com', { allowDuplicate: false })]);
    assert.equal(both.status, 201, JSON.stringify(both.data));
    const same = await api('POST', '/api/mails', [draft('acme', 'frank@example.com', { allowDuplicate: false }), draft('acme', 'frank@example.com', { allowDuplicate: false })]);
    assert.equal(same.status, 400);
    assert.match(same.data.error, /mail 1 of this batch/);
  });

  it('the overlaps shown on a draft are the same profile only', async () => {
    const a = await created(draft('personal', 'gina@example.com'));
    const b = await created(draft('side', 'gina@example.com'));
    assert.deepEqual((await api('GET', `/api/mails/${b.id}`)).data.overlaps, []);
    assert.deepEqual((await api('GET', `/api/mails/${a.id}`)).data.overlaps, []);
  });
});

describe('/api/followups', () => {
  let sideMail: number;
  let personalMail: number;

  before(async () => {
    sideMail = (await created(draft('side', 'carol@side.example'))).id;
    personalMail = (await created(draft('personal', 'mom@example.net'))).id;
  });

  it("one made on a message takes that message's profile (from the header index)", async () => {
    const f = (await api('GET', '/api/followups/1')).data;
    assert.equal(f.profile, 'side');
  });

  it('a follow-up on a mail keeps the mail profile; another expected profile is refused', async () => {
    const wrong = await api('POST', '/api/followups', { mailId: sideMail, kind: 'promise', what: 'send the list', due: '3d', profile: 'personal' });
    assert.equal(wrong.status, 409);
    assert.match(wrong.data.error, /belongs to profile side, not personal/);
    const ok = await api('POST', '/api/followups', { mailId: sideMail, kind: 'promise', what: 'send the list', due: '3d', profile: 'side' });
    assert.equal(ok.status, 201, JSON.stringify(ok.data));
    assert.equal(ok.data.profile, 'side');
  });

  it('lists only the profile follow-ups; one of another profile is a 404', async () => {
    const side = (await api('GET', '/api/followups?profile=side')).data;
    assert.ok(side.some((f: { id: number }) => f.id === 1));
    assert.ok(side.every((f: { profile: string }) => f.profile === 'side'));
    assert.deepEqual((await api('GET', '/api/followups?profile=personal')).data, []);
    assert.equal((await api('GET', '/api/followups/1?profile=personal')).status, 404);
    assert.equal((await api('GET', '/api/followups/1?profile=side')).status, 200);
    assert.ok((await api('GET', '/api/followups')).data.length >= 2, 'all without a profile');
  });

  it("a mail can't resolve another profile's follow-up", async () => {
    const r = await api('POST', '/api/mails', draft('personal', 'hank@example.com', { resolves: ['F1'] }));
    assert.equal(r.status, 400);
    assert.match(r.data.error, /F1 belongs to profile side/);
    const patch = await api('PATCH', '/api/followups/1', { resolvedBy: personalMail });
    assert.equal(patch.status, 400);
    assert.match(patch.data.error, /can't resolve F1/);
    assert.equal((await api('PATCH', '/api/followups/1', { resolvedBy: sideMail })).status, 200);
  });
});

describe('snoozing a follow-up', () => {
  it('undo brings back an overdue date and the reply the snooze set aside', async () => {
    const pick = (f: Record<string, unknown>) => [f.state, f.due, f.dueAt, f.reply, f.setAside, f.replySince];
    const before = (await api('GET', '/api/followups/2')).data;
    assert.equal(before.state, 'replied');
    const snoozed = await api('POST', '/api/followups/2/snooze', { due: '3wd' });
    assert.equal(snoozed.status, 200, JSON.stringify(snoozed.data));
    assert.equal(snoozed.data.state, 'upcoming');
    assert.equal(snoozed.data.reply, undefined);
    const back = await api('POST', '/api/followups/2/unsnooze', {});
    assert.equal(back.status, 200, JSON.stringify(back.data));
    assert.deepEqual(pick(back.data), pick(before));
  });

  it('is refused twice, and after another change', async () => {
    assert.equal((await api('POST', '/api/followups/2/unsnooze', {})).status, 400);
    await api('POST', '/api/followups/2/snooze', { due: '3wd' });
    await api('PATCH', '/api/followups/2', { note: 'called them' });
    const r = await api('POST', '/api/followups/2/unsnooze', {});
    assert.equal(r.status, 400);
    assert.match(r.data.error, /changed since/);
  });
});

describe('/api/search', () => {
  const find = async (q: string, profile = '') => (await api('GET', `/api/search?q=${encodeURIComponent(q)}${profile ? `&profile=${profile}` : ''}`)).data;

  it('finds a conversation once, by subject or person, without regard to case and accents', async () => {
    const bySubject = await find('QUÉSTION');
    assert.equal(bySubject.conversations.length, 1, JSON.stringify(bySubject));
    assert.deepEqual([bySubject.conversations[0].anchor, bySubject.conversations[0].person, bySubject.conversations[0].count], ['<r@mail.example>', 'carol@side.example', 2]);
    assert.deepEqual(bySubject.people, [], 'nobody is called that');
    const byPerson = await find('carol question');
    assert.equal(byPerson.conversations.length, 1);
    assert.deepEqual((await find('carol')).people.map((p: { address: string }) => p.address), ['carol@side.example']);
  });

  it("never returns another profile's mail", async () => {
    assert.equal((await find('question', 'side')).conversations.length, 1);
    assert.deepEqual(await find('question', 'personal'), { ...(await find('nothing like this')), conversations: [], people: [] });
    assert.deepEqual((await find('carol', 'personal')).people, []);
    assert.equal((await find('sunday', 'side')).conversations.length, 0);
    assert.equal((await find('sunday', 'personal')).conversations.length, 1);
  });

  it('needs two characters and a known profile', async () => {
    assert.equal((await api('GET', '/api/search?q=a')).status, 400);
    assert.equal((await api('GET', '/api/search?q=carol&profile=nope')).status, 400);
  });
});

describe('/api/person', () => {
  it("history only from the profile's messages, the owner's own reply included", async () => {
    const side = (await api('GET', '/api/person?address=carol@side.example&profile=side')).data;
    assert.equal(side.stats.messages, 2, JSON.stringify(side.stats));
    assert.equal(side.conversations.length, 1);
    assert.ok(side.mails.every((m: { subject: string }) => m.subject === 'Hi from side'));
    const personal = (await api('GET', '/api/person?address=carol@side.example&profile=personal')).data;
    assert.equal(personal.stats.messages, 0);
    assert.deepEqual(personal.followUps, []);
    assert.equal((await api('GET', '/api/person?address=carol@side.example')).data.stats.messages, 2);
    assert.equal((await api('GET', '/api/person?address=mom@example.net&profile=personal')).data.stats.messages, 1);
    assert.equal((await api('GET', '/api/person?address=mom@example.net&profile=side')).data.stats.messages, 0);
  });
});

describe('/api/status', () => {
  it('counts per profile, and scoped counts with ?profile', async () => {
    const all = (await api('GET', '/api/status')).data;
    assert.deepEqual(Object.keys(all.profiles), ['acme', 'personal', 'side']);
    assert.equal(all.profiles.side.followUps.attention + all.profiles.side.counts.draft > 0, true);
    const side = (await api('GET', '/api/status?profile=side')).data;
    assert.equal(side.profile, 'side');
    assert.equal(side.counts.draft, all.profiles.side.counts.draft);
    assert.deepEqual(side.mailboxes.map((m: { id: string }) => m.id), ['shared']);
  });
});

describe('the same message answered twice counts across profiles', () => {
  it("a draft answering a message another profile's mail already answered: overlap shown, approving needs a confirmation", async () => {
    const mail = (await api('GET', '/api/mails/901')).data;
    assert.deepEqual(mail.overlaps.map((o: { id: number; why: string }) => [o.id, o.why]), [[900, 'same-message']]);
    const approve = await api('POST', '/api/mails/901/approve', {});
    assert.equal(approve.status, 409);
    assert.equal(approve.data.duplicate, true);
    assert.match(approve.data.error, /#901 may duplicate #900/);
  });
});

describe('a mail whose profile is no longer configured', () => {
  it("is listed under its mailbox's default profile, said in /api/status, and can't be approved", async () => {
    const mail = (await api('GET', '/api/mails/902')).data;
    assert.equal(mail.profile, 'personal');
    assert.equal(mail.staleProfile, 'retired');
    assert.ok((await api('GET', '/api/mails?profile=personal')).data.some((m: { id: number }) => m.id === 902));
    const status = (await api('GET', '/api/status')).data;
    assert.equal(status.warnings.length, 1);
    assert.match(status.warnings[0], /profile "retired" is not configured: #902 is shown under personal/);
    const approve = await api('POST', '/api/mails/902/approve', {});
    assert.equal(approve.status, 409);
    assert.match(approve.data.error, /its profile "retired" is not configured/);
  });
});

describe('?profile on one mail and its parts', () => {
  it('a mail of another profile is a 404 (preview, text, eml too); without ?profile nothing changes', async () => {
    for (const p of ['', '/preview', '/text', '/eml']) {
      assert.equal((await api('GET', `/api/mails/901${p}?profile=personal`)).status, 404, p);
      assert.equal((await api('GET', `/api/mails/901${p}?profile=side`)).status, 200, p);
      assert.equal((await api('GET', `/api/mails/901${p}`)).status, 200, p);
    }
    assert.equal((await api('GET', '/api/mails/901/attachments/x?profile=personal')).status, 404);
    assert.match((await api('GET', '/api/mails/901/attachments/x?profile=personal')).data.error, /not in profile personal/);
  });

  it("/api/folders and /api/cache only cover the profile's mailboxes", async () => {
    assert.equal((await api('GET', '/api/folders?profile=side&mailbox=main')).status, 404);
    assert.deepEqual(Object.keys((await api('GET', '/api/cache?profile=side')).data.index), ['shared']);
    assert.deepEqual(Object.keys((await api('GET', '/api/cache')).data.index), ['main', 'helper', 'shared']);
  });
});

describe('moving a mail to another profile', () => {
  it('is refused (409) while it covers a message, or resolves a follow-up, of its profile', async () => {
    const covers = await api('PATCH', '/api/mails/903', { profile: 'personal' });
    assert.equal(covers.status, 409);
    assert.match(covers.data.error, /covers <q@side\.example>/);
    const resolving = await created(draft('side', 'rita@example.com', { resolves: ['F1'] }));
    const resolves = await api('PATCH', `/api/mails/${resolving.id}`, { profile: 'personal' });
    assert.equal(resolves.status, 409);
    assert.match(resolves.data.error, /resolves F1/);
    // Nothing of side attached: the move is fine.
    const free = await created(draft('side', 'sam@example.com'));
    assert.equal((await api('PATCH', `/api/mails/${free.id}`, { profile: 'personal' })).status, 200);
  });
});

describe('context', () => {
  it("serves a configured profile's context.md (null when there is none)", async () => {
    const acme = await api('GET', '/api/profiles/acme/context');
    assert.equal(acme.status, 200);
    assert.equal(acme.data.text, 'ACME-CONTEXT: sign off as Alice.\n');
    assert.equal(acme.data.path, path.join(home, 'profiles', 'acme', 'context.md'));
    assert.equal((await api('GET', '/api/profiles/side/context')).data.text, null);
  });

  it('names no other file: unknown ids, traversal, prototype keys, symlinks out of the home', async () => {
    for (const id of ['nope', '..%2F..%2Fconfig.json', '..', 'constructor', '__proto__', '%2Fetc%2Fhosts']) {
      const r = await fetch(`${base}/api/profiles/${id}/context`);
      assert.equal(r.status, 404, id);
    }
    const linked = await api('GET', '/api/profiles/personal/context');
    assert.equal(linked.status, 400);
    assert.match(linked.data.error, /outside the home folder/);
  });
});

describe('the CLI picks the profile', () => {
  const cli = (args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) => {
    const r = spawnSync(process.execPath, [path.join(REPO, 'bin', 'mailordomo.ts'), ...args], {
      cwd: opts.cwd ?? os.tmpdir(),
      env: testEnv(home, { MAILORDOMO_URL: base, ...opts.env }),
      encoding: 'utf8',
    });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const profilesIn = (out: string) => [...new Set(out.split('\n').flatMap((l) => l.match(/^\[(\w+)\] #/)?.[1] ?? []))].sort();

  it('none: every profile, each line tagged, said once on stderr', () => {
    const r = cli(['list']);
    assert.equal(r.code, 0, r.err);
    assert.deepEqual(profilesIn(r.out), ['acme', 'personal', 'side']);
    assert.equal(r.err.match(/Showing all profiles/g)?.length, 1);
  });

  it('--profile, MAILORDOMO_PROFILE and a profile repo as cwd scope the list (no tags then)', () => {
    const ids = async (profile: string) => (await api('GET', `/api/mails?profile=${profile}`)).data.map((m: { id: number }) => `#${m.id}`);
    const listed = (out: string) => out.split('\n').flatMap((l) => l.match(/^(#\d+) /)?.[1] ?? []);
    return (async () => {
      assert.deepEqual(listed(cli(['list', '--profile', 'side']).out), await ids('side'));
      assert.deepEqual(listed(cli(['list'], { env: { MAILORDOMO_PROFILE: 'personal' } }).out), await ids('personal'));
      assert.deepEqual(listed(cli(['list', '--profile', 'side'], { env: { MAILORDOMO_PROFILE: 'personal' } }).out), await ids('side'), 'the flag wins');
      const inRepo = cli(['list'], { cwd: path.join(home, 'repos', 'b') });
      assert.deepEqual(listed(inRepo.out), await ids('acme'));
      assert.equal(inRepo.err, '');
    })();
  });

  it('context prints the owner, the profiles, the context.md and the rules', () => {
    const r = cli(['context'], { cwd: path.join(home, 'repos', 'a') });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Owner: Alice Example/);
    assert.match(r.out, /\* acme — Acme: Acme support and partners/);
    assert.match(r.out, /side — Side project/);
    assert.match(r.out, /ACME-CONTEXT: sign off as Alice\./);
    assert.match(r.out, /Send only from its sending mailboxes: main <alice@acme\.example>/);
    assert.match(r.out, /In effect: acme \(from the current directory/);
  });

  it('a new draft goes into the profile in effect', () => {
    const r = cli(['draft', '--to', 'ivan@example.com', '--subject', 'From the repo', '--body', 'Hi'], { cwd: path.join(home, 'repos', 'a') });
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /Created draft #\d+ \[acme\]/);
    const none = cli(['draft', '--to', 'ivan@example.com', '--subject', 'Nowhere', '--body', 'Hi', '--again']);
    assert.equal(none.code, 1);
    assert.match(none.err, /Which profile\?/);
  });

  it('secret set only checks the mailbox id in config.json (an unknown one stops before security runs)', () => {
    const r = cli(['secret', 'set', 'nope'], { env: { MAILORDOMO_URL: 'http://127.0.0.1:9' } });
    assert.equal(r.code, 1);
    assert.match(r.err, /No mailbox "nope" in .*config\.json \(have: main, helper, shared\)/);
  });
});
