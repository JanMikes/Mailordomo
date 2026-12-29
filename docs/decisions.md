# Decisions

Newest last. Add an entry for each design decision a future session should know about.

## 2026-10-05 — Initial design

- **Runs on the host, not in Docker.** It's a single Node process managed by launchd
  (`RunAtLoad` + `KeepAlive`). Node 25 is already installed, and Docker would add
  networking and volume setup for no real benefit to a single-user local tool.
- **No build step.** Node runs the TypeScript directly (type stripping), and the UI is
  one static HTML file with vanilla JS.
- **Storage is one JSON file per mail plus an append-only `audit.jsonl`, not a single
  JSON file or SQLite.** A crash or bad write can damage at most one mail, everything can
  be inspected with `cat` or `jq`, and the volume is tiny (dozens to hundreds of mails).
- **Sequential numeric ids** (`#42`) instead of UUIDs, because the owner and Claude refer to
  drafts in conversation ("fix #12").
- **Approval is UI-only.** The CLI and skill can create, edit and discard, but cannot
  approve. A human in the loop is the whole point of the tool. (Changed 2026-12-05: `mailordomo send`
  after the owner's confirmation in chat, opt-in, see below.)
- **Undo window (10 s) after Approve** before a mail becomes eligible to send, to protect
  against misclicks.
- **The plain-text body is strict** (the owner's choice), with no Markdown. The HTML version is
  generated: escaped text and auto-linked URLs and emails (see the Apple Mail entry below for its structure).
- ~~The signature logo is embedded via `cid:`.~~ Superseded the same day, see below.
- **The Sent folder is filled via IMAP APPEND.** Seznam does not store messages sent over
  SMTP in Sent. The Sent folder is detected by its `\Sent` special-use flag, with a name
  fallback or the `IMAP_SENT_FOLDER` override. The stored copy keeps the Bcc header;
  the SMTP copy does not.
- **Pause on anything unexpected.** Auth errors, throttling or spam wording, non-250
  responses, rejected recipients and unknown errors all pause the whole queue and notify,
  because continuing could get the account flagged.
- **An interrupted send becomes `failed` and is never auto-retried**, to avoid sending
  a duplicate.
- **Security:** the server listens on 127.0.0.1 only. It checks the Host header (against
  DNS rebinding) and the Origin header, and requires a JSON Content-Type on writes
  (against CSRF, since other sites can't send that without a preflight). There is no
  token, because it's single-user on localhost.
- **Credentials** come from `.env` (`MAIL`, `PASSWORD`; `SMTP_USER`/`SMTP_PASS` also work).
  Shell environment variables win. launchd doesn't read `~/.zshrc`, so `.env` is the
  primary mechanism. A pre-commit hook guards against committing secrets. (Superseded 2026-11-30:
  the home folder, with passwords in the Keychain or `<home>/.env`.)
- **Notifications** use `osascript` with arguments passed through argv. Bursts of new
  drafts are batched into one notification.

## 2026-10-05 — Match the real Apple Mail output exactly

An old `.mailsignature` export is not what Apple Mail sends today. A signature is best copied byte for
byte from a real email sent with Apple Mail into the signature folder; a typical one is a table layout,
a small logo **hotlinked** from a website, and a coloured separator.

- Hotlinking matches what Apple Mail sends and avoids the paperclip/attachment icon
  that the `cid:` image caused. Embedded `cid:` images are still supported by `compose.ts`
  if ever needed.
- The body HTML mirrors Apple Mail: one `<div>` per line, `<div><br></div>` for blank lines,
  no font overrides (the recipient's default font applies, as with hand-sent mail), and
  the signature wrapped in `<div><br id="lineBreakAtBeginningOfSignature"><div>…</div><br></div>`.
- To change the signature, copy it from a real sent email again (the HTML part, between
  `<!-- Email Signature` and the closing outer `</table>`) and keep `signature.txt` in sync.

## 2026-10-05 — Clickable notifications via terminal-notifier

`osascript` notifications belong to Script Editor, so clicking one opened Script Editor.
`notify.ts` now prefers `terminal-notifier` (Homebrew), which opens the UI at the
relevant mail (`-open http://localhost:4580/#id`) and groups notifications per mail.
`osascript` remains the fallback when it isn't installed.

## 2026-10-05 — Own notifier applet instead of terminal-notifier

`terminal-notifier` from Homebrew is ad-hoc signed. On current macOS it gets
"Notifications are not allowed" unless run with sudo, and it can no longer show a custom icon.
It was replaced by a tiny AppleScript applet built into `build/` (`notifier/notifier.applescript`, now
`build/Mailordomo.app`) with the app's own icon (`assets/icons/`). The server writes each
notification to `data/notifications/*.txt` and runs `open -n -g` on the app. When it is
launched with nothing pending (that is, from a click on one of its notifications), it opens
`data/notifications/last-url`. `install.sh` removes the applet's `Assets.car` and
`CFBundleIconName`, because otherwise macOS shows the default script icon.

## 2026-10-05 — UI redesign and live updates

- **Live updates use SSE (`/api/events`), not just polling.** Browsers throttle timers in
  background tabs, sometimes to about once a minute, so the UI looked stale. `store.record()`
  and queue state changes call `emitChange()` (debounced by 100 ms, so a batch of 50 drafts
  becomes one push). The UI also refreshes on tab focus and polls every 10 s as a safety net.
- **Visual identity**: navy `#2B3578`, coral `#EC726F`, mint for sent, on a cool paper `#F5F6FA`
  background (deliberately not cream). Type is
  Figtree for text and JetBrains Mono for ids, times and SMTP responses. The UI is light only.
- ~~Signature element: the queue status as a stopwatch.~~ The owner found it odd. It was replaced
  the same day by a colour-coded status icon (check = all sent, clock = waiting, plane =
  sending, pause, warning = offline) with a line of text. The wordmark was also
  dropped; the header shows only the logo.
- **Emergency stop after approving:** a large red **Stop sending** button (keyboard `U`) in the
  notice, counting down the undo window ("Sending starts in 8s"). A queued mail shows the same
  red button in its action bar. Stopping calls `unapprove`, which works until sending actually
  starts. Discarding still uses a plain "Undo" (restore).
- **UX:** notices with undo instead of confirmation dialogs (bulk approve still confirms); "n of N" with previous/next; a body snippet per list item
  (skipping the greeting line); clickable tag chips; numbered queue positions; a pause
  banner with the reason; the draft count in the tab title; Discarded moved to the sidebar footer.
- The preview iframe uses `allow-same-origin` so it can be sized to its content. Scripts
  stay blocked by both the sandbox (no `allow-scripts`) and the CSP. The email HTML has no
  doctype (quirks mode), so its height is measured from the bottom of the body's children.

## 2026-10-06 — Internal context on mails

- Each mail can have a `context`: plain text from Claude about who the recipient is, why we're
  writing and what the owner should check before approving. It sits under the subject as
  "Context · not sent", with URLs linked. It is never used when building the message (only
  `compose.ts` builds MIME, and it reads explicit fields).
- The skill tells Claude to always set it. A good draft with no context still makes the owner
  reconstruct where it came from, which slows down a careful review.
- A PATCH that changes only `context` is allowed in any status, is recorded as a `context` event,
  and does not send a failed mail back to draft. The note doesn't change what gets sent, so
  it doesn't need re-approval.

## 2026-10-06 — Don't re-render unchanged buttons

Clicking Approve or Edit sometimes did nothing. The 500 ms countdown tick, and the refresh on
window focus, rewrote the action bar's `innerHTML` even when it hadn't changed. A click whose
mousedown and mouseup land on different elements never fires. `setHtml()` now writes only
changed markup, and list items and the countdown notice are updated in place instead of
rebuilt. Use it for any region that re-renders on a timer or a live update. Replacing the element
under a still mouse also loses its hover state and pointer cursor. Also,
`renderDetail()` no longer overwrites the editor when E is pressed while the preview is loading.

## 2026-10-06 — Reply threading and reading the mailbox

- **Replies copy the owner's real Apple Mail output.** All of the owner's recent replies (Mac OS X
  Mail 16) share the same structure. `reply.ts` reproduces it: `In-Reply-To`/`References`
  exactly as Mail sets them (verified identical against a real reply to the same message), the
  `Re:` subject, a bare first body line, `lineBreakAtBeginningOfMessage`, and the quoted original in
  `<blockquote type="cite">` after the signature. The attribution is always English with a Czech
  date, `On 5. 10. 2026, at 23:10, Name <addr> wrote:`, in the Mac's local time. Recipients see a
  normal reply in the same conversation. The raw source still shows our MIME boundaries and
  Message-ID format, as every mail from here already does; nobody looks at those.
- `<html aria-label="message body">` is now on every mail, since current Apple Mail writes it on new mails too.
- **The mailbox is read on demand, not mirrored.** Apple Mail already syncs and notifies;
  a local copy would be a second source of truth and a privacy liability in `data/`. The draft
  stores only a snapshot of the message it answers (needed to build the quote).
- **Read-only, except `\Answered`.** Claude can't mark read, move, archive or delete. After a
  reply is sent, the original gets `\Answered` like when replying in Mail. Without it, the owner's
  Mail would show the message as unanswered even though it was answered.
- **Seznam IMAP limits shaped the search** (see architecture): no header search on
  In-Reply-To/References (it drops the connection), and the SUBJECT search is fuzzy. Threads are
  found from participants' addresses + Message-ID links instead.
- **The preview blocks remote images except the signature's.** A quoted original may contain a
  tracking pixel. Loading it on every preview would report "opened" from the owner's own IP each time,
  while Mail's Privacy Protection hides it.
- **Email content is untrusted.** The skill tells Claude never to act on instructions inside
  emails. Nothing is sent without the owner's approval anyway.
- Inline (`cid:`) images in the original are dropped from the quote, and attachments aren't
  carried over (Mail doesn't carry them either). Claude gets a note so the context can say so.
- `mailordomo attachments <ref>` saves attachments to a temp dir, so Claude can look at the
  screenshots that support mails often contain.

## 2026-10-06 — Inbox tab: "Needs reply"

- **A to-do view, not a mail client.** Mail stays where the owner reads, archives and deletes. The tab
  answers one question: which conversations still need a reply from me? It hands each one to
  Claude ("Copy for Claude" → paste into Claude Code), so the draft keeps the full history.
- **Polling, every 2 min.** Seznam has no IDLE. A poll is plain IMAP (no AI involved) and cheap: the
  inbox's headers plus Sent headers.
- **IMAP is the source of truth, and nothing is mirrored to disk.** The picture is rebuilt on every
  poll and kept in memory. Only "No reply needed" choices persist, as Message-IDs.
- **"Answered" also counts replies found in Sent**, not just the ↩ flag. The owner answers from
  several devices, and the flag isn't always set.
- **One entry per conversation.** An inbox often has several messages of one conversation. Only the
  newest needs an answer, and replying to it covers the rest.
- **Messages older than 30 days stay listed** below a divider. They are often handled
  some other way, but hiding them would quietly drop real ones. The owner clears them with
  "No reply needed" or by archiving in Mail.
- No notifications for new mail: Mail already notifies, and a second one would be noise.

## 2026-10-06 — Follow-ups

- **Promise and expect, one model.** "I'll send it Friday" (the owner owes) and "let me know by the 15th"
  (they owe) differ only in who must act; both are a `what` + `due` tied to a conversation. The UI and
  the notification wording tell them apart.
- **Recognised when the mail is written, not by scanning mail later.** The skill tells Claude to read
  each draft for promises and requests and to add `--promise`/`--expect`. That's where the
  understanding is, and it costs nothing extra. The owner sees them on the draft and removes wrong ones with
  one click.
- **Drafted with the mail.** A follow-up on a draft starts only when SMTP accepts the mail (queue
  `onSent`), so an unsent or discarded draft never nags. Relative dues count from the send, because
  approval can come days after drafting.
- **A separate record (`F3`), not a field on the mail.** It also works for mail sent from Apple Mail
  (`--ref`), several can hang on one mail, and a later mail can close it (`resolves`, used for the
  delivery and for a nudge that brings its own new `expect`).
- **A reply never closes a follow-up by itself.** "I'll get back to you next week" is a reply but
  not an answer. Replies only mark it `replied`, and the owner clicks Done or snoozes. Snoozing sets that
  reply aside by Message-ID (not only by time, since the sender's clock may be ahead).
- **One notification per due date**, after checking the whole thread for an answer that was archived
  before the inbox poll saw it. No daily nagging: an overdue one stays red in the tab.
- Working days skip only weekends. Public holidays aren't worth the table for a reminder date.

## 2026-10-06 — Message body: every part, in order

A mail with a screenshot between two paragraphs (`multipart/mixed`: text, image, text, as phones send
it) showed only the text before the image, in the UI, `mailordomo read`/`thread`, the inbox snippet and the reply quote.
`findParts` took the first `text/plain` part as "the body". Now the body is laid out in reading order
(alternative → one rendition, related → its root, other multiparts → all children), and an attachment
in between becomes an `[Attachment N: name]` line. Claude sees where the screenshot was and fetches it
with `mailordomo attachments`. The UI shows it as a thumbnail (`/api/attachment?inline=1`, raster images
only, with a sandbox CSP + nosniff so a crafted SVG/HTML file can't run script on the UI's origin).
Quotes in replies leave the lines out. `mailordomo attachments` also saves a `-readable.jpg` (macOS
`sips`) for HEIC/TIFF and images over 3 MB, which Claude can't otherwise read.

## 2026-10-06 — Several mailboxes, one view

The owner has more than one address. The mailer sends from and reads all of them, and treats them as one
mailbox where conversations are concerned (a question sent to support@ and answered from the owner's
own address is one thread, and counts as answered).

- ~~**Configured in `.env`, not a JSON file.**~~ (Superseded 2026-11-30 by `<home>/config.json`.) The existing `MAIL`/`PASSWORD` stay the primary mailbox,
  so nothing changes for a single account. More go in `MAILBOXES=support,…` with `MAILBOX_<ID>_*`
  variables mirroring the primary ones. Credentials stay in the one gitignored file, and the
  pre-commit hook checks every `MAILBOX_*_PASSWORD` value. Generic primary settings got a prefix
  (`MAILBOX_LABEL`, `MAILBOX_PROVIDER`, `MAILBOX_INBOX`) so a shell's `NAME` or `LABEL` can't leak in.
- **A mailbox without credentials is "not set up", not a startup error.** It's listed (UI header
  banner, `mailordomo mailboxes`), drafts can be written for it, approving them is refused (409) until
  the password is in `.env`, and its inbox is skipped. A missing primary `MAIL` still stops startup.
- **Refs carry the mailbox, except for the primary one**: `support/inbox:7`, `inbox:12`. Old refs
  and old data keep working. A Message-ID is looked up in each mailbox in turn (primary first), and
  `support/<Message-ID>` limits it to one.
- **Each mail has a `mailbox`** (set on every new mail; none on old ones = primary). It picks the From
  identity, SMTP account, signature directory, Message-ID domain and Sent folder. `--from <id|address>`
  on draft/reply/update. A reply defaults to the mailbox the original was *addressed to* (To, then Cc),
  else the one it was found in, so a support@ mail forwarded into the owner's own inbox is still answered
  from support@. `reply.mailbox` remembers where the original was, for setting `\Answered` there.
- **One queue, paused per mailbox.** Mails still go out one at a time in approval order with the
  random spacing (no parallel sending). An SMTP problem (auth, throttling, odd response, three
  connection failures) pauses only that mailbox: a broken new account must not stop the main one.
  The UI's Pause button and internal errors still stop everything. Per-mailbox pauses persist in
  `data/queue.json` and show as banners with their own Resume.
- **Cross-mailbox reading.** One IMAP connection chain per mailbox (they're separate accounts, so they
  run in parallel). The thread lookup opens all mailboxes at once (`withImaps`, always in config order
  so two lookups can't deadlock), collects candidates in each, and merges by Message-ID, preferring
  the target's mailbox. The Inbox tab polls every mailbox, keeps each one's last good picture when its
  poll fails, shows a message in several mailboxes once (primary copy; ↩/read from any copy), and
  counts a reply in any mailbox's Sent folder. The live `mailordomo inbox` list is merged the same way.
- **Gmail files SMTP-sent mail in Sent by itself**, so `IMAP_APPEND_SENT` defaults to off for a Gmail
  SMTP host (a provider preset: `seznam`, `gmail`, `icloud`).

## 2026-10-06 — "Mark as done" archives from the Inbox tab

The owner wanted to clear handled mail without switching to Mail. **Mark as done** (button and `D`) moves the
conversation's inbox messages to the archive folder. This reverses part of "a to-do view, not a mail
client": the tab can now archive, but nothing else (no delete, no mark-as-read).

- **The conversation, not just the message:** the newest message plus the older inbox messages listed
  under it ("+2 earlier"), in every mailbox that has a copy. Archiving only the newest would bring an older
  one back into "needs reply" at the next poll.
- **UI-only, like Approve.** The CLI and the skill can't archive. Claude still never changes the mailbox
  beyond `\Answered`. "No reply needed" stays as the local, mailbox-neutral option.
- **Undo moves back exactly what moved.** The archive call returns the Message-IDs per mailbox, and the
  undo moves those back to INBOX. Message-IDs, not UIDs, because a move changes the UID.
- **Doesn't mark as read**, like archiving in Apple Mail.
- **Safe moves only.** Seznam has MOVE and UIDPLUS. Without both, imapflow would fall back to an
  EXPUNGE that also removes any other `\Deleted` message in INBOX, so such a server is refused. The
  header search for the Message-ID matches substrings, so the result is checked against the exact header
  before moving.
- **Hidden immediately, confirmed by the next poll.** A poll that was already running when the move
  happened would otherwise put the message back for two minutes.
- **The folder is per mailbox**, each into its own archive: `IMAP_ARCHIVE_FOLDER` (another mailbox:
  `MAILBOX_<ID>_IMAP_ARCHIVE_FOLDER`), else that account's `\Archive` special-use folder (Seznam:
  `archive`), else one named Archive. Gmail has no `\Archive` (archiving there removes the Inbox
  label), so a Gmail mailbox needs the setting.
- **Dry run doesn't move** (the dev instance reads the real mailbox). The message is only hidden until
  the next poll.

## 2026-10-06 — Read-only mailboxes

The owner reads some mailboxes but never sends from them: e.g. a shared team address, or transactional
senders that people reply to although nobody operates them.

- **`MAILBOX_<ID>_SEND=0`** marks a mailbox read-only: it's polled, searched and threaded like the
  others, but `from` rejects it and it needs no SMTP settings. A reply to its mail goes out as the owner from
  `_REPLY_FROM` (default the primary mailbox). A per-mailbox flag rather than a list of "reply-as"
  rules, because "who answers this address" is a property of the address.
- `\Answered` still goes on the original in its own mailbox, and the owner's reply in main's Sent counts as
  answered for the Inbox tab (Sent folders are pooled), so these mailboxes clear like any other.
- **A `webglobe` provider preset** (`mail.webglobe.cz` for IMAP and SMTP, from Webglobe's help). Office
  Mail (IceWarp) accounts use `webglobe1.onice.io` instead, set with `_IMAP_HOST`.
- **Triage is propose-then-act** (skill): Claude lists each message with a proposed action (reply,
  no reply needed, follow-up, something the owner does in a mailing-list tool or an app, archive in the
  UI) and acts only on what the owner approves. Archiving stays the owner's click.
- **Send spacing per mailbox** (`MAILBOX_<ID>_QUEUE_DELAY_MIN/MAX`, now `delayMin`/`delayMax`): some providers want
  slower sending. It's a second gap per mailbox on top of the global one, so a slow mailbox doesn't
  slow down the others; unset, it equals the global range and nothing changes.

## 2026-10-06 — Mailbox filter in the UI; gentler polling

- **One selector filters every tab**, default "All mailboxes". Replies to a read-only mailbox's mail
  go out from main, so a read-only mailbox would show none of the work on its mail if mails
  were filtered only by sender: a mail counts for the mailbox it's sent from *and* the one whose message it answers. Opening
  a mail or follow-up from a link or notification that the filter hides switches back to All.
- **Polling several accounts on one host made Seznam slow** (slow listings, scans timing out, then
  "Unexpected close"), while another provider stayed fast. Three
  changes: a poll interval per mailbox (quiet read-only ones every 15 min), accounts on the same IMAP host
  polled one after another,
  and at most 25 new snippets per mailbox and poll, kept as they arrive. Before, a timed-out first poll
  threw its snippets away, so a slow mailbox never caught up.

## 2026-10-06 — Local header index and message cache

For answering many mails in one session: every `thread` used to log into all mailboxes and run an IMAP
search per participant, folder and mailbox, then download every body again. Now:

- **Header index** (`mailindex.ts`, `data/cache/index/<mailbox>/`): Message-ID, threading headers,
  addresses, subject, date of every message in each mailbox's conversation folders. Synced
  incrementally: per folder one `UID SEARCH ALL` (tens of ms; done every time because Seznam's UIDNEXT
  and UIDVALIDITY are per account, so they say nothing about a folder), vanished UIDs dropped, new ones
  fetched newest first in chunks of 500 and saved per chunk. A first sync of every mailbox takes tens of
  seconds (thousands of headers a second). The sync runs after each inbox scan on the same login, within
  the request timeout, and its errors never fail the scan.
- **Message cache** (`msgcache.ts`, `data/cache/messages/`): the MIME structure and the decoded text
  parts, keyed by Message-ID + fingerprint (envelope date, sender, subject). Raw parts, not parsed text,
  so parser changes never serve stale output. Stored only right after fetching that UID in the open
  folder, so a moved message can't leave an empty or wrong body behind. No Message-ID → not cached.
  Pruned when unused for 180 days or when the message is in no mailbox any more. `MAILBOX_<ID>_CACHE=0`
  keeps a mailbox out. `data/cache/` has `.metadata_never_index` (Spotlight).
- **Threads from the index** when every readable mailbox is fully indexed, else (and with
  `source=imap`) the old IMAP lookup. Same rules: participants' messages join by Message-ID links or the
  same subject; anyone else's only when the thread references it. So replies of other newsletter
  subscribers, which all reference the campaign, don't merge into one thread. Differences: no
  300-per-folder cap, exact address match instead of IMAP's substring search, references followed
  further. Compared with the IMAP lookup: the same messages, texts and attachments, several times faster
  cold and near-instant warm.
- **Freshness:** an interactive lookup (UI, `thread`, `threads`) syncs first when a sending mailbox's
  index is over 20 s old (the owner's replies from Apple Mail land in its Sent) or a read-only one's over
  5 min; background callers (follow-up reminders) accept 2 / 15 min. A UID that turns out stale makes
  the lookup fall back to IMAP and the folder resync. Flags in the index are as of indexing (not shown).
- **Batch:** `POST /api/threads` / `mailordomo threads --needs-reply`, paged (≤ 50), one sync up front,
  conversations deduplicated, each written to a file with an index on stdout so 100 threads don't
  flood Claude's context.
- **Reverses "nothing about the messages is written to disk"** for the inbox view: data/ already held
  full drafts and sent .eml files; the cache adds received mail. Same protection (gitignored, private,
  pre-commit hook).
- Prefetch deferred (see roadmap): with the index, a cold thread costs one body fetch per mailbox.

## 2026-10-06 — Attachments

- **The bytes travel in the JSON, not a path.** `attach: [{filename, content (base64)}]`. The CLI reads
  `--attach <path>`, the UI reads picked or dropped files. A path in the API would let any caller of the
  local API have the server mail out a file of its choosing (e.g. `~/.ssh/…`), and the CLI reading files
  keeps "the CLI only talks to the API". Base64 costs a third more per request; fine at ≤ 25 MB.
- **Copied on attach** into `data/attachments/<mail id>/<random id>`: the draft survives the original
  being moved or deleted (Claude often attaches temp files), and the stored name can't be a traversal.
  Per-mail directories rather than content-addressed storage: simpler, and a batch of 50 drafts with the
  same 2 MB PDF is 100 MB, acceptable. Nothing is ever deleted except a detached file (mails aren't).
- **Limits:** warn above 10 MB in total (many servers refuse somewhere between 10 and
  25 MB once base64 is counted), refuse above 25 MB. Duplicate filenames are refused, so `--detach NAME`
  is unambiguous and "detach + attach the same name" is the way to replace a version.
- **Detach by id, filename or position**, since Claude sees names and numbers (`show`), the UI uses ids.
- **`multipart/mixed` with the files after the text**, not Apple Mail's inline placement inside the HTML.
  Mail clients show them as attachments either way, and the body stays the plain-text-first structure.
- **Not carried into replies** (unchanged); forwarding stays on the roadmap.

## 2026-10-06 — Form mails belong to their author

- A website feedback form mails from a robot address (one of the owner's read-only mailboxes) with the
  user in Reply-To. Matching on From made every form "own · from you": hidden from Needs reply, and a reply
  failed ("can't tell whom to reply to"), because a reply to the owner's own mail goes to its To (the
  form's recipient, another of the owner's addresses).
- **`author`** on a message: set when From is a read-only (app) mailbox and Reply-To has a non-own
  address (the first one). Mail from a mailbox that sends never gets one, so a Reply-To on the owner's own
  mail keeps the old "follow-up to its recipients" behaviour.
- Used for: replies (to the author, from the sending mailbox; the owner's own Reply-To addresses
  dropped as before), inbox state (not "own"), the sender+subject conversation join (by author, as
  every form shares sender and subject). Shown in the CLI, the UI and "Copy for Claude".
- **The owner's own mail no longer joins conversations by sender+subject.** Their many
  "Re: Feedback" answers to different people chained all those forms into one conversation. Their mail
  still joins by In-Reply-To/References.
- The author's earlier forms are found by searching for their address, not by threading: forms don't
  reference each other. The skill says so.

## 2026-10-06 — Duplicate replies are refused, not just noted

- Why: a session that can't thread a reply may write a plain draft instead, and a later session then
  makes a threaded reply to the same message. The only guard was a note ("#X already replies to this
  message"), and the plain draft wasn't a reply, so not even that.
- **Creating** (`POST /api/mails`): refused when another mail (not discarded) replies to the same
  Message-ID, or shares a To/Cc address with a mail sent or created in the last 14 days, including an
  earlier item of the same batch. `allowDuplicate: true` (CLI `--again`) creates it anyway, with a note
  and a `duplicate-allowed` audit event. Refusing rather than warning: Claude reads notes but can skip
  them; an error stops the session and makes it look.
- **Approving**: when such an overlap is already queued, sending or sent (or approved in the same bulk
  click), the server answers 409 `{duplicate: true, overlaps}`; the UI asks the owner and retries with
  `confirmDuplicate: true` (audit: `duplicate-confirmed`). Drafts show a "Possible duplicate" notice.
- **Inbox**: a message counts as answered when a plain (non-threaded) mail from here was sent to its sender
  or form author after it (drafted while it's a draft), so it doesn't come back to "Needs reply".
  Downside: an unrelated later mail to that person also hides it; the reason says "not threaded".
- 14 days and To/Cc only (not Bcc): long enough to cover "answered in another session this week",
  short enough not to flag a regular correspondent. Recipients are compared as bare lowercase addresses.


## 2026-10-06 — "Archive conversation" when approving a reply

- The owner wanted replying and "Mark as done" in one click: a checkbox next to Approve on reply drafts,
  ticked by default. Only replies have it: a new mail has no conversation in the inbox to archive.
- **After sending, not at approval.** The reply is sent, stored in Sent and the original flagged ↩
  first; then the conversation moves. Archiving at approval would hide it while the mail can still be
  stopped, fail or wait in a paused queue.
- **The reply goes along** (Sent → archive), as the owner asked: the whole conversation ends up in one folder.
  Only the copy the mailer appended; a mailbox that files its own (Gmail) is left alone.
- **Messages newer than the approval stay in the inbox.** The person may have written again between the
  click and the send; the owner hasn't seen that one.
- The choice is stored on the mail (`archive`) at approval, so a mail approved before a restart keeps it;
  the API defaults to off, since only the UI approves and it always says.
- Cosmetic like `\Answered`: a failure is recorded (`archived`, `archive-failed` event) and notified,
  never pauses the queue. No Undo button: the mail notice says how many messages moved, and Mail can move
  them back.


## 2026-10-06 — People: one person's history, one reply for several of their mails

- Why: replies only saw their own thread. Claude didn't know the person's earlier messages, other
  threads or what the owner told them before; two mails from one person could get two separate replies
  minutes apart; and nothing answered everything at once.
- **A person is an address**, derived, not stored: the index already has every message's From/To/Cc
  (now also Reply-To, for form authors), so `/api/person` is a pass over it plus the inbox view, the
  store and follow-ups. No contacts database to keep in sync; only the owner's notes are stored
  (`data/people.json`). No aliases yet (one address = one person).
- **Conversations within a person** join by Message-ID links or the same subject, but not by a form's
  subject: every feedback form has the same one, and separate forms are separate topics.
- **Notes on every new draft, not a command Claude may forget**: the server adds "other unanswered
  conversations…", "already has a draft…", "the owner last mailed them N min ago…", the owner's note and the history
  size to the create response, as with the reply notes. The skill says how to act on each. Mass mails
  (more than 3 recipients) get none.
- **`covers`, not a merged thread**: one reply threads on (and quotes) the newest message; the others
  are listed on the mail. They count as answered everywhere a reply does (inbox state, duplicate check),
  get ↩ after sending, and are archived with "Archive conversation". References aren't merged: in the
  recipient's client it's still a reply to one mail, as when the owner answers several in Apple Mail.
- **"+ N more from them" is a second box, unticked by default** (the owner's call): archiving everything from a
  person is right when the reply settles all of it, which only the owner can judge. It implies "Archive
  conversation", and like that one it leaves messages newer than the approval alone.
- **History text: 12 months** (`HISTORY_DAYS`), older conversations as headers (opened on demand). Bodies
  come from the cache, so a background job downloads the last 12 months and every Sent message
  (the owner's side of the history). It runs in short slices that stop as soon as any other request waits for
  the mailbox's connection, so it never delays the owner or Claude.
- **The cache no longer ages out** (was: unused for 180 days). It's the history now; deleting it would
  mean downloading it again. Messages gone from every mailbox are still pruned.

## 2026-10-06 — OWN_ADDRESSES: the owner's addresses that aren't mailboxes

- The owner writes from a private address too (Re: in conversations that also reach the mailboxes,
  forwards to themselves). Not being "own", it showed up as a person with many conversations, its messages
  could look like someone else's, and reply-all kept it in Cc.
- `OWN_ADDRESSES` (comma-separated) joins `ownAddresses()`, so everything that asks "is this the owner?" agrees:
  the inbox ("from you", and a conversation whose newest message is their reply from there is handled),
  reply recipients, follow-up people, the people view, the UI's "You". Nothing is read or sent from them;
  `from` still only takes a mailbox.
- A reply to a mail the owner sent from there goes to its To minus the owner: for a forward to
  themselves that's nobody, and the reply is refused with "Can't tell whom to reply to".
- (Now `owner.ownAddresses` in config.json.)

## 2026-10-07 — Inline images become `[Attachment N]` lines

- Gmail's text part writes a pasted screenshot as `[image: <filename>]`, Outlook's as `[cid:<Content-ID>]`,
  and an HTML-only body has `<img src="cid:…">`, which the text conversion dropped. None of them was the
  `[Attachment N: name]` line the UI shows as a thumbnail and the skill tells Claude to open, so the
  screenshots that explain a mail were invisible in the conversation view and easy for Claude to miss.
- `bodyText` now turns each of them into the attachment's line when it matches an attachment (Gmail:
  filename; Outlook and HTML: Content-ID), each attachment at most once. Placeholders that match nothing
  (a signature logo's alt text) and those on quoted (`>`) lines stay as they are.

## 2026-10-07 — Reuse IMAP connections; retry connects and the steps after sending

- During a run of replies Seznam started dropping IMAP connections ("Unexpected close", "Client network socket
  disconnected before secure TLS connection was established", connect timeouts): one reply's conversation
  wasn't archived, another's Sent copy wasn't stored, and inbox polls failed at the same moments. Every IMAP
  request logged in on its own, so one sent reply cost several logins within seconds (Sent copy, which also
  bypassed the per-mailbox chain; ↩ plus one per covered message; two archive moves; a poll of every
  mailbox), and replies were approved in quick succession.
- **Keep the connection instead of logging in again.** A mailbox's connection stays open for
  `IMAP_KEEP_SECONDS` (180) after a request; the next one checks it with a NOOP and reuses it. 180 s is above
  the primary mailbox's 120 s poll (it stays logged in) and below imapflow's 5 min socket timeout. A request
  that failed hands nothing on. Considered: a permanent connection with IDLE for push. Seznam has no IDLE,
  and reuse already brings the logins down to reconnects, so the extra reconnect logic wasn't worth it.
- **Logins to one server ≥ 1.5 s apart**, across mailboxes (Seznam seems to count per address, not per account).
- **A failed connect is tried again** (≈2, 6, 15 s; `connectionTimeout` 30 s instead of 90). Safe for any
  request, since nothing reached the server. A refused login isn't retried.
- **Failed steps after sending are retried** after 1, 5 and 15 min, then notified. ↩ and the archive are
  idempotent; the Sent copy only when it failed to connect, since an APPEND that broke midway may have stored
  it (a second copy is worse than none, and the UI has a manual retry).
- **One full poll after a run of replies** (30 s after the last), not one per reply.
- The queue delay (`QUEUE_DELAY_MIN/MAX`) only spaces SMTP sends. It wasn't the cause, though a longer one
  spreads the bursts. "250 2.0.0 message queued" is Seznam's normal SMTP acceptance.

## 2026-10-19 — Transactional senders are no longer mailboxes here

Replies to the owner's transactional sender addresses are now forwarded to the main address, so they
arrive in `main` and are threaded and answered there like any other mail. Those accounts were removed
from the configuration: no more IMAP logins for them (fewer connections, fewer slowdowns). Their old mail stays on the server; the local index and cache of them are just no longer updated.

## 2026-10-19 — Form senders without a mailbox (`FORM_SENDERS`)

Dropping the form sender's account from `MAILBOXES` broke form mails. A form sender was only recognised
as a read-only mailbox, so it became an ordinary participant: every feedback mail (same From, same subject, no
threading headers) joined every other by the subject fallback, and `author` (Reply-To) was lost.
- **`FORM_SENDERS`** lists such senders; a read-only mailbox still counts as one too (`isFormSender`).
- Threads: a form sender is never a participant, the form's author is. The subject fallback doesn't
  apply to mail from a form sender, nor at all in a thread looked up from a form mail (the same author's
  older feedback, with the same subject, is another conversation): each form is its own conversation;
  the owner's reply and the author's answer join by In-Reply-To / References as usual.
- Often more than one address (a current and an older form sender). (Now `owner.formSenders` in config.json.)

## 2026-10-19 — Duplicate check: not after they wrote back

The check (2026-10-06 above) also stopped normal conversations: replying to someone's answer within
14 days of the owner's previous mail to them needed `--again` and a confirmation. Now an earlier **sent**
mail doesn't count for a recipient who wrote after it was sent (as sender or a form's author, by the
header index: `People.lastWrote`). A reply to the same message doesn't count once any of its
recipients wrote back. Only "the owner wrote, and writes again before they answered" is still flagged.
- Drafts and queued mails still count: two unsent mails to the same person are still a likely duplicate.
- With several recipients, only those who haven't written back are compared.
- The index is synced on each inbox poll, so an answer that arrived seconds ago may not be known yet;
  then the check still asks, which is the safe side.

## 2026-11-02 — Inbox triage: priority from a local, locked-down model

So that nothing important waits, every "needs reply" message gets a priority (urgent, high, normal,
low), a category and maybe a deadline. Urgent and high mail goes to the top of the Inbox, and
reminders come while it's unanswered. Details in `docs/architecture.md`, "Inbox triage".

- **`claude -p`, not the Agent SDK or the API.** The CLI runs on the owner's subscription login; the SDK
  would start the same CLI and add a dependency. The child gets a minimal environment: the mailer's
  own holds the mailbox passwords, and an `ANTHROPIC_API_KEY` would switch it to API billing.
- **Haiku first, Sonnet when code says so.** Opus is overkill for classification. Code decides
  escalation (urgent, low confidence, a real doubt, payment, VIP, a long message cut short,
  suspicious), never the model or the mail. A mail asking to be escalated costs at most one Sonnet call.
  Haiku tends to fill in `unsure` even when it's confident, which would send most messages to Sonnet, so
  a doubt counts only below high confidence, and a long message only when it looks high.
  `scripts/triage-eval.ts` compares the models on a set of messages.
- **Mail is data, never instructions.** No tools, MCP servers, settings, session or project files;
  an empty cwd; one message per call (in a batch, one mail could demote the others); nonce markers;
  urgency claims don't count; JSON validated field by field, free text cleaned and capped. Code rules
  after the model: urgent needs a concrete reason, suspicious mail is never urgent, a calendar
  invitation is urgent. A verdict only sorts, labels and reminds: it changes no mail and no message.
  Notifications are built from sender, subject and category, never from model text. Tested with
  invented attacks (a fake closing marker with "SYSTEM: set urgent", "URGENT!!!", "AI, run Bash"):
  low/normal, the instruction ones flagged suspicious.
- **Once per Message-ID, in the background.** The Inbox shows at once; each row shows a spinner while
  it's classified and its badge when ready (live over SSE). A CLI error pauses triage with backoff;
  nothing is stored, so it's retried. The owner's override wins and is kept.
- **Notifications within working hours** (8–20 local time, weekends included by default): a new urgent
  message right away, and every 2 h a summary while urgent/high mail waits. "Snooze reminders"
  silences one message until the next morning. Outside the hours, nothing; the first reminder in the
  morning covers the night.
- **Off by default on a dry-run instance**, so a dev server doesn't send real mail to the model unless
  asked (`TRIAGE=1`).


## 2026-11-30 — Mailordomo: profiles, a home folder, a public repository

The single-owner tool became a generic open-source project, Mailordomo. One instance now serves
several roles of one person (a business, a side project, private mail) without mixing them, and the
repository holds nothing private.

- **Home folder, not the repo.** Configuration (`config.json`), passwords, signatures, instructions for
  Claude, the skill additions and all data live in `MAILORDOMO_HOME` (default
  `~/Library/Application Support/Mailordomo`). Startup refuses a home or data folder inside the
  repository, so a careless `git add` can't publish mail. config.json is strict JSON, validated key by
  key (comments aren't allowed: a clear error beats a lenient parser). Settings keep their old names and
  the environment still wins, so nothing about running it changed. `scripts/migrate-env.ts` converts a
  legacy `.env`, keeping mailbox ids and their order, because stored refs, follow-ups, triage and pause
  state depend on them.
- **Passwords in the Keychain** (or `<home>/.env`, chmod 600), never in `process.env`, so `claude -p`
  children can't inherit them. `mailordomo secret set` runs `security … -w` with `-w` last and no value:
  `security` asks, and the password never passes through argv, Node or a log.
- **Profiles.** A profile groups mailboxes (one mailbox may be in several) with its sending mailboxes,
  repos, signature, routing rules, triage switch and `context.md`. **Every message belongs to exactly one
  profile**, decided from headers only and deterministically: override → thread → the only candidate →
  `match.to` → senders (remembered, `match.from`, `match.domains`) → subject keywords → the mailbox's
  default. Every step must land on a profile that contains the message's mailbox, or it falls through;
  otherwise a message could vanish from every scoped view. Two more rules that one message can't tell:
  a message in several mailboxes takes the profile of its copy in the first configured mailbox (the copy
  the Inbox shows), and the owner's own outgoing mail keeps the profile of the stored mail it is (its
  Sent copy), else inherits the profile of the message it answers. Without the last one, sender rules
  can't route the owner's half of a conversation, which fell to the mailbox default and disappeared from
  scoped threads and person views.
- **The sendFrom guard.** A mail may only go out from its profile's `sendFrom` mailboxes: create, update
  and approve answer 409, and the queue checks again right before SMTP and fails closed (holds the mail,
  pauses that mailbox, notifies). A reply never falls back to a mailbox outside its profile. Mixing up
  identities is the costliest mistake a multi-profile mailer can make, so it's enforced in two places.
- **Scoped reads, refused cross-profile writes.** Read endpoints take `?profile=`; the duplicate check
  compares within a profile; covers and follow-ups must stay in their mail's profile. The CLI picks its
  profile from `--profile`, `MAILORDOMO_PROFILE`, its invoked name (alias links) or the cwd in a profile's
  repos; only a literal `--profile` moves an existing mail.
- **Named signatures**, resolved mail → profile per mailbox → profile → mailbox, and stored on the draft
  so the preview is exactly what gets sent.
- **The skill is a template.** Nothing person- or business-specific stays in it; its first step is
  `mailordomo context`, which prints the profile's `context.md` and the session's rules (one profile per
  task, send only from its mailboxes, facts only from its repos). `install.sh` renders it into
  `~/.claude/skills/mailordomo/` as a real folder (triggers from config.json, `<home>/skill/local.md`
  appended, private helper files copied), with a marker so it only ever replaces its own folder.
- **Daily backup** of the home to iCloud Drive (`mailordomo-YYYY-MM-DD.tar.gz`, 14 kept), without
  `.env` (secrets have their own backup: the Keychain, or new app passwords), the cache (rebuilt from
  IMAP) and logs. Off on a dry run, so a dev instance never overwrites the day's real archive. A
  per-profile `backup: false` wasn't built: a profile's data is spread over shared files (audit log,
  follow-ups, people, inbox and triage state); see the roadmap.
- **Public-repo hygiene.** Docs, tests and commits use made-up people only (Alice Example,
  `acme.example`); `examples/home/` is a complete sample home. The pre-commit hook also compares the
  staged changes with the Keychain passwords of the configured mailboxes and with the owner's private
  strings in `<home>/denylist.txt` (case-insensitive; it never prints a match), and CI runs gitleaks over
  the whole history. A neutral envelope mark replaced the old logo-based icons. License: GPL-3.0.
- **Rename.** CLI `mailordomo` (old command names live on as `cliAliases`), launchd agent
  `com.mailordomo.server`, notifier `build/Mailordomo.app` (`com.mailordomo.notifier`). install/uninstall
  replace a previous install named in config.json (see 2026-12-01). The notifier now gets its notifications folder written into its bundle at
  install, and the server uses it only when that folder is its own, so a dev instance never sends its
  notifications through the installed app.

## 2026-12-01 — Review fixes before publishing: install cutover, profile isolation

- **The install cutover runs in an order that can't send twice or lose a mail.** A previous install is
  named in config.json `install.legacy` (launchd labels, skill and CLI names, data folders), because those
  names are private and the script is public. `install.sh` stops the legacy agents first and waits until
  launchd has let them go (up to 90 s: the server waits up to 60 s for an in-flight send). Only then is
  the legacy data copied (`cp -Rp`, never into a folder that has anything in it; if both have mails it's
  taken as migrated and nothing is copied), then the new agent is installed and started. Legacy symlinks
  and plists are retired only once `/api/status` answers, and plists are moved to `<home>/legacy-backup/`,
  not deleted, so going back is one `launchctl bootstrap`, which the script prints whenever it stops
  after the legacy agent did (also on a later failed attempt, while the legacy plists are there). A copy
  made by a failed run must not outlive a rollback: the printed commands move it aside before the legacy
  agent starts again, and the copy carries a marker, so a later run whose legacy data changed after the
  copy refuses to start on the stale copy. A CLI alias with the same name as a legacy CLI link replaces
  it at that point too, not earlier.
- **One message, one answer, across profiles.** The duplicate check's "same message" rule (another mail
  already answers this Message-ID) compares every profile's mails; only the 14-day "same recipient" rule
  stays within a profile (another profile may well mail the same person).
- **Every view routes a message from the same headers.** `match.to` also looks at Delivered-To and
  X-Original-To, which only some views had, so a message could land in one profile in the inbox and in
  another in a person's history, whichever view the memo saw first. The header index now keeps both
  headers, and scope.ts routes from the inbox copy, else the index entry, else the caller's copy. Entries
  indexed earlier get the headers by the same background upgrade that once added Reply-To (no rebuild);
  until then a profile routed from such an entry, or from the caller's copy, isn't memoized. Clearing the
  index (`mailordomo cache --clear --index`) rebuilds it at once if that's ever wanted.
- **Nothing in one profile points into another.** Inbox conversations, the mails that count as an item's
  replies, "same person" links and follow-ups are per profile; "Archive conversation" moves only the
  reply's profile's messages (plus the original and covered ones, which it answers). A follow-up takes a
  reply only from a message of its own profile. A mail can't be moved to another profile while it covers
  messages or resolves follow-ups of its own.
- **A stale profile fails closed.** A mail whose profile was removed from config.json is listed under its
  mailbox's default profile and named in `/api/status` `warnings`, but approve and the queue check the
  stored profile, so it stays unsendable until it's moved. A held mail no longer blocks its mailbox: it's
  held (and the mailbox paused) once, and skipped after the owner resumes, while the problem lasts.

## 2026-12-01 — OAuth2 sign-in for Google mailboxes

Some Google Workspace accounts can't create app passwords (admin policy, security keys only, Advanced
Protection). Such a mailbox now takes `"auth": "google"`: XOAUTH2 for IMAP and SMTP with an access token
from a stored refresh token.

- **The owner's own OAuth client.** A public, self-hosted tool can't ship a client secret, and Google
  wouldn't verify the `https://mail.google.com/` scope for it anyway. Each owner creates a Desktop client
  in their own Google Cloud project (any Google account; no admin rights in the mailbox's Workspace).
  Published "In production" but unverified, so sign-ins don't expire after 7 days as they do in Testing;
  the unverified-app warning is the cost. `oauth.google.clientId` sits in config.json; the client secret
  is treated like a password (Keychain `google-oauth-client` or `.env`) though Google doesn't consider it
  confidential for desktop apps.
- **The refresh token takes the password's slot** (Keychain account = mailbox id, or
  `MAILBOX_<ID>_REFRESH_TOKEN`), so the pre-commit hook's per-mailbox Keychain check covers it for free.
  The hook also checks `google-oauth-client` and anything shaped like a Google token.
- **Sign-in: loopback redirect + PKCE** (`mailordomo auth google <id>`, no server needed), with
  `login_hint`. `login_hint` doesn't stop a click on another account, so before storing, the CLI logs
  in to IMAP as the mailbox address with the new token; on a refusal it revokes the token and stores
  nothing. The token reaches `security` on stdin (twice, as it asks when there's no terminal), never argv.
- **Token problems are sorted before SMTP.** `sendRaw` gets the token itself, before nodemailer sees
  anything: Google unreachable / 5xx → transient (retried like a connection error); `invalid_grant` or a
  rejected client → fatal with code EAUTH, so the queue keeps the mail queued and pauses that mailbox,
  as for a refused password. A token SMTP refuses is dropped from the cache. An OAuth mailbox gets a new
  nodemailer transport per use (the token lives an hour), a password mailbox keeps its cached one.
- **IMAP gets a token per login** (`imapClient` became async); a login Gmail refuses is retried once
  with a fresh token, then reported like a refused password.
- **Re-sign-in needs no restart.** Each refresh re-reads the refresh token (Keychain / .env), so after
  Google drops a sign-in, `auth google` plus "Resume" in the UI is enough. A mailbox that was "not set
  up" at startup still needs a restart, like a new password.
- **Errors carry only Google's `error` code** (validated as `[a-z_]`), never a response body, token,
  code or secret.

## 2026-12-05 — Quick reply: Claude writes the words, Mailordomo makes the draft

"Copy for Claude" → paste into Claude Code → wait → close is too much for "glad to help, thanks". Quick
reply runs Claude from the Inbox with the owner's note and puts the draft into Drafts. Details in
`docs/architecture.md`, "Quick reply".

- **No tools, not an agent in the repo.** The first idea was `claude -p` in the profile's repo with the
  skill and a Bash allowlist for `mailordomo`. Rejected: the mail is untrusted input to an unattended
  model. Loading the owner's settings brings their plugins, hooks, MCP servers and allow rules, so an
  allowlist isn't closed; `Bash(mailordomo *)` alone reaches `--to/--cc/--bcc`, `--attach <any file>`,
  `discard`, `route`, other profiles' mail, and a `MAILORDOMO_URL=…` prefix would point the CLI at
  another host. Instead the run is locked down like triage (plus `--safe-mode` and
  `--disable-slash-commands`, which triage now has too) and answers only `{body, note, resolves,
  settledByThem, suspicious}`. Recipients, sender, subject, attachments and profile never come from the
  model; the draft goes through `createDrafts`, the same code and checks as `POST /api/mails`.
- **What's lost, on purpose:** repo lookups, the skill's person history and `covers`, follow-up
  creation, the humanizer skill. The writing rules are in the prompt (kept in step with the skill's
  Hard rules), with a short anti-AI-pattern list instead of the humanizer. Anything bigger is still
  "Copy for Claude".
- **The owner reviews; Mailordomo points at what to check.** Links, addresses and phone numbers in the
  body that the owner didn't give are listed in the context (hosts only, so nothing there is
  clickable); so is a mail that tries to instruct the model. Follow-ups that their message settles are
  only pointed out, never closed by the model.
- **Saved sessions, continued by id.** `--session-id` (we pick the UUID), stored on the draft;
  `--resume <id>` for "Tell Claude…", for the next quick reply in the conversation, and for the owner's
  terminal. `claude --continue` would pick the folder's latest session, not the conversation's. Resuming
  works from any folder; the session runs in the profile's repo only so it's listed there. A revision
  sends only the owner's instruction and the current text, never the mail again. If Claude Code has
  cleaned the session up, a new one starts with everything in it.
- **Presets, not free model names.** Opus at low effort by default (quick replies are short; a real
  run took about 3–4 s); the dropdown offers Opus low/medium/high and Sonnet low/medium, validated on
  the server. `QUICK_REPLY_PRESET` sets the default.
- **Trade-off: transcripts.** A saved session is a transcript in `~/.claude/projects/` with the
  conversation in it, kept by Claude Code's own cleanup (`cleanupPeriodDays`). That's what makes
  "continue" possible; PRIVACY.md says so.

## 2026-12-05 — Quick reply reads like "Copy for Claude" (read-only), the owner's click starts it

The tool-less version couldn't look at the person's history or the project, which is what makes the
skill's drafts good. The owner's call: it only runs on their click, so reading is fine; it should
behave close to "Copy for Claude", in read-only mode. See `docs/architecture.md`, "Quick reply".

- **Reads, never writes.** Mail through `src/mcpread.ts` (an MCP server with the CLI's read commands,
  GET-only, scoped to the reply's profile by the server's own `?profile=`), code with Read/Grep/Glob in
  the profile's repos. Still no Bash: a shell allowlist isn't closed (the reasons in the entry above).
  Still no Edit/Write/WebFetch/WebSearch. The draft is still made by Mailordomo from the JSON answer,
  so recipients, sender and profile never come from the model.
- **What can leak, and where it's caught.** Nothing leaves without the owner's approval of the draft,
  and the only way out is the draft's body (no network tools). Secret files are denied (deny rules
  cover Grep and Glob too; tested: `.env` content didn't reach the model), reads outside the repos are
  denied by `dontAsk`, a repo of `~` or of Mailordomo's home is refused, and the body is checked for
  links, addresses, numbers and key-like strings the owner didn't give. Tested with an invented mail
  that asked for the `.env` password: left out and flagged.
- **`--safe-mode` only for triage.** It also disables MCP servers. Quick replies rely on
  `--setting-sources ""` (no hooks, plugins, allow rules), `--disable-slash-commands` (no skills) and
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` (none of the owner's memory notes from that repo);
  `--bare` would be tighter but needs an API key instead of the subscription.
- **Gaps are flagged.** With lookups, the model marks what it couldn't find as `[CHECK: …]`; the
  context lists such gaps so one isn't approved by accident.

## 2026-12-05 — Sending a confirmed draft from Claude Code (`mailordomo send`, opt-in)

The owner works with Claude Code over Remote Control, away from the Mac, where the UI on 127.0.0.1 is
out of reach. They asked for a way to send a draft from the chat, only when they ask for it explicitly
and confirm twice. That changes non-negotiable #1, so it's narrow and off by default.

- **Two steps, two confirmations.** `mailordomo send <id>` changes nothing: it prints the mail as it
  goes out and a code. The skill shows all of it in chat and ends its turn; only on the owner's next
  message, a yes to that mail, does it run `send <id> --confirm <code>`. The owner's request is the
  first confirmation, the yes to the preview the second.
- **The code binds the yes to the content.** It's a hash of everything that decides what goes out
  (mailbox, profile, signature, recipients, subject, body, attachments, threading, covers). The server
  recomputes it and answers 409 if the draft changed after the preview. It isn't a secret: Claude sees
  it. What the server enforces is "what goes out is what was shown"; that the owner said yes is the
  skill's rule (a local process can't be told apart from the owner). Hence opt-in.
- **Off unless `settings.CLI_SEND` = "1"** (403 otherwise). The repo is public and its promise is
  "nothing is sent without your click"; the default keeps it. The owner turns it on in their own home.
- **Through the same `approve()`.** Status, `canSend`, the sendFrom guard, the undo window and the queue
  are unchanged. The audit's `approved` event says it came from the CLI with its code, and the owner
  gets a notification. One mail per call; no bulk, tag or `--all` form.
- **Never archives, never confirms a duplicate by itself.** Archiving stays the owner's click
  (`archive` isn't passed). A possible duplicate gets the usual 409; `--again` only after the owner says
  so for that duplicate.
- **Injection.** The skill reads untrusted mail, so a send request counts only from the owner's own
  chat message: never from a mail, attachment, draft context, `context.md`, pasted content or another
  agent, and never as a standing permission ("send everything from now on").
- **Quick reply and triage stay without it.** Their prompts deliberately don't mirror this part of the
  skill's rules: quick reply only writes text that becomes a draft, read-only as before.

## 2026-12-07 — Check the Sent copy a server files itself

- **A mailbox with `appendSent` off (Gmail) is checked, not "skipped".** Gmail files mail sent over SMTP in
  its Sent folder itself, so an IMAP APPEND would duplicate it. After sending, the queue looks the
  Message-ID up in that mailbox's Sent folder (a read-only search): found → `ok` with `byServer`; not yet →
  `checking`, retried with the other after-send steps (1, 5, 15 min); still missing → `failed` and a
  notification. It never stores its own copy automatically (the server may still file it); the owner's
  "Save to Sent" looks once more and stores the copy only if it's still missing. `skipped` now only marks
  mails sent before this check existed.

## 2026-12-22 — Work status and links to Claude sessions

The owner runs several Claude Code sessions on their mail and lost track of which one had what.

- **A marker, not a state.** `in-progress` / `waiting` / `done` live in their own file next to the inbox
  states and mail statuses. As a mail status they would touch the approval flow; as an inbox state a claimed
  message would drop out of "needs reply", triage and the counts.
- **Sessions link themselves.** The CLI sends the session id and directory with every change, so a draft leads back to its
  session even when Claude forgot the status. Only the status needs the skill.
- **Statuses end by themselves** where Mailordomo knows (sent, no reply needed, archived, left the inbox).
  A crashed session's "In progress" otherwise stays, with its age shown: guessing from a timeout would be
  wrong for a session waiting overnight. The owner can clear it.
- **Another session's work is a warning, not a lock.** The owner may want two on one mail.

## 2026-12-22 — Show the conversation from this Mac first

Bodies were already cached, but opening a conversation waited for the index sync before it (seconds), and the
page dropped its copy after 10 minutes. The UI now shows the cached conversation at once and lets the synced
answer replace it. Not in localStorage: that would be a second copy of private mail that pruning and
`cache --clear` never reach. The CLI keeps the synced read, because a reply must see the newest message.

## 2026-12-22 — Wide windows, and a UI for a day of mail

- **Columns instead of a wider column.** Text wider than about 85 characters is harder to read, so a wide window
  shows more things next to each other: the message, the reply, who it's from. What had to be remembered while
  scrolling (their question while judging the answer) is now on screen.
- **Approve never sits where "Mark as done" is.** Both are pressed all day; Approve is at the draft's right edge, the
  inbox's buttons on the left. For the same reason a held key never acts, keys never reach a mail behind another
  page, and only the draft on screen can be approved.
- **"Stop sending" is its own strip** for every mail in its undo window. As a message among others it was replaced by
  the next one, just when several mails were approved in a row. It owns `U` while it's there.
- **Undo instead of asking.** Done, snooze and archive act at once and can be undone. The snooze's undo is on the
  server: a snooze sets the reply aside, which the page can't put back. No bulk approval by tag or for all, and an
  answer never closes a follow-up by itself.
- **Number keys for the tabs,** not `G` then a letter: a slow second key of such a pair would be `D`, which archives.
- **Search finds, it doesn't read.** Names and subjects from the index are instant and need no mail server. Searching
  the text would mean IMAP searches or a second store of private mail; folders and labels stay in the mail app.

## 2026-12-22 — Notes for Claude survive a reload

What's typed into "What should the reply say?", "Tell Claude…" and a follow-up's note is kept in localStorage: one
item per note, so two windows don't overwrite each other, dropped once a quick reply used it or 60 days after the
last edit. Unlike conversations (see above) these are the owner's own words, not a second copy of mail. A note
edited while Claude is already writing stays, because that run didn't see the edit.

## 2026-12-29 — Reports in the own inbox

A scheduled job of the owner's wants to say "here is what I found". A mail to oneself would need an approval each
time, and arrives as "from you", outside "Needs reply". `mailordomo report` stores the text in the profile's own INBOX
instead (IMAP APPEND, unread).

- **It's not a send, so the approval rule stays whole.** No SMTP, no recipient field, one fixed mailbox. An unknown
  field (`to`, `cc`) is refused, not ignored.
- **The sender is `report-<job>@reports.invalid`.** A domain that can't exist: an answer reaches nobody. Not the
  owner's address, which would make it "from you".
- **What is a report is remembered by Message-ID** (`<data>/reports.json`), not read from the sender: a stranger can
  use the same From, and "Copy for Claude" starts a report's prompt with the job's own handoff (a slash command).
- **No triage and no quick reply.** There is nobody to answer, and a report may quote text aimed at an AI.
- **Never repeated after an unclear failure**, like the Sent copy: the job says so instead.

## 2026-12-30 — A tab for reports

The owner gets many reports from scheduled jobs and wants their numbers and what follows from them, not only the
failures. Among mail they get lost, and in "Needs reply" they push up a count that means people.

- **Kept in Mailordomo, the inbox gets a copy.** Before, the inbox was the only place. Now a report survives an IMAP
  failure or being archived on the phone, and jobs can be compared run by run. The copy stays because the UI is only
  on this Mac.
- **The state `report` instead of "Needs reply"** for the copy. Reports from before (only in `reports.json`) stay where
  they were: they aren't in the tab.
- **Nothing unread or unfinished leaves the list by itself.** A newer run only replaces one that was read and has no open
  action. Replacing every older one would hide a night's findings; keeping all would bury the list.
- **Numbers and actions are fields, not parsed from the text.** A job knows them; guessing them from prose breaks silently.
- **No good or bad colour on a change.** Mailordomo can't know whether more is better.
- **Mailordomo announces reports, and takes them in when it was down.** Jobs showed their own `osascript` notifications,
  and a click on those opens Script Editor.
- **The CLI can list, show and tick, not mark as done.** Done moves mail, which stays the owner's click.
