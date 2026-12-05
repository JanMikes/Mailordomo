// Profiles at runtime: which profile a message belongs to (profileOf), which mailboxes a profile's mail
// may go from (the sendFrom guard), which mailbox answers a reply, and which signature a mail gets.
// The rules are pure functions over the configuration (testable with any config); `Router` binds them to
// the server's store and the routing overrides in <data>/routing.json.
import fs from 'node:fs';
import path from 'node:path';
import { expandPath, type Config, type MailboxConfig, type ProfileConfig } from './configload.ts';
import type { Mail } from './store.ts';

/** The parts of the configuration the rules need. */
export type World = Pick<Config, 'profiles' | 'mailboxes'>;

/** Header fields a message is routed by (a Message, ScannedMessage or index entry has them). */
export interface RoutedMessage {
  messageId?: string;
  inReplyTo?: string;
  references?: string[];
  from?: string;
  /** A form mail's real author (Reply-To): the sender for the rules. */
  author?: string;
  to?: string[];
  cc?: string[];
  /** Delivered-To / X-Original-To. */
  deliveredTo?: string[];
  subject?: string;
}

/** The owner's routing choices: a message's profile, and senders whose mail always goes to a profile. */
export interface RoutingData {
  messages: Record<string, string>;
  senders: Record<string, string>;
}

/** 409: the mail would go out from a mailbox its profile doesn't send from. */
export class SendFromError extends Error {}
/** 400: the profile can't be determined, or doesn't exist. */
export class ProfileError extends Error {}

export const bareAddress = (a: string | undefined): string => (a ?? '').trim().replace(/^.*<([^>]+)>.*$/, '$1').trim().toLowerCase();

export const getProfile = (world: World, id: string | undefined): ProfileConfig | undefined => (id ? world.profiles.find((p) => p.id === id) : undefined);

/** Profiles that contain the mailbox (config order). */
export const candidateProfiles = (world: World, mailboxId: string): ProfileConfig[] => world.profiles.filter((p) => p.mailboxes.includes(mailboxId));

export function defaultProfileOf(world: World, mailboxId: string): string {
  return world.mailboxes.find((m) => m.id === mailboxId)?.defaultProfile ?? world.profiles[0].id;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A whole word or phrase in the text, case-insensitive; Unicode letters count as word characters (Czech too). */
export const hasWord = (text: string, word: string): boolean =>
  new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(word.trim())}(?![\\p{L}\\p{N}_])`, 'iu').test(text);

const domainMatches = (address: string, domain: string) => {
  const d = address.split('@')[1] ?? '';
  return d === domain || d.endsWith(`.${domain}`);
};

/**
 * The profile a message belongs to. Deterministic, from headers only:
 * 1. The owner's override for this Message-ID, 2. the thread (a referenced Message-ID that is one of our mails,
 * or has an override), 3. the only profile containing the mailbox, 4. among those: `match.to`, then the
 * sender (remembered senders, `match.from`, `match.domains`), then `match.keywords` in the subject,
 * 5. the mailbox's default profile. Every step's answer must be a profile containing the mailbox;
 * one pointing elsewhere is ignored (the message would vanish from every scoped view).
 */
export function profileOf(
  world: World,
  msg: RoutedMessage,
  mailboxId: string,
  lookup: { routing: RoutingData; mailProfile: (messageId: string) => string | undefined },
): string {
  const candidates = candidateProfiles(world, mailboxId);
  // A mailbox no longer configured: nothing can match; it falls to the first profile.
  if (!candidates.length) return world.profiles[0].id;
  const ok = (id: string | undefined): id is string => !!id && candidates.some((p) => p.id === id);

  const own = msg.messageId ? lookup.routing.messages[msg.messageId] : undefined;
  if (ok(own)) return own;

  // Newest first: In-Reply-To, then References from the end.
  const thread = [msg.inReplyTo, ...[...(msg.references ?? [])].reverse()].filter((id): id is string => !!id);
  for (const id of thread) {
    const mine = lookup.mailProfile(id);
    if (ok(mine)) return mine;
    const routed = lookup.routing.messages[id];
    if (ok(routed)) return routed;
  }

  if (candidates.length === 1) return candidates[0].id;

  const recipients = new Set([...(msg.to ?? []), ...(msg.cc ?? []), ...(msg.deliveredTo ?? [])].map(bareAddress).filter(Boolean));
  const byTo = candidates.find((p) => p.match.to.some((a) => recipients.has(a)));
  if (byTo) return byTo.id;

  const sender = bareAddress(msg.author ?? msg.from);
  if (sender) {
    const remembered = lookup.routing.senders[sender];
    if (ok(remembered)) return remembered;
    const byFrom = candidates.find((p) => p.match.from.includes(sender)) ?? candidates.find((p) => p.match.domains.some((d) => domainMatches(sender, d)));
    if (byFrom) return byFrom.id;
  }

  const subject = msg.subject ?? '';
  const byKeyword = subject ? candidates.find((p) => p.match.keywords.some((k) => hasWord(subject, k))) : undefined;
  if (byKeyword) return byKeyword.id;

  return ok(defaultProfileOf(world, mailboxId)) ? defaultProfileOf(world, mailboxId) : candidates[0].id;
}

/** Why a mail of `profileId` can't go out from `mailboxId`, if it can't. */
export function sendFromProblem(world: World, profileId: string | undefined, mailboxId: string): string | undefined {
  const profile = getProfile(world, profileId);
  if (!profile) return `its profile "${profileId ?? '(none)'}" is not configured (have: ${world.profiles.map((p) => p.id).join(', ')})`;
  if (profile.sendFrom.includes(mailboxId)) return undefined;
  return profile.sendFrom.length
    ? `mailbox ${mailboxId} is not one profile ${profile.id} sends from (sendFrom: ${profile.sendFrom.join(', ')})`
    : `profile ${profile.id} has no mailbox to send from (sendFrom is empty)`;
}

/**
 * The profile and mailbox of a new (non-reply) draft: the given profile; else the only profile; else the
 * only profile that sends from the given `from`. The mailbox: `from` (it must be in sendFrom), else sendFrom[0].
 */
export function newDraftRoute(world: World, opts: { profile?: string; from?: MailboxConfig }): { profile: string; mailbox: string } {
  let profile = getProfile(world, opts.profile);
  if (opts.profile && !profile) throw new ProfileError(`Unknown profile "${opts.profile}" (have: ${world.profiles.map((p) => p.id).join(', ')})`);
  if (!profile && world.profiles.length === 1) profile = world.profiles[0];
  if (!profile && opts.from) {
    const senders = world.profiles.filter((p) => p.sendFrom.includes(opts.from!.id));
    if (senders.length === 1) profile = senders[0];
  }
  if (!profile) {
    throw new ProfileError(`Which profile? Pass "profile" (CLI: --profile): ${world.profiles.map((p) => `${p.id}${p.description ? ` (${p.description})` : ''}`).join(', ')}`);
  }
  const mailbox = opts.from?.id ?? profile.sendFrom[0];
  if (!mailbox) throw new SendFromError(`profile ${profile.id} has no mailbox to send from (sendFrom is empty)`);
  const problem = sendFromProblem(world, profile.id, mailbox);
  if (problem) throw new SendFromError(`Can't send from ${mailbox} in profile ${profile.id}: ${problem}`);
  return { profile: profile.id, mailbox };
}

/**
 * The mailbox a reply goes from, within its profile: the mailbox the original was addressed to (else the
 * one it was found in) if the profile sends from it, else that mailbox's `replyFrom` if it does, else the
 * profile's first sending mailbox. Never a mailbox outside the profile.
 */
export function replySendingMailbox(world: World, profileId: string, original: { addressed?: string; foundIn: string }): string {
  const profile = getProfile(world, profileId);
  if (!profile) throw new ProfileError(`Unknown profile "${profileId}" (have: ${world.profiles.map((p) => p.id).join(', ')})`);
  const replyFrom = (id?: string) => world.mailboxes.find((m) => m.id === id)?.replyFrom;
  const chain = [original.addressed, replyFrom(original.addressed), original.foundIn, replyFrom(original.foundIn)];
  const found = chain.find((id) => !!id && profile.sendFrom.includes(id));
  if (found) return found;
  if (!profile.sendFrom.length) throw new SendFromError(`profile ${profile.id} has no mailbox to send from (sendFrom is empty)`);
  return profile.sendFrom[0];
}

/**
 * Which signature a mail gets: the mail's own (`signature`: a name, or null = none), else the profile's
 * for the sending mailbox (`signatures[mailbox]`), else the profile's `signature`, else the mailbox's.
 * null anywhere in the chain means none. Returns a name or null.
 */
export function resolveSignature(world: World, mail: { signature?: string | null; profile?: string; mailbox: string }): string | null {
  if (mail.signature !== undefined) return mail.signature;
  const profile = getProfile(world, mail.profile);
  if (profile && mail.mailbox in profile.signatures) return profile.signatures[mail.mailbox];
  if (profile && profile.signature !== undefined) return profile.signature;
  return world.mailboxes.find((m) => m.id === mail.mailbox)?.signature ?? null;
}

/** The server's routing: rules + the store's mails + <data>/routing.json. */
export class Router {
  private data: RoutingData = { messages: {}, senders: {} };
  private readonly file: string;
  private readonly world: World;
  private readonly mails: () => Mail[];
  private byMessageId?: Map<string, string>;

  constructor(opts: { world: World; dataDir: string; mails: () => Mail[] }) {
    this.world = opts.world;
    this.mails = opts.mails;
    this.file = path.join(opts.dataDir, 'routing.json');
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<RoutingData>;
      this.data = { messages: raw.messages ?? {}, senders: raw.senders ?? {} };
    } catch {
      // nothing routed by hand yet
    }
  }

  /** Call when mails change (their Message-IDs feed the thread rule). */
  invalidate() {
    this.byMessageId = undefined;
  }

  private mailProfile(messageId: string): string | undefined {
    if (!this.byMessageId) {
      this.byMessageId = new Map();
      for (const m of this.mails()) if (m.messageId && m.profile && getProfile(this.world, m.profile)) this.byMessageId.set(m.messageId, m.profile);
    }
    return this.byMessageId.get(messageId);
  }

  profileOf(msg: RoutedMessage, mailboxId: string): string {
    return profileOf(this.world, msg, mailboxId, { routing: this.data, mailProfile: (id) => this.mailProfile(id) });
  }

  routing(): RoutingData {
    return this.data;
  }

  /** The owner's choice: this message (and with `sender`, all mail from that address) belongs to `profile`; null removes it. */
  setOverride(messageId: string, profile: string | null, sender?: string) {
    if (profile) this.data.messages[messageId] = profile;
    else delete this.data.messages[messageId];
    if (sender) {
      if (profile) this.data.senders[bareAddress(sender)] = profile;
      else delete this.data.senders[bareAddress(sender)];
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(`${this.file}.tmp`, this.file);
  }
}

/** Largest context.md served (it's instructions for Claude, not a document store). */
export const CONTEXT_MAX_BYTES = 256 * 1024;

const inside = (file: string, dir: string) => {
  const rel = path.relative(dir, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

/**
 * `<home>/profiles/<id>/context.md` of a configured profile. The path is built only from the id of a
 * profile in the configuration (never from the raw request), so nothing else can be named.
 */
export function contextFile(home: string, world: World, id: string): string {
  const profile = world.profiles.find((p) => p.id === id);
  if (!profile) throw new ProfileError(`Unknown profile "${id}" (have: ${world.profiles.map((p) => p.id).join(', ')})`);
  const dir = path.join(home, 'profiles');
  const file = path.join(dir, profile.id, 'context.md');
  if (!inside(file, dir)) throw new ProfileError(`Profile id "${id}" can't name a context file`);
  return file;
}

/**
 * The profile's context.md, or null when there is none. A symlink is followed only to a regular file
 * inside the home folder; a file larger than CONTEXT_MAX_BYTES is refused.
 */
export function readContext(home: string, world: World, id: string): { path: string; text: string | null } {
  const file = contextFile(home, world, id);
  let real: string;
  try {
    real = fs.realpathSync(file);
  } catch {
    return { path: file, text: null };
  }
  if (!inside(real, fs.realpathSync(home))) throw new ProfileError(`${file} points outside the home folder; keep the context in ${path.dirname(file)}`);
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw new ProfileError(`${file} is not a file`);
  if (stat.size > CONTEXT_MAX_BYTES) throw new ProfileError(`${file} is larger than ${CONTEXT_MAX_BYTES / 1024} KB`);
  return { path: file, text: fs.readFileSync(real, 'utf8') };
}

/** A profile's repos as absolute paths: `~` and relative paths expanded (against the home), globs replaced by the directories they match now. */
export function repoPaths(repos: string[], home: string): string[] {
  return [...new Set(repos.flatMap((r) => {
    const full = expandPath(r, home);
    if (!/[*?[{]/.test(full)) return [full];
    try {
      return fs.globSync(full).filter((p) => fs.statSync(p).isDirectory()).map((p) => path.resolve(p));
    } catch {
      return [];
    }
  }))];
}
