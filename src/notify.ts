import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { config } from './config.ts';

const uiUrl = (hash?: string) => `http://localhost:${config.port}/${hash ? `#${hash}` : ''}`;

// Built by scripts/install.sh from notifier/notifier.applescript. Notifications shown by it carry the
// Mailordomo icon, and clicking one opens the UI. Plain osascript notifications belong to Script Editor
// (a click opens Script Editor), so they are only a fallback.
const notifierApp = path.join(config.root, 'build', 'Mailordomo.app');
const notificationDir = path.join(config.dataDir, 'notifications');

/**
 * The app reads notifications from the folder install.sh wrote into it (the installed data folder). Another
 * instance (a dev server with its own data folder) uses osascript, so its notifications never land in the
 * installed one's folder or open its URL.
 */
function appIsOurs(): boolean {
  try {
    return fs.readFileSync(path.join(notifierApp, 'Contents', 'Resources', 'notifications-dir'), 'utf8').trim() === notificationDir;
  } catch {
    return false;
  }
}

/** macOS notification; clicking it opens the UI (at the given mail, or at `hash` such as "f3"). */
export function notify(message: string, { title = 'Mailordomo', id, hash }: { title?: string; id?: number; hash?: string } = {}) {
  if (!config.notify || process.platform !== 'darwin') return;
  const oneLine = (text: string) => text.replace(/\s*\n\s*/g, ' ');
  const done = (err: Error | null) => err && console.error('Notification failed:', err.message);

  if (appIsOurs()) {
    fs.mkdirSync(notificationDir, { recursive: true });
    const file = path.join(notificationDir, `${Date.now()}-${Math.random().toString(36).slice(2, 8)}.txt`);
    fs.writeFileSync(file, `${oneLine(title)}\n${oneLine(message)}\n`);
    fs.writeFileSync(path.join(notificationDir, 'last-url'), uiUrl(hash ?? (id ? String(id) : undefined)));
    // -n: a fresh instance each time, so a notification is never swallowed by a running one.
    execFile('open', ['-n', '-g', notifierApp], done);
    return;
  }
  // Text goes through argv so no AppleScript escaping is needed.
  execFile('osascript', ['-e', 'on run argv', '-e', 'display notification (item 1 of argv) with title (item 2 of argv)', '-e', 'end run', message, title], done);
}

let pendingDrafts: number[] = [];
let draftTimer: NodeJS.Timeout | undefined;

/** Batches bursts of new drafts (Claude often creates many at once) into one notification. */
export function notifyNewDraft(id: number) {
  pendingDrafts.push(id);
  clearTimeout(draftTimer);
  draftTimer = setTimeout(() => {
    const ids = pendingDrafts;
    pendingDrafts = [];
    notify(ids.length === 1 ? `Draft #${ids[0]} is waiting for approval` : `${ids.length} new drafts are waiting for approval`, {
      id: ids[0],
      title: 'Mailordomo — new drafts',
    });
  }, 3000);
}
