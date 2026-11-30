import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher, type Dispatcher } from 'undici';
import { apple } from '../../src/adapters/apple';
import { google } from '../../src/adapters/google';
import { expandRecurrence, parseICS } from '../../src/ical';
import { HOME_XML, LIST_XML, PRINCIPAL_XML, ROOT as ICLOUD } from '../caldav-fixtures';

/**
 * Regression tests for the second round of calendar defects found in the
 * 2026-11-30 audit: Google calendar writes on calendars the account does not
 * own, CalDAV discovery on servers that only advertise DAV through
 * `/.well-known/caldav` (RFC 6764), DST-correct client-side expansion of a
 * zoned series (RFC 5545 §3.3.10), and occurrence ids of a zero-length series.
 */

const JSON_HEADERS = { 'content-type': 'application/json' };
const XML = { 'content-type': 'application/xml; charset=utf-8' };
const TEXT = { 'content-type': 'text/calendar; charset=utf-8' };
const CAL = 'https://caldav.icloud.com/123/calendars/home/';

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

const vcal = (...lines: string[]): string =>
  ['BEGIN:VCALENDAR', 'VERSION:2.0', ...lines, 'END:VCALENDAR'].join('\r\n');
const vevent = (...lines: string[]): string[] => ['BEGIN:VEVENT', ...lines, 'END:VEVENT'];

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

/** The VEVENT blocks of a document, in order. */
function vevents(ics: string): string[] {
  return ics
    .split('BEGIN:VEVENT')
    .slice(1)
    .map((b) => b.split('END:VEVENT')[0]!);
}

// ---------------------------------------------------------------------------
// 1. Google: the primary calendar by its email id, and calendars shared with
//    the account, which only their owner may delete or change
// ---------------------------------------------------------------------------
describe('AUDIT google: calendar writes respect the calendar list entry', () => {
  const PRIMARY = {
    id: 'me@gmail.com',
    summary: 'me@gmail.com',
    accessRole: 'owner',
    primary: true,
  };
  const OWNED = { id: 'cal1@group.calendar.google.com', summary: 'Salon', accessRole: 'owner' };
  const SHARED = {
    id: 'team@group.calendar.google.com',
    summary: 'Team rota',
    accessRole: 'reader',
    backgroundColor: '#0f5c4a',
  };
  const entryPath = (id: string) => `users/me/calendarList/${encodeURIComponent(id)}`;
  const calendarPath = (id: string) => `calendars/${encodeURIComponent(id)}`;

  /** A client whose calendar list holds `entry`, recording every request. The
   *  list entry answers GET and PATCH (merged with the patch), the calendar
   *  itself PATCH, and DELETE succeeds. */
  function recording(entry: Record<string, unknown>) {
    const sent: Array<{ method: string; path: string; body?: unknown }> = [];
    const client = google(
      { accessToken: 't' },
      {
        fetch: async (url, init) => {
          const u = new URL(String(url));
          const method = init?.method ?? 'GET';
          const path = u.pathname.replace('/calendar/v3/', '') + u.search;
          const body = init?.body ? JSON.parse(String(init.body)) : undefined;
          sent.push({ method, path, ...(body !== undefined ? { body } : {}) });
          if (method === 'DELETE') return new Response(null, { status: 204 });
          const reply = path.startsWith('users/me/calendarList/')
            ? { ...entry, ...(method === 'PATCH' ? body : {}) }
            : { id: entry.id, ...body };
          return new Response(JSON.stringify(reply), { status: 200, headers: JSON_HEADERS });
        },
      },
    );
    return { client, sent };
  }

  describe('deleteCalendar', () => {
    it('refuses the primary calendar named by its email id, as it does "primary"', async () => {
      const { client, sent } = recording(PRIMARY);
      const byEmail = await failure(client.deleteCalendar!(PRIMARY.id));
      const byKeyword = await failure(client.deleteCalendar!('primary'));
      expect(byEmail).toMatchObject({ provider: 'google', code: 'INVALID_INPUT' });
      expect(byEmail.message).toBe(byKeyword.message);
      // Read, then refused: nothing was sent to delete it.
      expect(sent).toEqual([{ method: 'GET', path: entryPath(PRIMARY.id) }]);
    });

    for (const accessRole of ['reader', 'writer', 'writerWithoutPrivateAccess', 'freeBusyReader']) {
      it(`refuses a calendar shared with ${accessRole} access, saying only its owner can delete it`, async () => {
        const { client, sent } = recording({ ...SHARED, accessRole });
        const err = await failure(client.deleteCalendar!(SHARED.id));
        expect(err).toMatchObject({ provider: 'google', code: 'FORBIDDEN' });
        expect(err.message).toContain('Team rota');
        expect(err.message).toContain(accessRole);
        expect(err.message).toMatch(/only its owner can delete it/i);
        expect(err.message).toMatch(/nothing was deleted/i);
        expect(sent.filter((r) => r.method !== 'GET')).toEqual([]);
      });
    }

    it('deletes an owned secondary calendar with the same DELETE as before', async () => {
      const { client, sent } = recording(OWNED);
      await client.deleteCalendar!(OWNED.id);
      expect(sent).toEqual([
        { method: 'GET', path: entryPath(OWNED.id) },
        { method: 'DELETE', path: calendarPath(OWNED.id) },
      ]);
    });

    it('reports a calendar missing from the list as NOT_FOUND without deleting', async () => {
      agent
        .get('https://www.googleapis.com')
        .intercept({ path: `/calendar/v3/${entryPath('gone@group.calendar.google.com')}` })
        .reply(404, JSON.stringify({ error: { code: 404, message: 'Not Found' } }), {
          headers: JSON_HEADERS,
        });
      await expect(
        google({ accessToken: 't' }).deleteCalendar!('gone@group.calendar.google.com'),
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });

  describe('updateCalendar', () => {
    it('renames a shared calendar for this account only, with summaryOverride', async () => {
      const { client, sent } = recording(SHARED);
      const cal = await client.updateCalendar!(SHARED.id, { name: 'My rota' });
      expect(sent).toEqual([
        { method: 'GET', path: entryPath(SHARED.id) },
        { method: 'PATCH', path: entryPath(SHARED.id), body: { summaryOverride: 'My rota' } },
      ]);
      expect(cal).toMatchObject({ id: SHARED.id, name: 'My rota', readOnly: true });
    });

    it('sets the name and colour of a shared calendar in one list-entry PATCH', async () => {
      const { client, sent } = recording(SHARED);
      const cal = await client.updateCalendar!(SHARED.id, { name: 'My rota', color: '#FFCC00' });
      expect(sent).toEqual([
        { method: 'GET', path: entryPath(SHARED.id) },
        {
          method: 'PATCH',
          path: `${entryPath(SHARED.id)}?colorRgbFormat=true`,
          body: {
            summaryOverride: 'My rota',
            backgroundColor: '#FFCC00',
            foregroundColor: '#000000',
          },
        },
      ]);
      expect(cal).toMatchObject({ name: 'My rota', color: '#FFCC00' });
    });

    it('refuses to change the time zone or description of a shared calendar, writing nothing', async () => {
      for (const input of [
        { timezone: 'Europe/Dublin' },
        { description: 'Shifts' },
        { name: 'Mine', providerOptions: { location: 'Dublin' } },
      ]) {
        const { client, sent } = recording(SHARED);
        const err = await failure(client.updateCalendar!(SHARED.id, input));
        expect(err).toMatchObject({ provider: 'google', code: 'FORBIDDEN' });
        expect(err.message).toContain('Team rota');
        expect(err.message).toContain('reader');
        expect(err.message).toMatch(/nothing was changed/i);
        expect(sent.filter((r) => r.method !== 'GET')).toEqual([]);
      }
    });

    it('changes an owned calendar with the same writes as before', async () => {
      const { client, sent } = recording(OWNED);
      await client.updateCalendar!(OWNED.id, { name: 'Salon 2', timezone: 'Europe/Dublin' });
      expect(sent).toEqual([
        { method: 'GET', path: entryPath(OWNED.id) },
        {
          method: 'PATCH',
          path: calendarPath(OWNED.id),
          body: { summary: 'Salon 2', timeZone: 'Europe/Dublin' },
        },
        { method: 'GET', path: entryPath(OWNED.id) },
      ]);
    });

    it('sets only a colour, on any calendar, exactly as before', async () => {
      for (const entry of [OWNED, SHARED]) {
        const { client, sent } = recording(entry);
        await client.updateCalendar!(entry.id, { color: '#0F5C4A' });
        expect(sent).toEqual([
          {
            method: 'PATCH',
            path: `${entryPath(entry.id)}?colorRgbFormat=true`,
            body: { backgroundColor: '#0F5C4A', foregroundColor: '#ffffff' },
          },
        ]);
      }
    });
  });
});

// ---------------------------------------------------------------------------
// 2. CalDAV discovery falls back to /.well-known/caldav (RFC 6764 §5)
// ---------------------------------------------------------------------------
describe('AUDIT caldav: discovery tries /.well-known/caldav when the base URL names no principal', () => {
  const DAV = 'https://dav.example.com';
  const CREDS = { username: 'jane', appPassword: 'pw' };

  const davMultistatus = (href: string, props: string) =>
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">` +
    `<d:response><d:href>${href}</d:href><d:propstat><d:prop>${props}</d:prop>` +
    `<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`;
  /** A 207 that reports current-user-principal as absent, as a WebDAV server
   *  that is not the CalDAV endpoint answers. */
  const NO_PRINCIPAL =
    `<?xml version="1.0" encoding="UTF-8"?><d:multistatus xmlns:d="DAV:">` +
    `<d:response><d:href>/caldav/</d:href><d:propstat><d:prop><d:current-user-principal/></d:prop>` +
    `<d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response></d:multistatus>`;
  const PRINCIPAL = davMultistatus(
    '/remote.php/dav/',
    '<d:current-user-principal><d:href>/remote.php/dav/principals/users/jane/</d:href></d:current-user-principal>',
  );
  const HOME = davMultistatus(
    '/remote.php/dav/principals/users/jane/',
    '<c:calendar-home-set><d:href>/remote.php/dav/calendars/jane/</d:href></c:calendar-home-set>',
  );
  const LIST = davMultistatus(
    '/remote.php/dav/calendars/jane/personal/',
    '<d:displayname>Personal</d:displayname>' +
      '<d:resourcetype><d:collection/><c:calendar/></d:resourcetype>',
  );

  /** Every request the DAV host saw, as `METHOD path`. */
  const seen: string[] = [];
  beforeEach(() => {
    seen.length = 0;
  });
  function serve(
    path: string,
    status: number,
    body: string,
    headers: Record<string, string> = XML,
  ) {
    agent
      .get(DAV)
      .intercept({ path, method: 'PROPFIND' })
      .reply(
        status,
        (opts) => {
          seen.push(`${opts.method} ${opts.path}`);
          return body;
        },
        { headers },
      );
  }
  /** The well-known URI redirects to the DAV context path, then discovery
   *  continues from there. */
  function serveWellKnown() {
    serve('/.well-known/caldav', 301, '', { location: '/remote.php/dav/' });
    serve('/remote.php/dav/', 207, PRINCIPAL);
    serve('/remote.php/dav/principals/users/jane/', 207, HOME);
    serve('/remote.php/dav/calendars/jane/', 207, LIST);
  }
  const client = () => apple(CREDS, { baseUrl: `${DAV}/caldav/` });

  it('follows the well-known redirect on the same origin and lists calendars from there', async () => {
    serve('/caldav/', 207, NO_PRINCIPAL);
    serveWellKnown();
    const { calendars } = await client().listCalendars!();
    expect(calendars.map((c) => [c.id, c.name])).toEqual([
      [`${DAV}/remote.php/dav/calendars/jane/personal/`, 'Personal'],
    ]);
    // The well-known URI is at the origin's root, not under the base path.
    expect(seen).toEqual([
      'PROPFIND /caldav/',
      'PROPFIND /.well-known/caldav',
      'PROPFIND /remote.php/dav/',
      'PROPFIND /remote.php/dav/principals/users/jane/',
      'PROPFIND /remote.php/dav/calendars/jane/',
    ]);
  });

  for (const status of [404, 405, 501]) {
    it(`falls back when the base URL answers PROPFIND with ${status}`, async () => {
      serve('/caldav/', status, '');
      serveWellKnown();
      const { calendars } = await client().listCalendars!();
      expect(calendars).toHaveLength(1);
      expect(seen[1]).toBe('PROPFIND /.well-known/caldav');
    });
  }

  it('checkConnection succeeds through the fallback too', async () => {
    serve('/caldav/', 207, NO_PRINCIPAL);
    serveWellKnown();
    await expect(client().checkConnection()).resolves.toMatchObject({ ok: true });
  });

  it("fails with today's error when the well-known URI names no principal either", async () => {
    serve('/caldav/', 207, NO_PRINCIPAL);
    serve('/.well-known/caldav', 404, '');
    await expect(client().listCalendars!()).rejects.toMatchObject({
      code: 'UPSTREAM',
      message: expect.stringContaining('did not report current-user-principal'),
    });
    serve('/caldav/', 405, '');
    serve('/.well-known/caldav', 207, NO_PRINCIPAL);
    await expect(client().listCalendars!()).rejects.toMatchObject({ httpStatus: 405 });
  });

  it('reports AUTH when the endpoint the well-known URI leads to rejects the password', async () => {
    serve('/caldav/', 207, NO_PRINCIPAL);
    serve('/.well-known/caldav', 301, '', { location: '/remote.php/dav/' });
    serve('/remote.php/dav/', 401, '');
    await expect(client().listCalendars!()).rejects.toMatchObject({ code: 'AUTH' });
  });

  it('does not try the well-known URI when the base URL rejects the password', async () => {
    serve('/caldav/', 401, '');
    serveWellKnown();
    await expect(client().listCalendars!()).rejects.toMatchObject({ code: 'AUTH' });
    expect(seen).toEqual(['PROPFIND /caldav/']);
  });

  it('sends iCloud exactly the three PROPFINDs it sent before', async () => {
    const icloud: string[] = [];
    const record = (xml: string) => (opts: { method: string; path: string }) => {
      icloud.push(`${opts.method} ${opts.path}`);
      return xml;
    };
    agent
      .get(ICLOUD)
      .intercept({ path: '/', method: 'PROPFIND' })
      .reply(207, record(PRINCIPAL_XML), { headers: XML });
    agent
      .get(ICLOUD)
      .intercept({ path: '/123456/principal/', method: 'PROPFIND' })
      .reply(207, record(HOME_XML), { headers: XML });
    agent
      .get('https://p57-caldav.icloud.com')
      .intercept({ path: '/123456/calendars/', method: 'PROPFIND' })
      .reply(207, record(LIST_XML), { headers: XML });
    const { calendars } = await apple(CREDS).listCalendars!();
    expect(calendars).toHaveLength(2);
    expect(icloud).toEqual([
      'PROPFIND /',
      'PROPFIND /123456/principal/',
      'PROPFIND /123456/calendars/',
    ]);
  });
});

// ---------------------------------------------------------------------------
// 3. Client-side expansion of a zoned series keeps its wall-clock time
// ---------------------------------------------------------------------------
describe('AUDIT ical: a zoned series repeats on its zone’s wall clock across DST', () => {
  /** A series master anchored in `tzid`, from `dtstart` to `dtend` local. */
  const zoned = (tzid: string, dtstart: string, dtend: string, ...rest: string[]) =>
    parseICS(
      vcal(
        ...vevent(
          'UID:z',
          `DTSTART;TZID=${tzid}:${dtstart}`,
          `DTEND;TZID=${tzid}:${dtend}`,
          ...rest,
        ),
      ),
    )[0]!;
  const starts = (ev: ReturnType<typeof zoned>, from: string, to: string) =>
    expandRecurrence(ev, from, to).map((e) => e.start);
  const NY = 'America/New_York';

  it('puts 6 July of a January series at 10:00 EDT, not 10:00 EST', () => {
    const occ = expandRecurrence(
      zoned(NY, '20260105T100000', '20260105T103000', 'RRULE:FREQ=WEEKLY'),
      '2026-07-06T00:00:00Z',
      '2026-07-07T00:00:00Z',
    );
    expect(occ).toHaveLength(1);
    expect(occ[0]).toMatchObject({
      start: '2026-07-06T14:00:00Z',
      end: '2026-07-06T14:30:00Z',
      recurrenceInstant: '2026-07-06T14:00:00Z',
    });
  });

  it('keeps 10:00 New York on both sides of the March and November US changes', () => {
    const weekly = zoned(NY, '20260105T100000', '20260105T103000', 'RRULE:FREQ=WEEKLY');
    // DST starts Sun 8 Mar 2026 and ends Sun 1 Nov 2026.
    expect(starts(weekly, '2026-03-01T00:00:00Z', '2026-03-17T00:00:00Z')).toEqual([
      '2026-03-02T15:00:00Z',
      '2026-03-09T14:00:00Z',
      '2026-03-16T14:00:00Z',
    ]);
    expect(starts(weekly, '2026-10-25T00:00:00Z', '2026-11-10T00:00:00Z')).toEqual([
      '2026-10-26T14:00:00Z',
      '2026-11-02T15:00:00Z',
      '2026-11-09T15:00:00Z',
    ]);
    const daily = zoned(NY, '20260306T100000', '20260306T103000', 'RRULE:FREQ=DAILY');
    expect(starts(daily, '2026-03-06T00:00:00Z', '2026-03-10T00:00:00Z')).toEqual([
      '2026-03-06T15:00:00Z',
      '2026-03-07T15:00:00Z',
      '2026-03-08T14:00:00Z',
      '2026-03-09T14:00:00Z',
    ]);
    expect(starts(daily, '2026-10-31T00:00:00Z', '2026-11-03T00:00:00Z')).toEqual([
      '2026-10-31T14:00:00Z',
      '2026-11-01T15:00:00Z',
      '2026-11-02T15:00:00Z',
    ]);
  });

  it('reads a skipped or repeated local time as RFC 5545 §3.3.5 says', () => {
    // 02:30 does not exist on 8 March: it is read with the offset before the gap.
    const gap = zoned(NY, '20260306T023000', '20260306T030000', 'RRULE:FREQ=DAILY');
    expect(starts(gap, '2026-03-07T00:00:00Z', '2026-03-10T00:00:00Z')).toEqual([
      '2026-03-07T07:30:00Z',
      '2026-03-08T07:30:00Z',
      '2026-03-09T06:30:00Z',
    ]);
    // 01:30 happens twice on 1 November: it is the first of the two.
    const overlap = zoned(NY, '20261030T013000', '20261030T020000', 'RRULE:FREQ=DAILY');
    expect(starts(overlap, '2026-10-31T00:00:00Z', '2026-11-03T00:00:00Z')).toEqual([
      '2026-10-31T05:30:00Z',
      '2026-11-01T05:30:00Z',
      '2026-11-02T06:30:00Z',
    ]);
  });

  it('follows a southern-hemisphere zone, whose DST runs October to April', () => {
    // Sydney: AEDT (+11) until Sun 5 Apr 2026, AEST (+10) until Sun 4 Oct 2026.
    const SYD = 'Australia/Sydney';
    const weekly = zoned(SYD, '20260302T090000', '20260302T100000', 'RRULE:FREQ=WEEKLY');
    expect(starts(weekly, '2026-03-29T00:00:00Z', '2026-04-07T00:00:00Z')).toEqual([
      '2026-03-29T22:00:00Z', // Mon 30 Mar 09:00 AEDT
      '2026-04-05T23:00:00Z', // Mon 6 Apr 09:00 AEST
    ]);
    expect(starts(weekly, '2026-09-27T00:00:00Z', '2026-10-06T00:00:00Z')).toEqual([
      '2026-09-27T23:00:00Z', // Mon 28 Sep 09:00 AEST
      '2026-10-04T22:00:00Z', // Mon 5 Oct 09:00 AEDT
    ]);
    // BYDAY names Sydney's weekdays: 09:00 Monday there is Sunday in UTC.
    const byday = zoned(SYD, '20260302T090000', '20260302T100000', 'RRULE:FREQ=WEEKLY;BYDAY=MO,WE');
    expect(starts(byday, '2026-03-01T00:00:00Z', '2026-03-09T00:00:00Z')).toEqual([
      '2026-03-01T22:00:00Z', // Mon 2 Mar
      '2026-03-03T22:00:00Z', // Wed 4 Mar
      '2026-03-08T22:00:00Z', // Mon 9 Mar
    ]);
  });

  it('counts COUNT across a transition, also for a window well after DTSTART', () => {
    const four = zoned(NY, '20260223T100000', '20260223T103000', 'RRULE:FREQ=WEEKLY;COUNT=4');
    expect(starts(four, '2026-02-01T00:00:00Z', '2026-05-01T00:00:00Z')).toEqual([
      '2026-02-23T15:00:00Z',
      '2026-03-02T15:00:00Z',
      '2026-03-09T14:00:00Z',
      '2026-03-16T14:00:00Z',
    ]);
    // 5 January is occurrence 1, so 6 July is number 27 and the last.
    const long = zoned(NY, '20260105T100000', '20260105T103000', 'RRULE:FREQ=WEEKLY;COUNT=27');
    expect(starts(long, '2026-06-29T00:00:00Z', '2026-07-20T00:00:00Z')).toEqual([
      '2026-06-29T14:00:00Z',
      '2026-07-06T14:00:00Z',
    ]);
  });

  it('applies UNTIL to the DST-correct instants', () => {
    // UNTIL is UTC and inclusive: 9 March 10:00 EDT is exactly 14:00Z.
    const march = zoned(
      NY,
      '20260306T100000',
      '20260306T103000',
      'RRULE:FREQ=DAILY;UNTIL=20260309T140000Z',
    );
    expect(starts(march, '2026-03-01T00:00:00Z', '2026-04-01T00:00:00Z')).toEqual([
      '2026-03-06T15:00:00Z',
      '2026-03-07T15:00:00Z',
      '2026-03-08T14:00:00Z',
      '2026-03-09T14:00:00Z',
    ]);
    const november = zoned(
      NY,
      '20261030T100000',
      '20261030T103000',
      'RRULE:FREQ=DAILY;UNTIL=20261102T150000Z',
    );
    expect(starts(november, '2026-10-01T00:00:00Z', '2026-12-01T00:00:00Z')).toEqual([
      '2026-10-30T14:00:00Z',
      '2026-10-31T14:00:00Z',
      '2026-11-01T15:00:00Z',
      '2026-11-02T15:00:00Z',
    ]);
  });

  it('matches EXDATE to the same instants, in the series zone or in UTC', () => {
    const ev = zoned(
      NY,
      '20260105T100000',
      '20260105T103000',
      'RRULE:FREQ=WEEKLY',
      `EXDATE;TZID=${NY}:20260706T100000`,
      'EXDATE:20260713T140000Z',
    );
    expect(starts(ev, '2026-06-29T00:00:00Z', '2026-07-21T00:00:00Z')).toEqual([
      '2026-06-29T14:00:00Z',
      '2026-07-20T14:00:00Z',
    ]);
  });

  it('leaves UTC, floating and unresolvable-zone series exactly as before', () => {
    const at = (dtstart: string) =>
      starts(
        parseICS(vcal(...vevent('UID:u', dtstart, 'DURATION:PT30M', 'RRULE:FREQ=WEEKLY')))[0]!,
        '2026-07-06T00:00:00Z',
        '2026-07-07T00:00:00Z',
      );
    expect(at('DTSTART:20260105T150000Z')).toEqual(['2026-07-06T15:00:00Z']);
    // Floating times are read as UTC.
    expect(at('DTSTART:20260105T100000')).toEqual(['2026-07-06T10:00:00Z']);
    // A zone this runtime cannot resolve is read as UTC too.
    expect(at('DTSTART;TZID=Customized Time Zone 1:20260105T100000')).toEqual([
      '2026-07-06T10:00:00Z',
    ]);
  });
});

describe('AUDIT apple: a zoned series the client expands itself', () => {
  const NY = 'America/New_York';
  const MASTER = vevent(
    'UID:standup',
    'SUMMARY:Standup',
    `DTSTART;TZID=${NY}:20260105T100000`,
    `DTEND;TZID=${NY}:20260105T103000`,
    'RRULE:FREQ=WEEKLY',
  );
  // 6 July's occurrence, moved to Tuesday 11:00.
  const MOVED = vevent(
    'UID:standup',
    `RECURRENCE-ID;TZID=${NY}:20260706T100000`,
    'SUMMARY:Standup (moved)',
    `DTSTART;TZID=${NY}:20260707T110000`,
    `DTEND;TZID=${NY}:20260707T113000`,
  );
  const RANGE = { start: '2026-06-29T00:00:00Z', end: '2026-07-14T00:00:00Z' };
  const client = () => apple({ username: 'u', appPassword: 'p', calendarUrl: CAL });

  function report(ics: string) {
    agent
      .get('https://caldav.icloud.com')
      .intercept({ path: (p) => p.startsWith('/123/calendars/home'), method: 'REPORT' })
      .reply(207, multistatus('/123/calendars/home/standup.ics', ics), { headers: XML });
  }

  it('lists the moved occurrence once, in place of the one it replaces', async () => {
    report(vcal(...MASTER, ...MOVED));
    const { bookings } = await client().listBookings({ range: RANGE });
    expect(
      bookings
        .map((b) => [b.id, b.range.start, b.title])
        .sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
    ).toEqual([
      ['standup::20260629T140000Z', '2026-06-29T14:00:00Z', 'Standup'],
      ['standup::20260706T140000Z', '2026-07-07T15:00:00Z', 'Standup (moved)'],
      ['standup::20260713T140000Z', '2026-07-13T14:00:00Z', 'Standup'],
    ]);
  });

  it('cancels a listed occurrence at its 10:00 local start', async () => {
    const stored = vcal(...MASTER);
    report(stored);
    const { bookings } = await client().listBookings({ range: RANGE });
    const july6 = bookings.find((b) => b.range.start.startsWith('2026-07-06'))!;
    expect(july6.id).toBe('standup::20260706T140000Z');

    agent
      .get('https://caldav.icloud.com')
      .intercept({ path: '/123/calendars/home/standup.ics', method: 'GET' })
      .reply(200, stored, { headers: { ...TEXT, etag: '"e1"' } });
    let put = '';
    agent
      .get('https://caldav.icloud.com')
      .intercept({ path: '/123/calendars/home/standup.ics', method: 'PUT' })
      .reply(204, (opts) => {
        put = String(opts.body);
        return '';
      });
    await client().cancelBooking(july6.id);
    expect(vevents(put)[0]).toContain(`EXDATE;TZID=${NY}:20260706T100000`);
  });
});

// ---------------------------------------------------------------------------
// 4. Occurrence ids of a series with no DTEND or DURATION
// ---------------------------------------------------------------------------
describe('AUDIT apple: occurrences of a zero-length series are addressable', () => {
  const ORIGIN = 'https://caldav.icloud.com';
  // RFC 5545 §3.6.1: a DATE-TIME DTSTART with no DTEND or DURATION ends when it
  // starts.
  const ZERO = vcal(
    ...vevent(
      'UID:series-z',
      'DTSTAMP:20260701T000000Z',
      'SUMMARY:Take medication',
      'DTSTART:20260720T220000Z',
      'RRULE:FREQ=WEEKLY',
    ),
  );
  const client = () => apple({ username: 'u', appPassword: 'p', calendarUrl: CAL });

  function serve(ics: string) {
    agent
      .get(ORIGIN)
      .intercept({ path: (p) => p.startsWith('/123/calendars/home/series-'), method: 'GET' })
      .reply(200, ics, { headers: { ...TEXT, etag: '"etag-1"' } });
  }
  function capturePut(): () => string {
    let body = '';
    agent
      .get(ORIGIN)
      .intercept({ path: (p) => p.startsWith('/123/calendars/home/series-'), method: 'PUT' })
      .reply(204, (opts) => {
        body = String(opts.body);
        return '';
      });
    return () => body;
  }

  it('getBooking reads an occurrence by its start', async () => {
    serve(ZERO);
    const b = await client().getBooking('series-z::20260727T220000Z');
    expect(b).toMatchObject({
      id: 'series-z::20260727T220000Z',
      seriesId: 'series-z',
      title: 'Take medication',
      range: { start: '2026-07-27T22:00:00Z', end: '2026-07-27T22:00:00Z' },
    });
  });

  it('updateBooking overrides the occurrence, and keeps it zero-length', async () => {
    serve(ZERO);
    const put = capturePut();
    const b = await client().updateBooking('series-z::20260727T220000Z', { title: 'Moved' });
    const [master, override] = vevents(put());
    expect(master).toContain('RRULE:FREQ=WEEKLY');
    expect(override).toContain('RECURRENCE-ID:20260727T220000Z');
    expect(override).toContain('DTSTART:20260727T220000Z');
    expect(override).toContain('SUMMARY:Moved');
    // RFC 5545 §3.8.2.2: a DTEND must be later than DTSTART, so none is written.
    expect(override).not.toContain('DTEND');
    expect(b).toMatchObject({
      id: 'series-z::20260727T220000Z',
      title: 'Moved',
      range: { start: '2026-07-27T22:00:00Z', end: '2026-07-27T22:00:00Z' },
    });
  });

  it('updateBooking with a range gives the occurrence that range', async () => {
    serve(ZERO);
    const put = capturePut();
    await client().updateBooking('series-z::20260727T220000Z', {
      range: { start: '2026-07-28T08:00:00Z', end: '2026-07-28T08:15:00Z' },
    });
    const override = vevents(put())[1]!;
    expect(override).toContain('DTSTART:20260728T080000Z');
    expect(override).toContain('DTEND:20260728T081500Z');
  });

  it('cancelBooking excludes the occurrence', async () => {
    serve(ZERO);
    const put = capturePut();
    await client().cancelBooking('series-z::20260727T220000Z');
    expect(vevents(put())[0]).toContain('EXDATE:20260727T220000Z');
  });

  it('still rejects a start the rule never produces, or one excluded', async () => {
    serve(ZERO);
    await expect(client().getBooking('series-z::20260728T220000Z')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    serve(ZERO.replace('RRULE:FREQ=WEEKLY', 'RRULE:FREQ=WEEKLY\r\nEXDATE:20260727T220000Z'));
    await expect(client().getBooking('series-z::20260727T220000Z')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('leaves a series with a duration as it was: only an occurrence start is an id', async () => {
    const TIMED = ZERO.replace(
      'DTSTART:20260720T220000Z',
      'DTSTART:20260720T220000Z\r\nDTEND:20260720T223000Z',
    );
    serve(TIMED);
    expect((await client().getBooking('series-z::20260727T220000Z')).range).toEqual({
      start: '2026-07-27T22:00:00Z',
      end: '2026-07-27T22:30:00Z',
    });
    // Inside an occurrence, but not its start.
    serve(TIMED);
    await expect(client().getBooking('series-z::20260727T221500Z')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('every occurrence listed by a server that does not expand can be read back', async () => {
    agent
      .get(ORIGIN)
      .intercept({ path: (p) => p.startsWith('/123/calendars/home'), method: 'REPORT' })
      .reply(207, multistatus('/123/calendars/home/series-z.ics', ZERO), { headers: XML });
    const { bookings } = await client().listBookings({
      range: { start: '2026-07-20T12:00:00Z', end: '2026-08-04T00:00:00Z' },
    });
    expect(bookings.map((b) => b.id)).toEqual([
      'series-z::20260720T220000Z',
      'series-z::20260727T220000Z',
      'series-z::20260803T220000Z',
    ]);
    for (const listed of bookings) {
      serve(ZERO);
      expect((await client().getBooking(listed.id)).range).toEqual(listed.range);
    }
  });
});
