import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher, type Dispatcher } from 'undici';
import { wix } from '../../src/adapters/wix';
import { zenoti } from '../../src/adapters/zenoti';
import { vagaro } from '../../src/adapters/vagaro';
import { withRetry } from '../../src/retry';

/**
 * Regression tests for the Wix, Zenoti and Vagaro defects found in the
 * 2026-11-30 audit. Each asserts the corrected behavior so the fix can't
 * silently regress.
 */

const JSON_HEADERS = { 'content-type': 'application/json' };

let agent: MockAgent;
let previous: Dispatcher;
beforeEach(() => {
  previous = getGlobalDispatcher();
  agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
});
afterEach(async () => {
  setGlobalDispatcher(previous);
  await agent.close();
});

const failure = async (p: Promise<unknown>): Promise<any> =>
  p.then(() => undefined).catch((err) => err);

// ---------------------------------------------------------------------------
// Wix
// ---------------------------------------------------------------------------
const WIX = 'https://www.wixapis.com';
const WIX_QUERY = '/bookings/bookings-reader/v2/extended-bookings/query';

function wixBooking(overrides: Record<string, unknown> = {}, start = '2026-07-20T22:00:00Z') {
  return {
    id: 'B1',
    bookedEntity: {
      title: 'Haircut',
      slot: {
        serviceId: 'svc1',
        startDate: start,
        endDate: new Date(Date.parse(start) + 45 * 60_000).toISOString(),
        resource: { id: 'staff1' },
      },
    },
    status: 'CONFIRMED',
    ...overrides,
  };
}

const WIX_RANGE = { start: '2026-07-21T22:00:00Z', end: '2026-07-21T22:45:00Z' };

describe('AUDIT wix: an unknown booking id is NOT_FOUND, not a retryable UPSTREAM', () => {
  const noSuchBooking = () =>
    agent
      .get(WIX)
      .intercept({ path: WIX_QUERY, method: 'POST' })
      .reply(200, JSON.stringify({ extendedBookings: [] }), { headers: JSON_HEADERS });

  // No cancel/reschedule interceptor in any of these: the write must not be sent.
  it('cancelBooking', async () => {
    noSuchBooking();
    const err = await failure(wix({ accessToken: 't' }).cancelBooking('gone'));
    expect(err?.code).toBe('NOT_FOUND');
    expect(err?.message).toContain('booking gone not found');
    agent.assertNoPendingInterceptors();
  });

  it('updateBooking with a range (reschedule)', async () => {
    noSuchBooking();
    const err = await failure(
      wix({ accessToken: 't' }).updateBooking('gone', { range: WIX_RANGE }),
    );
    expect(err?.code).toBe('NOT_FOUND');
    expect(err?.message).toContain('booking gone not found');
    agent.assertNoPendingInterceptors();
  });

  it("updateBooking with status 'cancelled'", async () => {
    noSuchBooking();
    const err = await failure(
      wix({ accessToken: 't' }).updateBooking('gone', { status: 'cancelled' }),
    );
    expect(err?.code).toBe('NOT_FOUND');
    expect(err?.message).toContain('booking gone not found');
    agent.assertNoPendingInterceptors();
  });

  it('is not re-run by withRetry: the lookup can never succeed', async () => {
    let lookups = 0;
    agent
      .get(WIX)
      .intercept({ path: WIX_QUERY, method: 'POST' })
      .reply(
        200,
        () => {
          lookups++;
          return JSON.stringify({ extendedBookings: [] });
        },
        { headers: JSON_HEADERS },
      )
      .persist();
    const client = withRetry(wix({ accessToken: 't' }), { retries: 2, sleep: async () => {} });
    const err = await failure(client.cancelBooking('gone'));
    expect(err?.code).toBe('NOT_FOUND');
    expect(lookups).toBe(1);
  });

  it('keeps UPSTREAM for a booking that IS returned but carries no revision', async () => {
    agent
      .get(WIX)
      .intercept({ path: WIX_QUERY, method: 'POST' })
      .reply(200, JSON.stringify({ extendedBookings: [{ booking: wixBooking() }] }), {
        headers: JSON_HEADERS,
      })
      .times(2);
    const client = wix({ accessToken: 't' });
    const cancel = await failure(client.cancelBooking('B1'));
    expect(cancel?.code).toBe('UPSTREAM');
    expect(cancel?.message).toContain('revision');
    const move = await failure(client.updateBooking('B1', { range: WIX_RANGE }));
    expect(move?.code).toBe('UPSTREAM');
    agent.assertNoPendingInterceptors();
  });
});

describe('AUDIT wix: listBookings range is half-open [start, end)', () => {
  const AT_22 = wixBooking({ id: 'at22' }, '2026-07-20T22:00:00Z');
  const AT_23 = wixBooking({ id: 'at23' }, '2026-07-20T23:00:00Z');

  /** Wix's `$lte` is inclusive, so a booking starting exactly on a window's end
   *  comes back for that window as well as for the next one. */
  const reply = (bookings: unknown[], next?: string) => {
    const seen: { body?: any } = {};
    agent
      .get(WIX)
      .intercept({ path: WIX_QUERY, method: 'POST' })
      .reply(
        200,
        (opts: any) => {
          seen.body = JSON.parse(String(opts.body));
          return JSON.stringify({
            extendedBookings: bookings.map((booking) => ({ booking })),
            ...(next ? { pagingMetadata: { cursors: { next } } } : {}),
          });
        },
        { headers: JSON_HEADERS },
      );
    return seen;
  };

  it('returns a booking starting exactly on the boundary from one window only', async () => {
    const client = wix({ accessToken: 't' });
    const first = reply([AT_22, AT_23]);
    reply([AT_23]);

    const earlier = await client.listBookings({
      range: { start: '2026-07-20T22:00:00Z', end: '2026-07-20T23:00:00Z' },
    });
    const later = await client.listBookings({
      range: { start: '2026-07-20T23:00:00Z', end: '2026-07-21T00:00:00Z' },
    });

    expect(earlier.bookings.map((b) => b.id)).toEqual(['at22']);
    expect(later.bookings.map((b) => b.id)).toEqual(['at23']);
    // The filter sent to Wix is untouched: the trim is client-side.
    expect(first.body.query.filter.startDate).toEqual({
      $gte: '2026-07-20T22:00:00Z',
      $lte: '2026-07-20T23:00:00Z',
    });
    agent.assertNoPendingInterceptors();
  });

  it('keeps the cursor, even when the page trims down to nothing', async () => {
    reply([AT_23], 'c2');
    const page = await wix({ accessToken: 't' }).listBookings({
      range: { start: '2026-07-20T22:00:00Z', end: '2026-07-20T23:00:00Z' },
    });
    expect(page.bookings).toEqual([]);
    expect(page.nextPageToken).toBe('c2');
  });
});

describe('AUDIT wix: updateBooking does not drop a status given with a range', () => {
  /** Everything a reschedule needs, so the request WOULD succeed if it were sent. */
  const allowReschedule = () => {
    agent
      .get(WIX)
      .intercept({ path: WIX_QUERY, method: 'POST' })
      .reply(
        200,
        JSON.stringify({ extendedBookings: [{ booking: wixBooking({ revision: '7' }) }] }),
        { headers: JSON_HEADERS },
      );
    agent
      .get(WIX)
      .intercept({ path: '/bookings/v2/bookings/B1/reschedule', method: 'POST' })
      .reply(200, JSON.stringify({ booking: wixBooking() }), { headers: JSON_HEADERS });
  };

  it("rejects { range, status: 'cancelled' } instead of rescheduling", async () => {
    allowReschedule();
    const err = await failure(
      wix({ accessToken: 't' }).updateBooking('B1', { range: WIX_RANGE, status: 'cancelled' }),
    );
    expect(err?.code).toBe('INVALID_INPUT');
    expect(err?.message).toContain('two calls');
    expect(err?.message).toContain('cancelBooking()');
    // Rejected up front: neither the revision lookup nor the reschedule went out.
    expect(agent.pendingInterceptors()).toHaveLength(2);
  });

  it('rejects every other status too: a reschedule writes none', async () => {
    const client = wix({ accessToken: 't' });
    for (const status of ['confirmed', 'pending', 'declined', 'no_show', 'completed'] as const) {
      allowReschedule();
      const err = await failure(client.updateBooking('B1', { range: WIX_RANGE, status }));
      expect(err?.code, status).toBe('INVALID_INPUT');
      expect(err?.message, status).toContain(`cannot set "${status}"`);
    }
    expect(agent.pendingInterceptors()).toHaveLength(10);
  });

  it('still reschedules on a range alone', async () => {
    allowReschedule();
    const b = await wix({ accessToken: 't' }).updateBooking('B1', { range: WIX_RANGE });
    expect(b.id).toBe('B1');
    agent.assertNoPendingInterceptors();
  });
});

// ---------------------------------------------------------------------------
// Zenoti
// ---------------------------------------------------------------------------
const ZENOTI = 'https://api.zenoti.com';

const ZENOTI_APPT = {
  appointment_id: 'appt1',
  invoice_id: 'inv1',
  invoice_item_id: 'inv-item-1',
  start_time_utc: '2026-07-20T22:00:00',
  end_time_utc: '2026-07-20T22:45:00',
  status: 4,
  therapist: { id: 'th1' },
  service: { id: 'svc1', name: 'Facial' },
  guest: { id: 'g1', first_name: 'Jane', last_name: 'Doe' },
};

const zenotiClient = () => zenoti({ apiKey: 'k', centerId: 'c1' });

const zenotiReply = (method: string, path: string, body: unknown) => {
  const seen: { query?: URLSearchParams } = {};
  agent
    .get(ZENOTI)
    .intercept({ path: (p: string) => p.split('?')[0] === path, method })
    .reply(
      200,
      (opts: any) => {
        seen.query = new URLSearchParams(String(opts.path).split('?')[1] ?? '');
        return JSON.stringify(body);
      },
      { headers: JSON_HEADERS },
    );
  return seen;
};

describe('AUDIT zenoti: updateBooking does not drop a status given with a range', () => {
  const RANGE = { start: '2026-07-21T22:00:00Z', end: '2026-07-21T22:45:00Z' };

  /** The whole reschedule chain, so the update WOULD succeed if it were sent. */
  const allowReschedule = () => {
    zenotiReply('GET', '/v1/appointments/appt1', ZENOTI_APPT);
    zenotiReply('POST', '/v1/bookings', { id: 'bk2' });
    zenotiReply('GET', '/v1/bookings/bk2/slots', { slots: [{ Time: '2026-07-21T22:00:00Z' }] });
    zenotiReply('POST', '/v1/bookings/bk2/slots/reserve', { status: 'Reserved' });
    zenotiReply('POST', '/v1/bookings/bk2/slots/confirm', {
      invoice: { items: [{ appointment_id: 'appt1' }] },
    });
    zenotiReply('GET', '/v1/appointments/appt1', ZENOTI_APPT);
  };

  it("rejects { range, status: 'cancelled' } instead of rescheduling", async () => {
    allowReschedule();
    const err = await failure(
      zenotiClient().updateBooking('appt1', { range: RANGE, status: 'cancelled' }),
    );
    expect(err?.code).toBe('INVALID_INPUT');
    expect(err?.message).toContain('two calls');
    expect(err?.message).toContain('cancelBooking()');
    // Rejected up front: nothing of the six-request chain went out.
    expect(agent.pendingInterceptors()).toHaveLength(6);
  });

  it('rejects every other status too: a reschedule writes none', async () => {
    const client = zenotiClient();
    for (const status of ['confirmed', 'pending', 'no_show', 'completed'] as const) {
      allowReschedule();
      const err = await failure(client.updateBooking('appt1', { range: RANGE, status }));
      expect(err?.code, status).toBe('INVALID_INPUT');
      expect(err?.message, status).toContain(`cannot set "${status}"`);
    }
    expect(agent.pendingInterceptors()).toHaveLength(24);
  });

  it('still reschedules on a range alone, and still refuses a status alone', async () => {
    allowReschedule();
    const b = await zenotiClient().updateBooking('appt1', { range: RANGE });
    expect(b.id).toBe('appt1');
    agent.assertNoPendingInterceptors();

    const err = await failure(zenotiClient().updateBooking('appt1', { status: 'cancelled' }));
    expect(err?.code).toBe('UNSUPPORTED');
  });
});

describe('AUDIT zenoti: the 7-day listBookings cap is checked on the dates sent', () => {
  const sentDays = (q: URLSearchParams | undefined): number =>
    (Date.parse(`${q?.get('end_date')}T00:00:00Z`) -
      Date.parse(`${q?.get('start_date')}T00:00:00Z`)) /
    86_400_000;

  it('rejects exactly seven days off midnight: they touch eight dates', async () => {
    // Would have gone out as start_date=2026-01-01&end_date=2026-01-09.
    const seen = zenotiReply('GET', '/v1/appointments', { appointments: [] });
    const err = await failure(
      zenotiClient().listBookings({
        range: { start: '2026-01-01T10:00:00+05:30', end: '2026-01-08T10:00:00+05:30' },
      }),
    );
    expect(err?.code).toBe('INVALID_INPUT');
    expect(err?.message).toContain('7-day');
    expect(seen.query).toBeUndefined();
  });

  it('rejects a span under 7x24h that still touches eight dates', async () => {
    const seen = zenotiReply('GET', '/v1/appointments', { appointments: [] });
    const err = await failure(
      zenotiClient().listBookings({
        range: { start: '2026-01-01T23:00:00Z', end: '2026-01-08T01:00:00Z' },
      }),
    );
    expect(err?.code).toBe('INVALID_INPUT');
    expect(seen.query).toBeUndefined();
  });

  it('still accepts a midnight-aligned 7-day range', async () => {
    const seen = zenotiReply('GET', '/v1/appointments', { appointments: [] });
    await zenotiClient().listBookings({
      range: { start: '2026-01-01T00:00:00+05:30', end: '2026-01-08T00:00:00+05:30' },
    });
    expect(seen.query?.get('start_date')).toBe('2026-01-01');
    expect(seen.query?.get('end_date')).toBe('2026-01-08');
  });

  it('never sends more than seven days for a range it accepts', async () => {
    for (const range of [
      { start: '2026-01-01T10:00:00+05:30', end: '2026-01-07T10:00:00+05:30' },
      { start: '2026-01-01T00:00:00Z', end: '2026-01-07T23:59:59Z' },
      { start: '2026-01-01T09:00:00-05:00', end: '2026-01-01T17:00:00-05:00' },
    ]) {
      const seen = zenotiReply('GET', '/v1/appointments', { appointments: [] });
      await zenotiClient().listBookings({ range });
      expect(sentDays(seen.query), JSON.stringify(range)).toBeLessThanOrEqual(7);
    }
  });
});

// ---------------------------------------------------------------------------
// Vagaro
// ---------------------------------------------------------------------------
describe('AUDIT vagaro: an update without a range does not move the appointment', () => {
  const VAGARO = 'https://api.vagaro.com';
  // Reads are UTC. For a location at UTC-7 this appointment sits at 15:00 local.
  const APPT = {
    appointmentId: 'ap==',
    startTime: '2026-07-20T22:00:00.000Z',
    endTime: '2026-07-20T22:45:00.000Z',
    bookingStatus: 'Confirmed',
    serviceTitle: 'Mens Haircut',
    serviceId: 'svc1',
    serviceProviderId: 'sp1',
    customerId: 'cust1',
    eventType: 'Appointment',
  };
  const client = () => vagaro({ region: 'usa03', businessId: 'biz1', accessToken: 't' });

  /** Read (before and after) plus the PUT, recording the PUT body if one is sent. */
  const allowUpdate = () => {
    const seen: { put?: any } = {};
    agent
      .get(VAGARO)
      .intercept({ path: (p) => p === '/usa03/api/v2/appointments', method: 'POST' })
      .reply(200, JSON.stringify({ data: [APPT] }), { headers: JSON_HEADERS })
      .times(2);
    agent
      .get(VAGARO)
      .intercept({ path: (p) => p.startsWith('/usa03/api/v2/appointments/ap'), method: 'PUT' })
      .reply(
        200,
        (opts: any) => {
          seen.put = JSON.parse(String(opts.body));
          return JSON.stringify({ data: '' });
        },
        { headers: JSON_HEADERS },
      );
    return seen;
  };

  it('never writes the UTC read back as a business-local startTime', async () => {
    for (const input of [
      { title: 'VIP client' },
      { staffId: 'sp2' },
      { providerOptions: { appointmentNote: 'window seat' } },
    ]) {
      const seen = allowUpdate();
      const err = await failure(client().updateBooking('ap==', input));
      // 22:00 is the UTC wall clock; written as local it moves the appointment
      // by the location's offset (to 22:00 local instead of 15:00 at UTC-7).
      expect(seen.put?.startTime, JSON.stringify(input)).not.toBe('2026-07-20T22:00:00');
      expect(seen.put, JSON.stringify(input)).toBeUndefined();
      expect(err?.code, JSON.stringify(input)).toBe('INVALID_INPUT');
      expect(err?.message, JSON.stringify(input)).toContain('range');
    }
    // Rejected up front: not even the read went out.
    expect(agent.pendingInterceptors()).toHaveLength(6);
  });

  it('writes the caller wall clock, exactly as before, when a range is given', async () => {
    const seen = allowUpdate();
    await client().updateBooking('ap==', {
      title: 'VIP client',
      range: { start: '2026-07-20T16:00:00-07:00', end: '2026-07-20T16:45:00-07:00' },
    });
    expect(seen.put).toEqual({
      businessId: 'biz1',
      serviceId: 'svc1',
      serviceProviderId: 'sp1',
      appointmentType: 'appointment',
      startTime: '2026-07-20T16:00:00',
      appointmentNote: 'VIP client',
    });
    agent.assertNoPendingInterceptors();
  });

  it('accepts a business-local providerOptions.startTime in place of a range', async () => {
    const seen = allowUpdate();
    await client().updateBooking('ap==', {
      title: 'VIP client',
      providerOptions: { startTime: '2026-07-20T15:00:00' },
    });
    expect(seen.put.startTime).toBe('2026-07-20T15:00:00');
    expect(seen.put.appointmentNote).toBe('VIP client');
    agent.assertNoPendingInterceptors();
  });
});
