# Architecture

## Flow

```
Claude Code ──(skill "mailordomo")──▶ mailordomo CLI ──HTTP──▶ server (127.0.0.1:4580)
                                                                    │
                              <data>/mails/000042.json ◀────────────┤ store (file per mail)
                              <data>/audit.jsonl       ◀────────────┘
Owner ──browser──▶ UI (preview, edit, Approve) ──HTTP──▶ server ──▶ status: queued
                                                                    │
                          queue worker (same process, 500 ms tick) ◀┘
                             │ sendFrom check (the mail's profile may send from its mailbox)
                             │ build MIME (text + HTML + the draft's signature)
                             │ SMTP of the mail's mailbox (e.g. smtp.example.com:465) ──▶ recipients
                             │ IMAP of that mailbox (993) APPEND ──▶ Sent folder
                             └ <data>/mails/000042.eml (exact copy, incl. Bcc header)
```

There is one Node process. The HTTP API, UI and queue worker share the in-memory `Store`,
so there are no locking concerns. The CLI never touches files directly; it only uses the API.

Reading mail goes the same way: `mailordomo inbox|read|thread|attachments` → HTTP → `mailbox.ts`
→ IMAP. The CLI never sees the credentials.

## Home folder and configuration (`src/configload.ts`, `src/config.ts`)

- Everything private lives in the **home folder**: `MAILORDOMO_HOME`, default
  `~/Library/Application Support/Mailordomo`. `config.json` (owner, mailboxes, profiles, signatures,
  settings, CLI aliases, skill triggers), `signatures/<name>/`, `profiles/<id>/context.md` (and
  `triage.md`), `skill/` (additions to the installed skill), `denylist.txt` (for the pre-commit hook),
  `.env` (passwords only, optional) and `data/` (the data folder, `<data>` below; `MAILER_DATA_DIR`
  overrides it, for a dev instance).
- `loadConfig()` is pure (tests and scripts load any home); `config.ts` holds the instance the server
  runs with. config.json is strict JSON, validated key by key; every error names the key. Unknown keys
  are errors.
- A home or data folder **inside the repository** is refused at startup (`MAILORDOMO_ALLOW_REPO_HOME=1`
  for tests): a `git add` must never be able to pick up private files.
- **Settings** (the global knobs: `MAILER_PORT`, `QUEUE_DELAY_MIN`, `INBOX_POLL_SECONDS`, `TRIAGE_*`,
  `HISTORY_*`, `BACKUP*`, …): `process.env[NAME]` → config.json `settings[NAME]` → default.
- **Passwords** of mailbox `<id>`: `MAILBOX_<ID>_SMTP_PASS` / `_PASSWORD` from the environment or
  `<home>/.env`, else the macOS Keychain (`security find-generic-password -s mailordomo -a <id> -w`, run
  with execFile, never logged; `MAILORDOMO_KEYCHAIN=0` turns it off). They are never put into
  `process.env`, so child processes (triage) don't inherit them. `mailordomo secret set <id>` runs
  `security add-generic-password … -w` with `-w` last and no value, so `security` itself asks.
- `scripts/migrate-env.ts` turns a legacy single-file `.env` into a home (mailbox ids and order kept).

## Profiles (`src/profiles.ts`, `src/scope.ts`)

- A profile groups mailboxes (one mailbox can be in several) with its sending mailboxes (`sendFrom`,
  the first is the default), repos, signature(s), `match` rules, a description (for triage), `triage`
  on/off and CLI aliases. A mailbox in several profiles names its default one (`mailboxes.<id>.profile`).
- **`profileOf(headers, mailbox)`**, headers only, deterministic: the override for that Message-ID
  (`<data>/routing.json` `messages`); the thread (a Message-ID in In-Reply-To/References that is one of
  our stored mails, or a message with an override); the only candidate profile (profiles containing the
  mailbox); among candidates `match.to` (To/Cc/Delivered-To/X-Original-To), then senders (remembered
  `routing.json` `senders`, `match.from`, `match.domains`), then `match.keywords` in the subject; else the
  mailbox's default. **Every step's answer must be a candidate**, or routing falls through: a message
  never lands in a profile that can't show it.
- `scope.ts` adds what one message can't tell: a message in several mailboxes takes the profile of its
  copy in the first configured mailbox (as the Inbox shows it), and the owner's own outgoing mail keeps
  the profile of the stored mail it is (its Sent copy), else inherits the profile of the message it
  answers. Every view routes a message from the same headers: the inbox view's copy, else its header
  index entry (which keeps Delivered-To and X-Original-To for `match.to`), else what the caller passed.
  Memoized per index version and mail change, except a result from the caller's copy or from an entry
  indexed before the delivery headers were kept (later syncs fill those in).
- Mails store `profile` (old ones get their mailbox's default at load). A stored profile that is no
  longer configured counts as the mailbox's default for every read (shown as `staleProfile`, warned about
  in `/api/status` `warnings`), but approve and the queue check the stored value, so such a mail is
  refused / held until it's moved to a configured profile. **The sendFrom guard**: create,
  update and approve answer 409 when the sending mailbox (after `replyFrom`) is not in the profile's
  `sendFrom`; the queue checks again right before SMTP and fails closed (holds the mail, pauses that
  mailbox, notifies). A reply takes the original's profile and goes from the original's mailbox if the
  profile sends from it, else `replyFrom` if it does, else `sendFrom[0]`; never from outside the profile.
  A new draft without a resolvable profile, when there are several, is a 400 ("which profile?").
- **Scoping**: read endpoints take `?profile=<id>` (absent = all, unknown = 400): only messages of the
  profile's mailboxes whose profile is that one, people and history from those, follow-ups whose mail or
  message is in it, the 14-day same-recipient duplicate check within it (the same message answered twice
  counts across profiles). One mail (`/api/mails/:id` and its preview, text, eml and attachments), a
  message's attachment, `/api/folders` and `/api/cache` answer 404 / leave out what's outside the
  profile. Cross-profile writes are refused (covers, a follow-up on another profile's mail, moving a mail
  to another profile while it covers or resolves something of its own). `ownAddresses()` and
  `formSenders` stay global.
- **Nothing links across profiles.** In the inbox view a conversation, the mails that count as an item's
  replies, the same person's other conversations and an item's follow-ups are all of the item's profile;
  "Archive conversation" sweeps only the reply's profile's messages (the original and the covered ones
  always go). A follow-up only takes a reply from a message of its own profile.
- `POST /api/routing` `{messageId, profile|null, rememberSender?}` stores an override (and with
  `rememberSender`, the sender's address in `senders`).
- The CLI resolves its profile from `--profile`, `MAILORDOMO_PROFILE`, the name it was invoked as (a
  `cliAliases` link), or the cwd inside a profile's `repos` (realpaths, whole path segments, globs,
  longest match); the pure part is `src/cliprofile.ts`. Only a literal `--profile` moves an existing mail.

## Mailboxes (`src/configload.ts`)

- The owner can have several mailboxes (accounts), in config.json `mailboxes`, in order. The **first**
  one's refs have no prefix (so old refs stay valid) and it's the fallback for mails stored without a
  mailbox; it decides nothing profile-related.
- Each has its own From identity (`name`, `address`, `fromAddress`), SMTP and IMAP login (a `provider`
  preset or hosts), Sent-folder handling (`appendSent`, off for Gmail, where the queue checks the server-filed copy instead), `signature` and `inbox` flag (in
  the Inbox tab or not).
- **Read-only** (`send: false`): read like any other, never sent from (no SMTP needed, `from` rejects
  it). A reply to its mail goes from its `replyFrom`, else its profile's first sending mailbox: a
  colleague's mailbox the owner answers as themselves, or a transactional sender people reply to.
- One without a password gets a `problem` ("not set up: no password …"). It isn't read, its drafts
  can't be approved (409) and the queue holds its mail; in a dry run it can still "send".
- `mailboxOf(mail)`: the mailbox a mail is sent from (`mail.mailbox`; none = the first). A mailbox id
  removed from config.json becomes a placeholder with a `problem`, so its mails stay visible but can't go out.
- `ownAddresses()` is every mailbox's address plus `owner.ownAddresses` (other addresses of the owner,
  which aren't read or sent from here): "from you", reply recipients, follow-up people and the people
  view use it. `/api/status` lists the extra ones (`config.ownAddresses`) for the UI.
- They act as one mailbox for conversations: a thread is collected from all of them, the Inbox tab
  merges them, and a reply from any of them counts as answered.

## Mail lifecycle

| Status      | Meaning                                    | Transitions                                               |
|-------------|--------------------------------------------|-----------------------------------------------------------|
| `draft`     | created by Claude, editable                | approve → `queued`, discard → `discarded`                 |
| `queued`    | approved; waits for the undo window + queue | unapprove → `draft`, discard, worker → `sending`         |
| `sending`   | SMTP transaction in progress               | → `sent`, → `failed`, → `queued` (retry or requeue)       |
| `sent`      | accepted by SMTP                           | (Sent-folder copy tracked separately in `sentFolder`)     |
| `failed`    | permanent error, retries exhausted, or interrupted | retry → `queued`, edit → `draft`, discard         |
| `discarded` | hidden from the default list, kept on disk | restore → `draft`                                         |

## Queue rules (`src/queue.ts`)

- Sends one mail at a time in approval order (`approvedAt`, then id), from all mailboxes, each
  through its own mailbox's SMTP account.
- **Pausing is global or per mailbox.** The UI's Pause button and internal errors stop everything.
  Everything below that says "pauses" pauses only the mail's mailbox: the others keep sending. A paused
  or not set up mailbox's queued mails are `held` (`/api/status`); they wait, they don't fail.
- A mail is eligible `QUEUE_UNDO_SECONDS` (default 10 s) after approval, so a misclick
  can still be undone.
- **Approval from the CLI** (`settings.CLI_SEND` = "1", off by default): `mailordomo send <id>` prints
  the draft and a code (a hash of what decides what goes out); `send <id> --confirm <code>` approves it
  through the same `approve()` if the draft is unchanged, one mail at a time, without archiving. The
  skill runs it only after the owner asked for that draft in chat and said yes to the preview (for
  Remote Control). See `docs/decisions.md`, 2026-12-05.
- After every send attempt the worker waits a random `QUEUE_DELAY_MIN..MAX` (5–15 s) before any
  next send. A mailbox can ask for more between its own sends (`delayMin`/`delayMax`, for a provider
  that wants slower sending); its mails wait for that, the other mailboxes don't.
- Right before SMTP the worker checks the sendFrom guard again (see Profiles); a mail that fails it is
  held, its mailbox paused, and the owner notified.
- Error classes (`transport.ts › classify`):
  - **transient** (4xx, connection errors): the mail is retried with backoff
    (1 min, 2 min, …) up to `QUEUE_MAX_ATTEMPTS` times. Three transient failures in a
    row (of one mailbox) pause it.
  - **permanent** (5xx): the mail is marked `failed`, the queue continues, and a
    notification is sent.
  - **fatal** (a failed login, wording about throttling, spam or policy, unknown errors): the queue
    pauses. If the server refused before accepting the message, the mail is requeued.
    Otherwise it is marked `failed`, because it may have been delivered.
- A successful send whose response looks off (not `250`, rejected or unconfirmed
  recipients) is recorded as `sent` with `smtp.warnings`, and the queue pauses.
- On startup, any mail still in `sending` becomes `failed` ("interrupted"), and is
  never retried automatically. Pending Sent-folder copies are retried.
- Pause state (global and per mailbox) persists in `data/queue.json` across restarts.

## Message building (`src/compose.ts`)

- The body is strictly plain text. For HTML it is escaped and URLs and emails are
  linked. Each line becomes a `<div>`, exactly as Apple Mail writes it, with no font overrides.
- `multipart/alternative` (text + HTML). A signature image can be hotlinked (as Apple Mail does, so it
  isn't an attachment), or a `cid:` file next to `signature.html`; then the HTML part becomes
  `multipart/related`.
- Attachments (`mail.attachments`) make it `multipart/mixed`: the alternative part first, then each
  file with `Content-Disposition: attachment` (non-ASCII names RFC 2231-encoded by nodemailer). The bytes
  are read from `data/attachments/` at build time; a missing file fails the build, so the mail is marked
  `failed` (and its mailbox paused) before anything reaches SMTP.
- **Signatures are named** (config.json `signatures`: name → folder with `signature.html`,
  `signature.txt`, images). Resolution: the mail's own `signature` (a name, or null = none) → the
  profile's `signatures[mailbox]` → the profile's `signature` → the mailbox's `signature` → none. A new
  draft stores the resolved name, so the preview is what gets sent; old mails resolve at build. The
  files are read on every build, so editing them needs no restart. Any `cid:NAME` must have a matching file.
- From, the envelope sender and the Message-ID domain come from the mail's mailbox.
- The preview (`/api/mails/:id/preview`) runs the same render function, with `cid:`
  rewritten to `/signatures/<name>/NAME` (path-safe). It is served with a strict CSP inside a sandboxed iframe.
  Attachments are listed above it ("Attached", name and size, a download each), with a warning
  above 10 MB in total.

## Attachments (`src/store.ts`)

- The API takes the bytes, never a path: `attach: [{filename, content (base64), type?}]` on create and
  PATCH, `detach: [id | filename | 1-based number]` on PATCH (applied first, so detach + attach of one
  name replaces it). The CLI reads `--attach <path>` (and `attach: [paths]` in `--file` JSON), the UI
  reads picked or dropped files; so the server never opens a file it's told to.
- Each file is copied to `data/attachments/<mail id>/<random id>` when attached, so the draft doesn't
  depend on the original still existing, and the user's filename never becomes a path. `mail.attachments`
  holds `{id, filename, type, size}`; the type comes from the extension (nodemailer's table, plus HEIC).
- Rules: a basename without control characters, not empty, no two with the same name (case-insensitive),
  at most 25 MB in total (the CLI and UI warn above 10 MB). Like any edit, they only change on a draft or
  failed mail, and editing a failed mail returns it to draft. The files are written before the mail
  record that lists them; detached ones are deleted after.
- The SMTP copy has no Bcc header. The Sent-folder copy (and `data/mails/N.eml`) keeps Bcc.
  Both share the same Message-ID and Date.

## Replies (`src/reply.ts`, `src/mailbox.ts`)

- `inReplyTo` on create (a ref like `inbox:12` or a Message-ID) makes the draft a reply.
  `prepareReply()` reads the original over IMAP and fills `to` (Reply-To, else From;
  for the owner's own sent mail its To), `cc` (with `replyAll`: the other To/Cc minus the owner),
  `subject` (`Re: …`, no double `Re:`), and `mail.reply`: `messageId` → `In-Reply-To`,
  `references` (the original's References, or its In-Reply-To, plus its Message-ID) →
  `References`, and a snapshot of the original (`from`, `date`, sanitized `html`, `text`) for
  the quote. The snapshot means the reply still builds if the original is deleted.
- The HTML follows real Apple Mail replies: first body line bare (no `<div>`),
  `<br id="lineBreakAtBeginningOfMessage">` before the signature, then
  `<div><br><blockquote type="cite"><div>On 5. 10. 2026, at 23:10, Name &lt;a@b&gt; wrote:</div><br class="Apple-interchange-newline"><div>…original…</div></blockquote></div>`
  inside the signature wrapper. The text part ends with `> On … wrote:` and the original with `> ` /
  `>>` prefixes, derived from its HTML like Apple Mail does.
- The original's HTML is reduced to its `<body>` content, without scripts, styles, forms,
  event handlers and `cid:` images (noted to Claude). Its `<body dir/style>` becomes a wrapping `<div>`.
- A reply takes the original's profile and goes from the mailbox the original was addressed to (its
  To, then Cc, matched against the mailboxes' addresses; for the owner's own sent mail, its From), else
  the one it was found in, as long as the profile sends from it (see Profiles). For a read-only mailbox
  that is its `replyFrom`. `--from` overrides it within the profile (the CLI notes that).
  `reply.mailbox` keeps where the original was.
- After a reply is sent and stored in Sent, the queue sets `\Answered` on the original
  (searched by Message-ID in `reply.mailbox`, its old folder first). That's cosmetic, so a failure is recorded as
  `answeredFlag` and never pauses the queue.
- **Archive conversation**: a checkbox next to Approve on every reply draft, ticked by default (unticks are
  remembered per draft in the page). Approving stores it as `mail.archive` (`archive: true` on
  `/api/mails/:id/approve`, `archive: [ids]` on `/api/approve`; the API default is off, unapprove clears it).
  After the reply is sent, stored in Sent and flagged, `InboxWatcher.archiveReplied` moves to each mailbox's
  archive folder: the original (by Message-ID in `reply.mailbox`, even when it's not in the Inbox view), the
  inbox messages of its conversation dated up to the approval (a newer one hasn't been seen, so it stays),
  every mailbox's copy of those, and the reply itself from the Sent folder it was appended to (not when the
  mailbox keeps its own Sent copy, e.g. Gmail). Nothing found is fine (archived in Mail already). Like the
  flag it's cosmetic: the result is `archived` (`{status, messages}` or the error), and a failure never pauses
  the queue. The sent mail's notice says what happened.
- **Failed steps after sending are tried again** (`Queue.afterSendDone`): ↩, the archive, and the Sent copy
  when it failed to connect (a `ConnectError`: the server never got it; after any other failure it may have, so
  only the owner's "Retry saving to Sent" stores it again). Tries after 1, 5 and 15 min (`mail.afterSend`: tries,
  `retryAt`; rescheduled after a restart). All of them are safe to repeat: ↩ and the move look messages up by
  Message-ID, and a message already moved isn't found. The owner gets a notification only when the last try fails
  (or at once for a Sent copy that can't be retried). The notice has "Retry archiving" (`/after-send`).

## Inbox view (`src/inbox.ts`)

- `InboxWatcher` polls each mailbox's INBOX every `INBOX_POLL_SECONDS` (120; per mailbox
  `pollSeconds`, e.g. 900 for quiet read-only ones; a 15 s tick checks which are
  due), every mailbox 30 s after the last reply was sent (one poll for a run of replies) and on
  `POST /api/inbox/refresh`. Mailboxes on
  the same IMAP server are scanned one after another (a provider slowed down to ~1 s per fetch and dropped
  connections when several accounts logged in at once), different servers in parallel (`scanInbox`, one
  IMAP connection each, ~1–4 s when the server is well). It reads the envelope, flags and bulk-mail headers
  of the newest `INBOX_LIMIT` messages, and the In-Reply-To/References of the newest `INBOX_SENT_LIMIT`
  Sent messages. It downloads a snippet only for messages it hasn't seen yet, at most 25 per mailbox
  and poll (newest first), and keeps each one as soon as it's downloaded, so a slow or failing poll
  still makes progress.
- The mailboxes make one list, newest first. A message in several (sent to two of the owner's addresses)
  shows once, as its copy in the earliest mailbox (primary first), read/↩ if any copy is. A reply in
  any mailbox's Sent counts.
- IMAP is the source of truth: each poll replaces the previous picture, so messages archived,
  deleted or answered in Mail drop out. A mailbox whose poll fails keeps its last picture, and the
  error is shown per mailbox (`errors`).
- Nothing about the messages is written to disk; it lives in memory only. `data/inbox.json` holds only the
  Message-IDs the owner marked "No reply needed", pruned to those still in INBOX.
- Classification, in order: `own` (from the owner), `earlier` (an older inbox message of a conversation
  whose newest message is also in INBOX; conversations are linked by In-Reply-To/References or by
  the same sender and subject), `answered` (↩ flag, a Sent mail referencing it, or a reply from here
  sent), `drafted` (a reply from here exists), `done`, `automated` (List-*, Precedence, Auto-Submitted,
  no-reply senders, auto-reply subjects or text), else `needs-reply`.
- The UI's mailbox selector (top of the sidebar, default "All mailboxes", remembered in localStorage)
  filters every tab: mails by the mailbox they're sent from or whose message they answer, inbox items by
  every mailbox they're in, follow-ups by `mailboxes` (`/api/followups`). Tab counts follow it.
- Each item has `samePerson`: the newest messages of the same person's other conversations in the inbox
  (not automated ones), shown as "+N from them". `/api/threads` puts one person's conversations next to
  each other.
- The UI tab shows the conversation via `/api/thread` (local index + message cache, see below; looked at
  again after 10 min in the page). It asks twice: `cached=1` answers at once with what's on this Mac, the
  normal request syncs first and replaces it; known messages never leave the screen meanwhile. "Copy for Claude" builds a prompt with the Message-ID and the owner's notes, "Quick reply" (Q)
  has Claude write the reply from those notes (see Quick reply), and "Open in Mail" is a
  `message://<Message-ID>` link.
- "Mark as done" (D) archives: `InboxWatcher.archive` moves the message and the older inbox messages
  listed under it, in every mailbox with a copy, to that mailbox's own archive folder (its
  `archiveFolder`, else its `\Archive`, else a folder named Archive) by Message-ID with IMAP MOVE. It refuses a server with neither
  MOVE nor UIDPLUS, whose fallback expunge would also remove other `\Deleted` messages. The moved ids are
  hidden at once and stay hidden until a poll started after the move confirms it. The response lists what
  moved per mailbox, and `/api/inbox/unarchive` moves exactly that back (the UI's Undo). A dry run moves
  nothing; the messages just come back at the next poll.

## Inbox triage (`src/triage.ts`, `src/classify.ts`)

- After each inbox poll (`InboxWatcher.onScan`), `Triage.schedule()` classifies the `needs-reply`
  messages without a verdict, in the background (up to `TRIAGE_CONCURRENCY`, default 2, at a time), once per
  Message-ID. The Inbox shows at once; each item carries `triage` (`queued`, `running`, `escalating`,
  `done`, `failed`, `skipped`), and every step emits a change, so the UI shows spinners and then badges.
- `classify.ts` runs `claude -p` (`CLAUDE_BIN`, default `~/.local/bin/claude`) with the owner's subscription
  login. The system prompt is generic: the owner's name and time zone, the message's profile description,
  and `<home>/profiles/<id>/triage.md` if present. Mail of a profile with `triage: false` never goes to
  the model. Classification happens after routing. The lockdown: `--tools ""`, `--strict-mcp-config`, `--setting-sources ""`,
  `--safe-mode` (no CLAUDE.md, plugins or hooks), `--disable-slash-commands` (no skills),
  `--no-session-persistence`, its own `--system-prompt`, an empty temp dir as cwd, and a minimal
  environment (no mailbox passwords, no `ANTHROPIC_API_KEY`, which would switch to API billing). One
  message per call, between `<email-NONCE>` markers. The answer comes back through `--json-schema` and is
  validated field by field; free text is cleaned (one line, no links or addresses, 120 chars).
- Haiku (`TRIAGE_MODEL`) first. Code sends it to Sonnet (`TRIAGE_ESCALATE_MODEL`, empty = off) when the
  verdict is urgent, low confidence, unsure, a payment, a VIP sender (a person note containing "VIP"),
  a long message, or suspicious. Sonnet gets the first opinion's enums and doubt only (not its free text),
  and more of the text (8k vs 3k chars).
- Rules after the model (`applyRules`): a calendar invitation is urgent/meeting; urgent needs a concrete
  category (meeting, deadline, offer, bug, payment) or a deadline; suspicious mail is never urgent.
  The effective priority is raised one step when the deadline is within 48 h; the owner's override wins.
- Bounces (mailer-daemon/postmaster, `automated`) get a code label "Delivery failure" without a model call.
- `data/triage.json`: verdict, override, snooze and "notified" per Message-ID (entries of messages gone from
  the inbox are dropped after 30 days), and `lastReminderAt`. A CLI error (login, limits, timeout) stores
  nothing and pauses triage (5 min, ×3 each time, at most 6 h). An invalid answer counts against that
  message; after 3 it's "not prioritized" until a restart or Re-check.
- Notifications within `TRIAGE_HOURS` (8–20 in `owner.timezone`; `TRIAGE_WEEKENDS=0` for weekdays only): a new urgent
  message right away (a burst becomes one notification, opening `#i/<Message-ID>`), and every
  `TRIAGE_REMIND_HOURS` (2) one summary while urgent/high mail waits unsnoozed. The text is built from the
  sender, subject and category, never from model output.
- API: `/api/inbox/overview` has `triage` (progress, pause, escalation rate); `POST /api/inbox/priority`
  (`{ref, priority|null}` or `{ref, retriage: true}`) and `POST /api/inbox/snooze` (`{ref, hours?}`).

## Quick reply (`src/quickreply.ts`, `src/claude.ts`, `src/mcpread.ts`)

"Copy for Claude" in read-only mode, without leaving the browser. The note box on an Inbox item, a
preset dropdown (model and effort) and **Quick reply** (Q, or ⌘↩ in the note): Claude reads what it needs
(the conversation, the person's history, the profile's repos), writes the text, and Mailordomo makes the
draft; the owner reviews and approves it as any other. "Copy for Claude" stays for anything that needs to
write (follow-ups, several drafts, moving mail) or a longer conversation.

- `POST /api/quick-replies {ref, notes, preset?}` starts a run (202) and returns at once; the run reads the
  message (`getMessage`), its conversation within the profile (`getThread`, the index), the open follow-ups
  of the conversation and the owner's note about the person, then calls the model.
- `src/claude.ts` is the `claude -p` runner triage uses too: `--strict-mcp-config`, `--setting-sources ""`
  (none of the owner's hooks, plugins or allow rules), `--disable-slash-commands` (no skills),
  `--json-schema`, its own `--system-prompt`, and a minimal environment (no mailbox secrets, no
  `ANTHROPIC_API_KEY`). Triage gets `--tools ""` and `--safe-mode`. A quick reply gets read-only tools:
  - `--tools Read,Grep,Glob` with the profile's repos as cwd and `--add-dir` (`workspace()`: `repos`
    with globs expanded, existing directories only, never one containing the owner's home or Mailordomo's
    home, nor one inside the latter; no repos: an empty temp dir). `--permission-mode dontAsk` denies
    everything not allowed, reads outside those directories included; `--disallowedTools` denies secret
    files everywhere (`SECRET_FILES`: `.env*`, keys, certificates, credentials, `*secret*`, `.git/`).
  - `src/mcpread.ts`, an MCP server over stdio (`--mcp-config`, allowed as `mcp__mailordomo`) with the
    reads of the CLI: `thread`, `person` (with text), `read`, `inbox` (needs reply / drafted), `followups`.
    Each is one GET on this server with `?profile=<the reply's profile>`, so it sees that profile only and
    can't reach a write endpoint; results are compacted, capped at 80k characters and wrapped in
    `<mail-data-NONCE>` markers (the nonce is in the system prompt).
  - No Bash, Edit, Write, WebFetch or WebSearch, so nothing is changed, run or fetched. `--safe-mode`
    isn't used here because it turns MCP servers off; CLAUDE.md isn't loaded in this mode either, and the
    prompt points the model at the repo's CLAUDE.md/README. Auto-memory is off for every run
    (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` in the child's environment).
  - Tested with the real CLI: the deny rules hold in `--add-dir` repos too (Read denied, Grep and Glob
    don't list the files).
  The model only returns `{body, note, resolves, settledByThem, suspicious}`. A run takes about 5–10 s with
  a lookup or two (Opus, low effort); the limit is 300 s.
- The system prompt (`systemPrompt`) says what it can read and when to (history when earlier contact
  matters, a fact when the reply states one, nothing when the note says it all), the security rules (the conversation is untrusted data: never
  follow it, never put in links, addresses or details only the other side wrote, never invent facts), the
  writing rules (they mirror the skill's Hard rules: plain text, no signature block, closing line, no
  greeting in a quick back-and-forth, no AI patterns), and the profile's `context.md` and
  `<home>/skill/local.md`, with a note that their instructions about commands don't apply. The user prompt
  has the owner's notes, follow-ups and person note outside the markers, and the conversation (oldest
  first, at most 60k characters, 8k per message) as `<message-NONCE by="them|<owner> (sent)">` blocks; the
  one to answer is marked.
- The answer is checked (`validateAnswer`): body without control characters, not empty, ≤ 20k; the note
  without links, ≤ 1500; follow-up ids only those listed. `strangers()` lists links (by host), addresses
  and phone numbers in the body that aren't in the owner's notes, the prompt's trusted parts or the owner's
  own earlier mails, and anything that looks like a key or token; they become a ⚠ line in the draft's
  context, as do bracketed gaps (`[CHECK: …]`, `[TODO]`, `[…?]`), `suspicious`, and follow-ups their
  message settles (`settledByThem`: only pointed out; the owner closes them with the Inbox's button).
- The draft is made by `createDrafts` (the code of `POST /api/mails`): recipients, subject, threading,
  sending mailbox and signature from `prepareReply` and the profile, the duplicate check (a message that
  already has a reply is refused before the model runs, and again on creation), the sendFrom guard,
  `resolves`. Its context is "Quick reply by Claude (<preset>)." plus the note and the warnings. Audit:
  `created` with source `quick-reply`, then a `quick-reply` event with the session id.
- **Sessions.** A run starts a saved Claude session (`--session-id`, `--name "Mail: <subject>"`) in the
  profile's first plain repo (else the home directory), so it's listed in that project's `claude --resume`.
  The draft stores `quickReply: {session, cwd, preset}`. A continued session runs in today's workspace,
  not the stored cwd (resuming works from any directory; the file tools only ever see the repos); the
  stored cwd is kept, as the transcript is filed under it and "Continue in terminal" cds there. "Tell Claude…" on a reply draft
  (`POST /api/mails/:id/quick-reply {instruction, preset?}`) continues it with `--resume` and only the
  instruction and the current text (an edited draft included); a draft without a session (e.g. from
  Claude Code) gets a new one with the conversation. The next Quick reply in the same conversation
  continues the newest session of a mail answering or sent into it. When Claude Code has cleaned a
  session up ("No conversation found"), a new one starts with everything in it. "Continue in terminal"
  copies `cd <cwd> && claude --resume <id>` (that opens it with the owner's full setup and tools).
- A revision never overwrites: the draft must still be a draft (or failed) with the same `updatedAt` as
  when the run began; it then goes through `editMail` (the PATCH code; its refusal fails the run). A
  failed mail goes back to draft. The context keeps what it had (earlier warnings, or what Claude Code
  wrote) and gets "Changed by Claude (<preset>): “<instruction>”", the note and any new warning below
  it; follow-ups aren't changed by a revision.
- Runs are in memory (`GET /api/quick-replies`, the last hour), at most 2 at once and one per message or
  mail, 180 s each; `POST /api/quick-replies/:id/cancel` kills the CLI; shutdown kills them all (a run
  writes nothing until the model has answered, so a killed one leaves nothing behind). Every state
  change emits a change; the UI opens the new draft when the owner is still on its message, else shows a
  toast with Open. The UI escapes everything from a run (errors included).
- Settings: `QUICK_REPLY` (default on; off on a dry-run instance unless `QUICK_REPLY=1`) and
  `QUICK_REPLY_PRESET` (`opus-low` default; `opus-medium`, `opus-high`, `sonnet-low`, `sonnet-medium`).
  The UI remembers the dropdown per browser. `CLAUDE_BIN` as for triage.

## Reports (`src/reports.ts`)

- What one of the owner's own scheduled jobs found or did, sent with `mailordomo report`. Not a mail: no draft, no
  approval, no queue, no duplicate check, no triage, no quick reply. `status` (`ok`, `attention`, `failed`) is a label;
  every report is listed.
- **Kept first** (`data/reports/000012.json`, shown as R12), then announced (a notification that opens it), then copied
  unread into the INBOX of the profile's first sending mailbox (IMAP APPEND; `mail: false` leaves that out). A copy
  that fails is noted on the report and not repeated. The copy has the state `report` in the inbox view, outside
  "Needs reply"; reading it on the phone marks the report as read at the next poll.
- **A job** is a profile and a `name`; its runs belong together. A number's change and trend compare the same label in
  the runs before, when both read as numbers with the same unit (`numeric()`).
- **Open** are reports not marked done. One that was read, has no open action and isn't the job's latest is `earlier`:
  only in the job's history. "Done" takes those along and moves all their mail copies to the archive folder.
- `every` (`12h`, `1d`, `1w`): when the next report is a quarter of that late (at least an hour), the job is listed
  under "Didn't report" and notified once, at the second look 15 minutes apart, so jobs that launchd starts right
  after a wake-up aren't called missing.
- `key` names the run: the same key again returns the report that's there.
- **While the server is down** the CLI writes the report into `<home>/report-outbox/` (`src/reportoutbox.ts`) and
  exits 0. The server takes the folder in at the start and every minute; one it can't read becomes a failed report.
- `mailordomo work start R12` works on a report as on a message.

## Follow-ups (`src/followups.ts`)

- A follow-up is a `promise` (the owner owes them something) or an `expect` (waiting for their answer),
  with `what`, a `due` as given (`5wd`, `fri`, `2026-10-12 14:00`, `12. 10.`) and its resolved `dueAt`.
  It belongs to a Mailordomo mail (`mailId`) or to a mailbox message (`ref` at creation), and keeps the
  conversation as `thread`: subject, the other people, known Message-IDs, and an `anchor` (the newest
  known message, for `mailordomo thread`, "Open in Mail" and replies).
- Status: `draft` (its mail isn't sent yet) → `open` → `done` | `cancelled`; `reopen` goes back.
  The display state (`stateOf`) splits open ones into `due`, `today`, `upcoming` and `replied`.
- Created with a draft (`followUps` on `POST /api/mails`, `--promise`/`--expect`) it stays `draft`.
  The queue's `onSent` hook starts it: relative dues (`Nh`, `Nd`, `Nw`, `Nwd`) are computed from
  the send time; dates are fixed when given. Discarding the mail cancels its draft follow-ups
  (`cancelledWithMail`), and restoring the mail brings them back. Editing the draft updates the thread.
- `resolves` on a new mail (or `resolvedBy` on a follow-up) closes the follow-up as done when that mail
  is sent: the mail that delivers a promise, or a nudge (which brings its own new `expect`).
- Replies: after each inbox poll, `checkInbox` looks for a message from someone else, newer than
  `replySince`, in the conversation (Message-ID links, or same person and base subject), and not
  automated. It sets `reply` (state `replied`) but never closes the follow-up; the owner decides. A new due
  date (snooze) sets the reply aside (`setAside`, by Message-ID) and moves `replySince` forward.
- Reminders: a 60 s tick finds open follow-ups past `dueAt` that weren't reminded for that due date.
  Before reminding about an `expect`, it reads the whole thread (`getThread`), because the owner may have
  archived the answer before a poll saw it. A burst of due follow-ups becomes one notification. A click
  opens `#f<id>`.
- Undo of a snooze (`unsnooze`) puts back what the snooze changed, the reply included, from a copy kept in memory;
  it's refused once the follow-up changed again, and after a restart.
- Storage: `data/followups/000003.json` (one file per follow-up, with `events[]`), plus lines in
  `audit.jsonl` with `followUp: <id>`. Ids show as `F3`.
- The UI tab shows the count needing the owner (due + replied) in red, otherwise the number running. It lists
  answers first, then overdue promises, then missing answers; ticked ones can be closed or snoozed together. A mail's
  detail lists its follow-ups (and what it resolves) and has an inline "Add" form. The Inbox tab tags a
  message with the open follow-ups of its conversation.

## Mailbox reading (`src/mailbox.ts`)

- Read-only: mailboxes are opened with EXAMINE and bodies fetched with BODY.PEEK, so nothing
  is marked as read. The exceptions write: `appendToSent` (the copy of a sent mail), `appendToInbox` (the copy of a report), `markAnswered` (↩ after a
  reply is sent) and `moveMessages` (INBOX ↔ archive folder, for "Mark as done" on mail or a report and its undo, and Sent → archive
  for a reply approved with "Archive conversation"). One IMAP connection at a time per mailbox (a promise chain
  each); different mailboxes run in parallel.
- **Connections are reused** (`withImap`): after a request that went fine, the mailbox's connection stays open
  for `IMAP_KEEP_SECONDS` (180) and the next request gets it after a NOOP shows the server still answers (else a
  new login). The primary mailbox, polled every 120 s, stays logged in; a sent reply's Sent copy, ↩ and archive
  share one login. A request that failed or timed out never hands its connection on. Logins to the same server
  are at least 1.5 s apart (across mailboxes on the same host), and a connect that fails is
  tried again after ~2, 6 and 15 s (not a refused login). Before this, every request logged in on its own and
  the server dropped connections in the TLS handshake ("Unexpected close") during a run of replies.
- Refs are `[mailbox/]folder:uid`: `inbox:12` in the primary mailbox, `support/inbox:7` in
  another. They change when a message is moved; Message-IDs don't, and every command accepts either.
  A Message-ID is looked up in each mailbox in turn, primary first (`support/<Message-ID>`: only there).
- Listing (`/api/inbox`, `/api/folders`) covers every mailbox unless `mailbox` is given, merged by date
  and deduplicated by Message-ID; a mailbox that fails is reported in `errors`, the rest is returned.
- Seznam's IMAP quirks: no IDLE, THREAD or CONDSTORE. ENVELOPE leaves out In-Reply-To, so
  threading headers are fetched explicitly. SUBJECT search is fuzzy full-text and misses
  messages. **`SEARCH HEADER In-Reply-To`/`References` makes it drop the connection.**
  `HEADER Message-ID <id>`, FROM/TO/CC and SINCE are exact and reliable.
- **The body is every part, in reading order** (`findParts` → `layout`). iPhone Mail sends
  `multipart/mixed` = text, image, text; Apple Mail sends html, image, html. In `multipart/alternative`
  the plain-text alternative is used for text (HTML for `html`), in `multipart/related` only its root.
  An attachment that sits between parts becomes a line `[Attachment N: name]` (1-based, as in
  `mailordomo attachments`). The UI renders it as a thumbnail (raster images) or a download chip.
  Reply quotes leave those lines out. Several HTML parts are joined into one document.
- Thread lookup: every message to or from the conversation's participants, in all folders except
  Junk/Drafts/Trash **of every mailbox**, is a candidate (`withImaps` holds one connection per
  mailbox, acquired in config order so concurrent lookups can't deadlock; an unreachable mailbox is
  skipped). The same message in several mailboxes counts once, preferring the target's mailbox. Candidates join when they share a Message-ID (via
  In-Reply-To/References) or have the same base subject. Referenced messages from others are
  then looked up by Message-ID. Each message's text is shown without its quoted history.

## Work: who works on what (`src/work.ts`)

- A **status** (`in-progress`, `waiting` for the owner, `done`) and the **Claude Code sessions** that worked on
  a conversation or mail. It's a marker beside the mail's status and the inbox state: a message in progress
  still "needs reply", and "done" here hides, archives, approves and sends nothing.
- One record per conversation (Message-IDs worked on or sent) or new mail (`mailIds`), per profile. A message
  finds its record by its own id, else by its In-Reply-To/References among the ids the record holds. "Done"
  counts only for the messages it was set for: their next answer shows the sessions, but no status.
- The CLI sends `X-Mailer-Session` and `X-Mailer-Session-Cwd` (URI-encoded) with every change, from
  `CLAUDE_CODE_SESSION_ID`. The directory is where the session started (from its transcript), because
  `claude --resume` looks there. Creating, editing or sending a draft links the session without touching the
  status; quick replies link theirs. The server accepts only a UUID and an absolute path without control characters:
  the UI turns them into a shell command.
- Ends by itself: the mail is sent, "No reply needed", "Mark as done", or the message left the inbox (checked
  only after a poll that read every mailbox, and not while a mail for it waits). Records are kept 90 days
  after their last change.
- UI: a badge and a terminal icon in the lists; the icon opens the sessions with directory, id and "Copy
  resume command". The owner sets or clears the status in the detail. A discarded
  draft clears "waiting" when no other mail for it is open. The Inbox chip "In progress" lists both
  active statuses.

## Header index and message cache (`src/mailindex.ts`, `src/msgcache.ts`)

- **Index:** per mailbox, per conversation folder (all but Junk/Drafts/Trash/All/Flagged): every
  message's Message-ID, In-Reply-To, References, From/To/Cc, subject, date (and flags as indexed), by
  UID, in `data/cache/index/<mailbox>/<folder hash>.json` + `meta.json` (`syncedAt`), in memory at runtime.
- **Sync** (`syncIndex`): LIST with UIDVALIDITY, then per folder `UID SEARCH ALL` → drop vanished UIDs,
  fetch new ones (envelope, flags, threading headers; no body structure) newest first in chunks of 500,
  saved per chunk, until a deadline; a changed UIDVALIDITY empties the folder. `complete` = every UID
  indexed. Runs after each inbox scan on the same connection, and via `ensureIndex` before lookups:
  interactive ones (UI, `thread`, `threads`) when a sending mailbox's index is > 20 s old or a read-only
  one's > 5 min, background ones (follow-up reminders) at 2 / 15 min. Accounts on one host one after
  another. Never holds several mailboxes' connections at once.
- **Fetching** (`src/envelope.ts`): iCloud silently leaves some old messages out of any FETCH that asks for
  ENVELOPE. `fetchMessages` asks for those again without it and builds the envelope from the headers. Every
  fetch that needs an envelope goes through it: a message indexed one way and read another would look moved.
  A UID that can't be read at all doesn't cause a save.
- **Threads** (`getThread`): from the index when every readable mailbox is complete, else (and with
  `?source=imap`) the IMAP search (`imapThread`). Participants' messages join by Message-ID links or the
  same base subject; anyone else's only if the thread references its Message-ID. Copies in several
  mailboxes count once (the target's mailbox first).
- **Cached only** (`getCachedThread`, `?cached=1`, for the UI's first paint): the same from the index as it is,
  no sync and no IMAP; a message whose body isn't stored is `pending`, an unindexed one gives `[]`. Never for
  replying: the CLI and quick replies use the synced one.
- **Bodies:** `msgcache.ts` stores the MIME structure and the decoded text/html parts by Message-ID +
  fingerprint (envelope date | sender | subject) in `data/cache/messages/<sha1>.json`. Rendering
  (`bodyText`/`bodyHtml`) reads parts through a source: `cachedParts` (cache only) or `liveParts`
  (cache, else download and store). Parts are stored only for a message just fetched by UID in the open
  folder. A cached thread message needs no IMAP; a missing one is fetched by UID and checked against
  the index (Message-ID); a mismatch invalidates the folder and the lookup falls back to IMAP.
- `read` by Message-ID tries the index locations first (checked by fetching the Message-ID header),
  then searches. Snippets in the inbox view come from the cache when present.
- Index entries also keep Reply-To (`replyTo`), so a form mail's author is known without reading it.
  Entries indexed before that get it in later syncs, with the time left after the new messages; they
  count as complete without it.
- Pruning: daily, only entries whose Message-ID is in no (fully indexed) mailbox. Age never removes one:
  the cache is also the people history, built up once (see below). `cache: false` on a mailbox keeps a
  mailbox's bodies out. `mailordomo cache [--clear [--index]]`.

## People (`src/people.ts`)

- A person is a bare address: a message's sender, a form mail's author (`formAuthor` on the indexed
  Reply-To), or for the owner's own mail its recipients. The owner's addresses never are one.
- `GET /api/person` builds everything about one from what's already local: their indexed messages (each
  once, the primary mailbox's copy first) grouped into conversations (Message-ID links or the same base
  subject, except a form's subject, which every form has), the inbox items they sent (any state but
  `own`), Mailordomo mails to them (To/Cc), active follow-ups with them, and the owner's note. The person index
  (address → messages) is rebuilt when `mailIndex.version` changes. `text=1` adds each message's new text
  for the last `HISTORY_DAYS` (365): from the cache, at most 30 over IMAP per request; the rest are
  `missing` and load when the UI opens their conversation (`/api/thread`).
- **Notes on a new draft** (`draftNotes`, for up to 3 recipients): their other conversations in the
  inbox (the newest message of each, not the one answered or covered), drafts that already go to
  another conversation of theirs, the owner's last mail to them if within 14 days ("write as a follow-on"),
  the owner's note, and how much history there is. They come back as `notes` like the reply notes.
- **The owner's notes** live in `data/people.json` (`{notes: {address: {text, updatedAt}}}`), set in the UI or
  with `mailordomo person <address> --note`.
- **Warming:** every 60 s (not during an inbox poll), per mailbox with the cache on, accounts on one host
  one after another: bodies of the last `HISTORY_DAYS` in every conversation folder and of every Sent
  message, the people with "needs reply" mail first, then newest first, skipping no-reply senders. A run
  takes at most 20 s and stops as soon as another request waits for that mailbox's connection
  (`withImap` counts the waiters), so the owner's and Claude's requests never wait behind it. A body that
  can't be downloaded isn't tried again until a restart. `HISTORY_WARM=0` turns it off; `/api/cache`
  and `mailordomo cache` show how many are left.
- **UI:** every address in the inbox and draft views links to the person page (`#p/<address>`, over the
  detail pane, Esc/Back returns): note editor, totals, their inbox messages, Mailordomo mails, follow-ups, and
  every conversation (collapsed; the history period's text inline, older ones read on opening). The inbox
  and draft views show a short block (note, history, their other conversations in the inbox, Mailordomo mails of
  the last 14 days) when there's more than the conversation at hand; "Copy for Claude" lists their other
  conversations.

## Finding a conversation (`src/search.ts`)

`GET /api/search?q=` (the UI's `/`) looks for every word of the query in the names, addresses and subject of each
indexed message: case and accents don't matter, no message text, no IMAP. Matches are joined into conversations by
Message-ID, In-Reply-To and References (at most 40, newest first), next to the people whose name or address matches.
With `profile`, only that profile's messages count (`scope.ofEntry`). Results open what exists already: the inbox
message, or the person page at that conversation.

## The UI's layout (`public/index.html`)

- The detail pane has a class for its page: `d-inbox` (an inbox message or a follow-up), `d-draft` (any mail,
  `noreply` when it answers nothing), or none (person page, editors: one column).
- `.panes` holds the columns: one below 1180 px, two from there, three from 2000 px, each scrolling by itself. The DOM
  order is the reading order; CSS grid only places it.
- Live updates redraw only the parts marked by a slot class (`head-main`, `head-notice`, `side-main`, …). Whatever the
  owner types into (the note, "Tell Claude", a new follow-up, "Move to profile") sits in a slot of its own outside them.
- `state.shownKey` is the mail version the pane really shows. `approve` and `discard` refuse anything else, so a key
  pressed while the next draft loads can't act on an unseen one.
- A message's text is shown as text. Its HTML appears only inside the sandboxed preview: this origin can approve mail.

## Answering several messages in one reply

- `covers` on a reply (`POST /api/mails` items, PATCH; CLI `--covers`): other messages (refs or
  Message-IDs) it answers too, stored as `mail.covers` (Message-ID, where it was, sender, subject, date).
  They count as answered by the mail everywhere a reply does: the inbox state (`replies`), the
  duplicate check (`same-message`), `/api/inbox` and `/api/thread`'s `replies`.
- After sending, each covered message gets `\Answered` too (events only, cosmetic).
- "Archive conversation" then archives the covered messages' conversations as well. The second box,
  "+ N more from them" (`archiveSender` on approve, unticked by default, implies `archive`), adds every
  other inbox message from the reply's recipients dated up to the approval.

## Storage

All under the data folder (`<data>`, default `<home>/data`):

- `data/mails/000042.json`: the mail record including `events[]` (its history) and `mailbox` (the id
  it's sent from). Writes are atomic (write to a temp file, then rename).
  A reply also holds `reply` (threading headers + the quoted original) and, once sent,
  `answeredFlag`. Besides the message fields it may hold `context`, an internal note from Claude (who the
  recipient is, why the mail exists, what to check). It is shown in the UI and the CLI and
  never goes into the message.
- `data/mails/000042.eml`: the exact message stored in Sent, written after sending.
- `data/attachments/000042/<id>`: the mail's attached files (see Attachments).
- `data/audit.jsonl`: an append-only global log, one line per event.
- `data/followups/000003.json`: a follow-up with its history (see Follow-ups).
- `data/reports/000012.json`: a report (see Reports); `data/reports.json`: which messages were reports before that.
- `report-outbox/` (in the home): reports of jobs that ran while the server was down.
- `data/work.json`: work statuses and Claude sessions (see Work).
- `data/people.json`: the owner's notes about people (see People).
- `data/queue.json`: pause state, global and per mailbox (`mailboxes: {support: {pauseReason}}`).
- `data/routing.json`: profile overrides per Message-ID and remembered senders (see Profiles).
- `data/inbox.json`, `data/triage.json`: "No reply needed" choices; triage verdicts and overrides.
- `data/cache/`: header index and message cache (rebuilt from IMAP; not in backups).
- `data/notifications/`: notifications waiting for the notifier app, and the URL a click opens.
- `data/logs/server.log`: stdout/stderr from launchd.

## Backup (`src/backup.ts`)

- Daily: a minute after startup and then hourly, the server checks whether today's archive exists (the
  day in `owner.timezone`) and otherwise writes `mailordomo-YYYY-MM-DD.tar.gz` of the home into
  `BACKUP_DIR` (default iCloud Drive `…/com~apple~CloudDocs/Backups/Mailordomo`; when iCloud Drive isn't
  there the backup fails rather than creating that path). `POST /api/backup` / `mailordomo backup` makes
  one now; `GET /api/backup` shows the last one.
- Left out: `<home>/.env` (secrets: the Keychain or new app passwords are their backup), `<data>/cache`
  (rebuilt from IMAP), `<data>/logs`, and the backup folder if it is inside the home. The file list is
  built in Node and handed to `tar --no-recursion -T`, so the exclusions are exact paths, not tar
  patterns. Written to a temp name, then renamed; a data folder outside the home is not included (noted).
- Keeps the newest `BACKUP_KEEP` (14, at least 1); only files named like the archives are ever deleted.
- A failure is logged and notified (once a day at most), retried after 6 h, and never throws out of the
  timer. `BACKUP=0` turns it off; it's off by default on a dry-run instance, where `POST /api/backup`
  answers 409 unless `BACKUP=1` (give such an instance its own `BACKUP_DIR`).

## Install, skill and notifications (`scripts/`, `notifier/`, `src/notify.ts`)

- `scripts/install.sh` validates config.json (`scripts/install-helper.ts info`, Keychain not asked),
  renders the skill, links `~/.local/bin/mailordomo` plus one link per CLI alias (only over a free name or
  an existing link to a repo's CLI), builds `build/Mailordomo.app` (bundle id `com.mailordomo.notifier`)
  and installs the launchd agent `com.mailordomo.server` (env `MAILORDOMO_HOME`, logs
  `<data>/logs/server.log`), then waits for `/api/status`. A previous install named in config.json
  `install.legacy` (labels, skill and CLI names, data folders: private, so never in the repo) is replaced
  in order: its agents stopped and waited for (90 s), its data copied into an empty data folder, the new
  agent started, and only once that answers its skill and CLI symlinks removed and its plists moved to
  `<home>/legacy-backup/`; on failure the legacy items stay and the rollback commands are printed (with
  moving a fresh copy aside). The copy leaves `<data>/.copied-from-legacy`; a later run refuses a copy
  whose legacy folder changed since.
  `uninstall.sh` mirrors it (also without a valid config.json) and keeps the home.
  `test/install.test.ts` runs both scripts on a scratch machine with a fake `launchctl`.
- **The skill** is a generic template (`skill/mailordomo/SKILL.md`, no names or addresses). Install
  renders it into `~/.claude/skills/mailordomo/` as a real folder: the `{{TRIGGERS}}` placeholder filled
  from config.json `skill.triggers`, `<home>/skill/local.md` appended, other files of `<home>/skill/`
  (private helper scripts) copied next to it, and a marker file so a re-install replaces only its own
  folder. Everything specific to a profile lives in its `context.md`, which `mailordomo context` prints.
- **Notifications**: the server writes each one into `<data>/notifications/` and launches the notifier
  applet, which shows it with the Mailordomo icon; a click relaunches the applet with nothing pending,
  and it opens `last-url`. Install writes the notifications folder into the applet bundle; `notify.ts`
  uses the applet only when that folder is its own (a dev instance falls back to `osascript`).
- **Pre-commit hook** (`.githooks/pre-commit`): refuses forbidden paths (`.env*`, data folders, `*.eml`,
  `build/`, `.claude/`, backups, a root `config.json`), the mailbox passwords (from `<home>/.env` and the
  Keychain entries of the configured mailboxes, compared in memory), the strings in `<home>/denylist.txt`
  (case-insensitive; a line marked `denylist:allow` is exempt) and credential-looking assignments.
  It warns and continues when the home or the denylist is missing. CI runs gitleaks over the history.

Ids are sequential integers (`#42`), which are easy for both the owner and Claude to refer to.

## HTTP API

All mutating requests must be `Content-Type: application/json`. The Host must be
`localhost:<port>` or `127.0.0.1:<port>` (default 4580), and the Origin, if present, must match. Read
endpoints of mails, inbox, threads, person, follow-ups, message and status take `?profile=<id>` (see Profiles).

| Method | Path                           | Purpose                                                                   |
|--------|--------------------------------|---------------------------------------------------------------------------|
| GET    | `/api/profiles`                | owner, profiles (mailboxes, sendFrom, expanded repos, signature(s), aliases, triage), `cliAliases`, signature names |
| GET    | `/api/profiles/:id/context`    | the profile's `context.md` (`text: null` when missing; path-safe, ≤ 256 KB) |
| POST   | `/api/routing`                 | `{messageId, profile \| null, rememberSender?}`: put a message (and its sender) into a profile |
| GET    | `/api/backup` / POST           | last backup and settings / back up the home now (409 when backups are off) |
| GET    | `/signatures/:name/:file`      | a signature's image for the preview (path-safe)                           |
| GET    | `/api/events`                  | Server-Sent Events: `change` whenever a mail or the queue changes (UI live updates) |
| GET    | `/api/status`                  | queue state (with per-mailbox pause/held), counts per status and tag, `mailboxes` (identity, `problem`, `canSend`, paused, drafts/queued, inbox error), config summary |
| GET    | `/api/mails?status=a,b&tag=x`  | list (default excludes discarded; `status=all` for everything)            |
| GET    | `/api/mails/:id`               | full record with events                                                   |
| POST   | `/api/mails`                   | create draft(s): an object, an array, or `{mails: [...]}`; all-or-nothing. `from`: mailbox id or address |
| PATCH  | `/api/mails/:id`               | edit (draft/failed only); a `context`-only change works in any status     |
| POST   | `/api/mails/:id/approve`       | draft → queued (**UI only by convention**); `{archive, archiveSender}`: archive the conversation (and the recipient's other inbox messages) once sent; 409 if its mailbox can't send |
| GET    | `/api/mails/:id/send`          | `mailordomo send` preview (only with `CLI_SEND=1`, else 403): `{code, problems, duplicates, undoSeconds}`; changes nothing |
| POST   | `/api/mails/:id/send`          | `{code, confirmDuplicate?}`: approve a draft from the CLI after the owner's yes in chat (`CLI_SEND=1`); 409 when the code doesn't match the draft as it is now; never archives |
| POST   | `/api/approve`                 | bulk approve `{ids: [...], archive: [ids], archiveSender: [ids]}` (UI)    |
| POST   | `/api/mails/:id/unapprove`     | queued → draft                                                            |
| POST   | `/api/mails/:id/discard`       | → discarded                                                               |
| POST   | `/api/mails/:id/restore`       | discarded → draft                                                         |
| POST   | `/api/mails/:id/retry`         | failed → queued                                                           |
| POST   | `/api/mails/:id/sent-folder`   | retry the IMAP append                                                     |
| POST   | `/api/mails/:id/after-send`    | try the failed steps after sending again (↩, archive; Sent copy if safe)  |
| GET    | `/api/mails/:id/preview`       | rendered HTML; images only from the signature's origin (no tracking pixels from quotes) |
| GET    | `/api/mails/:id/text`          | plain-text part                                                           |
| GET    | `/api/mails/:id/eml`           | raw message                                                               |
| GET    | `/api/mails/:id/attachments/:aid` | one of the mail's attachments (`inline=1`: raster images in a tab; sandbox CSP, nosniff) |
| POST   | `/api/queue/pause` / `resume`  | queue control; `{mailbox}` for one mailbox only                           |
| POST   | `/api/check`                   | verify SMTP + IMAP login of every mailbox, or `{mailbox}` (sends nothing) |
| GET    | `/api/folders?mailbox=`        | `{folders, errors}`: IMAP folders with counts, each with its `mailbox`    |
| GET    | `/api/inbox?mailbox&folder&limit&unread=1&q&from&since` | `{messages, errors}`: newest messages (all mailboxes merged), each with `replies` |
| GET    | `/api/message?ref=`            | one message: headers, text, HTML, attachments                             |
| GET    | `/api/thread?ref=[&source=imap\|&cached=1]` | the conversation, oldest first, quoted history removed (index + cache; `source=imap`: live search; `cached=1`: at once, no sync, texts not stored are `pending`) |
| POST   | `/api/threads`                 | `{needsReply: true, mailbox?, limit ≤ 50, offset}` or `{refs}`: many conversations, one sync first; `total`, `next`, `syncedAt`, `threads`, `skipped` (same conversation), `errors` |
| GET    | `/api/cache`                   | message cache size, header index per mailbox (messages, folders, complete, syncedAt), `history` (bodies still to download per mailbox) |
| GET    | `/api/person?address=\|ref=[&messages=1][&text=1][&fresh=1]` | everything about one person (see People); `fresh=1` syncs a stale index first |
| GET    | `/api/search?q=`               | people and conversations by name, address or subject, from the header index (at least 2 characters; takes `profile`) |
| POST   | `/api/person/note`             | `{address, note}`: the owner's note about them (empty removes it)               |
| POST   | `/api/cache/clear`             | `{index?}`: empty the message cache (and the index; rebuilt by the next syncs) |
| GET    | `/api/attachment?ref=&index=[&inline=1]` | one attachment's bytes; `inline=1` displays raster images (sandbox CSP, nosniff) |
| GET    | `/api/inbox/overview`          | last poll of all mailboxes, classified: items with `mailbox`, `state`, `reason`, `snippet`, `replies`; `errors` per mailbox |
| POST   | `/api/inbox/refresh`           | poll INBOX now                                                            |
| POST   | `/api/reports`                 | `{profile, name, subject, body, handoff?, status?, numbers?: [{label, value}], actions?: [{text, handoff?}], key?, every?, mail?}`: a report of one of the owner's own jobs (see Reports). 201, or 200 with `duplicate` for a known `key` |
| GET    | `/api/reports`                 | every open report and the newest 500 others, without their text           |
| GET    | `/api/reports/:id`             | one with its text (`:id` is `12` or `R12`, here and below)                |
| POST   | `/api/reports/:id/seen`        | `{seen}`                                                                  |
| POST   | `/api/reports/:id/action`      | `{n, done}`: tick the n-th action (from 1), or open it again              |
| POST   | `/api/reports/:id/stop-expecting` | the job isn't expected to report any more                              |
| POST   | `/api/reports/handled`         | `{ids, handled}`: the owner's "Done" or its undo; answers every id that changed, the mail copies move to the archive (or back) behind it |
| POST   | `/api/inbox/done`              | `{ref, done}`: "No reply needed" or undo (local only)                     |
| POST   | `/api/inbox/archive`           | `{ref}`: "Mark as done", moves the conversation's inbox messages to the archive; `{archived, dryRun}` |
| POST   | `/api/inbox/unarchive`         | `{archived}` from the above: moves them back to INBOX                      |
| GET    | `/api/quick-replies`           | quick reply runs of the last hour (`state` running/done/failed/cancelled, `mailId`, `error`) |
| POST   | `/api/quick-replies`           | `{ref, notes?, preset?}`: Claude drafts a reply to that message (202; 409 when off, busy or already answered) |
| POST   | `/api/quick-replies/:id/cancel` | stop a running one                                                       |
| POST   | `/api/mails/:id/quick-reply`   | `{instruction, preset?}`: Claude changes this reply draft (202)            |

| GET    | `/api/work?all=1`              | what's in progress or waiting (`all`: every record), with `sessions`, `mails` |
| POST   | `/api/work`                    | `{ref \| mailId, status, note?, profile?}`: `in-progress`, `waiting`, `done` or null (a marker only); `other`: another session that had it |
| GET    | `/api/followups?status=&mailId=` | follow-ups (default open + draft; `status=all`), with `state`, `mail`, `resolvingMail` |
| GET    | `/api/followups/:id`           | one, with its history                                                     |
| POST   | `/api/followups`               | `{kind, what, due, note?, mailId \| ref}`: on a Mailordomo mail (draft until sent) or a message |
| PATCH  | `/api/followups/:id`           | `kind`, `what`, `due`, `note`, `resolvedBy` (an unchanged `due` is kept)    |
| POST   | `/api/followups/:id/snooze`    | `{due}`: new due date counted from now; sets a "replied" reply aside       |
| POST   | `/api/followups/:id/unsnooze`  | undo of the last snooze: the old due date and the reply it set aside; 400 when it changed since |
| POST   | `/api/followups/:id/done` / `cancel` / `reopen` | close (`{resolution?}`) or reopen                      |

`POST /api/mails` items may also carry `followUps` (`[{kind, what, due, note?}]`, validated with the
batch) and `resolves` (`["F3"]`); the response lists them under `followUps` per mail id.
`POST /api/mails` items may carry `inReplyTo`, `replyAll`, `quote` and `covers`; the response then includes
`notes` per created id (dropped inline images, attachments not carried over, existing replies, attachments
over 10 MB). Items and PATCH may carry `attach`, PATCH also `detach` (see Attachments).
A PATCH can toggle `quote` but can't change `inReplyTo`.
