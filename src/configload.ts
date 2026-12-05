// Loads and validates the configuration from the home folder (MAILORDOMO_HOME): config.json, the
// secrets in <home>/.env or the macOS Keychain, and the settings. Pure: nothing happens at import,
// so scripts and tests can load any home. src/config.ts holds the instance the server uses.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { GOOGLE_CLIENT_SECRET_ACCOUNT, type OAuthSettings } from './oauth.ts';

export const ROOT = path.resolve(import.meta.dirname, '..');

export const DEFAULT_HOME = path.join(os.homedir(), 'Library', 'Application Support', 'Mailordomo');

/** The Keychain service secrets are stored under (`security … -s mailordomo -a <mailbox id>`). */
export const KEYCHAIN_SERVICE = 'mailordomo';

export class ConfigError extends Error {}

/**
 * Model and effort of a quick reply (the UI's dropdown; QUICK_REPLY_PRESET is the default). Quick replies
 * are short, so no high effort by default; Opus writes the most natural mail.
 */
export const QUICK_REPLY_PRESETS = [
  { id: 'opus-low', label: 'Opus · low effort', model: 'opus', effort: 'low' },
  { id: 'opus-medium', label: 'Opus · medium effort', model: 'opus', effort: 'medium' },
  { id: 'opus-high', label: 'Opus · high effort', model: 'opus', effort: 'high' },
  { id: 'sonnet-low', label: 'Sonnet · low effort', model: 'sonnet', effort: 'low' },
  { id: 'sonnet-medium', label: 'Sonnet · medium effort', model: 'sonnet', effort: 'medium' },
] as const;
export type QuickReplyPreset = (typeof QUICK_REPLY_PRESETS)[number];

/** Global knobs: `process.env[NAME]` wins over config.json `settings[NAME]`, then the default. */
export const SETTINGS = [
  'MAILER_HOST', 'MAILER_PORT', 'MAILER_NOTIFY', 'MAILER_DRY_RUN', 'MAILER_DATA_DIR',
  'QUEUE_DELAY_MIN', 'QUEUE_DELAY_MAX', 'QUEUE_UNDO_SECONDS', 'QUEUE_MAX_ATTEMPTS',
  'IMAP_KEEP_SECONDS', 'INBOX_POLL_SECONDS', 'INBOX_LIMIT', 'INBOX_SENT_LIMIT',
  'HISTORY_DAYS', 'HISTORY_WARM',
  'TRIAGE', 'TRIAGE_MODEL', 'TRIAGE_ESCALATE_MODEL', 'TRIAGE_TIMEOUT_SECONDS', 'TRIAGE_CONCURRENCY',
  'TRIAGE_MAX_AGE_DAYS', 'TRIAGE_REMIND_HOURS', 'TRIAGE_HOURS', 'TRIAGE_WEEKENDS', 'CLAUDE_BIN',
  'QUICK_REPLY', 'QUICK_REPLY_PRESET',
  'CLI_SEND',
  'BACKUP', 'BACKUP_DIR', 'BACKUP_KEEP',
  'MAILORDOMO_KEYCHAIN',
] as const;

/** One account the owner sends from and/or reads: its own SMTP/IMAP login, From identity and signature. */
export interface MailboxConfig {
  /** Short id used in refs ("support/inbox:12"), `--from` and the API. The first mailbox's refs have no prefix. */
  id: string;
  label: string;
  /** The first mailbox: its refs have no prefix, and it's the legacy fallback for mails without a mailbox. Nothing profile-related. */
  primary: boolean;
  from: { name: string; address: string };
  /** `password` (an app password) or `google` (OAuth2 sign-in, XOAUTH2 for IMAP and SMTP). */
  auth: 'password' | 'google';
  /** For `auth: "google"`: the client and the refresh token ('' pass then). */
  oauth?: OAuthSettings;
  smtp: { host: string; port: number; user: string; pass: string };
  imap: {
    host: string;
    port: number;
    // Auto-detected via \Sent special-use flag when not set.
    sentFolder?: string;
    /** Where "Mark as done" moves inbox mail. Auto-detected via the \Archive flag, or a folder named Archive. */
    archiveFolder?: string;
    /** Store a copy in Sent via IMAP APPEND (Seznam doesn't; Gmail does it by itself, so off there). */
    appendSent: boolean;
  };
  /** Name of its signature (config `signatures`), the last step of the signature chain; null = none. */
  signature?: string | null;
  /** Polled for the Inbox tab ("Needs reply"). Off for send-only addresses. */
  inbox: boolean;
  /** How often its INBOX is polled (default the global INBOX_POLL_SECONDS); 0 = only on Refresh. */
  pollSeconds: number;
  /** Keep downloaded message bodies in data/cache/ (`cache: false`: read live every time). */
  cache: boolean;
  /** The owner sends from it. Off (`send: false`) for a mailbox that's only read; replies to its mail go from `replyFrom`. */
  send: boolean;
  /** For a read-only mailbox: the mailbox that answers its mail. */
  replyFrom?: string;
  /**
   * Seconds between two sends from this mailbox (random in [min, max]), for a provider that wants more
   * spacing. Applies on top of the global QUEUE_DELAY_MIN/MAX gap between any two sends, which is its default.
   */
  delaySeconds: { min: number; max: number };
  /** Its default profile: the only one it's in, or `profile` in config.json when it's in several. */
  defaultProfile: string;
  /** Why it can't be used yet, e.g. a missing password. Reading is skipped; sending blocked (except dry run). */
  problem?: string;
}

export interface ProfileMatch {
  /** Recipient addresses (To/Cc/Delivered-To/X-Original-To). */
  to: string[];
  /** Sender addresses. */
  from: string[];
  /** Sender domains (subdomains match too). */
  domains: string[];
  /** Words in the subject (case-insensitive, whole words). */
  keywords: string[];
}

export interface ProfileConfig {
  id: string;
  label: string;
  /** One line: what this profile is (triage uses it). */
  description: string;
  mailboxes: string[];
  /** Mailboxes its mail may be sent from; the first is the default. */
  sendFrom: string[];
  /** Directories (`~` and globs allowed) whose Claude Code sessions belong to this profile. */
  repos: string[];
  /** Its signature name; null = none; undefined = the mailbox's. */
  signature?: string | null;
  /** Per sending mailbox: a signature name, or null for none. */
  signatures: Record<string, string | null>;
  match: ProfileMatch;
  /** Classify its "needs reply" mail with the model (default true). */
  triage: boolean;
  cache?: boolean;
  /** CLI names that select it (symlinks such as `acme-mail`). */
  aliases: string[];
}

export interface Owner {
  name: string;
  timezone: string;
  /** BCP 47 locale for dates the tool prints (e.g. "en-US", "cs-CZ"); default: the system's. */
  locale: string;
  /** The owner's addresses that aren't mailboxes here: mail from them is "from you". */
  ownAddresses: string[];
  /** Senders that mail on someone else's behalf (a form's robot@): the person in Reply-To is the author. */
  formSenders: string[];
}

export interface SignatureConfig {
  name: string;
  /** Absolute directory with signature.html, signature.txt and any cid: images. */
  dir: string;
}

const PRESETS: Record<string, { smtp: string; imap: string }> = {
  seznam: { smtp: 'smtp.seznam.cz', imap: 'imap.seznam.cz' },
  // Webglobe's standard mailboxes; Office Mail (IceWarp) ones use webglobe1.onice.io instead.
  webglobe: { smtp: 'mail.webglobe.cz', imap: 'mail.webglobe.cz' },
  gmail: { smtp: 'smtp.gmail.com', imap: 'imap.gmail.com' },
  icloud: { smtp: 'smtp.mail.me.com', imap: 'imap.mail.me.com' },
};
export const PROVIDERS = Object.keys(PRESETS);

const ID = /^[a-z][a-z0-9-]{0,30}$/;
const NAME = /^[a-z0-9][a-z0-9_-]{0,40}$/i;
const ALIAS = /^[a-z0-9][a-z0-9._-]{0,40}$/i;
const EMAIL = /^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/;

const MAILBOX_KEYS = [
  'address', 'name', 'fromAddress', 'label', 'provider', 'smtpHost', 'smtpPort', 'smtpUser', 'imapHost', 'imapPort',
  'sentFolder', 'archiveFolder', 'appendSent', 'inbox', 'pollSeconds', 'cache', 'send', 'replyFrom', 'delayMin', 'delayMax',
  'signature', 'profile', 'auth',
];
const PROFILE_KEYS = ['label', 'description', 'mailboxes', 'sendFrom', 'repos', 'signature', 'signatures', 'match', 'triage', 'cache', 'aliases'];
const TOP_KEYS = ['owner', 'settings', 'signatures', 'mailboxes', 'profiles', 'cliAliases', 'skill', 'install', 'oauth'];
const LEGACY_KEYS = ['launchdLabels', 'skills', 'cliLinks', 'dataDirs'];
/** A launchd label, skill folder or command name: one path segment, never "." or "..". */
const BARE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** `~/x` → home directory; relative paths → against `base`. */
export function expandPath(p: string, base: string): string {
  const expanded = p === '~' ? os.homedir() : p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p;
  return path.resolve(base, expanded);
}

export function resolveHome(env: NodeJS.ProcessEnv = process.env): string {
  return expandPath(env.MAILORDOMO_HOME || DEFAULT_HOME, process.cwd());
}

const isInside = (dir: string, parent: string) => {
  const rel = path.relative(parent, dir);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
};

/** Private files must not live inside the repo, where a `git add` could pick them up (tests/dev: MAILORDOMO_ALLOW_REPO_HOME=1). */
export function refuseInsideRepo(what: string, dir: string, env: NodeJS.ProcessEnv) {
  if (env.MAILORDOMO_ALLOW_REPO_HOME === '1') return;
  const real = (p: string) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  if (isInside(real(dir), real(ROOT))) {
    throw new ConfigError(`The ${what} (${dir}) is inside the repository (${ROOT}). It holds private data, so it must live outside it: set MAILORDOMO_HOME (default ${DEFAULT_HOME}), or MAILORDOMO_ALLOW_REPO_HOME=1 for a test.`);
  }
}

// ---- small strict validators; every error names the config.json path ----

type Json = Record<string, unknown>;

const fail = (where: string, msg: string): never => {
  throw new ConfigError(`config.json: ${where} ${msg}`);
};

function object(v: unknown, where: string): Json {
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail(where, 'must be an object');
  return v as Json;
}

function onlyKeys(o: Json, allowed: string[], where: string) {
  const unknown = Object.keys(o).filter((k) => !allowed.includes(k));
  if (unknown.length) fail(where, `has unknown key(s) ${unknown.map((k) => `"${k}"`).join(', ')} (allowed: ${allowed.join(', ')})`);
}

function optString(v: unknown, where: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !v.trim()) fail(where, 'must be a non-empty string');
  return (v as string).trim();
}

function optBool(v: unknown, where: string): boolean | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'boolean') fail(where, 'must be true or false');
  return v as boolean;
}

function optInt(v: unknown, where: string, min = 0): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min) fail(where, `must be a whole number ≥ ${min}`);
  return v as number;
}

function stringList(v: unknown, where: string, check?: (s: string) => boolean, what = 'value'): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((s) => typeof s === 'string' && s.trim())) fail(where, 'must be an array of non-empty strings');
  const list = (v as string[]).map((s) => s.trim());
  const bad = check ? list.filter((s) => !check(s)) : [];
  if (bad.length) fail(where, `has an invalid ${what}: ${bad.map((b) => `"${b}"`).join(', ')}`);
  return list;
}

const addressList = (v: unknown, where: string) => [...new Set(stringList(v, where, (s) => EMAIL.test(s), 'email address').map((a) => a.toLowerCase()))];

function email(v: unknown, where: string): string | undefined {
  const s = optString(v, where);
  if (s !== undefined && !EMAIL.test(s)) fail(where, `must be an email address, got "${s}"`);
  return s;
}

/** A setting as a string: env first, then config.json `settings`. Empty env values count as unset. */
export type SettingLookup = (name: (typeof SETTINGS)[number]) => string | undefined;

function settingsLookup(raw: Json, env: NodeJS.ProcessEnv): SettingLookup {
  const fromFile: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!(SETTINGS as readonly string[]).includes(k)) fail(`settings.${k}`, `is not a known setting (known: ${SETTINGS.join(', ')})`);
    if (typeof v === 'boolean') fromFile[k] = v ? '1' : '0';
    else if (typeof v === 'number' || typeof v === 'string') fromFile[k] = String(v);
    else fail(`settings.${k}`, 'must be a string, number or boolean');
  }
  return (name) => {
    const e = env[name];
    if (e !== undefined && e !== '') return e;
    return fromFile[name];
  };
}

/** Reads a mailbox password from the macOS Keychain; undefined when there's none. Never logged. */
export function keychainSecret(mailboxId: string): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  try {
    const out = execFileSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', mailboxId, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
    });
    return out.replace(/\r?\n$/, '') || undefined;
  } catch {
    return undefined;
  }
}

const envPrefix = (id: string) => `MAILBOX_${id.toUpperCase().replaceAll('-', '_')}_`;
/** The .env / environment name of the Google OAuth client secret (else the Keychain). */
export const GOOGLE_CLIENT_SECRET_ENV = 'GOOGLE_OAUTH_CLIENT_SECRET';

function quickReplyPreset(value: string | undefined): QuickReplyPreset['id'] {
  const id = value || 'opus-low';
  if (!QUICK_REPLY_PRESETS.some((p) => p.id === id)) throw new ConfigError(`QUICK_REPLY_PRESET must be one of ${QUICK_REPLY_PRESETS.map((p) => p.id).join(', ')}, got "${id}"`);
  return id as QuickReplyPreset['id'];
}

export interface LoadOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  /** Keychain lookup (tests replace it); off with MAILORDOMO_KEYCHAIN=0. */
  keychain?: (mailboxId: string) => string | undefined;
}

export function loadConfig(opts: LoadOptions = {}) {
  const env = opts.env ?? process.env;
  const home = opts.home ? path.resolve(opts.home) : resolveHome(env);
  refuseInsideRepo('home folder', home, env);
  const file = path.join(home, 'config.json');
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    throw new ConfigError(`No configuration at ${file}. Create it with "node scripts/migrate-env.ts <legacy .env> --profile <id>", or copy examples/home/ there (MAILORDOMO_HOME picks another folder).`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`${file} is not valid JSON (comments aren't allowed): ${(err as Error).message}`);
  }
  const raw = object(parsed, '(top level)');
  onlyKeys(raw, TOP_KEYS, '(top level)');

  const setting = settingsLookup(raw.settings === undefined ? {} : object(raw.settings, 'settings'), env);
  const int = (name: (typeof SETTINGS)[number], fallback: number): number => {
    const value = setting(name);
    if (value === undefined) return fallback;
    const n = Number.parseInt(value, 10);
    if (Number.isNaN(n)) throw new ConfigError(`Setting ${name} must be a number, got "${value}"`);
    return n;
  };

  // ---- owner ----
  const ownerRaw = object(raw.owner, 'owner');
  onlyKeys(ownerRaw, ['name', 'timezone', 'locale', 'ownAddresses', 'formSenders'], 'owner');
  const ownerName = optString(ownerRaw.name, 'owner.name') ?? fail('owner.name', 'is required (the From name of every mailbox without its own)');
  const timezone = optString(ownerRaw.timezone, 'owner.timezone') ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: timezone });
  } catch {
    fail('owner.timezone', `is not a known time zone: "${timezone}" (e.g. "Europe/Prague")`);
  }
  const localeRaw = optString(ownerRaw.locale, 'owner.locale');
  let locale = Intl.DateTimeFormat().resolvedOptions().locale;
  if (localeRaw !== undefined) {
    try {
      locale = new Intl.Locale(localeRaw).toString();
      if (!Intl.DateTimeFormat.supportedLocalesOf([locale]).length) throw new RangeError('unsupported');
    } catch {
      fail('owner.locale', `is not a known BCP 47 locale: "${localeRaw}" (e.g. "en-US", "de-DE")`);
    }
  }
  const owner: Owner = {
    name: ownerName,
    timezone,
    locale,
    ownAddresses: addressList(ownerRaw.ownAddresses, 'owner.ownAddresses'),
    formSenders: addressList(ownerRaw.formSenders, 'owner.formSenders'),
  };

  // ---- signatures ----
  const signatures: Record<string, SignatureConfig> = {};
  for (const [name, p] of Object.entries(raw.signatures === undefined ? {} : object(raw.signatures, 'signatures'))) {
    if (!NAME.test(name)) fail(`signatures.${name}`, 'is not a valid name (letters, digits, "-" and "_")');
    const dir = expandPath(optString(p, `signatures.${name}`) ?? fail(`signatures.${name}`, 'must be a path'), home);
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) fail(`signatures.${name}`, `points to ${dir}, which is not a directory`);
    signatures[name] = { name, dir };
  }
  const signatureRef = (v: unknown, where: string): string | null | undefined => {
    if (v === undefined || v === null) return v;
    if (typeof v !== 'string' || !signatures[v]) fail(where, `must be a signature name from "signatures" or null, got ${JSON.stringify(v)} (have: ${Object.keys(signatures).join(', ') || 'none'})`);
    return v as string;
  };

  // ---- mailboxes (raw), profiles ----
  const mailboxesRaw = object(raw.mailboxes, 'mailboxes');
  const ids = Object.keys(mailboxesRaw);
  if (!ids.length) fail('mailboxes', 'must have at least one mailbox');
  for (const id of ids) if (!ID.test(id)) fail(`mailboxes.${id}`, 'is not a valid id (lowercase letters, digits and "-", starting with a letter)');
  const mbRaw = (id: string) => object(mailboxesRaw[id], `mailboxes.${id}`);
  const sends = (id: string) => mbRaw(id).send !== false;

  const profilesRaw = object(raw.profiles, 'profiles');
  const profileIds = Object.keys(profilesRaw);
  if (!profileIds.length) fail('profiles', 'must have at least one profile');
  const profiles: ProfileConfig[] = profileIds.map((id) => {
    const where = `profiles.${id}`;
    if (!ID.test(id)) fail(where, 'is not a valid id (lowercase letters, digits and "-", starting with a letter)');
    const p = object(profilesRaw[id], where);
    onlyKeys(p, PROFILE_KEYS, where);
    const mailboxes = stringList(p.mailboxes, `${where}.mailboxes`, (m) => ids.includes(m), 'mailbox id (not in "mailboxes")');
    if (!mailboxes.length) fail(`${where}.mailboxes`, 'must list at least one mailbox');
    if (new Set(mailboxes).size !== mailboxes.length) fail(`${where}.mailboxes`, 'lists a mailbox twice');
    const sendFrom = p.sendFrom === undefined ? mailboxes.filter(sends) : stringList(p.sendFrom, `${where}.sendFrom`);
    for (const m of sendFrom) {
      if (!mailboxes.includes(m)) fail(`${where}.sendFrom`, `has "${m}", which is not one of its mailboxes (${mailboxes.join(', ')})`);
      if (!sends(m)) fail(`${where}.sendFrom`, `has "${m}", which is read-only (send: false)`);
    }
    if (new Set(sendFrom).size !== sendFrom.length) fail(`${where}.sendFrom`, 'lists a mailbox twice');
    const perMailbox: Record<string, string | null> = {};
    for (const [mb, name] of Object.entries(p.signatures === undefined ? {} : object(p.signatures, `${where}.signatures`))) {
      if (!mailboxes.includes(mb)) fail(`${where}.signatures.${mb}`, `is not one of its mailboxes (${mailboxes.join(', ')})`);
      perMailbox[mb] = signatureRef(name, `${where}.signatures.${mb}`) ?? null;
    }
    const matchRaw = p.match === undefined ? {} : object(p.match, `${where}.match`);
    onlyKeys(matchRaw, ['to', 'from', 'domains', 'keywords'], `${where}.match`);
    const domain = (d: string) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(d.replace(/^@/, ''));
    const aliases = stringList(p.aliases, `${where}.aliases`, (a) => ALIAS.test(a), 'alias');
    return {
      id,
      label: optString(p.label, `${where}.label`) ?? id,
      description: optString(p.description, `${where}.description`) ?? '',
      mailboxes,
      sendFrom,
      repos: stringList(p.repos, `${where}.repos`),
      ...(p.signature !== undefined ? { signature: signatureRef(p.signature, `${where}.signature`) } : {}),
      signatures: perMailbox,
      match: {
        to: addressList(matchRaw.to, `${where}.match.to`),
        from: addressList(matchRaw.from, `${where}.match.from`),
        domains: stringList(matchRaw.domains, `${where}.match.domains`, domain, 'domain').map((d) => d.replace(/^@/, '').toLowerCase()),
        keywords: stringList(matchRaw.keywords, `${where}.match.keywords`),
      },
      triage: optBool(p.triage, `${where}.triage`) ?? true,
      ...(p.cache !== undefined ? { cache: optBool(p.cache, `${where}.cache`) } : {}),
      aliases,
    };
  });

  // ---- secrets: <home>/.env (never put into process.env), then the Keychain ----
  const dotenvFile = path.join(home, '.env');
  let dotenv: Record<string, string> = {};
  if (fs.existsSync(dotenvFile)) {
    try {
      dotenv = parseEnv(fs.readFileSync(dotenvFile, 'utf8')) as Record<string, string>;
    } catch (err) {
      throw new ConfigError(`${dotenvFile} could not be read: ${(err as Error).message}`);
    }
    const other = Object.keys(dotenv).filter((k) => !/^MAILBOX_[A-Z0-9_]+_(PASSWORD|SMTP_PASS|REFRESH_TOKEN)$/.test(k) && k !== GOOGLE_CLIENT_SECRET_ENV);
    if (other.length) console.warn(`${dotenvFile}: ignoring ${other.join(', ')} (it holds only MAILBOX_<ID>_PASSWORD / _SMTP_PASS / _REFRESH_TOKEN and ${GOOGLE_CLIENT_SECRET_ENV}; settings go to config.json)`);
  }
  const keychainOn = setting('MAILORDOMO_KEYCHAIN') !== '0';
  const keychain = opts.keychain ?? keychainSecret;
  const secret = (id: string): string => {
    const get = (k: string) => env[envPrefix(id) + k] || dotenv[envPrefix(id) + k] || undefined;
    return get('SMTP_PASS') ?? get('PASSWORD') ?? (keychainOn ? keychain(id) : undefined) ?? '';
  };
  /** A Google mailbox's refresh token: env / .env MAILBOX_<ID>_REFRESH_TOKEN, else the Keychain (account = mailbox id). */
  const refreshToken = (id: string): string | undefined =>
    env[envPrefix(id) + 'REFRESH_TOKEN'] || dotenv[envPrefix(id) + 'REFRESH_TOKEN'] || (keychainOn ? keychain(id) : undefined) || undefined;

  // ---- OAuth clients (config `oauth`): the client id here, its secret in .env or the Keychain ----
  const oauthRaw = raw.oauth === undefined ? {} : object(raw.oauth, 'oauth');
  onlyKeys(oauthRaw, ['google'], 'oauth');
  const googleRaw = oauthRaw.google === undefined ? undefined : object(oauthRaw.google, 'oauth.google');
  if (googleRaw) onlyKeys(googleRaw, ['clientId'], 'oauth.google');
  const googleClientId = googleRaw ? (optString(googleRaw.clientId, 'oauth.google.clientId') ?? fail('oauth.google.clientId', 'is required')) : undefined;
  if (googleClientId !== undefined && !/^[\w.-]+\.apps\.googleusercontent\.com$/.test(googleClientId)) {
    fail('oauth.google.clientId', 'must be the client id of a Google OAuth client ("….apps.googleusercontent.com")');
  }
  let googleSecret: string | undefined;
  const googleClientSecret = (): string => (googleSecret ??= env[GOOGLE_CLIENT_SECRET_ENV] || dotenv[GOOGLE_CLIENT_SECRET_ENV] || (keychainOn ? keychain(GOOGLE_CLIENT_SECRET_ACCOUNT) : undefined) || '');

  // ---- mailboxes ----
  const globalDelay = { min: int('QUEUE_DELAY_MIN', 5), max: 0 };
  globalDelay.max = int('QUEUE_DELAY_MAX', Math.max(globalDelay.min, 15));
  const globalPoll = int('INBOX_POLL_SECONDS', 120);
  const mailboxes: MailboxConfig[] = ids.map((id, i) => {
    const where = `mailboxes.${id}`;
    const m = mbRaw(id);
    onlyKeys(m, MAILBOX_KEYS, where);
    const address = email(m.address, `${where}.address`) ?? fail(`${where}.address`, 'is required');
    const providerName = optString(m.provider, `${where}.provider`)?.toLowerCase();
    const preset = providerName ? PRESETS[providerName] : undefined;
    if (providerName && !preset) fail(`${where}.provider`, `must be one of ${PROVIDERS.join(', ')}, got "${providerName}"`);
    const send = optBool(m.send, `${where}.send`) ?? true;
    const smtpHost = optString(m.smtpHost, `${where}.smtpHost`) ?? preset?.smtp;
    const imapHost = optString(m.imapHost, `${where}.imapHost`) ?? preset?.imap;
    if (!imapHost || (send && !smtpHost)) fail(where, `needs a "provider" (${PROVIDERS.join(', ')}) or ${send ? '"smtpHost" and "imapHost"' : '"imapHost"'}`);
    const replyFrom = optString(m.replyFrom, `${where}.replyFrom`);
    if (replyFrom !== undefined) {
      if (send) fail(`${where}.replyFrom`, 'only applies to a read-only mailbox (send: false)');
      if (!ids.includes(replyFrom) || !sends(replyFrom)) fail(`${where}.replyFrom`, `"${replyFrom}" is not a mailbox that sends (have: ${ids.filter(sends).join(', ')})`);
    }
    const inProfiles = profiles.filter((p) => p.mailboxes.includes(id)).map((p) => p.id);
    if (!inProfiles.length) fail(where, 'is in no profile; add it to one');
    const profile = optString(m.profile, `${where}.profile`);
    if (profile !== undefined && !inProfiles.includes(profile)) fail(`${where}.profile`, `"${profile}" is not one of the profiles it's in (${inProfiles.join(', ')})`);
    if (profile === undefined && inProfiles.length > 1) fail(`${where}.profile`, `is required: the mailbox is in several profiles (${inProfiles.join(', ')}); name its default one`);
    const delayMin = optInt(m.delayMin, `${where}.delayMin`) ?? globalDelay.min;
    const delayMax = optInt(m.delayMax, `${where}.delayMax`) ?? Math.max(delayMin, globalDelay.max);
    if (delayMax < delayMin) fail(where, `delayMax (${delayMax}) must be ≥ delayMin (${delayMin})`);
    const smtpUser = optString(m.smtpUser, `${where}.smtpUser`) ?? address;
    const auth = optString(m.auth, `${where}.auth`) ?? 'password';
    if (auth !== 'password' && auth !== 'google') fail(`${where}.auth`, `must be "password" or "google", got "${auth}"`);
    let oauth: OAuthSettings | undefined;
    let pass = '';
    let problem: string | undefined;
    if (auth === 'google') {
      if (!googleClientId) fail(`${where}.auth`, 'is "google", but config.json has no oauth.google.clientId (see docs/oauth-google.md)');
      const clientSecret = googleClientSecret();
      const token = refreshToken(id) ?? '';
      oauth = { provider: 'google', clientId: googleClientId!, clientSecret, refreshToken: token, reread: () => refreshToken(id) };
      if (!clientSecret) problem = `not set up: no Google OAuth client secret (${GOOGLE_CLIENT_SECRET_ENV} in ${dotenvFile}, or the Keychain account "${GOOGLE_CLIENT_SECRET_ACCOUNT}", see docs/oauth-google.md)`;
      else if (!token) problem = `not set up: not signed in (mailordomo auth google ${id})`;
    } else {
      pass = secret(id);
      if (!pass) problem = `not set up: no password (${envPrefix(id)}PASSWORD in ${dotenvFile}, or the Keychain: mailordomo secret set ${id})`;
    }
    return {
      id,
      label: optString(m.label, `${where}.label`) ?? id,
      primary: i === 0,
      auth: auth as MailboxConfig['auth'],
      ...(oauth ? { oauth } : {}),
      from: { name: optString(m.name, `${where}.name`) ?? owner.name, address: email(m.fromAddress, `${where}.fromAddress`) ?? address },
      smtp: { host: smtpHost ?? '', port: optInt(m.smtpPort, `${where}.smtpPort`, 1) ?? 465, user: smtpUser, pass },
      imap: {
        host: imapHost!,
        port: optInt(m.imapPort, `${where}.imapPort`, 1) ?? 993,
        sentFolder: optString(m.sentFolder, `${where}.sentFolder`),
        archiveFolder: optString(m.archiveFolder, `${where}.archiveFolder`),
        // Gmail files every SMTP-sent message in Sent itself; appending would make a second copy.
        appendSent: optBool(m.appendSent, `${where}.appendSent`) ?? !/gmail\.com$/i.test(smtpHost ?? ''),
      },
      ...(m.signature !== undefined ? { signature: signatureRef(m.signature, `${where}.signature`) } : {}),
      inbox: optBool(m.inbox, `${where}.inbox`) ?? true,
      pollSeconds: optInt(m.pollSeconds, `${where}.pollSeconds`) ?? globalPoll,
      cache: optBool(m.cache, `${where}.cache`) ?? true,
      send,
      replyFrom,
      delaySeconds: { min: delayMin, max: delayMax },
      defaultProfile: profile ?? inProfiles[0],
      problem,
    };
  });

  // ---- CLI aliases: config `cliAliases` plus each profile's `aliases` ----
  const cliAliases: Record<string, string> = {};
  for (const p of profiles) {
    for (const a of p.aliases) {
      if (cliAliases[a] && cliAliases[a] !== p.id) fail(`profiles.${p.id}.aliases`, `"${a}" is already an alias of profile ${cliAliases[a]}`);
      cliAliases[a] = p.id;
    }
  }
  for (const [a, target] of Object.entries(raw.cliAliases === undefined ? {} : object(raw.cliAliases, 'cliAliases'))) {
    if (!ALIAS.test(a)) fail(`cliAliases.${a}`, 'is not a valid command name');
    if (typeof target !== 'string' || !profileIds.includes(target)) fail(`cliAliases.${a}`, `must name a profile (have: ${profileIds.join(', ')})`);
    if (cliAliases[a] && cliAliases[a] !== target) fail(`cliAliases.${a}`, `points to ${target as string}, but profile ${cliAliases[a]} lists it in "aliases"`);
    cliAliases[a] = target as string;
  }

  const skillRaw = raw.skill === undefined ? {} : object(raw.skill, 'skill');
  onlyKeys(skillRaw, ['triggers'], 'skill');
  const skill = { triggers: stringList(skillRaw.triggers, 'skill.triggers') };

  // ---- install: a previous install that scripts/install.sh replaces (private names, so not in the repo) ----
  const installRaw = raw.install === undefined ? {} : object(raw.install, 'install');
  onlyKeys(installRaw, ['legacy'], 'install');
  const legacyRaw = installRaw.legacy === undefined ? {} : object(installRaw.legacy, 'install.legacy');
  onlyKeys(legacyRaw, LEGACY_KEYS, 'install.legacy');
  const bare = (s: string) => BARE_NAME.test(s) && !s.includes('..');
  const legacy = {
    /** launchd labels of the old agents: stopped before the data is copied, their plists moved to <home>/legacy-backup/. */
    launchdLabels: stringList(legacyRaw.launchdLabels, 'install.legacy.launchdLabels', (l) => bare(l) && l !== 'com.mailordomo.server', 'launchd label'),
    /** Folder names under ~/.claude/skills (removed only when they're symlinks). */
    skills: stringList(legacyRaw.skills, 'install.legacy.skills', (n) => bare(n) && n !== 'mailordomo', 'skill name (one folder name, not "mailordomo")'),
    /** Command names in ~/.local/bin (removed only when they're symlinks into a repo; an alias of the same name replaces it). */
    cliLinks: stringList(legacyRaw.cliLinks, 'install.legacy.cliLinks', (n) => bare(n) && n !== 'mailordomo', 'command name (one file name, not "mailordomo")'),
    /** The old data folders: copied into an empty data folder once, while nothing runs. */
    dataDirs: stringList(legacyRaw.dataDirs, 'install.legacy.dataDirs', (d) => (d.startsWith('/') || d.startsWith('~/')) && !/[\t\n]/.test(d), 'absolute path').map((d) => expandPath(d, home)),
  };

  // ---- data dir and the rest of the settings ----
  const dataDir = expandPath(setting('MAILER_DATA_DIR') ?? 'data', home);
  refuseInsideRepo('data folder', dataDir, env);
  const dryRun = setting('MAILER_DRY_RUN') === '1';

  /** TRIAGE_HOURS "8-20": reminders from 8:00 until 20:00 (owner.timezone). */
  const hoursRange = (): { from: number; to: number } => {
    const value = setting('TRIAGE_HOURS') || '8-20';
    const m = value.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
    const from = m ? Number(m[1]) : NaN;
    const to = m ? Number(m[2]) : NaN;
    if (!(from >= 0 && to <= 24 && from < to)) throw new ConfigError(`TRIAGE_HOURS must look like "8-20" (0 ≤ from < to ≤ 24), got "${value}"`);
    return { from, to };
  };

  /** The claude CLI: CLAUDE_BIN, else the standard install path (launchd's PATH doesn't have it), else PATH. */
  const claudeBin = (): string => {
    const configured = setting('CLAUDE_BIN');
    if (configured) return expandPath(configured, home);
    const local = path.join(os.homedir(), '.local', 'bin', 'claude');
    return fs.existsSync(local) ? local : 'claude';
  };

  return {
    root: ROOT,
    home,
    dataDir,
    publicDir: path.join(ROOT, 'public'),

    host: setting('MAILER_HOST') ?? '127.0.0.1',
    port: int('MAILER_PORT', 4580),

    owner,
    /** In config.json order; the first one is the "primary" (refs without prefix). */
    mailboxes,
    /** In config.json order. */
    profiles,
    signatures,
    cliAliases,
    skill,
    install: { legacy },
    /** The owner's other addresses (owner.ownAddresses): theirs, but nothing is read or sent from them here. */
    ownExtra: owner.ownAddresses,
    /** Senders that mail on someone else's behalf (owner.formSenders, e.g. a feedback form's robot@): the
     * person in Reply-To is the author, and the sender itself is never a conversation participant. */
    formSenders: owner.formSenders,

    queue: {
      delayMinSeconds: globalDelay.min,
      delayMaxSeconds: globalDelay.max,
      // Time after approval during which the mail can still be unapproved.
      undoSeconds: int('QUEUE_UNDO_SECONDS', 10),
      maxAttempts: int('QUEUE_MAX_ATTEMPTS', 3),
    },

    imap: {
      // How long a mailbox's IMAP connection stays open after a request for the next one to reuse
      // (0 = log out after every request). Seznam drops connections when one address logs in too often.
      keepSeconds: int('IMAP_KEEP_SECONDS', 180),
    },

    inbox: {
      // How often INBOX is checked for the "Needs reply" view (0 = off). Plain IMAP, costs nothing.
      pollSeconds: globalPoll,
      // Newest INBOX messages considered, and Sent messages scanned for "already replied", per mailbox.
      limit: int('INBOX_LIMIT', 300),
      sentLimit: int('INBOX_SENT_LIMIT', 1000),
    },

    history: {
      // How far back the person view shows each message's text.
      days: int('HISTORY_DAYS', 365),
      // Downloads the bodies of that period, and of every Sent message, into the cache in the background.
      warm: setting('HISTORY_WARM') !== '0',
    },

    triage: {
      // Priority of "needs reply" mail from a local `claude -p` run (the owner's subscription). Off by default
      // on a dry-run instance, so a dev server doesn't send real mail to the model unless asked (TRIAGE=1).
      enabled: (setting('TRIAGE') ?? (dryRun ? '0' : '1')) !== '0',
      bin: claudeBin(),
      model: setting('TRIAGE_MODEL') || 'haiku',
      // Second opinion when the first model is unsure or says urgent; empty = no escalation.
      escalateModel: env.TRIAGE_ESCALATE_MODEL ?? setting('TRIAGE_ESCALATE_MODEL') ?? 'sonnet',
      timeoutSeconds: int('TRIAGE_TIMEOUT_SECONDS', 120),
      concurrency: Math.min(3, Math.max(1, int('TRIAGE_CONCURRENCY', 2))),
      // Older unanswered mail isn't classified (it's handled some other way, or not at all).
      maxAgeDays: int('TRIAGE_MAX_AGE_DAYS', 60),
      // Reminders while urgent/high mail waits: every N hours (0 = off), only within these hours.
      remindHours: int('TRIAGE_REMIND_HOURS', 2),
      hours: hoursRange(),
      weekends: setting('TRIAGE_WEEKENDS') !== '0',
    },

    quickReply: {
      // "Quick reply" in the Inbox: a locked-down `claude -p` writes the reply text, the server makes the
      // draft (src/quickreply.ts). Off by default on a dry-run instance, like triage (QUICK_REPLY=1).
      enabled: (setting('QUICK_REPLY') ?? (dryRun ? '0' : '1')) !== '0',
      bin: claudeBin(),
      preset: quickReplyPreset(setting('QUICK_REPLY_PRESET')),
    },

    backup: {
      // Daily tar.gz of the home (src/backup.ts). Off by default on a dry-run instance, so a dev server never
      // writes into the real backup folder unless asked (BACKUP=1, with a BACKUP_DIR of its own).
      enabled: (setting('BACKUP') ?? (dryRun ? '0' : '1')) !== '0',
      dir: setting('BACKUP_DIR') ? expandPath(setting('BACKUP_DIR')!, home) : undefined,
      keep: Math.max(1, int('BACKUP_KEEP', 14)),
    },

    // `mailordomo send <id> --confirm <code>`: Claude may approve a draft the owner asked it to send and
    // confirmed in chat (for Remote Control, when the UI is out of reach). Off unless CLI_SEND=1.
    cliSend: setting('CLI_SEND') === '1',

    notify: setting('MAILER_NOTIFY') !== '0',
    // Builds and "sends" messages without touching SMTP/IMAP.
    dryRun,
  };
}

export type Config = ReturnType<typeof loadConfig>;
