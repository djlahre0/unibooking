import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher, type Dispatcher } from 'undici';
import { boulevard } from '../../src/adapters/boulevard';
import { booker } from '../../src/adapters/booker';

/**
 * Regression tests for the Boulevard and Booker defects found in the
 * 2026-11-30 audit. Each asserts the corrected behavior so the fix can't
 * silently regress.
 *
 * Boulevard shapes follow the Admin API introspection schema the developer
 * portal (developers.joinblvd.com) ships for 2020-01; Booker shapes follow the
 * HireFrederick/booker_ruby gem.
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
  vi.useRealTimers();
  setGlobalDispatcher(previous);
  await agent.close();
});

const failure = async (p: Promise<unknown>): Promise<any> =>
  p.then(() => undefined).catch((err) => err);

/** A header value off undici's mock request options, whichever shape it uses. */
function headerOf(headers: unknown, name: string): string | undefined {
  if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i += 2) {
      if (String(headers[i]).toLowerCase() === name) return String(headers[i + 1]);
    }
    return undefined;
  }
  for (const [k, v] of Object.entries((headers ?? {}) as Record<string, unknown>)) {
    if (k.toLowerCase() === name) return String(v);
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Boulevard
// ---------------------------------------------------------------------------
const BLVD = 'https://dashboard.boulevard.io';
const ADMIN = '/api/2020-01/admin';
const BLVD_CREDS = {
  businessId: 'biz1',
  locationId: 'urn:blvd:Location:L1',
  apiKey: 'key1',
  apiSecret: 'c2VjcmV0',
};
/** A Pacific location that names its zone in the credentials. */
const PACIFIC = { ...BLVD_CREDS, timezone: 'America/Los_Angeles' };

const APPT = {
  id: 'urn:blvd:Appointment:1',
  startAt: '2026-07-20T17:00:00Z',
  endAt: '2026-07-20T17:30:00Z',
  state: 'BOOKED',
  cancelled: false,
  createdAt: '2026-07-01T00:00:00Z',
  cancellation: null,
  client: { id: 'c1', name: 'Jane Doe' },
  appointmentServices: [{ id: 'as1', serviceId: 'svc1', staffId: 'st1' }],
};

type Seen = { op: string; vars: any; query: string };

/** Route a GraphQL POST by root field name. A handler may be a function of the
 *  variables, so a reply can depend on what was asked for. */
function gqlRouter(handlers: Record<string, unknown>, seen: Seen[] = []): Seen[] {
  agent
    .get(BLVD)
    .intercept({ path: ADMIN, method: 'POST' })
    .reply(
      200,
      (opts: any) => {
        const { query, variables } = JSON.parse(String(opts.body));
        const op = Object.keys(handlers).find((name) => query.includes(`${name}(`));
        seen.push({ op: op ?? 'unknown', vars: variables, query });
        const handler = op ? handlers[op] : {};
        const data = typeof handler === 'function' ? handler(variables) : handler;
        return JSON.stringify({ data });
      },
      { headers: JSON_HEADERS },
    )
    .persist();
  return seen;
}

const BOOKING_CHAIN = {
  bookingCreate: {
    bookingCreate: { booking: { id: 'bk1', bookingClients: [{ id: 'bc1' }], errors: [] } },
  },
  bookingAddService: { bookingAddService: { bookingService: { id: 'bs1' } } },
  bookingComplete: { bookingComplete: { bookingAppointments: [{ appointment: APPT }] } },
};

const book = (creds: Record<string, unknown>, start: string, end: string) =>
  boulevard(creds as any).createBooking({
    title: 'Haircut',
    range: { start, end },
    serviceId: 'svc1',
    staffId: 'st1',
    customer: { id: 'c1' },
  });

describe('AUDIT boulevard: NaiveDateTime writes use the location wall clock', () => {
  it('books a Pacific location in its own zone, DST-correct, from a Z instant', async () => {
    const seen = gqlRouter(BOOKING_CHAIN);
    // 17:00Z is 10:00 PDT in July and 18:00Z is 10:00 PST in January. The
    // caller's own offset (Z) used to be kept, landing the booking 7-8h late.
    await book(PACIFIC, '2026-07-20T17:00:00Z', '2026-07-20T17:30:00Z');
    await book(PACIFIC, '2026-01-15T18:00:00Z', '2026-01-15T18:30:00Z');
    const starts = seen.filter((s) => s.op === 'bookingCreate').map((s) => s.vars.input.startTime);
    expect(starts).toEqual(['2026-07-20T10:00:00', '2026-01-15T10:00:00']);
    // The zone came from the credentials, so nothing was looked up.
    expect(seen.map((s) => s.op)).not.toContain('location');
  });

  it("reads Location.tz exactly once when the credentials don't name a zone", async () => {
    const seen = gqlRouter({
      location: { location: { tz: 'America/Los_Angeles' } },
      ...BOOKING_CHAIN,
    });
    await book(BLVD_CREDS, '2026-07-20T17:00:00Z', '2026-07-20T17:30:00Z');
    const lookups = seen.filter((s) => s.op === 'location');
    expect(lookups).toHaveLength(1);
    expect(lookups[0]!.vars).toEqual({ id: 'urn:blvd:Location:L1' });
    expect(lookups[0]!.query).toContain('tz');
    expect(seen.find((s) => s.op === 'bookingCreate')!.vars.input.startTime).toBe(
      '2026-07-20T10:00:00',
    );
  });

  it('keeps the caller-offset wall clock when no zone is available at all', async () => {
    const seen = gqlRouter({ location: { location: null }, ...BOOKING_CHAIN });
    await book(BLVD_CREDS, '2026-07-20T09:00:00-07:00', '2026-07-20T09:30:00-07:00');
    expect(seen.find((s) => s.op === 'bookingCreate')!.vars.input.startTime).toBe(
      '2026-07-20T09:00:00',
    );
  });

  it('rejects a credential zone it cannot resolve before writing anything', async () => {
    const seen = gqlRouter(BOOKING_CHAIN);
    const err = await failure(
      book(
        { ...BLVD_CREDS, timezone: 'Mars/Olympus' },
        '2026-07-20T17:00:00Z',
        '2026-07-20T17:30:00Z',
      ),
    );
    expect(err?.code).toBe('INVALID_INPUT');
    expect(err?.message).toContain('Mars/Olympus');
    expect(seen.map((s) => s.op)).not.toContain('bookingCreate');
  });

  // 05:30Z on the 21st is 22:30 PDT on the 20th: the caller-offset date
  // searched the wrong local day and reported a spurious CONFLICT.
  const lateSlot = (vars: any) => ({
    appointmentRescheduleAvailableTimes:
      vars.input.date === '2026-07-20'
        ? [{ availableTimes: [{ bookableTimeId: 'bt-late', startTime: '2026-07-21T05:30:00Z' }] }]
        : [],
  });

  it('searches reschedule times on the location-local date', async () => {
    const seen = gqlRouter({
      appointmentRescheduleAvailableTimes: lateSlot,
      appointmentReschedule: { appointmentReschedule: { appointment: APPT } },
    });
    await boulevard(PACIFIC).updateBooking('urn:blvd:Appointment:1', {
      range: { start: '2026-07-21T05:30:00Z', end: '2026-07-21T06:00:00Z' },
    });
    const times = seen.find((s) => s.op === 'appointmentRescheduleAvailableTimes')!;
    expect(times.vars.input.date).toBe('2026-07-20');
    expect(seen.find((s) => s.op === 'appointmentReschedule')!.vars.input.bookableTimeId).toBe(
      'bt-late',
    );
  });

  it('resolves the reschedule date through one Location.tz lookup when needed', async () => {
    const seen = gqlRouter({
      location: { location: { tz: 'America/Los_Angeles' } },
      appointmentRescheduleAvailableTimes: lateSlot,
      appointmentReschedule: { appointmentReschedule: { appointment: APPT } },
    });
    await boulevard(BLVD_CREDS).updateBooking('urn:blvd:Appointment:1', {
      range: { start: '2026-07-21T05:30:00Z', end: '2026-07-21T06:00:00Z' },
    });
    expect(seen.map((s) => s.op)).toEqual([
      'location',
      'appointmentRescheduleAvailableTimes',
      'appointmentReschedule',
    ]);
  });

  it("does not let the caller's display zone pick the searched date", async () => {
    // `tz` decides how matches are rendered, and possibly which day `date`
    // names. With the location's zone known, the date is computed in it and
    // `tz` left null (the location's zone), so both readings agree.
    const seen = gqlRouter({
      appointmentRescheduleAvailableTimes: lateSlot,
      appointmentReschedule: { appointmentReschedule: { appointment: APPT } },
    });
    await boulevard(PACIFIC).updateBooking('urn:blvd:Appointment:1', {
      range: {
        start: '2026-07-21T11:00:00+05:30',
        end: '2026-07-21T11:30:00+05:30',
        timezone: 'Asia/Kolkata',
      },
    });
    const times = seen.find((s) => s.op === 'appointmentRescheduleAvailableTimes')!;
    expect(times.vars.input.date).toBe('2026-07-20');
    expect(times.vars.input.tz).toBeUndefined();
  });

  it('accepts the single AppointmentRescheduleAvailableTimesPayload the schema declares', async () => {
    // Every schema version types the field as one payload object, not a list:
    // asArray() on it threw UPSTREAM for every real reschedule.
    const seen = gqlRouter({
      appointmentRescheduleAvailableTimes: {
        appointmentRescheduleAvailableTimes: {
          availableTimes: [{ bookableTimeId: 'bt-1', startTime: '2026-07-20T17:00:00Z' }],
        },
      },
      appointmentReschedule: { appointmentReschedule: { appointment: APPT } },
    });
    await boulevard(PACIFIC).updateBooking('urn:blvd:Appointment:1', {
      range: { start: '2026-07-20T10:00:00-07:00', end: '2026-07-20T10:30:00-07:00' },
    });
    expect(seen.find((s) => s.op === 'appointmentReschedule')!.vars.input.bookableTimeId).toBe(
      'bt-1',
    );
  });

  it('forwards notify as sendNotification, which the schema makes non-null', async () => {
    // AppointmentRescheduleInput.sendNotification is `Boolean!` with no
    // default, so "omit it for the provider default" is not expressible.
    const seen = gqlRouter({
      appointmentRescheduleAvailableTimes: {
        appointmentRescheduleAvailableTimes: {
          availableTimes: [{ bookableTimeId: 'bt-1', startTime: '2026-07-20T17:00:00Z' }],
        },
      },
      appointmentReschedule: { appointmentReschedule: { appointment: APPT } },
    });
    const range = { start: '2026-07-20T10:00:00-07:00', end: '2026-07-20T10:30:00-07:00' };
    await boulevard(PACIFIC).updateBooking('urn:blvd:Appointment:1', { range, notify: true });
    await boulevard(PACIFIC).updateBooking('urn:blvd:Appointment:1', { range });
    const sent = seen
      .filter((s) => s.op === 'appointmentReschedule')
      .map((s) => s.vars.input.sendNotification);
    expect(sent).toEqual([true, false]);
  });
});

describe('AUDIT boulevard: findOrCreate matches by phone and invents no names', () => {
  const NO_MATCH = { clients: { edges: [] } };
  const CREATED = { createClient: { client: { id: 'new1' } } };

  it('looks a phone-only customer up by mobilePhone instead of creating a duplicate', async () => {
    const seen = gqlRouter({
      clients: { clients: { edges: [{ node: { id: 'c7' } }] } },
      createClient: CREATED,
    });
    const id = await boulevard(BLVD_CREDS).customers!.findOrCreate({ phone: '+15550100' });
    expect(id).toBe('c7');
    const lookup = seen.find((s) => s.op === 'clients')!;
    expect(lookup.vars.query).toBe("mobilePhone = '+15550100'");
    expect(lookup.vars.emails).toBeUndefined();
    expect(seen.map((s) => s.op)).not.toContain('createClient');
  });

  it('sends only the name parts the caller gave', async () => {
    const seen = gqlRouter({ clients: NO_MATCH, createClient: CREATED });
    const c = boulevard(BLVD_CREDS);
    await c.customers!.findOrCreate({ name: 'Cher', email: 'cher@example.com' });
    await c.customers!.findOrCreate({ email: 'anon@example.com' });
    await c.customers!.findOrCreate({ name: 'Mary Jane Watson', phone: '+15550101' });
    const inputs = seen.filter((s) => s.op === 'createClient').map((s) => s.vars.input);
    // CreateClientInput has firstName and lastName both nullable.
    expect(inputs).toEqual([
      { firstName: 'Cher', email: 'cher@example.com' },
      { email: 'anon@example.com' },
      { firstName: 'Mary', lastName: 'Jane Watson', mobilePhone: '+15550101' },
    ]);
  });

  it('refuses to create a client from nothing at all', async () => {
    const seen = gqlRouter({ clients: NO_MATCH, createClient: CREATED });
    const err = await failure(boulevard(BLVD_CREDS).customers!.findOrCreate({}));
    expect(err?.code).toBe('INVALID_INPUT');
    expect(seen).toEqual([]);
  });
});

describe('AUDIT boulevard: customers.get uses client(id:)', () => {
  it('reads one client directly instead of walking a bounded list', async () => {
    const seen = gqlRouter({
      client: {
        client: {
          id: 'urn:blvd:Client:9',
          firstName: 'Ana',
          lastName: 'Silva',
          email: 'ana@example.com',
          mobilePhone: '+15550100',
        },
      },
    });
    const r = await boulevard(BLVD_CREDS).customers!.get!('urn:blvd:Client:9');
    expect(r).toMatchObject({
      id: 'urn:blvd:Client:9',
      name: 'Ana Silva',
      email: 'ana@example.com',
      phone: '+15550100',
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.vars).toEqual({ id: 'urn:blvd:Client:9' });
  });

  it('reports a null client as NOT_FOUND', async () => {
    gqlRouter({ client: { client: null } });
    const err = await failure(boulevard(BLVD_CREDS).customers!.get!('urn:blvd:Client:missing'));
    expect(err?.code).toBe('NOT_FOUND');
  });
});

describe('AUDIT boulevard: Basic auth goes through the shared UTF-8 encoder', () => {
  const NOW = Date.UTC(2026, 6, 1, 12, 0, 0);

  async function authorizationFor(creds: typeof BLVD_CREDS): Promise<string | undefined> {
    let header: string | undefined;
    agent
      .get(BLVD)
      .intercept({ path: ADMIN, method: 'POST' })
      .reply(
        200,
        (opts: any) => {
          header = headerOf(opts.headers, 'authorization');
          return JSON.stringify({ data: { appointment: APPT } });
        },
        { headers: JSON_HEADERS },
      );
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    await boulevard(creds).getBooking('urn:blvd:Appointment:1');
    return header;
  }

  function token(creds: typeof BLVD_CREDS): string {
    const payload = `blvd-admin-v1${creds.businessId}${Math.floor(NOW / 1000)}`;
    const mac = createHmac('sha256', Buffer.from(creds.apiSecret, 'base64'))
      .update(payload)
      .digest('base64');
    return `${mac}${payload}`;
  }

  it('is byte-identical to the btoa header for ASCII credentials', async () => {
    const header = await authorizationFor(BLVD_CREDS);
    expect(header).toBe(`Basic ${btoa(`${BLVD_CREDS.apiKey}:${token(BLVD_CREDS)}`)}`);
  });

  it('encodes a non-Latin-1 API key as UTF-8 instead of throwing', async () => {
    const creds = { ...BLVD_CREDS, apiKey: 'clé✓' };
    const header = await authorizationFor(creds);
    const expected = Buffer.from(`clé✓:${token(creds)}`, 'utf8').toString('base64');
    expect(header).toBe(`Basic ${expected}`);
  });
});

// ---------------------------------------------------------------------------
// Booker
// ---------------------------------------------------------------------------
const BOOKER = 'https://api.booker.com';
const APPOINTMENTS = '/v4.1/merchant/appointments';
const CLASSES = '/v4.1/customer/availability/class';

/** Chicago location: one hour behind Booker's Eastern server clock. */
const chicago = (now?: string) =>
  booker(
    { accessToken: 't', subscriptionKey: 'sub', locationId: 'L1', timezone: 'America/Chicago' },
    now ? { now: () => new Date(now) } : undefined,
  );

// 2026-06-11T22:00:00Z is 18:00 Eastern (EDT) wall clock.
const dotNet = (utc: number, suffix = '-0400') => `/Date(${utc}${suffix})/`;

function appointment(over: Record<string, unknown> = {}) {
  return {
    ID: 900,
    StartDateTime: dotNet(Date.UTC(2026, 5, 11, 22)),
    EndDateTime: dotNet(Date.UTC(2026, 5, 11, 23)),
    IsCancelled: false,
    IsNoShow: false,
    CustomerID: 42,
    Employee: { ID: 7 },
    AppointmentTreatments: [{ Treatment: { ID: 55, Name: 'Haircut' } }],
    ...over,
  };
}

/** Serve FindAppointments pages by PageNumber, recording each request body. */
function appointmentPages(pages: Record<number, unknown[]>, bodies: any[] = []): any[] {
  agent
    .get(BOOKER)
    .intercept({ path: APPOINTMENTS, method: 'POST' })
    .reply(
      200,
      (opts: any) => {
        const body = JSON.parse(String(opts.body));
        bodies.push(body);
        return JSON.stringify({ Results: pages[body.PageNumber as number] ?? [] });
      },
      { headers: JSON_HEADERS },
    )
    .persist();
  return bodies;
}

describe('AUDIT booker: business hours arrive as .NET datetimes', () => {
  it('renders /Date(...)/ schedule times as the Eastern wall-clock time of day', async () => {
    agent
      .get(BOOKER)
      .intercept({
        path: (p) => p.split('?')[0]!.startsWith('/v4.1/merchant/location/L1/schedule'),
      })
      .reply(
        200,
        JSON.stringify({
          // The gem's LocationDaySchedule parses Weekday with Date.parse (a day
          // NAME) and StartTime/EndTime as /Date(...)/ values, then formats %T.
          LocationDaySchedules: [
            {
              Weekday: 'Monday',
              StartTime: dotNet(Date.UTC(2026, 6, 6, 13)), // 09:00 EDT
              EndTime: dotNet(Date.UTC(2026, 6, 6, 21, 30)), // 17:30 EDT
            },
            {
              Weekday: 'Sunday',
              StartTime: dotNet(Date.UTC(2026, 0, 4, 16), '-0500'), // 11:00 EST
              EndTime: dotNet(Date.UTC(2026, 0, 4, 20), '-0500'), // 15:00 EST
            },
            {
              // A time-of-day on DateTime.MinValue's date: the zone database
              // only has Eastern's local mean time there, so the offset .NET
              // wrote is what places it.
              Weekday: 'Saturday',
              StartTime: `/Date(${Date.parse('0001-01-01T15:00:00Z')}-0500)/`, // 10:00
              EndTime: `/Date(${Date.parse('0001-01-01T23:00:00Z')}-0500)/`, // 18:00
            },
            {
              // No offset suffix: placed by Eastern's own offset at the epoch.
              Weekday: 'Thursday',
              StartTime: `/Date(${Date.UTC(2026, 6, 9, 12)})/`, // 08:00 EDT
              EndTime: `/Date(${Date.UTC(2026, 6, 9, 20)})/`, // 16:00 EDT
            },
            { Weekday: 'Tuesday', StartTime: '10:00:00', EndTime: '19:00' },
            { Weekday: 'Wednesday', StartTime: 'closed', EndTime: '/Date(soon)/' },
          ],
        }),
        { headers: JSON_HEADERS },
      );

    const hours = await chicago().getBusinessHours!();
    expect(hours.periods).toEqual([
      { dayOfWeek: 'MON', start: '09:00', end: '17:30' },
      { dayOfWeek: 'TUE', start: '10:00', end: '19:00' },
      { dayOfWeek: 'THU', start: '08:00', end: '16:00' },
      { dayOfWeek: 'SAT', start: '10:00', end: '18:00' },
      { dayOfWeek: 'SUN', start: '11:00', end: '15:00' },
    ]);
  });
});

describe('AUDIT booker: listBookings honors staffId and customerId', () => {
  const RANGE = { start: '2026-06-11T00:00:00Z', end: '2026-06-13T00:00:00Z' };

  it('filters each page client-side and keeps the page token', async () => {
    // FindAppointments takes no employee or customer filter in the gem.
    appointmentPages({
      1: [
        appointment({ ID: 900, Employee: { ID: 7 }, CustomerID: 42 }),
        appointment({ ID: 901, Employee: { ID: 8 }, CustomerID: 43 }),
        appointment({ ID: 902, Employee: { ID: 7 }, CustomerID: 43 }),
      ],
    });
    const byStaff = await chicago().listBookings({ range: RANGE, staffId: '7' });
    expect(byStaff.bookings.map((b) => b.id)).toEqual(['900', '902']);
    expect(byStaff.nextPageToken).toBe('2');

    const byCustomer = await chicago().listBookings({ range: RANGE, customerId: '43' });
    expect(byCustomer.bookings.map((b) => b.id)).toEqual(['901', '902']);

    const both = await chicago().listBookings({ range: RANGE, staffId: '8', customerId: '42' });
    expect(both.bookings).toEqual([]);
    // A page that filters down to nothing still has later pages to read.
    expect(both.nextPageToken).toBe('2');
  });

  it('reads the top-level EmployeeID when the Employee object is absent', async () => {
    const { Employee: _omit, ...bare } = appointment();
    appointmentPages({ 1: [{ ...bare, ID: 903, EmployeeID: 9 }] });
    const page = await chicago().listBookings({ range: RANGE, staffId: '9' });
    expect(page.bookings.map((b) => [b.id, b.staffId])).toEqual([['903', '9']]);
  });
});

describe('AUDIT booker: class lookups reach any class listClasses returns', () => {
  const NOW = '2026-06-01T00:00:00Z';
  // 2026-12-18 18:00 Eastern wall clock (EST, 23:00Z) is 18:00 in Chicago,
  // i.e. 2026-12-19T00:00:00Z: 200 days out, past the old ±90-day window.
  const FAR_EPOCH = Date.UTC(2026, 11, 18, 23);
  const farClass = {
    ID: 501,
    StartDateTime: dotNet(FAR_EPOCH, '-0500'),
    EndDateTime: dotNet(FAR_EPOCH + 3_600_000, '-0500'),
    TotalCapacity: 20,
    NumReserved: 3,
    HasClassFilled: false,
    IsEnrollable: true,
    Treatment: { ID: 55, Name: 'Vinyasa Flow' },
  };

  /** Answer like Booker: only classes starting inside the requested window. */
  function classAvailability(bodies: any[] = []): any[] {
    agent
      .get(BOOKER)
      .intercept({ path: CLASSES, method: 'POST' })
      .reply(
        200,
        (opts: any) => {
          const body = JSON.parse(String(opts.body));
          bodies.push(body);
          const epoch = (v: string) => Number(/-?\d+/.exec(v)![0]);
          const inside =
            epoch(body.FromStartDateTime) <= FAR_EPOCH && FAR_EPOCH <= epoch(body.ToStartDateTime);
          return JSON.stringify({ Results: inside ? [farClass] : [] });
        },
        { headers: JSON_HEADERS },
      )
      .persist();
    return bodies;
  }

  const LIST_RANGE = { start: '2026-12-01T00:00:00Z', end: '2027-01-01T00:00:00Z' };

  it('carries the class start in the id, so getClass finds a class 200 days out', async () => {
    classAvailability();
    const client = chicago(NOW);
    const { classes } = await client.listClasses!({ range: LIST_RANGE });
    expect(classes[0]!.id).toBe('501@2026-12-19T00:00:00Z');
    const k = await client.getClass!(classes[0]!.id);
    expect(k.id).toBe('501@2026-12-19T00:00:00Z');
    expect(k.range.start).toBe('2026-12-19T00:00:00Z');
  });

  it('enrolls into that class with the bare ClassInstanceID', async () => {
    classAvailability();
    let sent: any;
    agent
      .get(BOOKER)
      .intercept({ path: '/v4.1/customer/class_appointment/create', method: 'POST' })
      .reply(
        200,
        (opts: any) => {
          sent = JSON.parse(String(opts.body));
          return JSON.stringify({ Appointment: appointment({ ID: 950 }) });
        },
        { headers: JSON_HEADERS },
      );
    const client = chicago(NOW);
    const { classes } = await client.listClasses!({ range: LIST_RANGE });
    const b = await client.enrollInClass!({ classId: classes[0]!.id, customer: { id: '42' } });
    expect(sent).toMatchObject({ LocationID: 'L1', ClassInstanceID: '501' });
    expect(b.classId).toBe('501@2026-12-19T00:00:00Z');
  });

  it('still accepts a v1.0.0 bare id inside the default window', async () => {
    const bodies = classAvailability();
    // "now" is pinned 30 days before the class, inside the ±90-day window.
    const k = await chicago('2026-11-19T00:00:00Z').getClass!('501');
    expect(k.id).toBe('501@2026-12-19T00:00:00Z');
    expect(bodies).toHaveLength(1);
  });

  it('rejects a composite id whose start is not an instant', async () => {
    const err = await failure(chicago(NOW).getClass!('501@not-a-date'));
    expect(err?.code).toBe('INVALID_INPUT');
  });
});

describe('AUDIT booker: paging runs until an EMPTY page, as the gem does', () => {
  const few = (from: number) => [appointment({ ID: from }), appointment({ ID: from + 1 })];

  it('getBooking reads past a short page instead of reporting NOT_FOUND', async () => {
    const bodies = appointmentPages({ 1: few(1), 2: [appointment({ ID: 9001 })] });
    const b = await chicago().getBooking('9001');
    expect(b.id).toBe('9001');
    expect(bodies.map((x) => x.PageNumber)).toEqual([1, 2]);
  });

  it('getBooking stops at the first empty page', async () => {
    const bodies = appointmentPages({ 1: few(1), 2: few(3) });
    const err = await failure(chicago().getBooking('9001'));
    expect(err?.code).toBe('NOT_FOUND');
    expect(bodies.map((x) => x.PageNumber)).toEqual([1, 2, 3]);
  });

  it('listBookings offers another page after a short one, and none after an empty one', async () => {
    appointmentPages({ 1: few(1) });
    const range = { start: '2026-06-11T00:00:00Z', end: '2026-06-13T00:00:00Z' };
    const first = await chicago().listBookings({ range, limit: 100 });
    expect(first.bookings).toHaveLength(2);
    expect(first.nextPageToken).toBe('2');
    const second = await chicago().listBookings({ range, limit: 100, pageToken: '2' });
    expect(second.bookings).toEqual([]);
    expect(second.nextPageToken).toBeUndefined();
  });
});

describe('AUDIT booker: FindAppointments dates go in the .NET form', () => {
  it('sends FromStartDate/ToStartDate as /Date(...)/ local midnights read as Eastern', async () => {
    const bodies = appointmentPages({});
    await chicago().listBookings({
      // 07:00 in Chicago on the 11th and on the 12th.
      range: { start: '2026-06-11T12:00:00Z', end: '2026-06-12T12:00:00Z' },
    });
    // The gem turns a Date param into time_to_booker_datetime(midnight):
    // midnight's wall clock re-read in Eastern (EDT, 04:00Z).
    expect(bodies[0]).toMatchObject({
      FromStartDate: `/Date(${Date.UTC(2026, 5, 11, 4)})/`,
      ToStartDate: `/Date(${Date.UTC(2026, 5, 12, 4)})/`,
    });
  });
});

describe('AUDIT booker: createBooking matches the gem create_appointment body', () => {
  it('posts LocationID, one TreatmentTimeSlot and the Customer, as the gem does', async () => {
    let sent: any;
    agent
      .get(BOOKER)
      .intercept({ path: '/v4.1/customer/appointment/create', method: 'POST' })
      .reply(
        200,
        (opts: any) => {
          sent = JSON.parse(String(opts.body));
          return JSON.stringify({ Appointment: appointment() });
        },
        { headers: JSON_HEADERS },
      );
    await chicago().createBooking({
      title: 'Haircut',
      range: { start: '2026-06-11T23:00:00Z', end: '2026-06-12T00:00:00Z' },
      serviceId: '55',
      staffId: '7',
      customer: { name: 'Dana Lee', email: 'dana@example.com', phone: '555-555-5555' },
    });
    expect(Object.keys(sent).sort()).toEqual(['Customer', 'ItineraryTimeSlotList', 'LocationID']);
    expect(sent.ItineraryTimeSlotList).toEqual([
      {
        TreatmentTimeSlots: [
          {
            TreatmentID: '55',
            StartDateTime: `/Date(${Date.UTC(2026, 5, 11, 22)})/`,
            Duration: 60,
            EmployeeID: '7',
          },
        ],
      },
    ]);
    expect(sent.Customer).toEqual({
      Email: 'dana@example.com',
      MobilePhone: '555-555-5555',
      FirstName: 'Dana',
      LastName: 'Lee',
    });
  });
});
