import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher, type Dispatcher } from 'undici';
import { basicAuth } from '../../src/adapter-kit';
import { apple } from '../../src/adapters/apple';
import { google } from '../../src/adapters/google';
import { outlook } from '../../src/adapters/outlook';
import { phorest } from '../../src/adapters/phorest';
import { buildICS, expandRecurrence, overrideICS, parseICS, patchICS } from '../../src/ical';

/**
 * Regression tests for the calendar-adapter defects found in the 2026-11-30
 * audit (Google, Outlook, Apple/CalDAV and the iCalendar reader/writer). Each
 * asserts the corrected behavior so the fix can't silently regress.
 */

const JSON_HEADERS = { 'content-type': 'application/json' };
const GOOGLE = 'https://www.googleapis.com';
const ICLOUD = 'https://caldav.icloud.com';
const CAL = 'https://caldav.icloud.com/123/calendars/home/';
const XML = { 'content-type': 'application/xml; charset=utf-8' };

/** A CalDAV calendar-query multistatus holding one resource. */
function multistatus(href: string, ics: string): string {
  return (
    `<?xml version="1.0" encoding="utf-8"?>` +
    `<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">` +
    `<D:response><D:href>${href}</D:href>` +
    `<D:propstat><D:prop><D:getetag>"e1"</D:getetag><C:calendar-data>${ics}</C:calendar-data></D:prop>` +
    `<D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`
  );
}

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
// 1. Google signals throttling as 403, which is not a dead connection
// ---------------------------------------------------------------------------
describe('AUDIT google: a throttling 403 is RATE_LIMIT, not FORBIDDEN', () => {
  /** The error body Google Calendar v3 answers a usage-limit 403 with. */
  const usageLimit = (reason: string, message: string) => ({
    error: {
      errors: [{ domain: 'usageLimits', reason, message }],
      code: 403,
      message,
    },
  });

  function reply403(path: string, body: unknown) {
    agent
      .get(GOOGLE)
      .intercept({ path: (p) => p.startsWith(path), method: 'GET' })
      .reply(403, JSON.stringify(body), { headers: JSON_HEADERS });
  }

  it.each([
    ['rateLimitExceeded', 'Rate Limit Exceeded'],
    ['userRateLimitExceeded', 'User Rate Limit Exceeded'],
    ['quotaExceeded', 'Calendar usage limits exceeded.'],
  ])('maps a 403 %s to RATE_LIMIT, keeping providerCode and message', async (reason, message) => {
    reply403('/calendar/v3/calendars/primary/events/ev1', usageLimit(reason, message));
    const err = await failure(google({ accessToken: 't' }).getBooking('ev1'));
    expect(err).toMatchObject({
      code: 'RATE_LIMIT',
      httpStatus: 403,
      providerCode: reason,
      message: expect.stringContaining(message),
    });
  });

  it('checkConnection throws RATE_LIMIT for a throttled probe instead of reporting it dead', async () => {
    reply403(
      '/calendar/v3/users/me/calendarList',
      usageLimit('userRateLimitExceeded', 'User Rate Limit Exceeded'),
    );
    await expect(google({ accessToken: 't' }).checkConnection()).rejects.toMatchObject({
      code: 'RATE_LIMIT',
    });
  });

  it.each(['insufficientPermissions', 'forbidden'])(
    'still reports a real permission 403 (%s) as a dead connection',
    async (reason) => {
      reply403('/calendar/v3/users/me/calendarList', {
        error: {
          errors: [{ domain: 'global', reason, message: 'Insufficient Permission' }],
          code: 403,
          message: 'Insufficient Permission',
        },
      });
      expect(await google({ accessToken: 't' }).checkConnection()).toMatchObject({
        ok: false,
        reason: 'FORBIDDEN',
      });
    },
  );

  it('keeps FORBIDDEN and the provider code for a non-throttling 403 on a call', async () => {
    reply403('/calendar/v3/calendars/primary/events/ev1', {
      error: {
        errors: [{ domain: 'calendar', reason: 'forbidden', message: 'Forbidden' }],
        code: 403,
        message: 'Forbidden',
      },
    });
    const err = await failure(google({ accessToken: 't' }).getBooking('ev1'));
    expect(err).toMatchObject({ code: 'FORBIDDEN', httpStatus: 403, providerCode: 'forbidden' });
  });
});

// ---------------------------------------------------------------------------
// 2. CalDAV Basic auth carries the UTF-8 bytes of the credentials (RFC 7617)
// ---------------------------------------------------------------------------
describe('AUDIT apple: Basic auth is base64 of the UTF-8 credentials', () => {
  const ICS = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:evt-1',
    'DTSTART:20260720T220000Z',
    'DTEND:20260720T224500Z',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  /** The Authorization header `getBooking` sends for these credentials. */
  async function authorizationFor(username: string, appPassword: string): Promise<string> {
    let sent = '';
    const client = apple(
      { username, appPassword, calendarUrl: CAL },
      {
        fetch: async (_url, init) => {
          sent = String((init?.headers as Record<string, string>).authorization);
          return new Response(ICS, { status: 200, headers: { 'content-type': 'text/calendar' } });
        },
      },
    );
    await client.getBooking('evt-1');
    return sent;
  }

  it('sends a password beyond Latin-1 instead of throwing InvalidCharacterError', async () => {
    const header = await authorizationFor('jörg@example.com', 'pässwörd€✓');
    expect(header).toBe(
      `Basic ${Buffer.from('jörg@example.com:pässwörd€✓', 'utf8').toString('base64')}`,
    );
  });

  it('encodes Latin-1 range characters as UTF-8, not as single Latin-1 bytes', async () => {
    const header = await authorizationFor('jörg@example.com', 'pässwörd');
    expect(Buffer.from(header.slice('Basic '.length), 'base64').toString('utf8')).toBe(
      'jörg@example.com:pässwörd',
    );
  });

  it('leaves an ASCII credential exactly as it was', async () => {
    expect(await authorizationFor('jane@icloud.com', 'abcd-efgh-ijkl-mnop')).toBe(
      `Basic ${btoa('jane@icloud.com:abcd-efgh-ijkl-mnop')}`,
    );
  });

  it('shares one helper with Phorest, whose header is unchanged', async () => {
    expect(basicAuth('global/api@salon.com', 'pässwörd☕')).toBe(
      Buffer.from('global/api@salon.com:pässwörd☕', 'utf8').toString('base64'),
    );
    let sent = '';
    await phorest(
      { username: 'global/api@salon.com', password: 'pässwörd☕', businessId: 'b', branchId: 'r' },
      {
        fetch: async (_url, init) => {
          sent = String((init?.headers as Record<string, string>).authorization);
          return new Response(JSON.stringify({ businessId: 'b' }), {
            status: 200,
            headers: JSON_HEADERS,
          });
        },
      },
    ).checkConnection();
    expect(sent).toBe(
      `Basic ${Buffer.from('global/api@salon.com:pässwörd☕', 'utf8').toString('base64')}`,
    );
  });
});

// ---------------------------------------------------------------------------
// 3. Google listBookings({ status: 'cancelled' }) has to ask for deleted events
// ---------------------------------------------------------------------------
describe('AUDIT google: listBookings can return cancelled events', () => {
  const RANGE = { start: '2026-07-20T00:00:00Z', end: '2026-07-27T00:00:00Z' };
  const CONFIRMED = {
    id: 'live-1',
    summary: 'Haircut',
    status: 'confirmed',
    start: { dateTime: '2026-07-20T15:00:00Z' },
    end: { dateTime: '2026-07-20T15:45:00Z' },
  };
  const CANCELLED = {
    id: 'gone-1',
    summary: 'Colour',
    status: 'cancelled',
    start: { dateTime: '2026-07-21T15:00:00Z' },
    end: { dateTime: '2026-07-21T16:00:00Z' },
  };
  // Google guarantees only these fields on a cancelled exception of a series,
  // and only `id` on any other deleted event.
  const CANCELLED_EXCEPTION = {
    id: 'series-1_20260722T150000Z',
    recurringEventId: 'series-1',
    originalStartTime: { dateTime: '2026-07-22T15:00:00Z' },
    status: 'cancelled',
  };
  const DELETED_STUB = { id: 'gone-2', status: 'cancelled' };

  function events(items: unknown[], extra: Record<string, unknown> = {}) {
    const seen: { query?: URLSearchParams } = {};
    agent
      .get(GOOGLE)
      .intercept({
        path: (p) => p.split('?')[0] === '/calendar/v3/calendars/primary/events',
        method: 'GET',
      })
      .reply(
        200,
        (opts) => {
          seen.query = new URL(String(opts.path), GOOGLE).searchParams;
          return JSON.stringify({ kind: 'calendar#events', items, ...extra });
        },
        { headers: JSON_HEADERS },
      );
    return seen;
  }

  it('asks Google for deleted events and returns the cancelled ones', async () => {
    const seen = events([CONFIRMED, CANCELLED]);
    const { bookings } = await google({ accessToken: 't' }).listBookings({
      range: RANGE,
      status: 'cancelled',
    });
    expect(seen.query?.get('showDeleted')).toBe('true');
    expect(bookings.map((b) => [b.id, b.status])).toEqual([['gone-1', 'cancelled']]);
  });

  it('skips cancelled stubs that carry no start/end instead of failing the page', async () => {
    const seen = events([CANCELLED_EXCEPTION, CANCELLED, DELETED_STUB], { nextPageToken: 'n2' });
    const res = await google({ accessToken: 't' }).listBookings({
      range: RANGE,
      status: 'cancelled',
    });
    expect(seen.query?.get('showDeleted')).toBe('true');
    expect(res.bookings.map((b) => b.id)).toEqual(['gone-1']);
    expect(res.nextPageToken).toBe('n2');
  });

  it.each([undefined, 'confirmed', 'pending'] as const)(
    'sends the same request as before when status is %s',
    async (status) => {
      const seen = events([CONFIRMED]);
      await google({ accessToken: 't' }).listBookings({
        range: RANGE,
        ...(status !== undefined ? { status } : {}),
      });
      expect([...seen.query!.entries()].sort()).toEqual([
        ['maxResults', '50'],
        ['orderBy', 'startTime'],
        ['singleEvents', 'true'],
        ['timeMax', RANGE.end],
        ['timeMin', RANGE.start],
      ]);
    },
  );

  it('still reports UPSTREAM for a live event with no start/end', async () => {
    events([{ id: 'broken', status: 'confirmed' }]);
    const err = await failure(google({ accessToken: 't' }).listBookings({ range: RANGE }));
    expect(err).toMatchObject({ code: 'UPSTREAM' });
  });
});

// ---------------------------------------------------------------------------
// 4. The client-side recurrence fallback and a series that began long ago
// ---------------------------------------------------------------------------
describe('AUDIT ical: a long-running series still expands inside the window', () => {
  const vcal = (...lines: string[]): string =>
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      ...lines,
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
  /** A 30-minute series master starting at `dtstart` (iCal UTC basic form). */
  const series = (dtstart: string, ...rest: string[]) =>
    parseICS(
      vcal('UID:old', `DTSTART:${dtstart}`, `DTEND:${dtstart.replace('T0900', 'T0930')}`, ...rest),
    )[0]!;
  const starts = (ev: ReturnType<typeof series>, from: string, to: string) =>
    expandRecurrence(ev, from, to).map((e) => e.start);

  const WEEK = ['2026-07-06T00:00:00Z', '2026-07-13T00:00:00Z'] as const;

  it('DAILY since 2020 yields the seven days of a week in 2026', () => {
    const occ = expandRecurrence(series('20200101T090000Z', 'RRULE:FREQ=DAILY'), ...WEEK);
    expect(occ.map((e) => e.start)).toEqual([
      '2026-07-06T09:00:00Z',
      '2026-07-07T09:00:00Z',
      '2026-07-08T09:00:00Z',
      '2026-07-09T09:00:00Z',
      '2026-07-10T09:00:00Z',
      '2026-07-11T09:00:00Z',
      '2026-07-12T09:00:00Z',
    ]);
    expect(occ[0]).toMatchObject({
      end: '2026-07-06T09:30:00Z',
      recurrenceInstant: '2026-07-06T09:00:00Z',
    });
  });

  it('COUNT is counted from DTSTART: a ten-day series from 2020 has nothing in 2026', () => {
    expect(starts(series('20200101T090000Z', 'RRULE:FREQ=DAILY;COUNT=10'), ...WEEK)).toEqual([]);
  });

  it('COUNT ends a long series on its absolute index, mid-window', () => {
    // 2020-01-01 is occurrence 1, so 2026-07-06 (2378 days on) is number 2379.
    expect(starts(series('20200101T090000Z', 'RRULE:FREQ=DAILY;COUNT=2380'), ...WEEK)).toEqual([
      '2026-07-06T09:00:00Z',
      '2026-07-07T09:00:00Z',
    ]);
    expect(starts(series('20200101T090000Z', 'RRULE:FREQ=DAILY;COUNT=2378'), ...WEEK)).toEqual([]);
  });

  it('INTERVAL keeps its parity relative to DTSTART', () => {
    // 2026-07-06 is 2378 days after DTSTART: even, so it is on the rule.
    expect(starts(series('20200101T090000Z', 'RRULE:FREQ=DAILY;INTERVAL=2'), ...WEEK)).toEqual([
      '2026-07-06T09:00:00Z',
      '2026-07-08T09:00:00Z',
      '2026-07-10T09:00:00Z',
      '2026-07-12T09:00:00Z',
    ]);
    // A day later the parity flips with it.
    expect(starts(series('20200102T090000Z', 'RRULE:FREQ=DAILY;INTERVAL=2'), ...WEEK)).toEqual([
      '2026-07-07T09:00:00Z',
      '2026-07-09T09:00:00Z',
      '2026-07-11T09:00:00Z',
    ]);
    // Wednesdays, every other week: 2026-07-01 is 339 weeks on (odd), so off.
    expect(
      starts(
        series('20200101T090000Z', 'RRULE:FREQ=WEEKLY;INTERVAL=2'),
        '2026-06-22T00:00:00Z',
        '2026-07-20T00:00:00Z',
      ),
    ).toEqual(['2026-06-24T09:00:00Z', '2026-07-08T09:00:00Z']);
  });

  it('WEEKLY BYDAY=MO,WE,FR since 2015 yields that week’s three days', () => {
    // 2015-01-05 is a Monday, exactly 600 weeks before 2026-07-06.
    expect(starts(series('20150105T090000Z', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR'), ...WEEK)).toEqual(
      ['2026-07-06T09:00:00Z', '2026-07-08T09:00:00Z', '2026-07-10T09:00:00Z'],
    );
  });

  it('WEEKLY BYDAY counts COUNT from DTSTART, including a partial first week', () => {
    // From Monday: 600 full weeks of three precede the window.
    expect(
      starts(series('20150105T090000Z', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=1802'), ...WEEK),
    ).toEqual(['2026-07-06T09:00:00Z', '2026-07-08T09:00:00Z']);
    // From Wednesday: the first week has only WE and FR, so one fewer precede.
    expect(
      starts(series('20150107T090000Z', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=1800'), ...WEEK),
    ).toEqual(['2026-07-06T09:00:00Z']);
    expect(
      starts(series('20150107T090000Z', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=1799'), ...WEEK),
    ).toEqual([]);
  });

  it('WEEKLY BYDAY with INTERVAL=2 stays on the active weeks', () => {
    // 2000-01-03 is a Monday; 2026-07-06 is 1383 weeks on (odd), so that week
    // is off and the weeks either side are on.
    expect(
      starts(
        series('20000103T090000Z', 'RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,FR'),
        '2026-06-29T00:00:00Z',
        '2026-07-20T00:00:00Z',
      ),
    ).toEqual([
      '2026-06-29T09:00:00Z',
      '2026-07-03T09:00:00Z',
      '2026-07-13T09:00:00Z',
      '2026-07-17T09:00:00Z',
    ]);
  });

  it('UNTIL and EXDATE keep their meaning on a long series', () => {
    expect(
      starts(series('20200101T090000Z', 'RRULE:FREQ=DAILY;UNTIL=20260708T090000Z'), ...WEEK),
    ).toEqual(['2026-07-06T09:00:00Z', '2026-07-07T09:00:00Z', '2026-07-08T09:00:00Z']);
    expect(
      starts(series('20200101T090000Z', 'RRULE:FREQ=DAILY;UNTIL=20251231T090000Z'), ...WEEK),
    ).toEqual([]);
    expect(
      starts(
        series('20200101T090000Z', 'RRULE:FREQ=DAILY;COUNT=2381', 'EXDATE:20260707T090000Z'),
        ...WEEK,
      ),
      // The excluded day still uses up its COUNT.
    ).toEqual(['2026-07-06T09:00:00Z', '2026-07-08T09:00:00Z']);
  });

  it('MONTHLY and YEARLY series older than a thousand steps still expand', () => {
    expect(
      starts(
        series('19000115T090000Z', 'RRULE:FREQ=MONTHLY'),
        '2026-07-01T00:00:00Z',
        '2026-09-01T00:00:00Z',
      ),
    ).toEqual(['2026-07-15T09:00:00Z', '2026-08-15T09:00:00Z']);
    expect(
      starts(
        series('10000715T090000Z', 'RRULE:FREQ=YEARLY'),
        '2026-01-01T00:00:00Z',
        '2028-01-01T00:00:00Z',
      ),
    ).toEqual(['2026-07-15T09:00:00Z', '2027-07-15T09:00:00Z']);
  });

  it('MONTHLY on the 31st counts only the months that have one towards COUNT', () => {
    // Seven months a year have a 31st: 1232 occurrences through 2025, then
    // January, March, May and July 2026 are numbers 1233 to 1236.
    const window = ['2026-07-01T00:00:00Z', '2026-09-01T00:00:00Z'] as const;
    expect(starts(series('18500131T090000Z', 'RRULE:FREQ=MONTHLY'), ...window)).toEqual([
      '2026-07-31T09:00:00Z',
      '2026-08-31T09:00:00Z',
    ]);
    expect(starts(series('18500131T090000Z', 'RRULE:FREQ=MONTHLY;COUNT=1236'), ...window)).toEqual([
      '2026-07-31T09:00:00Z',
    ]);
    expect(starts(series('18500131T090000Z', 'RRULE:FREQ=MONTHLY;COUNT=1235'), ...window)).toEqual(
      [],
    );
  });

  it('keeps an occurrence that starts before the window and runs into it', () => {
    const overnight = parseICS(
      vcal('UID:night', 'DTSTART:20200101T230000Z', 'DTEND:20200102T010000Z', 'RRULE:FREQ=DAILY'),
    )[0]!;
    expect(starts(overnight, '2026-07-06T00:00:00Z', '2026-07-07T00:00:00Z')).toEqual([
      '2026-07-05T23:00:00Z',
      '2026-07-06T23:00:00Z',
    ]);
  });

  it('spends the hard cap inside the window, not on the years before it', () => {
    const occ = expandRecurrence(
      series('20200101T090000Z', 'RRULE:FREQ=DAILY'),
      '2026-01-01T00:00:00Z',
      '2056-01-01T00:00:00Z',
    );
    expect(occ).toHaveLength(1000);
    expect(occ[0]!.start).toBe('2026-01-01T09:00:00Z');
    const byday = expandRecurrence(
      series('20150105T090000Z', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR'),
      '2026-07-06T00:00:00Z',
      '2056-01-01T00:00:00Z',
    );
    expect(byday).toHaveLength(1000);
    expect(byday[0]!.start).toBe('2026-07-06T09:00:00Z');
  });

  it('apple listBookings lists a daily series from 2020 on a server that does not expand', async () => {
    const MASTER = vcal(
      'UID:standup',
      'SUMMARY:Standup',
      'DTSTART:20200101T090000Z',
      'DTEND:20200101T093000Z',
      'RRULE:FREQ=DAILY',
    );
    agent
      .get(ICLOUD)
      .intercept({ path: (p) => p.startsWith('/123/calendars/home'), method: 'REPORT' })
      .reply(207, multistatus('/123/calendars/home/standup.ics', MASTER), { headers: XML });
    const { bookings } = await apple({
      username: 'u',
      appPassword: 'p',
      calendarUrl: CAL,
    }).listBookings({ range: { start: WEEK[0], end: WEEK[1] } });
    expect(bookings).toHaveLength(7);
    expect(bookings[0]).toMatchObject({
      id: 'standup::20260706T090000Z',
      seriesId: 'standup',
      range: { start: '2026-07-06T09:00:00Z', end: '2026-07-06T09:30:00Z' },
    });
  });
});

// ---------------------------------------------------------------------------
// 5. Re-timing an event must not backtrack exponentially on its parameters
// ---------------------------------------------------------------------------
describe('AUDIT ical: re-timing reads the TZID in linear time', () => {
  const NEW_TIMES = {
    stamp: '2026-07-19T00:00:00Z',
    start: '2026-07-27T13:00:00Z',
    end: '2026-07-27T13:30:00Z',
  };
  const doc = (dtstart: string, dtend: string): string =>
    [
      'BEGIN:VCALENDAR',
      'BEGIN:VEVENT',
      'UID:evt',
      dtstart,
      dtend,
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
  const lineOf = (ics: string, name: string): string | undefined =>
    ics.split('\r\n').find((l) => l.startsWith(name));

  it('re-times a DTSTART with many parameters and no TZID without hanging', () => {
    // A server-supplied line. The old pattern took twice as long per extra
    // parameter: about a second at 26 and over fifteen at 30.
    const params = ';X=1'.repeat(26);
    const stored = doc(`DTSTART${params}:20260720T100000`, 'DTEND:20260720T103000Z');
    const began = performance.now();
    const out = patchICS(stored, NEW_TIMES);
    const elapsed = performance.now() - began;
    expect(lineOf(out, 'DTSTART')).toBe('DTSTART:20260727T130000Z');
    expect(elapsed).toBeLessThan(200);
  });

  it('still keeps a quoted TZID anchored', () => {
    const out = patchICS(
      doc(
        'DTSTART;TZID="America/New_York":20260720T090000',
        'DTEND;TZID="America/New_York":20260720T093000',
      ),
      NEW_TIMES,
    );
    expect(lineOf(out, 'DTSTART')).toBe('DTSTART;TZID=America/New_York:20260727T090000');
    expect(lineOf(out, 'DTEND')).toBe('DTEND;TZID=America/New_York:20260727T093000');
  });

  it('still finds a TZID that is not the first parameter, in any case', () => {
    const out = patchICS(
      doc(
        'DTSTART;X-APPLE-TRAVEL=1;VALUE=DATE-TIME;TZID=America/New_York:20260720T090000',
        'DTEND;X-A=1;tzid=America/New_York;X-B=2:20260720T093000',
      ),
      NEW_TIMES,
    );
    expect(lineOf(out, 'DTSTART')).toBe('DTSTART;TZID=America/New_York:20260727T090000');
    expect(lineOf(out, 'DTEND')).toBe('DTEND;TZID=America/New_York:20260727T093000');
  });

  it('still writes UTC when there is no TZID, or only a parameter that ends in TZID', () => {
    const out = patchICS(
      doc('DTSTART:20260720T130000Z', 'DTEND;X-OLD-TZID=America/New_York:20260720T133000Z'),
      NEW_TIMES,
    );
    expect(lineOf(out, 'DTSTART')).toBe('DTSTART:20260727T130000Z');
    expect(lineOf(out, 'DTEND')).toBe('DTEND:20260727T133000Z');
  });
});

// ---------------------------------------------------------------------------
// 6. A patched document ends with one CRLF, not a blank line
// ---------------------------------------------------------------------------
describe('AUDIT ical: patchICS ends the document with exactly one CRLF', () => {
  const STAMP = { stamp: '2026-07-19T00:00:00Z' };
  const SERIES = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:series-1',
    'DTSTAMP:20260701T000000Z',
    'SUMMARY:Weekly sync',
    'DTSTART:20260720T220000Z',
    'DTEND:20260720T223000Z',
    'RRULE:FREQ=WEEKLY',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');
  const REF = { instant: '2026-07-27T22:00:00Z', allDay: false };

  it.each([
    ['no trailing line break', ''],
    ['a trailing CRLF', '\r\n'],
    ['a trailing LF', '\n'],
    ['several trailing blank lines', '\r\n\r\n\r\n'],
  ])('for input with %s', (_name, tail) => {
    const out = patchICS(SERIES + tail, { ...STAMP, summary: 'Renamed' });
    expect(out.endsWith('END:VEVENT\r\nEND:VCALENDAR\r\n')).toBe(true);
    expect(out.endsWith('\r\n\r\n')).toBe(false);
    expect(out).toContain('SUMMARY:Renamed');
  });

  it('round-trips a document this library built without growing it', () => {
    const built = buildICS({
      uid: 'u',
      start: '2026-09-21T10:00:00Z',
      end: '2026-09-21T11:00:00Z',
      stamp: '2026-09-01T00:00:00Z',
      summary: 'Planning',
    });
    expect(patchICS(built, { stamp: '2026-09-01T00:00:00Z' })).toBe(built);
  });

  it('overrideICS inherits it, creating an override or editing one', () => {
    const created = overrideICS(SERIES + '\r\n', REF, { ...STAMP, summary: 'Moved' });
    expect(created.endsWith('END:VEVENT\r\nEND:VCALENDAR\r\n')).toBe(true);
    expect(created.endsWith('\r\n\r\n')).toBe(false);
    expect(parseICS(created)).toHaveLength(2);

    // The stored form of that document is what the next edit starts from.
    const edited = overrideICS(created, REF, { ...STAMP, summary: 'Moved again' });
    expect(edited.endsWith('END:VEVENT\r\nEND:VCALENDAR\r\n')).toBe(true);
    expect(edited.endsWith('\r\n\r\n')).toBe(false);
    expect(parseICS(edited).map((e) => e.summary)).toEqual(['Weekly sync', 'Moved again']);
  });
});

// ---------------------------------------------------------------------------
// 7. Google calendar writes reject a bad colour before writing anything
// ---------------------------------------------------------------------------
describe('AUDIT google: an invalid calendar colour is rejected before any request', () => {
  const ID = 'cal1@group.calendar.google.com';
  const ENTRY = { id: ID, summary: 'Salon', accessRole: 'owner', backgroundColor: '#0f5c4a' };

  /** A client whose every request succeeds, recording what was sent. */
  function recording() {
    const sent: Array<{ method: string; path: string; body?: unknown }> = [];
    const client = google(
      { accessToken: 't' },
      {
        fetch: async (url, init) => {
          const u = new URL(String(url));
          sent.push({
            method: init?.method ?? 'GET',
            path: u.pathname.replace('/calendar/v3/', '') + u.search,
            ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
          });
          return new Response(JSON.stringify(ENTRY), { status: 200, headers: JSON_HEADERS });
        },
      },
    );
    return { client, sent };
  }

  it('createCalendar does not create the calendar and then throw', async () => {
    const { client, sent } = recording();
    await expect(client.createCalendar!({ name: 'X', color: 'red' })).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      message: expect.stringContaining('#RRGGBB'),
    });
    expect(sent).toEqual([]);
  });

  it('updateCalendar does not rename the calendar and then throw', async () => {
    const { client, sent } = recording();
    await expect(
      client.updateCalendar!(ID, { name: 'Renamed', color: 'rgb(1,2,3)' }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(sent).toEqual([]);
  });

  it('sends the same requests as before for a valid colour', async () => {
    const entryPath = `users/me/calendarList/${encodeURIComponent(ID)}`;
    const colour = { backgroundColor: '#0F5C4A', foregroundColor: '#ffffff' };

    const create = recording();
    await create.client.createCalendar!({ name: ' Salon ', color: '#0F5C4A' });
    expect(create.sent).toEqual([
      { method: 'POST', path: 'calendars', body: { summary: 'Salon' } },
      { method: 'PATCH', path: `${entryPath}?colorRgbFormat=true`, body: colour },
    ]);

    const update = recording();
    await update.client.updateCalendar!(ID, { name: 'Salon 2', color: '#0F5C4A' });
    expect(update.sent).toEqual([
      { method: 'GET', path: entryPath },
      {
        method: 'PATCH',
        path: `calendars/${encodeURIComponent(ID)}`,
        body: { summary: 'Salon 2' },
      },
      { method: 'PATCH', path: `${entryPath}?colorRgbFormat=true`, body: colour },
    ]);

    // No colour: the entry is only read back.
    const plain = recording();
    await plain.client.updateCalendar!(ID, { name: 'Salon 3' });
    expect(plain.sent.map((r) => [r.method, r.path])).toEqual([
      ['GET', entryPath],
      ['PATCH', `calendars/${encodeURIComponent(ID)}`],
      ['GET', entryPath],
    ]);
  });
});

// ---------------------------------------------------------------------------
// 8. Outlook getSchedule: an unreadable mailbox is not a free one
// ---------------------------------------------------------------------------
describe('AUDIT outlook: getSchedule errors and every requested schedule count', () => {
  const GRAPH = 'https://graph.microsoft.com';
  const CLOCK = { now: () => new Date('2026-07-01T00:00:00Z') };
  const RANGE = { start: '2026-07-20T09:00:00Z', end: '2026-07-20T12:00:00Z' };
  const busy = (from: string, to: string, status = 'busy') => ({
    status,
    start: { dateTime: `2026-07-20T${from}:00.0000000`, timeZone: 'UTC' },
    end: { dateTime: `2026-07-20T${to}:00.0000000`, timeZone: 'UTC' },
  });
  // A scheduleInformation whose mailbox could not be read, as Graph documents it.
  const UNREADABLE = {
    scheduleId: 'gone@contoso.com',
    availabilityView: '',
    error: {
      message:
        'Unable to resolve the email address gone@contoso.com to an Active Directory object.',
      responseCode: 'ErrorMailRecipientNotFound',
    },
    scheduleItems: [],
  };

  function getSchedule(value: unknown[]) {
    const seen: { body?: any } = {};
    agent
      .get(GRAPH)
      .intercept({ path: (p) => p.startsWith('/v1.0/me/calendar/getSchedule'), method: 'POST' })
      .reply(
        200,
        (opts) => {
          seen.body = JSON.parse(String(opts.body));
          return JSON.stringify({ value });
        },
        { headers: JSON_HEADERS },
      );
    return seen;
  }

  it('throws UPSTREAM naming the schedule instead of reporting the window free', async () => {
    getSchedule([UNREADABLE]);
    const err = await failure(
      outlook({ accessToken: 't' }, CLOCK).searchAvailability({
        range: RANGE,
        durationMinutes: 60,
        providerOptions: { mailbox: 'gone@contoso.com' },
      }),
    );
    expect(err).toMatchObject({ provider: 'outlook', code: 'UPSTREAM' });
    expect(String(err?.message)).toContain('gone@contoso.com');
    expect(String(err?.message)).toContain('ErrorMailRecipientNotFound');
  });

  it('throws when any one of several schedules carries an error', async () => {
    getSchedule([
      { scheduleId: 'jane@contoso.com', scheduleItems: [busy('10:00', '11:00')] },
      UNREADABLE,
    ]);
    await expect(
      outlook({ accessToken: 't' }, CLOCK).searchAvailability({
        range: RANGE,
        durationMinutes: 60,
        providerOptions: { schedules: ['jane@contoso.com', 'gone@contoso.com'] },
      }),
    ).rejects.toMatchObject({ code: 'UPSTREAM', message: expect.stringContaining('gone@contoso') });
  });

  it('offers a slot only when it is free in all of the requested schedules', async () => {
    const seen = getSchedule([
      { scheduleId: 'jane@contoso.com', scheduleItems: [busy('10:00', '11:00')] },
      {
        scheduleId: 'room@contoso.com',
        // 09:00-10:00 is taken here; the 'free' item never blocks.
        scheduleItems: [busy('09:00', '10:00', 'tentative'), busy('11:00', '11:30', 'free')],
      },
    ]);
    const slots = await outlook({ accessToken: 't' }, CLOCK).searchAvailability({
      range: RANGE,
      durationMinutes: 60,
      providerOptions: { schedules: ['jane@contoso.com', 'room@contoso.com'] },
    });
    expect(seen.body.schedules).toEqual(['jane@contoso.com', 'room@contoso.com']);
    expect(slots.map((s) => s.start)).toEqual(['2026-07-20T11:00:00Z']);
  });

  it('leaves a single healthy schedule exactly as it was', async () => {
    const seen = getSchedule([
      { scheduleId: 'jane@contoso.com', scheduleItems: [busy('10:00', '11:00')] },
    ]);
    const slots = await outlook({ accessToken: 't' }, CLOCK).searchAvailability({
      range: RANGE,
      durationMinutes: 60,
      providerOptions: { schedules: 'jane@contoso.com' },
    });
    expect(seen.body).toEqual({
      schedules: ['jane@contoso.com'],
      startTime: { dateTime: '2026-07-20T09:00:00', timeZone: 'UTC' },
      endTime: { dateTime: '2026-07-20T12:00:00', timeZone: 'UTC' },
      availabilityViewInterval: 60,
    });
    expect(slots.map((s) => s.start)).toEqual(['2026-07-20T09:00:00Z', '2026-07-20T11:00:00Z']);
  });
});

// ---------------------------------------------------------------------------
// 9. Apple listBookings: a series with overrides on a server that does not expand
// ---------------------------------------------------------------------------
describe('AUDIT apple: overrides of a series the client expands itself', () => {
  // A server that ignores <C:expand> answers with the stored resource: the
  // master (RRULE intact) followed by every override it has, whatever the
  // window. Mondays 09:00Z from 2026-06-01.
  const MASTER = [
    'BEGIN:VEVENT',
    'UID:series-w',
    'SUMMARY:Weekly sync',
    'DTSTART:20260601T090000Z',
    'DTEND:20260601T093000Z',
    'RRULE:FREQ=WEEKLY',
    'END:VEVENT',
  ];
  const override = (original: string, start: string, end: string, ...rest: string[]) => [
    'BEGIN:VEVENT',
    'UID:series-w',
    `RECURRENCE-ID:${original}`,
    'SUMMARY:Moved sync',
    `DTSTART:${start}`,
    `DTEND:${end}`,
    ...rest,
    'END:VEVENT',
  ];
  const RANGE = { start: '2026-07-06T00:00:00Z', end: '2026-07-27T00:00:00Z' };

  async function list(overrides: string[][], query: Record<string, unknown> = {}) {
    const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', ...MASTER, ...overrides.flat(), 'END:VCALENDAR'];
    agent
      .get(ICLOUD)
      .intercept({ path: (p) => p.startsWith('/123/calendars/home'), method: 'REPORT' })
      .reply(207, multistatus('/123/calendars/home/series-w.ics', ics.join('\r\n')), {
        headers: XML,
      });
    const { bookings } = await apple({
      username: 'u',
      appPassword: 'p',
      calendarUrl: CAL,
    }).listBookings({ range: RANGE, ...query });
    return bookings
      .map((b) => ({ id: b.id, start: b.range.start, title: b.title, status: b.status }))
      .sort((a, b) => a.start.localeCompare(b.start));
  }

  it('lists a moved occurrence once, at the time it was moved to', async () => {
    const bookings = await list([
      override('20260713T090000Z', '20260714T100000Z', '20260714T103000Z'),
    ]);
    expect(bookings).toEqual([
      {
        id: 'series-w::20260706T090000Z',
        start: '2026-07-06T09:00:00Z',
        title: 'Weekly sync',
        status: 'confirmed',
      },
      {
        id: 'series-w::20260713T090000Z',
        start: '2026-07-14T10:00:00Z',
        title: 'Moved sync',
        status: 'confirmed',
      },
      {
        id: 'series-w::20260720T090000Z',
        start: '2026-07-20T09:00:00Z',
        title: 'Weekly sync',
        status: 'confirmed',
      },
    ]);
  });

  it('does not list an override whose own time is outside the window', async () => {
    const bookings = await list([
      // An old override the stored resource still carries.
      override('20260608T090000Z', '20260609T100000Z', '20260609T103000Z'),
      // This window's 13 July occurrence, moved out to August.
      override('20260713T090000Z', '20260815T100000Z', '20260815T103000Z'),
    ]);
    expect(bookings.map((b) => [b.id, b.start])).toEqual([
      ['series-w::20260706T090000Z', '2026-07-06T09:00:00Z'],
      ['series-w::20260720T090000Z', '2026-07-20T09:00:00Z'],
    ]);
  });

  it('lists an occurrence moved into the window from outside it', async () => {
    const bookings = await list([
      override('20260727T090000Z', '20260724T150000Z', '20260724T153000Z'),
    ]);
    expect(bookings.map((b) => [b.id, b.start])).toEqual([
      ['series-w::20260706T090000Z', '2026-07-06T09:00:00Z'],
      ['series-w::20260713T090000Z', '2026-07-13T09:00:00Z'],
      ['series-w::20260720T090000Z', '2026-07-20T09:00:00Z'],
      ['series-w::20260727T090000Z', '2026-07-24T15:00:00Z'],
    ]);
  });

  describe('a cancelled override', () => {
    const CANCELLED = override(
      '20260713T090000Z',
      '20260713T090000Z',
      '20260713T093000Z',
      'STATUS:CANCELLED',
    );

    it('is the one entry for its occurrence, reported cancelled like any cancelled event', async () => {
      const bookings = await list([CANCELLED]);
      expect(bookings.map((b) => [b.id, b.status])).toEqual([
        ['series-w::20260706T090000Z', 'confirmed'],
        ['series-w::20260713T090000Z', 'cancelled'],
        ['series-w::20260720T090000Z', 'confirmed'],
      ]);
    });

    it('is not offered as a confirmed booking', async () => {
      expect((await list([CANCELLED], { status: 'confirmed' })).map((b) => b.id)).toEqual([
        'series-w::20260706T090000Z',
        'series-w::20260720T090000Z',
      ]);
      expect((await list([CANCELLED], { status: 'cancelled' })).map((b) => b.id)).toEqual([
        'series-w::20260713T090000Z',
      ]);
    });
  });
});
