// Helpers of the CLI (bin/mailordomo.ts): which profile a command runs in, the argv of `secret set`, and
// the Claude Code session it runs in (claudeSession, the only one that reads files: the transcript's start). No side effects at import and no src/config.ts (that loads the home and asks the
// Keychain), so tests can import them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { KEYCHAIN_SERVICE } from './configload.ts';

/** Where the profile came from. Only `flag` is an explicit choice for an existing mail or a reply. */
export type ProfileSource = 'flag' | 'env' | 'alias' | 'cwd' | 'none';

export interface ProfileRepos {
  id: string;
  /** Absolute paths (the server expands `~` and globs); a pattern still containing a glob is matched as one. */
  repos: string[];
}

export interface ResolveInput {
  /** --profile */
  flag?: string;
  /** MAILORDOMO_PROFILE */
  env?: string;
  /** The name the CLI was invoked as (basename of argv[1], e.g. an `acme-mail` symlink). */
  invokedAs?: string;
  cwd: string;
  /** config.json `cliAliases` (plus every profile's `aliases`), as GET /api/profiles returns them. */
  cliAliases?: Record<string, string>;
  profiles?: ProfileRepos[];
}

/**
 * The Claude Code session this command runs in (its CLAUDE_CODE_SESSION_ID), with the directory to resume
 * it from: where the session was started, which is what `claude --resume` goes by, not the shell's current
 * one. It's read from the start of the session's transcript; without one, the current directory.
 */
export function claudeSession(env: NodeJS.ProcessEnv, cwd: string): { id: string; cwd: string } | undefined {
  const id = env.CLAUDE_CODE_SESSION_ID;
  if (!id || !/^[0-9a-f-]{36}$/i.test(id)) return undefined;
  const projects = path.join(env.CLAUDE_CONFIG_DIR || path.join(env.HOME || os.homedir(), '.claude'), 'projects');
  try {
    for (const dir of fs.readdirSync(projects)) {
      const file = path.join(projects, dir, `${id}.jsonl`);
      if (!fs.existsSync(file)) continue;
      const fd = fs.openSync(file, 'r');
      const head = Buffer.alloc(256 * 1024);
      const n = fs.readSync(fd, head, 0, head.length, 0);
      fs.closeSync(fd);
      for (const line of head.toString('utf8', 0, n).split('\n')) {
        let start: unknown;
        try {
          start = (JSON.parse(line) as { cwd?: unknown }).cwd;
        } catch {
          continue; // cut off at the end of what was read
        }
        if (typeof start === 'string' && start) return { id, cwd: start };
      }
    }
  } catch {
    // no transcripts here
  }
  return { id, cwd };
}

/** The command name without a script extension: `/x/bin/mailordomo.ts` → `mailordomo`. */
export const invokedName = (argv1: string | undefined): string => path.basename(argv1 ?? '').replace(/\.(ts|js|mjs)$/, '');

const GLOB = /[*?[{]/;

/** `dir` is `root` or inside it (whole path segments: /a/b is not inside /a/bc). */
export function isInside(dir: string, root: string): boolean {
  const rel = path.relative(root, dir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * The profile whose repo contains `cwd`; the longest (most specific) repo wins, a tie goes to the
 * first profile. A repo with a glob matches the cwd or any of its parents.
 */
export function profileForCwd(cwd: string, profiles: ProfileRepos[]): string | undefined {
  const dir = path.resolve(cwd);
  let best: { id: string; length: number } | undefined;
  for (const p of profiles) {
    for (const raw of p.repos) {
      const repo = path.resolve(raw);
      let root: string | undefined;
      if (GLOB.test(repo)) {
        for (let d = dir; ; d = path.dirname(d)) {
          if (path.matchesGlob(d, repo)) {
            root = d;
            break;
          }
          if (path.dirname(d) === d) break;
        }
      } else if (isInside(dir, repo)) root = repo;
      if (root !== undefined && (!best || root.length > best.length)) best = { id: p.id, length: root.length };
    }
  }
  return best?.id;
}

/**
 * The profile a command runs in: --profile, then MAILORDOMO_PROFILE, then the invoked name if it is a
 * CLI alias, then the cwd inside one of a profile's repos, else none (reads show every profile).
 */
export function resolveProfile(input: ResolveInput): { profile?: string; source: ProfileSource } {
  if (input.flag) return { profile: input.flag, source: 'flag' };
  if (input.env) return { profile: input.env, source: 'env' };
  const aliases = input.cliAliases ?? {};
  if (input.invokedAs && Object.hasOwn(aliases, input.invokedAs)) return { profile: aliases[input.invokedAs], source: 'alias' };
  const byCwd = profileForCwd(input.cwd, input.profiles ?? []);
  if (byCwd) return { profile: byCwd, source: 'cwd' };
  return { source: 'none' };
}

/**
 * `security` arguments that store a mailbox password in the Keychain. `-w` comes last and without a
 * value, so `security` itself asks for the password: it never passes through argv, Node or a log.
 */
export const secretSetArgv = (mailboxId: string): string[] => ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', mailboxId, '-w'];
