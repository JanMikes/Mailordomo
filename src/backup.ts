// Daily backup of the home folder: a tar.gz of <home> without data/cache (rebuilt from IMAP), data/logs
// and <home>/.env (secrets: the Keychain or the provider's app passwords are their backup), into
// BACKUP_DIR (default: iCloud Drive/Backups/Mailordomo) as mailordomo-YYYY-MM-DD.tar.gz, keeping the
// newest BACKUP_KEEP. A failure is logged and notified, never thrown out of the timer: a backup must not
// take the mailer down. Takes everything as options (no config import), so tests use temp folders only.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ICLOUD_DRIVE = path.join(os.homedir(), 'Library', 'Mobile Documents', 'com~apple~CloudDocs');
export const DEFAULT_BACKUP_DIR = path.join(ICLOUD_DRIVE, 'Backups', 'Mailordomo');

const ARCHIVE = /^mailordomo-(\d{4}-\d{2}-\d{2})\.tar\.gz$/;
const HOUR = 3600_000;

export class BackupError extends Error {}

export interface BackupOptions {
  home: string;
  /** The data folder; its cache/ and logs/ stay out. Only backed up when it is inside the home. */
  dataDir: string;
  /** Where the archives go (created if missing, unless `requireDir` is missing). */
  dir: string;
  /** How many archives to keep (at least 1). */
  keep: number;
  /** The owner's time zone: decides which day an archive is named after. */
  timezone: string;
  /** This folder must already exist (iCloud Drive for the default dir), else the backup fails instead of creating it. */
  requireDir?: string;
  notify?: (message: string) => void;
  log?: (message: string) => void;
  now?: () => Date;
}

export interface BackupResult {
  file: string;
  size: number;
  /** Files and folders in the archive. */
  entries: number;
  /** Older archives deleted by the retention. */
  removed: string[];
  at: string;
  notes: string[];
}

/** `mailordomo-2026-11-30.tar.gz` for the given moment's day in `timezone`. */
export function archiveName(date: Date, timezone: string): string {
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
  return `mailordomo-${day}.tar.gz`;
}

const inside = (p: string, parent: string) => {
  const rel = path.relative(parent, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/**
 * Paths (relative to the home, "./"-prefixed) that go into the archive, folders listed too (tar runs
 * without recursion). Left out: <home>/.env, <data>/cache, <data>/logs, and the backup folder itself.
 */
export function backupEntries(home: string, dataDir: string, backupDir: string): string[] {
  const skip = new Set<string>(['.env']);
  if (inside(dataDir, home)) {
    const data = path.relative(home, dataDir);
    for (const sub of ['cache', 'logs']) skip.add(path.join(data, sub));
  }
  if (inside(backupDir, home)) skip.add(path.relative(home, backupDir) || '.');
  const out: string[] = [];
  const walk = (rel: string) => {
    for (const entry of fs.readdirSync(path.join(home, rel), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = rel ? path.join(rel, entry.name) : entry.name;
      if (skip.has(child) || /[\n\r]/.test(child)) continue;
      // Leftovers of an interrupted backup into a folder inside the home.
      if (/^\.mailordomo-.*\.tmp$/.test(entry.name)) continue;
      // Our own archives, when BACKUP_DIR is the home (or a folder of it that isn't skipped above).
      if (ARCHIVE.test(entry.name) && path.join(home, rel) === path.resolve(backupDir)) continue;
      if (entry.isDirectory()) {
        out.push(`./${child}`);
        walk(child);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        out.push(`./${child}`);
      }
    }
  };
  walk('');
  return out;
}

function tar(args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    // COPYFILE_DISABLE: macOS tar would otherwise add ._ files with extended attributes.
    execFile('tar', args, { cwd, env: { ...process.env, COPYFILE_DISABLE: '1' }, timeout: 10 * 60_000, maxBuffer: 1024 * 1024 }, (err, _stdout, stderr) => {
      if (err) reject(new BackupError(`tar failed: ${(stderr || err.message).trim().split('\n').slice(-3).join(' ')}`));
      else resolve();
    });
  });
}

/** Deletes the oldest archives beyond `keep` (only files named like ours; never `protect`). */
export function prune(dir: string, keep: number, protect?: string): string[] {
  const archives = fs.readdirSync(dir).filter((n) => ARCHIVE.test(n)).sort().reverse();
  const removed: string[] = [];
  for (const name of archives.slice(Math.max(1, keep))) {
    if (name === protect) continue;
    fs.rmSync(path.join(dir, name), { force: true });
    removed.push(name);
  }
  return removed;
}

export class Backup {
  private readonly opts: BackupOptions;
  private running?: Promise<BackupResult>;
  private timer?: NodeJS.Timeout;
  private startTimer?: NodeJS.Timeout;
  private lastFailureAt = 0;
  private notifiedDay?: string;
  last?: { at: string; file?: string; size?: number; error?: string };

  constructor(opts: BackupOptions) {
    this.opts = opts;
  }

  private now = () => this.opts.now?.() ?? new Date();
  private log = (message: string) => (this.opts.log ?? console.log)(message);

  /** Makes one archive now (one at a time: a second call while one runs gets the same result). */
  run(): Promise<BackupResult> {
    this.running ??= this.make().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async make(): Promise<BackupResult> {
    const { home, dataDir, dir, timezone, requireDir } = this.opts;
    const keep = Math.max(1, this.opts.keep);
    const started = this.now();
    try {
      if (requireDir && !fs.existsSync(requireDir)) {
        throw new BackupError(`${requireDir} doesn't exist (iCloud Drive off?); set BACKUP_DIR to another folder, or BACKUP=0`);
      }
      fs.mkdirSync(dir, { recursive: true });
      const notes: string[] = [];
      if (!inside(dataDir, home)) notes.push(`the data folder (${dataDir}) is outside the home and is not in the backup`);
      const entries = backupEntries(home, dataDir, dir);
      const name = archiveName(started, timezone);
      const file = path.join(dir, name);
      const tmp = path.join(dir, `.${name}.${process.pid}.tmp`);
      const list = path.join(os.tmpdir(), `mailordomo-backup-${process.pid}-${Date.now()}.list`);
      fs.writeFileSync(list, entries.length ? `${entries.join('\n')}\n` : '');
      try {
        await tar(['-czf', tmp, '--no-recursion', '-T', list], home);
        fs.renameSync(tmp, file);
      } finally {
        fs.rmSync(list, { force: true });
        fs.rmSync(tmp, { force: true });
      }
      const removed = prune(dir, keep, name);
      const result: BackupResult = { file, size: fs.statSync(file).size, entries: entries.length, removed, at: started.toISOString(), notes };
      this.last = { at: result.at, file, size: result.size };
      this.lastFailureAt = 0;
      this.log(`Backup: ${file} (${Math.round(result.size / 1024)} KB, ${entries.length} entries)${removed.length ? `; removed ${removed.join(', ')}` : ''}`);
      return result;
    } catch (err) {
      const message = err instanceof BackupError ? err.message : `${(err as Error).message}`;
      this.last = { at: started.toISOString(), error: message };
      this.lastFailureAt = started.getTime();
      this.log(`Backup failed: ${message}`);
      // One notification per day at most, so a missing folder doesn't nag every hour.
      const day = archiveName(started, timezone);
      if (this.notifiedDay !== day) {
        this.notifiedDay = day;
        this.opts.notify?.(`Backup failed: ${message}`);
      }
      throw err instanceof BackupError ? err : new BackupError(message);
    }
  }

  /** Today's archive, if it's missing (and the last failure is over 6 h ago). Never throws. */
  async check(): Promise<void> {
    const today = archiveName(this.now(), this.opts.timezone);
    if (fs.existsSync(path.join(this.opts.dir, today))) return;
    if (this.lastFailureAt && this.now().getTime() - this.lastFailureAt < 6 * HOUR) return;
    await this.run().catch(() => {});
  }

  /** A minute after startup, then hourly: makes today's archive if there isn't one yet. */
  start() {
    this.startTimer = setTimeout(() => void this.check(), 60_000);
    this.timer = setInterval(() => void this.check(), HOUR);
    this.startTimer.unref();
    this.timer.unref();
  }

  stop() {
    clearTimeout(this.startTimer);
    clearInterval(this.timer);
  }
}
