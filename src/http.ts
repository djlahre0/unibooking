import type { ClientOptions, CredsInput, ProviderId } from './types';
import { UnibookingError, codeForStatus, type ErrorCode } from './errors';

export type QueryValue = string | number | boolean | undefined | null;

export interface HttpRequest {
  method?: string;
  /** Appended to the configured base URL. */
  path: string;
  query?: Record<string, QueryValue>;
  headers?: Record<string, string>;
  /** Serialized as JSON unless it is a string/URLSearchParams/undefined. */
  body?: unknown;
  /** How to read the response body. Default `'json'`. */
  parse?: 'json' | 'text' | 'none';
  /** Observe response metadata (status, headers, final URL) before the body is
   *  parsed, e.g. to capture an `ETag` for CalDAV optimistic concurrency, or to
   *  resolve the relative hrefs of a WebDAV multistatus. `url` is the response
   *  URL after any redirects, or the requested URL when the runtime reports none.
   *  Called for both success and error responses. */
  onResponse?: (meta: { status: number; headers: Headers; url: string }) => void;
}

/** Given resolved credentials, produce the auth to apply to a request. May be
 *  async: some providers sign each request (e.g. a per-request HMAC token). */
export type AuthResult = {
  headers?: Record<string, string>;
  query?: Record<string, string>;
};
export type AuthFn<TCreds> = (creds: TCreds) => AuthResult | Promise<AuthResult>;

export interface HttpConfig<TCreds> {
  provider: ProviderId;
  baseUrl: string;
  creds: CredsInput<TCreds>;
  auth: AuthFn<TCreds>;
  options?: ClientOptions | undefined;
  /** Response header carrying a request/correlation id, if the provider sets one. */
  requestIdHeader?: string;
  /** Allow an absolute request `path` on a host other than `baseUrl`'s. Off by
   *  default: every request carries the credentials, so an absolute URL that
   *  reached a path from caller input (an Outlook `pageToken` is a full Graph
   *  URL) would otherwise hand the bearer token to whatever host it names.
   *  CalDAV needs it, because iCloud serves a calendar home from a partition
   *  host (`p57-caldav.icloud.com`) that discovery only learns at runtime. */
  allowCrossOrigin?: boolean;
  /** Pull a provider-specific error code/message out of a parsed error body.
   *
   *  May also return a canonical `code` to OVERRIDE the one the HTTP status
   *  would imply, for the cases where a provider's status is actively
   *  misleading. Omit it to keep the status-derived default. */
  parseError?: (
    status: number,
    body: unknown,
  ) => { providerCode?: string; message?: string; code?: ErrorCode };
}

/**
 * A per-provider HTTP context. Adapter methods `resolve()` credentials once at
 * the top of the call (which runs the refresh function, if any) and pass the
 * resolved creds into every `request()`, so auth and routing fields
 * (locationId, calendarId, siteId, …) come from a single, consistent snapshot.
 */
export interface HttpContext<TCreds> {
  resolve(): Promise<TCreds>;
  request<T = any>(creds: TCreds, req: HttpRequest): Promise<T>;
}

const COMMON_REQUEST_ID_HEADERS = [
  'x-request-id',
  'request-id',
  'x-ms-request-id',
  'client-request-id',
  'x-amzn-requestid',
];

async function resolveCreds<T>(creds: CredsInput<T>): Promise<T> {
  return typeof creds === 'function' ? await (creds as () => T | Promise<T>)() : creds;
}

function buildUrl(
  baseUrl: string,
  path: string,
  query: Record<string, QueryValue> | undefined,
  authQuery: Record<string, string> | undefined,
): string {
  const base = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/';
  // A leading slash on `path` would drop base subpaths, so strip it.
  const url = new URL(path.replace(/^\//, ''), base);
  const apply = (obj: Record<string, QueryValue> | undefined) => {
    if (!obj) return;
    for (const [k, v] of Object.entries(obj)) {
      if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
    }
  };
  apply(query);
  apply(authQuery);
  return url.toString();
}

/** Refuse a `path` that resolves off the base URL's host. Paths are relative
 *  by construction everywhere except where an adapter follows a URL it was
 *  handed, and that URL may have come from a caller (see
 *  `HttpConfig.allowCrossOrigin`). */
function assertSameOrigin(provider: ProviderId, baseUrl: string, path: string): void {
  const base = new URL(baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
  const target = new URL(path.replace(/^\//, ''), base);
  if (target.origin === base.origin) return;
  throw new UnibookingError({
    provider,
    code: 'INVALID_INPUT',
    message: `refusing to send credentials to ${target.origin}; requests stay on ${base.origin}`,
  });
}

/** `.` and `..`, and the percent-encoded spellings the URL parser reads the
 *  same way (`%2e`, `.%2E`, `%2e%2e`, …). */
const DOT_SEGMENT_RE = /^(?:\.|%2e){1,2}$/i;

/** Refuse a relative `path` that has a dot segment. Adapters build paths by
 *  interpolating ids (`calendars/${calId}/events/${encodeURIComponent(id)}`),
 *  and `encodeURIComponent('..')` is still `..`: the URL parser resolves it
 *  away, so `cancelBooking('..')` would DELETE the parent collection. An
 *  absolute URL is one the adapter was handed whole rather than built from an
 *  id (see `HttpConfig.allowCrossOrigin`), and is left to `assertSameOrigin`. */
function assertNoDotSegments(provider: ProviderId, method: string, path: string): void {
  if (/^https?:\/\//i.test(path)) return;
  // As the URL parser reads it: leading and trailing C0 controls and spaces
  // are trimmed (so `'events/.. '` ends in `..`), tabs and newlines are
  // dropped, the path ends at the first `?` or `#`, and `\` separates
  // segments like `/`.
  const pathOnly =
    trimC0AndSpace(path)
      .replace(/[\t\n\r]/g, '')
      .split(/[?#]/, 1)[0] ?? '';
  if (!pathOnly.split(/[\\/]/).some((segment) => DOT_SEGMENT_RE.test(segment))) return;
  throw new UnibookingError({
    provider,
    code: 'INVALID_INPUT',
    message: `refusing a request path with a '.' or '..' segment, which would address a different resource: ${method} ${pathOnly}`,
  });
}

/** The WHATWG URL parser's first step: strip leading and trailing C0 controls
 *  (U+0000-U+001F) and spaces from the whole input. */
function trimC0AndSpace(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && s.charCodeAt(start) <= 0x20) start++;
  while (end > start && s.charCodeAt(end - 1) <= 0x20) end--;
  return s.slice(start, end);
}

/** Let go of a body that will not be read. Left alone, undici keeps the
 *  connection busy until the response is garbage-collected. Best effort:
 *  failing to release it is no reason to fail a request that succeeded, and
 *  it is not awaited, so a stream that never acknowledges cannot hold it. */
function discardBody(res: Response): void {
  try {
    res.body?.cancel().catch(() => undefined);
  } catch {
    /* nothing to release */
  }
}

/** The longest delay `setTimeout` takes. A larger one (and `Infinity`, and
 *  `NaN`) overflows its 32-bit counter and fires after 1ms instead. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** Abort `controller` after `timeoutMs`. Returns the timer, to clear once the
 *  whole exchange is over, body included. `0`, a negative number, `NaN` and
 *  `Infinity` mean no timeout: no timer is created and `undefined` comes back,
 *  which `clearTimeout` accepts. */
export function armTimeout(
  controller: AbortController,
  timeoutMs: number,
): ReturnType<typeof setTimeout> | undefined {
  if (!(timeoutMs > 0) || timeoutMs === Infinity) return undefined;
  return setTimeout(() => controller.abort(), Math.min(timeoutMs, MAX_TIMER_MS));
}

/** `res.text()`, given up on when `signal` aborts. A real fetch already fails
 *  the body read when its signal aborts; this covers an injected fetch, or a
 *  body on a stream the signal never reaches, which would otherwise be awaited
 *  for ever. */
export function readText(res: Response, signal: AbortSignal): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    res
      .text()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', onAbort));
  });
}

function parseRetryAfter(header: string | null, now: () => Date): number | undefined {
  if (!header) return undefined;
  const secs = Number(header);
  if (!Number.isNaN(secs)) return Math.max(0, secs * 1000);
  const when = Date.parse(header);
  if (Number.isNaN(when)) return undefined;
  return Math.max(0, when - now().getTime());
}

function readRequestId(headers: Headers, configured: string | undefined): string | undefined {
  if (configured) {
    const v = headers.get(configured);
    if (v) return v;
  }
  for (const h of COMMON_REQUEST_ID_HEADERS) {
    const v = headers.get(h);
    if (v) return v;
  }
  return undefined;
}

function truncate(s: string, max = 500): string {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

export function createHttp<TCreds>(config: HttpConfig<TCreds>): HttpContext<TCreds> {
  const doFetch = config.options?.fetch ?? globalThis.fetch;
  const timeoutMs = config.options?.timeoutMs ?? 15_000;
  const now = config.options?.now ?? (() => new Date());

  if (typeof doFetch !== 'function') {
    throw new UnibookingError({
      provider: config.provider,
      code: 'INVALID_INPUT',
      message:
        'No fetch implementation available. Use Node >= 20, or pass options.fetch explicitly.',
    });
  }

  async function request<T = any>(creds: TCreds, req: HttpRequest): Promise<T> {
    // Checked before auth is even computed, so no credential is built for a
    // request that is refused.
    if (!config.allowCrossOrigin) assertSameOrigin(config.provider, config.baseUrl, req.path);
    assertNoDotSegments(config.provider, req.method ?? 'GET', req.path);
    const authed = await config.auth(creds);
    const url = buildUrl(config.baseUrl, req.path, req.query, authed.query);

    const headers: Record<string, string> = { accept: 'application/json' };
    Object.assign(headers, authed.headers ?? {});
    let body: BodyInit | undefined;
    if (req.body !== undefined) {
      if (typeof req.body === 'string' || req.body instanceof URLSearchParams) {
        body = req.body;
      } else {
        body = JSON.stringify(req.body);
        headers['content-type'] = 'application/json';
      }
    }
    Object.assign(headers, req.headers ?? {});

    const controller = new AbortController();
    const timer = armTimeout(controller, timeoutMs);
    const failed = (cause: unknown, aborted: boolean): UnibookingError =>
      new UnibookingError({
        provider: config.provider,
        code: aborted ? 'TIMEOUT' : 'NETWORK',
        message: aborted
          ? `request timed out after ${timeoutMs}ms: ${req.method ?? 'GET'} ${req.path}`
          : `network error: ${req.method ?? 'GET'} ${req.path}`,
        cause,
      });

    // The timer stays armed until the body has been read: `fetch` resolves on
    // the response headers, and a body that then stalls would otherwise be
    // awaited with no timeout at all.
    try {
      let res: Response;
      try {
        res = await doFetch(url, {
          method: req.method ?? 'GET',
          headers,
          ...(body !== undefined ? { body } : {}),
          signal: controller.signal,
        });
      } catch (cause) {
        throw failed(cause, cause instanceof Error && cause.name === 'AbortError');
      }

      const requestId = readRequestId(res.headers, config.requestIdHeader);
      req.onResponse?.({ status: res.status, headers: res.headers, url: res.url || url });

      if (!res.ok) {
        // The status is the error. A body that cannot be read costs only the detail.
        const rawText = await readText(res, controller.signal).catch(() => '');
        let parsedBody: unknown = rawText;
        try {
          parsedBody = rawText ? JSON.parse(rawText) : undefined;
        } catch {
          /* leave as text */
        }
        const extra = config.parseError?.(res.status, parsedBody);
        const retryAfterMs =
          res.status === 429 ? parseRetryAfter(res.headers.get('retry-after'), now) : undefined;
        throw new UnibookingError({
          provider: config.provider,
          code: extra?.code ?? codeForStatus(res.status),
          message: extra?.message ?? `HTTP ${res.status}: ${truncate(rawText)}`,
          httpStatus: res.status,
          ...(extra?.providerCode !== undefined ? { providerCode: extra.providerCode } : {}),
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          ...(requestId !== undefined ? { requestId } : {}),
        });
      }

      const mode = req.parse ?? 'json';
      if (mode === 'none' || res.status === 204) {
        discardBody(res);
        return undefined as T;
      }
      let text: string;
      try {
        text = await readText(res, controller.signal);
      } catch (cause) {
        // Only the timer aborts this signal, so an aborted read is a timeout;
        // anything else is the connection failing mid-body.
        throw failed(cause, controller.signal.aborted);
      }
      if (mode === 'text') return text as T;
      if (!text) return undefined as T;
      try {
        return JSON.parse(text) as T;
      } catch (cause) {
        throw new UnibookingError({
          provider: config.provider,
          code: 'UPSTREAM',
          message: `expected JSON but got: ${truncate(text)}`,
          httpStatus: res.status,
          ...(requestId !== undefined ? { requestId } : {}),
          cause,
        });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    resolve: () => resolveCreds(config.creds),
    request,
  };
}
