import { UnibookingError, codeForStatus } from '../errors';
import { tokenFetch, unsupportedOAuth, type OAuthClient, type OAuthTokens } from './core';

/**
 * Wix token exchange. **Partial**, no `authorizationUrl`.
 *
 * Wix's OAuth grant is keyed on an **`instanceId` obtained when the site owner
 * installs your app**, not on redirecting a user to an authorize URL. There is
 * no consent URL for this library to build, so `authorizationUrl` throws rather
 * than inventing one.
 *
 * Wix documents one request for this endpoint ("Create Access Token"):
 * `POST https://www.wixapis.com/oauth2/token` with
 * `{ grant_type: 'client_credentials', client_id, client_secret, instance_id }`.
 * The token lasts four hours and comes with **no refresh token**: a new one is
 * minted the same way. So `exchangeCode(instanceId)` mints a token, and returns
 * the instance id itself as `refreshToken`; `refresh(instanceId)` mints again.
 * Store the tokens as returned and `withAutoRefresh` / `connectionFor` renew
 * them like any other provider's. (A `refreshToken` saved from the legacy
 * custom-authentication flow is not an instance id: run `exchangeCode` with
 * the site's instance id once to replace it.)
 */
export interface WixOAuthConfig {
  /** Wix app id. */
  clientId: string;
  /** Wix app secret. */
  clientSecret: string;
  baseUrl?: string;
  fetch?: typeof fetch;
  /** Injectable clock, so `expiresAt` is deterministic in tests. */
  now?: () => number;
  /** Token-request timeout in ms, response body included. Default 15000. `0`
   *  or `Infinity` disables the timeout. */
  timeoutMs?: number;
}

const NO_AUTHORIZE =
  'Wix has no user-redirect authorize step: your app is installed from the Wix App Market, ' +
  'and the install delivers an instanceId to your redirect endpoint. ' +
  'Pass that instanceId to exchangeCode().';

/** Wix's documented access-token lifetime, used when a response omits
 *  `expires_in`: without an expiry the token would never be renewed. */
const WIX_TOKEN_SECONDS = 4 * 60 * 60;

export function wixOAuth(config: WixOAuthConfig): OAuthClient {
  const base = (config.baseUrl ?? 'https://www.wixapis.com').replace(/\/$/, '');

  /** Mint an access token for one app instance (client_credentials). */
  async function mint(instanceId: string): Promise<OAuthTokens> {
    const { res, text } = await tokenFetch('wix', config, `${base}/oauth2/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        grant_type: 'client_credentials',
        client_id: config.clientId,
        client_secret: config.clientSecret,
        instance_id: instanceId,
      }),
    });
    let parsed: any;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = { body: text };
    }
    if (!res.ok) {
      const detail = parsed?.message ?? parsed?.error_description ?? parsed?.error;
      throw new UnibookingError({
        provider: 'wix',
        code: codeForStatus(res.status),
        message: typeof detail === 'string' ? detail : `token endpoint returned ${res.status}`,
        httpStatus: res.status,
      });
    }
    const accessToken = parsed?.access_token;
    if (typeof accessToken !== 'string' || accessToken === '') {
      throw new UnibookingError({
        provider: 'wix',
        code: 'UPSTREAM',
        message: 'token response contained no access_token',
      });
    }
    const given = Number(parsed?.expires_in);
    const expiresIn = Number.isFinite(given) && given > 0 ? given : WIX_TOKEN_SECONDS;
    return {
      accessToken,
      // Wix issues no refresh token; the instance id is what mints the next one.
      refreshToken: instanceId,
      expiresAt: new Date((config.now ?? Date.now)() + expiresIn * 1000).toISOString(),
      raw: parsed,
    };
  }

  return {
    provider: 'wix',

    // `async` matters: the interface promises a Promise, so throwing
    // synchronously would escape a caller's .catch() and crash the request.
    authorizationUrl: async () => unsupportedOAuth('wix', `authorizationUrl: ${NO_AUTHORIZE}`),

    /** `code` is the **instanceId** delivered by the app install. The returned
     *  `refreshToken` is that instance id. */
    exchangeCode(code) {
      return mint(code);
    },

    /** `refreshToken` is the instance id `exchangeCode` returned as one. */
    refresh(refreshToken) {
      return mint(refreshToken);
    },
  };
}
