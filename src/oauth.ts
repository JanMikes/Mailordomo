// OAuth2 for Google mailboxes (Gmail / Google Workspace where app passwords are off): the browser
// sign-in of `mailordomo auth google <mailbox>` (loopback redirect + PKCE), and short-lived access
// tokens from the stored refresh token for IMAP and SMTP (XOAUTH2).
//
// Nothing here prints, logs or puts into an error message a token, a code or the client secret, and
// a token endpoint's response body never leaves this file: errors carry only Google's `error` code.
import crypto from 'node:crypto';

export const GOOGLE = {
  authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
  tokenUrl: 'https://oauth2.googleapis.com/token',
  revokeUrl: 'https://oauth2.googleapis.com/revoke',
  /** Full Gmail access: the only scope Gmail accepts for IMAP and SMTP. */
  scope: 'https://mail.google.com/',
};

/** The Keychain account (service "mailordomo") that holds the OAuth client secret. */
export const GOOGLE_CLIENT_SECRET_ACCOUNT = 'google-oauth-client';

/** A mailbox's OAuth settings (config.json `oauth.google` plus its secrets). */
export interface OAuthSettings {
  provider: 'google';
  clientId: string;
  clientSecret: string;
  /** The refresh token as loaded at startup ('' = not signed in). */
  refreshToken: string;
  /** Reads the refresh token again (after `mailordomo auth google` stored a new one). */
  reread: () => string | undefined;
}

/**
 * Why getting a token failed. `signin`: Google no longer accepts the refresh token (revoked, expired,
 * password changed): only signing in again helps. `client`: the client id/secret are rejected.
 * `transient`: network or Google trouble, try later.
 */
export class OAuthError extends Error {
  readonly kind: 'signin' | 'client' | 'transient';
  constructor(message: string, kind: OAuthError['kind']) {
    super(message);
    this.kind = kind;
  }
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
const FORM = { 'content-type': 'application/x-www-form-urlencoded' };

/** Google's `error` code from a token response, and nothing else of it. */
async function errorCode(res: { json(): Promise<unknown> }): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown };
    return typeof body.error === 'string' && /^[a-z_]{1,40}$/.test(body.error) ? body.error : 'unknown_error';
  } catch {
    return 'unreadable_response';
  }
}

/** POSTs to the token endpoint; failures become OAuthErrors without any part of the request. */
async function tokenRequest(fetchFn: Fetch, fields: Record<string, string>, mailboxId: string): Promise<Record<string, unknown>> {
  let res;
  try {
    res = await fetchFn(GOOGLE.tokenUrl, { method: 'POST', headers: FORM, body: form(fields) });
  } catch (err) {
    throw new OAuthError(`could not reach Google to sign in mailbox ${mailboxId} (${(err as { code?: string }).code ?? (err as Error).name})`, 'transient');
  }
  if (!res.ok) {
    const code = await errorCode(res);
    if (code === 'invalid_grant') {
      throw new OAuthError(`Google no longer accepts the sign-in of mailbox ${mailboxId} (revoked or expired): run "mailordomo auth google ${mailboxId}"`, 'signin');
    }
    if (code === 'invalid_client' || code === 'unauthorized_client') {
      throw new OAuthError(`Google rejected the OAuth client (${code}): check oauth.google.clientId in config.json and the client secret (Keychain account "${GOOGLE_CLIENT_SECRET_ACCOUNT}")`, 'client');
    }
    throw new OAuthError(`Google's token endpoint answered ${res.status} (${code}) for mailbox ${mailboxId}`, res.status >= 500 || res.status === 429 ? 'transient' : 'client');
  }
  return (await res.json()) as Record<string, unknown>;
}

/** Hands out access tokens per mailbox: cached until shortly before they expire, refreshed on demand. */
export class TokenSource {
  private readonly cache = new Map<string, { token: string; expiresAt: number; refreshToken: string }>();
  private readonly pending = new Map<string, Promise<string>>();
  private readonly fetchFn: Fetch;
  private readonly now: () => number;

  constructor(fetchFn: Fetch = fetch as unknown as Fetch, now: () => number = Date.now) {
    this.fetchFn = fetchFn;
    this.now = now;
  }

  /** A valid access token for the mailbox. `fresh`: ignore the cache (the server just rejected the cached one). */
  async accessToken(mailbox: { id: string; oauth?: OAuthSettings }, opts: { fresh?: boolean } = {}): Promise<string> {
    const o = mailbox.oauth;
    if (!o) throw new OAuthError(`mailbox ${mailbox.id} doesn't use OAuth`, 'client');
    const hit = this.cache.get(mailbox.id);
    if (!opts.fresh && hit && hit.expiresAt - 60_000 > this.now()) return hit.token;
    // One refresh at a time per mailbox; concurrent callers share it.
    const running = this.pending.get(mailbox.id);
    if (running) return running;
    const p = this.refresh(mailbox.id, o, hit?.refreshToken).finally(() => this.pending.delete(mailbox.id));
    this.pending.set(mailbox.id, p);
    return p;
  }

  /** Forget the cached token (e.g. the server refused it), so the next call refreshes. */
  invalidate(mailboxId: string) {
    this.cache.delete(mailboxId);
  }

  private async refresh(id: string, o: OAuthSettings, lastUsed?: string): Promise<string> {
    // A token stored after startup (a new sign-in) wins over the one loaded then.
    const refreshToken = o.reread() || lastUsed || o.refreshToken;
    if (!refreshToken) throw new OAuthError(`mailbox ${id} is not signed in: run "mailordomo auth google ${id}"`, 'signin');
    const body = await tokenRequest(this.fetchFn, { client_id: o.clientId, client_secret: o.clientSecret, refresh_token: refreshToken, grant_type: 'refresh_token' }, id);
    const token = typeof body.access_token === 'string' ? body.access_token : '';
    if (!token) throw new OAuthError(`Google's token response for mailbox ${id} has no access token`, 'transient');
    const seconds = typeof body.expires_in === 'number' && body.expires_in > 0 ? body.expires_in : 3600;
    this.cache.set(id, { token, expiresAt: this.now() + seconds * 1000, refreshToken });
    return token;
  }
}

// ---- the browser sign-in (CLI) ----

export interface Pkce {
  verifier: string;
  challenge: string;
  state: string;
}

export function newPkce(): Pkce {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return {
    verifier,
    challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
    state: crypto.randomBytes(16).toString('base64url'),
  };
}

/** The Google consent URL: offline access (a refresh token), consent every time (so one is always issued). */
export function authUrl(o: { clientId: string; redirectUri: string; loginHint: string; pkce: Pkce }): string {
  const url = new URL(GOOGLE.authUrl);
  url.search = new URLSearchParams({
    client_id: o.clientId,
    redirect_uri: o.redirectUri,
    response_type: 'code',
    scope: GOOGLE.scope,
    code_challenge: o.pkce.challenge,
    code_challenge_method: 'S256',
    state: o.pkce.state,
    access_type: 'offline',
    prompt: 'consent',
    login_hint: o.loginHint,
  }).toString();
  return url.toString();
}

/** What the loopback redirect brought: the code, or why there is none. */
export function readRedirect(requestUrl: string, expectedState: string): { code: string } | { error: string } | undefined {
  const q = new URL(requestUrl, 'http://127.0.0.1').searchParams;
  if (!q.has('code') && !q.has('error')) return undefined; // favicon.ico and the like
  if (q.get('state') !== expectedState) return { error: 'state mismatch (an old or foreign sign-in tab?)' };
  const error = q.get('error');
  if (error) return { error: /^[a-z_]{1,40}$/.test(error) ? error : 'unknown_error' };
  return { code: q.get('code')! };
}

/** Code → tokens. Returns the refresh token and a first access token. */
export async function exchangeCode(
  o: { clientId: string; clientSecret: string; code: string; verifier: string; redirectUri: string; mailboxId: string },
  fetchFn: Fetch = fetch as unknown as Fetch,
): Promise<{ refreshToken: string; accessToken: string; scope: string }> {
  const body = await tokenRequest(
    fetchFn,
    { client_id: o.clientId, client_secret: o.clientSecret, code: o.code, code_verifier: o.verifier, grant_type: 'authorization_code', redirect_uri: o.redirectUri },
    o.mailboxId,
  );
  const refreshToken = typeof body.refresh_token === 'string' ? body.refresh_token : '';
  const accessToken = typeof body.access_token === 'string' ? body.access_token : '';
  const scope = typeof body.scope === 'string' ? body.scope : '';
  if (!refreshToken || !accessToken) throw new OAuthError('Google signed you in but returned no refresh token; remove Mailordomo at myaccount.google.com/permissions and try again', 'transient');
  if (!scope.split(' ').includes(GOOGLE.scope)) throw new OAuthError(`Gmail access was not granted (tick the Gmail box on Google's consent screen) — got scope "${scope}"`, 'signin');
  return { refreshToken, accessToken, scope };
}

/** Best effort: tells Google to drop a token (used when the sign-in turned out to be the wrong account). */
export async function revoke(token: string, fetchFn: Fetch = fetch as unknown as Fetch): Promise<void> {
  await fetchFn(GOOGLE.revokeUrl, { method: 'POST', headers: FORM, body: form({ token }) }).catch(() => undefined);
}
