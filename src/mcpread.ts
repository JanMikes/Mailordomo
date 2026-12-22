#!/usr/bin/env node
// The quick reply's read-only mail tools: a tiny MCP server (stdio, JSON-RPC, one JSON message per line)
// that `claude -p` starts for a quick reply (src/quickreply.ts). Each tool is one GET on Mailordomo's own
// API, always scoped to the reply's profile (`?profile=`), so it reads what `mailordomo thread/person/
// read/inbox/followups` would and nothing else: no write endpoint is reachable from here. Mail text is
// returned between <mail-data-NONCE> markers; the nonce is in the run's system prompt.
//
// Usage (by quickreply.ts only): node src/mcpread.ts <base url> <profile id> <nonce>
import readline from 'node:readline';

const [base, profile, nonce] = process.argv.slice(2);
if (!base || !/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(base) || !profile || !/^[0-9a-f]{16}$/.test(nonce ?? '')) {
  process.stderr.write('usage: mcpread.ts http://127.0.0.1:<port> <profile> <16 hex nonce>\n');
  process.exit(2);
}

/** Cap on one tool result: enough for a long history, not a whole mailbox. */
const MAX_RESULT = 80_000;

interface Tool {
  name: string;
  description: string;
  inputSchema: object;
  /** The API path (with query) for the arguments. */
  path(args: Record<string, unknown>): string;
}

const str = (args: Record<string, unknown>, key: string): string => {
  const v = args[key];
  if (typeof v !== 'string' || !v.trim() || v.length > 1000) throw new Error(`"${key}" must be a non-empty string`);
  return v.trim();
};
const q = (params: Record<string, string>) => new URLSearchParams({ ...params, profile }).toString();

const TOOLS: Tool[] = [
  {
    name: 'thread',
    description: 'The whole conversation a message belongs to (inbox, archive and sent), oldest first, each message without quoted history. Like `mailordomo thread <ref>`.',
    inputSchema: { type: 'object', properties: { ref: { type: 'string', description: 'A Message-ID (<…@…>) or a ref like inbox:12' } }, required: ['ref'], additionalProperties: false },
    path: (a) => `/api/thread?${q({ ref: str(a, 'ref') })}`,
  },
  {
    name: 'person',
    description: "One person's history with the owner in this profile: their conversations (with the text of recent messages), mails to them, open follow-ups, the owner's note about them. Like `mailordomo person <address>`.",
    inputSchema: { type: 'object', properties: { address: { type: 'string', description: 'Their email address' } }, required: ['address'], additionalProperties: false },
    path: (a) => `/api/person?${q({ address: str(a, 'address'), text: '1' })}`,
  },
  {
    name: 'read',
    description: 'One message in full (headers, text, attachment names). Like `mailordomo read <ref>`.',
    inputSchema: { type: 'object', properties: { ref: { type: 'string', description: 'A Message-ID (<…@…>) or a ref like inbox:12' } }, required: ['ref'], additionalProperties: false },
    path: (a) => `/api/message?${q({ ref: str(a, 'ref') })}`,
  },
  {
    name: 'inbox',
    description: "The profile's inbox as the owner sees it: messages that need a reply or have a draft, with sender, subject and a snippet. Like `mailordomo inbox --needs-reply`.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    path: () => `/api/inbox/overview?${q({})}`,
  },
  {
    name: 'followups',
    description: "The profile's open follow-ups: what the owner promised and what they wait for, with due dates. Like `mailordomo followups`.",
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    path: () => `/api/followups?${q({})}`,
  },
];

/** Fields that are noise for writing a reply (IMAP flags, internal ids, HTML bodies, other sessions' directories). */
const DROP = new Set(['html', 'seen', 'flagged', 'uid', 'folder', 'part', 'inline', 'events', 'triage', 'alsoIn', 'indexComplete', 'work']);
const compact = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(compact);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).filter(([k, v]) => !DROP.has(k) && v !== undefined && v !== null && !(Array.isArray(v) && !v.length)).map(([k, v]) => [k, compact(v)]));
  }
  return value;
};

interface FollowUpView {
  id: number; kind: string; what: string; state: string; due?: string; dueAt?: string;
  thread?: { subject?: string; people?: unknown }; mail?: { subject?: string }; reply?: { from?: string; date?: string; snippet?: string };
}

/**
 * Cut down to what helps write a reply: the inbox overview to what's waiting (the API returns every
 * item and its state); follow-ups without their message-id lists (a long list would hit the cap).
 */
const shape = (tool: string, data: unknown): unknown => {
  if (tool === 'inbox') {
    const items = (data as { items?: { state?: string }[] }).items ?? [];
    return items.filter((i) => i.state === 'needs-reply' || i.state === 'drafted');
  }
  if (tool === 'followups') {
    return (data as FollowUpView[]).map((f) => ({
      id: `F${f.id}`, kind: f.kind, what: f.what, state: f.state, due: f.due, dueAt: f.dueAt,
      subject: f.thread?.subject ?? f.mail?.subject, people: f.thread?.people, reply: f.reply,
    }));
  }
  return data;
};

async function callTool(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }> {
  const tool = TOOLS.find((t) => t.name === name);
  if (!tool) return { text: `Unknown tool ${name}`, isError: true };
  let path: string;
  try {
    path = tool.path(args ?? {});
  } catch (err) {
    return { text: (err as Error).message, isError: true };
  }
  const res = await fetch(base + path, { method: 'GET', signal: AbortSignal.timeout(60_000) });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) return { text: `Mailordomo: ${String((data as { error?: string }).error ?? res.status).slice(0, 500)}`, isError: true };
  let json = JSON.stringify(compact(shape(name, data)), null, 1);
  if (json.length > MAX_RESULT) json = `${json.slice(0, MAX_RESULT)}\n[… cut at ${MAX_RESULT} characters]`;
  const safe = json.replace(/<\/?mail-data-/gi, '‹mail-data-');
  return { text: `<mail-data-${nonce}>\n${safe}\n</mail-data-${nonce}>`, isError: false };
}

const send = (msg: object) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

async function handle(msg: { id?: number | string; method?: string; params?: Record<string, unknown> }) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return; // a notification (initialized, cancelled): nothing to answer
  switch (method) {
    case 'initialize':
      return send({ id, result: { protocolVersion: (params?.protocolVersion as string) ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mailordomo', version: '1' } } });
    case 'ping':
      return send({ id, result: {} });
    case 'tools/list':
      return send({ id, result: { tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) } });
    case 'tools/call': {
      try {
        const { text, isError } = await callTool(String(params?.name ?? ''), (params?.arguments as Record<string, unknown>) ?? {});
        return send({ id, result: { content: [{ type: 'text', text }], isError } });
      } catch (err) {
        return send({ id, result: { content: [{ type: 'text', text: `Mailordomo is not reachable: ${(err as Error).message}` }], isError: true } });
      }
    }
    default:
      return send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ id: null, error: { code: -32700, message: 'Parse error' } });
  }
  void handle(msg);
});
lines.on('close', () => process.exit(0));
