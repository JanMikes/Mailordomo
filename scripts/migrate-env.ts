#!/usr/bin/env node
// Moves a legacy `.env` (the pre-profile format) into a Mailordomo home folder (MAILORDOMO_HOME, default
// ~/Library/Application Support/Mailordomo):
//   <home>/config.json        mailboxes (ids and order kept exactly), one profile with all of them, owner, settings
//   <home>/.env               the passwords only (chmod 600)
//   <home>/signatures/<name>/ copies of the signature folders
//
//   node scripts/migrate-env.ts [legacy .env, default <repo>/.env] --profile <id> [--label <text>]
//        [--description <text>] [--owner-name <name>] [--timezone <IANA zone>] [--force]
//
// Prints only key names and counts, never values. Running it again with the same input changes nothing;
// a different existing config.json is only replaced with --force. data/ is not copied (see the hint at the end).
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { ConfigError, loadConfig, PROVIDERS, refuseInsideRepo, resolveHome, ROOT, SETTINGS } from '../src/configload.ts';

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    profile: { type: 'string' },
    label: { type: 'string' },
    description: { type: 'string' },
    'owner-name': { type: 'string' },
    timezone: { type: 'string' },
    force: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

class MigrationError extends Error {}

const ID = /^[a-z][a-z0-9-]{0,30}$/;

/** Per-mailbox legacy suffixes (MAILBOX_<ID>_<SUFFIX>) → config.json keys. */
const FIELDS: Record<string, { key: string; type: 'string' | 'int' | 'bool' }> = {
  MAIL: { key: 'address', type: 'string' },
  NAME: { key: 'name', type: 'string' },
  FROM_ADDRESS: { key: 'fromAddress', type: 'string' },
  LABEL: { key: 'label', type: 'string' },
  PROVIDER: { key: 'provider', type: 'string' },
  SMTP_HOST: { key: 'smtpHost', type: 'string' },
  SMTP_PORT: { key: 'smtpPort', type: 'int' },
  SMTP_USER: { key: 'smtpUser', type: 'string' },
  IMAP_HOST: { key: 'imapHost', type: 'string' },
  IMAP_PORT: { key: 'imapPort', type: 'int' },
  IMAP_SENT_FOLDER: { key: 'sentFolder', type: 'string' },
  IMAP_ARCHIVE_FOLDER: { key: 'archiveFolder', type: 'string' },
  IMAP_APPEND_SENT: { key: 'appendSent', type: 'bool' },
  INBOX: { key: 'inbox', type: 'bool' },
  INBOX_POLL_SECONDS: { key: 'pollSeconds', type: 'int' },
  CACHE: { key: 'cache', type: 'bool' },
  SEND: { key: 'send', type: 'bool' },
  REPLY_FROM: { key: 'replyFrom', type: 'string' },
  QUEUE_DELAY_MIN: { key: 'delayMin', type: 'int' },
  QUEUE_DELAY_MAX: { key: 'delayMax', type: 'int' },
};
/** Not config keys: handled separately. */
const SECRET_SUFFIXES = ['PASSWORD', 'SMTP_PASS'];
const SIGNATURE_SUFFIX = 'SIGNATURE_DIR';

/** The primary mailbox's legacy names (no MAILBOX_<ID>_ prefix) → per-mailbox suffix. */
const PRIMARY: Record<string, string> = {
  MAIL: 'MAIL', SMTP_HOST: 'SMTP_HOST', SMTP_PORT: 'SMTP_PORT', SMTP_USER: 'SMTP_USER', IMAP_HOST: 'IMAP_HOST', IMAP_PORT: 'IMAP_PORT',
  IMAP_SENT_FOLDER: 'IMAP_SENT_FOLDER', IMAP_ARCHIVE_FOLDER: 'IMAP_ARCHIVE_FOLDER', IMAP_APPEND_SENT: 'IMAP_APPEND_SENT',
  MAILER_FROM_ADDRESS: 'FROM_ADDRESS', MAILBOX_LABEL: 'LABEL', MAILBOX_PROVIDER: 'PROVIDER', MAILBOX_INBOX: 'INBOX', MAILBOX_CACHE: 'CACHE',
  MAILER_SIGNATURE_DIR: SIGNATURE_SUFFIX,
  // The passwords keep their names (PASSWORD, SMTP_PASS).
  ...Object.fromEntries(SECRET_SUFFIXES.map((suffix) => [suffix, suffix])),
};
/** Legacy keys that aren't settings, mailbox fields or owner fields. */
const STRUCTURE = ['MAILBOX_ID', 'MAILBOXES', 'MAILER_FROM_NAME', 'OWN_ADDRESSES', 'FORM_SENDERS'];
/** Legacy settings left behind: the data folder is now <home>/data. */
const DROPPED = ['MAILER_DATA_DIR'];

const envPrefix = (id: string) => `MAILBOX_${id.toUpperCase().replaceAll('-', '_')}_`;

function convert(raw: string, type: 'string' | 'int' | 'bool', key: string): string | number | boolean {
  if (type === 'bool') return raw !== '0';
  if (type === 'int') {
    const n = Number.parseInt(raw, 10);
    if (Number.isNaN(n)) throw new MigrationError(`${key} must be a number`);
    return n;
  }
  return raw.trim();
}

/** One .env line that parses back to exactly `value` (bare, single- or double-quoted). */
function envLine(key: string, value: string): string {
  for (const candidate of [value, `'${value}'`, `"${value}"`]) {
    if (/[\r\n]/.test(value)) break;
    const line = `${key}=${candidate}`;
    if (parseEnv(line)[key] === value) return line;
  }
  throw new MigrationError(`The value of ${key} can't be written to a .env file safely; store it in the Keychain instead (mailordomo secret set)`);
}

const list = (raw: string | undefined) => (raw ?? '').split(/[\s,]+/).map((a) => a.trim().toLowerCase()).filter(Boolean);

function filesOf(dir: string): string[] {
  return fs.readdirSync(dir).filter((f) => !f.startsWith('.') && fs.statSync(path.join(dir, f)).isFile());
}

function main() {
  if (opts.help) {
    console.log(fs.readFileSync(import.meta.filename, 'utf8').split('\n').slice(1, 13).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
    return;
  }
  const envFile = path.resolve(positionals[0] ?? path.join(ROOT, '.env'));
  const profileId = opts.profile;
  if (!profileId || !ID.test(profileId)) throw new MigrationError('Pass --profile <id> (lowercase letters, digits and "-"), e.g. --profile acme');
  if (!fs.existsSync(envFile)) throw new MigrationError(`No legacy .env at ${envFile}`);
  const legacy = parseEnv(fs.readFileSync(envFile, 'utf8')) as Record<string, string>;
  const legacyDir = path.dirname(envFile);

  const home = resolveHome(process.env);
  refuseInsideRepo('home folder', home, process.env);

  // ---- mailboxes, in the legacy order: the primary one first ----
  const primaryId = (legacy.MAILBOX_ID || 'main').toLowerCase();
  const ids = [primaryId];
  for (const raw of (legacy.MAILBOXES ?? '').split(',')) {
    const id = raw.trim().toLowerCase();
    if (!id || ids.includes(id)) continue;
    ids.push(id);
  }
  const bad = ids.filter((id) => !ID.test(id));
  if (bad.length) throw new MigrationError(`Invalid mailbox id(s) in MAILBOX_ID/MAILBOXES: ${bad.join(', ')}`);

  const used = new Set<string>([...STRUCTURE, ...DROPPED]);
  const valueOf = (id: string, suffix: string): string | undefined => {
    // The primary mailbox read only its own names, never MAILBOX_<ID>_*.
    if (id === primaryId) {
      const name = Object.keys(PRIMARY).find((k) => PRIMARY[k] === suffix);
      if (name && legacy[name] !== undefined) used.add(name);
      return name ? legacy[name] || undefined : undefined;
    }
    const key = envPrefix(id) + suffix;
    if (legacy[key] !== undefined) used.add(key);
    return legacy[key] || undefined;
  };

  const mailboxes: Record<string, Record<string, string | number | boolean>> = {};
  const secrets: [string, string][] = [];
  const signatureDirs = new Map<string, string>();
  for (const id of ids) {
    const mb: Record<string, string | number | boolean> = {};
    for (const [suffix, f] of Object.entries(FIELDS)) {
      // The primary mailbox always sent; its poll interval and delays were the global settings.
      if (id === primaryId && ['SEND', 'REPLY_FROM', 'INBOX_POLL_SECONDS', 'QUEUE_DELAY_MIN', 'QUEUE_DELAY_MAX'].includes(suffix)) continue;
      const v = valueOf(id, suffix);
      if (v !== undefined) mb[f.key] = convert(v, f.type, envPrefix(id) + suffix);
    }
    if (mb.address === undefined && typeof mb.smtpUser === 'string') mb.address = mb.smtpUser;
    if (mb.address === undefined) throw new MigrationError(`Mailbox ${id} has no address (${id === primaryId ? 'MAIL' : `${envPrefix(id)}MAIL`}); set it or remove the mailbox from MAILBOXES`);
    // The legacy default provider.
    mb.provider = String(mb.provider ?? 'seznam').toLowerCase();
    if (!PROVIDERS.includes(mb.provider)) throw new MigrationError(`Mailbox ${id}: unknown provider (have: ${PROVIDERS.join(', ')})`);
    if (typeof mb.replyFrom === 'string') mb.replyFrom = mb.replyFrom.toLowerCase();
    // A read-only mailbox was answered from the primary one by default: keep that explicit.
    if (mb.send === false && mb.replyFrom === undefined) mb.replyFrom = primaryId;
    if (mb.send !== false) {
      const dir = valueOf(id, SIGNATURE_SUFFIX);
      signatureDirs.set(id, dir ? path.resolve(legacyDir, dir) : path.join(legacyDir, 'signature'));
    } else {
      valueOf(id, SIGNATURE_SUFFIX);
    }
    for (const suffix of SECRET_SUFFIXES) {
      const v = valueOf(id, suffix);
      if (v) secrets.push([envPrefix(id) + suffix, v]);
    }
    mailboxes[id] = mb;
  }

  // ---- signatures: the shared folder becomes the profile's ("<profile>"), any other one "<profile>-<mailbox>",
  // so a mailbox id equal to the profile id can't make two folders share one name ----
  const defaultDir = path.join(legacyDir, 'signature');
  const signatures: Record<string, string> = {};
  const copies: { name: string; from: string }[] = [];
  const profileSignatures: Record<string, string | null> = {};
  let profileSignature: string | null | undefined;
  const notes: string[] = [];
  for (const [id, dir] of signatureDirs) {
    const isDefault = dir === defaultDir;
    const name = isDefault ? profileId : `${profileId}-${id}`;
    if (!/^[a-z0-9][a-z0-9_-]{0,40}$/i.test(name)) throw new MigrationError(`Mailbox ${id}: its signature would be named "${name}", which is too long for a signature name (41 characters at most); pick a shorter --profile`);
    const exists = fs.existsSync(dir) && fs.statSync(dir).isDirectory();
    if (isDefault) {
      if (profileSignature === undefined) profileSignature = exists ? name : null;
    } else {
      profileSignatures[id] = exists ? name : null;
    }
    if (!exists) {
      notes.push(`mailbox ${id}: its signature folder doesn't exist, so it gets none`);
      continue;
    }
    if (!signatures[name]) {
      signatures[name] = `signatures/${name}`;
      copies.push({ name, from: dir });
    }
  }

  // ---- owner, settings ----
  const ownerName = legacy.MAILER_FROM_NAME?.trim() || opts['owner-name']?.trim();
  if (!ownerName) throw new MigrationError('MAILER_FROM_NAME is not in the .env: pass --owner-name "<your name>" (the From name of every mailbox)');
  const timezone = opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const owner = {
    name: ownerName,
    timezone,
    ...(list(legacy.OWN_ADDRESSES).length ? { ownAddresses: list(legacy.OWN_ADDRESSES) } : {}),
    ...(list(legacy.FORM_SENDERS).length ? { formSenders: list(legacy.FORM_SENDERS) } : {}),
  };
  const settings: Record<string, string> = {};
  for (const name of SETTINGS) {
    if (DROPPED.includes(name)) continue;
    if (legacy[name] !== undefined) used.add(name);
    // Empty means unset, except TRIAGE_ESCALATE_MODEL, where empty means "no second opinion".
    if (legacy[name] !== undefined && (legacy[name] !== '' || name === 'TRIAGE_ESCALATE_MODEL')) {
      settings[name] = legacy[name];
      used.add(name);
    }
  }

  const profile: Record<string, unknown> = {
    label: opts.label ?? profileId,
    ...(opts.description ? { description: opts.description } : {}),
    mailboxes: ids,
    sendFrom: ids.filter((id) => mailboxes[id].send !== false),
    ...(profileSignature !== undefined ? { signature: profileSignature } : {}),
    ...(Object.keys(profileSignatures).length ? { signatures: profileSignatures } : {}),
  };
  const config = {
    owner,
    ...(Object.keys(settings).length ? { settings } : {}),
    ...(Object.keys(signatures).length ? { signatures } : {}),
    mailboxes,
    profiles: { [profileId]: profile },
  };
  const json = `${JSON.stringify(config, null, 2)}\n`;

  // ---- write ----
  const configFile = path.join(home, 'config.json');
  const existing = fs.existsSync(configFile) ? fs.readFileSync(configFile, 'utf8') : undefined;
  if (existing !== undefined && existing !== json && !opts.force) {
    throw new MigrationError(`${configFile} already exists and differs; pass --force to replace it`);
  }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const { name, from } of copies) {
    const target = path.join(home, 'signatures', name);
    fs.mkdirSync(target, { recursive: true });
    for (const f of filesOf(from)) fs.copyFileSync(path.join(from, f), path.join(target, f));
  }
  // Secrets: merged into an existing <home>/.env (other keys kept), written 600.
  const dotenvFile = path.join(home, '.env');
  const current = fs.existsSync(dotenvFile) ? (parseEnv(fs.readFileSync(dotenvFile, 'utf8')) as Record<string, string>) : {};
  const merged = new Map(Object.entries(current));
  for (const [k, v] of secrets) merged.set(k, v);
  if (merged.size) {
    const lines = ['# Mailordomo secrets: mailbox passwords only. Never commit this file.', ...[...merged].map(([k, v]) => envLine(k, v))];
    fs.writeFileSync(`${dotenvFile}.tmp`, `${lines.join('\n')}\n`, { mode: 0o600 });
    fs.renameSync(`${dotenvFile}.tmp`, dotenvFile);
    fs.chmodSync(dotenvFile, 0o600);
  }
  fs.writeFileSync(`${configFile}.tmp`, json);
  fs.renameSync(`${configFile}.tmp`, configFile);

  // The result must load (the Keychain isn't asked: the passwords above are enough for a check).
  try {
    loadConfig({ home, env: { MAILORDOMO_KEYCHAIN: '0', MAILORDOMO_ALLOW_REPO_HOME: process.env.MAILORDOMO_ALLOW_REPO_HOME } });
  } catch (err) {
    throw new MigrationError(`The written config.json doesn't load: ${(err as Error).message}`);
  }

  const ignored = Object.keys(legacy).filter((k) => !used.has(k));
  const out = [
    `${existing === json ? 'Already migrated (config.json unchanged)' : 'Migrated'}: ${envFile} → ${home}`,
    `  owner: name, timezone${owner.ownAddresses ? `, ownAddresses (${owner.ownAddresses.length})` : ''}${owner.formSenders ? `, formSenders (${owner.formSenders.length})` : ''}`,
    `  mailboxes (${ids.length}, order kept): ${ids.join(', ')}`,
    `  profile ${profileId}: ${ids.length} mailbox(es), sendFrom: ${(profile.sendFrom as string[]).join(', ') || 'none'}`,
    `  settings (${Object.keys(settings).length}): ${Object.keys(settings).join(', ') || 'none'}`,
    `  secrets (${secrets.length}): ${secrets.map(([k]) => k).join(', ') || 'none'} → ${dotenvFile} (chmod 600)`,
    `  signatures (${copies.length}): ${copies.map((c) => `${c.name} (${filesOf(c.from).length} files)`).join(', ') || 'none'}`,
    ...(DROPPED.filter((k) => legacy[k]).map((k) => `  not migrated: ${k} (the data folder is now ${path.join(home, 'data')})`)),
    ...(ignored.length ? [`  ignored keys (${ignored.length}): ${ignored.join(', ')}`] : []),
    ...notes.map((n) => `  note: ${n}`),
    '',
    `data/ was not copied. When switching over, stop the server and copy the old data folder to ${path.join(home, 'data')}.`,
  ];
  console.log(out.join('\n'));
}

try {
  main();
} catch (err) {
  if (err instanceof MigrationError || err instanceof ConfigError) {
    console.error(`migrate-env: ${err.message}`);
    process.exit(1);
  }
  throw err;
}
