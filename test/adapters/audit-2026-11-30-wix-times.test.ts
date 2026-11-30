import { describe, expect, it } from 'vitest';
import { wix } from '../../src/adapters/wix';

/**
 * Wix documents a booking's `bookedEntity.slot` times as local time strings
 * read together with `slot.timezone`, and also accepts them with an offset. A
 * write that names a timezone therefore sends the time as that zone's own
 * wall clock, offset included: the same instant whichever way Wix reads it.
 */

const UTC_START = '2026-07-20T17:00:00Z';
const UTC_END = '2026-07-20T17:45:00Z';

function booking() {
  return {
    id: 'B1',
    revision: '2',
    startDate: UTC_START,
    endDate: UTC_END,
    status: 'CONFIRMED',
    bookedEntity: {
      title: 'Haircut',
      slot: {
        startDate: '2026-07-20T10:00:00',
        endDate: '2026-07-20T10:45:00',
        timezone: 'America/Los_Angeles',
      },
    },
  };
}

/** Records each request body and answers with one booking. */
function recorder() {
  const bodies: any[] = [];
  const fetch = (async (_input: RequestInfo | URL, init: RequestInit = {}) => {
    bodies.push(typeof init.body === 'string' ? JSON.parse(init.body) : undefined);
    return new Response(JSON.stringify({ booking: booking() }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
  return { fetch, bodies };
}

describe('AUDIT wix: a written slot time is that timezone’s own wall clock', () => {
  it('createBooking sends the range in its timezone, with the timezone', async () => {
    const { fetch, bodies } = recorder();
    await wix({ accessToken: 't' }, { fetch }).createBooking({
      title: 'Haircut',
      serviceId: 'svc1',
      range: { start: UTC_START, end: UTC_END, timezone: 'America/Los_Angeles' },
      customer: { name: 'Ann Lee', email: 'ann@example.com', id: 'contact-1' },
    });
    const slot = bodies.at(-1).booking.bookedEntity.slot;
    expect(slot).toMatchObject({
      startDate: '2026-07-20T10:00:00-07:00',
      endDate: '2026-07-20T10:45:00-07:00',
      timezone: 'America/Los_Angeles',
    });
  });

  it('a reschedule writes the zone’s wall clock for the timezone it sends', async () => {
    const { fetch, bodies } = recorder();
    await wix({ accessToken: 't' }, { fetch }).updateBooking('B1', {
      range: { start: UTC_START, end: UTC_END },
      providerOptions: { revision: '2', timezone: 'Europe/Berlin' },
    });
    expect(bodies.at(-1).slot).toMatchObject({
      startDate: '2026-07-20T19:00:00+02:00',
      endDate: '2026-07-20T19:45:00+02:00',
      timezone: 'Europe/Berlin',
    });
  });

  it('leaves a range with no timezone exactly as given', async () => {
    const { fetch, bodies } = recorder();
    await wix({ accessToken: 't' }, { fetch }).updateBooking('B1', {
      range: { start: UTC_START, end: UTC_END },
      providerOptions: { revision: '2' },
    });
    expect(bodies.at(-1).slot).toMatchObject({ startDate: UTC_START, endDate: UTC_END });
    expect(bodies.at(-1).slot.timezone).toBeUndefined();
  });

  it('refuses a timezone it cannot resolve rather than guess an offset', async () => {
    const { fetch, bodies } = recorder();
    await expect(
      wix({ accessToken: 't' }, { fetch }).updateBooking('B1', {
        range: { start: UTC_START, end: UTC_END, timezone: 'Mars/Olympus' },
        providerOptions: { revision: '2' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(bodies).toHaveLength(0);
  });
});
