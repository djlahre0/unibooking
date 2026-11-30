/**
 * The fetch the demo's SERVER uses when it calls a provider on a visitor's
 * behalf: SERVER ONLY.
 *
 * The routes pin the first request to a provider host (`assertSafeBaseUrl`,
 * `assertSafeCalendarUrl`), but a plain fetch then follows any redirect the
 * provider answers with, to any host, and Node re-sends every header except
 * `Authorization` and `Cookie`. Several providers carry credentials in other
 * headers or in the query string, so one open redirect on a provider host
 * would hand a visitor's secret to a third party, or point this server at an
 * internal address.
 *
 * So redirects are followed by hand, and only to the same origin (same scheme,
 * host and port), or to a host the caller explicitly allows. Anything else
 * fails before a byte is sent to the new host.
 */

const REDIRECT = new Set([301, 302, 303, 307, 308]);
const MAX_HOPS = 5;

/** A provider redirect this server would not follow. Named so the route can
 *  tell it from a network failure: retrying cannot change the answer. */
export class RedirectRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RedirectRefusedError';
  }
}

export function redirectGuardedFetch(
  base?: typeof fetch,
  alsoAllow: (target: URL) => boolean = () => false,
): typeof fetch {
  return async (input, init = {}) => {
    // Read the global at call time, not at construction, so a test (or a
    // runtime) that swaps `fetch` later is honoured.
    const doFetch = base ?? globalThis.fetch;
    let url = new URL(input instanceof Request ? input.url : String(input));
    let request: RequestInit = { ...init, redirect: 'manual' };

    for (let hop = 0; ; hop++) {
      const res = await doFetch(url.toString(), request);
      const location = res.headers.get('location');
      if (!REDIRECT.has(res.status) || location === null) return res;

      // The body of a redirect response is never used: release it whatever
      // happens next, so a refused hop does not hold its connection.
      await res.body?.cancel().catch(() => {});
      if (hop >= MAX_HOPS) {
        throw new RedirectRefusedError(
          `too many redirects (more than ${MAX_HOPS}) from ${url.origin}`,
        );
      }
      const next = new URL(location, url);
      if (next.origin !== url.origin && !alsoAllow(next)) {
        throw new RedirectRefusedError(
          `refusing to follow a redirect from ${url.origin} to ${next.origin}: ` +
            'credentials are only sent to the provider host that was asked for',
        );
      }

      // 303, and 301/302 after a POST, switch to a bodiless GET (as browsers
      // do); 307 and 308 repeat the request exactly.
      const method = (request.method ?? 'GET').toUpperCase();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        const { body: _dropped, ...rest } = request;
        void _dropped;
        request = { ...rest, method: 'GET' };
      }
      url = next;
    }
  };
}

/** iCloud serves each account's calendars from a partition host
 *  (`p42-caldav.icloud.com`), so a redirect between iCloud hosts is expected. */
export function isICloudHost(target: URL): boolean {
  const host = target.hostname.toLowerCase();
  return (
    target.protocol === 'https:' &&
    target.port === '' &&
    (host === 'icloud.com' || host.endsWith('.icloud.com'))
  );
}

/** The fetch for a server-side client of `provider`. */
export function serverFetchFor(provider: string): typeof fetch {
  return redirectGuardedFetch(undefined, provider === 'apple' ? isICloudHost : undefined);
}
