import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher, type Dispatcher } from 'undici';
import { acuity } from '../../src/adapters/acuity';
import { bookeo } from '../../src/adapters/bookeo';

const AC = 'https://acuityscheduling.com';
const BK = 'https://api.bookeo.com';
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

const client = () => acuity({ userId: 'u', apiKey: 'k' });

const APPT = {
  id: 55,
  firstName: 'Jane',
  lastName: 'Doe',
  email: 'jane@example.com',
  datetime: '2026-07-20T15:00:00-0700',
  duration: '45',
  appointmentTypeID: 12,
  calendarID: 3,
  type: 'Haircut',
  canceled: false,
};
const RANGE = { start: '2026-07-20T15:00:00-07:00', end: '2026-07-20T15:45:00-07:00' };

/** Acuity's own `-0700` offsets, made parseable. */
const instant = (s: string) => Date.parse(s.replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));

/**
 * GET /appointments as Acuity documents it: `minDate`/`maxDate` are whole dates
 * in the account's timezone (the fixtures are written in it, so the date is the
 * first ten characters), `direction` defaults to DESC, and `max` (default 100)
 * caps the rows with no cursor. Appointments sharing an instant come back in id
 * order reversed, so nothing can lean on the tie order.
 */
function serveAppointments(rows: Array<{ id: number; datetime: string }>): URLSearchParams[] {
  const calls: URLSearchParams[] = [];
  agent
    .get(AC)
    .intercept({ path: (p) => p.startsWith('/api/v1/appointments'), method: 'GET' })
    .reply(
      200,
      (opts) => {
        const q = new URL(String(opts.path), AC).searchParams;
        calls.push(q);
        const min = q.get('minDate') ?? '0000-00-00';
        const max = q.get('maxDate') ?? '9999-12-31';
        const asc = (q.get('direction') ?? 'DESC') === 'ASC';
        const picked = rows
          .filter((r) => r.datetime.slice(0, 10) >= min && r.datetime.slice(0, 10) <= max)
          .sort((a, b) => {
            const d = instant(a.datetime) - instant(b.datetime);
            return d !== 0 ? (asc ? d : -d) : b.id - a.id;
          })
          .slice(0, Number(q.get('max') ?? 100));
        return JSON.stringify(picked.map((r) => ({ duration: '20', type: 'Cut', ...r })));
      },
      { headers: JSON_HEADERS },
    )
    .persist();
  return calls;
}

/** Walk every page, failing loudly instead of looping forever. */
async function allPages(query: Parameters<ReturnType<typeof client>['listBookings']>[0]) {
  const ids: string[] = [];
  const sizes: number[] = [];
  let pageToken: string | undefined;
  for (let i = 0; ; i++) {
    if (i > 50) throw new Error('listBookings paging did not terminate');
    const page = await client().listBookings({ ...query, ...(pageToken ? { pageToken } : {}) });
    ids.push(...page.bookings.map((b) => b.id));
    sizes.push(page.bookings.length);
    pageToken = page.nextPageToken;
    if (pageToken === undefined) return { ids, sizes };
  }
}

// ---------------------------------------------------------------------------
// 1. createBooking with a staffId must not book as an admin
// ---------------------------------------------------------------------------
describe('AUDIT acuity createBooking: no implicit admin mode', () => {
  function capturePost(reply: (path: string) => { statusCode: number; data: string }) {
    const sent: Array<{ path: string; body: any }> = [];
    agent
      .get(AC)
      .intercept({ path: (p) => p.startsWith('/api/v1/appointments'), method: 'POST' })
      .reply((opts) => {
        const path = String(opts.path);
        sent.push({ path, body: JSON.parse(String(opts.body)) });
        return { ...reply(path), responseOptions: { headers: JSON_HEADERS } };
      })
      .persist();
    return sent;
  }

  it('selects the calendar with calendarID and leaves admin mode off', async () => {
    const sent = capturePost(() => ({ statusCode: 200, data: JSON.stringify(APPT) }));
    await client().createBooking({
      title: 'Haircut',
      range: RANGE,
      serviceId: '12',
      staffId: '3',
      customer: { name: 'Jane Doe', email: 'jane@example.com' },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.body.calendarID).toBe('3');
    expect(sent[0]!.path).not.toContain('admin=');
  });

  it('an occupied slot is refused by Acuity, not forced in', async () => {
    // Acuity: "Booking as an admin disables availability and attribute
    // validations." Only a client-mode request is checked against the slot.
    capturePost((path) =>
      path.includes('admin=true')
        ? { statusCode: 200, data: JSON.stringify(APPT) }
        : {
            statusCode: 400,
            data: JSON.stringify({
              status_code: 400,
              error: 'not_available',
              message: 'The time "2026-07-20T15:00:00-0700" is not an available time slot.',
            }),
          },
    );
    await expect(
      client().createBooking({
        title: 'Haircut',
        range: RANGE,
        serviceId: '12',
        staffId: '3',
        customer: { name: 'Jane Doe', email: 'jane@example.com' },
      }),
    ).rejects.toMatchObject({ providerCode: 'not_available', code: 'CONFLICT' });
  });

  it('books as an admin only when the caller opts in with providerOptions.admin', async () => {
    const sent = capturePost(() => ({ statusCode: 200, data: JSON.stringify(APPT) }));
    await client().createBooking({
      title: 'Haircut',
      range: RANGE,
      serviceId: '12',
      staffId: '3',
      // Admin bookings may omit the email; that is what opting in buys.
      customer: { name: 'Jane Doe' },
      providerOptions: { admin: true },
    });
    expect(sent[0]!.path).toContain('admin=true');
    expect(sent[0]!.body.calendarID).toBe('3');
    // A query switch, not an appointment attribute.
    expect('admin' in sent[0]!.body).toBe(false);
  });

  it('rejects an email-less booking with a staffId up front instead of forcing it in as admin', async () => {
    const sent = capturePost(() => ({ statusCode: 200, data: JSON.stringify(APPT) }));
    await expect(
      client().createBooking({
        title: 'Haircut',
        range: RANGE,
        serviceId: '12',
        staffId: '3',
        customer: { name: 'Jane Doe' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', message: expect.stringContaining('email') });
    expect(sent).toHaveLength(0);
  });

  it('rejects an admin opt-in without a calendar, which Acuity requires for admin bookings', async () => {
    const sent = capturePost(() => ({ statusCode: 200, data: JSON.stringify(APPT) }));
    await expect(
      client().createBooking({
        title: 'Haircut',
        range: RANGE,
        serviceId: '12',
        customer: { name: 'Jane Doe', email: 'jane@example.com' },
        providerOptions: { admin: true },
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('calendar'),
    });
    expect(sent).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Date windows are read in the account's timezone, not the caller's offset
// ---------------------------------------------------------------------------
describe('AUDIT acuity date windows: one extra day each side', () => {
  it('listBookings finds a Pacific account evening that a UTC range starts in', async () => {
    // 2026-07-21T03:00Z..07:00Z is 20:00-24:00 PDT on 20 July.
    const calls = serveAppointments([
      { id: 1, datetime: '2026-07-20T21:00:00-0700' }, // 04:00Z: inside
      { id: 2, datetime: '2026-07-20T19:00:00-0700' }, // 02:00Z: before
    ]);
    const res = await client().listBookings({
      range: { start: '2026-07-21T03:00:00Z', end: '2026-07-21T07:00:00Z' },
    });
    expect(res.bookings.map((b) => b.id)).toEqual(['1']);
    expect(calls[0]!.get('minDate')).toBe('2026-07-20');
    expect(calls[0]!.get('maxDate')).toBe('2026-07-22');
  });

  it('listBookings finds the last local day of an account east of UTC', async () => {
    // 2026-07-20T10:00Z..16:00Z is 20:00 on the 20th to 02:00 on the 21st in +10:00.
    serveAppointments([{ id: 3, datetime: '2026-07-21T01:00:00+1000' }]); // 15:00Z: inside
    const res = await client().listBookings({
      range: { start: '2026-07-20T10:00:00Z', end: '2026-07-20T16:00:00Z' },
    });
    expect(res.bookings.map((b) => b.id)).toEqual(['3']);
  });

  function serveTimes(byDate: Record<string, string[]>): string[] {
    const dates: string[] = [];
    agent
      .get(AC)
      .intercept({ path: (p) => p.startsWith('/api/v1/availability/times'), method: 'GET' })
      .reply(
        200,
        (opts) => {
          const date = new URL(String(opts.path), AC).searchParams.get('date')!;
          dates.push(date);
          return JSON.stringify((byDate[date] ?? []).map((time) => ({ time })));
        },
        { headers: JSON_HEADERS },
      )
      .persist();
    return dates;
  }

  it('searchAvailability asks for the account day a UTC range starts in (west of UTC)', async () => {
    const dates = serveTimes({ '2026-07-20': ['2026-07-20T20:30:00-0700'] });
    const slots = await client().searchAvailability({
      range: { start: '2026-07-21T03:00:00Z', end: '2026-07-21T07:00:00Z' },
      serviceId: '12',
      durationMinutes: 30,
    });
    expect(slots.map((s) => s.start)).toEqual(['2026-07-20T20:30:00-07:00']);
    expect([...dates].sort()).toEqual(['2026-07-20', '2026-07-21', '2026-07-22']);
  });

  it('searchAvailability asks for the account day a UTC range ends in (east of UTC)', async () => {
    serveTimes({ '2026-07-21': ['2026-07-21T01:00:00+1000'] });
    const slots = await client().searchAvailability({
      range: { start: '2026-07-20T10:00:00Z', end: '2026-07-20T16:00:00Z' },
      serviceId: '12',
      durationMinutes: 30,
    });
    expect(slots.map((s) => s.start)).toEqual(['2026-07-21T01:00:00+10:00']);
  });

  it('the padding does not count against the 31-day cap', async () => {
    const dates = serveTimes({});
    await client().searchAvailability({
      range: { start: '2026-01-01T00:00:00Z', end: '2026-02-01T00:00:00Z' },
      serviceId: '12',
      durationMinutes: 30,
    });
    // The caller's 31 days plus the day either side.
    expect(dates).toHaveLength(33);
  });
});

// ---------------------------------------------------------------------------
// 3. listBookings pages instead of dropping the earliest appointments
// ---------------------------------------------------------------------------
describe('AUDIT acuity listBookings paging', () => {
  // 250 appointments over 1-10 July (PDT), 25 a day, ids in chronological order,
  // plus one either side of the window that the widened date query also returns.
  const RANGE_10D = { start: '2026-07-01T00:00:00-07:00', end: '2026-07-11T00:00:00-07:00' };
  const MANY = Array.from({ length: 250 }, (_, i) => {
    const day = String(1 + Math.floor(i / 25)).padStart(2, '0');
    const minutes = 8 * 60 + (i % 25) * 20;
    const hh = String(Math.floor(minutes / 60)).padStart(2, '0');
    const mm = String(minutes % 60).padStart(2, '0');
    return { id: i + 1, datetime: `2026-07-${day}T${hh}:${mm}:00-0700` };
  });
  const OUTSIDE = [
    { id: 900, datetime: '2026-06-30T12:00:00-0700' },
    { id: 901, datetime: '2026-07-11T09:00:00-0700' },
  ];

  it('returns all 250 appointments of a range, oldest first, none repeated or skipped', async () => {
    const calls = serveAppointments([...MANY, ...OUTSIDE]);
    const { ids, sizes } = await allPages({ range: RANGE_10D });
    expect(ids).toEqual(MANY.map((r) => String(r.id)));
    expect(Math.max(...sizes)).toBeLessThanOrEqual(100);
    expect(calls.every((q) => q.get('direction') === 'ASC')).toBe(true);
    // `limit` defaults to Acuity's own default page size.
    expect(calls[0]!.get('max')).toBe('100');
  });

  it('a page that is not full carries no token', async () => {
    serveAppointments(MANY.slice(0, 10));
    const page = await client().listBookings({ range: RANGE_10D });
    expect(page.bookings).toHaveLength(10);
    expect(page.nextPageToken).toBeUndefined();
  });

  it('honours limit as the page size', async () => {
    const calls = serveAppointments(MANY.slice(0, 10));
    const { ids, sizes } = await allPages({ range: RANGE_10D, limit: 4 });
    expect(ids).toEqual(MANY.slice(0, 10).map((r) => String(r.id)));
    expect(sizes.every((n) => n <= 4)).toBe(true);
    expect(calls[0]!.get('max')).toBe('4');
  });

  it('resumes strictly after appointments that share the last instant of a page', async () => {
    // Four at 10:00. The first page (limit 3) stops inside that group, and the
    // re-read from the day before is entirely appointments already returned.
    serveAppointments([
      { id: 1, datetime: '2026-07-20T09:00:00-0700' },
      { id: 2, datetime: '2026-07-20T10:00:00-0700' },
      { id: 3, datetime: '2026-07-20T10:00:00-0700' },
      { id: 4, datetime: '2026-07-20T10:00:00-0700' },
      { id: 5, datetime: '2026-07-20T10:00:00-0700' },
      { id: 6, datetime: '2026-07-20T11:00:00-0700' },
    ]);
    const { ids, sizes } = await allPages({
      range: { start: '2026-07-20T00:00:00-07:00', end: '2026-07-21T00:00:00-07:00' },
      limit: 3,
    });
    expect([...ids].sort()).toEqual(['1', '2', '3', '4', '5', '6']);
    expect(ids).toHaveLength(6);
    expect(sizes.every((n) => n <= 3)).toBe(true);
  });

  it('stops paging once a full page reaches past the end of the range', async () => {
    const calls = serveAppointments([
      { id: 1, datetime: '2026-07-20T09:00:00-0700' },
      { id: 2, datetime: '2026-07-21T09:00:00-0700' }, // after the range: in the padded day
    ]);
    const page = await client().listBookings({
      range: { start: '2026-07-20T00:00:00-07:00', end: '2026-07-21T00:00:00-07:00' },
      limit: 2,
    });
    expect(page.bookings.map((b) => b.id)).toEqual(['1']);
    expect(page.nextPageToken).toBeUndefined();
    expect(calls).toHaveLength(1);
  });

  it('rejects a malformed pageToken', async () => {
    await expect(
      client().listBookings({ range: RANGE_10D, pageToken: 'not-a-token' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
  });
});

// ---------------------------------------------------------------------------
// 4. Class lookups use the account-local month
// ---------------------------------------------------------------------------
describe('AUDIT acuity classes: account-local months', () => {
  const klass = (time: string) => ({
    time,
    duration: '60',
    slots: 10,
    slotsAvailable: 4,
    appointmentTypeID: 123,
    calendarID: 9,
    name: 'Late Flow',
  });

  function serveClasses(byMonth: Record<string, unknown[]>): string[] {
    const months: string[] = [];
    agent
      .get(AC)
      .intercept({ path: (p) => p.startsWith('/api/v1/availability/classes'), method: 'GET' })
      .reply(
        200,
        (opts) => {
          const month = new URL(String(opts.path), AC).searchParams.get('month')!;
          months.push(month);
          return JSON.stringify(byMonth[month] ?? []);
        },
        { headers: JSON_HEADERS },
      )
      .persist();
    return months;
  }

  // 20:00 PDT on 31 July is 03:00Z on 1 August; Acuity files it under July.
  const LATE_JULY = '123@2026-07-31T20:00:00-07:00';

  it('getClass finds a class under the month of its own local datetime', async () => {
    const months = serveClasses({ '2026-07': [klass('2026-07-31T20:00:00-0700')] });
    const k = await client().getClass!(LATE_JULY);
    expect(k.id).toBe(LATE_JULY);
    expect(months).toEqual(['2026-07']);
  });

  it('enrollInClass finds the same class', async () => {
    serveClasses({ '2026-07': [klass('2026-07-31T20:00:00-0700')] });
    agent
      .get(AC)
      .intercept({ path: (p) => p.startsWith('/api/v1/appointments'), method: 'POST' })
      .reply(200, JSON.stringify({ ...APPT, id: 901, datetime: '2026-07-31T20:00:00-0700' }), {
        headers: JSON_HEADERS,
      });
    const b = await client().enrollInClass!({
      classId: LATE_JULY,
      customer: { name: 'Dana Lee', email: 'dana@example.com' },
    });
    expect(b.classId).toBe(LATE_JULY);
  });

  it('listClasses from the 1st (UTC) also asks for the previous month (west of UTC)', async () => {
    serveClasses({ '2026-07': [klass('2026-07-31T18:00:00-0700')] }); // 01:00Z on 1 Aug
    const { classes } = await client().listClasses!({
      serviceId: '123',
      range: { start: '2026-08-01T00:00:00Z', end: '2026-08-02T00:00:00Z' },
    });
    expect(classes.map((k) => k.range.start)).toEqual(['2026-07-31T18:00:00-07:00']);
  });

  it('listClasses to the month end (UTC) also asks for the next month (east of UTC)', async () => {
    serveClasses({ '2026-08': [klass('2026-08-01T08:00:00+1000')] }); // 22:00Z on 31 Jul
    const { classes } = await client().listClasses!({
      serviceId: '123',
      range: { start: '2026-07-31T00:00:00Z', end: '2026-07-31T23:00:00Z' },
    });
    expect(classes.map((k) => k.range.start)).toEqual(['2026-08-01T08:00:00+10:00']);
  });

  it('a mid-month window still asks for that month alone', async () => {
    const months = serveClasses({});
    await client().listClasses!({
      serviceId: '123',
      range: { start: '2026-07-10T00:00:00Z', end: '2026-07-12T00:00:00Z' },
    });
    expect(months).toEqual(['2026-07']);
  });
});

// ---------------------------------------------------------------------------
// 5 + 6. Customer names and enrolment notes are checked before anything is sent
// ---------------------------------------------------------------------------
describe('AUDIT acuity customer fields and enrolment notes', () => {
  const CLASS_ID = '77@2030-06-11T18:00:00-07:00';

  function serveEnrolment() {
    const posts: any[] = [];
    const pool = agent.get(AC);
    pool
      .intercept({ path: (p) => p.startsWith('/api/v1/availability/classes'), method: 'GET' })
      .reply(
        200,
        JSON.stringify([
          {
            time: '2030-06-11T18:00:00-0700',
            duration: '60',
            slots: 20,
            slotsAvailable: 8,
            appointmentTypeID: 77,
            calendarID: 9,
            name: 'Vinyasa Flow',
          },
        ]),
        { headers: JSON_HEADERS },
      )
      .persist();
    pool
      .intercept({ path: (p) => p.startsWith('/api/v1/appointments'), method: 'POST' })
      .reply(
        200,
        (opts) => {
          posts.push(JSON.parse(String(opts.body)));
          return JSON.stringify({ ...APPT, id: 900, datetime: '2030-06-11T18:00:00-0700' });
        },
        { headers: JSON_HEADERS },
      )
      .persist();
    return posts;
  }

  it('createBooking rejects a single-word name: Acuity requires lastName', async () => {
    const posts = serveEnrolment();
    await expect(
      client().createBooking({
        title: 'Haircut',
        range: RANGE,
        serviceId: '12',
        customer: { name: 'Cher', email: 'cher@example.com' },
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('lastName'),
    });
    expect(posts).toHaveLength(0);
  });

  it('enrollInClass rejects a single-word name: Acuity requires lastName', async () => {
    const posts = serveEnrolment();
    await expect(
      client().enrollInClass!({
        classId: CLASS_ID,
        customer: { name: 'Cher', email: 'cher@example.com' },
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('lastName'),
    });
    expect(posts).toHaveLength(0);
  });

  it('enrollInClass refuses notes rather than letting Acuity drop them', async () => {
    // Acuity sets `notes` only on an admin booking, and an admin booking skips
    // the capacity check a class enrolment depends on.
    const posts = serveEnrolment();
    await expect(
      client().enrollInClass!({
        classId: CLASS_ID,
        customer: { name: 'Dana Lee', email: 'dana@example.com' },
        notes: 'first visit',
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED', message: expect.stringContaining('notes') });
    expect(posts).toHaveLength(0);
  });

  it('enrollInClass without notes still enrols as a client', async () => {
    const posts = serveEnrolment();
    await client().enrollInClass!({
      classId: CLASS_ID,
      customer: { name: 'Dana Lee', email: 'dana@example.com' },
    });
    expect(posts).toHaveLength(1);
    expect(posts[0].lastName).toBe('Lee');
    expect('notes' in posts[0]).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 7. Basic auth encodes UTF-8
// ---------------------------------------------------------------------------
describe('AUDIT acuity Basic auth', () => {
  async function authFor(userId: string, apiKey: string): Promise<string | undefined> {
    let auth: string | undefined;
    agent
      .get(AC)
      .intercept({ path: (p) => p.startsWith('/api/v1/appointments'), method: 'GET' })
      .reply(
        200,
        (opts) => {
          const h = opts.headers as Record<string, string>;
          auth = h.authorization ?? h.Authorization;
          return JSON.stringify(APPT);
        },
        { headers: JSON_HEADERS },
      );
    await acuity({ userId, apiKey }).getBooking('55');
    return auth;
  }

  const utf8Basic = (s: string) => `Basic ${Buffer.from(s, 'utf8').toString('base64')}`;

  it('encodes credentials beyond U+00FF instead of throwing', async () => {
    expect(await authFor('u', 'k€y')).toBe(utf8Basic('u:k€y'));
  });

  it('encodes U+0080-U+00FF as UTF-8, not Latin-1', async () => {
    expect(await authFor('u', 'clé')).toBe(utf8Basic('u:clé'));
  });

  it('is byte-identical to before for ASCII credentials', async () => {
    expect(await authFor('12345', 'a1B2-c3_D4')).toBe(`Basic ${btoa('12345:a1B2-c3_D4')}`);
  });
});

// ---------------------------------------------------------------------------
// 8. Bookeo listBookings honours customerId
// ---------------------------------------------------------------------------
describe('AUDIT bookeo listBookings customerId', () => {
  const DAY = { start: '2026-07-20T00:00:00Z', end: '2026-07-21T00:00:00Z' };
  const booking = (n: string, customerId: string) => ({
    bookingNumber: n,
    startTime: '2026-07-20T22:00:00Z',
    endTime: '2026-07-20T22:45:00Z',
    productId: 'PROD1',
    title: 'Kayak Tour',
    customerId,
    customer: { id: customerId, firstName: 'C', lastName: customerId },
  });

  it('returns only that customer’s bookings', async () => {
    agent
      .get(BK)
      .intercept({ path: (p) => p.startsWith('/v2/bookings'), method: 'GET' })
      .reply(
        200,
        JSON.stringify({
          data: [booking('B1', 'CUST1'), booking('B2', 'CUST2'), booking('B3', 'CUST1')],
          info: { totalItems: 3 },
        }),
        { headers: JSON_HEADERS },
      );
    const res = await bookeo({ apiKey: 'k', secretKey: 's' }).listBookings({
      range: DAY,
      customerId: 'CUST1',
    });
    expect(res.bookings.map((b) => b.id)).toEqual(['B1', 'B3']);
  });

  it('matches on the booking’s customerId even when the customer is not expanded', async () => {
    const { customer: _omit, ...bare } = booking('B4', 'CUST1');
    agent
      .get(BK)
      .intercept({ path: (p) => p.startsWith('/v2/bookings'), method: 'GET' })
      .reply(200, JSON.stringify({ data: [bare, booking('B5', 'CUST2')], info: {} }), {
        headers: JSON_HEADERS,
      });
    const res = await bookeo({ apiKey: 'k', secretKey: 's' }).listBookings({
      range: DAY,
      customerId: 'CUST1',
    });
    expect(res.bookings.map((b) => b.id)).toEqual(['B4']);
  });

  it('keeps nextPageToken when a page filters down to nothing', async () => {
    agent
      .get(BK)
      .intercept({ path: (p) => p.startsWith('/v2/bookings'), method: 'GET' })
      .reply(
        200,
        JSON.stringify({
          data: [booking('B6', 'CUST2')],
          info: { pageNavigationToken: 'NAV', currentPage: 1, totalPages: 2 },
        }),
        { headers: JSON_HEADERS },
      );
    const res = await bookeo({ apiKey: 'k', secretKey: 's' }).listBookings({
      range: DAY,
      customerId: 'CUST1',
    });
    expect(res.bookings).toEqual([]);
    expect(res.nextPageToken).toBe('NAV|2');
  });
});
