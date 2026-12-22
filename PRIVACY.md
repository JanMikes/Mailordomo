# Privacy

Mailordomo is software you run on your own Mac. Its authors run no server, receive no data and collect
no analytics. This file describes what the software itself does with your data. It also serves as the
privacy policy link of the Google OAuth client you create for it (see
[docs/oauth-google.md](docs/oauth-google.md)); that client is yours, used only by you. The same text is
published at https://mailordomo.thedevs.cz/privacy.

## What it stores, and where

Everything stays in the home folder on your Mac (default `~/Library/Application Support/Mailordomo`):
your configuration, drafts and sent mails, the audit log, follow-ups, notes about people, and caches
of message headers and bodies read from your mailboxes. Passwords and Google sign-ins (refresh tokens)
are kept in the macOS Keychain, or a `.env` file you choose to use. Nothing of this is in the source
repository.

## Where data goes

- **Your mail providers** (e.g. Google, Apple, Seznam): Mailordomo reads your mailboxes over IMAP and
  sends the mails you approve over SMTP, with your credentials. With Google OAuth it also talks to
  Google's sign-in and token endpoints. Google user data obtained through the Gmail scope is used only
  to show, organise and answer your mail inside Mailordomo on your Mac; it is not transferred to anyone
  else, not used for advertising, and not used to train models.
- **Anthropic (Claude)**, only through Claude Code under your own account: when you ask Claude to read,
  summarise or draft mail, the mail it reads goes to the model as part of that session, and the optional
  inbox triage sends new inbox mail (sender, subject, text) to the model to sort it (it can be turned off
  globally or per profile). A Quick reply, when you click it, sends that conversation (within its
  profile) and your note to the model, and whatever it looks up: that person's history in the profile
  and files of the profile's repositories (never `.env` or key files); Claude Code keeps it as a session transcript on your Mac
  (`~/.claude/projects/`), so the draft can be changed later, until Claude Code's own cleanup removes
  it. See Anthropic's terms for how that data is handled.
- **Claude Code sessions**: the ids and directories of the sessions that worked on a mail are kept in
  `data/work.json` (90 days) and the audit log, so you can find them again. They stay on your Mac and in the backups.
- **Backups**: a daily archive of the home folder (without caches, logs and `.env`) goes to the folder
  you set as `BACKUP_DIR`, by default your iCloud Drive.

Nothing else leaves your Mac.

## Removing your data

Delete the home folder and its backups, remove the Keychain entries (service `mailordomo`), and revoke
Mailordomo's access at [myaccount.google.com/permissions](https://myaccount.google.com/permissions)
for a Google sign-in.

## Contact

Questions: open an issue on the project's GitHub repository.
