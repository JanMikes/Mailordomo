// One `claude -p` run on the owner's subscription, locked down: triage (classify.ts) runs it with no tools
// at all, quick replies (quickreply.ts) with read-only ones (Read/Grep/Glob in the profile's repos, and
// Mailordomo's read-only mail tools). The model only ever answers with JSON for a given schema; what
// happens with that answer is decided by the caller, never by the model.
import { spawn, type ChildProcess } from 'node:child_process';

/** The CLI failed (not the input): not logged in, rate limited, timed out, an unknown session. */
export class ClaudeError extends Error {}
/** The run worked, but there's no structured answer. */
export class NoAnswer extends Error {}

export interface ClaudeRun {
  bin: string;
  model: string;
  /** --effort: low, medium, high, … (none: the CLI's default). */
  effort?: string;
  system: string;
  prompt: string;
  schema: object;
  cwd: string;
  timeoutSeconds: number;
  /** Keep the conversation so it can be resumed: a new session with this id… */
  sessionId?: string;
  /** …or the next turn of an existing one. Neither: nothing is saved (--no-session-persistence). */
  resume?: string;
  /** Display name of a new session (`claude --resume` lists it). */
  name?: string;
  /** Called with the child right after it starts, so the caller can kill it (cancel, shutdown). */
  onSpawn?: (child: ChildProcess) => void;
  /** Read-only tools for the run; none: no tools at all. */
  readOnly?: ReadOnlyTools;
}

/**
 * What a read-only run may use. `--tools` limits the built-in tools to these; `--permission-mode
 * dontAsk` denies everything not allowed (reads outside the working directories included), with
 * nobody there to ask; `--setting-sources ""` means no allow rules of the owner's apply.
 */
export interface ReadOnlyTools {
  /** Built-in tools, read-only ones only (e.g. Read, Grep, Glob). */
  builtin: ('Read' | 'Grep' | 'Glob')[];
  /** More directories the tools may read (--add-dir), besides the cwd. */
  addDirs: string[];
  /** Deny rules (e.g. secret files), which win over everything. */
  deny: string[];
  /** MCP servers (--mcp-config JSON) and the tools allowed from them (e.g. "mcp__mailordomo"). */
  mcpConfig?: object;
  allow: string[];
}

export interface ClaudeResult {
  output: unknown;
  sessionId?: string;
}

/**
 * Only what the CLI needs to find its login. Not the mailer's own environment: it may hold mailbox
 * passwords (MAILBOX_<ID>_PASSWORD), and an ANTHROPIC_API_KEY would switch it from the subscription to API billing.
 * Auto-memory is off: the owner's notes from other sessions in that repo stay out of a run on untrusted mail.
 */
export function childEnv(): NodeJS.ProcessEnv {
  const keep = ['HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'CLAUDE_CONFIG_DIR'];
  const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' };
  for (const k of keep) if (process.env[k]) env[k] = process.env[k];
  return env;
}

/**
 * The locked-down flags: no settings files (so no hooks, plugins or permission rules from the owner's
 * setup), no skills or commands, only the MCP servers given here, our own system prompt. Without
 * `readOnly`: no tools at all and --safe-mode; with it: only those read-only tools, dontAsk.
 */
export function claudeArgs(run: Omit<ClaudeRun, 'bin' | 'prompt' | 'cwd' | 'timeoutSeconds' | 'onSpawn'>): string[] {
  return [
    '-p',
    '--model', run.model,
    ...(run.effort ? ['--effort', run.effort] : []),
    '--output-format', 'json',
    '--json-schema', JSON.stringify(run.schema),
    '--system-prompt', run.system,
    '--tools', run.readOnly ? run.readOnly.builtin.join(',') : '',
    '--strict-mcp-config',
    ...(run.readOnly
      ? [
          '--permission-mode', 'dontAsk',
          ...(run.readOnly.mcpConfig ? ['--mcp-config', JSON.stringify(run.readOnly.mcpConfig)] : []),
          ...(run.readOnly.allow.length ? ['--allowedTools', run.readOnly.allow.join(',')] : []),
          ...(run.readOnly.deny.length ? ['--disallowedTools', run.readOnly.deny.join(',')] : []),
          ...run.readOnly.addDirs.flatMap((d) => ['--add-dir', d]),
        ]
      : []),
    '--setting-sources', '',
    '--disable-slash-commands',
    // --safe-mode also turns off MCP servers, so only a run without tools gets it (no CLAUDE.md, plugins
    // or hooks); a read-only run has none of those either through --setting-sources "".
    ...(run.readOnly ? [] : ['--safe-mode']),
    ...(run.resume ? ['--resume', run.resume] : run.sessionId ? ['--session-id', run.sessionId] : ['--no-session-persistence']),
    ...(run.name && !run.resume ? ['--name', run.name] : []),
  ];
}

/** Runs the CLI and returns its structured output; throws ClaudeError (CLI trouble) or NoAnswer. */
export function runClaude(run: ClaudeRun): Promise<ClaudeResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(run.bin, claudeArgs(run), { cwd: run.cwd, env: childEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    run.onSpawn?.(child);
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(() => reject(new ClaudeError(`claude timed out after ${run.timeoutSeconds} s`)));
    }, run.timeoutSeconds * 1000);
    child.stdout.on('data', (d: Buffer) => { if (stdout.length < 1_000_000) stdout += d; });
    child.stderr.on('data', (d: Buffer) => { if (stderr.length < 10_000) stderr += d; });
    child.on('error', (err) => finish(() => reject(new ClaudeError(`can't run ${run.bin}: ${err.message} (set CLAUDE_BIN)`))));
    child.on('close', (code, signal) =>
      finish(() => {
        if (signal && code === null) return reject(new ClaudeError(`claude was stopped (${signal})`));
        // Error texts are the CLI's own (login, limits); still capped, never logged with the prompt.
        const short = (s: string) => s.replace(/\s+/g, ' ').trim().slice(0, 200);
        let out: { is_error?: boolean; subtype?: string; result?: string; structured_output?: unknown; api_error_status?: number | null; session_id?: string } | undefined;
        try {
          out = JSON.parse(stdout);
        } catch {
          // not JSON: use stderr (or stdout, where -p prints e.g. "No conversation found") below
        }
        if (!out) return reject(new ClaudeError(`claude exited with ${code}: ${short(stderr) || short(stdout) || 'no output'}`));
        if (out.is_error || out.subtype !== 'success') return reject(new ClaudeError(`claude: ${short(out.result ?? out.subtype ?? 'error')}${out.api_error_status ? ` (${out.api_error_status})` : ''}`));
        if (out.structured_output === undefined) return reject(new NoAnswer('no structured output'));
        resolve({ output: out.structured_output, sessionId: typeof out.session_id === 'string' ? out.session_id : undefined });
      }),
    );
    child.stdin.on('error', () => {
      // the CLI exited early; reported by "close"
    });
    child.stdin.end(run.prompt);
  });
}
