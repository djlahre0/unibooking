import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher, type Dispatcher } from 'undici';
import { microsoftBookings } from '../../src/adapters/microsoft_bookings';
import { outlook } from '../../src/adapters/outlook';
import { graphToInstant } from '../../src/graph';
import { zoneOffsetMinutes } from '../../src/tz';

/**
 * Regression tests for the Microsoft (Graph) defects found in the 2026-11-30
 * audit: Microsoft Bookings and Outlook. Each asserts the corrected behaviour.
 */

const GRAPH = 'https://graph.microsoft.com';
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

const pool = () => agent.get(GRAPH);

/** Answer one request matching `method` and `match`, recording what was sent. */
function serve(method: string, match: (path: string) => boolean, reply: unknown, status = 200) {
  const seen: { path?: string; body?: any; headers?: Record<string, string>; calls: number } = {
    calls: 0,
  };
  pool()
    .intercept({ path: match, method })
    .reply(
      status,
      (opts) => {
        seen.calls++;
        seen.path = String(opts.path);
        seen.headers = Object.fromEntries(
          Object.entries(opts.headers as Record<string, string>).map(([k, v]) => [
            k.toLowerCase(),
            v,
          ]),
        );
        if (opts.body) seen.body = JSON.parse(String(opts.body));
        return typeof reply === 'string' ? reply : JSON.stringify(reply);
      },
      { headers: JSON_HEADERS },
    );
  return seen;
}

const BIZ = 'contoso@contoso.onmicrosoft.com';
const BASE = `/v1.0/solutions/bookingBusinesses/${encodeURIComponent(BIZ)}`;
const bookings = () => microsoftBookings({ accessToken: 't', businessId: BIZ });
const RANGE = { start: '2026-07-20T00:00:00Z', end: '2026-07-21T00:00:00Z' };
const appt = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  serviceId: 'svc1',
  serviceName: 'Haircut',
  staffMemberIds: ['staff1'],
  start: { dateTime: '2026-07-20T22:00:00.0000000', timeZone: 'UTC' },
  end: { dateTime: '2026-07-20T22:45:00.0000000', timeZone: 'UTC' },
  customers: [],
  ...over,
});

// ---------------------------------------------------------------------------
// 1. Bookings availability: Windows display names observe DST
// ---------------------------------------------------------------------------
describe('AUDIT microsoft_bookings: getStaffAvailability times in a DST zone', () => {
  // getStaffAvailability labels every window with a Windows display name (its
  // documented example uses this exact string), which Intl cannot resolve.
  const PACIFIC = '(UTC-08:00) Pacific Time (US & Canada)';

  it('reads a Pacific window on 2026-07-20 at 08:00 local as 15:00Z (PDT, not PST)', async () => {
    const seen = serve('POST', (p) => p.startsWith(`${BASE}/getStaffAvailability`), {
      staffAvailabilityItem: [
        {
          staffId: 'staff1',
          availabilityItems: [
            {
              status: 'Available',
              startDateTime: { dateTime: '2026-07-20T08:00:00', timeZone: PACIFIC },
              endDateTime: { dateTime: '2026-07-20T17:00:00', timeZone: PACIFIC },
              serviceId: '',
            },
          ],
        },
      ],
    });
    const slots = await bookings().searchAvailability({ range: RANGE, staffId: 'staff1' });
    expect(seen.calls).toBe(1);
    expect(slots.map((s) => [s.start, s.end])).toEqual([
      ['2026-07-20T15:00:00Z', '2026-07-21T00:00:00Z'],
    ]);
  });

  it('keeps standard time outside DST', () => {
    expect(graphToInstant({ dateTime: '2026-01-20T08:00:00', timeZone: PACIFIC })).toBe(
      '2026-01-20T16:00:00Z',
    );
  });

  // CLDR windowsZones: the display name of each zone, and its IANA zone.
  it.each([
    ['(UTC-08:00) Pacific Time (US & Canada)', 'America/Los_Angeles'],
    ['(UTC-07:00) Mountain Time (US & Canada)', 'America/Denver'],
    ['(UTC-07:00) Arizona', 'America/Phoenix'],
    ['(UTC-06:00) Central Time (US & Canada)', 'America/Chicago'],
    ['(UTC-05:00) Eastern Time (US & Canada)', 'America/New_York'],
    ['(UTC-04:00) Atlantic Time (Canada)', 'America/Halifax'],
    ['(UTC-03:30) Newfoundland', 'America/St_Johns'],
    ['(UTC-09:00) Alaska', 'America/Anchorage'],
    ['(UTC-10:00) Hawaii', 'Pacific/Honolulu'],
    ['(UTC-06:00) Saskatchewan', 'America/Regina'],
    ['(UTC-06:00) Guadalajara, Mexico City, Monterrey', 'America/Mexico_City'],
    ['(UTC-08:00) Baja California', 'America/Tijuana'],
    ['(UTC+00:00) Dublin, Edinburgh, Lisbon, London', 'Europe/London'],
    ['(UTC+01:00) Amsterdam, Berlin, Bern, Rome, Stockholm, Vienna', 'Europe/Berlin'],
    ['(UTC+01:00) Brussels, Copenhagen, Madrid, Paris', 'Europe/Paris'],
    ['(UTC+01:00) Belgrade, Bratislava, Budapest, Ljubljana, Prague', 'Europe/Budapest'],
    ['(UTC+01:00) Sarajevo, Skopje, Warsaw, Zagreb', 'Europe/Warsaw'],
    ['(UTC+02:00) Athens, Bucharest', 'Europe/Bucharest'],
    ['(UTC+02:00) Helsinki, Kyiv, Riga, Sofia, Tallinn, Vilnius', 'Europe/Kiev'],
    ['(UTC+02:00) Chisinau', 'Europe/Chisinau'],
    ['(UTC+03:00) Moscow, St. Petersburg', 'Europe/Moscow'],
    ['(UTC+10:00) Canberra, Melbourne, Sydney', 'Australia/Sydney'],
    ['(UTC+09:30) Adelaide', 'Australia/Adelaide'],
    ['(UTC+09:30) Darwin', 'Australia/Darwin'],
    ['(UTC+10:00) Brisbane', 'Australia/Brisbane'],
    ['(UTC+08:00) Perth', 'Australia/Perth'],
    ['(UTC+10:00) Hobart', 'Australia/Hobart'],
    ['(UTC+12:00) Auckland, Wellington', 'Pacific/Auckland'],
    ['(UTC+05:30) Chennai, Kolkata, Mumbai, New Delhi', 'Asia/Kolkata'],
    ['(UTC+09:00) Osaka, Sapporo, Tokyo', 'Asia/Tokyo'],
    ['(UTC+08:00) Beijing, Chongqing, Hong Kong, Urumqi', 'Asia/Shanghai'],
    ['(UTC-03:00) Brasilia', 'America/Sao_Paulo'],
    ['(UTC+02:00) Harare, Pretoria', 'Africa/Johannesburg'],
    ['(UTC) Coordinated Universal Time', 'Etc/UTC'],
  ])('%s follows %s in January and July', (display, iana) => {
    for (const at of ['2026-01-15T12:00:00Z', '2026-07-15T12:00:00Z']) {
      const date = new Date(at);
      expect(zoneOffsetMinutes(display, date), `${display} at ${at}`).toBe(
        zoneOffsetMinutes(iana, date),
      );
    }
  });

  it('matches a display name regardless of case and spacing', () => {
    const july = new Date('2026-07-15T12:00:00Z');
    expect(zoneOffsetMinutes('(UTC-08:00)  pacific time (US & canada) ', july)).toBe(-420);
  });

  it('falls back to the prefix offset for a display name it cannot map', () => {
    const july = new Date('2026-07-15T12:00:00Z');
    expect(zoneOffsetMinutes('(UTC-08:00) Somewhere Unlisted', july)).toBe(-480);
    expect(zoneOffsetMinutes('(UTC+05:45) Somewhere Else', july)).toBe(345);
  });

  // Windows ids that disagreed with CLDR (an hour off all year) or were absent
  // (so they fell back to treating local time as UTC).
  it.each([
    ['Mountain Standard Time (Mexico)', 'America/Mazatlan'],
    ['Central Asia Standard Time', 'Asia/Bishkek'],
    ['British Columbia Standard Time', 'America/Vancouver'],
    ['Alberta Standard Time', 'America/Edmonton'],
    ['Manitoba Standard Time', 'America/Winnipeg'],
    ['Greenland Standard Time', 'America/Nuuk'],
    ['N. Central Asia Standard Time', 'Asia/Novosibirsk'],
    ['Tomsk Standard Time', 'Asia/Tomsk'],
    ['Mauritius Standard Time', 'Indian/Mauritius'],
    ['Sao Tome Standard Time', 'Africa/Sao_Tome'],
    ['South Sudan Standard Time', 'Africa/Juba'],
  ])('Windows id %s resolves like %s (CLDR windowsZones)', (id, iana) => {
    for (const at of ['2026-01-15T12:00:00Z', '2026-07-15T12:00:00Z']) {
      const date = new Date(at);
      expect(zoneOffsetMinutes(id, date), `${id} at ${at}`).toBe(zoneOffsetMinutes(iana, date));
    }
  });
});

// ---------------------------------------------------------------------------
// 2. Bookings createBooking: an existing customer is linked, not duplicated
// ---------------------------------------------------------------------------
describe('AUDIT microsoft_bookings: createBooking links customer.id', () => {
  it('sends customerId and reads it back into Booking.customer.id', async () => {
    const seen = serve('POST', (p) => p.startsWith(`${BASE}/appointments`), {
      ...appt('a1'),
      customers: [
        {
          '@odata.type': '#microsoft.graph.bookingCustomerInformation',
          customerId: 'cust-1',
          name: 'Jane',
          emailAddress: 'jane@example.com',
        },
      ],
    });
    const b = await bookings().createBooking({
      title: 'Haircut',
      range: { start: '2026-07-20T22:00:00Z', end: '2026-07-20T22:45:00Z' },
      customer: { id: 'cust-1', name: 'Jane', email: 'jane@example.com' },
    });
    expect(seen.body.customers).toEqual([
      {
        '@odata.type': '#microsoft.graph.bookingCustomerInformation',
        customerId: 'cust-1',
        name: 'Jane',
        emailAddress: 'jane@example.com',
      },
    ]);
    expect(b.customer).toEqual({ id: 'cust-1', email: 'jane@example.com', name: 'Jane' });
  });

  it('sends no customerId when the customer has no id', async () => {
    const seen = serve('POST', (p) => p.startsWith(`${BASE}/appointments`), appt('a1'));
    await bookings().createBooking({
      title: 'Haircut',
      range: { start: '2026-07-20T22:00:00Z', end: '2026-07-20T22:45:00Z' },
      customer: { name: 'Jane', email: 'jane@example.com' },
    });
    expect(seen.body.customers[0]).not.toHaveProperty('customerId');
  });
});

// ---------------------------------------------------------------------------
// 3. Bookings listBookings: staffId and customerId filter
// ---------------------------------------------------------------------------
describe('AUDIT microsoft_bookings: listBookings honours staffId and customerId', () => {
  const PAGE = [
    appt('only-1', { staffMemberIds: ['staff1'], customers: [{ customerId: 'c1' }] }),
    appt('only-2', { staffMemberIds: ['staff2'], customers: [{ customerId: 'c2' }] }),
    appt('both', {
      staffMemberIds: ['staff2', 'staff1'],
      customers: [{ customerId: 'c2' }, { customerId: 'c1' }],
    }),
  ];
  const NEXT = `${GRAPH}${BASE}/calendarView?$skiptoken=P2`;

  it('returns only the given staff member’s appointments', async () => {
    serve('GET', (p) => p.startsWith(`${BASE}/calendarView`), { value: PAGE });
    const r = await bookings().listBookings({ range: RANGE, staffId: 'staff1' });
    expect(r.bookings.map((b) => b.id)).toEqual(['only-1', 'both']);
  });

  it('returns only the given customer’s appointments', async () => {
    serve('GET', (p) => p.startsWith(`${BASE}/calendarView`), { value: PAGE });
    const r = await bookings().listBookings({ range: RANGE, customerId: 'c2' });
    expect(r.bookings.map((b) => b.id)).toEqual(['only-2', 'both']);
  });

  it('keeps nextPageToken when a page filters down to nothing', async () => {
    serve('GET', (p) => p.startsWith(`${BASE}/calendarView`), {
      value: PAGE,
      '@odata.nextLink': NEXT,
    });
    const r = await bookings().listBookings({ range: RANGE, staffId: 'nobody' });
    expect(r.bookings).toEqual([]);
    expect(r.nextPageToken).toBe(NEXT);
  });
});

// ---------------------------------------------------------------------------
// 4. Bookings customers.findOrCreate
// ---------------------------------------------------------------------------
describe('AUDIT microsoft_bookings: customers.findOrCreate', () => {
  const CUSTOMERS = `${BASE}/customers`;
  const list = (value: unknown[], next?: string) => ({
    value,
    ...(next ? { '@odata.nextLink': next } : {}),
  });

  it('sends the phone when it creates a customer', async () => {
    serve('GET', (p) => p.startsWith(CUSTOMERS), list([]));
    const created = serve('POST', (p) => p.startsWith(CUSTOMERS), { id: 'c-new' }, 201);
    const id = await bookings().customers!.findOrCreate({
      name: 'Jane',
      email: 'jane@example.com',
      phone: '+15550100',
    });
    expect(id).toBe('c-new');
    expect(created.body).toEqual({
      '@odata.type': '#microsoft.graph.bookingCustomer',
      displayName: 'Jane',
      emailAddress: 'jane@example.com',
      phones: [{ number: '+15550100', type: 'mobile' }],
    });
  });

  it('finds a phone-only customer by any of their phone numbers', async () => {
    const scan = serve(
      'GET',
      (p) => p.startsWith(CUSTOMERS),
      list([
        { id: 'c-other', displayName: 'Other', phones: [{ number: '+15550999', type: 'home' }] },
        {
          id: 'c-jane',
          displayName: 'Jane',
          phones: [
            { number: '+15550111', type: 'home' },
            { number: '+15550100', type: 'mobile' },
          ],
        },
      ]),
    );
    const id = await bookings().customers!.findOrCreate({ phone: '+15550100' });
    expect(id).toBe('c-jane');
    expect(scan.calls).toBe(1);
    agent.assertNoPendingInterceptors(); // and no POST
  });

  it('creates a phone-only customer, named by the phone, when none matches', async () => {
    serve('GET', (p) => p.startsWith(CUSTOMERS), list([{ id: 'c-x', displayName: 'X' }]));
    const created = serve('POST', (p) => p.startsWith(CUSTOMERS), { id: 'c-new' }, 201);
    expect(await bookings().customers!.findOrCreate({ phone: '+15550100' })).toBe('c-new');
    expect(created.body).toMatchObject({
      displayName: '+15550100',
      phones: [{ number: '+15550100', type: 'mobile' }],
    });
  });

  it('refuses to create when the scan stops at its page cap without a match', async () => {
    // Every page has a successor: the scan hits its cap with customers unseen,
    // so "no match" is unknown and creating could duplicate one further on.
    let gets = 0;
    pool()
      .intercept({ path: (p) => p.startsWith(CUSTOMERS), method: 'GET' })
      .reply(
        200,
        () => {
          gets++;
          return JSON.stringify(
            list(
              [{ id: `c${gets}`, emailAddress: `other${gets}@x.com` }],
              `${GRAPH}${CUSTOMERS}?$skiptoken=P${gets + 1}`,
            ),
          );
        },
        { headers: JSON_HEADERS },
      )
      .persist();
    // No POST interceptor: a create would fail as NETWORK, not this code.
    const err = await failure(bookings().customers!.findOrCreate({ email: 'jane@example.com' }));
    expect(err).toMatchObject({ provider: 'microsoft_bookings', code: 'UNSUPPORTED' });
    expect(String(err.message)).toContain('customer.id');
    expect(gets).toBe(50);
  });
});

// ---------------------------------------------------------------------------
// 5. Bookings availability: serviceId restricts the staff asked about
// ---------------------------------------------------------------------------
describe('AUDIT microsoft_bookings: searchAvailability honours serviceId', () => {
  const availability = () =>
    serve('POST', (p) => p.startsWith(`${BASE}/getStaffAvailability`), {
      staffAvailabilityItem: [],
    });

  it("queries only the service's staff", async () => {
    serve('GET', (p) => p.startsWith(`${BASE}/services/svc1`), {
      id: 'svc1',
      displayName: 'Cut',
      staffMemberIds: ['m2', 'm3'],
    });
    const seen = availability();
    // No staffMembers interceptor: enumerating all staff would fail.
    await bookings().searchAvailability({ range: RANGE, serviceId: 'svc1' });
    expect(seen.body.staffIds).toEqual(['m2', 'm3']);
  });

  it('asks about every staff member when the service lists none', async () => {
    serve('GET', (p) => p.startsWith(`${BASE}/services/svc1`), {
      id: 'svc1',
      displayName: 'Cut',
      staffMemberIds: [],
    });
    serve('GET', (p) => p.startsWith(`${BASE}/staffMembers`), {
      value: [
        { id: 'm1', displayName: 'A' },
        { id: 'm2', displayName: 'B' },
      ],
    });
    const seen = availability();
    await bookings().searchAvailability({ range: RANGE, serviceId: 'svc1' });
    expect(seen.body.staffIds).toEqual(['m1', 'm2']);
  });

  it('finds nothing for a staff member who does not perform the service', async () => {
    serve('GET', (p) => p.startsWith(`${BASE}/services/svc1`), {
      id: 'svc1',
      displayName: 'Cut',
      staffMemberIds: ['m2'],
    });
    // No getStaffAvailability interceptor: asking about m1 would be the bug.
    const slots = await bookings().searchAvailability({
      range: RANGE,
      serviceId: 'svc1',
      staffId: 'm1',
    });
    expect(slots).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// 6. Followed links stay on the mailbox / business and resource asked for
// ---------------------------------------------------------------------------
describe('AUDIT outlook: a pageToken or syncToken cannot address another resource', () => {
  const ME = () => outlook({ accessToken: 't' });
  const JANE = () => outlook({ accessToken: 't', userId: 'jane@contoso.com' });
  const VICTIM_VIEW = `${GRAPH}/v1.0/users/victim@corp.com/calendarView?startDateTime=2026-07-20T00:00:00Z&endDateTime=2026-07-21T00:00:00Z&$skip=10`;

  // MockAgent has net connect disabled and no interceptor here, so a request
  // that was sent would fail as NETWORK: INVALID_INPUT proves none was.
  it.each([
    ['another mailbox', VICTIM_VIEW],
    [
      'another mailbox, OData key form',
      `${GRAPH}/v1.0/users('victim%40corp.com')/calendarView?$skip=10`,
    ],
    ['another collection', `${GRAPH}/v1.0/users/jane@contoso.com/messages?$skip=10`],
    [
      'a dot-segment escape',
      `${GRAPH}/v1.0/users/jane@contoso.com/../victim@corp.com/calendarView`,
    ],
    [
      'an encoded dot-segment escape',
      `${GRAPH}/v1.0/users/jane@contoso.com/%2e%2e/victim@corp.com/calendarView`,
    ],
    [
      'an encoded slash',
      `${GRAPH}/v1.0/users/jane@contoso.com%2F..%2Fvictim@corp.com/calendarView`,
    ],
    ['no version segment', `${GRAPH}/users/jane@contoso.com/calendarView?$skip=10`],
    [
      'a sub-resource of the view',
      `${GRAPH}/v1.0/users/jane@contoso.com/calendarView/ev1/attachments`,
    ],
  ])('listBookings refuses a pageToken for %s', async (_what, token) => {
    const err = await failure(JANE().listBookings({ range: RANGE, pageToken: token }));
    expect(err).toMatchObject({ provider: 'outlook', code: 'INVALID_INPUT' });
  });

  it('refuses a users/{id} link for a client reading its own (me) calendar', async () => {
    const err = await failure(ME().listBookings({ range: RANGE, pageToken: VICTIM_VIEW }));
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('refuses another calendar of the same mailbox when pinned to a calendarId', async () => {
    const err = await failure(
      outlook({ accessToken: 't', calendarId: 'AAMk-A=' }).listBookings({
        range: RANGE,
        pageToken: `${GRAPH}/v1.0/me/calendars/AAMk-B%3D/calendarView?$skip=10`,
      }),
    );
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
  });

  it('refuses a syncToken that is not this mailbox’s calendarView delta', async () => {
    for (const token of [
      `${GRAPH}/v1.0/users/victim@corp.com/calendarView/delta?$deltatoken=D1`,
      `${GRAPH}/v1.0/users/jane@contoso.com/calendarView?$skip=10`,
      `${GRAPH}/v1.0/users/jane@contoso.com/events/delta?$deltatoken=D1`,
    ]) {
      expect((await failure(JANE().syncBookings!({ syncToken: token })))?.code, token).toBe(
        'INVALID_INPUT',
      );
      expect((await failure(JANE().syncBookings!({ pageToken: token })))?.code, token).toBe(
        'INVALID_INPUT',
      );
    }
  });

  it('refuses a listCalendars pageToken for any other collection', async () => {
    // listCalendars maps any object with an id, so users or contacts would
    // come back looking like calendars.
    for (const token of [
      `${GRAPH}/v1.0/users?$skiptoken=X`,
      `${GRAPH}/v1.0/users/jane@contoso.com/contacts?$skip=10`,
      `${GRAPH}/v1.0/users/victim@corp.com/calendars?$skip=10`,
    ]) {
      expect((await failure(JANE().listCalendars!({ pageToken: token })))?.code, token).toBe(
        'INVALID_INPUT',
      );
    }
  });

  it('refuses an availability nextLink that leaves the calendar', async () => {
    serve('GET', (p) => p.startsWith('/v1.0/users/jane%40contoso.com/calendarView'), {
      value: [],
      '@odata.nextLink': VICTIM_VIEW,
    });
    const err = await failure(
      outlook(
        { accessToken: 't', userId: 'jane@contoso.com' },
        {
          now: () => new Date('2026-07-01T00:00:00Z'),
        },
      ).searchAvailability({ range: RANGE, durationMinutes: 60 }),
    );
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
  });

  // Real nextLink/deltaLink spellings: Graph echoes the request path, with `$`
  // either raw or as %24, the mailbox raw or percent-encoded, as a path
  // segment or an OData key, in any case.
  it.each([
    [
      'me',
      {},
      `${GRAPH}/v1.0/me/calendarView?startDateTime=2026-07-20T00%3A00%3A00Z&endDateTime=2026-07-21T00%3A00%3A00Z&%24top=50&%24skip=50`,
    ],
    [
      'users/{upn}, raw @',
      { userId: 'jane@contoso.com' },
      `${GRAPH}/v1.0/users/jane@contoso.com/calendarView?%24top=6&%24skip=6`,
    ],
    [
      'users/{upn}, %40',
      { userId: 'jane@contoso.com' },
      `${GRAPH}/v1.0/users/jane%40contoso.com/calendarView?$skip=50`,
    ],
    [
      "users('{upn}')",
      { userId: 'jane@contoso.com' },
      `${GRAPH}/v1.0/users('jane%40contoso.com')/calendarView?$skip=50`,
    ],
    [
      'other casing',
      { userId: 'jane@contoso.com' },
      `${GRAPH}/v1.0/Users/JANE@Contoso.com/CalendarView?$skip=50`,
    ],
    [
      'users/{guid}',
      { userId: '622eaaff-0683-4862-9de4-f2ec83c2bd98' },
      `${GRAPH}/v1.0/users/622eaaff-0683-4862-9de4-f2ec83c2bd98/calendarView?$skip=50`,
    ],
    [
      'a calendarId',
      { calendarId: 'AAMkAGI2TGuLAAA=' },
      `${GRAPH}/v1.0/me/calendars/AAMkAGI2TGuLAAA%3D/calendarView?$skip=10`,
    ],
    [
      "calendars('{id}')",
      { calendarId: 'AAMkAGI2TGuLAAA=' },
      `${GRAPH}/v1.0/me/calendars('AAMkAGI2TGuLAAA=')/calendarView?$skip=10`,
    ],
    ['the beta endpoint', {}, `${GRAPH}/beta/me/calendarView?$skip=10`],
  ])('listBookings follows a real nextLink (%s)', async (_what, creds, token) => {
    const seen = serve('GET', (p) => p.includes('skip='), { value: [] });
    const r = await outlook({ accessToken: 't', ...creds }).listBookings({
      range: RANGE,
      pageToken: token,
    });
    expect(r.bookings).toEqual([]);
    expect(seen.calls).toBe(1);
  });

  it('syncBookings follows real nextLinks and deltaLinks', async () => {
    for (const [creds, token] of [
      [{}, `${GRAPH}/v1.0/me/calendarView/delta?$skiptoken=R0usmcCM996atia_s`],
      [{}, `${GRAPH}/v1.0/me/calendarView/delta?%24deltatoken=R0usmcMDNGg0J1E`],
      [
        { userId: 'jane@contoso.com' },
        `${GRAPH}/v1.0/users/jane%40contoso.com/calendarView/delta?$deltatoken=D1`,
      ],
      [
        { userId: 'jane@contoso.com' },
        `${GRAPH}/v1.0/users('jane@contoso.com')/calendarView/delta()?$deltatoken=D1`,
      ],
    ] as const) {
      const seen = serve('GET', (p) => p.includes('token='), {
        value: [],
        '@odata.deltaLink': `${GRAPH}/v1.0/me/calendarView/delta?$deltatoken=NEXT`,
      });
      await outlook({ accessToken: 't', ...creds }).syncBookings!({ syncToken: token });
      expect(seen.calls, token).toBe(1);
    }
  });

  it('listCalendars follows a real nextLink', async () => {
    const seen = serve('GET', (p) => p.includes('skip='), { value: [] });
    await JANE().listCalendars!({
      pageToken: `${GRAPH}/v1.0/users/jane%40contoso.com/calendars?%24top=10&%24skip=10`,
    });
    expect(seen.calls).toBe(1);
  });
});

describe('AUDIT microsoft_bookings: a pageToken cannot leave the business or collection', () => {
  it.each([
    [
      'another business',
      `${GRAPH}/v1.0/solutions/bookingBusinesses/other@fabrikam.com/calendarView?$skiptoken=X`,
    ],
    ['another collection', `${GRAPH}${BASE}/customers?$skiptoken=X`],
    ['a mailbox', `${GRAPH}/v1.0/users/victim@corp.com/calendarView?$skip=10`],
  ])('listBookings refuses a pageToken for %s', async (_what, token) => {
    const err = await failure(bookings().listBookings({ range: RANGE, pageToken: token }));
    expect(err).toMatchObject({ provider: 'microsoft_bookings', code: 'INVALID_INPUT' });
  });

  it('list reads refuse a nextLink of another collection', async () => {
    const customers = `${GRAPH}${BASE}/customers?$skiptoken=X`;
    const staff = `${GRAPH}${BASE}/staffMembers?$skiptoken=X`;
    expect((await failure(bookings().listStaff!({ pageToken: customers })))?.code).toBe(
      'INVALID_INPUT',
    );
    expect((await failure(bookings().listServices!({ pageToken: staff })))?.code).toBe(
      'INVALID_INPUT',
    );
    expect((await failure(bookings().customers!.list!({ pageToken: staff })))?.code).toBe(
      'INVALID_INPUT',
    );
  });

  it('refuses a staff-enumeration nextLink into another business', async () => {
    serve('GET', (p) => p.startsWith(`${BASE}/staffMembers`), {
      value: [{ id: 'm1', displayName: 'A' }],
      '@odata.nextLink': `${GRAPH}/v1.0/solutions/bookingBusinesses/other@fabrikam.com/staffMembers?$skiptoken=X`,
    });
    const err = await failure(bookings().searchAvailability({ range: RANGE }));
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
  });

  it.each([
    ['path segment, %40', `${GRAPH}${BASE}/calendarView?$skiptoken=X`],
    [
      'path segment, raw @',
      `${GRAPH}/v1.0/solutions/bookingBusinesses/${BIZ}/calendarView?%24skiptoken=X`,
    ],
    [
      'OData key',
      `${GRAPH}/v1.0/solutions/bookingBusinesses('${encodeURIComponent(BIZ)}')/calendarView?$skiptoken=X`,
    ],
  ])('listBookings follows a real nextLink (%s)', async (_what, token) => {
    const seen = serve('GET', (p) => p.includes('skiptoken=X'), { value: [appt('a1')] });
    const r = await bookings().listBookings({ range: RANGE, pageToken: token });
    expect(r.bookings.map((b) => b.id)).toEqual(['a1']);
    expect(seen.calls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 7. Outlook watchBookings: the subscription resource is a raw Graph path
// ---------------------------------------------------------------------------
describe('AUDIT outlook: watchBookings subscribes to the raw resource path', () => {
  const SUB = {
    id: 'sub-1',
    resource: 'x',
    expirationDateTime: '2026-07-07T00:00:00Z',
  };
  const watch = (creds: { userId?: string; calendarId?: string }) =>
    outlook({ accessToken: 't', ...creds }, { now: () => new Date('2026-07-01T00:00:00Z') })
      .watchBookings!({ address: 'https://hooks.example/graph', token: 'secret' });

  it('carries a user id and calendar id unescaped, as in Microsoft’s examples', async () => {
    const seen = serve('POST', (p) => p.startsWith('/v1.0/subscriptions'), SUB, 201);
    await watch({ userId: 'jane@contoso.com', calendarId: 'AAMkAGI2TGuLAAA=' });
    expect(seen.body.resource).toBe('users/jane@contoso.com/calendars/AAMkAGI2TGuLAAA=/events');
  });

  it('is me/events by default', async () => {
    const seen = serve('POST', (p) => p.startsWith('/v1.0/subscriptions'), SUB, 201);
    await watch({});
    expect(seen.body.resource).toBe('me/events');
  });
});

// ---------------------------------------------------------------------------
// 8. Outlook cancelBooking with a reason: events the user does not organise
// ---------------------------------------------------------------------------
describe('AUDIT outlook: cancelBooking with a message where /cancel is not available', () => {
  // Graph's documented answer when an attendee calls the cancel action.
  const NOT_ORGANIZER = {
    error: {
      code: 'ErrorInvalidRequest',
      message: "Your request can't be completed. You need to be an organizer to cancel a meeting.",
    },
  };
  const EVENT = '/v1.0/me/events/ev1';
  const cancelPost = (status: number, reply: unknown = '') =>
    serve('POST', (p) => p.startsWith(`${EVENT}/cancel`), reply, status);
  const read = (event: Record<string, unknown>) =>
    serve('GET', (p) => p.startsWith(EVENT) && !p.includes('/cancel'), {
      id: 'ev1',
      '@odata.etag': 'W/"1"',
      ...event,
    });
  const del = () => serve('DELETE', (p) => p.startsWith(EVENT), '', 204);

  it('deletes an event the user attends but does not organise', async () => {
    const post = cancelPost(400, NOT_ORGANIZER);
    const got = read({
      isOrganizer: false,
      attendees: [{ emailAddress: { address: 'me@contoso.com' }, type: 'required' }],
    });
    const deleted = del();
    await outlook({ accessToken: 't' }).cancelBooking('ev1', { reason: 'Sick', notify: true });
    expect(post.calls).toBe(1);
    expect(got.calls).toBe(1);
    expect(deleted.calls).toBe(1);
  });

  it('deletes an event with no attendees when /cancel refuses it', async () => {
    cancelPost(400, { error: { code: 'ErrorInvalidRequest', message: 'no attendees' } });
    read({ isOrganizer: true, attendees: [] });
    const deleted = del();
    await outlook({ accessToken: 't' }).cancelBooking('ev1', { reason: 'Closed' });
    expect(deleted.calls).toBe(1);
  });

  it('guards the fallback DELETE with ifVersion', async () => {
    // The version check before the cancel...
    read({ '@odata.etag': 'W/"V1"' });
    cancelPost(400, NOT_ORGANIZER);
    // ...and the organizer check after it refused.
    read({ '@odata.etag': 'W/"V1"', isOrganizer: false, attendees: [] });
    const deleted = del();
    await outlook({ accessToken: 't' }).cancelBooking('ev1', {
      reason: 'Sick',
      ifVersion: 'W/"V1"',
    });
    expect(deleted.headers?.['if-match']).toBe('W/"V1"');
  });

  it('still reports the error when the user organises a meeting /cancel refused', async () => {
    cancelPost(400, { error: { code: 'ErrorInvalidRequest', message: 'something else' } });
    read({
      isOrganizer: true,
      attendees: [{ emailAddress: { address: 'guest@example.com' }, type: 'required' }],
    });
    // No DELETE interceptor: deleting would send attendees a message-less
    // cancellation when the caller asked for one with a message.
    const err = await failure(outlook({ accessToken: 't' }).cancelBooking('ev1', { reason: 'x' }));
    expect(err).toMatchObject({ code: 'INVALID_INPUT', httpStatus: 400 });
  });

  it("keeps the organizer's cancellation message", async () => {
    const post = cancelPost(202);
    await outlook({ accessToken: 't' }).cancelBooking('ev1', { reason: 'Rescheduled' });
    expect(post.body).toEqual({ comment: 'Rescheduled' });
  });
});

// ---------------------------------------------------------------------------
// 9. Outlook getSchedule: a schedule missing from the answer is not free
// ---------------------------------------------------------------------------
describe('AUDIT outlook: getSchedule answers for fewer mailboxes than asked', () => {
  const CLOCK = { now: () => new Date('2026-07-01T00:00:00Z') };
  const WINDOW = { start: '2026-07-20T09:00:00Z', end: '2026-07-20T12:00:00Z' };
  const busy = {
    status: 'busy',
    start: { dateTime: '2026-07-20T10:00:00.0000000', timeZone: 'UTC' },
    end: { dateTime: '2026-07-20T11:00:00.0000000', timeZone: 'UTC' },
  };
  const getSchedule = (value: unknown[]) =>
    serve('POST', (p) => p.startsWith('/v1.0/me/calendar/getSchedule'), { value });
  const search = (schedules: string[]) =>
    outlook({ accessToken: 't' }, CLOCK).searchAvailability({
      range: WINDOW,
      durationMinutes: 60,
      providerOptions: { schedules },
    });

  it('throws UPSTREAM naming the schedule that did not come back', async () => {
    getSchedule([{ scheduleId: 'jane@contoso.com', scheduleItems: [busy] }]);
    const err = await failure(search(['jane@contoso.com', 'room@contoso.com']));
    expect(err).toMatchObject({ provider: 'outlook', code: 'UPSTREAM' });
    expect(String(err.message)).toContain('room@contoso.com');
    expect(String(err.message)).not.toContain('jane@contoso.com');
  });

  it('throws when the answer is empty', async () => {
    getSchedule([]);
    const err = await failure(search(['jane@contoso.com']));
    expect(err).toMatchObject({ code: 'UPSTREAM' });
    expect(String(err.message)).toContain('jane@contoso.com');
  });

  it('matches schedules case-insensitively and tolerates a repeated request', async () => {
    getSchedule([{ scheduleId: 'Jane@Contoso.com', scheduleItems: [busy] }]);
    const slots = await search(['jane@contoso.com', 'JANE@contoso.com']);
    expect(slots.map((s) => s.start)).toEqual(['2026-07-20T09:00:00Z', '2026-07-20T11:00:00Z']);
  });
});
