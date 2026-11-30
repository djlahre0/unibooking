import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  Booking,
  BookingClient,
  Calendar,
  Capabilities,
  CustomerRecord,
  ProviderId,
  Service,
  Staff,
} from '../src/types';
import { UnibookingError, codeForStatus, isRetryable, type ErrorCode } from '../src/errors';
import { withRetry } from '../src/retry';
import { createHttp } from '../src/http';
import { addMinutes, endFromDuration } from '../src/time';
import { defineAdapter } from '../src/adapter-kit';
import { matchCredentialSet } from '../src/credentials';
import { withAutoRefresh, type OAuthClient, type OAuthTokens } from '../src/oauth/core';
import { wixOAuth } from '../src/oauth/wix';
import { connectionFor, type ConnectionRecord, type ConnectionStore } from '../src/connections';
import { google } from '../src/adapters/google';

/**
 * Regression tests for the second batch of core-runtime defects from the
 * 2026-11-30 audit. Each asserts the corrected behaviour.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

const CAPS: Capabilities = {
  availability: false,
  staff: false,
  services: false,
  webhooks: false,
  idempotency: false,
  customers: false,
  customerDirectory: false,
  customerWrite: false,
  customerDelete: false,
  serviceCatalog: false,
  staffDirectory: false,
  serviceCatalogWrite: false,
  staffDirectoryWrite: false,
  staffDeactivate: false,
  staffDelete: false,
  serviceDelete: false,
  staffServiceAssignmentWrite: false,
  calendarList: false,
  calendarWrite: false,
  staffServiceAssignment: false,
  serviceCategories: false,
  businessHours: false,
  classCatalog: false,
  classEnrollment: false,
  classWaitlist: false,
  changeFeed: false,
  changeNotifications: false,
  versionedWrites: false,
};

const RANGE = { start: '2026-07-20T00:00:00Z', end: '2026-07-20T01:00:00Z' };

function fakeBooking(id: string): Booking {
  return { id, provider: 'square', title: 't', range: RANGE, status: 'confirmed', raw: {} };
}

function fakeClient(overrides: Partial<BookingClient>): BookingClient {
  return {
    id: 'square',
    capabilities: CAPS,
    createBooking: async () => fakeBooking('new'),
    getBooking: async (id) => fakeBooking(id),
    updateBooking: async (id) => fakeBooking(id),
    cancelBooking: async () => {},
    listBookings: async () => ({ bookings: [] }),
    searchAvailability: async () => [],
    checkConnection: async () => ({ ok: true, raw: {} }),
    ...overrides,
  };
}

const failure = (code: ErrorCode, extra: { retryAfterMs?: number } = {}): UnibookingError =>
  new UnibookingError({ provider: 'square', code, message: `simulated ${code}`, ...extra });

/** Throws each error in turn, then resolves. */
function sequence<T>(errors: UnibookingError[], value: T) {
  const state = { calls: 0 };
  const run = async (): Promise<T> => {
    const err = errors[state.calls];
    state.calls += 1;
    if (err) throw err;
    return value;
  };
  return { state, run };
}

const NO_WAIT = { sleep: async () => {} };
const JSON_HEADERS = { 'content-type': 'application/json' };
const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { ...JSON_HEADERS, ...headers } });

/** What `p` did: its value, or the error it threw. */
const outcome = (p: Promise<unknown>): Promise<any> =>
  p.then(
    (value) => ({ resolved: value }),
    (err: unknown) => err,
  );

/** A google client whose every request answers `status`, counting requests. */
function googleAnswering(status: number, headers: Record<string, string> = {}) {
  const calls = { n: 0 };
  const fetchImpl: typeof fetch = async () => {
    calls.n += 1;
    return json(status, { error: { message: `status ${status}` } }, headers);
  };
  const client = google({ accessToken: 't', calendarId: 'work' }, { fetch: fetchImpl });
  return { client, calls };
}

// --- 1. codeForStatus: unmapped statuses are not all UPSTREAM ---------------

describe('codeForStatus: statuses with no explicit mapping', () => {
  it.each<[number, ErrorCode]>([
    [408, 'TIMEOUT'],
    [425, 'RATE_LIMIT'],
    [501, 'UNSUPPORTED'],
  ])('%i -> %s', (status, code) => {
    expect(codeForStatus(status)).toBe(code);
  });

  it.each([
    402, 405, 406, 407, 411, 413, 414, 415, 416, 417, 418, 421, 423, 424, 426, 428, 431, 451, 499,
  ])('%i -> INVALID_INPUT, which is not retried', (status) => {
    expect(codeForStatus(status)).toBe('INVALID_INPUT');
    expect(isRetryable(codeForStatus(status))).toBe(false);
  });

  it.each([500, 502, 503, 504, 505, 507, 511, 599])('%i -> UPSTREAM', (status) => {
    expect(codeForStatus(status)).toBe('UPSTREAM');
  });

  it('keeps the explicit mappings', () => {
    expect([400, 401, 403, 404, 409, 410, 412, 422, 429].map((s) => [s, codeForStatus(s)])).toEqual(
      [
        [400, 'INVALID_INPUT'],
        [401, 'AUTH'],
        [403, 'FORBIDDEN'],
        [404, 'NOT_FOUND'],
        [409, 'CONFLICT'],
        [410, 'NOT_FOUND'],
        [412, 'CONFLICT'],
        [422, 'INVALID_INPUT'],
        [429, 'RATE_LIMIT'],
      ],
    );
  });

  it('still reads a non-4xx/5xx failure status as UPSTREAM', () => {
    expect(codeForStatus(300)).toBe('UPSTREAM');
    expect(codeForStatus(304)).toBe('UPSTREAM');
  });

  it('retries 408 and 425, and nothing else that is new', () => {
    expect(isRetryable(codeForStatus(408))).toBe(true);
    expect(isRetryable(codeForStatus(425))).toBe(true);
    expect(isRetryable(codeForStatus(501))).toBe(false);
  });

  it.each<[number, ErrorCode]>([
    [405, 'INVALID_INPUT'],
    [413, 'INVALID_INPUT'],
    [415, 'INVALID_INPUT'],
    [501, 'UNSUPPORTED'],
  ])('withRetry sends a request that got %i once (%s)', async (status, code) => {
    const { client, calls } = googleAnswering(status);
    const err = await outcome(withRetry(client, NO_WAIT).getBooking('E1'));
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err).toMatchObject({ code, httpStatus: status });
    expect(calls.n).toBe(1);
  });

  it.each<[number, ErrorCode]>([
    [408, 'TIMEOUT'],
    [425, 'RATE_LIMIT'],
    [503, 'UPSTREAM'],
  ])('withRetry still retries %i (%s)', async (status, code) => {
    const { client, calls } = googleAnswering(status);
    const err = await outcome(withRetry(client, NO_WAIT).getBooking('E1'));
    expect(err).toMatchObject({ code, httpStatus: status });
    expect(calls.n).toBe(4);
  });
});

// --- 2. withRetry: a cancel that succeeded before its response was lost -----

describe('withRetry: cancelBooking after a lost response', () => {
  it.each<ErrorCode>(['TIMEOUT', 'NETWORK', 'UPSTREAM'])(
    'treats NOT_FOUND after a %s as the cancel having happened',
    async (first) => {
      const { state, run } = sequence([failure(first), failure('NOT_FOUND')], undefined);
      const wrapped = withRetry(fakeClient({ cancelBooking: run }), NO_WAIT);
      await expect(wrapped.cancelBooking('B1')).resolves.toBeUndefined();
      expect(state.calls).toBe(2);
    },
  );

  it('treats NOT_FOUND as success after several lost responses', async () => {
    const { state, run } = sequence(
      [failure('TIMEOUT'), failure('NETWORK'), failure('NOT_FOUND')],
      undefined,
    );
    const wrapped = withRetry(fakeClient({ cancelBooking: run }), NO_WAIT);
    await expect(wrapped.cancelBooking('B1')).resolves.toBeUndefined();
    expect(state.calls).toBe(3);
  });

  it('still reports NOT_FOUND when the very first attempt says so', async () => {
    const { state, run } = sequence([failure('NOT_FOUND')], undefined);
    const wrapped = withRetry(fakeClient({ cancelBooking: run }), NO_WAIT);
    await expect(wrapped.cancelBooking('B1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(state.calls).toBe(1);
  });

  it('still reports NOT_FOUND after a throttled attempt, which the provider never applied', async () => {
    const { state, run } = sequence([failure('RATE_LIMIT'), failure('NOT_FOUND')], undefined);
    const wrapped = withRetry(fakeClient({ cancelBooking: run }), NO_WAIT);
    await expect(wrapped.cancelBooking('B1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(state.calls).toBe(2);
  });

  it('still reports any other error after a lost response', async () => {
    const { run } = sequence([failure('TIMEOUT'), failure('FORBIDDEN')], undefined);
    const wrapped = withRetry(fakeClient({ cancelBooking: run }), NO_WAIT);
    await expect(wrapped.cancelBooking('B1')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('does not extend the rule to reads: getBooking NOT_FOUND after a TIMEOUT is NOT_FOUND', async () => {
    const { run } = sequence([failure('TIMEOUT'), failure('NOT_FOUND')], fakeBooking('B1'));
    const wrapped = withRetry(fakeClient({ getBooking: run }), NO_WAIT);
    await expect(wrapped.getBooking('B1')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('works through a real adapter: a DELETE whose 204 was lost, then 404', async () => {
    const methods: string[] = [];
    let n = 0;
    const fetchImpl: typeof fetch = async (_url, init) => {
      methods.push(init?.method ?? 'GET');
      n += 1;
      if (n === 1) throw new TypeError('socket hang up');
      return json(404, { error: { message: 'Not Found' } });
    };
    const client = withRetry(google({ accessToken: 't' }, { fetch: fetchImpl }), NO_WAIT);
    await expect(client.cancelBooking('E1')).resolves.toBeUndefined();
    expect(methods).toEqual(['DELETE', 'DELETE']);
  });
});

// --- 6. withRetry: a Retry-After longer than maxDelayMs ---------------------

describe('withRetry: a Retry-After beyond maxDelayMs', () => {
  it('stops and throws the RATE_LIMIT error, retryAfterMs intact, instead of retrying early', async () => {
    const sleep = vi.fn(async () => {});
    const { state, run } = sequence(
      [failure('RATE_LIMIT', { retryAfterMs: 60_000 })],
      fakeBooking('B1'),
    );
    const wrapped = withRetry(fakeClient({ getBooking: run }), { sleep, maxDelayMs: 10_000 });
    const err = await outcome(wrapped.getBooking('B1'));
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err).toMatchObject({ code: 'RATE_LIMIT', retryAfterMs: 60_000 });
    expect(sleep).not.toHaveBeenCalled();
    expect(state.calls).toBe(1);
  });

  it('still waits out a Retry-After within maxDelayMs, the boundary included', async () => {
    for (const retryAfterMs of [5_000, 10_000]) {
      const sleep = vi.fn(async () => {});
      const { state, run } = sequence([failure('RATE_LIMIT', { retryAfterMs })], fakeBooking('B1'));
      const wrapped = withRetry(fakeClient({ getBooking: run }), { sleep, maxDelayMs: 10_000 });
      await expect(wrapped.getBooking('B1')).resolves.toMatchObject({ id: 'B1' });
      expect(sleep).toHaveBeenCalledWith(retryAfterMs);
      expect(state.calls).toBe(2);
    }
  });

  it('sends a 429 with Retry-After: 60 once under the default 10s ceiling', async () => {
    const { client, calls } = googleAnswering(429, { 'retry-after': '60' });
    const sleep = vi.fn(async () => {});
    const err = await outcome(withRetry(client, { sleep }).getBooking('E1'));
    expect(err).toMatchObject({ code: 'RATE_LIMIT', httpStatus: 429, retryAfterMs: 60_000 });
    expect(calls.n).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });
});

// --- 3 + 4. withAutoRefresh -------------------------------------------------

const FIXED = Date.parse('2026-08-08T12:00:00Z');
const inAnHour = new Date(FIXED + 3_600_000).toISOString();
const expired = (refreshToken: string): OAuthTokens => ({
  accessToken: 'old',
  refreshToken,
  expiresAt: new Date(FIXED).toISOString(),
  raw: {},
});

/** A token endpoint that holds every refresh until `release()`. */
function gatedRefresh(provider: ProviderId, next: (refreshToken: string) => OAuthTokens) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const refresh = vi.fn(async (refreshToken: string): Promise<OAuthTokens> => {
    await gate;
    return next(refreshToken);
  });
  const oauth = { provider, refresh } as unknown as OAuthClient;
  return { oauth, refresh, release: () => release() };
}

describe('withAutoRefresh: one in-flight refresh per grant across instances', () => {
  it('shares the provider call between two instances for the same grant', async () => {
    const { oauth, refresh, release } = gatedRefresh('calendly', () => ({
      accessToken: 'new-at',
      refreshToken: 'share-rt-2',
      expiresAt: inAnHour,
      raw: {},
    }));
    const saved: OAuthTokens[][] = [[], []];
    const make = (i: 0 | 1) =>
      withAutoRefresh({
        oauth,
        tokens: expired('share-rt-1'),
        onRefresh: (t) => {
          saved[i]!.push(t);
        },
        toCreds: (t) => ({ token: t.accessToken }),
        now: () => FIXED,
      }) as () => Promise<{ token: string }>;
    const a = make(0);
    const b = make(1);

    const pending = Promise.all([a(), b()]);
    release();
    expect(await pending).toEqual([{ token: 'new-at' }, { token: 'new-at' }]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith('share-rt-1');
    // Each instance still persists through its own callback.
    expect(saved.map((s) => s.map((t) => t.refreshToken))).toEqual([
      ['share-rt-2'],
      ['share-rt-2'],
    ]);
  });

  it('never shares between two different refresh tokens', async () => {
    const { oauth, refresh, release } = gatedRefresh('calendly', (rt) => ({
      accessToken: `at-for-${rt}`,
      expiresAt: inAnHour,
      raw: {},
    }));
    const make = (rt: string) =>
      withAutoRefresh({
        oauth,
        tokens: expired(rt),
        onRefresh: () => {},
        toCreds: (t) => ({ token: t.accessToken }),
        now: () => FIXED,
      }) as () => Promise<{ token: string }>;
    const pending = Promise.all([make('grant-a')(), make('grant-b')()]);
    release();
    expect(await pending).toEqual([{ token: 'at-for-grant-a' }, { token: 'at-for-grant-b' }]);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('never shares between two providers holding the same refresh token string', async () => {
    const calendly = gatedRefresh('calendly', () => ({
      accessToken: 'calendly-at',
      expiresAt: inAnHour,
      raw: {},
    }));
    const square = gatedRefresh('square', () => ({
      accessToken: 'square-at',
      expiresAt: inAnHour,
      raw: {},
    }));
    const make = (oauth: OAuthClient) =>
      withAutoRefresh({
        oauth,
        tokens: expired('same-string'),
        onRefresh: () => {},
        toCreds: (t) => ({ token: t.accessToken }),
        now: () => FIXED,
      }) as () => Promise<{ token: string }>;
    const pending = Promise.all([make(calendly.oauth)(), make(square.oauth)()]);
    calendly.release();
    square.release();
    expect(await pending).toEqual([{ token: 'calendly-at' }, { token: 'square-at' }]);
    expect(calendly.refresh).toHaveBeenCalledTimes(1);
    expect(square.refresh).toHaveBeenCalledTimes(1);
  });

  it('does not replay a failed shared refresh to a later call', async () => {
    let calls = 0;
    const refresh = vi.fn(async (): Promise<OAuthTokens> => {
      calls += 1;
      await new Promise((r) => setTimeout(r, 5));
      if (calls === 1) throw new Error('token endpoint blip');
      return { accessToken: 'new-at', expiresAt: inAnHour, raw: {} };
    });
    const oauth = { provider: 'calendly', refresh } as unknown as OAuthClient;
    const make = () =>
      withAutoRefresh({
        oauth,
        tokens: expired('replay-rt'),
        onRefresh: () => {},
        toCreds: (t) => ({ token: t.accessToken }),
        now: () => FIXED,
      }) as () => Promise<{ token: string }>;
    const [a, b] = await Promise.all([outcome(make()()), outcome(make()())]);
    expect(String(a)).toContain('token endpoint blip');
    expect(String(b)).toContain('token endpoint blip');
    expect(refresh).toHaveBeenCalledTimes(1);
    await expect(make()()).resolves.toEqual({ token: 'new-at' });
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe('withAutoRefresh: a refresh whose persist failed', () => {
  /** A provider that rotates: each refresh token works once. */
  function rotating() {
    const spent = new Set<string>();
    let minted = 0;
    const refresh = vi.fn(async (rt: string): Promise<OAuthTokens> => {
      if (spent.has(rt)) {
        throw new UnibookingError({ provider: 'calendly', code: 'AUTH', message: 'invalid_grant' });
      }
      spent.add(rt);
      minted += 1;
      return {
        accessToken: `at-${minted}`,
        refreshToken: `rt-${minted + 1}`,
        expiresAt: new Date(clock.now + 3_600_000).toISOString(),
        raw: {},
      };
    });
    const clock = { now: FIXED };
    return { oauth: { provider: 'calendly', refresh } as unknown as OAuthClient, refresh, clock };
  }

  it('fails the request, then persists the kept tokens on the next call without refreshing again', async () => {
    const { oauth, refresh, clock } = rotating();
    const order: string[] = [];
    // A request now fails only after 3 write attempts.
    let failWrites = 3;
    const onRefresh = vi.fn(async (t: OAuthTokens) => {
      order.push(`persist:${t.accessToken}:${t.refreshToken}`);
      if (failWrites-- > 0) throw new Error('db down');
    });
    const creds = withAutoRefresh({
      oauth,
      tokens: expired('rt-1'),
      onRefresh,
      toCreds: (t) => {
        order.push(`creds:${t.accessToken}`);
        return { token: t.accessToken };
      },
      now: () => clock.now,
    }) as () => Promise<{ token: string }>;

    await expect(creds()).rejects.toThrow('db down');
    expect(order).toEqual(Array(3).fill('persist:at-1:rt-2'));

    await expect(creds()).resolves.toEqual({ token: 'at-1' });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(order).toEqual([...Array(4).fill('persist:at-1:rt-2'), 'creds:at-1']);

    // Persisted now: nothing more to write.
    await expect(creds()).resolves.toEqual({ token: 'at-1' });
    expect(onRefresh).toHaveBeenCalledTimes(4);
  });

  it('keeps failing, without refreshing, for as long as the write keeps failing', async () => {
    const { oauth, refresh } = rotating();
    // 3 failing requests of 3 write attempts each.
    let failWrites = 9;
    const onRefresh = vi.fn(async () => {
      if (failWrites-- > 0) throw new Error('db down');
    });
    const creds = withAutoRefresh({
      oauth,
      tokens: expired('rt-1'),
      onRefresh,
      toCreds: (t) => ({ token: t.accessToken }),
      now: () => FIXED,
    }) as () => Promise<{ token: string }>;
    for (let i = 0; i < 3; i++) await expect(creds()).rejects.toThrow('db down');
    await expect(creds()).resolves.toEqual({ token: 'at-1' });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onRefresh).toHaveBeenCalledTimes(10);
  });

  it('retries the write once for concurrent calls', async () => {
    const { oauth, refresh } = rotating();
    // A request now fails only after 3 write attempts.
    let failWrites = 3;
    const onRefresh = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 5));
      if (failWrites-- > 0) throw new Error('db down');
    });
    const creds = withAutoRefresh({
      oauth,
      tokens: expired('rt-1'),
      onRefresh,
      toCreds: (t) => ({ token: t.accessToken }),
      now: () => FIXED,
    }) as () => Promise<{ token: string }>;
    await expect(creds()).rejects.toThrow('db down');
    expect(await Promise.all([creds(), creds(), creds()])).toEqual([
      { token: 'at-1' },
      { token: 'at-1' },
      { token: 'at-1' },
    ]);
    expect(onRefresh).toHaveBeenCalledTimes(4);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('refreshes with the rotated token, not the spent one, once those tokens expire', async () => {
    const { oauth, refresh, clock } = rotating();
    // A request now fails only after 3 write attempts.
    let failWrites = 3;
    const saved: Array<string | undefined> = [];
    const creds = withAutoRefresh({
      oauth,
      tokens: expired('rt-1'),
      onRefresh: async (t) => {
        if (failWrites-- > 0) throw new Error('db down');
        saved.push(t.refreshToken);
      },
      toCreds: (t) => ({ token: t.accessToken }),
      now: () => clock.now,
    }) as () => Promise<{ token: string }>;
    await expect(creds()).rejects.toThrow('db down');
    clock.now += 2 * 3_600_000;
    await expect(creds()).resolves.toEqual({ token: 'at-2' });
    expect(refresh.mock.calls.map((c) => c[0])).toEqual(['rt-1', 'rt-2']);
    expect(saved).toEqual(['rt-2', 'rt-3']);
  });
});

// --- 3, 4, 5, 7, 10. connectionFor ------------------------------------------

class Store implements ConnectionStore {
  readonly rows = new Map<string, ConnectionRecord>();
  readonly puts: ConnectionRecord[] = [];
  failWrites = 0;
  private key(t: string, p: ProviderId) {
    return `${t}::${p}`;
  }
  async get(t: string, p: ProviderId) {
    return this.rows.get(this.key(t, p));
  }
  async put(t: string, p: ProviderId, record: ConnectionRecord) {
    if (this.failWrites > 0) {
      this.failWrites -= 1;
      throw new Error('database unavailable');
    }
    this.puts.push(record);
    this.rows.set(this.key(t, p), record);
  }
  async delete(t: string, p: ProviderId) {
    this.rows.delete(this.key(t, p));
  }
  seed(t: string, p: ProviderId, record: ConnectionRecord) {
    this.rows.set(this.key(t, p), record);
  }
}

const APP = { clientId: 'cid', clientSecret: 'csecret', redirectUri: 'https://app.test/cb' };
const PAST = () => new Date(Date.now() - 60_000).toISOString();

/** A Google token endpoint plus calendar list, recording what it was sent. */
function googleWorld() {
  const seen = { refreshes: [] as string[], auth: [] as Array<string | null> };
  let minted = 0;
  const tokenFetch: typeof fetch = async (_url, init) => {
    seen.refreshes.push(new URLSearchParams(String(init?.body)).get('refresh_token') ?? '');
    minted += 1;
    return json(200, { access_token: `fresh-${minted}`, expires_in: 3600 });
  };
  const apiFetch: typeof fetch = async (_url, init) => {
    seen.auth.push(new Headers(init?.headers).get('authorization'));
    return json(200, { items: [] });
  };
  return { seen, tokenFetch, apiFetch };
}

describe('connectionFor: concurrent clients for one tenant share the refresh', () => {
  it('lets two concurrent requests through on a provider that rotates refresh tokens', async () => {
    const store = new Store();
    store.seed('t1', 'calendly', {
      provider: 'calendly',
      tokens: { accessToken: 'old', refreshToken: 'cal-rt-1', expiresAt: PAST(), raw: {} },
    });
    const spent = new Set<string>();
    let minted = 0;
    const tokenFetch: typeof fetch = async (_url, init) => {
      const rt = JSON.parse(String(init?.body)).refresh_token as string;
      await new Promise((r) => setTimeout(r, 5));
      if (spent.has(rt)) return json(400, { error: 'invalid_grant' });
      spent.add(rt);
      minted += 1;
      return json(200, {
        access_token: `cal-at-${minted}`,
        refresh_token: `cal-rt-${minted + 1}`,
        expires_in: 7200,
      });
    };
    const apiFetch: typeof fetch = async (_url, init) =>
      new Headers(init?.headers).get('authorization') === 'Bearer cal-at-1'
        ? json(200, { resource: { uri: 'https://api.calendly.com/users/U1' } })
        : json(401, { title: 'Unauthenticated' });

    const open = () =>
      connectionFor({
        tenantId: 't1',
        provider: 'calendly',
        store,
        app: { ...APP, fetch: tokenFetch },
        clientOptions: { fetch: apiFetch },
      });
    const [a, b] = await Promise.all([open(), open()]);
    const [ra, rb] = await Promise.all([a.checkConnection(), b.checkConnection()]);
    expect(ra.ok).toBe(true);
    expect(rb.ok).toBe(true);
    expect(minted).toBe(1);
    expect(store.rows.get('t1::calendly')?.tokens?.refreshToken).toBe('cal-rt-2');
  });
});

describe('connectionFor: a refresh whose store write failed', () => {
  it('writes the kept tokens on the next request instead of refreshing again', async () => {
    const store = new Store();
    store.seed('t1', 'google', {
      provider: 'google',
      tokens: { accessToken: 'stale', refreshToken: 'g-rt-keep', expiresAt: PAST(), raw: {} },
      fields: { calendarId: 'primary' },
    });
    const { seen, tokenFetch, apiFetch } = googleWorld();
    const client = await connectionFor({
      tenantId: 't1',
      provider: 'google',
      store,
      app: { ...APP, fetch: tokenFetch },
      clientOptions: { fetch: apiFetch },
    });
    // A request now fails only after 3 write attempts.
    store.failWrites = 3;
    await expect(client.listCalendars!()).rejects.toThrow(/database unavailable/);
    expect(seen.auth).toEqual([]);

    await client.listCalendars!();
    expect(seen.refreshes).toEqual(['g-rt-keep']);
    expect(seen.auth).toEqual(['Bearer fresh-1']);
    expect(store.rows.get('t1::google')?.tokens?.accessToken).toBe('fresh-1');
  });
});

describe('connectionFor: the refresh write-back', () => {
  it('replaces only the tokens of the record as it is now, not as it was loaded', async () => {
    const store = new Store();
    store.seed('t1', 'google', {
      provider: 'google',
      tokens: { accessToken: 'stale', refreshToken: 'g-rt-edit', expiresAt: PAST(), raw: {} },
      fields: { calendarId: 'primary' },
    });
    const { tokenFetch, apiFetch } = googleWorld();
    const client = await connectionFor({
      tenantId: 't1',
      provider: 'google',
      store,
      app: { ...APP, fetch: tokenFetch },
      clientOptions: { fetch: apiFetch },
    });
    // The tenant picks another calendar while this client is alive.
    const loaded = store.rows.get('t1::google')!;
    store.seed('t1', 'google', { ...loaded, fields: { calendarId: 'work@group.calendar' } });

    await client.listCalendars!();
    const written = store.rows.get('t1::google')!;
    expect(written.fields).toEqual({ calendarId: 'work@group.calendar' });
    expect(written.tokens?.accessToken).toBe('fresh-1');
    expect(written.tokens?.refreshToken).toBe('g-rt-edit');
  });

  it('does not resurrect a connection deleted while the client was alive', async () => {
    const store = new Store();
    store.seed('t1', 'google', {
      provider: 'google',
      tokens: { accessToken: 'stale', refreshToken: 'g-rt-gone', expiresAt: PAST(), raw: {} },
    });
    const { tokenFetch, apiFetch, seen } = googleWorld();
    const client = await connectionFor({
      tenantId: 't1',
      provider: 'google',
      store,
      app: { ...APP, fetch: tokenFetch },
      clientOptions: { fetch: apiFetch },
    });
    await store.delete('t1', 'google');
    const err = await outcome(client.listCalendars!());
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err).toMatchObject({ code: 'AUTH', provider: 'google' });
    expect(store.rows.size).toBe(0);
    expect(seen.auth).toEqual([]);
  });
});

describe('credential presence: a value must be a non-blank string', () => {
  it.each([
    ['whitespace', '   '],
    ['a tab and newline', '\t\n'],
    ['an empty string', ''],
    ['a number', 42],
    ['an object', { token: 'x' }],
    ['null', null],
  ])('does not count %s as present', (_label, value) => {
    const fields = { accessToken: value, locationId: 'L1' } as unknown as Record<string, string>;
    expect(matchCredentialSet('square', fields)).toBeUndefined();
  });

  it('counts a real value with surrounding whitespace as present', () => {
    expect(matchCredentialSet('square', { accessToken: ' tok ', locationId: 'L1' })?.kind).toBe(
      'oauth',
    );
  });

  it('falls through to the Acuity set that is really complete', () => {
    expect(
      matchCredentialSet('acuity', { userId: 'u', apiKey: '  ', accessToken: 'tok' })?.kind,
    ).toBe('oauth');
  });

  it('connectionFor names a blank field as missing', async () => {
    const store = new Store();
    store.seed('t1', 'square', {
      provider: 'square',
      fields: { accessToken: 'tok', locationId: '   ' },
    });
    const err = await outcome(connectionFor({ tenantId: 't1', provider: 'square', store }));
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
    expect(err.message).toMatch(/needs locationId/);
  });

  it.each<[ProviderId, string, string]>([
    ['google', 'accessToken', 'https://www.googleapis.com/'],
    ['calendly', 'token', 'https://api.calendly.com/'],
  ])(
    '%s: the stored token wins over a stale copy in fields.%s',
    async (provider, field, origin) => {
      const store = new Store();
      store.seed('t1', provider, {
        provider,
        tokens: { accessToken: 'stored-token', raw: {} },
        fields: { [field]: 'stale-field-token' },
      });
      const auth: Array<string | null> = [];
      const apiFetch: typeof fetch = async (url, init) => {
        expect(String(url).startsWith(origin)).toBe(true);
        auth.push(new Headers(init?.headers).get('authorization'));
        return json(200, { items: [], resource: { uri: 'u' } });
      };
      const client = await connectionFor({
        tenantId: 't1',
        provider,
        store,
        clientOptions: { fetch: apiFetch },
      });
      await client.checkConnection();
      expect(auth).toEqual(['Bearer stored-token']);
    },
  );
});

// --- 10. Wix: client_credentials keyed on the instance id -------------------

describe('wixOAuth: the documented client_credentials grant', () => {
  const NOW = Date.UTC(2026, 0, 1);

  function wixTokenEndpoint(
    reply: Record<string, unknown> = { access_token: 'wix-at', expires_in: 14400 },
  ) {
    const sent: Array<{ url: string; body: unknown; type: string | null }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      sent.push({
        url: String(url),
        body: JSON.parse(String(init?.body)),
        type: new Headers(init?.headers).get('content-type'),
      });
      return json(200, reply);
    };
    return { sent, fetchImpl };
  }

  it('exchangeCode(instanceId) posts client_credentials with the instance id', async () => {
    const { sent, fetchImpl } = wixTokenEndpoint();
    const tokens = await wixOAuth({
      clientId: 'app-id',
      clientSecret: 'app-secret',
      fetch: fetchImpl,
      now: () => NOW,
    }).exchangeCode('INSTANCE-1');
    expect(sent).toEqual([
      {
        url: 'https://www.wixapis.com/oauth2/token',
        type: 'application/json',
        body: {
          grant_type: 'client_credentials',
          client_id: 'app-id',
          client_secret: 'app-secret',
          instance_id: 'INSTANCE-1',
        },
      },
    ]);
    expect(tokens).toMatchObject({
      accessToken: 'wix-at',
      refreshToken: 'INSTANCE-1',
      expiresAt: '2026-01-01T04:00:00.000Z',
    });
  });

  it('refresh(instanceId) re-mints with client_credentials, never a refresh_token grant', async () => {
    const { sent, fetchImpl } = wixTokenEndpoint();
    const tokens = await wixOAuth({
      clientId: 'app-id',
      clientSecret: 'app-secret',
      fetch: fetchImpl,
      now: () => NOW,
    }).refresh('INSTANCE-1');
    expect(sent.map((s) => s.body)).toEqual([
      {
        grant_type: 'client_credentials',
        client_id: 'app-id',
        client_secret: 'app-secret',
        instance_id: 'INSTANCE-1',
      },
    ]);
    expect(tokens.refreshToken).toBe('INSTANCE-1');
  });

  it('falls back to the documented four-hour lifetime when expires_in is absent', async () => {
    const { fetchImpl } = wixTokenEndpoint({ access_token: 'wix-at' });
    const tokens = await wixOAuth({
      clientId: 'a',
      clientSecret: 'b',
      fetch: fetchImpl,
      now: () => NOW,
    }).exchangeCode('INSTANCE-1');
    expect(tokens.expiresAt).toBe('2026-01-01T04:00:00.000Z');
  });

  it('renews through withAutoRefresh, persisting the instance id as the refresh token', async () => {
    const { sent, fetchImpl } = wixTokenEndpoint();
    const oauth = wixOAuth({ clientId: 'a', clientSecret: 'b', fetch: fetchImpl, now: () => NOW });
    const first = await oauth.exchangeCode('INSTANCE-2');
    const saved: OAuthTokens[] = [];
    const creds = withAutoRefresh({
      oauth,
      tokens: first,
      onRefresh: (t) => {
        saved.push(t);
      },
      toCreds: (t) => ({ accessToken: t.accessToken }),
      // Past the four hours.
      now: () => NOW + 5 * 3_600_000,
    }) as () => Promise<{ accessToken: string }>;
    await expect(creds()).resolves.toEqual({ accessToken: 'wix-at' });
    expect(sent.map((s) => (s.body as Record<string, string>).grant_type)).toEqual([
      'client_credentials',
      'client_credentials',
    ]);
    expect(saved.map((t) => t.refreshToken)).toEqual(['INSTANCE-2']);
  });

  it('connectionFor renews an expired Wix connection end to end', async () => {
    const store = new Store();
    const tokenCalls: unknown[] = [];
    const tokenFetch: typeof fetch = async (_url, init) => {
      tokenCalls.push(JSON.parse(String(init?.body)));
      return json(200, { access_token: 'wix-fresh', token_type: 'Bearer', expires_in: 14400 });
    };
    const auth: Array<string | null> = [];
    const apiFetch: typeof fetch = async (url, init) => {
      expect(String(url)).toContain('wixapis.com');
      auth.push(new Headers(init?.headers).get('authorization'));
      return json(200, { services: [] });
    };
    // What a consumer stores straight from exchangeCode(instanceId).
    const installed = await wixOAuth({
      clientId: APP.clientId,
      clientSecret: APP.clientSecret,
      fetch: tokenFetch,
    }).exchangeCode('INSTANCE-3');
    store.seed('t1', 'wix', {
      provider: 'wix',
      tokens: { ...installed, accessToken: 'wix-expired', expiresAt: PAST() },
    });
    tokenCalls.length = 0;

    const client = await connectionFor({
      tenantId: 't1',
      provider: 'wix',
      store,
      app: { ...APP, fetch: tokenFetch },
      clientOptions: { fetch: apiFetch },
    });
    await expect(client.checkConnection()).resolves.toMatchObject({ ok: true });
    expect(tokenCalls).toEqual([
      {
        grant_type: 'client_credentials',
        client_id: APP.clientId,
        client_secret: APP.clientSecret,
        instance_id: 'INSTANCE-3',
      },
    ]);
    expect(auth).toEqual(['wix-fresh']);
    const stored = store.rows.get('t1::wix')!;
    expect(stored.tokens?.accessToken).toBe('wix-fresh');
    expect(stored.tokens?.refreshToken).toBe('INSTANCE-3');
  });
});

// --- 8. http: parse 'none' releases the body --------------------------------

type Creds = { token: string };
const CREDS: Creds = { token: 'secret' };

function httpWith(fetchImpl: typeof fetch) {
  return createHttp<Creds>({
    provider: 'google',
    baseUrl: 'https://api.test/v3/',
    creds: CREDS,
    auth: (c) => ({ headers: { authorization: `Bearer ${c.token}` } }),
    options: { fetch: fetchImpl },
  });
}

describe("http: parse 'none' does not leave the body unconsumed", () => {
  it('cancels the body it does not read', async () => {
    let res: Response | undefined;
    const cancelled = vi.fn();
    const fetchImpl: typeof fetch = async () => {
      res = new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new TextEncoder().encode('{"ignored":true}'));
          },
          cancel: cancelled,
        }),
        { status: 200 },
      );
      return res;
    };
    await expect(
      httpWith(fetchImpl).request(CREDS, { method: 'DELETE', path: 'events/E1', parse: 'none' }),
    ).resolves.toBeUndefined();
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalled());
    expect(res!.bodyUsed).toBe(true);
  });

  it('never fails the request because releasing the body failed', async () => {
    const fetchImpl: typeof fetch = async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          cancel() {
            throw new Error('cancel exploded');
          },
        }),
        { status: 200 },
      );
    await expect(
      httpWith(fetchImpl).request(CREDS, { method: 'DELETE', path: 'events/E1', parse: 'none' }),
    ).resolves.toBeUndefined();
  });

  it('still answers a body-less 204', async () => {
    const fetchImpl: typeof fetch = async () => new Response(null, { status: 204 });
    await expect(
      httpWith(fetchImpl).request(CREDS, { method: 'DELETE', path: 'events/E1', parse: 'none' }),
    ).resolves.toBeUndefined();
  });
});

// --- 11. http: dot segments behind spaces and control characters ------------

describe('http: a dot segment the URL parser would reach after trimming', () => {
  function recordingHttp() {
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      urls.push(String(url));
      return json(200, { ok: true });
    };
    const auth = vi.fn((c: Creds) => ({ headers: { authorization: `Bearer ${c.token}` } }));
    const http = createHttp<Creds>({
      provider: 'google',
      baseUrl: 'https://api.test/v3/',
      creds: CREDS,
      auth,
      options: { fetch: fetchImpl },
    });
    return { http, urls, auth };
  }

  it.each([
    'calendars/work/events/.. ',
    ' ../events/E1',
    'events/..\u0000',
    '\u0000../events/E1',
    'events/..\u001f',
    'events/. ',
    '  /../events/E1',
    'events/..\t \n',
  ])('refuses %j, before auth and fetch', async (path) => {
    const { http, urls, auth } = recordingHttp();
    const err = await outcome(http.request(CREDS, { method: 'DELETE', path }));
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err).toMatchObject({ code: 'INVALID_INPUT', provider: 'google' });
    expect(auth).not.toHaveBeenCalled();
    expect(urls).toEqual([]);
  });

  it.each([
    [' events/E1 ', 'https://api.test/v3/events/E1'],
    ['files/.. x', 'https://api.test/v3/files/..%20x'],
    ['files/x ..', 'https://api.test/v3/files/x%20..'],
    // Only the whole input is trimmed: a space before `?` stays, encoded.
    ['events/.. ?q=1', 'https://api.test/v3/events/..%20?q=1'],
  ])('still sends %j', async (path, expected) => {
    const { http, urls } = recordingHttp();
    await http.request(CREDS, { path });
    expect(urls).toEqual([expected]);
  });
});

// --- 12. addMinutes: sub-second digits --------------------------------------

describe('addMinutes: fractional seconds', () => {
  it.each([
    ['2026-07-20T10:00:00.500Z', 30, '2026-07-20T10:30:00.500Z'],
    ['2026-07-20T10:00:00.250+05:30', 30, '2026-07-20T10:30:00.250+05:30'],
    ['2026-07-20T23:45:59.999-07:00', 30, '2026-07-21T00:15:59.999-07:00'],
    ['2026-07-20T10:00:00.5Z', 60, '2026-07-20T11:00:00.5Z'],
    ['2026-07-20T10:00:00.123456+05:30', 45, '2026-07-20T10:45:00.123456+05:30'],
    ['2026-07-20T10:00:00.500z', -30, '2026-07-20T09:30:00.500Z'],
  ])('%s + %i min = %s', (iso, minutes, expected) => {
    expect(addMinutes(iso, minutes)).toBe(expected);
    expect(Date.parse(addMinutes(iso, minutes)) - Date.parse(iso)).toBe(minutes * 60_000);
  });

  it('carries a shift that is not whole seconds into the digits', () => {
    expect(addMinutes('2026-07-20T10:00:00Z', 0.01)).toBe('2026-07-20T10:00:00.600Z');
    expect(addMinutes('2026-07-20T10:00:00.500Z', 0.01)).toBe('2026-07-20T10:00:01.100Z');
  });

  it('keeps whole-second instants free of a fraction', () => {
    expect(addMinutes('2026-07-20T22:00:00Z', 30)).toBe('2026-07-20T22:30:00Z');
    expect(addMinutes('2026-07-20T15:00-07:00', 45)).toBe('2026-07-20T15:45:00-07:00');
  });

  it('endFromDuration keeps them too', () => {
    expect(endFromDuration('2026-07-20T10:00:00.500+02:00', 90)).toBe(
      '2026-07-20T11:30:00.500+02:00',
    );
  });
});

// --- 13. The bounded get-by-id walk -----------------------------------------

describe('get-by-id fallbacks: a walk cut short is not NOT_FOUND', () => {
  /** Lists that page for ever (`endless`) or end after `pages` pages, with
   *  the wanted id on page `hitOn` (1-based) if given. */
  function makeClient(opts: { pages: number | 'endless'; hitOn?: number }) {
    const walked = { n: 0 };
    const pageOf = (token: string | undefined) => {
      walked.n += 1;
      const n = token ? Number(token) : 1;
      const id = opts.hitOn === n ? 'WANTED' : `id-${n}`;
      const more = opts.pages === 'endless' || n < opts.pages;
      return { id, next: more ? String(n + 1) : undefined };
    };
    const cursor = (next: string | undefined) => (next ? { nextPageToken: next } : {});
    const factory = defineAdapter({
      id: 'phorest',
      capabilities: CAPS,
      baseUrl: 'https://example.invalid/',
      auth: () => ({}),
      build: () => ({
        createBooking: async () => fakeBooking('x'),
        getBooking: async (id) => fakeBooking(id),
        updateBooking: async (id) => fakeBooking(id),
        cancelBooking: async () => {},
        listBookings: async () => ({ bookings: [] }),
        searchAvailability: async () => [],
        checkConnection: async () => ({ ok: true, raw: {} }),
        listServices: async (q) => {
          const { id, next } = pageOf(q?.pageToken);
          const s: Service = { id, name: id, active: true, raw: {} };
          return { services: [s], ...cursor(next) };
        },
        listStaff: async (q) => {
          const { id, next } = pageOf(q?.pageToken);
          const s: Staff = { id, name: id, active: true, raw: {} };
          return { staff: [s], ...cursor(next) };
        },
        listCalendars: async (q) => {
          const { id, next } = pageOf(q?.pageToken);
          const c: Calendar = { id, name: id, primary: false, readOnly: false, raw: {} };
          return { calendars: [c], ...cursor(next) };
        },
        customers: {
          findOrCreate: async () => 'c',
          list: async (q) => {
            const { id, next } = pageOf(q?.pageToken);
            const c: CustomerRecord = { id, raw: {} };
            return { customers: [c], ...cursor(next) };
          },
        },
      }),
    });
    return { client: factory({}), walked };
  }

  const LOOKUPS: Array<[string, string, (c: BookingClient, id: string) => Promise<unknown>]> = [
    ['customers.get', 'customers.list', (c, id) => c.customers!.get!(id)],
    ['getService', 'listServices', (c, id) => c.getService!(id)],
    ['getStaff', 'listStaff', (c, id) => c.getStaff!(id)],
    ['getCalendar', 'listCalendars', (c, id) => c.getCalendar!(id)],
  ];

  describe.each(LOOKUPS)('%s', (_name, listMethod, lookup) => {
    it('reports a search cut short by the page cap, saying how to avoid it', async () => {
      const { client, walked } = makeClient({ pages: 'endless' });
      const err = await outcome(lookup(client, 'WANTED'));
      expect(err).toBeInstanceOf(UnibookingError);
      expect(err.code).not.toBe('NOT_FOUND');
      expect(err).toMatchObject({ code: 'UNSUPPORTED', provider: 'phorest' });
      expect(err.message).toMatch(/cut short/);
      expect(err.message).toContain('WANTED');
      expect(err.message).toContain(listMethod);
      expect(walked.n).toBe(20);
    });

    it('is not retried by withRetry', async () => {
      const { client, walked } = makeClient({ pages: 'endless' });
      await outcome(lookup(withRetry(client, NO_WAIT), 'WANTED'));
      expect(walked.n).toBe(20);
    });

    it('still reports NOT_FOUND when the list really ended, on the last allowed page too', async () => {
      for (const pages of [3, 20]) {
        const { client, walked } = makeClient({ pages });
        await expect(lookup(client, 'WANTED')).rejects.toMatchObject({ code: 'NOT_FOUND' });
        expect(walked.n).toBe(pages);
      }
    });

    it('still finds a record on the last page it walks', async () => {
      const { client } = makeClient({ pages: 'endless', hitOn: 20 });
      await expect(lookup(client, 'WANTED')).resolves.toMatchObject({ id: 'WANTED' });
    });
  });
});

// --- 9. package.json: types for node10 resolution ---------------------------

describe('package.json typesVersions', () => {
  const pkg = JSON.parse(
    readFileSync(resolve(fileURLToPath(new URL('../package.json', import.meta.url))), 'utf8'),
  ) as {
    types: string;
    exports: Record<string, string | { import?: { types?: string } }>;
    typesVersions?: Record<string, Record<string, string[]>>;
  };
  const subpaths = Object.keys(pkg.exports).filter((k) => k !== '.' && k !== './package.json');
  const map = pkg.typesVersions?.['*'] ?? {};

  it('covers at least the documented subpaths', () => {
    expect(subpaths).toEqual(
      expect.arrayContaining([
        './adapters/*',
        './webhooks/*',
        './connections',
        './oauth',
        './oauth/*',
      ]),
    );
  });

  it.each(subpaths)('maps %s to the same declaration file its export names', (subpath) => {
    const entry = pkg.exports[subpath];
    const types = typeof entry === 'object' ? entry.import?.types : undefined;
    expect(types, `${subpath} has import types`).toBeDefined();
    expect(map[subpath.slice(2)]).toEqual([types]);
  });

  it('maps nothing that is not an export, and leaves the root to "types"', () => {
    expect(Object.keys(map).sort()).toEqual(subpaths.map((s) => s.slice(2)).sort());
    expect(map['*']).toBeUndefined();
    expect(Object.keys(pkg.typesVersions ?? {})).toEqual(['*']);
  });
});
