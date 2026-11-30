import type { CredsInput, ProviderCredentials, ProviderId } from '../types';
import { UnibookingError, codeForStatus } from '../errors';
import { armTimeout, readText } from '../http';

/**
 * Stateless OAuth helpers.
 *
 * ## Server-only
 *
 * Every client here takes a **client secret**. Nothing under `unibooking/oauth`
 * may be imported into browser code, and no adapter imports it, so bundling an
 * adapter can never drag secrets-handling code into a client build.
 *
 * ## Nothing is persisted
 *
 * These are pure functions: configuration and inputs in, token data out. The
 * library never stores a token. Persistence is the consumer's job, which is the
 * same contract `CredsInput`'s function form already establishes.
 */

export interface OAuthTokens {
  accessToken: string;
  /** Absent when the provider issues none, or when a refresh response omits it
   *  Google returns a refresh token only on the first consent. */
  refreshToken?: string;
  /** RFC3339 instant. Derived from `expires_in` where the provider sends a
   *  duration, so a consumer never has to know which encoding it got. */
  expiresAt?: string;
  /** Space-separated, as GRANTED, which is not always what was requested. */
  scope?: string;
  raw: unknown;
}

export interface AuthorizationUrl {
  url: string;
  /** CSRF token. Generated unless the caller supplied one. Store it and compare
   *  on callback: this library cannot verify it for you without keeping state. */
  state: string;
  /** Present only when `pkce: true`. Store alongside `state` and pass it back to
   *  `exchangeCode`. */
  codeVerifier?: string;
}

export interface AuthorizationUrlOptions {
  scopes?: string[];
  state?: string;
  /** Generate a PKCE verifier/challenge pair (S256). Providers that do not
   *  support PKCE ignore the extra parameters rather than failing, so enabling
   *  it is never a breaking choice. */
  pkce?: boolean;
  /** Merged into the query string for provider-specific parameters. */
  params?: Record<string, string>;
}

export interface OAuthClient {
  readonly provider: ProviderId;
  /** Async because PKCE challenges are derived with `crypto.subtle.digest`.
   *  Using the platform primitive rather than a bundled SHA-256 keeps
   *  security-sensitive code out of this package. */
  authorizationUrl(options?: AuthorizationUrlOptions): Promise<AuthorizationUrl>;
  exchangeCode(code: string, options?: { codeVerifier?: string }): Promise<OAuthTokens>;
  refresh(refreshToken: string): Promise<OAuthTokens>;
}

export interface OAuthConfig {
  clientId: string;
  clientSecret: string;
  /** Must match the value registered with the provider exactly. */
  redirectUri: string;
  /** Inject a custom fetch (testing, proxies, non-global-fetch runtimes). */
  fetch?: typeof fetch;
  /** Injectable clock, so `expiresAt` is deterministic in tests. Mirrors
   *  `ClientOptions.now` on the adapter side. */
  now?: () => number;
  /** Token-request timeout in ms, response body included. Default 15000, like
   *  `ClientOptions.timeoutMs`. `0` or `Infinity` disables the timeout. */
  timeoutMs?: number;
}

// --- primitives -------------------------------------------------------------

function base64Url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomUrlSafe(bytes: number): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64Url(buf);
}

/** RFC 7636 S256: base64url(SHA-256(verifier)). */
async function codeChallengeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

/**
 * Token-endpoint `error` values that mean the grant itself is gone and only the
 * user can bring it back by signing in again. RFC 6749 §5.2 answers every
 * token-endpoint error with HTTP 400, and Google and Microsoft do exactly that
 * for a revoked refresh token, so the status alone reads as INVALID_INPUT and a
 * consumer cannot tell "reconnect" from "malformed request". These become AUTH.
 * `interaction_required`/`login_required`/`consent_required` are Entra's answers
 * when MFA, a conditional-access change or new consent needs the user present.
 */
const DEAD_GRANT = new Set([
  'invalid_grant',
  'interaction_required',
  'login_required',
  'consent_required',
]);

/** Default token-request timeout, matching the adapters' HTTP default. */
const TOKEN_TIMEOUT_MS = 15_000;

/**
 * One call to a token endpoint, bounded by a timeout. Without one, a token
 * endpoint that accepted the connection and never answered held the request:
 * and, under `withAutoRefresh`, every request sharing that refresh: forever,
 * where every adapter call gives up after `timeoutMs`. Nothing about the
 * request is put in the error: its body carries the client secret.
 *
 * The response body is read here too, and comes back as `text`, because the
 * timeout has to cover it: `fetch` resolves on the headers, and a body that
 * then stalled would be awaited with no timeout at all.
 */
export async function tokenFetch(
  provider: ProviderId,
  config: { fetch?: typeof fetch; timeoutMs?: number },
  url: string,
  init: RequestInit,
): Promise<{ res: Response; text: string }> {
  const doFetch = config.fetch ?? globalThis.fetch;
  const timeoutMs = config.timeoutMs ?? TOKEN_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = armTimeout(controller, timeoutMs);
  const failed = (cause: unknown, aborted: boolean): UnibookingError =>
    new UnibookingError({
      provider,
      code: aborted ? 'TIMEOUT' : 'NETWORK',
      message: aborted ? `token request timed out after ${timeoutMs}ms` : 'token request failed',
      cause,
    });
  try {
    let res: Response;
    try {
      res = await doFetch(url, { ...init, signal: controller.signal });
    } catch (cause) {
      throw failed(cause, cause instanceof Error && cause.name === 'AbortError');
    }
    // An error response is reported by its status even when its body cannot be
    // read; that costs only the detail.
    if (!res.ok) return { res, text: await readText(res, controller.signal).catch(() => '') };
    try {
      return { res, text: await readText(res, controller.signal) };
    } catch (cause) {
      // Only the timer aborts this signal, so an aborted read is a timeout.
      throw failed(cause, controller.signal.aborted);
    }
  } finally {
    clearTimeout(timer);
  }
}

// --- token parsing ----------------------------------------------------------

/** Seconds-from-now → RFC3339 instant. */
function expiryFromSeconds(seconds: unknown, now: number): string | undefined {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return new Date(now + n * 1000).toISOString();
}

/**
 * The standard OAuth2 token response. Providers that deviate override this via
 * `parseTokens`: Square sends `expires_at` as an RFC3339 string rather than
 * `expires_in` seconds.
 */
export function parseStandardTokens(provider: ProviderId, raw: any, now: number): OAuthTokens {
  const accessToken = raw?.access_token;
  if (typeof accessToken !== 'string' || accessToken === '') {
    throw new UnibookingError({
      provider,
      code: 'UPSTREAM',
      message: 'token response contained no access_token',
    });
  }
  const expiresAt = expiryFromSeconds(raw?.expires_in, now);
  return {
    accessToken,
    ...(typeof raw?.refresh_token === 'string' ? { refreshToken: raw.refresh_token } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    ...(typeof raw?.scope === 'string' ? { scope: raw.scope } : {}),
    raw,
  };
}

export interface DefineOAuthConfig extends OAuthConfig {
  provider: ProviderId;
  authorizeUrl: string;
  tokenUrl: string;
  defaultScopes: string[];
  /** How the token request body is encoded. Acuity requires form encoding and
   *  rejects JSON; Square requires JSON. */
  bodyFormat: 'form' | 'json';
  /** Fixed extra parameters on the authorize URL: Google's
   *  `access_type=offline` + `prompt=consent`, without which no refresh token
   *  is ever issued. */
  authorizeParams?: Record<string, string>;
  /** Override for providers whose token response deviates from the standard. */
  parseTokens?: (provider: ProviderId, raw: any, now: number) => OAuthTokens;
  /** Injectable clock, for deterministic expiry assertions in tests. */
  now?: () => number;
}

/** Build a standard authorization-code OAuth client. */
export function defineOAuth(config: DefineOAuthConfig): OAuthClient {
  const now = config.now ?? (() => Date.now());
  const parse = config.parseTokens ?? parseStandardTokens;

  async function post(body: Record<string, string>): Promise<OAuthTokens> {
    const isForm = config.bodyFormat === 'form';
    const { res, text } = await tokenFetch(config.provider, config, config.tokenUrl, {
      method: 'POST',
      headers: {
        'content-type': isForm ? 'application/x-www-form-urlencoded' : 'application/json',
        accept: 'application/json',
      },
      body: isForm ? new URLSearchParams(body).toString() : JSON.stringify(body),
    });

    let parsed: any;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { body: text };
    }

    if (!res.ok) {
      // OAuth2 error bodies are `{ error, error_description }`. The request body
      // is never echoed into the message: it carries the client secret.
      const detail = parsed?.error_description ?? parsed?.message ?? parsed?.error;
      const grantDead = typeof parsed?.error === 'string' && DEAD_GRANT.has(parsed.error);
      throw new UnibookingError({
        provider: config.provider,
        code: grantDead ? 'AUTH' : codeForStatus(res.status),
        message: typeof detail === 'string' ? detail : `token endpoint returned ${res.status}`,
        httpStatus: res.status,
        ...(typeof parsed?.error === 'string' ? { providerCode: parsed.error } : {}),
      });
    }
    return parse(config.provider, parsed, now());
  }

  return {
    provider: config.provider,

    async authorizationUrl(options) {
      const state = options?.state ?? randomUrlSafe(16);
      const scopes = options?.scopes ?? config.defaultScopes;
      const url = new URL(config.authorizeUrl);
      url.searchParams.set('response_type', 'code');
      url.searchParams.set('client_id', config.clientId);
      url.searchParams.set('redirect_uri', config.redirectUri);
      if (scopes.length > 0) url.searchParams.set('scope', scopes.join(' '));
      url.searchParams.set('state', state);
      for (const [k, v] of Object.entries(config.authorizeParams ?? {})) {
        url.searchParams.set(k, v);
      }
      let codeVerifier: string | undefined;
      if (options?.pkce) {
        // RFC 7636: 43-128 unreserved characters. 32 random bytes base64url = 43.
        codeVerifier = randomUrlSafe(32);
        url.searchParams.set('code_challenge', await codeChallengeS256(codeVerifier));
        url.searchParams.set('code_challenge_method', 'S256');
      }
      // Caller params last so they can override anything above.
      for (const [k, v] of Object.entries(options?.params ?? {})) url.searchParams.set(k, v);
      return { url: url.toString(), state, ...(codeVerifier ? { codeVerifier } : {}) };
    },

    exchangeCode(code, options) {
      return post({
        grant_type: 'authorization_code',
        code,
        client_id: config.clientId,
        client_secret: config.clientSecret,
        redirect_uri: config.redirectUri,
        ...(options?.codeVerifier ? { code_verifier: options.codeVerifier } : {}),
      });
    },

    refresh(refreshToken) {
      return post({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: config.clientId,
        client_secret: config.clientSecret,
      });
    },
  };
}

/** Throw a consistent UNSUPPORTED for an operation a provider's OAuth flow does
 *  not have (Setmore has no authorize step; Wix has no user redirect). */
export function unsupportedOAuth(provider: ProviderId, detail: string): never {
  throw new UnibookingError({ provider, code: 'UNSUPPORTED', message: detail });
}

// --- withAutoRefresh --------------------------------------------------------

export interface AutoRefreshConfig<TCreds extends ProviderCredentials> {
  oauth: OAuthClient;
  /** What you loaded from your database. */
  tokens: OAuthTokens;
  /** Called ONLY when a refresh actually happened (here, or for the same grant
   *  in another instance in this process). Persist here. It may be called more
   *  than once with the same tokens (retries, several instances), so make the
   *  write idempotent. */
  onRefresh: (tokens: OAuthTokens) => void | Promise<void>;
  /** Refresh this far ahead of expiry. Default 60_000. */
  skewMs?: number;
  /** Build the adapter's credential object from the current tokens. This is
   *  what varies per provider: Square also needs `locationId`, Google a
   *  `calendarId`. */
  toCreds: (tokens: OAuthTokens) => TCreds;
  /** Injectable clock for tests. */
  now?: () => number;
}

/** Process-wide key for one grant: provider and refresh token, so two
 *  different grants never share anything. */
const grantKey = (provider: ProviderId, refreshToken: string): string =>
  `${provider}\u0000${refreshToken}`;

/**
 * Provider refresh calls in flight in this process. Each entry is removed as
 * soon as its call settles, so a failure is never replayed to a later call.
 */
const refreshesInFlight = new Map<string, Promise<OAuthTokens>>();

/**
 * Successful refreshes no `onRefresh` has accepted yet, keyed by the refresh
 * token they replaced. A rotating provider has already retired that token, so
 * this may be the only working copy in the process: an instance presenting it
 * is handed these tokens instead of spending it again. Entries are removed when
 * an `onRefresh` succeeds for them, and at `until` at the latest.
 */
const unsavedRefreshes = new Map<string, { tokens: OAuthTokens; until: number }>();

/** Refreshed tokens some instance's `onRefresh` has accepted. Weak, so it
 *  holds nothing alive. */
const savedRefreshes = new WeakSet<OAuthTokens>();

/**
 * How long an unsaved refresh is handed on: until its access token expires,
 * and never more than an hour. An hour is the common access-token lifetime
 * (Google, Microsoft) and well past any brief store outage, while it keeps
 * memory bounded by the refreshes that failed to save within the last hour,
 * and keeps a stale copy from being written back long after the tenant may
 * have reconnected. It does not depend on expiry alone because some providers
 * issue access tokens for weeks (Square) or with no expiry at all.
 */
const UNSAVED_MAX_MS = 60 * 60 * 1000;

/** `onRefresh` attempts per call, and the pauses between them. A store write
 *  that fails is usually a transient blip (a dropped pooled connection, a
 *  deadlock or serialization retry) that clears within milliseconds, and the
 *  request is held meanwhile, so the retries are few and short: 200ms at most
 *  before the request fails. The next call tries again anyway. */
const PERSIST_ATTEMPTS = 3;
const PERSIST_BACKOFF_MS = [50, 150];

/**
 * One refresh of `refreshToken`, shared process-wide: an unsaved earlier
 * result for it, else the call already in flight, else a new provider call.
 * `have` is what the caller already holds: a non-rotating provider keys a
 * result by the same refresh token, and handing an instance the very tokens it
 * is refreshing away from would never let it refresh.
 */
function sharedRefresh(
  oauth: OAuthClient,
  refreshToken: string,
  now: () => number,
  have: OAuthTokens,
): Promise<OAuthTokens> {
  const key = grantKey(oauth.provider, refreshToken);
  const at = now();
  for (const [k, entry] of unsavedRefreshes) if (at >= entry.until) unsavedRefreshes.delete(k);
  const kept = unsavedRefreshes.get(key);
  if (kept && kept.tokens !== have) return Promise.resolve(kept.tokens);

  let call = refreshesInFlight.get(key);
  if (!call) {
    call = oauth
      .refresh(refreshToken)
      .then((next) => {
        // Google returns a refresh token only on first consent, so a refresh
        // response that omits one must not erase the token we still need.
        const merged: OAuthTokens = { ...next, ...(next.refreshToken ? {} : { refreshToken }) };
        const expiresAt = merged.expiresAt ? Date.parse(merged.expiresAt) : NaN;
        const cap = now() + UNSAVED_MAX_MS;
        // Recorded before the in-flight entry goes, so no caller in between
        // finds neither and spends the retired token again.
        unsavedRefreshes.set(key, {
          tokens: merged,
          until: Number.isFinite(expiresAt) ? Math.min(expiresAt, cap) : cap,
        });
        return merged;
      })
      .finally(() => {
        refreshesInFlight.delete(key);
      });
    refreshesInFlight.set(key, call);
  }
  return call;
}

/** Record that `tokens`, the refresh that replaced `key`'s token, are saved. */
function markSaved(key: string, tokens: OAuthTokens): void {
  savedRefreshes.add(tokens);
  if (unsavedRefreshes.get(key)?.tokens === tokens) unsavedRefreshes.delete(key);
}

/** `onRefresh`, retried a few times. A `UnibookingError` is the library's own
 *  refusal to write (connectionFor will not resurrect a deleted connection),
 *  which no retry changes, so it fails at once. */
async function persistWithRetry(
  onRefresh: (tokens: OAuthTokens) => void | Promise<void>,
  tokens: OAuthTokens,
): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await onRefresh(tokens);
      return;
    } catch (e) {
      if (attempt >= PERSIST_ATTEMPTS || e instanceof UnibookingError) throw e;
      await new Promise((r) => setTimeout(r, PERSIST_BACKOFF_MS[attempt - 1]));
    }
  }
}

/**
 * Bridge OAuth refresh into the adapter credential system.
 *
 * Returns a `CredsInput` function, so it is resolved fresh before every request
 * and cannot race a mid-request expiry. The library still stores nothing: the
 * `onRefresh` callback is how new tokens reach your database.
 *
 * What is covered, within one process (keyed by provider and refresh token, so
 * two grants never share anything):
 *
 * - Concurrent refreshes of one grant share a single provider call, across
 *   separate `withAutoRefresh` instances too (one per request, as
 *   `connectionFor` builds them). Two parallel requests would otherwise each
 *   spend the refresh token, and a provider that rotates refresh tokens
 *   (Calendly, Microsoft) refuses the second, so the connection looks revoked.
 * - Once that call has succeeded, its tokens are kept until some instance's
 *   `onRefresh` accepts them, for at most an hour and never past the new
 *   access token's expiry. Any instance presenting the same old refresh token
 *   meanwhile (say a client built for the next request from the record your
 *   store still holds) is handed those tokens instead of refreshing again, and
 *   runs its own `onRefresh` with them: so a write that failed in one request
 *   is retried by the next.
 * - `onRefresh` is tried up to 3 times per call, 50ms then 150ms apart, before
 *   the request fails. It fails at once on a `UnibookingError`.
 * - A FAILED provider refresh is never shared with a later call.
 *
 * What is not covered: another process or server, which refreshes on its own;
 * an instance that presents the old refresh token after the new tokens were
 * saved (built from a record loaded before that save), which also refreshes on
 * its own and is refused by a rotating provider; and a refresh nobody managed
 * to save within the hour. Where any of that matters, serialize refreshes
 * yourself, e.g. a row lock around loading the tokens and building the client.
 *
 * Every instance runs its own `onRefresh` with the result. If it keeps
 * throwing, the request fails (it never proceeds on tokens your store did not
 * accept), and the instance keeps the new tokens: its next call retries
 * `onRefresh` with them before handing out any credentials, without refreshing
 * again, unless another instance has saved them meanwhile.
 */
export function withAutoRefresh<TCreds extends ProviderCredentials>(
  config: AutoRefreshConfig<TCreds>,
): CredsInput<TCreds> {
  const skewMs = config.skewMs ?? 60_000;
  const now = config.now ?? (() => Date.now());
  let current = config.tokens;
  /** Refreshed tokens `onRefresh` has not yet accepted, with the grant key of
   *  the refresh token they replaced. */
  let unsaved: { key: string; tokens: OAuthTokens } | undefined;
  let inflight: Promise<OAuthTokens> | undefined;

  async function persist(pending: { key: string; tokens: OAuthTokens }): Promise<OAuthTokens> {
    await persistWithRetry(config.onRefresh, pending.tokens);
    markSaved(pending.key, pending.tokens);
    if (unsaved === pending) unsaved = undefined;
    return pending.tokens;
  }

  async function refreshOnce(refreshToken: string): Promise<OAuthTokens> {
    const next = await sharedRefresh(config.oauth, refreshToken, now, current);
    // Kept whether or not the write below succeeds: a rotating provider has
    // already retired `refreshToken`, so these are the only working copy.
    current = next;
    const pending = { key: grantKey(config.oauth.provider, refreshToken), tokens: next };
    unsaved = pending;
    // Persist BEFORE handing the credentials out. If the write fails the error
    // propagates and the request does not proceed: continuing as though the
    // token were saved is how a refresh token gets lost permanently.
    return persist(pending);
  }

  return async (): Promise<TCreds> => {
    // A refresh whose write failed: save it before anything is handed out,
    // unless another instance already has. Writing it again then could
    // overwrite what that instance's client has stored since.
    if (unsaved && savedRefreshes.has(unsaved.tokens)) unsaved = undefined;
    if (unsaved) {
      const pending = unsaved;
      inflight ??= persist(pending).finally(() => {
        inflight = undefined;
      });
      await inflight;
    }
    const expiresAt = current.expiresAt ? Date.parse(current.expiresAt) : NaN;
    // No expiry means the provider told us nothing. Guessing a lifetime would be
    // worse than its own silence: checkConnection covers the diagnosis.
    const stale = Number.isFinite(expiresAt) && now() >= expiresAt - skewMs;
    if (!stale || !current.refreshToken) return config.toCreds(current);

    // Cleared on settle either way, so a failed refresh is retried by the next
    // call instead of being replayed to every later one.
    inflight ??= refreshOnce(current.refreshToken).finally(() => {
      inflight = undefined;
    });
    return config.toCreds(await inflight);
  };
}
