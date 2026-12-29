# Mailordomo — notes for Claude Code

A local, single-user approve-then-send mailer. Claude Code sessions read mailboxes and create **email
drafts** through a CLI; the owner reviews them in a local web UI and clicks **Approve**; a queue sends
approved mails over the mailbox's SMTP with the profile's HTML signature and stores a copy in the IMAP
Sent folder. Several **profiles** (a business, a side project, private mail) share one instance; each
message belongs to exactly one.

Read `docs/architecture.md` before larger changes and add an entry to `docs/decisions.md` when you make
a design decision worth remembering. Planned features are in `docs/roadmap.md`.

## Non-negotiables

1. **Nothing is sent without the owner's approval.** That's their click in the UI, or (only with
   `settings.CLI_SEND` = "1", off by default) `mailordomo send <id> --confirm <code>` after the owner
   asked in chat to send that draft and said yes to its preview (for Remote Control). Keep it one mail
   per call, bound to the previewed content, never archiving, never auto-confirming a duplicate. Don't
   add other approve paths (bulk, by tag, `--all`), and don't make drafts auto-approve. Quick reply and
   triage never send.
2. **Credentials never enter git.** Passwords, Google refresh tokens and the Google OAuth client secret
   live only in the macOS Keychain (service `mailordomo`, account = mailbox id, or `google-oauth-client`)
   or `<home>/.env` (chmod 600), or the shell environment. Never print them, put
   them in a log or error message, commit them, or copy them into docs or examples. Never put them into
   `process.env` (child processes such as triage would inherit them). `.githooks/pre-commit` blocks
   `.env` files, data, these secrets (from `<home>/.env` and the Keychain) and the owner's private
   strings (`<home>/denylist.txt`); keep it working (`git config core.hooksPath .githooks`).
3. **Nothing private in the repository.** Config, signatures, profile contexts, mail, caches and the
   audit log live in the home folder (`MAILORDOMO_HOME`, default
   `~/Library/Application Support/Mailordomo`), never in the repo; startup refuses a home or data folder
   inside it. **Docs, tests, examples and commit messages use made-up people only** (Alice Example, Bob,
   `example.com`, `acme.example`): no real names, addresses, customers, mailbox sizes or stories about
   real mail.
4. **Bound to 127.0.0.1 only.** The Host/Origin/Content-Type checks in `src/server.ts` stop other
   websites from approving mails (CSRF / DNS rebinding). Keep them when adding routes; all mutating
   routes must stay non-GET and JSON.
5. **No duplicate sends.** If it's unclear whether SMTP accepted a message (e.g. the process died
   mid-send), mark it `failed` with an explanation and never retry automatically. See `Queue.recover()`.
6. **Profiles never mix.** A mail goes out only from its profile's `sendFrom` mailboxes (409 on
   create/update/approve, re-checked by the queue before SMTP, failing closed). Routing (`profileOf`) may
   only answer a profile that contains the message's mailbox.

## Layout

```
src/configload.ts loads + validates <home>/config.json (pure), secrets (.env / Keychain), settings
src/config.ts     the server's config instance, mailbox helpers, ownAddresses()
src/profiles.ts   profileOf (routing), routing.json overrides, sendFrom guard, reply mailbox, signature chain, context.md
src/scope.ts      which profile a message is in for scoped reads (first-mailbox copy, own outgoing mail)
src/cliprofile.ts the CLI's profile resolution (--profile, env, alias, cwd) and `secret set` argv
src/oauth.ts      Google OAuth2: access tokens from the refresh token (cached, refreshed), PKCE/consent URL helpers
src/oauthlogin.ts `mailordomo auth google <mailbox>`: browser sign-in, IMAP check as the address, Keychain
src/store.ts      Mail type, one JSON file per mail in <data>/mails/, audit.jsonl, validation
src/compose.ts    plain text → HTML + signature, MIME building (nodemailer MailComposer)
src/transport.ts  SMTP send + error classification, IMAP client, connection check
src/mailbox.ts    IMAP: connections (reused, retried), inbox list, read, thread lookup, attachments, index sync; writes only the Sent copy, \Answered, the archive move and the owner's own reports (INBOX)
src/envelope.ts   fetching messages by UID; the envelope from the headers for those a server (iCloud) leaves out
src/mailindex.ts  local header index of every mailbox (<data>/cache/index/): threads without IMAP searches
src/msgcache.ts   message body parts by Message-ID (<data>/cache/messages/): read once, reused
src/reports.ts    reports of the owner's scheduled jobs (`mailordomo report`, the Reports tab): numbers and their change, actions, missed runs; a copy in the own INBOX, never sent
src/reportoutbox.ts   reports left by the CLI while the server is down (<home>/report-outbox/), taken in at the next start
src/reply.ts      replies: recipients/subject/threading from the original, Apple Mail quote
src/inbox.ts      "Needs reply" view: polls every mailbox's INBOX, merges, classifies, "no reply needed"
src/triage.ts     inbox priority: classifies "needs reply" mail in the background, rules, overrides, reminders
src/claude.ts     the locked-down `claude -p` runner (no settings/skills, minimal env, JSON schema; no tools or read-only ones)
src/classify.ts   one mail → verdict via a locked-down `claude -p` (no tools, nonce markers, validated JSON)
src/quickreply.ts "Quick reply": Claude reads (read-only) and writes a reply's text from the owner's note, the server makes the draft; sessions, "Tell Claude…"
src/mcpread.ts    the quick reply's read-only mail tools: an MCP server (stdio) with GET-only, profile-scoped thread/person/read/inbox/followups
src/followups.ts  follow-ups (promise / expect) on a mail or thread: due dates, reply detection, reminders
src/work.ts       who works on what: a status (in progress / waiting / done) and the Claude sessions, per conversation or mail
src/search.ts     "find a conversation" (UI `/`): people and subjects from the header index, scoped by profile
src/people.ts     one person's history across mailboxes (from the index), notes (<data>/people.json), cache warming
src/duplicates.ts the duplicate check: same message (all profiles), same recipient within 14 days (per profile)
src/queue.ts      single in-process sender: approval order, random delay, retries, pausing (global / per mailbox)
src/backup.ts     daily tar.gz of the home (no cache, logs, .env) into BACKUP_DIR, retention
src/events.ts     change emitter → SSE `/api/events` (UI live updates)
src/notify.ts     macOS notifications (the notifier app, else osascript)
src/server.ts     Hono HTTP API + serves the UI
public/index.html the whole UI (vanilla JS, no build), plus favicons
bin/mailordomo.ts CLI used by Claude Code (talks to the HTTP API only, and reads the session's start directory from its transcript; `secret set` reads only config.json,
                  `auth google` loads the home itself; both are for the owner, never for Claude)
skill/mailordomo/SKILL.md   generic skill template ({{TRIGGERS}}), rendered by install into ~/.claude/skills/mailordomo/
examples/home/    a complete sample home for a made-up person (config.json, signature, profile contexts, skill/local.md)
assets/icons/     icon sources (icon.svg: the mark; app-icon.svg: macOS icon); scripts/build-icons.sh renders them
notifier/         notification applet source + AppIcon.icns
scripts/          install.sh / uninstall.sh (launchd, links, skill, notifier), install-helper.ts (config info,
                  skill rendering), migrate-env.ts (legacy .env → home), build-icons.sh, screenshot.mjs, triage-eval.ts
site/             the public website (https://mailordomo.thedevs.cz): static files in site/public/, a Cloudflare
                  Worker with static assets (`npx wrangler deploy` in site/); made-up examples only, like the docs
test/             node --test suites (temp homes, fake mailboxes, never the network)
```

## Running

- Node ≥ 23.6 runs the `.ts` files directly (type stripping), with no build step. Only **erasable**
  TypeScript is allowed: no enums, namespaces or constructor parameter properties. `pnpm typecheck`
  enforces this (`erasableSyntaxOnly`). Imports use explicit `.ts` extensions.
- Production: launchd agent `com.mailordomo.server` (installed by `scripts/install.sh`, env
  `MAILORDOMO_HOME`), started at login and restarted by launchd if it dies; it runs this checkout
  directly and doesn't watch files. Logs: `<home>/data/logs/server.log`. What a change needs:
  - `src/**` or `<home>/config.json` (loaded once at start): a restart,
    `launchctl kickstart -k gui/$(id -u)/com.mailordomo.server`. After a committed, verified change
    to `src/`, restart it yourself, but only when `mailordomo status` shows no mail `sending` (a
    restart mid-send marks it failed, see `Queue.recover()`) and `/api/status` shows
    `quickReply.running` 0 (a restart kills a running quick reply; nothing is lost but the owner's
    wait). Then check `curl -s localhost:4580/ -o /dev/null -w '%{http_code}'` is 200 and the log shows
    no new errors.
  - `public/index.html` and the other UI files: read on every request, a page reload is enough.
  - `bin/mailordomo.ts`: nothing, every CLI call is a new process.
  - `<home>/profiles/<id>/context.md`, `triage.md`, `<home>/signatures/`: read when used, nothing.
  - CLI aliases, skill triggers, `<home>/skill/` or the skill template: re-run `scripts/install.sh`
    (renders the skill and links; it also restarts the server).
- Development, never touching the real queue, data, Keychain or backups — a scratch home and port 4581:
  ```bash
  mkdir -p /tmp/mailordomo-dev && cp -R examples/home/. /tmp/mailordomo-dev/
  MAILORDOMO_HOME=/tmp/mailordomo-dev MAILORDOMO_KEYCHAIN=0 MAILER_DRY_RUN=1 MAILER_NOTIFY=0 MAILER_PORT=4581 node src/server.ts
  MAILORDOMO_URL=http://localhost:4581 bin/mailordomo.ts …
  ```
  Never use the production port (4580). Delete the scratch home when done.
- Triage, quick replies and backups are off on a dry-run instance. `TRIAGE=1` / `QUICK_REPLY=1` turn
  them on there (they send real mail to the model and use the owner's subscription: keep it to what the
  test needs, and use a fake `CLAUDE_BIN` for UI work); `BACKUP=1` needs a `BACKUP_DIR` of its own, or
  it would write into the real backup folder.
- A dev home pointing at real mailboxes builds its own header index and message cache under its data
  folder (a copy of real mail): delete it when done. `<data>/cache/` is as private as `<data>/mails/`:
  never commit, paste or print it. Mailbox commands (`inbox`, `read`, `thread`) read the real mailbox
  even on a dry-run instance (read-only; dry run skips `\Answered` and the archive move). Don't print or
  paste other people's mail into docs, commits or tests.
- Real test sends go only to an address of the owner's that they named for it.

## Verifying changes

- `pnpm typecheck` and `pnpm test` (`node --test`; tests use temp homes with `MAILORDOMO_KEYCHAIN=0`).
- Dry-run server + CLI round trip: draft → list → update → approve (curl, dev instance only) → sent.
- UI: `node scripts/screenshot.mjs http://localhost:4581/#1 /tmp/ui.png`, which screenshots through the
  DevTools protocol. Don't use Chrome's `--screenshot` flag: with `--virtual-time-budget` it never
  finishes (the UI polls forever), and without it the preview iframe is captured before hotlinked
  signature images are painted.
- Scripts: `bash -n` and `shellcheck`. Never run `install.sh`/`uninstall.sh` to test them on the owner's
  machine; the pure parts are in `scripts/install-helper.ts`, and `test/install.test.ts` runs both scripts
  on a scratch HOME with fake `launchctl`, `curl`, `pnpm`, … first on PATH.
- Icons: edit `assets/icons/*.svg`, then run `scripts/build-icons.sh` (the outputs are committed).

## Committing

- When a task is finished and verified, commit it without being asked. One commit per task: a short
  imperative title, then a body saying what changed and why (see `git log`).
- Before committing, check `git status` / `git diff --staged`: nothing from a home or data folder, no
  `.env`, no credentials, no real people. Never bypass `.githooks/pre-commit` (`--no-verify`).
- Don't commit half-done work or a failing `pnpm typecheck`/`pnpm test`; if the task is stopped midway,
  say what's left instead. Don't push unless the owner asks.

## Conventions

- Keep it small: no database, no frontend framework, no build step. Add a dependency only when it
  clearly earns its place.
- Every state change of a mail goes through `store.record(mail, event, detail)`. That persists the mail
  and appends to `<data>/audit.jsonl`.
- Status flow: `draft → queued → sending → sent | failed`; `draft|queued|failed → discarded`;
  `discarded → draft`; `queued → draft` (unapprove); `failed → queued` (retry); editing a `failed` mail
  returns it to `draft`.
- Anything unexpected from SMTP (non-250 response, rejected recipients, auth or throttling errors,
  unknown errors) **pauses the queue** and sends a notification. Prefer pausing to guessing.
- IMAP reading stays read-only. The only writes are the Sent copy, `\Answered` after a reply, a report's copy in
  the own INBOX, and the owner's "Mark as done" click, on a report too (move to the archive folder); the CLI and the skill never move, flag or delete mail. Never
  use `SEARCH HEADER In-Reply-To/References` on Seznam, because it kills the connection. Don't run IMAP
  commands inside a `fetch()` loop either (imapflow deadlocks); collect first, then download.
- Replies must keep matching Apple Mail's output. When changing `reply.ts`, compare against a real reply
  from Sent.
- The quick reply's writing rules (`systemPrompt` in `src/quickreply.ts`) mirror the skill's "Hard
  rules" (`skill/mailordomo/SKILL.md`): change both together. Quick reply stays read-only: no Bash,
  no write or network tools, no write endpoint in `src/mcpread.ts`; anything that needs to write belongs
  in the skill ("Copy for Claude").
- Profile-specific text (sign-offs, people, products, business rules) belongs in the owner's
  `<home>/profiles/<id>/context.md` or `triage.md`, never in the skill template, prompts or code.
