// Message content on disk, by Message-ID. A message never changes once it exists (IMAP has no edit;
// only its flags, folder and UID do), so its body parts, once downloaded, can be reused: thread views,
// `mailordomo read`, inbox snippets and the batch `threads` command don't download them again.
// What's stored is the raw material (the MIME structure and the decoded text parts), not parsed text,
// so changing how bodies are turned into text never serves stale results.
// Lives in data/cache/ (private, gitignored, like the mail records). See docs/decisions.md.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MessageStructureObject } from 'imapflow';
import { config } from './config.ts';

const DAY = 86_400_000;

export interface CacheEntry {
  v: 1;
  messageId: string;
  /** Envelope date | sender | subject: a reused Message-ID with other content gets its own entry. */
  fingerprint: string;
  structure?: MessageStructureObject;
  /** Decoded text/plain and text/html parts by IMAP part number. */
  parts: Record<string, string>;
  cachedAt: string;
  usedAt: string;
}

/** What identifies the content besides the Message-ID (the envelope, not the per-copy INTERNALDATE). */
/** A header's line breaks undone: Seznam passes a long subject on as it was folded. */
export const unfold = (value: string) => value.replace(/\r?\n(?=[ \t])/g, '');

export const fingerprintOf = (m: { date?: string; from?: string; subject: string }) =>
  `${m.date ?? ''}|${(m.from?.match(/<([^>]+)>$/)?.[1] ?? m.from ?? '').toLowerCase()}|${unfold(m.subject)}`;

export class MessageCache {
  private readonly dir: string;
  private timer?: NodeJS.Timeout;
  /** Removes entries whose message is in no mailbox any more (set by the server once the index exists). */
  isGone?: (messageId: string) => boolean;

  constructor(dataDir = config.dataDir) {
    this.dir = path.join(dataDir, 'cache', 'messages');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // Keep mail bodies out of Spotlight (data/ sits in a normal, indexed folder).
    const noIndex = path.join(dataDir, 'cache', '.metadata_never_index');
    if (!fs.existsSync(noIndex)) fs.writeFileSync(noIndex, '');
  }

  private file(messageId: string, fingerprint: string) {
    return path.join(this.dir, `${crypto.createHash('sha1').update(`${messageId}\n${fingerprint}`).digest('hex')}.json`);
  }

  /** An entry exists (without reading it): for picking what to download in the background. */
  has(messageId: string, fingerprint: string): boolean {
    return fs.existsSync(this.file(messageId, fingerprint));
  }

  get(messageId: string | undefined, fingerprint: string): CacheEntry | undefined {
    if (!messageId) return undefined;
    try {
      const entry = JSON.parse(fs.readFileSync(this.file(messageId, fingerprint), 'utf8')) as CacheEntry;
      if (entry.messageId !== messageId || entry.fingerprint !== fingerprint) return undefined;
      // Recorded at most daily, so reading doesn't rewrite the file every time.
      if (Date.now() - Date.parse(entry.usedAt) > DAY) this.write({ ...entry, usedAt: new Date().toISOString() });
      return entry;
    } catch {
      return undefined;
    }
  }

  private write(entry: CacheEntry) {
    const target = this.file(entry.messageId, entry.fingerprint);
    fs.writeFileSync(`${target}.tmp`, JSON.stringify(entry), { mode: 0o600 });
    fs.renameSync(`${target}.tmp`, target);
  }

  /**
   * Adds the structure and/or parts to the entry. Only call it right after fetching the message by
   * UID in the same open folder and checking it is this Message-ID. Never throws: a cache is optional.
   */
  put(messageId: string | undefined, fingerprint: string, add: { structure?: MessageStructureObject; parts?: Record<string, string> }) {
    if (!messageId) return;
    try {
      const now = new Date().toISOString();
      const entry = this.get(messageId, fingerprint) ?? { v: 1, messageId, fingerprint, parts: {}, cachedAt: now, usedAt: now };
      // Another copy with a different MIME tree (e.g. a Sent copy vs the delivered one): part numbers
      // mean different things, so the old parts go.
      const otherTree = !!add.structure && !!entry.structure && JSON.stringify(add.structure) !== JSON.stringify(entry.structure);
      this.write({ ...entry, structure: add.structure ?? entry.structure, parts: { ...(otherTree ? {} : entry.parts), ...add.parts }, usedAt: now });
    } catch (err) {
      console.warn(`Message cache: couldn't store ${messageId}: ${(err as Error).message}`);
    }
  }

  stats(): { entries: number; bytes: number } {
    let entries = 0;
    let bytes = 0;
    for (const f of fs.readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      entries++;
      bytes += fs.statSync(path.join(this.dir, f)).size;
    }
    return { entries, bytes };
  }

  /**
   * Everything, or (`prune`) the entries whose message is in no mailbox any more. Age alone never removes
   * one: the cache is also the person view's history, built up once in the background. Returns how many.
   */
  clear({ prune = false } = {}): number {
    let removed = 0;
    for (const f of fs.readdirSync(this.dir)) {
      const full = path.join(this.dir, f);
      try {
        if (prune && f.endsWith('.json')) {
          const entry = JSON.parse(fs.readFileSync(full, 'utf8')) as CacheEntry;
          if (!this.isGone?.(entry.messageId)) continue;
        }
        fs.rmSync(full);
        removed++;
      } catch {
        // gone already, or unreadable (removed next time)
      }
    }
    return removed;
  }

  /** Prunes once an hour after start, then daily. */
  start() {
    const prune = () => {
      const removed = this.clear({ prune: true });
      if (removed) console.log(`Message cache: pruned ${removed} entries`);
    };
    setTimeout(prune, 3_600_000);
    this.timer = setInterval(prune, DAY);
  }

  stop() {
    clearInterval(this.timer);
  }
}

export const messageCache = new MessageCache();
