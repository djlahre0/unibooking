import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher, type Dispatcher } from 'undici';
import { setmore } from '../../src/adapters/setmore';
import { wix } from '../../src/adapters/wix';
import { zenoti } from '../../src/adapters/zenoti';
import { vagaro } from '../../src/adapters/vagaro';
import { phorest } from '../../src/adapters/phorest';
import { isInstant, wallClockIn } from '../../src/time';

/**
 * Regression tests for the Setmore, Wix, Zenoti, Vagaro and Phorest defects
 * found in the second pass of the 2026-11-30 audit. Each asserts the corrected
 * behavior so the fix can't silently regress.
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

interface Sent {
  calls: number;
  query?: URLSearchParams;
  body?: any;
}

/** One reply on `origin` for `method path` (matched without its query string),
 *  recording what the adapter actually sent. */
function on(
  origin: string,
  method: string,
  path: string,
  respond: object | ((sent: { query: URLSearchParams; body: any }) => unknown),
  persist = false,
): Sent {
  const seen: Sent = { calls: 0 };
  const scope = agent
    .get(origin)
    .intercept({ path: (p: string) => p.split('?')[0] === path, method })
    .reply(
      200,
      (opts: any) => {
        seen.calls++;
        seen.query = new URLSearchParams(String(opts.path).split('?')[1] ?? '');
        seen.body = opts.body ? JSON.parse(String(opts.body)) : undefined;
        const out =
          typeof respond === 'function' ? respond({ query: seen.query, body: seen.body }) : respond;
        return typeof out === 'string' ? out : JSON.stringify(out);
      },
      { headers: JSON_HEADERS },
    );
  if (persist) scope.persist();
  return seen;
}

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------
const SETMORE = 'https://developer.setmore.com';
const SETMORE_SLOTS = '/api/v1/bookingapi/slots';
const setmoreClient = () => setmore({ accessToken: 't' });

const WIX = 'https://www.wixapis.com';
const WIX_QUERY = '/bookings/bookings-reader/v2/extended-bookings/query';
const wixClient = () => wix({ accessToken: 't' });
const WIX_RANGE = { start: '2026-07-21T22:00:00Z', end: '2026-07-21T22:45:00Z' };

/** A booking as Wix documents it: UTC top-level `startDate`/`endDate`, and the
 *  slot's dates as local time strings in `slot.timezone`. */
function wixBooking(overrides: Record<string, unknown> = {}, start = '2026-07-20T22:00:00Z') {
  const end = new Date(Date.parse(start) + 45 * 60_000).toISOString();
  const tz = 'America/Los_Angeles';
  return {
    id: 'B1',
    startDate: new Date(Date.parse(start)).toISOString(),
    endDate: end,
    bookedEntity: {
      title: 'Haircut',
      slot: {
        serviceId: 'svc1',
        startDate: wallClockIn(start, tz),
        endDate: wallClockIn(end, tz),
        timezone: tz,
        resource: { id: 'staff1' },
      },
    },
    status: 'CONFIRMED',
    ...overrides,
  };
}

const ZENOTI = 'https://api.zenoti.com';
const zenotiClient = () => zenoti({ apiKey: 'k', centerId: 'c1' });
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
/** GET /v1/invoices/{id} wraps the invoice as `{ invoice, error }`. */
const invoiceOf = (invoice_items: unknown, appointments?: unknown[]) => ({
  invoice: { id: 'inv1', invoice_items, ...(appointments ? { appointments } : {}) },
  error: null,
});
const OWN_ITEM = { invoice_item_id: 'inv-item-1', name: 'Facial', type: 0 };
const OWN_APPT = { id: 'appt1', invoice_item_id: 'inv-item-1', service_name: 'Facial' };

const VAGARO = 'https://api.vagaro.com';
const vagaroClient = () => vagaro({ region: 'usa03', businessId: 'biz1', accessToken: 't' });
const VAGARO_APPT = {
  appointmentId: 'a==',
  startTime: '2026-07-20T22:00:00.000Z',
  endTime: '2026-07-20T22:45:00.000Z',
  bookingStatus: 'Confirmed',
  serviceId: 'svc1',
  serviceProviderId: 'sp1',
  customerId: 'cust1',
};
const VAGARO_RANGE = { start: '2026-07-20T00:00:00Z', end: '2026-07-21T00:00:00Z' };

const PHOREST = 'https://platform.phorest.com';
const phorestClient = () =>
  phorest({ username: 'global/api@salon.com', password: 'p', businessId: 'biz1', branchId: 'br1' });

// ---------------------------------------------------------------------------
// 1. Zenoti cancelBooking cancels the whole invoice
// ---------------------------------------------------------------------------
describe('AUDIT zenoti: cancelBooking never cancels more than the one appointment', () => {
  const CANCEL = '/v1/invoices/inv1/cancel';

  it('refuses, sending nothing, when the invoice holds another service', async () => {
    on(ZENOTI, 'GET', '/v1/appointments/appt1', ZENOTI_APPT);
    const read = on(
      ZENOTI,
      'GET',
      '/v1/invoices/inv1',
      invoiceOf(
        [OWN_ITEM, { invoice_item_id: 'inv-item-2', name: 'Massage', type: 0 }],
        [OWN_APPT, { id: 'appt2', invoice_item_id: 'inv-item-2', service_name: 'Massage' }],
      ),
    );
    const cancel = on(ZENOTI, 'PUT', CANCEL, { success: true });

    const err = await failure(zenotiClient().cancelBooking('appt1', { reason: 'sick' }));

    expect(err?.code).toBe('CONFLICT');
    expect(err?.message).toContain('inv1');
    expect(err?.message).toContain('Massage');
    expect(err?.message).toContain('every appointment and purchase');
    expect(read.calls).toBe(1);
    expect(cancel.calls).toBe(0);
  });

  it('refuses when the invoice also holds a purchase that is not an appointment', async () => {
    on(ZENOTI, 'GET', '/v1/appointments/appt1', ZENOTI_APPT);
    on(
      ZENOTI,
      'GET',
      '/v1/invoices/inv1',
      invoiceOf(
        [OWN_ITEM, { invoice_item_id: 'inv-item-9', name: 'Shampoo', type: 2 }],
        [OWN_APPT],
      ),
    );
    const cancel = on(ZENOTI, 'PUT', CANCEL, { success: true });

    const err = await failure(zenotiClient().cancelBooking('appt1'));

    expect(err?.code).toBe('CONFLICT');
    expect(err?.message).toContain('Shampoo');
    expect(err?.message).not.toContain('Facial');
    expect(cancel.calls).toBe(0);
  });

  it('cancels a single-appointment invoice, always sending comments', async () => {
    for (const [options, comments] of [
      [undefined, 'Cancelled'],
      [{ reason: 'client is unwell' }, 'client is unwell'],
    ] as const) {
      on(ZENOTI, 'GET', '/v1/appointments/appt1', ZENOTI_APPT);
      const read = on(ZENOTI, 'GET', '/v1/invoices/inv1', invoiceOf([OWN_ITEM], [OWN_APPT]));
      const cancel = on(ZENOTI, 'PUT', CANCEL, { success: true });

      await zenotiClient().cancelBooking('appt1', options);

      // The invoice lines come back only when asked for.
      expect(read.query?.getAll('expand')).toContain('InvoiceItems');
      expect(cancel.calls).toBe(1);
      // `comments` can be mandatory depending on the center's configuration.
      expect(cancel.query?.get('comments')).toBe(comments);
    }
  });

  it("finds its own line through the invoice's appointments when the read omits invoice_item_id", async () => {
    const bare = { ...ZENOTI_APPT, invoice_item_id: undefined };

    on(ZENOTI, 'GET', '/v1/appointments/appt1', bare);
    on(
      ZENOTI,
      'GET',
      '/v1/invoices/inv1',
      invoiceOf(
        [{ invoice_item_id: 'line-7', name: 'Facial' }],
        [{ id: 'appt1', invoice_item_id: 'line-7' }],
      ),
    );
    const alone = on(ZENOTI, 'PUT', CANCEL, { success: true });
    await zenotiClient().cancelBooking('appt1');
    expect(alone.calls).toBe(1);

    on(ZENOTI, 'GET', '/v1/appointments/appt1', bare);
    on(
      ZENOTI,
      'GET',
      '/v1/invoices/inv1',
      invoiceOf(
        [
          { invoice_item_id: 'line-7', name: 'Facial' },
          { invoice_item_id: 'line-8', name: 'Massage' },
        ],
        [{ id: 'appt1', invoice_item_id: 'line-7' }],
      ),
    );
    const shared = on(ZENOTI, 'PUT', CANCEL, { success: true });
    const err = await failure(zenotiClient().cancelBooking('appt1'));
    expect(err?.code).toBe('CONFLICT');
    expect(err?.message).toContain('Massage');
    expect(err?.message).not.toContain('Facial');
    expect(shared.calls).toBe(0);
  });

  it('refuses, sending nothing, when the invoice read does not list its lines', async () => {
    on(ZENOTI, 'GET', '/v1/appointments/appt1', ZENOTI_APPT);
    on(ZENOTI, 'GET', '/v1/invoices/inv1', invoiceOf(null));
    const cancel = on(ZENOTI, 'PUT', CANCEL, { success: true });

    const err = await failure(zenotiClient().cancelBooking('appt1'));

    expect(err?.code).toBe('UPSTREAM');
    expect(err?.message).toContain('invoice_items');
    expect(cancel.calls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Phone-only customers are never de-duplicated
// ---------------------------------------------------------------------------
describe('AUDIT phone-only customers are looked up, not created again', () => {
  it('phorest: searches clients by phone', async () => {
    const CLIENTS = '/third-party-api-server/api/business/biz1/client';
    const search = on(PHOREST, 'GET', CLIENTS, {
      _embedded: { clients: [{ clientId: 'cl9', firstName: 'Ana', mobile: '0871234567' }] },
      page: { size: 1, totalElements: 1, totalPages: 1, number: 0 },
    });
    const create = on(PHOREST, 'POST', CLIENTS, { clientId: 'cl-new' });

    const id = await phorestClient().customers!.findOrCreate({
      name: 'Ana Lima',
      phone: '0871234567',
    });

    expect(id).toBe('cl9');
    expect(search.query?.get('phone')).toBe('0871234567');
    expect(search.query?.has('email')).toBe(false);
    expect(create.calls).toBe(0);
  });

  it('wix: queries contacts by phone', async () => {
    const search = on(WIX, 'POST', '/contacts/v4/contacts/query', { contacts: [{ id: 'CT9' }] });
    const create = on(WIX, 'POST', '/contacts/v4/contacts', { contact: { id: 'CT_NEW' } });

    const id = await wixClient().customers!.findOrCreate({ name: 'Jane Doe', phone: '+15550100' });

    expect(id).toBe('CT9');
    expect(search.body?.query?.filter).toEqual({ 'info.phones.phone': '+15550100' });
    expect(create.calls).toBe(0);
  });

  it('zenoti: searches guests by phone and reuses the guest with that number', async () => {
    const search = on(ZENOTI, 'GET', '/v1/guests/search', {
      guests: [
        {
          id: 'g9',
          personal_info: {
            first_name: 'Jane',
            mobile_phone: { country_code: 91, number: '9885517727' },
          },
        },
      ],
    });
    const create = on(ZENOTI, 'POST', '/v1/guests', { id: 'g-new' });

    const id = await zenotiClient().customers!.findOrCreate({
      name: 'Jane Doe',
      phone: '9885517727',
    });

    expect(id).toBe('g9');
    expect(search.query?.get('phone')).toBe('9885517727');
    expect(search.query?.get('center_id')).toBe('c1');
    expect(search.query?.has('email')).toBe(false);
    expect(create.calls).toBe(0);
  });

  it('zenoti: does not reuse a search hit whose number is not the one asked for', async () => {
    const search = on(ZENOTI, 'GET', '/v1/guests/search', {
      guests: [{ id: 'g8', personal_info: { mobile_phone: { number: '9885517700' } } }],
    });
    const create = on(ZENOTI, 'POST', '/v1/guests', { id: 'g-new' });

    const id = await zenotiClient().customers!.findOrCreate({ phone: '9885517727' });

    expect(id).toBe('g-new');
    expect(search.calls).toBe(1);
    expect(create.calls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 3. Setmore customer lookup can pick the wrong person
// ---------------------------------------------------------------------------
describe('AUDIT setmore: findOrCreate reuses only a customer it can verify', () => {
  const SEARCH = '/api/v1/bookingapi/customer';
  const CREATE = '/api/v1/bookingapi/customer/create';
  const hits = (...customer: unknown[]) => ({ response: true, data: { customer } });
  const CREATED = { response: true, data: { customer: { key: 'NEW' } } };

  it('matches first AND last name for a name-only customer', async () => {
    const search = on(
      SETMORE,
      'GET',
      SEARCH,
      hits(
        { key: 'K1', first_name: 'John', last_name: 'Doe' },
        { key: 'K2', first_name: 'john', last_name: 'SMITH' },
      ),
    );
    const create = on(SETMORE, 'POST', CREATE, CREATED);

    expect(await setmoreClient().customers!.findOrCreate({ name: 'John Smith' })).toBe('K2');
    expect(search.query?.get('firstname')).toBe('John');
    expect(create.calls).toBe(0);
  });

  it('creates rather than attach the booking to another person with the same first name', async () => {
    on(SETMORE, 'GET', SEARCH, hits({ key: 'K1', first_name: 'John', last_name: 'Doe' }));
    const create = on(SETMORE, 'POST', CREATE, CREATED);

    expect(await setmoreClient().customers!.findOrCreate({ name: 'John Smith' })).toBe('NEW');
    expect(create.calls).toBe(1);
  });

  it('searches by email for an email-only customer and reuses an exact match', async () => {
    const search = on(
      SETMORE,
      'GET',
      SEARCH,
      hits({ key: 'K3', first_name: 'Ann', email_id: 'Ann@Example.com' }),
    );
    const create = on(SETMORE, 'POST', CREATE, CREATED);

    expect(await setmoreClient().customers!.findOrCreate({ email: 'ann@example.com' })).toBe('K3');
    expect(search.query?.get('email')).toBe('ann@example.com');
    expect(search.query?.has('firstname')).toBe(false);
    expect(create.calls).toBe(0);
  });

  it('does not reuse a hit whose email differs from the one supplied', async () => {
    on(
      SETMORE,
      'GET',
      SEARCH,
      hits({ key: 'K4', first_name: 'Ann', last_name: 'Lee', email_id: 'someone@else.com' }),
    );
    const create = on(SETMORE, 'POST', CREATE, CREATED);

    expect(
      await setmoreClient().customers!.findOrCreate({ name: 'Ann Lee', email: 'ann@example.com' }),
    ).toBe('NEW');
    expect(create.calls).toBe(1);
  });

  it('verifies by phone when no email is supplied, ignoring its formatting', async () => {
    on(
      SETMORE,
      'GET',
      SEARCH,
      hits(
        { key: 'K0', first_name: 'Ann', last_name: 'Lee', cell_phone: '+15559999999' },
        { key: 'K5', first_name: 'Ann', last_name: 'Lee', cell_phone: '+15550100100' },
      ),
    );
    const create = on(SETMORE, 'POST', CREATE, CREATED);

    expect(
      await setmoreClient().customers!.findOrCreate({
        name: 'Ann Lee',
        phone: '+1 (555) 010-0100',
      }),
    ).toBe('K5');
    expect(create.calls).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 4. Setmore availability asks for the wrong days
// ---------------------------------------------------------------------------
describe('AUDIT setmore: availability asks for the days of range.timezone', () => {
  const query = (range: { start: string; end: string; timezone: string }) =>
    setmoreClient().searchAvailability({
      range,
      serviceId: 'svc1',
      staffId: 's1',
      durationMinutes: 30,
    });

  it('asks for the local evening before a UTC-morning window', async () => {
    const dates: string[] = [];
    on(
      SETMORE,
      'POST',
      SETMORE_SLOTS,
      ({ body }) => {
        dates.push(body.selected_date);
        const slots = body.selected_date === '01/03/2026' ? ['17.00', '19.00'] : ['11.00', '13.00'];
        return { response: true, data: { slots } };
      },
      true,
    );

    // 18:00 on 1 March to 12:00 on 2 March in Los Angeles (PST, UTC-8).
    const slots = await query({
      start: '2026-03-02T02:00:00Z',
      end: '2026-03-02T20:00:00Z',
      timezone: 'America/Los_Angeles',
    });

    expect(dates).toEqual(['01/03/2026', '02/03/2026']);
    // 19:00 on the 1st is 03:00Z on the 2nd and 11:00 on the 2nd is 19:00Z;
    // 17:00 on the 1st is before the window and 13:00 on the 2nd after it.
    expect(slots.map((s) => s.start)).toEqual([
      '2026-03-02T03:00:00.000Z',
      '2026-03-02T19:00:00.000Z',
    ]);
  });

  it('does not ask for a day the window never reaches in that zone', async () => {
    const dates: string[] = [];
    on(
      SETMORE,
      'POST',
      SETMORE_SLOTS,
      ({ body }) => {
        dates.push(body.selected_date);
        return { response: true, data: { slots: [] } };
      },
      true,
    );

    // 18:00Z to 19:30Z on the 20th, written at +05:30 where it straddles midnight.
    await query({
      start: '2026-07-20T23:30:00+05:30',
      end: '2026-07-21T01:00:00+05:30',
      timezone: 'UTC',
    });

    expect(dates).toEqual(['20/07/2026']);
  });
});

// ---------------------------------------------------------------------------
// 5. Setmore availability is silently truncated at slot_limit
// ---------------------------------------------------------------------------
describe('AUDIT setmore: availability is never silently truncated at slot_limit', () => {
  const pad = (n: number) => String(n).padStart(2, '0');
  // A fifteen-minute grid from 06:00: the first 30 slots of the day end at 13:15.
  const FIRST_30 = Array.from({ length: 30 }, (_, i) => {
    const minutes = 6 * 60 + 15 * i;
    return `${pad(Math.floor(minutes / 60))}.${pad(minutes % 60)}`;
  });
  const query = (start: string, end: string, providerOptions?: Record<string, unknown>) =>
    setmoreClient().searchAvailability({
      range: { start, end, timezone: 'UTC' },
      serviceId: 'svc1',
      staffId: 's1',
      durationMinutes: 15,
      ...(providerOptions ? { providerOptions } : {}),
    });

  it('asks for the documented v1 maximum of 30 slots a day', async () => {
    const seen = on(SETMORE, 'POST', SETMORE_SLOTS, { response: true, data: { slots: [] } });
    await query('2026-07-20T00:00:00Z', '2026-07-20T23:00:00Z');
    expect(seen.body?.slot_limit).toBe(30);
  });

  it('refuses a day that came back full when the window runs past its last slot', async () => {
    on(SETMORE, 'POST', SETMORE_SLOTS, { response: true, data: { slots: FIRST_30 } });

    // Every one of the 30 slots is before 14:00, so the trim alone returned [].
    const err = await failure(query('2026-07-20T14:00:00Z', '2026-07-20T17:00:00Z'));

    expect(err?.code).toBe('UNSUPPORTED');
    expect(err?.message).toContain('30');
    expect(err?.message).toContain('20/07/2026');
  });

  it('still answers a window that the returned slots cover in full', async () => {
    on(SETMORE, 'POST', SETMORE_SLOTS, { response: true, data: { slots: FIRST_30 } });
    const slots = await query('2026-07-20T06:00:00Z', '2026-07-20T09:00:00Z');
    expect(slots).toHaveLength(12);
  });

  it('applies the same rule to a slot_limit the caller chose', async () => {
    const seen = on(SETMORE, 'POST', SETMORE_SLOTS, {
      response: true,
      data: { slots: FIRST_30.slice(0, 10) },
    });
    const err = await failure(
      query('2026-07-20T06:00:00Z', '2026-07-20T12:00:00Z', { slot_limit: 10 }),
    );
    expect(seen.body?.slot_limit).toBe(10);
    expect(err?.code).toBe('UNSUPPORTED');
  });
});

// ---------------------------------------------------------------------------
// 6. listBookings ignores documented filters
// ---------------------------------------------------------------------------
describe('AUDIT listBookings applies every documented filter', () => {
  const LIST = '/api/v1/bookingapi/appointments';
  const RANGE = { start: '2026-07-20T00:00:00Z', end: '2026-07-21T00:00:00Z' };
  const setmoreAppt = (key: string, customerKey: string, hour: string) => ({
    key,
    label: key,
    start_time: `2026-07-20T${hour}:00Z`,
    end_time: `2026-07-20T${hour}:30Z`,
    staff_key: 's1',
    customer_key: customerKey,
  });

  it('setmore: filters a page to customerId and keeps its cursor', async () => {
    on(SETMORE, 'GET', LIST, {
      response: true,
      data: {
        appointments: [setmoreAppt('A', 'c1', '09'), setmoreAppt('B', 'c2', '10')],
        cursor: 'n2',
      },
    });
    const page = await setmoreClient().listBookings({ range: RANGE, customerId: 'c2' });
    expect(page.bookings.map((b) => b.id)).toEqual(['B']);
    expect(page.nextPageToken).toBe('n2');

    on(SETMORE, 'GET', LIST, {
      response: true,
      data: { appointments: [setmoreAppt('A', 'c1', '09')], cursor: 'n2' },
    });
    const empty = await setmoreClient().listBookings({ range: RANGE, customerId: 'c9' });
    expect(empty.bookings).toEqual([]);
    expect(empty.nextPageToken).toBe('n2');
  });

  it('setmore: filters before applying limit to a terminal page', async () => {
    on(SETMORE, 'GET', LIST, {
      response: true,
      data: { appointments: [setmoreAppt('A', 'c1', '09'), setmoreAppt('B', 'c2', '10')] },
    });
    const page = await setmoreClient().listBookings({ range: RANGE, customerId: 'c2', limit: 1 });
    expect(page.bookings.map((b) => b.id)).toEqual(['B']);
  });

  it('zenoti: filters to customerId (the guest) before applying limit', async () => {
    on(ZENOTI, 'GET', '/v1/appointments', {
      appointments: [ZENOTI_APPT, { ...ZENOTI_APPT, appointment_id: 'appt2', guest: { id: 'g2' } }],
    });
    const r = await zenotiClient().listBookings({ range: RANGE, customerId: 'g2', limit: 1 });
    expect(r.bookings.map((b) => b.id)).toEqual(['appt2']);
  });

  it('vagaro: filters to staffId, sends no guessed field, and keeps the page token', async () => {
    const SECOND = { ...VAGARO_APPT, appointmentId: 'b==', serviceProviderId: 'sp2' };
    const seen = on(VAGARO, 'POST', '/usa03/api/v2/appointments', { data: [VAGARO_APPT, SECOND] });
    const page = await vagaroClient().listBookings({
      range: VAGARO_RANGE,
      customerId: 'cust1',
      staffId: 'sp2',
      limit: 2,
    });
    expect(page.bookings.map((b) => b.id)).toEqual(['b==']);
    expect(seen.body).toEqual({ businessId: 'biz1', customerId: 'cust1' });
    expect(page.nextPageToken).toBe('2');

    on(VAGARO, 'POST', '/usa03/api/v2/appointments', {
      data: [VAGARO_APPT, { ...VAGARO_APPT, appointmentId: 'c==' }],
    });
    const empty = await vagaroClient().listBookings({
      range: VAGARO_RANGE,
      customerId: 'cust1',
      staffId: 'sp9',
      limit: 2,
    });
    expect(empty.bookings).toEqual([]);
    expect(empty.nextPageToken).toBe('2');
  });
});

// ---------------------------------------------------------------------------
// 7. Wix sends filter together with cursor on later pages
// ---------------------------------------------------------------------------
describe('AUDIT wix: a cursor page sends the cursor, not filter or sort', () => {
  it('listBookings, still trimming to query.range locally', async () => {
    const seen = on(WIX, 'POST', WIX_QUERY, {
      extendedBookings: [
        { booking: wixBooking({ id: 'in' }, '2026-07-20T22:30:00Z') },
        { booking: wixBooking({ id: 'out' }, '2026-07-21T01:00:00Z') },
      ],
      pagingMetadata: { cursors: { next: 'c3' } },
    });

    const page = await wixClient().listBookings({
      range: { start: '2026-07-20T22:00:00Z', end: '2026-07-21T00:00:00Z' },
      staffId: 'staff1',
      status: 'confirmed',
      customerId: 'CT1',
      pageToken: 'c2',
      limit: 10,
    });

    expect(seen.body?.query).toEqual({ cursorPaging: { limit: 10, cursor: 'c2' } });
    expect(page.bookings.map((b) => b.id)).toEqual(['in']);
    expect(page.nextPageToken).toBe('c3');
  });

  it('listStaff', async () => {
    const seen = on(WIX, 'POST', '/bookings/v1/staff-members/query', { staffMembers: [] });
    await wixClient().listStaff!({ pageToken: 'c2', limit: 5 });
    expect(seen.body).toEqual({
      query: { cursorPaging: { limit: 5, cursor: 'c2' } },
      fields: ['RESOURCE_DETAILS'],
    });
  });

  it('listStaff still filters its first page', async () => {
    const seen = on(WIX, 'POST', '/bookings/v1/staff-members/query', { staffMembers: [] });
    await wixClient().listStaff!({ limit: 5 });
    expect(seen.body?.query?.filter).toEqual({ serviceProvider: { $in: [true, false] } });
  });
});

// ---------------------------------------------------------------------------
// 8. Wix date filters must be UTC
// ---------------------------------------------------------------------------
describe('AUDIT wix: listBookings date filters are sent in UTC', () => {
  it('normalizes offset-bearing bounds to Z, keeping milliseconds', async () => {
    const seen = on(WIX, 'POST', WIX_QUERY, { extendedBookings: [] });
    await wixClient().listBookings({
      range: { start: '2026-07-20T18:00:00.250-04:00', end: '2026-07-21T05:30:00+05:30' },
    });
    expect(seen.body?.query?.filter?.startDate).toEqual({
      $gte: '2026-07-20T22:00:00.250Z',
      $lte: '2026-07-21T00:00:00Z',
    });
  });
});

// ---------------------------------------------------------------------------
// 9. Wix and Zenoti reschedules silently drop title, description and location
// ---------------------------------------------------------------------------
describe('AUDIT wix/zenoti: an update refuses fields it cannot write', () => {
  const UNWRITTEN = [
    { title: 'VIP' },
    { description: 'bring forms' },
    { location: 'Room 2' },
    { allDay: true },
  ] as const;

  /** The revision read plus the write, so the update WOULD succeed if sent. */
  const allowWix = (write: 'reschedule' | 'cancel') => {
    on(WIX, 'POST', WIX_QUERY, { extendedBookings: [{ booking: wixBooking({ revision: '7' }) }] });
    on(WIX, 'POST', `/bookings/v2/bookings/B1/${write}`, { booking: wixBooking() });
  };

  /** The whole Zenoti reschedule chain. */
  const allowZenoti = () => {
    on(ZENOTI, 'GET', '/v1/appointments/appt1', ZENOTI_APPT);
    on(ZENOTI, 'POST', '/v1/bookings', { id: 'bk2' });
    on(ZENOTI, 'GET', '/v1/bookings/bk2/slots', { slots: [{ Time: '2026-07-21T22:00:00Z' }] });
    on(ZENOTI, 'POST', '/v1/bookings/bk2/slots/reserve', { status: 'Reserved' });
    on(ZENOTI, 'POST', '/v1/bookings/bk2/slots/confirm', {
      invoice: { items: [{ appointment_id: 'appt1' }] },
    });
    on(ZENOTI, 'GET', '/v1/appointments/appt1', ZENOTI_APPT);
  };

  it('wix: a reschedule refuses title, description, location and allDay, sending nothing', async () => {
    for (const extra of UNWRITTEN) {
      allowWix('reschedule');
      const field = Object.keys(extra)[0]!;
      const err = await failure(wixClient().updateBooking('B1', { range: WIX_RANGE, ...extra }));
      expect(err?.code, field).toBe('INVALID_INPUT');
      expect(err?.message, field).toContain(field);
    }
    expect(agent.pendingInterceptors()).toHaveLength(2 * UNWRITTEN.length);
  });

  it('wix: a cancel-by-update refuses the fields it cannot write, sending nothing', async () => {
    const extras = [
      { title: 'VIP' },
      { staffId: 'staff2' },
      { serviceId: 'svc2' },
      { location: 'x' },
    ];
    for (const extra of extras) {
      allowWix('cancel');
      const field = Object.keys(extra)[0]!;
      const err = await failure(wixClient().updateBooking('B1', { status: 'cancelled', ...extra }));
      expect(err?.code, field).toBe('INVALID_INPUT');
      expect(err?.message, field).toContain(field);
    }
    expect(agent.pendingInterceptors()).toHaveLength(2 * extras.length);
  });

  it('wix: still reschedules with notify and allDay: false', async () => {
    allowWix('reschedule');
    const b = await wixClient().updateBooking('B1', {
      range: WIX_RANGE,
      notify: true,
      allDay: false,
    });
    expect(b.id).toBe('B1');
    agent.assertNoPendingInterceptors();
  });

  it('zenoti: a reschedule refuses title, description, location and allDay, sending nothing', async () => {
    for (const extra of UNWRITTEN) {
      allowZenoti();
      const field = Object.keys(extra)[0]!;
      const err = await failure(
        zenotiClient().updateBooking('appt1', { range: WIX_RANGE, ...extra }),
      );
      expect(err?.code, field).toBe('INVALID_INPUT');
      expect(err?.message, field).toContain(field);
    }
    expect(agent.pendingInterceptors()).toHaveLength(6 * UNWRITTEN.length);
  });

  it('zenoti: still reschedules with notify', async () => {
    allowZenoti();
    const b = await zenotiClient().updateBooking('appt1', { range: WIX_RANGE, notify: true });
    expect(b.id).toBe('appt1');
    agent.assertNoPendingInterceptors();
  });
});

// ---------------------------------------------------------------------------
// 10. Wix booking times: the slot's dates are local wall clock, not instants
// ---------------------------------------------------------------------------
describe('AUDIT wix: a booking maps to instants, not the slot local wall clock', () => {
  /** What Wix documents a booking to carry: top-level `startDate`/`endDate` in
   *  UTC (`YYYY-MM-DDThh:mm:ss.sssZ`), and the slot's dates as local time
   *  strings in `slot.timezone`. 10:00 in Los Angeles (PDT) is 17:00Z. */
  const LA_BOOKING = {
    id: 'B9',
    startDate: '2026-07-20T17:00:00.000Z',
    endDate: '2026-07-20T17:45:00.000Z',
    bookedEntity: {
      title: 'Haircut',
      slot: {
        serviceId: 'svc1',
        startDate: '2026-07-20T10:00:00',
        endDate: '2026-07-20T10:45:00',
        timezone: 'America/Los_Angeles',
        resource: { id: 'staff1' },
      },
    },
    status: 'CONFIRMED',
  };
  const read = (...bookings: unknown[]) =>
    on(WIX, 'POST', WIX_QUERY, { extendedBookings: bookings.map((booking) => ({ booking })) });

  it('takes the top-level UTC startDate/endDate and keeps the slot timezone', async () => {
    read(LA_BOOKING);
    const b = await wixClient().getBooking('B9');
    expect(b.range).toEqual({
      start: '2026-07-20T17:00:00.000Z',
      end: '2026-07-20T17:45:00.000Z',
      timezone: 'America/Los_Angeles',
    });
  });

  it('trims listBookings on those instants', async () => {
    // 18:30 on the 20th in Los Angeles is 01:30Z on the 21st: outside the window.
    const LATE = {
      ...LA_BOOKING,
      id: 'LATE',
      startDate: '2026-07-21T01:30:00.000Z',
      endDate: '2026-07-21T02:15:00.000Z',
      bookedEntity: {
        ...LA_BOOKING.bookedEntity,
        slot: {
          ...LA_BOOKING.bookedEntity.slot,
          startDate: '2026-07-20T18:30:00',
          endDate: '2026-07-20T19:15:00',
        },
      },
    };
    read(LA_BOOKING, LATE);
    const page = await wixClient().listBookings({
      range: { start: '2026-07-20T16:00:00Z', end: '2026-07-20T19:00:00Z' },
    });
    expect(page.bookings.map((b) => b.id)).toEqual(['B9']);
    expect(page.bookings[0]!.range.start).toBe('2026-07-20T17:00:00.000Z');
  });

  it('converts the slot wall clock in slot.timezone when the UTC fields are absent', async () => {
    for (const [local, localEnd, utc] of [
      ['2026-07-20T10:00:00', '2026-07-20T10:45:00', '2026-07-20T17:00:00Z'], // PDT
      ['2026-01-20T10:00:00', '2026-01-20T10:45:00', '2026-01-20T18:00:00Z'], // PST
    ] as const) {
      const { startDate: _start, endDate: _end, ...withoutUtc } = LA_BOOKING;
      read({
        ...withoutUtc,
        bookedEntity: {
          ...LA_BOOKING.bookedEntity,
          slot: { ...LA_BOOKING.bookedEntity.slot, startDate: local, endDate: localEnd },
        },
      });
      const b = await wixClient().getBooking('B9');
      expect(isInstant(b.range.start), local).toBe(true);
      expect(isInstant(b.range.end), local).toBe(true);
      expect(Date.parse(b.range.start), local).toBe(Date.parse(utc));
      expect(Date.parse(b.range.end) - Date.parse(b.range.start), local).toBe(45 * 60_000);
      expect(b.range.timezone).toBe('America/Los_Angeles');
    }
  });

  it('refuses a booking whose time cannot be placed rather than return a local time', async () => {
    read({
      id: 'B9',
      bookedEntity: { slot: { startDate: '2026-07-20T10:00:00', endDate: '2026-07-20T10:45:00' } },
      status: 'CONFIRMED',
    });
    const err = await failure(wixClient().getBooking('B9'));
    expect(err?.code).toBe('UPSTREAM');
  });

  it('maps a course booking (bookedEntity.schedule) from its top-level UTC dates', async () => {
    read({
      id: 'C1',
      startDate: '2026-09-01T16:00:00.000Z',
      endDate: '2026-11-24T17:00:00.000Z',
      bookedEntity: {
        title: 'Pottery course',
        schedule: {
          scheduleId: 'sch1',
          timezone: 'America/New_York',
          firstSessionStart: '2026-09-01T12:00:00',
          lastSessionEnd: '2026-11-24T12:00:00',
        },
      },
      status: 'CONFIRMED',
    });
    const b = await wixClient().getBooking('C1');
    expect(b.range).toEqual({
      start: '2026-09-01T16:00:00.000Z',
      end: '2026-11-24T17:00:00.000Z',
      timezone: 'America/New_York',
    });
  });
});
