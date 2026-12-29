#!/usr/bin/env node
// Thin client for the Mailordomo HTTP API — this is what Claude Code calls.
// It can create, list, show, edit and discard drafts. Approving is the owner's click in the UI; the one
// exception is `send`, off unless settings.CLI_SEND is "1": a draft the owner asked for and confirmed in chat.
// Every command runs in a profile: --profile, MAILORDOMO_PROFILE, the name it was invoked as (a
// cliAliases symlink), or the cwd inside a profile's repo (src/cliprofile.ts); without one, reads show
// every profile.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { execFile, spawnSync } from 'node:child_process';
import { claudeSession, invokedName, resolveProfile, secretSetArgv, type ProfileSource } from '../src/cliprofile.ts';
import { KEYCHAIN_SERVICE, resolveHome } from '../src/configload.ts';
import { queueReport } from '../src/reportoutbox.ts';

const BASE = (process.env.MAILORDOMO_URL || 'http://localhost:4580').replace(/\/$/, '');

const HELP = `mailordomo — create and manage email drafts in Mailordomo (${BASE})

Drafts are only sent after approval in the web UI (or, with settings.CLI_SEND, with "send" after the
owner asked for it in chat and confirmed the preview).

Profiles: every command runs in one profile, taken from --profile <id>, else MAILORDOMO_PROFILE, else
the name it was invoked as (a cliAliases symlink), else the current directory inside one of a
profile's repos. Without one, reads show every profile (each line says which) and a new draft needs
--profile when there are several.

  mailordomo context [--profile <id>]  start here: the owner, every profile (mailboxes, sending
                                       mailboxes, repos, signature), the profile's context.md
                                       (instructions for Claude) and the rules for this session
  mailordomo profiles                  the profiles, their aliases, and which one is in effect here
  mailordomo route <ref|Message-ID> <profile|none> [--sender]
                                       put a message into another profile (one that contains the
                                       message's mailbox); --sender: all mail from its sender too;
                                       none: back to the automatic routing
  mailordomo secret set <mailbox>      store a mailbox password in the macOS Keychain: security
                                       asks for it (never on the command line). No server needed
  mailordomo auth google <mailbox>     sign a mailbox with "auth": "google" in to Google in the
                                       browser (OAuth2, for accounts without app passwords) and
                                       keep the sign-in in the Keychain. The owner runs this, never
                                       Claude. No server needed; see docs/oauth-google.md

  mailordomo draft --to <addr>[,<addr>] --subject <text> --body - [options] <<'EOF'
  ...plain text body...
  EOF
      --profile <id>                   the profile the mail belongs to (needed when there
                                       are several; a reply gets its original's)
      --from <mailbox>                 send from this mailbox (id or address, see
                                       "mailordomo mailboxes"); it must be one the profile
                                       sends from; default: the profile's first
      --signature <name|none>          another signature than the profile's, or none
      --cc, --bcc, --reply-to <addr>   additional recipients
      --tag <name>                     group drafts (e.g. a batch of 50) for list/filter
      --context <text|->               internal note for you: who this is, why we're
                                       sending it, what to check. Shown in the UI, never sent
      --context-file <path>            context from a file
      --body <text|->                  body inline, or "-" to read stdin
      --body-file <path>               body from a file
      --promise "<when> <what>"        follow-up: something this mail promises (we owe them),
                                       e.g. --promise "fri send the price list"
      --expect "<when> <what>"         follow-up: an answer this mail asks for (they owe us),
                                       e.g. --expect "5wd Bob's decision on the offer"
                                       (both repeatable; they start when the mail is sent, and
                                       3d/5wd/2w count from then. <when>: 3d, 5wd = working days,
                                       2w, 4h, tomorrow, fri, 2026-10-12, "2026-10-12 14:00")
      --resolves F3                    this mail settles follow-up F3: it's done once sent
      --again                          create it although another mail already replies to
                                       the same message or went to the same person in the last
                                       14 days, unless they wrote since it was sent (refused
                                       otherwise). Only after checking that one;
                                       say why in the context. JSON: "allowDuplicate": true
      --attach <path>                  attach a file (repeatable). It's copied into Mailordomo
                                       right away, so the original may be moved or deleted
  mailordomo draft --file <path|->       create many drafts from JSON: object or array of
                                       {from?, to, cc?, bcc?, replyTo?, subject, body, tag?, context?,
                                        inReplyTo?, replyAll?, quote?, resolves?: ["F3"],
                                        attach?: ["/path/to/file.pdf"],
                                        followUps?: [{kind: "promise"|"expect", due, what, note?}]}
                                       (all-or-nothing: nothing is created if one is invalid)

  mailordomo reply <ref> --body - [options] <<'EOF'
  ...plain text body...
  EOF
                                       reply to a message (ref from inbox/read/thread, e.g.
                                       inbox:12, support/inbox:7, or a Message-ID).
                                       To/Cc/subject, threading and the quoted original are
                                       filled in, and it goes from the mailbox the original
                                       was addressed to. It belongs to the original's profile
                                       unless --profile says otherwise
      --all                            reply all: also cc the original's other recipients
      --no-quote                       don't quote the original below the signature
      --covers <ref>[,<ref>]           other messages this reply answers too (e.g. the same
                                       person's other mails in the inbox; repeatable). They count
                                       as answered, get the ↩ flag after sending, and are archived
                                       with the conversation when you tick "Archive conversation"
      --from, --to, --cc, --bcc, --subject, --tag, --context, --body-file,
      --attach, --promise, --expect, --resolves, --again
                                       as for draft (the original's attachments are not
                                       carried over)

  mailordomo inbox --needs-reply [--refresh] [--all] [--mailbox <id>]
                                       what still needs an answer (the UI's "Needs reply"),
                                       across all mailboxes: newest message per conversation,
                                       not answered (↩ flag or a reply in any Sent folder), not
                                       automated, not marked done. Includes drafted ones
                                       ([#12 draft]). --all: every inbox message with its
                                       state. --refresh: poll now
  mailordomo report --profile <id> --name <job> --subject <text> --body - [options]
                                       a report of one of your own scheduled jobs: it's in the
                                       Reports tab at once, with a notification, and a copy goes
                                       unread into your own inbox. Nothing is sent, no approval is
                                       needed, and the recipient can't be chosen
      --number "<label>=<value>"       a key number, e.g. --number "New orders=12" (repeatable).
                                       Keep the labels the same: each run shows the change
      --action "<text>"                something to do about it (repeatable). "<text> => <prompt>"
                                       also says what its "Copy for Claude" starts with
      --status ok|attention|failed     a label for the list
      --handoff </skill>               what the report's "Copy for Claude" starts with
      --key <run>                      e.g. the date: the same key again is the same report, so a
                                       retry is safe
      --every 12h|1d|1w                how often the job reports: you're told when it doesn't
      --no-mail                        only in Mailordomo, no copy in the inbox
                                       Exit code 0 = kept, also while Mailordomo isn't running (it's
                                       taken in at the next start). Anything else = not kept
  mailordomo reports [--all] [--name <job>] [--limit <n>]
                                       open reports, newest first (--all: also done and older ones)
  mailordomo reports show R12          one report: numbers, actions, text, the job's last runs
  mailordomo reports tick R12 2 [--undo]
                                       tick its 2nd action off (only a marker)
  mailordomo done <ref|Message-ID>... [--undo]
                                       mark as "no reply needed" (local; mailbox untouched)
  mailordomo inbox [--mailbox <id>] [--folder <name>] [--limit <n>] [--unread]
                 [--search <text>] [--from <addr>] [--since <date>]
                                       newest messages, live from IMAP (default: INBOX of every
                                       mailbox, 20). ● unread, ↩ answered, 📎 attachments,
                                       [#12 draft] = a reply here
  mailordomo read <ref> [--html]         one message: headers, text (or raw HTML), attachments
  mailordomo thread <ref>                the whole conversation across inbox, archive and sent of
                                       every mailbox, oldest first, each message without its
                                       quoted history
  mailordomo threads --needs-reply [--mailbox <id>] [--limit 20] [--offset 0] [--out <dir>]
                                       every conversation that needs a reply, a page at a time:
                                       each written to its own file (like "thread"), plus an
                                       index to stdout. For "answer all": read the files one by
                                       one, then the next page (--offset as printed)
  mailordomo person <address|ref> [--out <dir>]
                                       everything about one person across all mailboxes: your
                                       note, their messages in the inbox, mails and follow-ups,
                                       every conversation, and the full text of the last 12 months
                                       written to a file. Read it before replying to someone you
                                       don't know yet, or when the reply notes mention history
  mailordomo person <address> --note <text|->
                                       set your note about them (shown with every draft to them;
                                       "" removes it). Only when the user asks
  mailordomo cache [--clear [--index]]   local message cache and header index: size, sync state;
                                       --clear empties the cache (--index: the index too)
  mailordomo attachments <ref> [--out <dir>]
                                       save a message's attachments (default: a temp dir)
                                       and print their paths, e.g. to look at screenshots
  mailordomo folders [--mailbox <id>]    mail folders with message counts
  mailordomo mailboxes                   the mailboxes: id, address, set up or not, sending state

  mailordomo list [--status <s>[,<s>]] [--tag <name>] [--full]
                                       statuses: draft, queued, sending, sent, failed,
                                       discarded, all (default: everything but discarded)
  mailordomo show <id>                   full detail incl. body and history
  mailordomo update <id> [--from ..] [--profile ..] [--signature ..] [--to ..] [--cc ..] [--bcc ..] [--reply-to ..] [--subject ..]
                       [--tag ..] [--context ..] [--quote | --no-quote]
                       [--body <text|-> | --body-file <path>]
                       [--attach <path>]... [--detach <filename|number>]...
                       [--covers <ref>[,<ref>] | --covers none]
                                       edit a draft (or a failed mail — it returns to draft).
                                       --covers adds to what else a reply answers ("none" clears it).
                                       --detach then --attach of the same name replaces a file
  mailordomo update <id> --context <text|-> | --context-file <path>
                                       only the context: works in any status
  mailordomo update <id> --promise|--expect "<when> <what>" | --resolves F3
                                       add follow-ups to an existing mail
  mailordomo update --file <path|->      bulk edit from JSON array of {id, ...fields to change}
                                       (attach: [paths], detach: [filenames or numbers])
  mailordomo discard <id> [<id>...]      discard drafts / queued / failed mails
  mailordomo restore <id>                bring a discarded mail back as a draft
  mailordomo send <id>                   ONLY when the owner asked to send this draft (settings.CLI_SEND
                                       must be "1"): prints the mail as it will go out and a code.
                                       Show all of it to the owner and wait for their yes
  mailordomo send <id> --confirm <code> [--again]
                                       after that yes: approve it (the queue sends it after the undo
                                       window). Refused when the draft changed since the preview.
                                       --again: send although it may duplicate another mail, only
                                       after the owner said so for that duplicate
  mailordomo followups [--all]           open follow-ups (and those waiting for their mail to
                                       be sent), due first. --all: also done and cancelled
  mailordomo followup show F3            detail incl. the conversation and history
  mailordomo followup add --promise|--expect "<when> <what>" (--mail <id> | --ref <ref>)
                        [--note <text>]
                                       track something on a mail (draft: starts when sent) or on
                                       a mailbox message, e.g. a promise made in Apple Mail
  mailordomo followup done F3 [--note <how it was settled>]
  mailordomo followup snooze F3 <when>   new due date (sets aside a reply that didn't settle it)
  mailordomo followup update F3 [--what ..] [--due ..] [--kind promise|expect] [--note ..]
                              [--resolved-by <mail id>|none]
  mailordomo followup cancel F3 | reopen F3

  mailordomo work start|waiting|done|clear <ref|Message-ID|mail id>... [--note <text>]
                                       mark what this Claude session works on, so the user sees it in
                                       the UI and finds the session again. start: "In progress";
                                       waiting: "Waiting for you" (say for what in --note); done;
                                       clear: no status. Only a marker: nothing is sent or moved.
                                       Sending the reply marks it done by itself
  mailordomo work [--all]                what's in progress or waiting, by which session (--all: also
                                       finished, last 90 days)

  mailordomo status                      queue state, counts, mailboxes, counts per profile
  mailordomo check [--mailbox <id>]      verify SMTP + IMAP logins (sends nothing)
  mailordomo backup                      back up the home folder now (as the daily backup does:
                                       a tar.gz without caches, logs and .env, into BACKUP_DIR)
  mailordomo open [<id>]                 open the web UI

  Add --json to any command for machine-readable output.`;

/** What GET /api/profiles says (never credentials). */
interface ProfilesInfo {
  owner: { name: string; timezone: string; locale?: string };
  cliAliases: Record<string, string>;
  profiles: {
    id: string;
    label: string;
    description?: string;
    repos: string[];
    mailboxes: string[];
    sendFrom: string[];
    aliases: string[];
    signature?: string | null;
    signatures: Record<string, string | null>;
    triage: boolean;
  }[];
  signatures: string[];
}

/** GET /api/mails/:id/send: the code of the draft as it is now, and what would stop it. */
interface SendCheck {
  id: number;
  code: string;
  problems: string[];
  duplicates: string[];
  undoSeconds: number;
}

/** Who works on a message or mail (src/work.ts). */
interface WorkView {
  id: number;
  status?: 'in-progress' | 'waiting' | 'done';
  since?: string;
  by?: string;
  note?: string;
  sessions: { id: string; cwd: string; startedAt: string; lastAt: string }[];
}

interface Mail {
  id: number;
  work?: WorkView;
  status: string;
  /** Other mails answering the same message or going to the same people recently (possible duplicates). */
  overlaps?: { id: number; status: string; subject: string; at: string; why: 'same-message' | 'same-recipient'; shared: string[] }[];
  mailbox: string;
  profile?: string;
  signature?: string | null;
  /** "Name <address>" of the mailbox it's sent from. */
  from: string;
  tag?: string;
  context?: string;
  to: string[];
  cc: string[];
  bcc: string[];
  replyTo?: string;
  subject: string;
  body: string;
  attachments?: { id: string; filename: string; type: string; size: number }[];
  createdAt: string;
  updatedAt: string;
  approvedAt?: string;
  sentAt?: string;
  lastError?: string;
  smtp?: { response?: string; warnings: string[] };
  sentFolder?: { status: string; folder?: string; error?: string; byServer?: boolean };
  reply?: { messageId: string; from: string; date: string; subject: string; ref?: string; quote: boolean };
  covers?: { messageId: string; from?: string; subject: string; date?: string }[];
  answeredFlag?: { status: string; folder?: string; error?: string };
  events?: { at: string; type: string; detail?: string }[];
}

interface Report {
  id: number;
  profile: string;
  name: string;
  subject: string;
  status?: string;
  handoff?: string;
  numbers: { label: string; value: string; previous?: string }[];
  actions: { text: string; handoff?: string; doneAt?: string }[];
  openActions: number;
  every?: string;
  missed?: { since: string };
  earlier: boolean;
  createdAt: string;
  seenAt?: string;
  handledAt?: string;
}

interface FollowUp {
  id: number;
  profile?: string;
  kind: 'promise' | 'expect';
  status: string;
  state: string;
  what: string;
  due: string;
  dueAt: string;
  note?: string;
  mailId?: number;
  mail?: { id: number; status: string; subject: string };
  resolvingMail?: { id: number; status: string; subject: string };
  thread: { subject: string; people: string[]; messageIds: string[]; anchor?: string };
  reply?: { ref: string; messageId?: string; from?: string; date?: string; snippet?: string };
  startedAt?: string;
  closedAt?: string;
  resolution?: string;
  events?: { at: string; type: string; detail?: string }[];
}

interface MessageSummary {
  ref: string;
  mailbox: string;
  messageId?: string;
  date?: string;
  from?: string;
  to: string[];
  cc: string[];
  subject: string;
  seen: boolean;
  answered: boolean;
  flagged: boolean;
  attachments: { part: string; filename: string; type: string; size?: number; inline: boolean }[];
  replies: { id: number; status: string }[];
  /** A form mail's real author (From is one of the owner's app mailboxes). */
  author?: string;
  profile?: string;
  work?: WorkView;
}

interface Message extends MessageSummary {
  replyTo: string[];
  inReplyTo?: string;
  references: string[];
  text: string;
  html?: string;
}

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    from: { type: 'string' },
    profile: { type: 'string' },
    signature: { type: 'string' },
    mailbox: { type: 'string' },
    to: { type: 'string' },
    cc: { type: 'string' },
    bcc: { type: 'string' },
    'reply-to': { type: 'string' },
    subject: { type: 'string' },
    body: { type: 'string' },
    'body-file': { type: 'string' },
    tag: { type: 'string' },
    name: { type: 'string' },
    handoff: { type: 'string' },
    number: { type: 'string', multiple: true },
    action: { type: 'string', multiple: true },
    key: { type: 'string' },
    every: { type: 'string' },
    'no-mail': { type: 'boolean' },
    context: { type: 'string' },
    'context-file': { type: 'string' },
    file: { type: 'string' },
    status: { type: 'string' },
    full: { type: 'boolean' },
    folder: { type: 'string' },
    limit: { type: 'string' },
    offset: { type: 'string' },
    clear: { type: 'boolean' },
    index: { type: 'boolean' },
    unread: { type: 'boolean' },
    search: { type: 'string' },
    since: { type: 'string' },
    all: { type: 'boolean' },
    quote: { type: 'boolean' },
    'no-quote': { type: 'boolean' },
    'needs-reply': { type: 'boolean' },
    refresh: { type: 'boolean' },
    undo: { type: 'boolean' },
    html: { type: 'boolean' },
    out: { type: 'string' },
    promise: { type: 'string', multiple: true },
    expect: { type: 'string', multiple: true },
    resolves: { type: 'string', multiple: true },
    again: { type: 'boolean' },
    attach: { type: 'string', multiple: true },
    covers: { type: 'string', multiple: true },
    detach: { type: 'string', multiple: true },
    'resolved-by': { type: 'string' },
    mail: { type: 'string' },
    ref: { type: 'string' },
    note: { type: 'string' },
    what: { type: 'string' },
    due: { type: 'string' },
    kind: { type: 'string' },
    sender: { type: 'boolean' },
    confirm: { type: 'string' },
    json: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
  },
});

class CliError extends Error {}
/** Nobody listens: the request surely wasn't taken. */
class NotRunningError extends CliError {}

/** Sent with every change, so the owner finds the session that made it. */
const session = claudeSession(process.env, process.cwd());
const sessionHeaders: Record<string, string> = session ? { 'x-mailer-session': session.id, 'x-mailer-session-cwd': encodeURIComponent(session.cwd) } : {};

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method,
      headers: { 'content-type': 'application/json', 'x-mailer-source': `cli ${process.cwd()}`, ...(method === 'GET' ? {} : sessionHeaders) },
      body: body === undefined ? (method === 'GET' ? undefined : '{}') : JSON.stringify(body),
    });
  } catch (err) {
    // Only a refused connection means it's down; anything else (e.g. a long batch timing out) is reported as it is.
    const code = (err as { cause?: { code?: string } }).cause?.code;
    if (code && code !== 'ECONNREFUSED') throw new CliError(`Request to Mailordomo failed (${code}): ${(err as Error).message}`);
    throw new NotRunningError(`Mailordomo is not running at ${BASE}.\nRestart the Mailordomo agent (see README), or run "pnpm start" in the repo.`);
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new CliError(data.error ?? `HTTP ${res.status}`);
  return data;
}

let profilesInfo: Promise<ProfilesInfo> | undefined;
const getProfiles = () => (profilesInfo ??= api<ProfilesInfo>('GET', '/api/profiles'));

/** A path and, if it exists, its real path (the cwd is real: /tmp is /private/tmp on macOS). */
const withRealPath = (p: string): string[] => {
  try {
    const real = fs.realpathSync(p);
    return real === p ? [p] : [p, real];
  } catch {
    return [p];
  }
};

let resolved: { profile?: string; source: ProfileSource } | undefined;

/** The profile this command runs in (see the top of this file). The server is asked only when it's needed. */
async function currentProfile(): Promise<{ profile?: string; source: ProfileSource }> {
  if (resolved) return resolved;
  const flag = opts.profile || undefined;
  const env = process.env.MAILORDOMO_PROFILE || undefined;
  if (flag || env) return (resolved = resolveProfile({ flag, env, cwd: process.cwd() }));
  const info = await getProfiles();
  return (resolved = resolveProfile({
    invokedAs: invokedName(process.argv[1]),
    cwd: process.cwd(),
    cliAliases: info.cliAliases,
    profiles: info.profiles.map((p) => ({ id: p.id, repos: p.repos.flatMap(withRealPath) })),
  }));
}

let saidAll = false;

/** `profile=<id>` for a read's query string, or nothing (all profiles: said once on stderr). */
async function scopeQuery(): Promise<URLSearchParams> {
  const { profile } = await currentProfile();
  if (profile) return new URLSearchParams({ profile });
  if (!saidAll) {
    saidAll = true;
    console.error('(No profile: --profile, MAILORDOMO_PROFILE, an alias or a profile repo as cwd would pick one. Showing all profiles.)');
  }
  return new URLSearchParams();
}

/** "[acme] " before a line when the output mixes profiles. */
const profileTag = (p: string | undefined) => (p && !resolved?.profile ? `[${p}] ` : '');

const readText = (source: string) => (source === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(source, 'utf8'));

const readJsonInput = (source: string): unknown => {
  try {
    return JSON.parse(readText(source));
  } catch (err) {
    throw new CliError(`Could not read JSON from ${source === '-' ? 'stdin' : source}: ${(err as Error).message}`);
  }
};

const ATTACH_WARN_BYTES = 10 * 1024 * 1024;

/** Reads a file for `attach`: the server only ever gets the bytes, never a path. */
function attachment(file: string) {
  const full = path.resolve(file.replace(/^~(?=\/|$)/, os.homedir()));
  let stat: fs.Stats;
  try {
    stat = fs.statSync(full);
  } catch {
    throw new CliError(`Can't attach ${file}: no such file`);
  }
  if (!stat.isFile()) throw new CliError(`Can't attach ${file}: not a file`);
  return { filename: path.basename(full), content: fs.readFileSync(full).toString('base64') };
}

/** `attach` in --file JSON: paths (read here) or ready {filename, content} objects. */
function withAttachments(item: unknown, where: string): unknown {
  if (!item || typeof item !== 'object' || !('attach' in item)) return item;
  const { attach } = item as { attach: unknown };
  if (!Array.isArray(attach)) throw new CliError(`${where}: "attach" must be an array of file paths`);
  return { ...item, attach: attach.map((a) => (typeof a === 'string' ? attachment(a) : a)) };
}

const attachmentsText = (m: Mail) => (m.attachments ?? []).map((a, i) => `${i + 1}. ${a.filename} (${size(a.size)})`).join(', ');

const attachmentsTotal = (m: Mail) => (m.attachments ?? []).reduce((n, a) => n + a.size, 0);

function fieldsFromFlags(): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (opts.quote && opts['no-quote']) throw new CliError('Use either --quote or --no-quote, not both');
  if (opts.quote) fields.quote = true;
  if (opts['no-quote']) fields.quote = false;
  if (opts.from !== undefined) fields.from = opts.from;
  if (opts.profile !== undefined) fields.profile = opts.profile;
  if (opts.signature !== undefined) fields.signature = opts.signature === 'none' ? null : opts.signature;
  if (opts.to !== undefined) fields.to = opts.to;
  if (opts.cc !== undefined) fields.cc = opts.cc;
  if (opts.bcc !== undefined) fields.bcc = opts.bcc;
  if (opts['reply-to'] !== undefined) fields.replyTo = opts['reply-to'];
  if (opts.subject !== undefined) fields.subject = opts.subject;
  if (opts.tag !== undefined) fields.tag = opts.tag;
  if (opts.body !== undefined && opts['body-file'] !== undefined) throw new CliError('Use either --body or --body-file, not both');
  if (opts.context !== undefined && opts['context-file'] !== undefined) throw new CliError('Use either --context or --context-file, not both');
  if (opts.body === '-' && opts.context === '-') throw new CliError('Only one of --body and --context can read stdin; use --context-file for the other');
  if (opts.context !== undefined) fields.context = opts.context === '-' ? readText('-') : opts.context;
  if (opts['context-file'] !== undefined) fields.context = readText(opts['context-file']);
  if (opts.body !== undefined) fields.body = opts.body === '-' ? readText('-') : opts.body;
  if (opts['body-file'] !== undefined) fields.body = readText(opts['body-file']);
  if (opts.attach?.length) fields.attach = opts.attach.map(attachment);
  if (opts.detach?.length) fields.detach = opts.detach;
  if (opts.covers?.length) {
    const refs = opts.covers.flatMap((c) => c.split(/[\s,]+/)).filter(Boolean);
    fields.covers = refs.length === 1 && refs[0] === 'none' ? [] : refs;
  }
  return fields;
}

/** "--expect '5wd Bob's decision'" → {kind, due: "5wd", what}. A date may carry a time: "2026-10-12 14:00 …". */
function splitFollowUp(kind: 'promise' | 'expect', raw: string) {
  const m = raw.trim().match(/^(\d{4}-\d{1,2}-\d{1,2}(?:[ T]\d{1,2}:\d{2})?|\S+)\s+([\s\S]+)$/);
  if (!m) {
    const example = kind === 'expect' ? "5wd Bob's decision on the offer" : 'fri send the price list';
    throw new CliError(`--${kind} needs "<when> <what>", e.g. --${kind} "${example}"`);
  }
  return { kind, due: m[1], what: m[2].trim() };
}

/** Follow-ups from --promise/--expect, and --resolves ids. */
function followUpFlags() {
  const followUps = [...(opts.promise ?? []).map((p) => splitFollowUp('promise', p)), ...(opts.expect ?? []).map((e) => splitFollowUp('expect', e))];
  return { followUps, resolves: opts.resolves ?? [] };
}

const url = (id?: number | string) => (id === undefined ? `${BASE}/` : `${BASE}/#${id}`);

const people = (f: FollowUp) => f.thread.people.map((p) => p.match(/^"?([^"<]+?)"?\s*</)?.[1] ?? p).join(', ') || '?';

const RELATIVE_DUE = /^\+?\d{1,3}\s*(h|d|w|wd|bd)$/i;

/** The owner's locale for printed dates (config.json owner.locale, from the server); undefined: the system's. */
let locale: string | undefined;

/** "in 3d (Fri 10/9, 09:00 AM)", "overdue 2d", or "5wd after sending" for a draft (dates in the owner's locale). */
function dueText(f: FollowUp): string {
  if (f.status === 'draft' && RELATIVE_DUE.test(f.due)) return `${f.due} after sending`;
  const at = new Date(f.dueAt);
  const days = Math.round((at.getTime() - Date.now()) / 86_400_000);
  const date = at.toLocaleString(locale, { weekday: 'short', day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' });
  if (f.status === 'done' || f.status === 'cancelled') return date;
  if (at.getTime() <= Date.now()) return `overdue${days <= -1 ? ` ${-days}d` : ''} (${date})`;
  if (at.toDateString() === new Date().toDateString()) return `today (${date})`;
  return `in ${Math.max(1, days)}d (${date})`;
}

const KIND_LABEL = { promise: 'we promised', expect: 'waiting for' } as const;

function followUpLine(f: FollowUp) {
  const mail = f.mail ? `  (#${f.mail.id} ${f.mail.status})` : '';
  const flags = [f.reply && `↩ replied ${when(f.reply.date)} ${f.reply.ref}`, f.resolvingMail && `resolved by #${f.resolvingMail.id} (${f.resolvingMail.status})`].filter(Boolean).join(' · ');
  return `${profileTag(f.profile)}F${f.id}  ${f.state.padEnd(10)} ${KIND_LABEL[f.kind].padEnd(12)} ${people(f)}  |  ${f.what}  — ${dueText(f)}${mail}${flags ? `  [${flags}]` : ''}`;
}

function printFollowUp(f: FollowUp) {
  const rows: [string, string | undefined][] = [
    ['Status', `${f.status} (${f.state})`],
    ['Profile', f.profile],
    ['Kind', f.kind === 'promise' ? 'promise: we owe them' : 'expect: they owe us an answer'],
    ['Due', dueText(f)],
    ['People', people(f)],
    ['Subject', f.thread.subject],
    ['Mail', f.mail && `#${f.mail.id} (${f.mail.status}) ${url(f.mail.id)}`],
    ['Conversation', f.thread.anchor && `mailordomo thread "${f.thread.anchor}"`],
    ['Resolved by', f.resolvingMail && `#${f.resolvingMail.id} (${f.resolvingMail.status}): done when it's sent`],
    ['Reply', f.reply && `${f.reply.from ?? '?'}, ${when(f.reply.date)} (${f.reply.messageId ?? f.reply.ref})${f.reply.snippet ? `\n${' '.repeat(16)}${f.reply.snippet}` : ''}`],
    ['Closed', f.closedAt && `${when(f.closedAt)}${f.resolution ? ` — ${f.resolution}` : ''}`],
    ['UI', url(`f${f.id}`)],
  ];
  console.log(`F${f.id}  ${f.what}`);
  for (const [label, value] of rows) if (value) console.log(`  ${(label + ':').padEnd(14)}${value}`);
  if (f.note) console.log(`\nNote:\n${f.note.replace(/^/gm, '  ')}`);
  if (f.events?.length) {
    console.log('\nHistory:');
    for (const e of f.events) console.log(`  ${e.at.replace('T', ' ').slice(0, 19)}  ${e.type}${e.detail ? ` — ${e.detail}` : ''}`);
  }
}

const parseFollowUpId = (raw: string | undefined): string => {
  const id = Number(String(raw ?? '').replace(/^f/i, ''));
  if (!Number.isInteger(id) || id <= 0) throw new CliError(`Expected a follow-up id like F3, got "${raw ?? ''}"`);
  return String(id);
};

/** Saved attachments Claude can't read as they are (HEIC/TIFF, or huge photos) get a JPEG copy via macOS sips. */
async function readableCopy(file: string, type: string, bytes: number): Promise<string | undefined> {
  const convert = /heic|heif|tiff/i.test(type);
  const large = /^image\/(jpe?g|png|webp)$/i.test(type) && bytes > 3 * 1024 * 1024;
  if ((!convert && !large) || process.platform !== 'darwin') return undefined;
  const out = file.replace(/\.[^./]+$/, '') + '-readable.jpg';
  return new Promise((resolve) => {
    execFile('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '80', '-Z', '2000', file, '--out', out], (err) => resolve(err ? undefined : out));
  });
}

const recipients = (m: Mail) =>
  [m.to.join(', '), m.cc.length ? `cc: ${m.cc.join(', ')}` : '', m.bcc.length ? `bcc: ${m.bcc.join(', ')}` : ''].filter(Boolean).join('  ');

/** `withFrom`: the mails come from several mailboxes, so each line says which. */
const line = (m: Mail, withFrom = false) =>
  `${profileTag(m.profile)}#${m.id}  ${m.status.padEnd(9)}${withFrom ? ` <${bare(m.from)}>` : ''}${m.tag ? ` [${m.tag}]` : ''}  ${recipients(m)}  |  ${m.subject}${m.attachments?.length ? `  📎${m.attachments.length}` : ''}${m.lastError ? `  ⚠ ${m.lastError}` : ''}`;

const bare = (formatted: string) => formatted.match(/<([^>]+)>$/)?.[1] ?? formatted;

/** `history: false` for the send preview, where only what goes out matters. */
function printMail(m: Mail, { history = true } = {}) {
  const rows: [string, string | undefined][] = [
    ['Status', m.status],
    ['Work', (history && workText(m.work)) || undefined],
    ['Claude', (history && m.work?.sessions.map((s) => `session ${s.id} in ${s.cwd} (${when(s.lastAt)})`).join('\n                ')) || undefined],
    ['Profile', m.profile],
    ['Signature', m.signature === undefined ? undefined : (m.signature ?? 'none')],
    ['Tag', m.tag],
    ['From', `${m.from} (mailbox ${m.mailbox})`],
    ['To', m.to.join(', ')],
    ['Cc', m.cc.join(', ') || undefined],
    ['Bcc', m.bcc.join(', ') || undefined],
    ['Reply-To', m.replyTo],
    ['Subject', m.subject],
    ['Duplicate?', m.overlaps?.length ? m.overlaps.map((o) => `⚠ #${o.id} (${o.status} ${when(o.at)}) "${o.subject}", ${o.why === 'same-message' ? 'replies to the same message' : `also to ${o.shared.join(', ')}`}`).join('\n                ') : undefined],
    ['Attachments', m.attachments?.length ? `${attachmentsText(m)}${m.attachments.length > 1 ? `, ${size(attachmentsTotal(m))} in total` : ''}${attachmentsTotal(m) > ATTACH_WARN_BYTES ? '  ⚠ large' : ''}` : undefined],
    ['In reply to', m.reply && `${m.reply.from}, ${when(m.reply.date)}${m.reply.ref ? ` (${m.reply.ref})` : ''}${m.reply.quote ? '' : ' — not quoted'}`],
    ['Also answers', m.covers?.length ? m.covers.map((c) => `${c.messageId} "${c.subject}" (${when(c.date)})`).join('\n                ') : undefined],
    ['Approved', m.approvedAt],
    ['Sent', m.sentAt],
    ['SMTP', m.smtp?.response],
    ['Warnings', m.smtp?.warnings.join('; ') || undefined],
    ['Sent folder', m.sentFolder && sentFolderText(m.sentFolder)],
    ['Error', m.lastError],
    ['Answered', m.answeredFlag && `${m.answeredFlag.status}${m.answeredFlag.folder ? ` (${m.answeredFlag.folder})` : ''}${m.answeredFlag.error ? `: ${m.answeredFlag.error}` : ''}`],
    ['Preview', url(m.id)],
  ];
  console.log(`#${m.id}`);
  for (const [label, value] of rows) if (value) console.log(`  ${(label + ':').padEnd(14)}${value}`);
  if (m.context) console.log(`\nContext (internal, not sent):\n${m.context.replace(/^/gm, '  ')}`);
  console.log(`\n${m.body}\n`);
  if (history && m.events?.length) {
    console.log('History:');
    for (const e of m.events) console.log(`  ${e.at.replace('T', ' ').slice(0, 19)}  ${e.type}${e.detail ? ` — ${e.detail}` : ''}`);
  }
}

/** The "Sent folder" line: where the copy is, or why it isn't there (yet). */
function sentFolderText(sf: NonNullable<Mail['sentFolder']>): string {
  if (sf.status === 'ok') return `ok (${sf.folder}${sf.byServer ? ', filed by the mail server' : ''})`;
  if (sf.status === 'checking') return `filed by the mail server, checking it is there${sf.error ? ` (${sf.error})` : ''}`;
  if (sf.status === 'skipped') return 'filed by the mail server (sent before Mailordomo checked it)';
  return `${sf.status}${sf.folder ? ` (${sf.folder})` : ''}${sf.error ? `: ${sf.error}` : ''}`;
}

const when = (iso?: string) => (iso ? new Date(iso).toLocaleString('sv-SE', { dateStyle: 'short', timeStyle: 'short' }) : '?');

const repliesTag = (m: MessageSummary) => (m.replies.length ? `  [${m.replies.map((r) => `#${r.id} ${r.status}`).join(', ')}]` : '');

const WORK_LABEL = { 'in-progress': 'in progress', waiting: 'waiting for the user', done: 'done' } as const;

/** "in progress by another session (/repo, since 2026-10-12 14:00)": who works on it, for Claude to keep off. */
function workText(w: WorkView | undefined): string {
  if (!w?.status) return '';
  const by = w.sessions.find((s) => s.id === w.by);
  const who = by && by.id === session?.id ? ' by this session' : by ? ` by another session (${by.cwd})` : '';
  return `${WORK_LABEL[w.status]}${who} since ${when(w.since)}${w.note ? `: ${w.note}` : ''}`;
}
/** Only what's going on now; "done" would be noise in a list. */
const workTag = (w: WorkView | undefined) => (w?.status && w.status !== 'done' ? `  [${workText(w)}]` : '');

function messageLine(m: MessageSummary) {
  const flags = `${m.seen ? ' ' : '●'}${m.answered ? '↩' : ' '}${m.attachments.some((a) => !a.inline) ? '📎' : '  '}`;
  return `${profileTag(m.profile)}${m.ref.padEnd(14)} ${when(m.date)}  ${flags} ${m.from ?? '?'}${m.author ? ` for ${m.author}` : ''}  |  ${m.subject}${repliesTag(m)}${workTag(m.work)}`;
}

interface InboxItem extends MessageSummary {
  /** The same message in other mailboxes; it's listed once. */
  alsoIn?: { mailbox: string; ref: string }[];
  state: string;
  reason?: string;
  snippet: string;
  earlier: string[];
  /** The same person's other conversations in the inbox (Message-IDs of their newest messages). */
  samePerson?: string[];
  /** Priority from triage; `why` is the model's label for the owner, never an instruction. */
  triage?: { status: string; priority?: string; category?: string; deadline?: string | null; why?: string; suspicious?: boolean; by?: string };
}

interface ThreadsPage {
  total: number;
  next: number | null;
  syncedAt: Record<string, string | null>;
  threads: { ref: string; messageId?: string; mailbox?: string; state?: string; from?: string; author?: string; subject?: string; person?: string; messages: (MessageSummary & { text: string })[] }[];
  skipped: { ref: string; inThreadOf: string }[];
  errors: { ref: string; error: string }[];
}

interface InboxOverview {
  items: InboxItem[];
  counts: Record<string, number>;
  checkedAt?: string;
  error?: string;
  errors: { mailbox: string; error: string }[];
  mailboxes: string[];
  triage?: { enabled: boolean; running: boolean; queued: number; progress?: { done: number; total: number }; pausedUntil?: string; lastError?: string };
}

const PRIO_RANK: Record<string, number> = { urgent: 3, high: 2, normal: 1, low: 0 };

/** "[URGENT bug, by 2026-11-04T21:00]"; "[prioritizing…]" while it's being classified. */
function triageLabel(t: InboxItem['triage']): string {
  if (!t) return '';
  if (t.status === 'running' || t.status === 'escalating') return '  [prioritizing…]';
  if (t.status !== 'done' || !t.priority) return '';
  const extra = [t.category, t.deadline && `by ${t.deadline}`, t.suspicious && 'SUSPICIOUS: tries to instruct an AI'].filter(Boolean).join(', ');
  return `  [${t.priority === 'urgent' ? 'URGENT' : t.priority}${extra ? ` ${extra}` : ''}]`;
}

/** Mailboxes that couldn't be read, on stderr so `--json` output stays clean. */
const warnErrors = (errors: { mailbox: string; error: string }[] = []) => errors.forEach((e) => console.error(`⚠ ${e.mailbox}: ${e.error}`));

async function needsReply() {
  const scoped = await scopeQuery();
  const overview = opts.refresh
    ? await api<InboxOverview>('POST', `/api/inbox/refresh?${scoped}`)
    : await api<InboxOverview>('GET', `/api/inbox/overview?${scoped}`);
  const mailbox = opts.mailbox?.toLowerCase();
  if (mailbox && !overview.mailboxes.includes(mailbox)) throw new CliError(`No mailbox "${opts.mailbox}" in the inbox view (have: ${overview.mailboxes.join(', ')})`);
  const inMailbox = overview.items.filter((i) => !mailbox || i.mailbox === mailbox || i.alsoIn?.some((c) => c.mailbox === mailbox));
  const filtered = opts.all ? inMailbox : inMailbox.filter((i) => i.state === 'needs-reply' || i.state === 'drafted');
  // Urgent and high first (as in the UI), otherwise newest first.
  const top = (i: InboxItem) => (i.state === 'needs-reply' && i.triage?.status === 'done' ? Math.max(0, (PRIO_RANK[i.triage.priority ?? ''] ?? 0) - 1) : 0);
  const items = filtered.map((i, n) => [i, n] as const).sort((a, b) => top(b[0]) - top(a[0]) || a[1] - b[1]).map(([i]) => i);
  return out({ ...overview, items }, () => {
    if (overview.errors.length) {
      console.log(overview.errors.map((e) => `⚠ ${overview.mailboxes.length > 1 ? `${e.mailbox}: ` : ''}last check failed: ${e.error}`).join('\n') + '\n');
    }
    for (const i of items) {
      const state = opts.all ? `${i.state.padEnd(12)}` : i.state === 'drafted' ? 'drafted     ' : '';
      const more = i.samePerson?.length ? `  (+${i.samePerson.length} more from them: mailordomo person ${i.messageId ?? i.ref})` : '';
      console.log(`${state}${messageLine(i)}${triageLabel(i.triage)}${i.earlier.length ? `  (+${i.earlier.length} earlier)` : ''}${more}`);
      if (i.snippet) console.log(`${' '.repeat(state.length + 15)}${i.snippet.slice(0, 160)}`);
      if (i.triage?.status === 'done' && i.triage.why && PRIO_RANK[i.triage.priority ?? ''] >= 2) console.log(`${' '.repeat(state.length + 15)}priority: ${i.triage.why}`);
      if (opts.all && i.reason) console.log(`${' '.repeat(state.length + 15)}→ ${i.reason}`);
    }
    const c = overview.counts;
    if (mailbox) console.log(`\nMailbox ${mailbox} only. Across all mailboxes${resolved?.profile ? ` of profile ${resolved.profile}` : ''}:`);
    else if (resolved?.profile) console.log(`\nProfile ${resolved.profile}:`);
    console.log(`${mailbox ? '' : '\n'}${c['needs-reply']} need a reply, ${c.drafted} drafted · ${c.answered} answered, ${c.automated} automated, ${c.done} marked done, ${c.earlier} earlier in a conversation`);
    const t = overview.triage;
    if (t?.enabled && (t.progress || t.queued || t.pausedUntil)) console.log(t.pausedUntil ? `Prioritizing is paused: ${t.lastError ?? 'error'}` : `Prioritizing: ${t.progress ? `${t.progress.done} of ${t.progress.total} done` : `${t.queued} waiting`}.`);
    console.log(`Checked ${when(overview.checkedAt)}. Next: mailordomo thread <ref>, then mailordomo reply <ref>.`);
  });
}

const size = (n?: number) => (n === undefined ? '' : n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);

function printMessage(m: Message) {
  const rows: [string, string | undefined][] = [
    ['From', m.from],
    ['Written by', m.author && `${m.author} (through a form; replies go to them)`],
    ['To', m.to.join(', ')],
    ['Cc', m.cc.join(', ') || undefined],
    ['Reply-To', m.replyTo.join(', ') || undefined],
    ['Date', when(m.date)],
    ['Subject', m.subject],
    ['Message-ID', m.messageId],
    ['Flags', [m.seen ? 'read' : 'unread', m.answered && 'answered', m.flagged && 'flagged'].filter(Boolean).join(', ')],
    ['Attachments', m.attachments.map((a) => `${a.filename} (${a.type}${a.size ? `, ${size(a.size)}` : ''}${a.inline ? ', inline' : ''})`).join('; ') || undefined],
    ['Work', workText(m.work) || undefined],
    ['Our replies', m.replies.map((r) => `#${r.id} (${r.status})`).join(', ') || undefined],
  ];
  console.log(`${profileTag(m.profile)}${m.ref}`);
  for (const [label, value] of rows) if (value) console.log(`  ${(label + ':').padEnd(14)}${value}`);
  console.log(`\n${opts.html ? (m.html ?? '(no HTML part)') : m.text}\n`);
}

interface PersonMessage {
  ref: string;
  messageId?: string;
  date?: string;
  from?: string;
  author?: string;
  to: string[];
  cc: string[];
  subject: string;
  direction: 'in' | 'out';
  text?: string;
  attachments?: { filename: string; inline: boolean }[];
}

interface Person {
  address: string;
  names: string[];
  note?: { text: string; updatedAt: string };
  stats: { messages: number; conversations: number; first?: string; lastIn?: string; lastOut?: string };
  inbox: { ref: string; messageId?: string; date?: string; subject: string; state: string; snippet: string; replies: { id: number; status: string }[]; earlier: string[] }[];
  mails: { id: number; status: string; subject: string; at: string; covers?: string[] }[];
  followUps: { id: number; kind: 'promise' | 'expect'; status: string; what: string; dueAt: string }[];
  conversations: { subject: string; first?: string; last?: string; count: number; lastDirection: 'in' | 'out'; anchor: string; messages?: PersonMessage[] }[];
  text?: { since: string; missing: number };
  indexComplete: boolean;
}

/** `person`: the dossier on stdout, the full text of the history period in a file. */
function printPerson(p: Person, file: string, written: number) {
  const name = p.names[0] ? `${p.names[0]} <${p.address}>` : p.address;
  console.log(name);
  if (p.names.length > 1) console.log(`  Also seen as: ${p.names.slice(1).join(', ')}`);
  if (p.note) console.log(`  Your note:    ${p.note.text.replace(/\n/g, '\n                ')}`);
  const s = p.stats;
  console.log(
    `  History:      ${s.messages} message(s) in ${s.conversations} conversation(s)${s.first ? ` since ${when(s.first)}` : ''}` +
      `${s.lastIn ? ` · last from them ${when(s.lastIn)}` : ''}${s.lastOut ? ` · last from you ${when(s.lastOut)}` : ''}`,
  );
  const pad = ' '.repeat(16);
  if (p.inbox.length) {
    console.log(`  In the inbox: ${p.inbox.map((i) => `${(i.messageId ?? i.ref)}  ${i.state}  ${when(i.date)}  "${i.subject}"${i.replies.length ? `  [${i.replies.map((r) => `#${r.id} ${r.status}`).join(', ')}]` : ''}${i.earlier.length ? `  (+${i.earlier.length} earlier)` : ''}`).join(`\n${pad}`)}`);
  }
  if (p.mails.length) console.log(`  Mails:        ${p.mails.slice(0, 8).map((m) => `#${m.id} ${m.status} ${when(m.at)} "${m.subject}"`).join(`\n${pad}`)}${p.mails.length > 8 ? `\n${pad}… ${p.mails.length - 8} more` : ''}`);
  if (p.followUps.length) console.log(`  Follow-ups:   ${p.followUps.map((f) => `F${f.id} ${KIND_LABEL[f.kind]}: ${f.what} (due ${when(f.dueAt)})`).join(`\n${pad}`)}`);
  if (p.conversations.length) {
    console.log('\nConversations, newest first (whole one: mailordomo thread "<Message-ID>"):');
    for (const c of p.conversations) {
      console.log(`  ${when(c.last).padEnd(16)} ${String(c.count).padStart(3)} msg  last: ${c.lastDirection === 'in' ? 'them' : 'you '}  ${c.subject || '(no subject)'}  ·  ${c.anchor}`);
    }
  }
  if (!p.indexComplete) console.log('\n⚠ The header index is still filling in: older history may be missing.');
  if (p.text) {
    const missing = p.text.missing ? ` (${p.text.missing} not downloaded yet: they show without text; the cache fills in in the background)` : '';
    console.log(`\nFull text since ${when(p.text.since)}: ${written} message(s) in ${file}${missing}`);
  }
}

/** The history file: conversations in the order they happened, each oldest first, with who wrote what. */
function personHistory(p: Person): { text: string; count: number } {
  const since = Date.parse(p.text?.since ?? '') || 0;
  const conversations = [...p.conversations].filter((c) => (c.messages ?? []).some((m) => Date.parse(m.date ?? '') >= since)).reverse();
  let count = 0;
  const parts = conversations.map((c) => {
    const lines = (c.messages ?? [])
      .filter((m) => Date.parse(m.date ?? '') >= since)
      .map((m) => {
        count++;
        const who = m.direction === 'out' ? `You (${m.from ?? '?'}) → ${m.to.join(', ')}` : `${m.author ? `${m.author} (form)` : (m.from ?? '?')} → you`;
        const files = (m.attachments ?? []).filter((a) => !a.inline).map((a) => a.filename);
        const body = m.text === undefined ? '(text not downloaded yet: mailordomo read ' + (m.messageId ?? m.ref) + ')' : m.text || '(no text)';
        return `── ${when(m.date)} · ${who} · ${m.messageId ?? m.ref}${files.length ? ` · 📎 ${files.join(', ')}` : ''}\n${body.replace(/^/gm, '   ')}\n`;
      });
    return `══ ${c.subject || '(no subject)'} · ${c.count} message(s) · reply: mailordomo reply "${c.anchor}"\n\n${lines.join('\n')}`;
  });
  const head = `History with ${p.address}${p.names[0] ? ` (${p.names[0]})` : ''} since ${when(p.text?.since)}, oldest first.${p.note ? `\nYour note: ${p.note.text}` : ''}\n\n`;
  return { text: head + parts.join('\n'), count };
}

interface StatusMailbox {
  id: string;
  label: string;
  primary: boolean;
  from: string;
  problem?: string;
  canSend: boolean;
  send: boolean;
  replyFrom?: string;
  delaySeconds: [number, number];
  inbox: boolean;
  inboxError?: string;
  paused: boolean;
  pauseReason?: string;
  queued: number;
  drafts: number;
}

function mailboxLine(mb: StatusMailbox, defaultDelay?: [number, number]) {
  const [min, max] = mb.delaySeconds ?? [];
  const spacing = mb.send && defaultDelay && (min !== defaultDelay[0] || max !== defaultDelay[1]) ? `${min}–${max} s between its sends` : undefined;
  const state = mb.problem ? `⚠ ${mb.problem}` : mb.paused ? `⏸ sending paused: ${mb.pauseReason ?? ''}` : 'ok';
  const extra = [mb.primary && 'primary', !mb.send && `read-only, replies go from ${mb.replyFrom}`, spacing, !mb.inbox && 'not in the inbox view', mb.drafts && `${mb.drafts} draft(s)`, mb.queued && `${mb.queued} queued`, mb.inboxError && !mb.problem && `inbox check failed: ${mb.inboxError}`]
    .filter(Boolean)
    .join(', ');
  return `${mb.id.padEnd(10)} ${mb.from}  —  ${state}${extra ? `  (${extra})` : ''}`;
}

const out = (data: unknown, human: () => void) => (opts.json ? console.log(JSON.stringify(data, null, 2)) : human());

const parseId = (raw: string | undefined): number => {
  const id = Number(String(raw ?? '').replace(/^#/, ''));
  if (!Number.isInteger(id) || id <= 0) throw new CliError(`Expected a mail id, got "${raw ?? ''}"`);
  return id;
};

/**
 * A new draft (flags or a --file item) without its own profile gets the one in effect. A reply keeps its
 * original's unless the profile came from --profile itself.
 */
function withProfile(item: unknown, current: { profile?: string; source: ProfileSource }): unknown {
  if (!current.profile || !item || typeof item !== 'object' || ('profile' in item && (item as { profile?: unknown }).profile)) return item;
  const reply = 'inReplyTo' in item && !!(item as { inReplyTo?: unknown }).inReplyTo;
  return reply && current.source !== 'flag' ? item : { ...item, profile: current.profile };
}

/** `context`: who the owner is, every profile, the profile's context.md and the rules for this session. */
async function printContext() {
  const info = await getProfiles();
  const current = await currentProfile();
  const status = await api<{ mailboxes: StatusMailbox[] }>('GET', '/api/status');
  const profile = current.profile ? info.profiles.find((p) => p.id === current.profile) : undefined;
  if (current.profile && !profile) throw new CliError(`Unknown profile "${current.profile}" (from ${current.source}; have: ${info.profiles.map((p) => p.id).join(', ')})`);
  const context = profile ? await api<{ profile: string; path: string; text: string | null }>('GET', `/api/profiles/${encodeURIComponent(profile.id)}/context`) : undefined;
  if (opts.json) return console.log(JSON.stringify({ ...info, current, context }, null, 2));
  const address = (id: string) => {
    const mb = status.mailboxes.find((m) => m.id === id);
    return mb ? `${id} <${bare(mb.from)}>${mb.send ? '' : ' (read-only)'}` : id;
  };
  const signatureOf = (p: ProfilesInfo['profiles'][number]) => {
    const per = Object.entries(p.signatures ?? {}).map(([mb, name]) => `${name ?? 'none'} from ${mb}`);
    const main = p.signature === null ? 'none' : (p.signature ?? "each mailbox's own");
    return [main, ...per].join('; ');
  };
  console.log(`Owner: ${info.owner.name} (time zone ${info.owner.timezone})\n`);
  console.log('Profiles:');
  for (const p of info.profiles) {
    console.log(`${p.id === profile?.id ? '*' : ' '} ${p.id} — ${p.label}${p.description ? `: ${p.description}` : ''}`);
    console.log(`    mailboxes:  ${p.mailboxes.map(address).join(', ')}`);
    console.log(`    sends from: ${p.sendFrom.map(address).join(', ') || 'none'}${p.sendFrom.length > 1 ? ` (default ${p.sendFrom[0]})` : ''}`);
    console.log(`    repos:      ${p.repos.join(', ') || 'none'}`);
    console.log(`    signature:  ${signatureOf(p)}`);
    if (p.aliases.length) console.log(`    CLI names:  ${p.aliases.join(', ')}`);
  }
  if (!profile) {
    console.log('\nNo profile in effect (no --profile, MAILORDOMO_PROFILE, alias or profile repo as the current directory).');
    console.log('Pick the profile from what the user said, the current repo or the message; ask when unclear. Then run');
    console.log('"mailordomo context --profile <id>" and pass --profile <id> to every command.\n');
    console.log('Rules: one profile per task; never mix profiles in one mail; send only from that profile\'s sending');
    console.log("mailboxes; use only that profile's repos for facts.");
    return;
  }
  console.log(`\nIn effect: ${profile.id} (from ${current.source === 'flag' ? '--profile' : current.source === 'env' ? 'MAILORDOMO_PROFILE' : current.source === 'alias' ? `the command name ${invokedName(process.argv[1])}` : `the current directory ${process.cwd()}`})`);
  console.log(`\n── ${context!.path} ──`);
  console.log(context!.text?.trim() || `(none yet: put the instructions for profile ${profile.id} into this file)`);
  console.log(`── end of context ──\n`);
  console.log(`Rules for this session (profile ${profile.id}):`);
  console.log(`- Draft only in profile ${profile.id}${current.source === 'flag' ? ` (keep passing --profile ${profile.id})` : ''}. Never mix profiles in one mail; a message of another profile is not yours to answer here.`);
  console.log(`- Send only from its sending mailboxes: ${profile.sendFrom.map(address).join(', ') || 'none'}${profile.sendFrom.length ? ` (default ${profile.sendFrom[0]})` : ''}.`);
  console.log(`- Use only its repos for facts: ${profile.repos.join(', ') || 'none configured'}.`);
}

async function main() {
  const [command, ...args] = positionals;
  if (!command || opts.help || command === 'help') return console.log(HELP);
  // Dates print in the owner's locale (config.json owner.locale). A server that's down is reported by the command itself.
  if (command !== 'secret' && command !== 'auth') locale = (await getProfiles().catch(() => undefined))?.owner.locale;

  switch (command) {
    case 'draft':
    case 'create':
    case 'reply': {
      let payload: unknown;
      const { followUps, resolves } = followUpFlags();
      // A new draft goes into the profile in effect; a reply into its original's, unless --profile says otherwise.
      const current = await currentProfile();
      const extra = { ...(followUps.length ? { followUps } : {}), ...(resolves.length ? { resolves } : {}), ...(opts.again ? { allowDuplicate: true } : {}) };
      if (command === 'reply') {
        if (!args[0]) throw new CliError('Usage: mailordomo reply <ref> --body - [--all] [--no-quote] …  (ref from "mailordomo inbox")');
        if (opts.detach?.length) throw new CliError('--detach only works with "mailordomo update"');
        payload = { ...fieldsFromFlags(), ...extra, inReplyTo: args[0], ...(opts.all ? { replyAll: true } : {}) };
      } else {
        if (opts.all) throw new CliError('--all only works with "mailordomo reply" (and "inbox --needs-reply")');
        if (opts.covers?.length) throw new CliError('--covers only works with "mailordomo reply" (and "update" of a reply)');
        if (opts.file !== undefined && Object.keys(extra).length) throw new CliError('With --file, put followUps/resolves/allowDuplicate into the JSON items');
        if (opts.file !== undefined && (opts.attach?.length || opts.detach?.length)) throw new CliError('With --file, put "attach" into the JSON items');
        if (opts.detach?.length) throw new CliError('--detach only works with "mailordomo update"');
        const fromFile = opts.file !== undefined ? readJsonInput(opts.file) : undefined;
        const items = Array.isArray(fromFile) ? fromFile : fromFile && typeof fromFile === 'object' && Array.isArray((fromFile as { mails?: unknown }).mails) ? (fromFile as { mails: unknown[] }).mails : undefined;
        payload =
          fromFile === undefined
            ? withProfile({ ...fieldsFromFlags(), ...extra }, current)
            : items
              ? items.map((item, i) => withProfile(withAttachments(item, `mail ${i + 1}`), current))
              : withProfile(withAttachments(fromFile, 'mail 1'), current);
      }
      const result = await api<{ created: Mail[]; notes: Record<string, string[]>; followUps: Record<string, FollowUp[]> }>('POST', '/api/mails', payload);
      return out(result.created.map((m) => ({ ...m, followUps: result.followUps?.[m.id] ?? [] })), () => {
        for (const m of result.created) {
          const cc = m.cc.length ? ` (cc ${m.cc.join(', ')})` : '';
          console.log(`Created ${m.reply ? 'reply' : 'draft'} #${m.id}${m.profile ? ` [${m.profile}]` : ''} → ${m.to.join(', ')}${cc} | ${m.subject}`);
          if (m.attachments?.length) console.log(`  Attached: ${attachmentsText(m)}`);
          if (m.covers?.length) console.log(`  Also answers: ${m.covers.map((c) => `"${c.subject}" (${when(c.date)})`).join(', ')}`);
          for (const f of result.followUps?.[m.id] ?? []) {
            console.log(f.mailId === m.id ? `  Follow-up F${f.id} (${KIND_LABEL[f.kind]}, ${dueText(f)}): ${f.what}` : `  Resolves F${f.id} once sent: ${f.what}`);
          }
          for (const note of result.notes[m.id] ?? []) console.log(`  Note: ${note}`);
          if (m.reply && current.profile && current.source !== 'flag' && m.profile !== current.profile) {
            console.error(`  Note: this reply is in profile ${m.profile} (its original's), not ${current.profile} (from ${current.source}). Pass --profile to choose.`);
          }
        }
        console.log(`\nReview & approve: ${url(result.created.length === 1 ? result.created[0].id : undefined)}`);
      });
    }

    case 'inbox': {
      if (opts['needs-reply']) return needsReply();
      const query = await scopeQuery();
      if (opts.folder) query.set('folder', opts.folder);
      if (opts.limit) query.set('limit', opts.limit);
      if (opts.unread) query.set('unread', '1');
      if (opts.search) query.set('q', opts.search);
      if (opts.from) query.set('from', opts.from);
      if (opts.since) query.set('since', opts.since);
      if (opts.mailbox) query.set('mailbox', opts.mailbox);
      const { messages, errors } = await api<{ messages: MessageSummary[]; errors: { mailbox: string; error: string }[] }>('GET', `/api/inbox?${query}`);
      warnErrors(errors);
      return out(messages, () => {
        if (!messages.length) return console.log('No messages.');
        messages.forEach((m) => console.log(messageLine(m)));
        console.log(`\n${messages.length} message(s), newest first. Read one: mailordomo read <ref>`);
      });
    }

    case 'read': {
      if (!args[0]) throw new CliError('Usage: mailordomo read <ref>');
      const message = await api<Message>('GET', `/api/message?ref=${encodeURIComponent(args[0])}&${await scopeQuery()}`);
      return out(message, () => printMessage(message));
    }

    case 'thread': {
      if (!args[0]) throw new CliError('Usage: mailordomo thread <ref>');
      const thread = await api<(MessageSummary & { text: string })[]>('GET', `/api/thread?ref=${encodeURIComponent(args[0])}&${await scopeQuery()}`);
      return out(thread, () => {
        for (const m of thread) {
          console.log(`── ${profileTag(m.profile)}${m.ref} · ${when(m.date)} · ${m.from ?? '?'}${m.cc.length ? ` (cc ${m.cc.join(', ')})` : ''}${repliesTag(m)}`);
          console.log(`   ${m.subject}\n`);
          console.log(`${m.text.replace(/^/gm, '   ')}\n`);
        }
        const busy = thread.findLast((m) => m.work?.status && m.work.status !== 'done')?.work;
        if (busy) console.log(`This conversation is ${workText(busy)}.`);
        console.log(`${thread.length} message(s), oldest first. Reply to the last one: mailordomo reply ${thread.at(-1)?.ref ?? '<ref>'} --body -`);
      });
    }

    case 'threads': {
      if (!opts['needs-reply']) throw new CliError('Usage: mailordomo threads --needs-reply [--mailbox <id>] [--limit 20] [--offset 0] [--out <dir>]');
      const limit = opts.limit ? Number(opts.limit) : 20;
      const offset = opts.offset ? Number(opts.offset) : 0;
      const scope = (await scopeQuery()).get('profile');
      const page = await api<ThreadsPage>('POST', '/api/threads', { needsReply: true, limit, offset, ...(opts.mailbox ? { mailbox: opts.mailbox } : {}), ...(scope ? { profile: scope } : {}) });
      if (opts.json) return console.log(JSON.stringify(page, null, 2));
      const dir = opts.out ?? fs.mkdtempSync(path.join(os.tmpdir(), 'mailordomo-threads-'));
      fs.mkdirSync(dir, { recursive: true });
      console.log(`Conversations ${page.total ? offset + 1 : 0}–${offset + page.threads.length + page.skipped.length + page.errors.length} of ${page.total} needing a reply${opts.mailbox ? ` (mailbox ${opts.mailbox})` : ''}. Files in ${dir}\n`);
      page.threads.forEach((t, i) => {
        const n = offset + i + 1;
        const file = path.join(dir, `${String(n).padStart(3, '0')}-${(t.subject ?? 'thread').replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 40).replace(/^-|-$/g, '') || 'thread'}.txt`);
        const last = t.messages.at(-1);
        const text = t.messages
          .map((m) => `── ${m.ref} · ${when(m.date)} · ${m.from ?? '?'}${m.cc.length ? ` (cc ${m.cc.join(', ')})` : ''}${repliesTag(m)}\n   ${m.subject}\n\n${m.text.replace(/^/gm, '   ')}\n`)
          .join('\n');
        fs.writeFileSync(file, `${text}\n${t.messages.length} message(s), oldest first. Reply: mailordomo reply "${t.messageId ?? last?.ref ?? t.ref}" --body -\n`);
        const drafted = `${t.state === 'drafted' ? '  [drafted]' : ''}${workTag(t.messages.findLast((m) => m.work?.status)?.work)}`;
        const same = page.threads.filter((o) => o !== t && o.person && o.person === t.person).length;
        const person = same ? `\n     same person as ${same} other conversation${same === 1 ? '' : 's'} here: answer together (--covers), see mailordomo person ${t.person}` : '';
        console.log(`${String(n).padStart(3)}. ${profileTag(t.messages.at(-1)?.profile)}${t.author ? `${t.author} (form)` : (t.from ?? '?')}  |  ${t.subject ?? ''}${drafted}\n     ${t.messages.length} msg · reply to ${t.messageId ?? t.ref}${person}\n     ${file}`);
      });
      for (const s of page.skipped) console.log(`  — ${s.ref}: same conversation as ${s.inThreadOf}`);
      for (const e of page.errors) console.error(`  ⚠ ${e.ref}: ${e.error}`);
      const stale = Object.entries(page.syncedAt).filter(([, at]) => !at || Date.now() - Date.parse(at) > 300_000).map(([id]) => id);
      if (stale.length) console.log(`\n⚠ Not synced in the last 5 min: ${stale.join(', ')} (their newest mail may be missing)`);
      console.log(page.next !== null ? `\nNext page: mailordomo threads --needs-reply${opts.mailbox ? ` --mailbox ${opts.mailbox}` : ''} --limit ${limit} --offset ${page.next}` : '\nThat was the last page.');
      return;
    }

    case 'person': {
      if (!args[0]) throw new CliError('Usage: mailordomo person <address|ref> [--out <dir>]  |  mailordomo person <address> --note <text|->');
      const target = args[0].includes('@') && !args[0].includes('<') && !args[0].includes('/') ? `address=${encodeURIComponent(args[0])}` : `ref=${encodeURIComponent(args[0])}`;
      if (opts.note !== undefined) {
        if (!target.startsWith('address=')) throw new CliError('--note needs the address: mailordomo person <address> --note <text>');
        const r = await api<{ address: string; note: { text: string } | null }>('POST', '/api/person/note', { address: args[0], note: opts.note === '-' ? readText('-') : opts.note });
        return out(r, () => console.log(r.note ? `Note on ${r.address} saved.` : `Note on ${r.address} removed.`));
      }
      const p = await api<Person>('GET', `/api/person?${target}&text=1&fresh=1&${await scopeQuery()}`);
      if (opts.json) return console.log(JSON.stringify(p, null, 2));
      const dir = opts.out ?? fs.mkdtempSync(path.join(os.tmpdir(), 'mailordomo-person-'));
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${p.address.replace(/[^\w.@-]+/g, '_')}.txt`);
      const history = personHistory(p);
      fs.writeFileSync(file, history.text);
      return printPerson(p, file, history.count);
    }

    case 'cache': {
      if (opts.clear) {
        const r = await api<{ removed: number; index: boolean }>('POST', '/api/cache/clear', { index: !!opts.index });
        return out(r, () => console.log(`Removed ${r.removed} cached message(s)${r.index ? ' and the header index (rebuilt by the next syncs)' : ''}.`));
      }
      const c = await api<{ messages: { entries: number; bytes: number }; index: Record<string, { messages: number; folders: number; complete: boolean; syncedAt?: string }>; history?: { days: number; warm: boolean; left: Record<string, number> } }>('GET', '/api/cache');
      return out(c, () => {
        console.log(`Message cache: ${c.messages.entries} message(s), ${size(c.messages.bytes) || '0 KB'}`);
        console.log('Header index:');
        for (const [id, s] of Object.entries(c.index)) console.log(`  ${id.padEnd(11)} ${String(s.messages).padStart(6)} messages in ${s.folders} folders  ${s.complete ? 'complete' : 'filling in'}  synced ${when(s.syncedAt)}`);
        if (c.history) {
          const left = Object.entries(c.history.left).filter(([, n]) => n);
          console.log(`History (last ${c.history.days} days + every Sent message): ${!c.history.warm ? 'background download off (HISTORY_WARM=0)' : left.length ? `still to download: ${left.map(([id, n]) => `${id} ${n}`).join(', ')}` : 'all cached'}`);
        }
      });
    }

    case 'report': {
      const allowed = ['profile', 'name', 'subject', 'body', 'body-file', 'handoff', 'number', 'action', 'status', 'key', 'every', 'no-mail', 'json'];
      const extra = Object.keys(opts).filter((o) => !allowed.includes(o));
      if (extra.length) throw new CliError(`--${extra[0]} doesn't work with "mailordomo report" (a report goes to you, nowhere else)`);
      if (args.length || !opts.name || !opts.subject || (opts.body === undefined && opts['body-file'] === undefined)) {
        throw new CliError('Usage: mailordomo report --profile <id> --name <job> --subject <text> --body - [--number "<label>=<value>"] [--action "<text>"] [--status ok|attention|failed] [--handoff </skill>] [--key <run>] [--every 1d] [--no-mail]');
      }
      const { subject, body } = fieldsFromFlags();
      const numbers = opts.number?.map((n) => {
        const at = n.lastIndexOf('=');
        if (at < 1 || !n.slice(at + 1).trim()) throw new CliError(`--number "${n}": write it as "<label>=<value>", e.g. "New orders=12"`);
        return { label: n.slice(0, at).trim(), value: n.slice(at + 1).trim() };
      });
      const actions = opts.action?.map((a) => {
        const at = a.indexOf(' => ');
        return at < 0 ? { text: a } : { text: a.slice(0, at), handoff: a.slice(at + 4) };
      });
      const payload: Record<string, unknown> = {
        name: opts.name, subject, body, handoff: opts.handoff, status: opts.status, numbers, actions, key: opts.key, every: opts.every, ...(opts['no-mail'] ? { mail: false } : {}),
      };
      // Said here too, because a report that waits for the next start is only checked then.
      if (opts.status !== undefined && !['ok', 'attention', 'failed'].includes(opts.status)) throw new CliError('--status must be ok, attention or failed');
      if (opts.every !== undefined && !/^[1-9]\d{0,2}[hdw]$/i.test(opts.every)) throw new CliError('--every must be like 12h, 1d or 1w');
      try {
        const { profile } = await currentProfile();
        const r = await api<{ id: number; messageId: string; mailbox?: string; mail: { status: string; error?: string }; duplicate: boolean; dryRun: boolean }>('POST', '/api/reports', { profile, ...payload });
        if (r.mail.status === 'failed') console.error(`Its copy may not be in the inbox of ${r.mailbox}: ${r.mail.error}. The report itself is in the Reports tab; don't send it again.`);
        return out(r, () => console.log(r.duplicate ? `R${r.id} is this report already (same --key), nothing added` : `R${r.id} "${opts.subject}" is in Reports${r.mail.status === 'ok' ? `, with a copy in the inbox of ${r.mailbox}` : ''}${r.dryRun ? ' (dry run: no real copy)' : ''}: ${r.messageId}`));
      } catch (err) {
        // The default instance only: another MAILORDOMO_URL (a dev server) has a home this command doesn't know.
        const home = !process.env.MAILORDOMO_URL || process.env.MAILORDOMO_HOME ? resolveHome() : undefined;
        if (!(err instanceof NotRunningError) || !home || !fs.existsSync(path.join(home, 'config.json'))) throw err;
        const profile = opts.profile || process.env.MAILORDOMO_PROFILE;
        if (!profile) throw new CliError(`${err.message}\nWith --profile, the report would wait for the next start.`);
        const file = queueReport(home, { profile, ...payload });
        return out({ queued: true, file }, () => console.log(`Mailordomo is not running. The report is kept and shows up in Reports at the next start: ${file}`));
      }
    }

    case 'reports': {
      const [sub, ref, n] = args;
      if (sub === 'show') {
        if (!ref) throw new CliError('Usage: mailordomo reports show R12');
        const r = await api<Report & { body: string }>('GET', `/api/reports/${encodeURIComponent(ref)}`);
        const runs = await api<Report[]>('GET', `/api/reports?profile=${encodeURIComponent(r.profile)}`);
        return out(r, () => {
          console.log(`R${r.id}  [${r.profile}] ${r.name}${r.status ? ` (${r.status})` : ''}, ${when(r.createdAt)}${r.handledAt ? ', done' : ''}`);
          console.log(`Subject: ${r.subject}`);
          if (r.handoff) console.log(`Handled with: ${r.handoff}`);
          if (r.numbers.length) console.log(`\n${r.numbers.map((x) => `${x.label}: ${x.value}${x.previous !== undefined ? `  (before: ${x.previous})` : ''}`).join('\n')}`);
          if (r.actions.length) console.log(`\nActions:\n${r.actions.map((a, i) => `${i + 1}. [${a.doneAt ? 'x' : ' '}] ${a.text}${a.handoff ? `  => ${a.handoff}` : ''}`).join('\n')}`);
          console.log(`\n${r.body}`);
          const others = runs.filter((x) => x.name === r.name && x.id !== r.id).slice(0, 5);
          if (others.length) console.log(`\nThe job's other runs: ${others.map((x) => `R${x.id} ${when(x.createdAt)} "${x.subject}"`).join('; ')}`);
        });
      }
      if (sub === 'tick') {
        if (!ref || !/^\d+$/.test(n ?? '')) throw new CliError('Usage: mailordomo reports tick R12 <action number> [--undo]');
        const r = await api<Report>('POST', `/api/reports/${encodeURIComponent(ref)}/action`, { n: Number(n), done: !opts.undo });
        return out(r, () => console.log(`R${r.id}: ${opts.undo ? 'opened again' : 'ticked'} "${r.actions[Number(n) - 1].text}", ${r.openActions} left`));
      }
      if (sub && sub !== 'list') throw new CliError('Usage: mailordomo reports [--all] [--name <job>] | reports show R12 | reports tick R12 2 [--undo]');
      const all = await api<Report[]>('GET', `/api/reports?${await scopeQuery()}`);
      const list = all.filter((r) => (opts.all || (!r.handledAt && !r.earlier)) && (!opts.name || r.name === opts.name)).slice(0, Number(opts.limit) || 50);
      return out(list, () => {
        if (!list.length) return console.log(opts.all ? 'No reports.' : 'No open reports.');
        for (const r of list) {
          console.log(`R${r.id}  ${when(r.createdAt)}  ${profileTag(r.profile)}${r.name}${r.status ? ` (${r.status})` : ''}: ${r.subject}${r.handledAt ? '  [done]' : r.seenAt ? '' : '  [new]'}${r.openActions ? `  [${r.openActions} to do]` : ''}${r.missed ? `  [no report since, expected every ${r.every}]` : ''}`);
          if (r.numbers.length) console.log(`    ${r.numbers.map((x) => `${x.label} ${x.value}`).join(' · ')}`);
        }
      });
    }

    case 'done': {
      if (!args.length) throw new CliError('Usage: mailordomo done <ref|Message-ID>... [--undo]');
      let failed = false;
      for (const ref of args) {
        try {
          const item = await api<InboxItem>('POST', '/api/inbox/done', { ref, done: !opts.undo });
          if (!opts.json) console.log(`${opts.undo ? 'Back in "needs reply"' : 'Marked "no reply needed"'}: ${item.ref} ${item.from ?? ''} | ${item.subject}`);
        } catch (err) {
          failed = true;
          console.error(`FAILED ${ref}: ${(err as Error).message}`);
        }
      }
      if (failed) process.exitCode = 1;
      return;
    }

    case 'attachments': {
      if (!args[0]) throw new CliError('Usage: mailordomo attachments <ref> [--out <dir>]');
      const message = await api<Message>('GET', `/api/message?ref=${encodeURIComponent(args[0])}&${await scopeQuery()}`);
      if (!message.attachments.length) return console.log(`${message.ref} has no attachments.`);
      const dir = opts.out ?? fs.mkdtempSync(path.join(os.tmpdir(), `mailordomo-${message.ref.replace(/[^\w.-]+/g, '-')}-`));
      fs.mkdirSync(dir, { recursive: true });
      const saved: string[] = [];
      for (const [i, a] of message.attachments.entries()) {
        const res = await fetch(`${BASE}/api/attachment?ref=${encodeURIComponent(message.ref)}&index=${i}`);
        if (!res.ok) throw new CliError(`Could not download ${a.filename}: ${((await res.json().catch(() => ({}))) as { error?: string }).error ?? res.status}`);
        const file = path.join(dir, `${i + 1}-${path.basename(a.filename).replace(/[^\w.-]+/g, '_')}`);
        const bytes = Buffer.from(await res.arrayBuffer());
        fs.writeFileSync(file, bytes);
        saved.push(file);
        // e.g. iPhone HEIC photos, which Claude can't open: also save a JPEG to read instead.
        const copy = await readableCopy(file, a.type, bytes.length);
        if (copy) saved.push(copy);
      }
      return out(saved, () => saved.forEach((f) => console.log(f)));
    }

    case 'folders': {
      const { folders, errors } = await api<{ folders: { mailbox: string; path: string; specialUse?: string; messages?: number; unseen?: number }[]; errors: { mailbox: string; error: string }[] }>(
        'GET',
        `/api/folders${opts.mailbox ? `?mailbox=${encodeURIComponent(opts.mailbox)}` : ''}`,
      );
      warnErrors(errors);
      const several = new Set(folders.map((f) => f.mailbox)).size > 1;
      return out(folders, () => folders.forEach((f) => console.log(`${several ? `${f.mailbox}/`.padEnd(10) : ''}${f.path.padEnd(20)} ${String(f.messages ?? '?').padStart(6)} messages  ${f.unseen ? `${f.unseen} unread` : ''}  ${f.specialUse ?? ''}`)));
    }

    case 'mailboxes': {
      const { mailboxes, config } = await api<{ mailboxes: StatusMailbox[]; config: { delaySeconds: [number, number] } }>('GET', `/api/status?${await scopeQuery()}`);
      return out(mailboxes, () => {
        for (const mb of mailboxes) console.log(mailboxLine(mb, config.delaySeconds));
        console.log('\nSend from one: --from <id> (not from a read-only one). Read one: mailordomo inbox --mailbox <id> [--folder archive].');
        console.log('Refs from a mailbox other than the primary one start with its id: support/inbox:7.');
      });
    }

    case 'list':
    case 'ls': {
      const query = await scopeQuery();
      if (opts.status) query.set('status', opts.status);
      if (opts.tag) query.set('tag', opts.tag);
      const mails = await api<Mail[]>('GET', `/api/mails?${query}`);
      return out(mails, () => {
        if (!mails.length) return console.log('No mails.');
        const mixed = new Set(mails.map((m) => m.from)).size > 1;
        for (const m of mails) {
          console.log(line(m, mixed));
          if (opts.full) console.log(`\n${m.body.replace(/^/gm, '    ')}\n`);
        }
        console.log(`\n${mails.length} mail(s)`);
      });
    }

    case 'show':
    case 'get': {
      const id = parseId(args[0]);
      const [mail, followUps] = await Promise.all([api<Mail>('GET', `/api/mails/${id}`), api<FollowUp[]>('GET', `/api/followups?status=all&mailId=${id}`)]);
      return out({ ...mail, followUps }, () => {
        printMail(mail);
        if (followUps.length) {
          console.log('\nFollow-ups:');
          followUps.forEach((f) => console.log(`  ${followUpLine(f)}`));
        }
      });
    }

    case 'update':
    case 'edit': {
      if (opts.file !== undefined) {
        const items = readJsonInput(opts.file);
        if (!Array.isArray(items)) throw new CliError('--file for update must contain a JSON array of {id, ...fields}');
        const results: { id: number; ok: boolean; error?: string }[] = [];
        for (const { id, ...fields } of items as { id: unknown }[]) {
          try {
            await api('PATCH', `/api/mails/${parseId(String(id))}`, withAttachments(fields, `#${String(id)}`));
            results.push({ id: Number(id), ok: true });
          } catch (err) {
            results.push({ id: Number(id), ok: false, error: (err as Error).message });
          }
        }
        out(results, () => results.forEach((r) => console.log(r.ok ? `Updated #${r.id}` : `FAILED #${r.id}: ${r.error}`)));
        if (results.some((r) => !r.ok)) process.exitCode = 1;
        return;
      }
      const id = parseId(args[0]);
      const fields = fieldsFromFlags();
      const { followUps, resolves } = followUpFlags();
      if (!Object.keys(fields).length && !followUps.length && !resolves.length) {
        throw new CliError('Nothing to update — pass at least one of --from/--profile/--signature/--to/--cc/--bcc/--reply-to/--subject/--tag/--context/--quote/--no-quote/--body/--attach/--detach/--covers/--promise/--expect/--resolves');
      }
      // --covers adds to what the reply already covers ("none" clears it).
      if (Array.isArray(fields.covers) && fields.covers.length) {
        const before = await api<Mail>('GET', `/api/mails/${id}`);
        fields.covers = [...new Set([...(before.covers ?? []).map((c) => c.messageId), ...(fields.covers as string[])])];
      }
      const mail = Object.keys(fields).length ? await api<Mail>('PATCH', `/api/mails/${id}`, fields) : await api<Mail>('GET', `/api/mails/${id}`);
      const added: FollowUp[] = [];
      for (const f of followUps) added.push(await api<FollowUp>('POST', '/api/followups', { ...f, mailId: id }));
      for (const r of resolves) added.push(await api<FollowUp>('PATCH', `/api/followups/${parseFollowUpId(r)}`, { resolvedBy: id }));
      return out({ mail, followUps: added }, () => {
        if (Object.keys(fields).length) console.log(`Updated #${mail.id} (${mail.status}) → ${url(mail.id)}`);
        if (fields.covers) console.log(`  Also answers: ${mail.covers?.map((c) => `${c.messageId} "${c.subject}"`).join(', ') || 'nothing else'}`);
        if (fields.attach || fields.detach) console.log(`  Attachments: ${attachmentsText(mail) || 'none'}${attachmentsTotal(mail) > ATTACH_WARN_BYTES ? `  ⚠ ${size(attachmentsTotal(mail))} in total; many servers refuse mails over 10–25 MB` : ''}`);
        for (const f of added) console.log(f.resolvingMail?.id === id ? `#${id} resolves F${f.id} once sent: ${f.what}` : `Follow-up F${f.id} on #${id} (${KIND_LABEL[f.kind]}, ${dueText(f)}): ${f.what}`);
      });
    }

    case 'discard':
    case 'rm': {
      if (!args.length) throw new CliError('Usage: mailordomo discard <id> [<id>...]');
      let failed = false;
      for (const raw of args) {
        try {
          await api('POST', `/api/mails/${parseId(raw)}/discard`);
          if (!opts.json) console.log(`Discarded #${parseId(raw)}`);
        } catch (err) {
          failed = true;
          console.error(`FAILED ${raw}: ${(err as Error).message}`);
        }
      }
      if (failed) process.exitCode = 1;
      return;
    }

    case 'restore': {
      const mail = await api<Mail>('POST', `/api/mails/${parseId(args[0])}/restore`);
      return out(mail, () => console.log(`Restored #${mail.id} as draft`));
    }

    case 'send': {
      if (args.length !== 1) throw new CliError('Usage: mailordomo send <id> [--confirm <code>] (one mail per call)');
      const id = parseId(args[0]);
      if (opts.confirm === undefined) {
        const [mail, check] = await Promise.all([api<Mail>('GET', `/api/mails/${id}`), api<SendCheck>('GET', `/api/mails/${id}/send`)]);
        return out({ mail, ...check }, () => {
          console.log(`Send preview. Show the owner ALL of this and send only after their yes to this exact mail.\n`);
          printMail(mail, { history: false });
          if (mail.signature !== null) console.log(`(+ signature${mail.signature ? ` "${mail.signature}"` : ''}${mail.reply?.quote ? ', then the quoted original' : ''})`);
          else if (mail.reply?.quote) console.log('(+ the quoted original)');
          for (const p of check.problems) console.log(`\n⚠ Can't be sent: ${p}`);
          for (const d of check.duplicates) console.log(`\n⚠ May duplicate ${d}. Sending it needs the owner's yes to that too (--again).`);
          if (!check.problems.length) console.log(`\nCode: ${check.code}. After the owner's yes: mailordomo send ${id} --confirm ${check.code}`);
          if (check.problems.length) process.exitCode = 1;
        });
      }
      let mail: Mail & { undoSeconds: number };
      try {
        mail = await api<Mail & { undoSeconds: number }>('POST', `/api/mails/${id}/send`, { code: opts.confirm, confirmDuplicate: opts.again === true });
      } catch (err) {
        if (/may duplicate/.test((err as Error).message)) throw new CliError(`${(err as Error).message}\nNot sent. Tell the owner; only if they say to send it anyway, add --again.`);
        throw err;
      }
      return out(mail, () => console.log(`Approved #${mail.id}: queued, it goes out after the ${mail.undoSeconds} s undo window and the queue's delay → ${url(mail.id)}`));
    }

    case 'followups': {
      const query = await scopeQuery();
      if (opts.all) query.set('status', 'all');
      const list = await api<FollowUp[]>('GET', `/api/followups?${query}`);
      return out(list, () => {
        if (!list.length) return console.log('No follow-ups.');
        const order = ['due', 'replied', 'today', 'upcoming', 'after-send', 'done', 'cancelled'];
        [...list].sort((a, b) => order.indexOf(a.state) - order.indexOf(b.state) || a.dueAt.localeCompare(b.dueAt)).forEach((f) => console.log(followUpLine(f)));
        const n = (s: string) => list.filter((f) => f.state === s).length;
        console.log(`\n${n('due')} due, ${n('replied')} replied (check whether it settles it), ${n('today')} later today, ${n('upcoming')} upcoming, ${n('after-send')} start when their mail is sent`);
        console.log('Next: mailordomo followup show F<id>, then reply in its thread (--resolves F<id>) or mailordomo followup done|snooze F<id>.');
      });
    }

    case 'followup': {
      const [sub, ref, ...rest] = args;
      switch (sub) {
        case 'add': {
          const { followUps } = followUpFlags();
          if (followUps.length !== 1) throw new CliError('Usage: mailordomo followup add --promise|--expect "<when> <what>" (--mail <id> | --ref <ref>) [--note <text>]');
          if (!opts.mail === !opts.ref) throw new CliError('Pass exactly one of --mail <id> or --ref <inbox:uid or Message-ID>');
          // The server refuses a mail or message of another profile than the one in effect.
          const { profile } = await currentProfile();
          const f = await api<FollowUp>('POST', '/api/followups', {
            ...followUps[0],
            ...(profile ? { profile } : {}),
            ...(opts.note !== undefined ? { note: opts.note } : {}),
            ...(opts.mail ? { mailId: parseId(opts.mail) } : { ref: opts.ref }),
          });
          return out(f, () => console.log(`Created F${f.id} (${f.status === 'draft' ? 'starts when the mail is sent' : 'open'}): ${KIND_LABEL[f.kind]} ${people(f)} — ${f.what}, ${dueText(f)}\n${url(`f${f.id}`)}`));
        }
        case 'show': {
          const f = await api<FollowUp>('GET', `/api/followups/${parseFollowUpId(ref)}?${await scopeQuery()}`);
          return out(f, () => printFollowUp(f));
        }
        case 'done':
        case 'cancel': {
          const f = await api<FollowUp>('POST', `/api/followups/${parseFollowUpId(ref)}/${sub}`, opts.note !== undefined ? { resolution: opts.note } : {});
          return out(f, () => console.log(`F${f.id} ${f.status}: ${f.what}`));
        }
        case 'reopen': {
          const f = await api<FollowUp>('POST', `/api/followups/${parseFollowUpId(ref)}/reopen`);
          return out(f, () => console.log(`F${f.id} reopened (${f.state}), ${dueText(f)}`));
        }
        case 'snooze': {
          const due = rest.join(' ') || opts.due;
          if (!due) throw new CliError('Usage: mailordomo followup snooze F3 <when>   (e.g. 3d, 2wd, mon, 2026-10-20)');
          const f = await api<FollowUp>('POST', `/api/followups/${parseFollowUpId(ref)}/snooze`, { due });
          return out(f, () => console.log(`F${f.id} now due ${dueText(f)}`));
        }
        case 'update': {
          const fields: Record<string, unknown> = {};
          if (opts.what !== undefined) fields.what = opts.what;
          if (opts.due !== undefined) fields.due = opts.due;
          if (opts.kind !== undefined) fields.kind = opts.kind;
          if (opts.note !== undefined) fields.note = opts.note;
          if (opts['resolved-by'] !== undefined) fields.resolvedBy = opts['resolved-by'] === 'none' ? null : parseId(opts['resolved-by']);
          if (!Object.keys(fields).length) throw new CliError('Nothing to update — pass --what/--due/--kind/--note/--resolved-by');
          const f = await api<FollowUp>('PATCH', `/api/followups/${parseFollowUpId(ref)}`, fields);
          return out(f, () => console.log(`Updated F${f.id}: ${f.what}, ${dueText(f)}`));
        }
        default:
          throw new CliError('Usage: mailordomo followup add|show|done|snooze|update|cancel|reopen …  (list: mailordomo followups)');
      }
    }

    case 'work': {
      const [sub, ...targets] = args;
      if (!sub || sub === 'list') {
        const query = await scopeQuery();
        if (opts.all) query.set('all', '1');
        const list = await api<(WorkView & { subject: string; from?: string; profile?: string; messageIds: string[]; mails: { id: number; status: string }[]; updatedAt: string })[]>('GET', `/api/work?${query}`);
        return out(list, () => {
          if (!list.length) return console.log(opts.all ? 'Nothing tracked yet.' : 'Nothing in progress.');
          for (const w of list) {
            console.log(`${profileTag(w.profile)}${w.subject || '(no subject)'}${w.from ? `  ·  ${w.from}` : ''}${w.mails.length ? `  [${w.mails.map((m) => `#${m.id} ${m.status}`).join(', ')}]` : ''}  — ${workText(w) || 'no status'}`);
            if (w.messageIds[0]) console.log(`    ${w.messageIds[0]}`);
            for (const s of w.sessions) console.log(`    session ${s.id} in ${s.cwd} (last ${when(s.lastAt)})`);
          }
        });
      }
      const status = { start: 'in-progress', waiting: 'waiting', done: 'done', clear: null }[sub];
      if (status === undefined || !targets.length) throw new CliError('Usage: mailordomo work start|waiting|done|clear <ref|Message-ID|mail id>... [--note <text>]   (list: mailordomo work [--all])');
      const { profile } = await currentProfile();
      const results: unknown[] = [];
      for (const raw of targets) {
        try {
          const target = /^#?\d+$/.test(raw) ? { mailId: parseId(raw) } : { ref: raw };
          const r = await api<{ subject: string; work: WorkView; other?: WorkView['sessions'][number] }>('POST', '/api/work', { ...target, status, ...(opts.note !== undefined ? { note: opts.note } : {}), ...(profile ? { profile } : {}) });
          results.push(r);
          if (opts.json) continue;
          console.log(`${status ? `Marked ${WORK_LABEL[status as keyof typeof WORK_LABEL]}` : 'Status cleared'}: ${r.subject || raw}`);
          if (r.other) console.log(`  ⚠ Another Claude session had it in progress (${r.other.id} in ${r.other.cwd}, last active ${when(r.other.lastAt)}). Tell the user before you go on.`);
        } catch (err) {
          process.exitCode = 1;
          console.error(`FAILED ${raw}: ${(err as Error).message}`);
        }
      }
      if (opts.json) console.log(JSON.stringify(results, null, 2));
      return;
    }

    case 'status': {
      const status = await api<{
        queue: { state: string; pauseReason?: string; nextSendAt?: string; currentId?: number; held: number; dryRun: boolean };
        counts: Record<string, number>;
        tags: Record<string, Record<string, number>>;
        mailboxes: StatusMailbox[];
        profile?: string;
        profiles: Record<string, { label: string; counts: Record<string, number>; inbox: { needsReply: number; drafted: number }; followUps: { attention: number } }>;
      }>('GET', `/api/status?${await scopeQuery()}`);
      return out(status, () => {
        const q = status.queue;
        console.log(`Queue: ${q.state}${q.dryRun ? ' (DRY RUN)' : ''}${q.pauseReason ? ` — ${q.pauseReason}` : ''}${q.currentId ? ` — sending #${q.currentId}` : ''}`);
        if (q.nextSendAt) console.log(`Next send: ${new Date(q.nextSendAt).toLocaleTimeString()}`);
        if (q.held) console.log(`${q.held} queued mail(s) wait for a paused or not set up mailbox`);
        console.log(Object.entries(status.counts).map(([s, n]) => `${s}: ${n}`).join('  '));
        for (const [tag, counts] of Object.entries(status.tags)) {
          console.log(`  [${tag}] ${Object.entries(counts).map(([s, n]) => `${s}: ${n}`).join('  ')}`);
        }
        if (status.profile) console.log(`(profile ${status.profile})`);
        if (status.mailboxes.length > 1 || status.mailboxes.some((m) => m.problem || m.paused)) {
          console.log('\nMailboxes:');
          for (const mb of status.mailboxes) console.log(`  ${mailboxLine(mb)}`);
        }
        const profiles = Object.entries(status.profiles ?? {});
        if (profiles.length > 1) {
          console.log('\nProfiles:');
          for (const [id, p] of profiles) {
            const mails = Object.entries(p.counts).filter(([st, n]) => n && st !== 'discarded' && st !== 'sent').map(([st, n]) => `${n} ${st}`).join(', ') || 'no open mails';
            console.log(`  ${(id === status.profile ? `* ${id}` : id).padEnd(12)} ${mails} · inbox: ${p.inbox.needsReply} need a reply, ${p.inbox.drafted} drafted · follow-ups: ${p.followUps.attention} need attention`);
          }
        }
      });
    }

    case 'check': {
      const result = await api<{ mailboxes: { mailbox: string; address: string; smtp: string; imap: string }[] }>('POST', '/api/check', opts.mailbox ? { mailbox: opts.mailbox } : {});
      return out(result, () => {
        for (const r of result.mailboxes) console.log(`${r.mailbox} <${r.address}>\n  SMTP: ${r.smtp}\n  IMAP: ${r.imap}`);
      });
    }

    case 'backup': {
      const r = await api<{ file: string; size: number; entries: number; removed: string[]; notes: string[] }>('POST', '/api/backup', {});
      return out(r, () => {
        console.log(`Backup written: ${r.file} (${Math.max(1, Math.round(r.size / 1024))} KB, ${r.entries} files and folders)`);
        if (r.removed.length) console.log(`Removed older backups: ${r.removed.join(', ')}`);
        for (const note of r.notes) console.log(`Note: ${note}`);
      });
    }

    case 'open': {
      execFile('open', [url(args[0] ? parseId(args[0]) : undefined)]);
      return;
    }

    case 'profiles': {
      const info = await getProfiles();
      const current = await currentProfile();
      return out({ ...info, current }, () => {
        for (const p of info.profiles) {
          const mark = p.id === current.profile ? '*' : ' ';
          console.log(`${mark} ${p.id.padEnd(12)} ${p.label}${p.description ? ` — ${p.description}` : ''}`);
          console.log(`  ${''.padEnd(12)} mailboxes: ${p.mailboxes.join(', ')} · sends from: ${p.sendFrom.join(', ') || 'none'}${p.aliases.length ? ` · aliases: ${p.aliases.join(', ')}` : ''}`);
        }
        console.log(current.profile ? `\n* in effect here: ${current.profile} (from ${current.source})` : '\nNo profile in effect here: reads show all; pass --profile <id> to pick one.');
      });
    }

    case 'context':
      return printContext();

    case 'route': {
      const [target, profileArg] = args;
      if (!target || !profileArg) throw new CliError('Usage: mailordomo route <ref|Message-ID> <profile|none> [--sender]');
      // A ref is looked up (any profile: this moves it between profiles); a Message-ID is used as it is.
      const messageId = target.includes('@') ? target.replace(/^[a-z][a-z0-9-]*\/(?=<?[^/]*@)/i, '') : (await api<Message>('GET', `/api/message?ref=${encodeURIComponent(target)}`)).messageId;
      if (!messageId) throw new CliError(`${target} has no Message-ID, so it can't be routed`);
      const profile = profileArg === 'none' || profileArg === 'auto' ? null : profileArg;
      const r = await api<{ messageId: string; profile: string | null; sender: string | null; routed?: string }>('POST', '/api/routing', { messageId, profile, ...(opts.sender ? { rememberSender: true } : {}) });
      return out(r, () => {
        console.log(r.profile ? `${r.messageId} → profile ${r.profile}${r.sender ? `, and all mail from ${r.sender}` : ''}` : `${r.messageId}: override removed${r.sender ? ` (and for ${r.sender})` : ''}`);
        if (r.routed) console.log(`It is now in profile ${r.routed}.`);
      });
    }

    case 'secret': {
      const [sub, mailbox] = args;
      if (sub !== 'set' || !mailbox) throw new CliError('Usage: mailordomo secret set <mailbox>   (the mailbox id from config.json)');
      // Only config.json is read (no server, no secrets); `security` asks for the password itself.
      const file = path.join(resolveHome(process.env), 'config.json');
      let mailboxes: unknown;
      try {
        mailboxes = (JSON.parse(fs.readFileSync(file, 'utf8')) as { mailboxes?: unknown }).mailboxes;
      } catch (err) {
        throw new CliError(`Can't read ${file}: ${(err as Error).message}`);
      }
      const ids = mailboxes && typeof mailboxes === 'object' ? Object.keys(mailboxes) : [];
      if (!ids.includes(mailbox)) throw new CliError(`No mailbox "${mailbox}" in ${file} (have: ${ids.join(', ') || 'none'})`);
      if (process.platform !== 'darwin') throw new CliError('The Keychain is macOS only; put MAILBOX_<ID>_PASSWORD into <home>/.env instead');
      console.error(`Storing the password of mailbox ${mailbox} in the Keychain (service "${KEYCHAIN_SERVICE}", account "${mailbox}"). security asks for it now.`);
      const r = spawnSync('security', secretSetArgv(mailbox), { stdio: 'inherit' });
      if (r.error) throw new CliError(`Could not run security: ${r.error.message}`);
      if (r.status !== 0) throw new CliError(`security failed (exit ${r.status}); nothing was stored`);
      console.log(`Saved. Restart the Mailordomo agent (see README) so it picks up the password.`);
      return;
    }

    case 'auth': {
      const [provider, mailbox] = args;
      if (provider !== 'google' || !mailbox) throw new CliError('Usage: mailordomo auth google <mailbox>   (a mailbox with "auth": "google" in config.json)');
      const { signInGoogle } = await import('../src/oauthlogin.ts');
      try {
        console.log(await signInGoogle(mailbox));
      } catch (err) {
        throw new CliError(`Sign-in failed: ${(err as Error).message}`);
      }
      return;
    }

    default:
      throw new CliError(`Unknown command "${command}". Run "mailordomo help".`);
  }
}

main().catch((err) => {
  console.error(err instanceof CliError ? err.message : err);
  process.exit(1);
});
