import { generateKeyPairSync } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Booking, BookingClient, Capabilities, ProviderId } from '../src/types';
import { UnibookingError } from '../src/errors';
import { localToInstant, zoneOffsetMinutes } from '../src/tz';
import {
  assertValidRange,
  formatWithOffset,
  instantToZoned,
  isInstant,
  zonedToInstant,
} from '../src/time';
import { createHttp, type HttpRequest } from '../src/http';
import { withRetry } from '../src/retry';
import { connectionFor, type ConnectionRecord, type ConnectionStore } from '../src/connections';
import {
  authKinds,
  isSecretField,
  matchCredentialSet,
  requiredCredentials,
} from '../src/credentials';
import { verifyWixWebhook } from '../src/webhooks/wix';
import { googleOAuth } from '../src/oauth/google';
import { wixOAuth } from '../src/oauth/wix';
import { setmoreOAuth } from '../src/oauth/setmore';
import { google } from '../src/adapters/google';

/**
 * Regression tests for the core-runtime defects found in the 2026-11-30 audit.
 * Each asserts the corrected behaviour so the fix cannot silently regress.
 */

afterEach(() => {
  vi.restoreAllMocks();
});

/** Settle to what `p` did, or to a marker when it is still pending after
 *  `withinMs`: a hang then fails its assertion at once, with a readable reason,
 *  instead of running into the suite's 10s test timeout. */
function settled(p: Promise<unknown>, withinMs = 1000): Promise<any> {
  let timer: ReturnType<typeof setTimeout>;
  const pending = new Promise((resolve) => {
    timer = setTimeout(() => resolve('still pending'), withinMs);
  });
  return Promise.race([
    p.then(
      (value) => ({ resolved: value }),
      (err: unknown) => err,
    ),
    pending,
  ]).finally(() => clearTimeout(timer));
}

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

/** A body that starts and then never finishes: the server went quiet. */
const stalledBody = (): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes('{"partial":'));
    },
  });

/** A body whose connection drops mid-read. `terminated` is what undici throws. */
const brokenBody = (): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes('{"partial":'));
    },
    pull(controller) {
      controller.error(new TypeError('terminated'));
    },
  });

const JSON_HEADERS = { 'content-type': 'application/json' };

const respondWith =
  (make: () => Response): typeof fetch =>
  async () =>
    make();

/** Answers after ~25ms and honours the abort signal, like a real fetch. It waits
 *  on `setImmediate` rather than `setTimeout`, so a test can assert which timers
 *  the code under test created. */
const slowFetch = (body: unknown): typeof fetch =>
  (async (_url: unknown, init?: RequestInit) => {
    const started = performance.now();
    while (performance.now() - started < 25) {
      if (init?.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      await new Promise((resolve) => setImmediate(resolve));
    }
    return new Response(JSON.stringify(body), { status: 200, headers: JSON_HEADERS });
  }) as typeof fetch;

/** The delays of every `setTimeout` created while the spy was installed. */
const delaysOf = (spy: { mock: { calls: unknown[][] } }): unknown[] =>
  spy.mock.calls.map((call) => call[1]);

const MAX_TIMER_MS = 2 ** 31 - 1;

// --- 1. localToInstant: DST gaps and overlaps -------------------------------

describe('localToInstant: DST gaps and overlaps (RFC 5545 §3.3.5)', () => {
  const utc = (ms: number): string => formatWithOffset(ms, 0);

  it.each([
    // Clocks jump 02:00 -> 03:00; 02:30 never happens. Read with the offset in
    // force before the jump (EST -05:00, CET +01:00, AEST +10:00).
    ['America/New_York', '2026-03-08T02:30:00', '2026-03-08T07:30:00Z'],
    ['Europe/Berlin', '2026-03-29T02:30:00', '2026-03-29T01:30:00Z'],
    ['Australia/Sydney', '2026-10-04T02:30:00', '2026-10-03T16:30:00Z'],
    // A half-hour jump: Lord Howe goes 02:00 +10:30 -> 02:30 +11:00.
    ['Australia/Lord_Howe', '2026-10-04T02:15:00', '2026-10-03T15:45:00Z'],
  ])('reads a nonexistent time in %s with the offset before the gap', (tz, local, expected) => {
    expect(localToInstant(local, tz, utc)).toBe(expected);
  });

  it.each([
    // The hour repeats; the first pass is still on daylight time (CEST +02:00,
    // EDT -04:00, AEDT +11:00).
    ['Europe/Berlin', '2026-10-25T02:30:00', '2026-10-25T00:30:00Z'],
    ['America/New_York', '2026-11-01T01:30:00', '2026-11-01T05:30:00Z'],
    ['Australia/Sydney', '2026-04-05T02:30:00', '2026-04-04T15:30:00Z'],
    // Lord Howe falls back 02:00 +11:00 -> 01:30 +10:30, so 01:45 repeats.
    ['Australia/Lord_Howe', '2026-04-05T01:45:00', '2026-04-04T14:45:00Z'],
  ])('resolves an ambiguous time in %s to its first occurrence', (tz, local, expected) => {
    expect(localToInstant(local, tz, utc)).toBe(expected);
  });

  it.each([
    ['Asia/Kolkata', '2026-07-20T15:00:00', '2026-07-20T09:30:00Z'],
    ['UTC', '2026-07-20T15:00:00', '2026-07-20T15:00:00Z'],
    ['America/New_York', '2026-01-15T09:30:00', '2026-01-15T14:30:00Z'],
    ['America/New_York', '2026-07-15T09:30:00', '2026-07-15T13:30:00Z'],
    ['Europe/Berlin', '2026-07-15T12:00:00', '2026-07-15T10:00:00Z'],
    ['Australia/Sydney', '2026-01-15T12:00:00', '2026-01-15T01:00:00Z'],
    ['Australia/Sydney', '2026-07-15T12:00:00', '2026-07-15T02:00:00Z'],
    ['Eastern Standard Time', '2026-01-15T09:00:00', '2026-01-15T14:00:00Z'],
    // The last second before, and the first after, each transition.
    ['America/New_York', '2026-03-08T01:59:59', '2026-03-08T06:59:59Z'],
    ['America/New_York', '2026-03-08T03:00:00', '2026-03-08T07:00:00Z'],
    ['America/New_York', '2026-11-01T00:59:59', '2026-11-01T04:59:59Z'],
    ['America/New_York', '2026-11-01T02:00:00', '2026-11-01T07:00:00Z'],
  ])('leaves an ordinary time in %s unchanged: %s', (tz, local, expected) => {
    expect(localToInstant(local, tz, utc)).toBe(expected);
  });

  it('agrees with zonedToInstant through every transition day', () => {
    const days = [
      '2026-03-08',
      '2026-03-29',
      '2026-04-05',
      '2026-10-04',
      '2026-10-25',
      '2026-11-01',
    ];
    const zones = ['America/New_York', 'Europe/Berlin', 'Australia/Sydney', 'Australia/Lord_Howe'];
    for (const tz of zones) {
      for (const day of days) {
        for (let minute = 0; minute < 24 * 60; minute += 15) {
          const hh = String(Math.trunc(minute / 60)).padStart(2, '0');
          const mm = String(minute % 60).padStart(2, '0');
          const local = `${day}T${hh}:${mm}:00`;
          const got = localToInstant(local, tz, utc);
          expect(got && Date.parse(got), `${local} in ${tz}`).toBe(
            Date.parse(zonedToInstant(local, tz)),
          );
        }
      }
    }
  });

  it('keeps its fallbacks: UTC for an unknown zone, undefined for a malformed time', () => {
    expect(localToInstant('2026-07-20T15:00:00', 'Mars/Olympus', utc)).toBe('2026-07-20T15:00:00Z');
    expect(localToInstant('garbage', 'UTC', utc)).toBeUndefined();
    expect(localToInstant('2026-07-20T15:00:00', '(UTC-08:00) Somewhere Unlisted', utc)).toBe(
      '2026-07-20T23:00:00Z',
    );
  });
});

// --- 2. zoneOffsetMinutes: sub-second instants ------------------------------

describe('zoneOffsetMinutes: an instant carrying milliseconds', () => {
  it.each([
    ['Asia/Kolkata', '2026-07-20T10:00:00.500Z', 330],
    ['Asia/Kolkata', '2026-07-20T10:00:00.001Z', 330],
    ['Asia/Kolkata', '2026-07-20T10:00:00.999Z', 330],
    ['Asia/Kathmandu', '2026-07-20T10:00:00.500Z', 345],
    ['America/New_York', '2026-07-20T10:00:00.500Z', -240],
    ['America/New_York', '2026-01-20T10:00:00.500Z', -300],
    ['UTC', '2026-07-20T10:00:00.500Z', 0],
    // Before the epoch the formatter still rounds down to the whole second.
    ['Asia/Kolkata', '1969-12-31T23:59:59.500Z', 330],
  ])('gives %s at %s the whole-second offset', (tz, instant, minutes) => {
    const whole = new Date(Math.floor(Date.parse(instant) / 1000) * 1000);
    expect(zoneOffsetMinutes(tz, whole)).toBe(minutes);
    expect(zoneOffsetMinutes(tz, new Date(instant))).toBe(minutes);
  });

  it('formats a millisecond instant with a clean offset suffix', () => {
    const ms = Date.parse('2026-07-20T10:00:00.500Z');
    const offset = zoneOffsetMinutes('Asia/Kolkata', new Date(ms));
    expect(formatWithOffset(ms, offset!)).toBe('2026-07-20T15:30:00+05:30');
    expect(isInstant(formatWithOffset(ms, offset!))).toBe(true);
    expect(instantToZoned('2026-07-20T10:00:00.500Z', 'Asia/Kolkata')).toEqual({
      date: '2026-07-20',
      time: '15:30',
    });
  });

  it('resolves a local time written with fractional seconds', () => {
    expect(
      localToInstant('2026-07-20T15:00:00.250', 'Asia/Kolkata', (ms) => new Date(ms).toISOString()),
    ).toBe('2026-07-20T09:30:00.250Z');
  });
});

// --- 3. http: timeoutMs covers the response body ----------------------------

type Creds = { token: string };

function httpWith(fetchImpl: typeof fetch, timeoutMs?: number) {
  return createHttp<Creds>({
    provider: 'square',
    baseUrl: 'https://api.test/v1/',
    creds: { token: 'secret' },
    auth: (c) => ({ headers: { authorization: `Bearer ${c.token}` } }),
    options: { fetch: fetchImpl, ...(timeoutMs !== undefined ? { timeoutMs } : {}) },
  });
}

const CREDS: Creds = { token: 'secret' };

describe('http: timeoutMs covers reading the response body', () => {
  it('times out a 2xx response whose body stalls', async () => {
    const http = httpWith(
      respondWith(() => new Response(stalledBody(), { status: 200 })),
      30,
    );
    const err = await settled(http.request(CREDS, { path: 'bookings' }));
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err.code).toBe('TIMEOUT');
    expect(err.message).toContain('30ms');
  });

  it('times out a stalled body read as text too', async () => {
    const http = httpWith(
      respondWith(() => new Response(stalledBody(), { status: 200 })),
      30,
    );
    const err = await settled(http.request(CREDS, { path: 'calendar.ics', parse: 'text' }));
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err.code).toBe('TIMEOUT');
  });

  it('times out when the abort signal fails the body stream, as a real fetch does', async () => {
    const fetchImpl = (async (_url: unknown, init?: RequestInit) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason));
          },
        }),
        { status: 200 },
      )) as typeof fetch;
    const err = await settled(httpWith(fetchImpl, 30).request(CREDS, { path: 'bookings' }));
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err.code).toBe('TIMEOUT');
  });

  it('maps a 2xx body that fails mid-read to NETWORK, with the cause', async () => {
    const http = httpWith(
      respondWith(() => new Response(brokenBody(), { status: 200 })),
      5000,
    );
    const err = await settled(http.request(CREDS, { path: 'bookings' }));
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err.code).toBe('NETWORK');
    expect(err.cause).toBeInstanceOf(TypeError);
    expect((err.cause as Error).message).toBe('terminated');
  });

  it('still reports the HTTP status when an error body fails mid-read', async () => {
    const http = httpWith(
      respondWith(() => new Response(brokenBody(), { status: 503 })),
      5000,
    );
    const err = await settled(http.request(CREDS, { path: 'bookings' }));
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err).toMatchObject({ code: 'UPSTREAM', httpStatus: 503 });
  });

  it('still reports the HTTP status when an error body stalls', async () => {
    const http = httpWith(
      respondWith(() => new Response(stalledBody(), { status: 404 })),
      30,
    );
    const err = await settled(http.request(CREDS, { path: 'bookings/B1' }));
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err).toMatchObject({ code: 'NOT_FOUND', httpStatus: 404 });
  });

  it('lets a body that arrives within the timeout through', async () => {
    const fetchImpl = respondWith(
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(bytes('{"ok":'));
              await new Promise((resolve) => setTimeout(resolve, 20));
              controller.enqueue(bytes('true}'));
              controller.close();
            },
          }),
          { status: 200 },
        ),
    );
    await expect(httpWith(fetchImpl, 2000).request(CREDS, { path: 'ping' })).resolves.toEqual({
      ok: true,
    });
  });

  const json = (status: number, body: string): Response =>
    new Response(body, { status, headers: JSON_HEADERS });

  it.each<[string, () => Response, HttpRequest]>([
    ['a JSON success', () => json(200, '{"ok":true}'), { path: 'ping' }],
    ['a text success', () => json(200, 'BEGIN:VCALENDAR'), { path: 'ping', parse: 'text' }],
    ['a body it does not read', () => json(200, '{"ok":true}'), { path: 'ping', parse: 'none' }],
    ['a 204', () => new Response(null, { status: 204 }), { path: 'ping' }],
    ['an HTTP error', () => json(500, '{"error":"boom"}'), { path: 'ping' }],
    ['an unreadable error body', () => new Response(brokenBody(), { status: 500 }), { path: 'p' }],
    [
      'a body that fails mid-read',
      () => new Response(brokenBody(), { status: 200 }),
      { path: 'p' },
    ],
    ['a success that is not JSON', () => json(200, '<html>'), { path: 'ping' }],
    [
      'an onResponse hook that throws',
      () => json(200, '{"ok":true}'),
      {
        path: 'ping',
        onResponse: () => {
          throw new Error('hook failed');
        },
      },
    ],
  ])('clears its timer after %s', async (_name, make, req) => {
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    await httpWith(respondWith(make), 4321)
      .request(CREDS, req)
      .catch(() => undefined);
    const armed = setSpy.mock.results.filter((_, i) => setSpy.mock.calls[i]![1] === 4321);
    expect(armed).toHaveLength(1);
    expect(clearSpy).toHaveBeenCalledWith(armed[0]!.value);
  });

  it('clears its timer when fetch itself rejects', async () => {
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearSpy = vi.spyOn(globalThis, 'clearTimeout');
    const fetchImpl: typeof fetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    await httpWith(fetchImpl, 4321)
      .request(CREDS, { path: 'ping' })
      .catch(() => undefined);
    const armed = setSpy.mock.results.filter((_, i) => setSpy.mock.calls[i]![1] === 4321);
    expect(armed).toHaveLength(1);
    expect(clearSpy).toHaveBeenCalledWith(armed[0]!.value);
  });
});

// --- 3 + 4. OAuth token requests --------------------------------------------

const OAUTH_APP = {
  clientId: 'cid',
  clientSecret: 'secret-do-not-leak',
  redirectUri: 'https://app.example.com/callback',
};

const STANDARD_TOKENS = { access_token: 'at-1', expires_in: 3600 };

/** One token request per OAuth implementation: `defineOAuth` (Google stands in
 *  for every standard provider), and the two hand-written ones. */
const TOKEN_REQUESTS: Array<
  [string, (fetchImpl: typeof fetch, timeoutMs: number) => Promise<unknown>, unknown]
> = [
  [
    'google (defineOAuth)',
    (fetchImpl, timeoutMs) =>
      googleOAuth({ ...OAUTH_APP, fetch: fetchImpl, timeoutMs }).refresh('r1'),
    STANDARD_TOKENS,
  ],
  [
    'wix',
    (fetchImpl, timeoutMs) =>
      wixOAuth({
        clientId: OAUTH_APP.clientId,
        clientSecret: OAUTH_APP.clientSecret,
        fetch: fetchImpl,
        timeoutMs,
      }).refresh('r1'),
    STANDARD_TOKENS,
  ],
  [
    'setmore',
    (fetchImpl, timeoutMs) => setmoreOAuth({ fetch: fetchImpl, timeoutMs }).refresh('r1'),
    { response: true, data: { token: { access_token: 'at-1', expires_in: 7200 } } },
  ],
];

describe.each(TOKEN_REQUESTS)('oauth %s: the token request', (_name, refresh, tokenBody) => {
  it('times out when the response body stalls', async () => {
    const err = await settled(
      refresh(
        respondWith(() => new Response(stalledBody(), { status: 200 })),
        30,
      ),
    );
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err.code).toBe('TIMEOUT');
    expect(JSON.stringify([err.message, String(err.cause)])).not.toContain('secret-do-not-leak');
  });

  it('maps a body that fails mid-read to NETWORK, with the cause', async () => {
    const err = await settled(
      refresh(
        respondWith(() => new Response(brokenBody(), { status: 200 })),
        5000,
      ),
    );
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err.code).toBe('NETWORK');
    expect(err.cause).toBeInstanceOf(TypeError);
  });

  it('still reports the HTTP status when an error body cannot be read', async () => {
    const err = await settled(
      refresh(
        respondWith(() => new Response(brokenBody(), { status: 503 })),
        5000,
      ),
    );
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err).toMatchObject({ code: 'UPSTREAM', httpStatus: 503 });
  });

  it.each([Infinity, 0, -1, NaN])('treats timeoutMs %s as no timeout', async (timeoutMs) => {
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const result = await refresh(slowFetch(tokenBody), timeoutMs).catch((err: unknown) => err);
    expect(result).toMatchObject({ accessToken: 'at-1' });
    expect(delaysOf(setSpy).some((delay) => Object.is(delay, timeoutMs))).toBe(false);
  });

  it('clamps a timeoutMs beyond the setTimeout ceiling instead of firing at once', async () => {
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const result = await refresh(slowFetch(tokenBody), 1e12).catch((err: unknown) => err);
    expect(result).toMatchObject({ accessToken: 'at-1' });
    expect(delaysOf(setSpy)).toContain(MAX_TIMER_MS);
    expect(delaysOf(setSpy)).not.toContain(1e12);
  });
});

// --- 4. http: timeoutMs edge values -----------------------------------------

describe('http: timeoutMs edge values', () => {
  it.each([Infinity, 0, -1, NaN])('treats timeoutMs %s as no timeout', async (timeoutMs) => {
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    const result = await httpWith(slowFetch({ ok: true }), timeoutMs)
      .request(CREDS, { path: 'ping' })
      .catch((err: unknown) => err);
    expect(result).toEqual({ ok: true });
    // No timer at all, rather than one that can never usefully fire.
    expect(delaysOf(setSpy).some((delay) => Object.is(delay, timeoutMs))).toBe(false);
  });

  it.each([2 ** 31, 1e12, Number.MAX_SAFE_INTEGER])(
    'clamps timeoutMs %s to the setTimeout ceiling instead of firing at once',
    async (timeoutMs) => {
      const setSpy = vi.spyOn(globalThis, 'setTimeout');
      const result = await httpWith(slowFetch({ ok: true }), timeoutMs)
        .request(CREDS, { path: 'ping' })
        .catch((err: unknown) => err);
      expect(result).toEqual({ ok: true });
      expect(delaysOf(setSpy)).toContain(MAX_TIMER_MS);
      expect(delaysOf(setSpy)).not.toContain(timeoutMs);
    },
  );

  it.each([250, 4321, MAX_TIMER_MS])('uses a finite positive timeoutMs %s as given', async (ms) => {
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    await httpWith(
      respondWith(() => new Response('{"ok":true}', { status: 200 })),
      ms,
    ).request(CREDS, { path: 'ping' });
    expect(delaysOf(setSpy)).toContain(ms);
  });

  it('keeps the 15s default when timeoutMs is omitted', async () => {
    const setSpy = vi.spyOn(globalThis, 'setTimeout');
    await httpWith(respondWith(() => new Response('{"ok":true}', { status: 200 }))).request(CREDS, {
      path: 'ping',
    });
    expect(delaysOf(setSpy)).toContain(15_000);
  });
});

// --- 5. withRetry: creates and the idempotency capability -------------------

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

function fakeClient(idempotency: boolean, overrides: Partial<BookingClient>): BookingClient {
  return {
    id: 'square',
    capabilities: { ...CAPS, idempotency },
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

/** The create reached the provider and succeeded; only its response was lost. */
const lostResponse = (): UnibookingError =>
  new UnibookingError({ provider: 'square', code: 'TIMEOUT', message: 'request timed out' });

/** Fails once with a retryable error, then succeeds. */
function failsOnce() {
  const state = { calls: 0 };
  const run = async (): Promise<Booking> => {
    state.calls += 1;
    if (state.calls < 2) throw lostResponse();
    return fakeBooking('created');
  };
  return { state, run };
}

describe('withRetry: a create is replayed only when the provider dedupes it', () => {
  const NO_WAIT = { sleep: async () => {} };
  const INPUT = { title: 't', range: RANGE };

  it('does NOT retry createBooking with an idempotencyKey the adapter ignores', async () => {
    const { state, run } = failsOnce();
    const wrapped = withRetry(fakeClient(false, { createBooking: run }), NO_WAIT);
    await expect(
      wrapped.createBooking({ ...INPUT, idempotencyKey: 'key-1' }),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(state.calls).toBe(1);
  });

  it('retries createBooking with an idempotencyKey the adapter honours', async () => {
    const { state, run } = failsOnce();
    const wrapped = withRetry(fakeClient(true, { createBooking: run }), NO_WAIT);
    const booking = await wrapped.createBooking({ ...INPUT, idempotencyKey: 'key-1' });
    expect(booking.id).toBe('created');
    expect(state.calls).toBe(2);
  });

  it('does not retry createBooking without a key, whatever the capability', async () => {
    const { state, run } = failsOnce();
    const wrapped = withRetry(fakeClient(true, { createBooking: run }), NO_WAIT);
    await expect(wrapped.createBooking(INPUT)).rejects.toMatchObject({ code: 'TIMEOUT' });
    expect(state.calls).toBe(1);
  });

  it('unsafeRetryCreates still retries createBooking unconditionally', async () => {
    const { state, run } = failsOnce();
    const wrapped = withRetry(fakeClient(false, { createBooking: run }), {
      ...NO_WAIT,
      unsafeRetryCreates: true,
    });
    await expect(wrapped.createBooking(INPUT)).resolves.toMatchObject({ id: 'created' });
    expect(state.calls).toBe(2);
  });

  // No adapter forwards an idempotency key on enrolment (Acuity, Booker and
  // Mindbody are the three that enrol, and none reads `input.idempotencyKey`).
  const ENROLMENT = { classId: 'C1', customer: { email: 'a@b.com' }, idempotencyKey: 'key-1' };

  it.each([false, true])(
    'does NOT retry enrollInClass with an idempotencyKey (capabilities.idempotency %s)',
    async (idempotency) => {
      const { state, run } = failsOnce();
      const wrapped = withRetry(fakeClient(idempotency, { enrollInClass: run }), NO_WAIT);
      await expect(wrapped.enrollInClass!(ENROLMENT)).rejects.toMatchObject({ code: 'TIMEOUT' });
      expect(state.calls).toBe(1);
    },
  );

  it('unsafeRetryCreates still retries enrollInClass', async () => {
    const { state, run } = failsOnce();
    const wrapped = withRetry(fakeClient(false, { enrollInClass: run }), {
      ...NO_WAIT,
      unsafeRetryCreates: true,
    });
    await expect(wrapped.enrollInClass!(ENROLMENT)).resolves.toMatchObject({ id: 'created' });
    expect(state.calls).toBe(2);
  });
});

// --- 6. Provider ids that are also Object.prototype property names ----------

const PROTOTYPE_NAMES = ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf'];
const asProvider = (id: string): ProviderId => id as ProviderId;

/** What a call did: its value, or the kind and message of what it threw. */
function outcomeOf(fn: () => unknown): unknown {
  try {
    return { value: fn() };
  } catch (err) {
    return { threw: (err as Error).constructor.name, message: (err as Error).message };
  }
}

/** What `connectionFor` says about a provider id it has no wiring for. */
const unknownProvider = (name: string): { code: string; message: string } => ({
  code: 'INVALID_INPUT',
  message: `[${name}] INVALID_INPUT: Unknown provider '${name}'.`,
});

class MemoryStore implements ConnectionStore {
  readonly rows = new Map<string, ConnectionRecord>();
  readonly get = vi.fn(async (tenantId: string, provider: ProviderId) =>
    this.rows.get(`${tenantId}::${provider}`),
  );
  async put(tenantId: string, provider: ProviderId, record: ConnectionRecord): Promise<void> {
    this.rows.set(`${tenantId}::${provider}`, record);
  }
  async delete(tenantId: string, provider: ProviderId): Promise<void> {
    this.rows.delete(`${tenantId}::${provider}`);
  }
}

describe('provider ids are looked up as own properties only', () => {
  it('gives an id that is no provider at all a defined answer, never a raw TypeError', () => {
    // These helpers take a provider id straight from caller input (a route
    // param, a stored row). An unknown one has no credential sets: that is an
    // empty answer, not `undefined.map`.
    const unknown = asProvider('nope');
    expect(authKinds(unknown)).toEqual([]);
    expect(requiredCredentials(unknown)).toEqual([]);
    expect(requiredCredentials(unknown, 'oauth')).toEqual([]);
    expect(matchCredentialSet(unknown, { accessToken: 'x' })).toBeUndefined();
    // Nothing is known about its fields, so nothing is assumed safe to show.
    expect(isSecretField(unknown, 'accessToken')).toBe(true);
  });

  describe.each(PROTOTYPE_NAMES)('%s', (name) => {
    const id = asProvider(name);
    const unknown = asProvider('nope');

    it('connectionFor refuses it as an unknown provider, without touching the store', async () => {
      const reference = await settled(
        connectionFor({ tenantId: 't1', provider: unknown, store: new MemoryStore() }),
      );
      expect(reference).toMatchObject(unknownProvider('nope'));

      const store = new MemoryStore();
      const err = await settled(connectionFor({ tenantId: 't1', provider: id, store }));
      expect(err).toBeInstanceOf(UnibookingError);
      expect(err).toMatchObject(unknownProvider(name));
      expect(store.get).not.toHaveBeenCalled();
    });

    it('connectionFor refuses it the same way once a record is stored under that id', async () => {
      const store = new MemoryStore();
      await store.put('t1', id, { provider: id, fields: { accessToken: 'x', apiKey: 'y' } });
      const err = await settled(connectionFor({ tenantId: 't1', provider: id, store }));
      expect(err).toBeInstanceOf(UnibookingError);
      expect(err).toMatchObject(unknownProvider(name));
    });

    it('authKinds treats it like any other unknown provider', () => {
      expect(outcomeOf(() => authKinds(id))).toEqual(outcomeOf(() => authKinds(unknown)));
    });

    it('requiredCredentials treats it like any other unknown provider', () => {
      expect(outcomeOf(() => requiredCredentials(id))).toEqual(
        outcomeOf(() => requiredCredentials(unknown)),
      );
      expect(outcomeOf(() => requiredCredentials(id, 'oauth'))).toEqual(
        outcomeOf(() => requiredCredentials(unknown, 'oauth')),
      );
    });

    it('matchCredentialSet treats it like any other unknown provider', () => {
      expect(outcomeOf(() => matchCredentialSet(id, { accessToken: 'x' }))).toEqual(
        outcomeOf(() => matchCredentialSet(unknown, { accessToken: 'x' })),
      );
    });

    it('isSecretField treats it like any other unknown provider', () => {
      expect(outcomeOf(() => isSecretField(id, 'accessToken'))).toEqual(
        outcomeOf(() => isSecretField(unknown, 'accessToken')),
      );
      expect(outcomeOf(() => isSecretField(id, 'length'))).toEqual(
        outcomeOf(() => isSecretField(unknown, 'length')),
      );
    });
  });

  it('still resolves every real provider', () => {
    expect(authKinds('acuity')).toEqual(['keys', 'oauth']);
    expect(requiredCredentials('square').map((f) => f.key)).toEqual(['accessToken', 'locationId']);
    expect(matchCredentialSet('acuity', { accessToken: 'x' })?.kind).toBe('oauth');
    expect(isSecretField('google', 'calendarId')).toBe(false);
  });
});

// --- 7. verifyWixWebhook: a jwt that is not a string ------------------------

describe('verifyWixWebhook: a jwt that is not a string', () => {
  const { publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

  it('returns null for a malformed JWT (the reference result)', async () => {
    expect(await verifyWixWebhook({ jwt: 'not-a-jwt', publicKey: pem })).toBeNull();
    expect(await verifyWixWebhook({ jwt: '', publicKey: pem })).toBeNull();
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a number', 42],
    ['a boolean', true],
    ['an object', { header: 'x' }],
    ['an array', ['a.b.c']],
    ['a Buffer', Buffer.from('a.b.c')],
  ])('returns null for %s, without throwing', async (_label, jwt) => {
    const result = await settled(
      verifyWixWebhook({ jwt: jwt as unknown as string, publicKey: pem }),
    );
    expect(result).toEqual({ resolved: null });
  });

  it('returns null when jwt is missing altogether', async () => {
    const input = { publicKey: pem } as unknown as Parameters<typeof verifyWixWebhook>[0];
    expect(await settled(verifyWixWebhook(input))).toEqual({ resolved: null });
  });
});

// --- 8. isInstant / assertValidRange: impossible calendar dates --------------

describe('isInstant: a day that does not exist', () => {
  it.each([
    '2026-02-30T10:00:00Z',
    '2026-02-31T10:00:00Z',
    '2026-04-31T10:00:00Z',
    '2026-06-31T10:00:00+05:30',
    '2026-09-31T10:00:00.250-07:00',
    '2026-11-31T23:59:59Z',
    '2027-02-29T10:00:00Z', // 2027 is not a leap year
    '1900-02-29T10:00:00Z', // divisible by 100 but not 400
    '2100-02-29T10:00Z',
  ])('rejects %s', (s) => {
    expect(isInstant(s)).toBe(false);
  });

  it.each([
    '2028-02-29T10:00:00Z', // leap day
    '2000-02-29T00:00:00Z', // divisible by 400
    '0000-02-29T00:00:00Z', // year 0 is a leap year in the proleptic calendar
    '2026-02-28T10:00:00Z',
    '2026-01-31T10:00:00Z',
    '2026-04-30T10:00:00+05:30',
    '2026-12-31T23:59:59.999Z',
    '2026-07-20T10:00:00-07:00',
    '2026-07-20T10:00:00.123456+05:30',
    '2026-07-20T10:00Z',
    '2026-07-20t10:00:00z',
    '2026-07-20T24:00:00Z', // accepted before this fix; out of its scope
  ])('still accepts %s', (s) => {
    expect(isInstant(s)).toBe(true);
  });

  it.each(['2026-07-20T15:00:00', 'not a date', '2026-13-01T10:00:00Z', '2026-01-32T10:00:00Z'])(
    'still rejects %s',
    (s) => {
      expect(isInstant(s)).toBe(false);
    },
  );
});

describe('assertValidRange: a day that does not exist', () => {
  const invalid = (range: { start: string; end: string }): unknown => {
    try {
      assertValidRange(range, 'google');
      return undefined;
    } catch (err) {
      return err;
    }
  };

  it('rejects an impossible start date instead of rolling it into the next month', () => {
    const err = invalid({ start: '2026-02-31T10:00:00Z', end: '2026-03-05T10:00:00Z' });
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
    expect((err as Error).message).toContain('range.start');
  });

  it('rejects an impossible end date', () => {
    const err = invalid({ start: '2026-04-30T10:00:00+05:30', end: '2026-04-31T10:00:00+05:30' });
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
    expect((err as Error).message).toContain('range.end');
  });

  it('still accepts real dates, the leap day included', () => {
    expect(invalid({ start: '2028-02-29T10:00:00Z', end: '2028-02-29T11:00:00Z' })).toBeUndefined();
    expect(
      invalid({ start: '2026-01-31T23:30:00-07:00', end: '2026-02-01T00:30:00-07:00' }),
    ).toBeUndefined();
    expect(
      invalid({ start: '2026-07-20T10:00:00.500Z', end: '2026-07-20T10:30:00.500Z' }),
    ).toBeUndefined();
  });
});

// --- 9. http: dot segments in a request path --------------------------------

describe('http: a dot segment in a relative path', () => {
  function recordingHttp() {
    const urls: string[] = [];
    const fetchImpl: typeof fetch = async (url) => {
      urls.push(String(url));
      return new Response('{"ok":true}', { status: 200, headers: JSON_HEADERS });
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

  const DOT_SEGMENTS = [
    '.',
    '..',
    '%2e',
    '%2E',
    '%2e%2e',
    '%2E%2E',
    '%2e%2E',
    '.%2e',
    '.%2E',
    '%2e.',
  ];

  it.each(DOT_SEGMENTS)('refuses %s as the last segment, before auth and fetch', async (dots) => {
    const { http, urls, auth } = recordingHttp();
    const err = await settled(
      http.request(CREDS, { method: 'DELETE', path: `calendars/work/events/${dots}` }),
    );
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err).toMatchObject({ code: 'INVALID_INPUT', provider: 'google' });
    expect(auth).not.toHaveBeenCalled();
    expect(urls).toEqual([]);
  });

  it.each([
    'calendars/../events/E1',
    '../events/E1',
    '/../events/E1',
    'calendars/./events/E1',
    'calendars/work/events/..?sendUpdates=all',
    'calendars/work/events/%2E%2E/',
    'calendars/work/events/..#frag',
    'calendars/work/events\\..',
    'calendars/work/events/.\t.',
  ])('refuses %j', async (path) => {
    const { http, urls, auth } = recordingHttp();
    const err = await settled(http.request(CREDS, { path }));
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
    expect(auth).not.toHaveBeenCalled();
    expect(urls).toEqual([]);
  });

  it.each([
    ['calendars/a.b/events/event.ics', 'https://api.test/v3/calendars/a.b/events/event.ics'],
    ['users/me%40x.com/events', 'https://api.test/v3/users/me%40x.com/events'],
    ['users/me@x.com/events', 'https://api.test/v3/users/me@x.com/events'],
    ['files/...', 'https://api.test/v3/files/...'],
    ['files/..hidden', 'https://api.test/v3/files/..hidden'],
    ['files/.hidden', 'https://api.test/v3/files/.hidden'],
    ['files/a..', 'https://api.test/v3/files/a..'],
    ['files/%2efoo', 'https://api.test/v3/files/%2efoo'],
    ['.well-known/caldav', 'https://api.test/v3/.well-known/caldav'],
    ['/calendars/work/events', 'https://api.test/v3/calendars/work/events'],
    // Only the path is normalised by the URL parser, so only the path is checked.
    ['events?range=..&q=a/../b', 'https://api.test/v3/events?range=..&q=a/../b'],
  ])('still sends %s', async (path, expected) => {
    const { http, urls } = recordingHttp();
    await http.request(CREDS, { path });
    expect(urls).toEqual([expected]);
  });

  it('leaves an absolute URL to the same-origin check', async () => {
    const { http, urls } = recordingHttp();
    await http.request(CREDS, { path: 'https://api.test/v3/calendars/work/events?pageToken=abc' });
    expect(urls).toEqual(['https://api.test/v3/calendars/work/events?pageToken=abc']);
  });

  it("cancelBooking('..') no longer reaches the parent collection", async () => {
    const requests: Array<{ method: string; url: string }> = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      requests.push({ method: init?.method ?? 'GET', url: String(url) });
      return new Response(null, { status: 204 });
    };
    const client = google({ accessToken: 't', calendarId: 'work' }, { fetch: fetchImpl });
    const err = await settled(client.cancelBooking('..'));
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
    expect(requests).toEqual([]);
  });
});
