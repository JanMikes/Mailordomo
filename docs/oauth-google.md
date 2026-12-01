# Google mailboxes without app passwords (OAuth2)

Gmail and Google Workspace accounts normally work with an app password (`provider: "gmail"`, then
`mailordomo secret set <id>`). Some accounts can't create one: the Workspace admin allows only security
keys, the account is in Advanced Protection, or Google simply answers "The setting you are looking for
is not available for your account". For those, Mailordomo signs in with OAuth2 and uses XOAUTH2 for
IMAP and SMTP.

Mailordomo is a local app you run yourself, so it ships no OAuth client of its own: you create one in
your Google Cloud account (free, once, for all your Google mailboxes).

## 1. Create the OAuth client (once)

In [Google Cloud Console](https://console.cloud.google.com/), signed in with **any** Google account you
own (it does not have to be the mailbox's, and needs no admin rights in its Workspace):

1. **Create a project**, e.g. `Mailordomo` (no organization needed).
2. **APIs & Services → Library → Gmail API → Enable.**
3. **Google Auth Platform → Get started**: app name `Mailordomo`, your address as the support and
   contact email, audience **External**, accept the user data policy, Create.
4. **Data Access → Add or remove scopes → Manually add scopes**: `https://mail.google.com/` → Add to
   table → Update → Save. (It's a *restricted* scope; that's fine for an app only you use.)
5. **Audience**: while the app is in *Testing*, add every mailbox address as a **test user**. In
   Testing, Google ends a sign-in after **7 days**. To stop that, publish the app (Audience → Publish
   app → "In production"); it needs a homepage and a privacy-policy link on the Branding page, with their
   domain under Authorized domains. The project site describes Mailordomo for any user:
   `https://mailordomo.thedevs.cz` and `https://mailordomo.thedevs.cz/privacy` (domain `thedevs.cz`);
   or use your fork's README and [PRIVACY.md](../PRIVACY.md). Don't submit it for verification and don't upload a
   logo (a logo makes verification mandatory). Signing in then shows "Google hasn't verified this app":
   **Advanced → Go to Mailordomo**. Unverified apps are limited to 100 users, which is plenty for one.
6. **Clients → Create client → Desktop app**, name `Mailordomo`, Create. Google shows the **client
   secret only once**:
   ```bash
   security add-generic-password -U -s mailordomo -a google-oauth-client -w   # paste the secret twice
   ```
   (or put `GOOGLE_OAUTH_CLIENT_SECRET=…` into `<home>/.env`, chmod 600). For a desktop app Google
   doesn't treat this secret as confidential, but Mailordomo keeps it out of config.json and git anyway.

## 2. Configure the mailbox

In `<home>/config.json`, the client id (not secret) once, and `"auth": "google"` on the mailbox:

```json
{
  "oauth": { "google": { "clientId": "1234-abcd.apps.googleusercontent.com" } },
  "mailboxes": {
    "work": { "address": "alice@acme.example", "provider": "gmail", "auth": "google", "archiveFolder": "[Gmail]/All Mail" }
  }
}
```

Gmail has no Archive folder: "Mark as done" should move mail to *All Mail*, whose name depends on the
account's language (`mailordomo folders --mailbox work` lists them; e.g. `[Gmail]/Všechny zprávy`).

## 3. Sign in

```bash
mailordomo auth google work
```

It opens Google's sign-in in the browser (the address is pre-selected), waits for the redirect on a
local port (`127.0.0.1`, PKCE), then logs in to IMAP **as the mailbox's address** with the new token. If
you picked another Google account, Gmail refuses, the token is revoked and nothing is stored. Otherwise
the refresh token goes into the Keychain (service `mailordomo`, account = mailbox id, the same slot a
password would use) through `security`'s stdin. Restart the agent if the mailbox was "not set up"
before, then `mailordomo check --mailbox work`.

Only the owner runs `auth`, in a terminal: the skill never does.

## How it runs

- The server asks Google for an access token (valid an hour) when it needs one and caches it until a
  minute before it expires; IMAP logins and every send get a current one. A login Gmail refuses is
  retried once with a fresh token.
- **Google stops accepting the sign-in** (you revoked it at myaccount.google.com/permissions, changed
  the password, an admin blocked the app, or 7 days passed in Testing): the mailbox's reads report
  `… run "mailordomo auth google work"`, and sending **pauses that mailbox** with the mail kept queued
  (nothing reached SMTP). Sign in again; the server reads the new token from the Keychain on its next
  try, no restart needed. Then resume the mailbox in the UI.
- **Google is unreachable**: a send is retried later like any connection problem; reads retry.
- No token, code or client secret is ever printed, logged, put into an error or passed as a command-line
  argument; errors carry only Google's short error code. The pre-commit hook refuses the client secret
  and the refresh tokens (from `.env` and the Keychain) and anything shaped like a Google token.

## Removing it

`security delete-generic-password -s mailordomo -a work`, and remove the app's access at
[myaccount.google.com/permissions](https://myaccount.google.com/permissions).
