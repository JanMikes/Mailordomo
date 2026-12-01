// Backup (src/backup.ts) on temp folders only: what goes into the archive, retention, and failures that
// are reported without throwing out of the timer.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { archiveName, Backup, backupEntries, prune } from '../src/backup.ts';

function scratch() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mailordomo-backup-test-'));
  const home = path.join(root, 'home');
  const write = (rel: string, text = 'x') => {
    fs.mkdirSync(path.dirname(path.join(home, rel)), { recursive: true });
    fs.writeFileSync(path.join(home, rel), text);
  };
  write('config.json', '{"owner":{}}');
  write('.env', 'not a real secret');
  write('signatures/acme/signature.html', '<div>Alice</div>');
  write('profiles/acme/context.md', '# Acme');
  write('data/mails/000001.json', '{}');
  write('data/audit.jsonl', '{}\n');
  write('data/cache/messages/abc.json', '{}');
  write('data/cache/index/main/meta.json', '{}');
  write('data/logs/server.log', 'log');
  // Decoys: only <data>/cache, <data>/logs and <home>/.env are left out, not anything with those names.
  write('data/mails/cache/keep.json', '{}');
  write('profiles/logs/context.md', 'keep');
  write('signatures/acme/.env', 'keep');
  return { root, home, out: path.join(root, 'backups') };
}

const listArchive = (file: string) =>
  execFileSync('tar', ['-tzf', file], { encoding: 'utf8' }).split('\n').filter(Boolean).map((l) => l.replace(/^\.\//, '').replace(/\/$/, '')).sort();

test('the archive has the home without data/cache, data/logs and .env', async () => {
  const { root, home, out } = scratch();
  try {
    const notes: string[] = [];
    const backup = new Backup({ home, dataDir: path.join(home, 'data'), dir: out, keep: 3, timezone: 'Europe/Prague', notify: (m) => notes.push(m), log: () => {}, now: () => new Date('2026-11-30T23:30:00Z') });
    const result = await backup.run();
    assert.equal(path.basename(result.file), 'mailordomo-2026-12-01.tar.gz'); // the day in the owner's time zone
    const names = listArchive(result.file);
    for (const kept of ['config.json', 'signatures/acme/signature.html', 'signatures/acme/.env', 'profiles/acme/context.md', 'profiles/logs/context.md', 'data/mails/000001.json', 'data/mails/cache/keep.json', 'data/audit.jsonl']) {
      assert.ok(names.includes(kept), `${kept} is in the archive`);
    }
    for (const left of ['.env', 'data/cache', 'data/logs', 'data/cache/messages/abc.json', 'data/logs/server.log']) {
      assert.ok(!names.includes(left), `${left} is not in the archive`);
    }
    assert.ok(!names.some((n) => n.startsWith('data/cache/') || n.startsWith('data/logs/') || n.includes('._')));
    assert.deepEqual(notes, []);
    assert.deepEqual(fs.readdirSync(out), ['mailordomo-2026-12-01.tar.gz']); // no temp file left
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a backup folder inside the home is not backed up into itself', () => {
  const { root, home } = scratch();
  try {
    const inner = path.join(home, 'backups');
    fs.mkdirSync(inner);
    fs.writeFileSync(path.join(inner, 'mailordomo-2026-11-01.tar.gz'), 'old');
    const entries = backupEntries(home, path.join(home, 'data'), inner);
    assert.ok(!entries.some((e) => e.startsWith('./backups')));
    assert.ok(entries.includes('./config.json'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('retention keeps the newest BACKUP_KEEP archives and touches nothing else', async () => {
  const { root, home, out } = scratch();
  try {
    fs.mkdirSync(out, { recursive: true });
    for (const day of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04']) fs.writeFileSync(path.join(out, `mailordomo-${day}.tar.gz`), 'old');
    fs.writeFileSync(path.join(out, 'notes.txt'), 'mine');
    fs.writeFileSync(path.join(out, 'mailordomo-latest.tar.gz'), 'not ours by name');
    const backup = new Backup({ home, dataDir: path.join(home, 'data'), dir: out, keep: 3, timezone: 'UTC', log: () => {}, now: () => new Date('2026-11-05T12:00:00Z') });
    const result = await backup.run();
    assert.deepEqual(result.removed.sort(), ['mailordomo-2026-11-01.tar.gz', 'mailordomo-2026-11-02.tar.gz']);
    assert.deepEqual(fs.readdirSync(out).sort(), ['mailordomo-2026-11-03.tar.gz', 'mailordomo-2026-11-04.tar.gz', 'mailordomo-2026-11-05.tar.gz', 'mailordomo-latest.tar.gz', 'notes.txt']);
    // keep 0 still keeps one
    assert.deepEqual(prune(out, 0).sort(), ['mailordomo-2026-11-03.tar.gz', 'mailordomo-2026-11-04.tar.gz']);
    assert.ok(fs.existsSync(path.join(out, 'mailordomo-2026-11-05.tar.gz')));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a failure is reported (log + one notification a day), never thrown out of check()', async () => {
  const { root, home } = scratch();
  try {
    const notes: string[] = [];
    const logs: string[] = [];
    let now = new Date('2026-11-30T08:00:00Z');
    // The backup "folder" is a file: mkdir fails.
    const blocked = path.join(root, 'blocked');
    fs.writeFileSync(blocked, 'a file');
    const backup = new Backup({ home, dataDir: path.join(home, 'data'), dir: path.join(blocked, 'sub'), keep: 3, timezone: 'UTC', notify: (m) => notes.push(m), log: (m) => logs.push(m), now: () => now });
    await assert.rejects(backup.run(), /ENOTDIR|not a directory/i);
    await backup.check(); // within 6 h of the failure: not tried again
    now = new Date('2026-11-30T15:00:00Z');
    await backup.check(); // tried again, fails again, but no second notification today
    assert.equal(notes.length, 1);
    assert.match(notes[0], /^Backup failed: /);
    assert.equal(logs.filter((l) => l.startsWith('Backup failed')).length, 2);
    assert.ok(backup.last?.error);

    // A required folder that doesn't exist (iCloud Drive off): refused, nothing created.
    const missing = path.join(root, 'no-icloud');
    const icloud = new Backup({ home, dataDir: path.join(home, 'data'), dir: path.join(missing, 'Backups', 'Mailordomo'), requireDir: missing, keep: 3, timezone: 'UTC', log: () => {}, notify: () => {} });
    await assert.rejects(icloud.run(), /doesn't exist/);
    assert.ok(!fs.existsSync(missing));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('archive names follow the owner\'s day', () => {
  assert.equal(archiveName(new Date('2026-06-30T22:30:00Z'), 'Europe/Prague'), 'mailordomo-2026-07-01.tar.gz');
  assert.equal(archiveName(new Date('2026-06-30T22:30:00Z'), 'UTC'), 'mailordomo-2026-06-30.tar.gz');
});

// POST /api/backup on a dry-run server: refused unless BACKUP=1 (with a BACKUP_DIR of its own).
async function withServer(extra: Record<string, string>, fn: (base: string) => Promise<void>) {
  const { spawn } = await import('node:child_process');
  const { makeHome, REPO, removeHome, testEnv } = await import('./helpers.ts');
  const home = makeHome();
  const port = 40_000 + Math.floor(Math.random() * 9_000);
  const server = spawn(process.execPath, [path.join(REPO, 'src', 'server.ts')], { env: testEnv(home, { MAILER_PORT: String(port), ...extra }), stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  server.stdout!.on('data', (d) => (log += d));
  server.stderr!.on('data', (d) => (log += d));
  try {
    for (let i = 0; i < 100 && !log.includes('listening'); i++) await new Promise((r) => setTimeout(r, 100));
    assert.match(log, /Mailordomo listening/, log);
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.kill('SIGKILL');
    removeHome(home);
  }
}

const post = (base: string, p: string) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });

test('POST /api/backup: off on a dry run, writes an archive with BACKUP=1', async () => {
  await withServer({}, async (base) => {
    const res = await post(base, '/api/backup');
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /off/);
  });
  const out = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'mailordomo-backup-out-'));
  try {
    await withServer({ BACKUP: '1', BACKUP_DIR: out, BACKUP_KEEP: '2' }, async (base) => {
      const res = await post(base, '/api/backup');
      const data = (await res.json()) as { file: string; entries: number };
      assert.equal(res.status, 200, JSON.stringify(data));
      assert.equal(path.dirname(data.file), out);
      assert.ok(listArchive(data.file).includes('config.json'));
      const status = (await (await fetch(`${base}/api/backup`)).json()) as { enabled: boolean; dir: string; keep: number; last: { file: string } };
      assert.deepEqual([status.enabled, status.dir, status.keep, status.last.file], [true, out, 2, data.file]);
    });
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});
