import { describe, expect, it } from 'vitest';
import { square } from '../../src/adapters/square';
import { mindbody } from '../../src/adapters/mindbody';
import { calendly } from '../../src/adapters/calendly';
import { withRetry } from '../../src/retry';

type Call = { method: string; path: string; query: URLSearchParams; body: any };

/** A reply with a non-200 status. */
function status(code: number, body: unknown = {}) {
  return { __status: code, body };
}

/**
 * Answers each `METHOD /path` with its replies in order, re-using the last one
 * once the list runs out (so a retry sees the same answer), and records every
 * request. A route that is not listed throws, which surfaces as a NETWORK
 * error: so an assertion on `calls` also proves which writes never happened.
 */
function fake(routes: Record<string, unknown[]>) {
  const calls: Call[] = [];
  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    calls.push({
      method,
      path: url.pathname,
      query: url.searchParams,
      body: typeof init.body === 'string' && init.body ? JSON.parse(init.body) : undefined,
    });
    const replies = routes[`${method} ${url.pathname}`];
    if (!replies || replies.length === 0) {
      throw new Error(`unexpected request: ${method} ${url.pathname}`);
    }
    const next: any = replies.length > 1 ? replies.shift() : replies[0];
    const code = typeof next?.__status === 'number' ? next.__status : 200;
    const body = typeof next?.__status === 'number' ? next.body : next;
    return new Response(JSON.stringify(body), {
      status: code,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
  const to = (method: string, path: string) =>
    calls.filter((c) => c.method === method && c.path === path);
  return { fetch, calls, to };
}

async function failure(p: Promise<unknown>): Promise<any> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error('expected the call to fail');
}

// ===========================================================================
// Square
// ===========================================================================

const sq = (fetch: typeof globalThis.fetch) =>
  square({ accessToken: 't', locationId: 'L1' }, { fetch });

const category = (id: string, name: string) => ({
  type: 'CATEGORY',
  id,
  category_data: { name },
});

describe('square: listCategories walks every catalog page', () => {
  it('follows the SearchCatalogObjects cursor and returns every category', async () => {
    const { fetch, to } = fake({
      'POST /v2/catalog/search': [
        { objects: [category('cat_1', 'Hair')], cursor: 'P2' },
        { objects: [category('cat_2', 'Nails')] },
      ],
    });

    const r = await sq(fetch).listCategories!();

    // The method takes no page token, so a cursor handed back could never be
    // used: the second page was simply unreachable.
    expect(r.categories.map((c) => c.id)).toEqual(['cat_1', 'cat_2']);
    expect(r.nextPageToken).toBeUndefined();
    const sent = to('POST', '/v2/catalog/search').map((c) => c.body);
    expect(sent).toHaveLength(2);
    expect(sent[0].cursor).toBeUndefined();
    expect(sent[1]).toMatchObject({ object_types: ['CATEGORY'], cursor: 'P2' });
  });

  it('fails loudly on a cursor that never advances instead of truncating', async () => {
    const { fetch, to } = fake({
      'POST /v2/catalog/search': [{ objects: [category('cat_1', 'Hair')], cursor: 'P2' }],
    });

    const err = await failure(sq(fetch).listCategories!());

    expect(err?.code).toBe('UPSTREAM');
    expect(to('POST', '/v2/catalog/search').length).toBeLessThanOrEqual(3);
  });
});

describe('square: updateStaff rename to a single word', () => {
  const reply = { team_member: { id: 'TM1', given_name: 'Ana', status: 'ACTIVE' } };

  it('clears the old surname with family_name: null (sparse update)', async () => {
    const { fetch, to } = fake({ 'PUT /v2/team-members/TM1': [reply] });

    const staff = await sq(fetch).updateStaff!('TM1', { name: 'Ana' });

    // "Ana Silva" -> "Ana" used to omit family_name, which a sparse update reads
    // as "unchanged", so Square kept "Silva".
    expect(to('PUT', '/v2/team-members/TM1')[0]!.body.team_member).toEqual({
      given_name: 'Ana',
      family_name: null,
    });
    expect(staff.name).toBe('Ana');
  });

  it('still sends both halves of a two-word name, and no name fields when none is given', async () => {
    const { fetch, to } = fake({ 'PUT /v2/team-members/TM1': [reply] });
    const client = sq(fetch);

    await client.updateStaff!('TM1', { name: 'Ana Maria Silva' });
    await client.updateStaff!('TM1', { email: 'ana@x.com' });

    const [named, emailOnly] = to('PUT', '/v2/team-members/TM1').map((c) => c.body.team_member);
    expect(named).toEqual({ given_name: 'Ana', family_name: 'Maria Silva' });
    expect(emailOnly).toEqual({ email_address: 'ana@x.com' });
  });
});

describe('square: customers.list with both email and phone', () => {
  it('sends both exact filters, which SearchCustomers combines with AND', async () => {
    const { fetch, to } = fake({
      'POST /v2/customers/search': [{ customers: [{ id: 'C1', email_address: 'ana@x.com' }] }],
    });

    await sq(fetch).customers!.list!({ email: 'ana@x.com', phone: '+15550100' });

    expect(to('POST', '/v2/customers/search')[0]!.body.query.filter).toEqual({
      email_address: { exact: 'ana@x.com' },
      phone_number: { exact: '+15550100' },
    });
  });

  it('a phone-only filter is unchanged', async () => {
    const { fetch, to } = fake({ 'POST /v2/customers/search': [{ customers: [] }] });

    await sq(fetch).customers!.list!({ phone: '+15550100' });

    expect(to('POST', '/v2/customers/search')[0]!.body.query.filter).toEqual({
      phone_number: { exact: '+15550100' },
    });
  });
});

/** A one-variation appointment ITEM with the given category fields on item_data. */
function sqItem(id: string, categoryFields: Record<string, unknown>) {
  return {
    type: 'ITEM',
    id,
    version: 10,
    item_data: {
      name: `Item ${id}`,
      product_type: 'APPOINTMENTS_SERVICE',
      ...categoryFields,
      variations: [
        {
          type: 'ITEM_VARIATION',
          id: `${id}_VAR`,
          version: 11,
          item_variation_data: { item_id: id, name: 'Regular', service_duration: 1_800_000 },
        },
      ],
    },
  };
}

describe('square: categories after the category_id deprecation', () => {
  const items = [
    // Current shape: `categories`, no legacy field.
    sqItem('NEW', { categories: [{ id: 'cat_2', ordinal: 0 }] }),
    // Multi-category with a designated reporting category.
    sqItem('MULTI', {
      categories: [
        { id: 'cat_3', ordinal: 0 },
        { id: 'cat_9', ordinal: 5 },
      ],
      reporting_category: { id: 'cat_9', ordinal: 5 },
    }),
    // Legacy shape: still honoured.
    sqItem('OLD', { category_id: 'cat_1' }),
  ];

  it('reads categoryId from categories / reporting_category, falling back to category_id', async () => {
    const { fetch } = fake({ 'POST /v2/catalog/search-catalog-items': [{ items }] });

    const { services } = await sq(fetch).listServices!();

    expect(Object.fromEntries(services.map((s) => [s.id, s.categoryId]))).toEqual({
      NEW_VAR: 'cat_2',
      MULTI_VAR: 'cat_9',
      OLD_VAR: 'cat_1',
    });
  });

  it('the categoryId filter matches any category the item belongs to', async () => {
    const { fetch } = fake({ 'POST /v2/catalog/search-catalog-items': [{ items }] });
    const client = sq(fetch);

    expect((await client.listServices!({ categoryId: 'cat_2' })).services.map((s) => s.id)).toEqual(
      ['NEW_VAR'],
    );
    expect((await client.listServices!({ categoryId: 'cat_3' })).services.map((s) => s.id)).toEqual(
      ['MULTI_VAR'],
    );
    expect((await client.listServices!({ categoryId: 'cat_1' })).services.map((s) => s.id)).toEqual(
      ['OLD_VAR'],
    );
  });

  it('updateService writes the item categories back untouched and reports them', async () => {
    const current = sqItem('NEW', { categories: [{ id: 'cat_2', ordinal: 0 }] });
    const variation = current.item_data.variations[0]!;
    const saved = { ...current, item_data: { ...current.item_data, name: 'Renamed' } };
    const { fetch, to } = fake({
      'GET /v2/catalog/object/NEW_VAR': [{ object: variation }],
      'GET /v2/catalog/object/NEW': [{ object: current }],
      'POST /v2/catalog/object': [{ catalog_object: saved }],
    });

    const service = await sq(fetch).updateService!('NEW_VAR', { name: 'Renamed' });

    const sent = to('POST', '/v2/catalog/object')[0]!.body.object;
    expect(sent.item_data.categories).toEqual([{ id: 'cat_2', ordinal: 0 }]);
    expect(sent.item_data.category_id).toBeUndefined();
    expect(service.categoryId).toBe('cat_2');
  });
});

// ===========================================================================
// Mindbody
// ===========================================================================

const mb = (fetch: typeof globalThis.fetch) =>
  mindbody(
    { apiKey: 'k', siteId: '-99', accessToken: 't', timezone: 'America/Los_Angeles' },
    { fetch },
  );

function mbClass(over: Record<string, unknown> = {}) {
  return {
    Id: 501,
    StartDateTime: '2030-06-11T18:00:00',
    EndDateTime: '2030-06-11T19:00:00',
    MaxCapacity: 20,
    TotalBooked: 12,
    WebCapacity: 5,
    TotalBookedWaitlist: 1,
    IsAvailable: true,
    IsCanceled: false,
    ClassDescription: { Id: 77, Name: 'Vinyasa Flow' },
    Staff: { Id: 9 },
    ...over,
  };
}

const CLASSES = 'GET /public/v6/class/classes';
const ADD = 'POST /public/v6/class/addclienttoclass';
const WAITLIST = 'GET /public/v6/class/waitlistentries';
const REMOVE_WAITLIST = 'POST /public/v6/class/removefromwaitlist';
const REMOVE_CLASS = 'POST /public/v6/class/removeclientfromclass';

describe('mindbody: waitlistCapacity', () => {
  it('comes from WaitListSize, never from WebCapacity (the online-booking limit)', async () => {
    const { fetch } = fake({
      [CLASSES]: [
        {
          Classes: [mbClass({ WaitListSize: 3 }), mbClass({ Id: 502 })],
        },
      ],
    });

    const { classes } = await mb(fetch).listClasses!();

    expect(classes[0]!.waitlistCapacity).toBe(3);
    // WebCapacity is "the maximum number of clients allowed to sign up online",
    // so with no WaitListSize there is no waitlist capacity to report.
    expect(classes[1]!.waitlistCapacity).toBeUndefined();
    expect(classes[1]!.waitlistCount).toBe(1);
  });
});

describe('mindbody: cancelling a waitlisted enrolment', () => {
  const full = { Classes: [mbClass({ TotalBooked: 20 })] };

  it('removes the client from the waitlist by WaitlistEntryId, not from the class', async () => {
    const { fetch, calls, to } = fake({
      [CLASSES]: [full],
      [ADD]: [{ Visit: { ClassId: 501, ClientId: 'c1', WaitlistEntryId: 77 } }],
      [WAITLIST]: [{ WaitlistEntries: [{ Id: 77, ClassId: 501, Client: { Id: 'c1' } }] }],
      [REMOVE_WAITLIST]: [{}],
    });
    const client = mb(fetch);

    const booking = await client.enrollInClass!({
      classId: '501',
      customer: { id: 'c1' },
      allowWaitlist: true,
    });
    expect(booking.status).toBe('waitlisted');
    expect(booking.classId).toBe('501');

    await client.cancelBooking(booking.id);

    const lookup = to('GET', '/public/v6/class/waitlistentries');
    expect(lookup).toHaveLength(1);
    expect(lookup[0]!.query.get('request.classIds')).toBe('501');
    expect(lookup[0]!.query.get('request.clientIds')).toBe('c1');
    const removed = to('POST', '/public/v6/class/removefromwaitlist');
    expect(removed).toHaveLength(1);
    expect(removed[0]!.query.get('request.waitlistEntryIds')).toBe('77');
    expect(calls.some((c) => c.path === '/public/v6/class/removeclientfromclass')).toBe(false);
  });

  it('a waitlisted client who has since been promoted is removed from the class', async () => {
    const { fetch, to } = fake({
      [CLASSES]: [full],
      [ADD]: [{ Visit: { ClassId: 501, ClientId: 'c1', WaitlistEntryId: 77 } }],
      [WAITLIST]: [{ WaitlistEntries: [] }],
      [REMOVE_CLASS]: [{}],
    });
    const client = mb(fetch);
    const booking = await client.enrollInClass!({
      classId: '501',
      customer: { id: 'c1' },
      allowWaitlist: true,
    });

    await client.cancelBooking(booking.id, { notify: false });

    const removed = to('POST', '/public/v6/class/removeclientfromclass');
    expect(removed).toHaveLength(1);
    expect(removed[0]!.body).toMatchObject({ ClassId: 501, ClientId: 'c1', SendEmail: false });
    expect(to('POST', '/public/v6/class/removefromwaitlist')).toHaveLength(0);
  });

  it('an enrolled client still goes straight to removeclientfromclass, with no lookup', async () => {
    const { fetch, calls } = fake({ [REMOVE_CLASS]: [{}] });

    await mb(fetch).cancelBooking('class:501:c1');

    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([REMOVE_CLASS]);
  });
});

describe('mindbody: enrollInClass notes', () => {
  it('rejects notes up front: AddClientToClassRequest has no Notes property', async () => {
    const { fetch, calls } = fake({ [CLASSES]: [{ Classes: [mbClass()] }], [ADD]: [{}] });

    const err = await failure(
      mb(fetch).enrollInClass!({ classId: '501', customer: { id: 'c1' }, notes: 'front row' }),
    );

    expect(err?.code).toBe('INVALID_INPUT');
    expect(String(err.message)).toContain('notes');
    // Nothing was read or written: the enrolment never happened.
    expect(calls).toHaveLength(0);
  });
});

// ===========================================================================
// Calendly
// ===========================================================================

const CAL = 'https://api.calendly.com';
const USER = `${CAL}/users/UME`;
const EVENT_TYPE = `${CAL}/event_types/SVC1`;
const INV_A = `${CAL}/scheduled_events/EVT1/invitees/INVA`;
const INV_B = `${CAL}/scheduled_events/EVT1/invitees/INVB`;
const NEW = { start: '2026-07-21T18:00:00Z', end: '2026-07-21T18:30:00Z' };

const cal = (fetch: typeof globalThis.fetch, creds: Record<string, string> = {}) =>
  calendly({ token: 't', user: USER, ...creds }, { fetch });

function event(over: Record<string, unknown> = {}) {
  return {
    uri: `${CAL}/scheduled_events/EVT1`,
    name: 'Consultation',
    status: 'active',
    start_time: '2026-07-20T22:00:00Z',
    end_time: '2026-07-20T22:30:00Z',
    event_type: EVENT_TYPE,
    event_memberships: [{ user: USER }],
    ...over,
  };
}

function invitee(uri: string, email: string, inviteeStatus: 'active' | 'canceled') {
  return { uri, email, name: email.split('@')[0], status: inviteeStatus, timezone: 'UTC' };
}

const page = (collection: unknown[], next?: string) => ({
  collection,
  pagination: next ? { next_page_token: next } : {},
});

const EVT1 = 'GET /scheduled_events/EVT1';
const INVITEES = 'GET /scheduled_events/EVT1/invitees';
const CREATE = 'POST /invitees';
const CANCEL = 'POST /scheduled_events/EVT1/cancellation';
const NO_SHOW = 'POST /invitee_no_shows';
const rebooked = {
  resource: event({ uri: `${CAL}/scheduled_events/EVT2`, start_time: NEW.start }),
};

describe('calendly: reschedule considers active invitees only', () => {
  it('rebooks the active invitee, skipping an already-cancelled one listed first', async () => {
    const { fetch, to } = fake({
      [EVT1]: [{ resource: event() }],
      [INVITEES]: [
        page([invitee(INV_A, 'gone@x.com', 'canceled'), invitee(INV_B, 'bo@x.com', 'active')]),
      ],
      [CREATE]: [rebooked],
      [CANCEL]: [{}],
    });

    const b = await cal(fetch).updateBooking('EVT1', { range: NEW });

    expect(b.id).toBe('EVT2');
    expect(to('POST', '/invitees')[0]!.body.invitee.email).toBe('bo@x.com');
  });

  it('reads past a first page of cancelled invitees', async () => {
    const { fetch, to } = fake({
      [EVT1]: [{ resource: event() }],
      [INVITEES]: [
        page([invitee(INV_A, 'gone@x.com', 'canceled')], 'T2'),
        page([invitee(INV_B, 'bo@x.com', 'active')]),
      ],
      [CREATE]: [rebooked],
      [CANCEL]: [{}],
    });

    await cal(fetch).updateBooking('EVT1', { range: NEW });

    const reads = to('GET', '/scheduled_events/EVT1/invitees');
    expect(reads).toHaveLength(2);
    expect(reads[1]!.query.get('page_token')).toBe('T2');
    expect(to('POST', '/invitees')[0]!.body.invitee.email).toBe('bo@x.com');
  });

  it('refuses a group event with several active invitees, before booking or cancelling', async () => {
    const { fetch, calls } = fake({
      [EVT1]: [{ resource: event() }],
      [INVITEES]: [
        page([invitee(INV_A, 'ana@x.com', 'active'), invitee(INV_B, 'bo@x.com', 'active')]),
      ],
      [CREATE]: [rebooked],
      [CANCEL]: [{}],
    });

    const err = await failure(cal(fetch).updateBooking('EVT1', { range: NEW }));

    // Calendly can only cancel the whole event, so moving one invitee would
    // silently cancel every other one.
    expect(err?.code).toBe('UNSUPPORTED');
    expect(String(err.message)).toContain('2 active invitees');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });
});

describe('calendly: no-show targets one active invitee', () => {
  const afterNoShow = { resource: event() };

  it('marks the active invitee, not a cancelled one listed first', async () => {
    const { fetch, to } = fake({
      [INVITEES]: [
        page([invitee(INV_A, 'gone@x.com', 'canceled'), invitee(INV_B, 'bo@x.com', 'active')]),
      ],
      [NO_SHOW]: [{ resource: { uri: `${CAL}/invitee_no_shows/NS1`, invitee: INV_B } }],
      [EVT1]: [afterNoShow],
    });

    await cal(fetch).updateBooking('EVT1', { status: 'no_show' });

    expect(to('POST', '/invitee_no_shows')[0]!.body).toEqual({ invitee: INV_B });
  });

  it('refuses to guess among several active invitees', async () => {
    const { fetch, calls } = fake({
      [INVITEES]: [
        page([invitee(INV_A, 'ana@x.com', 'active'), invitee(INV_B, 'bo@x.com', 'active')]),
      ],
      [NO_SHOW]: [{}],
      [EVT1]: [afterNoShow],
    });

    const err = await failure(cal(fetch).updateBooking('EVT1', { status: 'no_show' }));

    expect(err?.code).toBe('INVALID_INPUT');
    expect(String(err.message)).toContain('providerOptions.invitee');
    expect(String(err.message)).toContain(INV_A);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('marks the invitee the caller names via providerOptions.invitee', async () => {
    const { fetch, to } = fake({
      [INVITEES]: [
        page([invitee(INV_A, 'ana@x.com', 'active'), invitee(INV_B, 'bo@x.com', 'active')]),
      ],
      [NO_SHOW]: [{ resource: { uri: `${CAL}/invitee_no_shows/NS1`, invitee: INV_B } }],
      [EVT1]: [afterNoShow],
    });

    await cal(fetch).updateBooking('EVT1', {
      status: 'no_show',
      providerOptions: { invitee: INV_B },
    });

    expect(to('POST', '/invitee_no_shows')[0]!.body).toEqual({ invitee: INV_B });
  });

  it('rejects a named invitee who is not an active invitee of this event', async () => {
    const { fetch, calls } = fake({
      [INVITEES]: [
        page([invitee(INV_A, 'gone@x.com', 'canceled'), invitee(INV_B, 'bo@x.com', 'active')]),
      ],
      [NO_SHOW]: [{}],
    });

    const err = await failure(
      cal(fetch).updateBooking('EVT1', { status: 'no_show', providerOptions: { invitee: INV_A } }),
    );

    expect(err?.code).toBe('NOT_FOUND');
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });
});

describe('calendly: the read after a create fails', () => {
  const created = {
    resource: {
      uri: `${CAL}/scheduled_events/EVT2/invitees/INV2`,
      event: `${CAL}/scheduled_events/EVT2`,
      status: 'active',
      email: 'bo@x.com',
      created_at: '2026-07-01T00:00:00Z',
    },
  };

  it('a reschedule still completes and does not book again under withRetry', async () => {
    const { fetch, to } = fake({
      [EVT1]: [{ resource: event() }],
      [INVITEES]: [page([invitee(INV_B, 'bo@x.com', 'active')])],
      [CREATE]: [created],
      'GET /scheduled_events/EVT2': [status(503, { title: 'Service Unavailable' })],
      [CANCEL]: [{}],
    });
    const client = withRetry(cal(fetch), { sleep: async () => undefined });

    const b = await client.updateBooking('EVT1', { range: NEW });

    // The new booking exists the moment Calendly answers the create; losing it
    // to a failed read-back let withRetry book the invitee again.
    expect(to('POST', '/invitees')).toHaveLength(1);
    expect(b).toMatchObject({
      id: 'EVT2',
      provider: 'calendly',
      range: NEW,
      serviceId: EVENT_TYPE,
      status: 'confirmed',
    });
    // ...and the reschedule finished: the original is cancelled.
    expect(to('POST', '/scheduled_events/EVT1/cancellation')).toHaveLength(1);
  });

  it('createBooking returns the new booking rather than an error that hides it', async () => {
    const { fetch, to } = fake({
      [CREATE]: [created],
      'GET /scheduled_events/EVT2': [status(503, { title: 'Service Unavailable' })],
    });

    const b = await cal(fetch).createBooking({
      title: 'Consultation',
      range: NEW,
      serviceId: EVENT_TYPE,
      customer: { email: 'bo@x.com' },
    });

    expect(to('POST', '/invitees')).toHaveLength(1);
    expect(b).toMatchObject({ id: 'EVT2', range: NEW, status: 'confirmed' });
  });
});

describe('calendly: time parameters are sent in UTC', () => {
  it('invitee creation sends start_time as a Z instant', async () => {
    const { fetch, to } = fake({ [CREATE]: [rebooked] });

    await cal(fetch).createBooking({
      title: 'Consultation',
      range: { start: '2026-07-21T14:00:00-04:00', end: '2026-07-21T14:30:00-04:00' },
      serviceId: EVENT_TYPE,
      customer: { email: 'bo@x.com' },
    });

    expect(to('POST', '/invitees')[0]!.body.start_time).toBe('2026-07-21T18:00:00Z');
  });

  it('a reschedule sends the new start_time as a Z instant', async () => {
    const { fetch, to } = fake({
      [EVT1]: [{ resource: event() }],
      [INVITEES]: [page([invitee(INV_B, 'bo@x.com', 'active')])],
      [CREATE]: [rebooked],
      [CANCEL]: [{}],
    });

    await cal(fetch).updateBooking('EVT1', {
      range: { start: '2026-07-21T20:00:00+02:00', end: '2026-07-21T20:30:00+02:00' },
    });

    expect(to('POST', '/invitees')[0]!.body.start_time).toBe('2026-07-21T18:00:00Z');
  });

  it('listBookings sends min_start_time/max_start_time as Z instants', async () => {
    const { fetch, to } = fake({ 'GET /scheduled_events': [page([])] });

    await cal(fetch).listBookings({
      range: { start: '2026-07-20T00:00:00-04:00', end: '2026-07-21T00:00:00.250-04:00' },
    });

    const q = to('GET', '/scheduled_events')[0]!.query;
    expect(q.get('min_start_time')).toBe('2026-07-20T04:00:00Z');
    expect(q.get('max_start_time')).toBe('2026-07-21T04:00:00.250Z');
  });

  it('searchAvailability sends start_time/end_time as Z instants', async () => {
    const { fetch, to } = fake({ 'GET /event_type_available_times': [page([])] });

    await cal(fetch).searchAvailability({
      range: { start: '2026-07-20T09:00:00+05:30', end: '2026-07-21T09:00:00+05:30' },
      serviceId: EVENT_TYPE,
      durationMinutes: 30,
    });

    const q = to('GET', '/event_type_available_times')[0]!.query;
    expect(q.get('start_time')).toBe('2026-07-20T03:30:00Z');
    expect(q.get('end_time')).toBe('2026-07-21T03:30:00Z');
  });

  it('an instant already in Z is sent verbatim', async () => {
    const { fetch, to } = fake({ 'GET /scheduled_events': [page([])] });

    await cal(fetch).listBookings({
      range: { start: '2026-07-20T00:00:00.123456Z', end: '2026-07-21T00:00:00Z' },
    });

    expect(to('GET', '/scheduled_events')[0]!.query.get('min_start_time')).toBe(
      '2026-07-20T00:00:00.123456Z',
    );
  });
});

describe('calendly: listBookings honours staffId and customerId', () => {
  const OTHER = `${CAL}/users/UOTHER`;
  const RANGE = { start: '2026-07-20T00:00:00Z', end: '2026-07-21T00:00:00Z' };

  it('customerId (an invitee email) filters server-side with invitee_email', async () => {
    const { fetch, to } = fake({ 'GET /scheduled_events': [page([event()], 'N2')] });

    const r = await cal(fetch).listBookings({ range: RANGE, customerId: 'bo@x.com' });

    expect(to('GET', '/scheduled_events')[0]!.query.get('invitee_email')).toBe('bo@x.com');
    expect(r.bookings).toHaveLength(1);
    expect(r.nextPageToken).toBe('N2');
  });

  it('a customerId that is not an email is refused rather than ignored', async () => {
    const { fetch, calls } = fake({ 'GET /scheduled_events': [page([event()])] });

    const err = await failure(cal(fetch).listBookings({ range: RANGE, customerId: 'C123' }));

    expect(err?.code).toBe('INVALID_INPUT');
    expect(calls).toHaveLength(0);
  });

  it('staffId (a host user URI) filters each page client-side and keeps the page token', async () => {
    const { fetch, to } = fake({
      'GET /scheduled_events': [
        page(
          [
            event({ uri: `${CAL}/scheduled_events/MINE`, event_memberships: [{ user: USER }] }),
            event({
              uri: `${CAL}/scheduled_events/BOTH`,
              event_memberships: [{ user: USER }, { user: OTHER }],
            }),
          ],
          'N2',
        ),
      ],
    });

    const r = await cal(fetch).listBookings({ range: RANGE, staffId: OTHER });

    expect(r.bookings.map((b) => b.id)).toEqual(['BOTH']);
    expect(r.nextPageToken).toBe('N2');
    // Without organization scope, `user` may only name the token's own user.
    expect(to('GET', '/scheduled_events')[0]!.query.get('user')).toBe(USER);
  });

  it('with organization scope, staffId is also sent as the user filter', async () => {
    const ORG = `${CAL}/organizations/O1`;
    const { fetch, to } = fake({
      'GET /scheduled_events': [page([event({ event_memberships: [{ user: OTHER }] })])],
    });

    const r = await calendly({ token: 't', organization: ORG }, { fetch }).listBookings({
      range: RANGE,
      staffId: OTHER,
    });

    const q = to('GET', '/scheduled_events')[0]!.query;
    expect(q.get('organization')).toBe(ORG);
    expect(q.get('user')).toBe(OTHER);
    expect(r.bookings).toHaveLength(1);
  });
});
