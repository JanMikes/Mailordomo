# Roadmap

Planned features, roughly in priority order. When one is built, move it to `docs/decisions.md`
with the design choices made.

## Done

- Reply threading, mailbox reading and the Inbox tab (decisions 2026-10-06).
- Header index and message cache; prefetch as the people history warming (2026-10-06).
- Keeping IMAP connections open between requests (2026-10-07).
- The person view, notes, `covers` and "+ N more from them" (2026-10-06, "People").
- Follow-ups (2026-10-06). Attachments (2026-10-06).
- Inbox triage with Haiku and Sonnet escalation (2026-11-02).
- Passwords in the macOS Keychain, profiles, the home folder, named signatures, daily backup, the
  generic skill and the public repository (2026-11-30).
- OAuth2 sign-in for Google mailboxes without app passwords (2026-12-01).
- Columns on wide windows, follow-ups in bulk, find a conversation (2026-12-22).

## Profiles (ideas)

- **Triage suggests the profile.** When the routing rules only fell back to the mailbox default, the
  triage call (which reads the message anyway) proposes a profile; the UI shows "Move to <profile>?"
  with one click (and "always for this sender"). Never moves anything by itself.
- **Tone memory from edits.** Compare each approved mail with the draft Claude wrote (the audit log has
  both) and distil, per profile, what the owner keeps changing (greetings, length, sign-off, phrasing)
  into suggestions for `context.md`, which the owner accepts or not.
- **`mailordomo init`**: an interactive first run that writes a home (owner, one mailbox with a
  provider preset, a profile, `secret set`) instead of copying `examples/home/`.
- **Per-profile backup exclusion** (`backup: false`, e.g. for private mail). Needs a profile's data to be
  separable: today the audit log, follow-ups, people notes and inbox/triage state are shared files.

## Inbox triage (ideas)

- The owner's priority overrides as few-shot examples in the prompt, so the model learns their sense of urgent.
- The follow-ups' morning summary joins the triage reminder (one recurring notification, not two).
- A burst of bounces as its own alert (today each is only labelled "Delivery failure").

## Quick reply (ideas)

- Quick reply on a due follow-up (the nudge) and on the person view, not only on Inbox items.
- Show the model's progress (stream-json) for slow runs; today it's a spinner.
- Owner-approved follow-ups from a quick reply: the model suggests `expect`/`promise`, the owner ticks.

## Inbox follow-ups (ideas)

- Pre-drafting: a scheduled `claude -p` run that drafts replies for new "needs reply" mail, for the
  owner to review in Drafts. It costs tokens on every run, and every incoming email becomes input to
  an unattended Claude, so only with a tight scope (e.g. support/feedback mail of one profile).
- Forwarding (`Fwd:` with the original's attachments). Attachments are done, so this is
  `prepareReply`-like headers plus copying the original's parts into `attach`.

## People (ideas)

- Aliases: one person with several addresses (Gmail + work), merged by a manual list in the note.
- A People tab: everyone with open mail, sorted by how long they've waited.

## Follow-ups (ideas)

- A morning summary notification ("3 follow-ups due today") instead of one per due time.
- Public holidays in working-day math (`wd`), per owner time zone / country.

## Scheduled sending (wanted)

- `sendAt` on a mail, e.g. "send these Monday at 9:00" (in `owner.timezone`).
- Approving a scheduled mail queues it, but the worker skips it until `sendAt`. The
  5–15 s spacing still applies when several mails become due at once.
- UI: set or clear the time in the draft view, show "Scheduled for Mon 9:00" in Queue, and
  Stop sending keeps working until the send starts.
- CLI and skill: `mailordomo draft … --send-at "2026-10-12 09:00"`, and `update --send-at`.
