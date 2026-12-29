// Reports of jobs that ran while Mailordomo didn't: the CLI leaves them in <home>/report-outbox/, the server takes them
// in at the next start. Apart from reports.ts because the CLI must not load the server's configuration.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const outboxDir = (home: string) => path.join(home, 'report-outbox');

/** Called by the CLI when nobody listens: the report waits in the home folder for the next start. */
export function queueReport(home: string, payload: Record<string, unknown>): string {
  const dir = outboxDir(home);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${Date.now()}-${randomUUID().slice(0, 8)}.json`);
  fs.writeFileSync(`${file}.tmp`, JSON.stringify({ at: new Date().toISOString(), payload }), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  return file;
}

/** What waits in the outbox, oldest first. `payload` is undefined for a file that can't be read. */
export function queuedReports(home: string): { file: string; at?: Date; payload?: Record<string, unknown>; raw: string }[] {
  let files: string[] = [];
  try {
    files = fs.readdirSync(outboxDir(home)).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return [];
  }
  return files.map((f) => {
    const file = path.join(outboxDir(home), f);
    const raw = fs.readFileSync(file, 'utf8');
    try {
      const { at, payload } = JSON.parse(raw) as { at?: string; payload?: Record<string, unknown> };
      const date = at && !Number.isNaN(Date.parse(at)) ? new Date(at) : undefined;
      return { file, at: date, payload: payload && typeof payload === 'object' ? payload : undefined, raw };
    } catch {
      return { file, raw };
    }
  });
}
