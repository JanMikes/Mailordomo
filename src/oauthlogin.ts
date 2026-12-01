// `mailordomo auth google <mailbox>`: the browser sign-in that stores a Google mailbox's refresh token
// in the Keychain. Runs without the server. Before storing, it logs in to IMAP as the mailbox's
// address with the new token, so a sign-in with another Google account is caught (and revoked).
// No token, code or client secret is printed; the token reaches `security` on stdin, never as an argument.
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { ImapFlow } from 'imapflow';
import { keychainSecret, loadConfig, type MailboxConfig } from './configload.ts';
import { secretSetArgv } from './cliprofile.ts';
import { authUrl, exchangeCode, newPkce, readRedirect, revoke } from './oauth.ts';

const WAIT_MS = 5 * 60_000;

/** Waits on a loopback port for Google's redirect; resolves with the code. */
async function waitForCode(state: string, open: (redirectUri: string) => void): Promise<{ code: string; redirectUri: string }> {
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const redirectUri = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no answer from the browser within 5 minutes; run the command again')), WAIT_MS);
      server.on('request', (req, res) => {
        const got = readRedirect(req.url ?? '/', state);
        if (!got) return void res.writeHead(404).end();
        const ok = 'code' in got;
        res.writeHead(ok ? 200 : 400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(ok ? 'Mailordomo: signed in. You can close this tab and go back to the terminal.' : `Mailordomo: sign-in failed (${got.error}). See the terminal.`);
        clearTimeout(timer);
        if (ok) resolve({ code: got.code, redirectUri });
        else reject(new Error(got.error === 'access_denied' ? 'you declined access on Google\'s page' : `Google answered "${got.error}"${got.error === 'admin_policy_enforced' ? ' (the Workspace admin blocks this app)' : ''}`));
      });
      open(redirectUri);
    });
  } finally {
    server.close();
  }
}

/** Can this token log in to IMAP as this address? (Also proves IMAP is enabled for the account.) */
async function imapAccepts(mailbox: MailboxConfig, accessToken: string): Promise<boolean> {
  const client = new ImapFlow({ host: mailbox.imap.host, port: mailbox.imap.port, secure: true, auth: { user: mailbox.smtp.user, accessToken }, logger: false, connectionTimeout: 30_000 });
  client.on('error', () => undefined);
  try {
    await client.connect();
    await client.logout();
    return true;
  } catch (err) {
    client.close();
    if ((err as { authenticationFailed?: boolean }).authenticationFailed) return false;
    throw new Error(`could not reach ${mailbox.imap.host} to check the sign-in: ${(err as Error).message}`);
  }
}

function storeInKeychain(mailboxId: string, token: string) {
  // `security … -w` as the last argument reads the value (twice) from stdin when there's no terminal.
  const r = spawnSync('security', secretSetArgv(mailboxId), { input: `${token}\n${token}\n`, stdio: ['pipe', 'ignore', 'ignore'] });
  if (r.error || r.status !== 0 || keychainSecret(mailboxId) !== token) throw new Error('could not store the sign-in in the Keychain (nothing was saved)');
}

/** Runs the sign-in; returns what to tell the user. Throws Errors with a message fit for the terminal. */
export async function signInGoogle(mailboxId: string, log: (line: string) => void = (l) => console.error(l)): Promise<string> {
  if (process.platform !== 'darwin') throw new Error('auth google stores the sign-in in the macOS Keychain, so it runs on macOS only');
  const config = loadConfig();
  const mailbox = config.mailboxes.find((m) => m.id === mailboxId);
  if (!mailbox) throw new Error(`No mailbox "${mailboxId}" in ${config.home}/config.json (have: ${config.mailboxes.map((m) => m.id).join(', ')})`);
  if (!mailbox.oauth) throw new Error(`Mailbox ${mailboxId} signs in with a password. Set "auth": "google" on it in config.json first (docs/oauth-google.md).`);
  if (!mailbox.oauth.clientSecret) throw new Error(`Mailbox ${mailboxId} is ${mailbox.problem}`);

  const pkce = newPkce();
  const { code, redirectUri } = await waitForCode(pkce.state, (redirectUri) => {
    const url = authUrl({ clientId: mailbox.oauth!.clientId, redirectUri, loginHint: mailbox.smtp.user, pkce });
    log(`Opening Google's sign-in for ${mailbox.smtp.user} in your browser (waiting up to 5 minutes).`);
    log(`Pick that account. An unverified-app warning is expected for your own OAuth client: Advanced → Go to …`);
    log(`If no browser opens, open this address yourself:\n${url}\n`);
    spawn('open', [url], { stdio: 'ignore' }).on('error', () => undefined);
  });

  const tokens = await exchangeCode({ clientId: mailbox.oauth.clientId, clientSecret: mailbox.oauth.clientSecret, code, verifier: pkce.verifier, redirectUri, mailboxId });
  if (!(await imapAccepts(mailbox, tokens.accessToken))) {
    await revoke(tokens.refreshToken);
    throw new Error(`Gmail refused the sign-in for ${mailbox.smtp.user}: you probably picked another Google account (or IMAP is off for it). Nothing was stored; run the command again.`);
  }
  storeInKeychain(mailboxId, tokens.refreshToken);
  return `Signed in: mailbox ${mailboxId} (${mailbox.smtp.user}) can be read and sent from. The token is in the Keychain (service "mailordomo", account "${mailboxId}").
If Mailordomo showed this mailbox as "not set up", restart it: launchctl kickstart -k gui/$(id -u)/com.mailordomo.server
Then check it: mailordomo check --mailbox ${mailboxId}`;
}
