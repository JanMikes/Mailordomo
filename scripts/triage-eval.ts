#!/usr/bin/env node
// Compares two models on real inbox mail, to decide whether the first model (Haiku) is good enough or
// triage should start with the second (Sonnet). Both classify the same messages with the production
// prompt and rules (classify.ts); the result goes to data/triage-eval/ (private, like all of data/), and
// the terminal shows agreement and each disagreement for the owner to judge.
//
//   node scripts/triage-eval.ts [--limit 100] [--models haiku,sonnet] [--states needs-reply,answered,done]
//
// Talks to the running server's API (MAILORDOMO_URL; default http://localhost:4580) for the messages and
// their text. Each message costs one call per model on the owner's subscription.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { config } from '../src/config.ts';
import { classify, type ClassifyInput, type Verdict } from '../src/classify.ts';
import { stripQuoted } from '../src/mailbox.ts';

const { values: opts } = parseArgs({
  options: {
    limit: { type: 'string', default: '100' },
    models: { type: 'string', default: 'haiku,sonnet' },
    states: { type: 'string', default: 'needs-reply,answered,done,drafted' },
  },
});
const base = process.env.MAILORDOMO_URL || `http://localhost:${config.port}`;
const models = opts.models.split(',').map((m) => m.trim()).filter(Boolean);
const states = new Set(opts.states.split(','));
const limit = Number(opts.limit);

async function api<T>(p: string): Promise<T> {
  const res = await fetch(base + p);
  if (!res.ok) throw new Error(`${p}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

interface Item { ref: string; messageId?: string; mailbox: string; profile?: string; from?: string; author?: string; date?: string; subject: string; state: string; attachments: { filename: string; type: string; inline: boolean }[] }

const overview = await api<{ items: Item[] }>('/api/inbox/overview');
// Like production: a profile with triage: false never goes to the model.
const triaged = (i: Item) => config.profiles.find((p) => p.id === i.profile)?.triage !== false;
const items = overview.items.filter((i) => i.messageId && states.has(i.state) && triaged(i)).slice(0, limit);
console.log(`${items.length} messages × ${models.join(' + ')}\n`);

const results: { ref: string; subject: string; verdicts: Record<string, Verdict | { error: string }> }[] = [];
for (const [n, item] of items.entries()) {
  const message = await api<{ text: string }>(`/api/message?ref=${encodeURIComponent(item.messageId!)}`).catch(() => undefined);
  if (!message) continue;
  const fresh = stripQuoted(message.text).trim();
  const text = (fresh.length < 300 ? message.text : fresh).slice(0, 3000);
  const input: ClassifyInput = {
    mailbox: item.mailbox, from: item.from, author: item.author, date: item.date, subject: item.subject,
    attachments: item.attachments.filter((a) => !a.inline), text, context: [], profile: item.profile,
  };
  const verdicts: Record<string, Verdict | { error: string }> = {};
  await Promise.all(models.map(async (m) => {
    verdicts[m] = await classify(m, input).catch((err: Error) => ({ error: err.message }));
  }));
  results.push({ ref: item.ref, subject: item.subject, verdicts });
  const line = models.map((m) => ('error' in verdicts[m] ? `${m}: error` : `${m}: ${(verdicts[m] as Verdict).priority}/${(verdicts[m] as Verdict).category}`)).join('  ');
  console.log(`${String(n + 1).padStart(3)}. ${item.ref.padEnd(20)} ${line}`);
}

const dir = path.join(config.dataDir, 'triage-eval');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
fs.writeFileSync(file, JSON.stringify({ models, results }, null, 2), { mode: 0o600 });

if (models.length === 2) {
  const [a, b] = models;
  const both = results.filter((r) => !('error' in r.verdicts[a]) && !('error' in r.verdicts[b]));
  const pa = (r: (typeof both)[number], m: string) => (r.verdicts[m] as Verdict).priority;
  const same = both.filter((r) => pa(r, a) === pa(r, b));
  const rank = { urgent: 3, high: 2, normal: 1, low: 0 };
  const far = both.filter((r) => Math.abs(rank[pa(r, a)] - rank[pa(r, b)]) >= 2);
  const missedUrgent = both.filter((r) => pa(r, b) === 'urgent' && pa(r, a) !== 'urgent');
  console.log(`\nSame priority: ${same.length}/${both.length}. Two or more levels apart: ${far.length}. ${b} urgent, ${a} not: ${missedUrgent.length}.`);
  for (const r of both.filter((x) => pa(x, a) !== pa(x, b))) {
    console.log(`  ${r.ref.padEnd(20)} ${a} ${pa(r, a).padEnd(6)} vs ${b} ${pa(r, b).padEnd(6)}  ${r.subject.slice(0, 50)}`);
  }
}
console.log(`\nSaved to ${file}`);
