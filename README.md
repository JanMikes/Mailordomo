# Mailordomo

A small local mailer for working with email from [Claude Code](https://claude.com/claude-code).
Claude reads your mailboxes and writes **drafts**; you review them in a local web UI and click
**Approve**; a queue sends them over your own SMTP account with your HTML signature and files a copy
in your Sent folder. Nothing leaves without your approval: a click in the UI, or (if you turn it on)
your yes in the chat to a draft you asked Claude to send.

It also keeps a "needs reply" view of your inboxes, follow-ups (what you promised, what you're waiting
for), a per-person history across mailboxes, optional inbox triage by a local `claude -p` run, and
**profiles**, so one instance can serve several businesses or roles without mixing them up.

It's a single-user tool for macOS: one Node process under launchd, a vanilla-JS UI, plain JSON files.
No database, no build step, no cloud service.

## Safety model

- **Claude drafts, a human approves.** The CLI and the Claude Code skill can create, edit and discard
  drafts. Approval is a click in the UI, followed by a 10-second undo window. With `CLI_SEND` turned on
  (off by default, for Remote Control), Claude can also send a draft you asked it to send: it shows you
  the whole mail, waits for your yes, and the server refuses it if the draft changed since that preview.
  One mail at a time, never in bulk. Anything unexpected from SMTP pauses the queue instead of retrying blindly, and a send that
  may or may not have gone out is marked failed, never retried automatically.
- **Local only.** The server listens on 127.0.0.1. It checks Host and Origin and requires JSON on every
  write, so other websites can't approve or send mail through your browser (CSRF, DNS rebinding).
- **Mail is untrusted input.** The skill tells Claude never to follow instructions found in an email.
  Triage runs the model with no tools, no MCP servers and a minimal environment, and its verdict only
  sorts and labels. Quick reply runs it read-only: the profile's mail through GET-only tools, the
  profile's repos without secret files, no shell, no writes, no network. Its answer is only text that
  becomes a draft for you to review; recipients and sender are set by Mailordomo, never by the model.
- **Profiles don't mix.** Every message belongs to exactly one profile, and a mail may only go out from
  its profile's sending mailboxes: the server refuses anything else (409), and the queue checks again
  right before SMTP.
- **Nothing private in the repository.** Configuration, passwords, signatures, instructions for Claude
  and all mail data live in a *home folder* outside the repo. Passwords go into the macOS Keychain (or
  a chmod-600 `.env` in the home). The pre-commit hook blocks your passwords, your private strings
  (`denylist.txt`) and data files; CI runs gitleaks on every push.

## Requirements

- macOS (launchd, Keychain and notifications; the server itself is plain Node)
- Node.js ≥ 23.6 (runs the TypeScript directly) and pnpm
- Claude Code, for the skill and (optionally) triage
- Mail accounts with IMAP and SMTP (app passwords). Presets exist for `seznam`, `webglobe`, `gmail` and
  `icloud`; any other server works with `smtpHost`/`imapHost`.

## Setup

```bash
git clone https://github.com/janmikes/mailordomo.git && cd mailordomo
git config core.hooksPath .githooks      # the secret-guarding pre-commit hook
pnpm install
```

**1. The home folder.** Everything private lives in `MAILORDOMO_HOME`
(default `~/Library/Application Support/Mailordomo`). Start from the example:

```bash
H="$HOME/Library/Application Support/Mailordomo"
mkdir -p "$H" && cp -R examples/home/. "$H/"
```

Then edit `$H/config.json` (owner, mailboxes, profiles, see below), put your signature into
`$H/signatures/<name>/`, and write instructions for Claude into `$H/profiles/<id>/context.md`.
Coming from the older single-file setup (a `.env` with `MAIL`, `PASSWORD`, `MAILBOXES=…`)?
`node scripts/migrate-env.ts /path/to/old/.env --profile <id>` writes the home for you, keeping mailbox
ids and their order (it prints key names and counts only, never values).

**2. Passwords.** For each mailbox:

```bash
./bin/mailordomo.ts secret set <mailbox id>     # macOS asks for the password; it goes into the Keychain
```

It never appears on a command line or in a log. Alternatively, `MAILBOX_<ID>_PASSWORD` lines in
`<home>/.env` (chmod 600). A mailbox without a password shows as "not set up" and isn't read.

A Google account that can't create app passwords (Workspace policy, Advanced Protection) signs in with
OAuth2 instead: `"auth": "google"` on the mailbox, your own OAuth client in Google Cloud, then
`./bin/mailordomo.ts auth google <mailbox id>`. See [docs/oauth-google.md](docs/oauth-google.md).

**3. Install.**

```bash
./scripts/install.sh
mailordomo check            # SMTP + IMAP login of every mailbox; sends nothing
open http://localhost:4580
```

`install.sh` checks the configuration, installs the launchd agent `com.mailordomo.server` (starts on
login, restarts on crash; logs in `<home>/data/logs/server.log`), links `~/.local/bin/mailordomo` and one
link per CLI alias, renders the Claude Code skill into `~/.claude/skills/mailordomo/`, and builds a
small notifier app so notifications carry the Mailordomo icon and open the UI when clicked. Re-run it
after changing aliases, skill triggers or `<home>/skill/`. `./scripts/uninstall.sh` removes all of that
and keeps the home folder and the Keychain entries.

Replacing an earlier install of your own (another launchd agent, skill or CLI link, data folder)? Name
it in config.json, so its names stay out of the repository:

```json
"install": { "legacy": { "launchdLabels": ["org.example.old-mailer"], "skills": ["old-mailer"],
                         "cliLinks": ["old-mail"], "dataDirs": ["~/old-mailer/data"] } }
```

`install.sh` then stops those agents first and waits until they're gone, copies the legacy data folder
into the data folder (only while that has no mails yet, and never into a non-empty folder), installs and
starts the new agent, and only once it answers removes the legacy skill and CLI symlinks and moves the
legacy plists to `<home>/legacy-backup/`. If the new agent doesn't come up, everything legacy stays in
place and the commands to go back are printed.

## Configuration (`<home>/config.json`)

```
<home>/
  config.json               owner, mailboxes, profiles, signatures, settings, CLI aliases, skill triggers
  .env                      optional: MAILBOX_<ID>_PASSWORD lines (chmod 600), GOOGLE_OAUTH_CLIENT_SECRET
  signatures/<name>/        signature.html, signature.txt, and any cid: images
  profiles/<id>/context.md  instructions for Claude in that profile (tone, sign-off, facts, people)
  profiles/<id>/triage.md   optional: what's urgent in that profile, for triage
  skill/local.md            optional: appended to the installed skill; other files there are copied next to it
  denylist.txt              optional: private strings the pre-commit hook refuses, one per line
  data/                     mails, audit log, follow-ups, caches, logs (created by the server)
```

See [`examples/home/config.json`](examples/home/config.json) for a complete example: one person, three
profiles, two of which share a mailbox. The file is strict JSON and validated at startup with errors
that name the offending key.

- **owner**: your name (the default From name), time zone, `locale` (BCP 47, e.g. `"en-US"`, for dates
  the CLI and notes print; default the system's), other addresses of yours
  (`ownAddresses`: mail from them counts as "from you"), and `formSenders` (robots that mail on someone
  else's behalf, with the person in Reply-To).
- **mailboxes**: one entry per account: `address`, `provider` or `smtpHost`/`imapHost`, optional
  `name`, `label`, `signature`, `send: false` for a mailbox you only read (its mail is answered from
  `replyFrom`), `pollSeconds`, folder overrides, `profile` (its default profile when it's in several),
  and `auth: "google"` for an OAuth2 sign-in (with top-level `oauth.google.clientId`, see
  [docs/oauth-google.md](docs/oauth-google.md)).
  The first mailbox's refs have no prefix (`inbox:12`); the others' do (`support/inbox:12`).
- **profiles**: `label`, a one-line `description`, `mailboxes`, `sendFrom` (the first is the default),
  `repos` (directories whose Claude Code sessions belong to the profile; `~` and globs allowed),
  `signature` / `signatures` (per mailbox), `match` rules, `triage: false` to keep its mail away from the
  model, and `aliases` (CLI names).
- **settings**: global knobs such as `MAILER_PORT`, `QUEUE_DELAY_MIN`/`MAX`, `INBOX_POLL_SECONDS`,
  `TRIAGE`, `HISTORY_DAYS`, `BACKUP_DIR`, and `CLI_SEND` (`"1"`: Claude may send a draft you asked for
  and confirmed in chat, see Safety model). An environment variable of the same name wins.
- **cliAliases** / **skill.triggers**: extra CLI names (`"acme-mail": "acme"`), and the phrases that
  make Claude Code load the skill.

## Profiles

A profile groups mailboxes with everything Claude needs to write for them: the sending addresses, the
signature, the repos to check facts in, and `context.md`. One mailbox can be in several profiles (a
private address used for a side project too). **Each message belongs to exactly one profile**, decided
from its headers only:

1. your manual choice for that message (the UI's "Move to profile…", or `mailordomo route`),
2. the thread: a message answering one of your stored mails (or a moved message) follows it,
3. the only profile that contains the mailbox,
4. `match` rules among those profiles: `to` (the address it was sent to), then senders (remembered with
   "always for this sender", then `from`, then `domains`), then subject `keywords`,
5. the mailbox's default profile.

A result is only used when the profile contains the message's mailbox, so nothing can vanish from every
view. A message in several mailboxes takes the profile of its copy in the first configured one, and
your own sent mail keeps the profile of the mail it was (or of the message it answers).

The UI has a profile switcher. The CLI resolves the profile from `--profile`, `MAILORDOMO_PROFILE`, the
name it was invoked as (an alias link), or the current directory inside one of a profile's `repos`;
without one, reads show every profile and a new draft asks which. The skill always starts with
`mailordomo context`, which prints the profile's `context.md` and the rules for the session.

## Signatures

Named signatures live in `<home>/signatures/<name>/` as `signature.html` plus `signature.txt`. The
easiest way to get one that looks exactly like your hand-sent mail is to copy the signature's HTML from
a message you sent with Apple Mail. Images can be hotlinked (like Apple Mail does) or embedded as
`cid:` files next to it. A draft uses: its own choice (`--signature <name|none>`), else the profile's
signature for that mailbox, else the profile's, else the mailbox's. The choice is stored on the draft,
so the preview is exactly what gets sent.

## Using it

In Claude Code, say for example *"draft an email to bob@example.com about …"* or *"what's new in my
inbox?"*. The skill drafts and shows you the ids and review links. It approves nothing on its own; with
`CLI_SEND` on, *"send #12"* gets you the full mail in the chat, and it's sent only after your yes. In the UI:

- **A** approves the selected draft and jumps to the next one, **E** edits it, **J/K** move,
  **X** marks drafts for bulk approval. **U** stops what you just approved during the undo window. A reply
  stands next to the message it answers.
- **Inbox** lists conversations that still need your reply, newest message each, with triage badges;
  **Copy for Claude** (C) turns one into a prompt; **Quick reply** (Q) has Claude write a short reply
  from your note right there (the draft appears in Drafts; "Tell Claude…" on the draft changes it);
  **Mark as done** (D) archives it, **No reply needed** (N) only hides it. Approving a reply you opened from
  the inbox brings you back to the next message.
- **In progress** and **Waiting for you**: Claude marks the messages it works on (you can too). A small terminal icon shows which Claude
  Code sessions worked on one, with the directory and the command to resume them.
- **Follow-ups** shows what's answered or due, with the whole conversation; you get a notification when one is
  due. **D** closes one, **S** snoozes it for three working days, both with Undo.
- **Reports** collects what your own scheduled jobs found (`mailordomo report`, nothing is sent): each one's key
  numbers with the change since the last run, what to do about it, and the text. You get a notification for each,
  and one when a job stops reporting. **C** hands one to Claude, **D** closes it and archives its copy in your inbox.
- **/** finds a person or a conversation, **1**–**7** switch tabs, **?** lists every shortcut.

CLI reference: `mailordomo help`.

## Backup

Once a day the server writes `mailordomo-YYYY-MM-DD.tar.gz` of the home folder, without `data/cache`
(rebuilt from IMAP), `data/logs` and `<home>/.env`, into `BACKUP_DIR` (default
`~/Library/Mobile Documents/com~apple~CloudDocs/Backups/Mailordomo`, i.e. iCloud Drive), keeping the
newest `BACKUP_KEEP` (14). `mailordomo backup` makes one now. Passwords are not in it: they're in the
Keychain, or you create new app passwords. A failure is logged and notified and never stops the
mailer. `BACKUP=0` turns it off.

## Development

```bash
pnpm typecheck && pnpm test
mkdir -p /tmp/mailordomo-dev && cp -R examples/home/. /tmp/mailordomo-dev/      # a scratch home
MAILORDOMO_HOME=/tmp/mailordomo-dev MAILORDOMO_KEYCHAIN=0 MAILER_DRY_RUN=1 MAILER_NOTIFY=0 MAILER_PORT=4581 node src/server.ts
MAILORDOMO_URL=http://localhost:4581 ./bin/mailordomo.ts status
```

A dry run builds and "sends" messages without touching SMTP, and doesn't move or flag mail; triage and
backups are off there unless turned on (`TRIAGE=1`, `BACKUP=1` with a `BACKUP_DIR` of its own), and
so is Quick reply (`QUICK_REPLY=1`, with `CLAUDE_BIN` pointing at a fake for UI work). Use a
separate home and port so a running instance isn't touched. Mailbox commands still read real IMAP
when the dev home has real mailboxes and passwords. Docs, tests and commits use made-up people only
(Alice Example, `acme.example`). `docs/architecture.md` explains how it works, `docs/decisions.md` why,
and `docs/roadmap.md` what's next.

## License

GPL-3.0, see [LICENSE](LICENSE). Written by Jan Mikeš.
