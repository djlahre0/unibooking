import { describe, expect, it, vi } from 'vitest';
import type { Booking, BookingClient, Capabilities, ProviderId } from '../src/types';
import { UnibookingError, type ErrorCode } from '../src/errors';
import { withRetry } from '../src/retry';
import { withAutoRefresh, type OAuthClient, type OAuthTokens } from '../src/oauth/core';
import { connectionFor, type ConnectionRecord, type ConnectionStore } from '../src/connections';
import { booker } from '../src/adapters/booker';
import { boulevard } from '../src/adapters/boulevard';
import { calendly } from '../src/adapters/calendly';
import { google } from '../src/adapters/google';

/**
 * Regression tests for the findings of the final 2026-11-30 code review.
 * Each asserts the corrected behaviour.
 *
 * The OAuth hand-off under test is process-wide and keyed by provider and
 * refresh token, so every withAutoRefresh test below uses a refresh token no
 * other test uses.
 */

const JSON_HEADERS = { 'content-type': 'application/json' };
const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

/** What `p` threw, or undefined if it resolved. */
const failure = (p: Promise<unknown>): Promise<any> =>
  p.then(
    () => undefined,
    (err: unknown) => err,
  );

/** A fetch that hangs until its signal aborts, as a stalled server does. */
const hang = (init: RequestInit | undefined): Promise<Response> =>
  new Promise((_, reject) => {
    init?.signal?.addEventListener('abort', () =>
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
    );
  });

const NO_WAIT = { sleep: async () => {} };

// --- 1. Booker getBooking: a walk cut short by the page cap ------------------

describe('booker getBooking: a lookup cut short by its page cap is not NOT_FOUND', () => {
  /** FindAppointments answering full pages (PageSize rows) up to `lastFullPage`,
   *  then empty ones. Rows never include the id being looked up. */
  function fullPages(lastFullPage: number) {
    const pages: number[] = [];
    const fetchImpl: typeof fetch = async (url, init) => {
      expect(String(url)).toBe('https://api.booker.com/v4.1/merchant/appointments');
      const body = JSON.parse(String(init?.body));
      pages.push(body.PageNumber);
      const rows =
        body.PageNumber <= lastFullPage
          ? Array.from({ length: body.PageSize }, (_, i) => ({ ID: body.PageNumber * 1_000 + i }))
          : [];
      return json(200, { Results: rows });
    };
    const client = booker(
      { accessToken: 't', subscriptionKey: 'sub', locationId: 'L1', timezone: 'America/Chicago' },
      { fetch: fetchImpl },
    );
    return { client, pages };
  }

  it('reports UNSUPPORTED, saying the search was cut short, when every allowed page was full', async () => {
    const { client, pages } = fullPages(1_000);
    const err = await failure(client.getBooking('missing-id'));
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err.code).toBe('UNSUPPORTED');
    expect(err.message).toMatch(/cut short/);
    expect(err.message).toMatch(/may still exist/);
    expect(err.message).toContain('missing-id');
    // The cap still bounds the walk: 40 pages, and not one more.
    expect(pages).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
  });

  it('still reports NOT_FOUND when the list ends (an empty page) within the cap', async () => {
    const { client, pages } = fullPages(39);
    const err = await failure(client.getBooking('missing-id'));
    expect(err?.code).toBe('NOT_FOUND');
    expect(pages).toHaveLength(40);
  });
});

// --- 2. Calendly reschedule: the create step loses its response -------------

describe('calendly reschedule: a create whose outcome is unknown is not re-run', () => {
  const CAL = 'https://api.calendly.com';
  const EVENT_TYPE = `${CAL}/event_types/SVC1`;
  const NEW = { start: '2026-07-21T18:00:00Z', end: '2026-07-21T18:30:00Z' };
  const event = (id: string, start = '2026-07-20T22:00:00Z') => ({
    uri: `${CAL}/scheduled_events/${id}`,
    name: 'Consultation',
    status: 'active',
    start_time: start,
    end_time: '2026-07-20T22:30:00Z',
    event_type: EVENT_TYPE,
  });

  /** A Calendly whose create answers with `onCreate` on the first POST and
   *  books normally after that. Records every request as "METHOD /path". */
  function world(onCreate: (init: RequestInit | undefined) => Promise<Response>) {
    const calls: string[] = [];
    let creates = 0;
    const fetchImpl: typeof fetch = async (url, init) => {
      const u = new URL(String(url));
      const key = `${init?.method ?? 'GET'} ${u.pathname}`;
      calls.push(key);
      switch (key) {
        case 'GET /scheduled_events/EVT1':
          return json(200, { resource: event('EVT1') });
        case 'GET /scheduled_events/EVT1/invitees':
          return json(200, {
            collection: [{ uri: `${CAL}/i/INV1`, email: 'bo@x.com', name: 'Bo', status: 'active' }],
            pagination: {},
          });
        case 'POST /invitees':
          creates += 1;
          if (creates === 1) return onCreate(init);
          return json(201, { resource: event('EVT2', NEW.start) });
        case 'POST /scheduled_events/EVT1/cancellation':
          return json(201, {});
        default:
          return json(404, { title: 'Not Found' });
      }
    };
    return { fetchImpl, calls };
  }

  const cases: Array<[string, (init: RequestInit | undefined) => Promise<Response>, ErrorCode]> = [
    [
      'a dropped connection',
      async () => Promise.reject(new TypeError('socket hang up')),
      'NETWORK',
    ],
    ['a client-side timeout', hang, 'TIMEOUT'],
    ['a 503', async () => json(503, { title: 'Service Unavailable' }), 'UPSTREAM'],
    [
      'a 201 whose body cannot be read',
      async () => new Response('<html>', { status: 201, headers: JSON_HEADERS }),
      'UPSTREAM',
    ],
  ];

  it.each(cases)(
    'after %s, sends the create once and reports CONFLICT naming the original',
    async (_label, onCreate, cause) => {
      const { fetchImpl, calls } = world(onCreate);
      const client = withRetry(
        calendly({ token: 't', user: `${CAL}/users/U1` }, { fetch: fetchImpl, timeoutMs: 20 }),
        NO_WAIT,
      );
      const err = await failure(client.updateBooking('EVT1', { range: NEW }));
      expect(err).toBeInstanceOf(UnibookingError);
      expect(err.code).toBe('CONFLICT');
      expect(err.message).toMatch(/outcome (is )?unknown/i);
      expect(err.message).toContain('EVT1');
      expect((err.cause as UnibookingError).code).toBe(cause);
      // Exactly one create, and the original was left alone.
      expect(calls.filter((c) => c === 'POST /invitees')).toHaveLength(1);
      expect(calls).not.toContain('POST /scheduled_events/EVT1/cancellation');
    },
  );

  it.each<[string, number]>([
    ['a 408 (the server never acted)', 408],
    ['a 429', 429],
  ])('after %s, leaves the error retryable, so the reschedule runs again', async (_l, status) => {
    const { fetchImpl, calls } = world(async () => json(status, { title: 'nope' }));
    const client = withRetry(
      calendly({ token: 't', user: `${CAL}/users/U1` }, { fetch: fetchImpl }),
      NO_WAIT,
    );
    const b = await client.updateBooking('EVT1', { range: NEW });
    expect(b.id).toBe('EVT2');
    expect(calls.filter((c) => c === 'POST /invitees')).toHaveLength(2);
    expect(calls.filter((c) => c === 'POST /scheduled_events/EVT1/cancellation')).toHaveLength(1);
  });

  it('leaves a plain createBooking failure as it was, and still sends it once', async () => {
    const { fetchImpl, calls } = world(async () => Promise.reject(new TypeError('socket hang up')));
    const client = withRetry(
      calendly({ token: 't', user: `${CAL}/users/U1` }, { fetch: fetchImpl }),
      NO_WAIT,
    );
    const err = await failure(
      client.createBooking({
        title: 'Consultation',
        range: NEW,
        serviceId: EVENT_TYPE,
        customer: { email: 'bo@x.com' },
      }),
    );
    expect(err?.code).toBe('NETWORK');
    expect(calls).toEqual(['POST /invitees']);
  });
});

// --- 3. withRetry cancelBooking: a 408 is not a lost response ---------------

describe('withRetry cancelBooking: only an unanswered or 5xx attempt may have landed', () => {
  const CAPS = { idempotency: false } as Capabilities;
  const booking = (id: string): Booking => ({
    id,
    provider: 'square',
    title: 't',
    range: { start: '2026-07-20T00:00:00Z', end: '2026-07-20T01:00:00Z' },
    status: 'confirmed',
    raw: {},
  });
  function cancelling(errors: UnibookingError[]) {
    const state = { calls: 0 };
    const client: BookingClient = {
      id: 'square',
      capabilities: CAPS,
      createBooking: async () => booking('new'),
      getBooking: async (id) => booking(id),
      updateBooking: async (id) => booking(id),
      cancelBooking: async () => {
        const err = errors[state.calls];
        state.calls += 1;
        if (err) throw err;
      },
      listBookings: async () => ({ bookings: [] }),
      searchAvailability: async () => [],
      checkConnection: async () => ({ ok: true, raw: {} }),
    };
    return { client: withRetry(client, NO_WAIT), state };
  }
  const err = (code: ErrorCode, httpStatus?: number) =>
    new UnibookingError({
      provider: 'square',
      code,
      message: `simulated ${code}`,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    });

  it('rejects NOT_FOUND when a 408 is followed by a 404', async () => {
    const { client, state } = cancelling([err('TIMEOUT', 408), err('NOT_FOUND', 404)]);
    await expect(client.cancelBooking('wrong-id')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(state.calls).toBe(2);
  });

  it('still resolves when a client-side TIMEOUT (no httpStatus) is followed by a 404', async () => {
    const { client, state } = cancelling([err('TIMEOUT'), err('NOT_FOUND', 404)]);
    await expect(client.cancelBooking('B1')).resolves.toBeUndefined();
    expect(state.calls).toBe(2);
  });

  it('still resolves when a 5xx is followed by a 404', async () => {
    const { client } = cancelling([err('UPSTREAM', 502), err('NOT_FOUND', 404)]);
    await expect(client.cancelBooking('B1')).resolves.toBeUndefined();
  });

  it('still resolves when a 2xx whose body could not be read is followed by a 404', async () => {
    // The server answered success, so it did act.
    const { client } = cancelling([err('UPSTREAM', 200), err('NOT_FOUND', 404)]);
    await expect(client.cancelBooking('B1')).resolves.toBeUndefined();
  });

  it('still resolves when an unanswered attempt follows a 408, then a 404', async () => {
    const { client } = cancelling([err('TIMEOUT', 408), err('NETWORK'), err('NOT_FOUND', 404)]);
    await expect(client.cancelBooking('B1')).resolves.toBeUndefined();
  });

  it('works through a real adapter: DELETE answered 408, then 404', async () => {
    const statuses = [408, 404];
    const fetchImpl: typeof fetch = async () =>
      json(statuses.shift()!, { error: { message: 'status' } });
    const client = withRetry(google({ accessToken: 't' }, { fetch: fetchImpl }), NO_WAIT);
    await expect(client.cancelBooking('wrong-id')).rejects.toMatchObject({
      code: 'NOT_FOUND',
      httpStatus: 404,
    });
  });
});

// --- 4. withAutoRefresh: refreshed tokens survive across instances ----------

const FIXED = Date.parse('2026-08-08T12:00:00Z');
const HOUR = 3_600_000;

/** Stored tokens that are already stale, carrying refresh token `rt`. */
const staleWith = (rt: string): OAuthTokens => ({
  accessToken: 'old-at',
  refreshToken: rt,
  expiresAt: new Date(FIXED).toISOString(),
  raw: {},
});

/** A token endpoint that rotates: each refresh token works exactly once. */
function rotatingProvider(provider: ProviderId = 'calendly', ttlMs: number | undefined = HOUR) {
  const spent = new Set<string>();
  let minted = 0;
  const refresh = vi.fn(async (rt: string): Promise<OAuthTokens> => {
    if (spent.has(rt)) {
      throw new UnibookingError({ provider, code: 'AUTH', message: 'invalid_grant' });
    }
    spent.add(rt);
    minted += 1;
    return {
      accessToken: `${rt}-at-${minted}`,
      refreshToken: `${rt}-next-${minted}`,
      ...(ttlMs !== undefined ? { expiresAt: new Date(FIXED + ttlMs).toISOString() } : {}),
      raw: {},
    };
  });
  return { oauth: { provider, refresh } as unknown as OAuthClient, refresh };
}

type Resolve = () => Promise<{ token: string }>;

function instance(
  oauth: OAuthClient,
  rt: string,
  onRefresh: (t: OAuthTokens) => void | Promise<void>,
  now: () => number = () => FIXED,
): Resolve {
  return withAutoRefresh({
    oauth,
    tokens: staleWith(rt),
    onRefresh,
    toCreds: (t) => ({ token: t.accessToken }),
    now,
  }) as Resolve;
}

describe('withAutoRefresh: a refresh is handed to later instances until one saves it', () => {
  it('hands the refreshed tokens to an instance arriving while the first write is still running', async () => {
    const { oauth, refresh } = rotatingProvider();
    let writeStarted!: () => void;
    const started = new Promise<void>((r) => (writeStarted = r));
    let finishWrite!: () => void;
    const writeGate = new Promise<void>((r) => (finishWrite = r));
    const savedByA: OAuthTokens[] = [];
    const a = instance(oauth, 'gap-rt', async (t) => {
      writeStarted();
      await writeGate;
      savedByA.push(t);
    });
    const pendingA = a();
    await started; // the provider has answered; A is writing

    const savedByB: OAuthTokens[] = [];
    const b = instance(oauth, 'gap-rt', (t) => {
      savedByB.push(t);
    });
    await expect(b()).resolves.toEqual({ token: 'gap-rt-at-1' });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(savedByB.map((t) => t.refreshToken)).toEqual(['gap-rt-next-1']);

    finishWrite();
    await expect(pendingA).resolves.toEqual({ token: 'gap-rt-at-1' });
    expect(savedByA.map((t) => t.refreshToken)).toEqual(['gap-rt-next-1']);
  });

  it('hands tokens whose write failed to the next instance, which saves them itself', async () => {
    const { oauth, refresh } = rotatingProvider();
    const a = instance(oauth, 'unsaved-rt', async () => {
      throw new Error('db down');
    });
    await expect(a()).rejects.toThrow('db down');

    const saved: OAuthTokens[] = [];
    const b = instance(oauth, 'unsaved-rt', (t) => {
      saved.push(t);
    });
    await expect(b()).resolves.toEqual({ token: 'unsaved-rt-at-1' });
    // No second refresh: a rotating provider would have answered invalid_grant.
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(saved.map((t) => t.refreshToken)).toEqual(['unsaved-rt-next-1']);
  });

  it('keeps handing them on while each instance fails to save them', async () => {
    const { oauth, refresh } = rotatingProvider();
    const failing = vi.fn(async () => {
      throw new Error('db down');
    });
    await expect(instance(oauth, 'still-unsaved-rt', failing)()).rejects.toThrow('db down');
    await expect(instance(oauth, 'still-unsaved-rt', failing)()).rejects.toThrow('db down');
    const saved: Array<string | undefined> = [];
    await expect(
      instance(oauth, 'still-unsaved-rt', (t) => {
        saved.push(t.refreshToken);
      })(),
    ).resolves.toEqual({ token: 'still-unsaved-rt-at-1' });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(saved).toEqual(['still-unsaved-rt-next-1']);
  });

  it('stops handing them on once an instance has saved them', async () => {
    let minted = 0;
    const refresh = vi.fn(async (rt: string): Promise<OAuthTokens> => ({
      accessToken: `at-${++minted}`,
      refreshToken: rt,
      expiresAt: new Date(FIXED + HOUR).toISOString(),
      raw: {},
    }));
    const oauth = { provider: 'google', refresh } as unknown as OAuthClient;
    await expect(instance(oauth, 'saved-rt', () => {})()).resolves.toEqual({ token: 'at-1' });
    // A later instance built from tokens loaded before that save refreshes on
    // its own, as the JSDoc says: the store already has the new tokens.
    await expect(instance(oauth, 'saved-rt', () => {})()).resolves.toEqual({ token: 'at-2' });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('does not let the first instance re-write tokens another instance already saved', async () => {
    const { oauth } = rotatingProvider();
    const writesByA: string[] = [];
    let aFails = true;
    const a = instance(oauth, 'resave-rt', async (t) => {
      writesByA.push(t.accessToken);
      if (aFails) throw new Error('db down');
    });
    await expect(a()).rejects.toThrow('db down');
    const attemptsByA = writesByA.length;
    await expect(instance(oauth, 'resave-rt', () => {})()).resolves.toEqual({
      token: 'resave-rt-at-1',
    });
    aFails = false;
    // B saved them, so A hands them out without writing them a second time
    // (which could overwrite whatever B's client has stored since).
    await expect(a()).resolves.toEqual({ token: 'resave-rt-at-1' });
    expect(writesByA).toHaveLength(attemptsByA);
  });

  it('never hands a failed provider refresh to a later instance', async () => {
    let calls = 0;
    const refresh = vi.fn(async (): Promise<OAuthTokens> => {
      calls += 1;
      if (calls === 1) throw new Error('token endpoint blip');
      return { accessToken: 'second-at', expiresAt: new Date(FIXED + HOUR).toISOString(), raw: {} };
    });
    const oauth = { provider: 'calendly', refresh } as unknown as OAuthClient;
    await expect(instance(oauth, 'failed-rt', () => {})()).rejects.toThrow('token endpoint blip');
    await expect(instance(oauth, 'failed-rt', () => {})()).resolves.toEqual({ token: 'second-at' });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('keeps unsaved tokens for at most an hour, even when the access token lives longer', async () => {
    const { oauth, refresh } = rotatingProvider('calendly', 2 * HOUR);
    const clock = { now: FIXED };
    const now = () => clock.now;
    const failing = async () => {
      throw new Error('db down');
    };
    await expect(instance(oauth, 'capped-rt', failing, now)()).rejects.toThrow('db down');
    // Just inside the hour: still handed on (and still unsaved).
    clock.now = FIXED + HOUR - 1;
    await expect(instance(oauth, 'capped-rt', failing, now)()).rejects.toThrow('db down');
    expect(refresh).toHaveBeenCalledTimes(1);
    // At the hour: dropped, so this instance refreshes on its own, and the
    // rotating provider refuses the spent token.
    clock.now = FIXED + HOUR;
    const err = await failure(instance(oauth, 'capped-rt', () => {}, now)());
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(err?.code).toBe('AUTH');
  });

  it('keeps them no longer than the access token lives, when that is under an hour', async () => {
    const { oauth, refresh } = rotatingProvider('calendly', 10 * 60_000);
    const clock = { now: FIXED };
    const now = () => clock.now;
    const failing = async () => {
      throw new Error('db down');
    };
    await expect(instance(oauth, 'short-rt', failing, now)()).rejects.toThrow('db down');
    clock.now = FIXED + 10 * 60_000;
    await failure(instance(oauth, 'short-rt', () => {}, now)());
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('keeps tokens with no expiry for at most an hour', async () => {
    const { oauth, refresh } = rotatingProvider('calendly', undefined);
    const clock = { now: FIXED };
    const now = () => clock.now;
    const failing = async () => {
      throw new Error('db down');
    };
    await expect(instance(oauth, 'no-expiry-rt', failing, now)()).rejects.toThrow('db down');
    clock.now = FIXED + HOUR - 1;
    await expect(instance(oauth, 'no-expiry-rt', failing, now)()).rejects.toThrow('db down');
    expect(refresh).toHaveBeenCalledTimes(1);
    clock.now = FIXED + HOUR;
    await failure(instance(oauth, 'no-expiry-rt', () => {}, now)());
    expect(refresh).toHaveBeenCalledTimes(2);
  });
});

describe('withAutoRefresh: onRefresh is retried within the call', () => {
  it('succeeds when the write fails twice and then works', async () => {
    const { oauth, refresh } = rotatingProvider();
    let failures = 2;
    const onRefresh = vi.fn(async () => {
      if (failures-- > 0) throw new Error('db blip');
    });
    await expect(instance(oauth, 'blip-rt', onRefresh)()).resolves.toEqual({
      token: 'blip-rt-at-1',
    });
    expect(onRefresh).toHaveBeenCalledTimes(3);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it('fails the request after three attempts', async () => {
    const { oauth } = rotatingProvider();
    const onRefresh = vi.fn(async () => {
      throw new Error('db down');
    });
    await expect(instance(oauth, 'three-rt', onRefresh)()).rejects.toThrow('db down');
    expect(onRefresh).toHaveBeenCalledTimes(3);
  });

  it("does not retry the library's own refusal to write", async () => {
    const { oauth } = rotatingProvider();
    const onRefresh = vi.fn(async () => {
      throw new UnibookingError({ provider: 'calendly', code: 'AUTH', message: 'disconnected' });
    });
    await expect(instance(oauth, 'refused-rt', onRefresh)()).rejects.toMatchObject({
      code: 'AUTH',
    });
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});

describe('connectionFor: refreshed tokens survive a failed store write across clients', () => {
  class Store implements ConnectionStore {
    readonly rows = new Map<string, ConnectionRecord>();
    failWrites = 0;
    putAttempts = 0;
    async get(t: string, p: ProviderId) {
      return this.rows.get(`${t}::${p}`);
    }
    async put(t: string, p: ProviderId, record: ConnectionRecord) {
      this.putAttempts += 1;
      if (this.failWrites > 0) {
        this.failWrites -= 1;
        throw new Error('database unavailable');
      }
      this.rows.set(`${t}::${p}`, record);
    }
    async delete(t: string, p: ProviderId) {
      this.rows.delete(`${t}::${p}`);
    }
  }
  const APP = { clientId: 'cid', clientSecret: 'csecret', redirectUri: 'https://app.test/cb' };

  /** A rotating Calendly token endpoint and an API that accepts only the
   *  newest access token. */
  function calendlyWorld(rt: string) {
    const store = new Store();
    store.rows.set('t1::calendly', {
      provider: 'calendly',
      tokens: {
        accessToken: 'old',
        refreshToken: rt,
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
        raw: {},
      },
    });
    const spent = new Set<string>();
    let minted = 0;
    const tokenFetch: typeof fetch = async (_url, init) => {
      const sent = JSON.parse(String(init?.body)).refresh_token as string;
      if (spent.has(sent)) return json(400, { error: 'invalid_grant' });
      spent.add(sent);
      minted += 1;
      return json(200, {
        access_token: `${rt}-at-${minted}`,
        refresh_token: `${rt}-next-${minted}`,
        expires_in: 7200,
      });
    };
    const apiFetch: typeof fetch = async (_url, init) =>
      new Headers(init?.headers).get('authorization') === `Bearer ${rt}-at-1`
        ? json(200, {
            resource: {
              uri: 'https://api.calendly.com/scheduled_events/EVT1',
              start_time: '2026-07-20T22:00:00Z',
              end_time: '2026-07-20T22:30:00Z',
              status: 'active',
            },
          })
        : json(401, { title: 'Unauthenticated' });
    const open = () =>
      connectionFor({
        tenantId: 't1',
        provider: 'calendly',
        store,
        app: { ...APP, fetch: tokenFetch },
        clientOptions: { fetch: apiFetch },
      });
    return { store, open, minted: () => minted };
  }

  it("a client built after one request's writes all failed gets the refreshed tokens", async () => {
    const { store, open, minted } = calendlyWorld('cf-rt');
    store.failWrites = 3; // every attempt of the first request
    const first = await open();
    await expect(first.getBooking('EVT1')).rejects.toThrow(/database unavailable/);
    expect(store.rows.get('t1::calendly')?.tokens?.refreshToken).toBe('cf-rt');

    // The next request builds a fresh client, which loads the retired token.
    const second = await open();
    await expect(second.getBooking('EVT1')).resolves.toMatchObject({ id: 'EVT1' });
    expect(minted()).toBe(1);
    expect(store.rows.get('t1::calendly')?.tokens).toMatchObject({
      accessToken: 'cf-rt-at-1',
      refreshToken: 'cf-rt-next-1',
    });
  });

  it('a store whose first write fails is retried within the same request', async () => {
    const { store, open, minted } = calendlyWorld('cf-once-rt');
    store.failWrites = 1;
    const client = await open();
    await expect(client.getBooking('EVT1')).resolves.toMatchObject({ id: 'EVT1' });
    expect(store.putAttempts).toBe(2);
    expect(minted()).toBe(1);
    expect(store.rows.get('t1::calendly')?.tokens?.refreshToken).toBe('cf-once-rt-next-1');
  });
});

// --- 5. Boulevard: Location.tz missing from the live schema -----------------

describe('boulevard: a failed Location.tz lookup does not break every booking', () => {
  const BLVD_CREDS = {
    businessId: 'biz1',
    locationId: 'urn:blvd:Location:L1',
    apiKey: 'key1',
    apiSecret: 'c2VjcmV0',
  };
  const APPT = {
    id: 'urn:blvd:Appointment:1',
    startAt: '2026-07-20T16:00:00Z',
    endAt: '2026-07-20T16:30:00Z',
    state: 'BOOKED',
    cancelled: false,
    createdAt: '2026-07-01T00:00:00Z',
    cancellation: null,
    client: { id: 'c1', name: 'Jane Doe' },
    appointmentServices: [{ id: 'as1', serviceId: 'svc1', staffId: 'st1' }],
  };
  const CHAIN: Record<string, unknown> = {
    bookingCreate: {
      bookingCreate: { booking: { id: 'bk1', bookingClients: [{ id: 'bc1' }], errors: [] } },
    },
    bookingAddService: { bookingAddService: { bookingService: { id: 'bs1' } } },
    bookingComplete: { bookingComplete: { bookingAppointments: [{ appointment: APPT }] } },
    appointmentRescheduleAvailableTimes: {
      appointmentRescheduleAvailableTimes: {
        availableTimes: [{ bookableTimeId: 'bt-1', startTime: '2026-07-20T16:00:00Z' }],
      },
    },
    appointmentReschedule: { appointmentReschedule: { appointment: APPT } },
  };

  type Seen = { op: string; vars: any };
  /** A Boulevard whose `location(id:)` lookup answers with `onLocation`. */
  function world(onLocation: (init: RequestInit | undefined) => Promise<Response>) {
    const seen: Seen[] = [];
    const fetchImpl: typeof fetch = async (_url, init) => {
      const { query, variables } = JSON.parse(String(init?.body));
      if (query.includes('location(')) {
        seen.push({ op: 'location', vars: variables });
        return onLocation(init);
      }
      const op = Object.keys(CHAIN).find((name) => query.includes(`${name}(`)) ?? 'unknown';
      seen.push({ op, vars: variables });
      return json(200, { data: CHAIN[op] ?? {} });
    };
    const client = boulevard(BLVD_CREDS, { fetch: fetchImpl, timeoutMs: 20 });
    return { client, seen };
  }
  const gqlErrors =
    (...errors: unknown[]) =>
    async () =>
      json(200, { errors });

  const book = (client: BookingClient) =>
    client.createBooking({
      title: 'Haircut',
      range: { start: '2026-07-20T09:00:00-07:00', end: '2026-07-20T09:30:00-07:00' },
      serviceId: 'svc1',
      staffId: 'st1',
      customer: { id: 'c1' },
    });

  const schemaErrors: Array<[string, () => Promise<Response>]> = [
    // graphql-js / Absinthe wording, no extension code: mapped to UPSTREAM.
    [
      '"Cannot query field" (no code)',
      gqlErrors({ message: 'Cannot query field "tz" on type "Location".' }),
    ],
    // graphql-ruby wording and code: also mapped to UPSTREAM.
    [
      "graphql-ruby's undefinedField",
      gqlErrors({
        message: "Field 'tz' doesn't exist on type 'Location'",
        extensions: { code: 'undefinedField' },
      }),
    ],
    // Apollo-style validation code: mapped to INVALID_INPUT.
    [
      'GRAPHQL_VALIDATION_FAILED',
      gqlErrors({
        message: 'Cannot query field "tz" on type "Location".',
        extensions: { code: 'GRAPHQL_VALIDATION_FAILED' },
      }),
    ],
    // A server that answers validation failures with HTTP 400.
    [
      'an HTTP 400',
      async () =>
        json(400, { errors: [{ message: 'Cannot query field "tz" on type "Location".' }] }),
    ],
  ];

  it.each(schemaErrors)(
    'createBooking falls back to the caller offset after %s',
    async (_label, onLocation) => {
      const { client, seen } = world(onLocation);
      await expect(book(client)).resolves.toMatchObject({ id: 'urn:blvd:Appointment:1' });
      expect(seen.map((s) => s.op)).toEqual([
        'location',
        'bookingCreate',
        'bookingAddService',
        'bookingComplete',
      ]);
      expect(seen.find((s) => s.op === 'bookingCreate')!.vars.input.startTime).toBe(
        '2026-07-20T09:00:00',
      );
    },
  );

  it.each(schemaErrors)(
    'a reschedule falls back to the caller offset and forwards range.timezone after %s',
    async (_label, onLocation) => {
      const { client, seen } = world(onLocation);
      await client.updateBooking('urn:blvd:Appointment:1', {
        range: {
          start: '2026-07-20T09:00:00-07:00',
          end: '2026-07-20T09:30:00-07:00',
          timezone: 'America/Los_Angeles',
        },
      });
      const times = seen.find((s) => s.op === 'appointmentRescheduleAvailableTimes')!;
      expect(times.vars.input).toMatchObject({ date: '2026-07-20', tz: 'America/Los_Angeles' });
      expect(seen.map((s) => s.op)).toContain('appointmentReschedule');
    },
  );

  const fatal: Array<[string, (init: RequestInit | undefined) => Promise<Response>, ErrorCode]> = [
    ['HTTP 401', async () => json(401, { message: 'unauthenticated' }), 'AUTH'],
    ['HTTP 403', async () => json(403, { message: 'forbidden' }), 'FORBIDDEN'],
    [
      'a FORBIDDEN GraphQL error',
      gqlErrors({ message: 'Not allowed', extensions: { code: 'FORBIDDEN' } }),
      'FORBIDDEN',
    ],
    ['HTTP 429', async () => json(429, { message: 'slow down' }), 'RATE_LIMIT'],
    [
      'a dropped connection',
      async () => Promise.reject(new TypeError('socket hang up')),
      'NETWORK',
    ],
    ['a stalled request', hang, 'TIMEOUT'],
    ['HTTP 503', async () => json(503, { message: 'unavailable' }), 'UPSTREAM'],
    ['an unrelated GraphQL error', gqlErrors({ message: 'Internal server error' }), 'UPSTREAM'],
  ];

  it.each(fatal)('still fails the booking, before writing, on %s', async (_l, onLocation, code) => {
    const { client, seen } = world(onLocation);
    const err = await failure(book(client));
    expect(err).toBeInstanceOf(UnibookingError);
    expect(err.code).toBe(code);
    expect(seen.map((s) => s.op)).toEqual(['location']);
  });

  it.each(fatal)('still fails a reschedule on %s', async (_l, onLocation, code) => {
    const { client, seen } = world(onLocation);
    const err = await failure(
      client.updateBooking('urn:blvd:Appointment:1', {
        range: { start: '2026-07-20T09:00:00-07:00', end: '2026-07-20T09:30:00-07:00' },
      }),
    );
    expect(err?.code).toBe(code);
    expect(seen.map((s) => s.op)).toEqual(['location']);
  });
});
