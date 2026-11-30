import type { ProviderId } from './types';

/**
 * Normalized failure taxonomy. Every adapter throws `UnibookingError` (never a
 * raw provider exception) so consumers branch on `code` without learning each
 * vendor's error format.
 */
export type ErrorCode =
  | 'AUTH' // 401: missing/invalid/expired credentials
  | 'FORBIDDEN' // 403: authenticated but not allowed / missing scope
  | 'NOT_FOUND' // 404/410: booking or resource does not exist
  | 'CONFLICT' // 409/412: slot already taken / duplicate / version (ETag) conflict
  | 'RATE_LIMIT' // 429 (and 425 Too Early): throttled; see retryAfterMs
  | 'INVALID_INPUT' // 400/422 and any other 4xx: the request was malformed or rejected
  | 'UNSUPPORTED' // capability not offered by this provider (or HTTP 501)
  | 'UPSTREAM' // 5xx or an unexpected/unparseable provider response
  | 'NETWORK' // the request never completed (DNS, connection, fetch threw)
  | 'TIMEOUT'; // aborted after ClientOptions.timeoutMs, or HTTP 408

export interface UnibookingErrorInit {
  provider: ProviderId;
  code: ErrorCode;
  message: string;
  /** HTTP status, when the failure came from an HTTP response. */
  httpStatus?: number;
  /** The provider's own error code/string, for debugging. */
  providerCode?: string;
  /** Populated from `Retry-After` on 429 responses. */
  retryAfterMs?: number;
  /** Provider request/correlation id, when exposed via response headers. */
  requestId?: string;
  cause?: unknown;
}

export class UnibookingError extends Error {
  readonly provider: ProviderId;
  readonly code: ErrorCode;
  readonly httpStatus?: number;
  readonly providerCode?: string;
  readonly retryAfterMs?: number;
  readonly requestId?: string;

  constructor(init: UnibookingErrorInit) {
    super(
      `[${init.provider}] ${init.code}: ${init.message}`,
      init.cause !== undefined ? { cause: init.cause } : undefined,
    );
    this.name = 'UnibookingError';
    this.provider = init.provider;
    this.code = init.code;
    if (init.httpStatus !== undefined) this.httpStatus = init.httpStatus;
    if (init.providerCode !== undefined) this.providerCode = init.providerCode;
    if (init.retryAfterMs !== undefined) this.retryAfterMs = init.retryAfterMs;
    if (init.requestId !== undefined) this.requestId = init.requestId;
  }
}

export function isUnibookingError(e: unknown): e is UnibookingError {
  return e instanceof UnibookingError;
}

/** Map an HTTP status to a canonical error code. Single source of truth so
 *  every adapter maps failures identically. */
export function codeForStatus(status: number): ErrorCode {
  switch (status) {
    case 400:
    case 422:
      return 'INVALID_INPUT';
    case 401:
      return 'AUTH';
    case 403:
      return 'FORBIDDEN';
    case 404:
    case 410:
      return 'NOT_FOUND';
    // 412 Precondition Failed: a CalDAV If-Match (lost-update) or If-None-Match:*
    // (create-collision) guard fired. It's a version conflict, and mapping it to
    // CONFLICT (not the retryable UPSTREAM) keeps withRetry from re-running the
    // write and clobbering the concurrent edit the ETag was protecting.
    case 409:
    case 412:
      return 'CONFLICT';
    case 429:
      return 'RATE_LIMIT';
    // 408 Request Timeout: the server gave up waiting for the request, so it
    // was never acted on and a retry may succeed.
    case 408:
      return 'TIMEOUT';
    // 425 Too Early (RFC 8470): the server refused to process a request that
    // might be replayed and asks for it again later. Like 429 it is "not now,
    // nothing done", not a server fault, so it is the retryable RATE_LIMIT
    // rather than UPSTREAM.
    case 425:
      return 'RATE_LIMIT';
    // 501 Not Implemented: the provider does not offer this at all, and asking
    // again will not change that.
    case 501:
      return 'UNSUPPORTED';
    default:
      // Any other 4xx is a request the provider refused as sent (402, 405, 413,
      // 415, ...): re-sending it unchanged cannot succeed, so it must not reach
      // the retryable UPSTREAM.
      if (status >= 400 && status < 500) return 'INVALID_INPUT';
      // The rest of 5xx, and any other non-OK status.
      return 'UPSTREAM';
  }
}

/** Codes for which a retry might succeed (used by `withRetry`). */
export function isRetryable(code: ErrorCode): boolean {
  return code === 'RATE_LIMIT' || code === 'UPSTREAM' || code === 'NETWORK' || code === 'TIMEOUT';
}
