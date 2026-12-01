// A local index of the headers of every message in each mailbox's conversation folders: who, subject,
// date, Message-ID and threading headers, by folder and UID. Thread lookups run on it instead of dozens
// of IMAP searches per conversation; Message-IDs are located without searching every folder.
// It's kept in sync incrementally (mailbox.ts › syncIndex) after each inbox poll and before interactive
// thread lookups. Stored per folder under data/cache/index/<mailbox>/ (private, gitignored).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';

export interface IndexEntry {
  uid: number;
  messageId?: string;
  inReplyTo?: string;
  references: string[];
  from?: string;
  to: string[];
  cc: string[];
  /** The Reply-To header's addresses (the author of a form mail). Missing on entries indexed before it was kept: filled in by later syncs. */
  replyTo?: string[];
  /**
   * Delivered-To / X-Original-To addresses (profile routing, `match.to`), so every view routes a message
   * the same way. Missing (not empty) on entries indexed before they were kept: filled in by later syncs.
   */
  deliveredTo?: string[];
  xOriginalTo?: string[];
  subject: string;
  /** Envelope date, else INTERNALDATE (ISO): for ordering. */
  date?: string;
  /** Envelope date only (ISO): part of the cache fingerprint. */
  envelopeDate?: string;
  /** As when it was indexed; not refreshed. */
  seen: boolean;
  answered: boolean;
  flagged: boolean;
}

export interface FolderIndex {
  path: string;
  name: string;
  specialUse?: string;
  uidValidity: string;
  entries: Record<string, IndexEntry>;
  /** Every UID in the folder is indexed (a first sync of a big folder fills in over a few syncs). */
  complete: boolean;
}

interface MailboxMeta {
  /** When a sync last checked every folder. */
  syncedAt?: string;
  folders: string[];
}

/** One located message. */
export interface Located {
  mailbox: string;
  folder: FolderIndex;
  entry: IndexEntry;
}

const fileName = (folderPath: string) => `${crypto.createHash('sha1').update(folderPath).digest('hex').slice(0, 16)}.json`;

export class MailIndex {
  private readonly dir: string;
  private folders = new Map<string, Map<string, FolderIndex>>();
  private meta = new Map<string, MailboxMeta>();
  /** Message-ID → where it is; rebuilt lazily after a change. */
  private byId?: Map<string, Located[]>;
  /** Goes up whenever an entry is added, changed or removed (for views derived from the index). */
  version = 0;

  constructor(dataDir = config.dataDir) {
    this.dir = path.join(dataDir, 'cache', 'index');
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (const mailbox of fs.readdirSync(this.dir)) {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(this.dir, mailbox, 'meta.json'), 'utf8')) as MailboxMeta;
        const folders = new Map<string, FolderIndex>();
        for (const p of meta.folders) {
          try {
            folders.set(p, JSON.parse(fs.readFileSync(path.join(this.dir, mailbox, fileName(p)), 'utf8')) as FolderIndex);
          } catch {
            // missing or damaged: synced again
          }
        }
        this.folders.set(mailbox, folders);
        // A folder that didn't load means the mailbox isn't fully indexed.
        this.meta.set(mailbox, folders.size === meta.folders.length ? meta : { folders: [...folders.keys()] });
      } catch {
        // not a mailbox dir, or no meta yet
      }
    }
  }

  private write(file: string, data: unknown) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  }

  folder(mailbox: string, folderPath: string): FolderIndex | undefined {
    return this.folders.get(mailbox)?.get(folderPath);
  }

  /** Inbox, archive, sent, then the rest: the order in which a message's copy is preferred (as conversationFolders). */
  folderList(mailbox: string): FolderIndex[] {
    const rank = (f: FolderIndex) => (f.path.toUpperCase() === 'INBOX' ? 0 : f.specialUse === '\\Archive' ? 1 : f.specialUse === '\\Sent' ? 2 : 3);
    return [...(this.folders.get(mailbox)?.values() ?? [])].sort((a, b) => rank(a) - rank(b));
  }

  /** Stores a folder (after a chunk of a sync). */
  saveFolder(mailbox: string, folder: FolderIndex) {
    const map = this.folders.get(mailbox) ?? new Map<string, FolderIndex>();
    map.set(folder.path, folder);
    this.folders.set(mailbox, map);
    this.write(path.join(this.dir, mailbox, fileName(folder.path)), folder);
    this.byId = undefined;
    this.version++;
  }

  /** Ends a sync that checked every folder: folders not listed any more are dropped. */
  finishSync(mailbox: string, folderPaths: string[], { checkedAll }: { checkedAll: boolean }) {
    const map = this.folders.get(mailbox) ?? new Map<string, FolderIndex>();
    for (const p of [...map.keys()]) {
      if (folderPaths.includes(p)) continue;
      map.delete(p);
      fs.rmSync(path.join(this.dir, mailbox, fileName(p)), { force: true });
      this.byId = undefined;
      this.version++;
    }
    this.folders.set(mailbox, map);
    const previous = this.meta.get(mailbox);
    const meta: MailboxMeta = { folders: [...map.keys()], syncedAt: checkedAll ? new Date().toISOString() : previous?.syncedAt };
    this.meta.set(mailbox, meta);
    this.write(path.join(this.dir, mailbox, 'meta.json'), meta);
  }

  syncedAt(mailbox: string): string | undefined {
    return this.meta.get(mailbox)?.syncedAt;
  }

  /** Every conversation folder of the mailbox is fully indexed. */
  complete(mailbox: string): boolean {
    const folders = this.folderList(mailbox);
    return !!this.meta.get(mailbox)?.syncedAt && folders.length > 0 && folders.every((f) => f.complete);
  }

  /** Forces the folder to be checked again at the next sync (a UID turned out to be stale). */
  invalidate(mailbox: string, folderPath: string) {
    const meta = this.meta.get(mailbox);
    if (meta) meta.syncedAt = undefined;
    const folder = this.folder(mailbox, folderPath);
    if (folder) folder.complete = false;
  }

  /** Drops one entry that turned out wrong (the next sync fetches that UID again) and forces a resync. */
  forget(mailbox: string, folderPath: string, uid: number) {
    const folder = this.folder(mailbox, folderPath);
    if (folder && folder.entries[uid]) {
      delete folder.entries[uid];
      this.saveFolder(mailbox, folder);
    }
    this.invalidate(mailbox, folderPath);
  }

  /** Every indexed message, in config order of the mailboxes. */
  *all(mailboxes: string[]): Generator<Located> {
    for (const mailbox of mailboxes) {
      for (const folder of this.folderList(mailbox)) {
        for (const entry of Object.values(folder.entries)) yield { mailbox, folder, entry };
      }
    }
  }

  /** Where a Message-ID is, in all indexed mailboxes. */
  find(messageId: string): Located[] {
    if (!this.byId) {
      this.byId = new Map();
      for (const [mailbox] of this.folders) {
        for (const l of this.all([mailbox])) {
          if (!l.entry.messageId) continue;
          const list = this.byId.get(l.entry.messageId) ?? [];
          list.push(l);
          this.byId.set(l.entry.messageId, list);
        }
      }
    }
    return this.byId.get(messageId) ?? [];
  }

  /** The message is in at least one indexed mailbox (for pruning the message cache). */
  has(messageId: string): boolean {
    return this.find(messageId).length > 0;
  }

  stats(mailbox: string) {
    const folders = this.folderList(mailbox);
    return { messages: folders.reduce((n, f) => n + Object.keys(f.entries).length, 0), folders: folders.length, complete: this.complete(mailbox), syncedAt: this.syncedAt(mailbox) };
  }

  clear() {
    fs.rmSync(this.dir, { recursive: true, force: true });
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.folders.clear();
    this.meta.clear();
    this.byId = undefined;
    this.version++;
  }
}

export const mailIndex = new MailIndex();
