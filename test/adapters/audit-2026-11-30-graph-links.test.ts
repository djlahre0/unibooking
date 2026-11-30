import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher, type Dispatcher } from 'undici';
import { microsoftBookings } from '../../src/adapters/microsoft_bookings';
import { outlook, type OutlookCredentials } from '../../src/adapters/outlook';

/**
 * A followed Graph link may name the configured mailbox by its directory object
 * id (a GUID) rather than the UPN the request used. Microsoft's own examples
 * only show `me`, but the Exchange-backed Graph surfaces do rewrite users to
 * `Users('{guid}')` elsewhere (change notification `resource`), so a pinned
 * UPN must not silently break the second page of every app-permission
 * integration. Such a link is accepted only after looking up the configured
 * user's object id (`GET users/{userId}?$select=id`, once per client), and
 * only when it is that id. Everything else stays refused, without a lookup.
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

type Seen = { paths: string[]; calls: number };

/** Answer requests matching `match` (every one, or once), recording each path. */
function serve(
  match: (path: string) => boolean,
  reply: unknown,
  { status = 200, persist = true }: { status?: number; persist?: boolean } = {},
): Seen {
  const seen: Seen = { paths: [], calls: 0 };
  const scope = pool()
    .intercept({ path: match, method: 'GET' })
    .reply(
      status,
      (opts) => {
        seen.calls++;
        seen.paths.push(String(opts.path));
        return JSON.stringify(reply);
      },
      { headers: JSON_HEADERS },
    );
  if (persist) scope.persist();
  return seen;
}

const JANE_UPN = 'jane@contoso.com';
const JANE_OID = '5d6f0a1b-2c3d-4e5f-8a9b-0c1d2e3f4a5b';
const BOB_UPN = 'bob@contoso.com';
const BOB_OID = '9e8d7c6b-5a49-4382-a716-152433425160';
const OTHER_OID = '11111111-2222-4333-8444-555555555555';
const RANGE = { start: '2026-07-20T00:00:00Z', end: '2026-07-21T00:00:00Z' };

const jane = (over: Partial<OutlookCredentials> = {}) =>
  outlook({ accessToken: 't', userId: JANE_UPN, ...over });

/** The object-id lookup for `upn`, answering `id`. */
const lookup = (upn: string, id: string, options?: { status?: number; persist?: boolean }) =>
  serve(
    (p) => p.startsWith(`/v1.0/users/${encodeURIComponent(upn)}?`) && p.includes('select=id'),
    options?.status && options.status >= 400 ? { error: { code: 'x', message: 'nope' } } : { id },
    options,
  );

/** Any followed page (the paging state is always in the query). */
const pages = (reply: unknown = { value: [] }) =>
  serve((p) => /[?&](%24|\$)(skip|skiptoken|deltatoken)=/.test(p), reply);

describe('AUDIT outlook: a nextLink naming the configured user by object id', () => {
  it.each([
    ['users/{guid}', `${GRAPH}/v1.0/users/${JANE_OID}/calendarView?$skip=50`],
    ["users('{guid}')", `${GRAPH}/v1.0/users('${JANE_OID}')/calendarView?%24skip=50`],
    ['an upper-case guid', `${GRAPH}/v1.0/Users/${JANE_OID.toUpperCase()}/CalendarView?$skip=50`],
  ])('listBookings follows it after one $select=id lookup (%s)', async (_what, token) => {
    const ids = lookup(JANE_UPN, JANE_OID);
    const page = pages();
    const r = await jane().listBookings({ range: RANGE, pageToken: token });
    expect(r.bookings).toEqual([]);
    expect(ids.calls).toBe(1);
    expect(ids.paths[0]).toMatch(/^\/v1\.0\/users\/jane%40contoso\.com\?(%24|\$)select=id$/);
    expect(page.calls).toBe(1);
  });

  it('accepts the id however the lookup cases it', async () => {
    lookup(JANE_UPN, JANE_OID.toUpperCase());
    const page = pages();
    await jane().listBookings({
      range: RANGE,
      pageToken: `${GRAPH}/v1.0/users/${JANE_OID}/calendarView?$skip=50`,
    });
    expect(page.calls).toBe(1);
  });

  it('refuses a guid that is not the configured user’s id, and requests no page', async () => {
    const ids = lookup(JANE_UPN, JANE_OID);
    const page = pages();
    const err = await failure(
      jane().listBookings({
        range: RANGE,
        pageToken: `${GRAPH}/v1.0/users/${OTHER_OID}/calendarView?$skip=50`,
      }),
    );
    expect(err).toMatchObject({ provider: 'outlook', code: 'INVALID_INPUT' });
    expect(ids.calls).toBe(1);
    expect(page.calls).toBe(0);
  });

  it('looks the id up at most once across pages, calls and methods', async () => {
    const ids = lookup(JANE_UPN, JANE_OID);
    const client = jane();
    // searchAvailability walks Graph's own nextLinks, here in object-id form.
    // Registered first, so these win over the catch-all `pages()` below.
    serve(
      (p) => p.startsWith('/v1.0/users/jane%40contoso.com/calendarView?'),
      {
        value: [],
        '@odata.nextLink': `${GRAPH}/v1.0/users/${JANE_OID}/calendarView?$skiptoken=P1`,
      },
      { persist: false },
    );
    serve(
      (p) => p.includes('skiptoken=P1'),
      {
        value: [],
        '@odata.nextLink': `${GRAPH}/v1.0/users('${JANE_OID}')/calendarView?$skiptoken=P2`,
      },
      { persist: false },
    );
    serve((p) => p.includes('skiptoken=P2'), { value: [] }, { persist: false });
    const followed = pages({
      value: [],
      '@odata.deltaLink': `${GRAPH}/v1.0/users/${JANE_OID}/calendarView/delta?$deltatoken=NEXT`,
    });

    await client.searchAvailability({ range: RANGE, durationMinutes: 60 });
    await client.listBookings({
      range: RANGE,
      pageToken: `${GRAPH}/v1.0/users/${JANE_OID}/calendarView?$skip=50`,
    });
    await client.listBookings({
      range: RANGE,
      pageToken: `${GRAPH}/v1.0/users/${JANE_OID}/calendarView?$skip=100`,
    });
    await client.syncBookings!({
      syncToken: `${GRAPH}/v1.0/users/${JANE_OID}/calendarView/delta?$deltatoken=D1`,
    });
    await client.syncBookings!({
      pageToken: `${GRAPH}/v1.0/users('${JANE_OID}')/calendarView/delta()?$skiptoken=S1`,
    });
    await client.listCalendars!({
      pageToken: `${GRAPH}/v1.0/users/${JANE_OID}/calendars?$skip=10`,
    });

    expect(ids.calls).toBe(1);
    expect(followed.calls).toBe(5);
  });

  it('shares one lookup between concurrent calls', async () => {
    const ids = lookup(JANE_UPN, JANE_OID);
    pages();
    const client = jane();
    const token = `${GRAPH}/v1.0/users/${JANE_OID}/calendarView?$skip=50`;
    await Promise.all([
      client.listBookings({ range: RANGE, pageToken: token }),
      client.listBookings({ range: RANGE, pageToken: token }),
      client.listBookings({ range: RANGE, pageToken: token }),
    ]);
    expect(ids.calls).toBe(1);
  });

  it('never shares the id between clients', async () => {
    const ids = lookup(JANE_UPN, JANE_OID);
    pages();
    const token = `${GRAPH}/v1.0/users/${JANE_OID}/calendarView?$skip=50`;
    await jane().listBookings({ range: RANGE, pageToken: token });
    await jane().listBookings({ range: RANGE, pageToken: token });
    expect(ids.calls).toBe(2);
  });

  it('looks up again when a credentials function names another user', async () => {
    const janeIds = lookup(JANE_UPN, JANE_OID);
    const bobIds = lookup(BOB_UPN, BOB_OID);
    pages();
    let who = JANE_UPN;
    const client = outlook(() => ({ accessToken: 't', userId: who }));
    await client.listBookings({
      range: RANGE,
      pageToken: `${GRAPH}/v1.0/users/${JANE_OID}/calendarView?$skip=50`,
    });
    who = BOB_UPN;
    // Jane's id is not Bob's: a cached answer for another userId never applies.
    const err = await failure(
      client.listBookings({
        range: RANGE,
        pageToken: `${GRAPH}/v1.0/users/${JANE_OID}/calendarView?$skip=50`,
      }),
    );
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
    await client.listBookings({
      range: RANGE,
      pageToken: `${GRAPH}/v1.0/users/${BOB_OID}/calendarView?$skip=50`,
    });
    expect(janeIds.calls).toBe(1);
    expect(bobIds.calls).toBe(1);
  });

  it('follows a calendarId client’s link in object-id form', async () => {
    const ids = lookup(JANE_UPN, JANE_OID);
    const page = pages();
    await jane({ calendarId: 'AAMk-A=' }).listBookings({
      range: RANGE,
      pageToken: `${GRAPH}/v1.0/users/${JANE_OID}/calendars/AAMk-A%3D/calendarView?$skip=10`,
    });
    expect(ids.calls).toBe(1);
    expect(page.calls).toBe(1);
  });

  it('keeps the lookup’s failure, explained, and does not cache it', async () => {
    const denied = lookup(JANE_UPN, JANE_OID, { status: 403, persist: false });
    const page = pages();
    const client = jane();
    const token = `${GRAPH}/v1.0/users/${JANE_OID}/calendarView?$skip=50`;
    const err = await failure(client.listBookings({ range: RANGE, pageToken: token }));
    // The code is the lookup's own (a permission problem, not a bad token), and
    // the message says what the lookup was for and what it needs.
    expect(err).toMatchObject({ provider: 'outlook', code: 'FORBIDDEN', httpStatus: 403 });
    expect(err.message).toMatch(/object id/);
    expect(err.message).toMatch(/User\.Read\.All/);
    expect(err.cause).toBeDefined();
    expect(denied.calls).toBe(1);
    expect(page.calls).toBe(0);

    // Permission granted: the next call looks up again and follows the link.
    const ids = lookup(JANE_UPN, JANE_OID);
    await client.listBookings({ range: RANGE, pageToken: token });
    expect(ids.calls).toBe(1);
    expect(page.calls).toBe(1);
  });

  it('refuses when the lookup answers without an id', async () => {
    serve((p) => p.includes('select=id'), {});
    const page = pages();
    const err = await failure(
      jane().listBookings({
        range: RANGE,
        pageToken: `${GRAPH}/v1.0/users/${JANE_OID}/calendarView?$skip=50`,
      }),
    );
    expect(err).toMatchObject({ provider: 'outlook', code: 'UPSTREAM' });
    expect(page.calls).toBe(0);
  });

  it('needs no lookup when the configured userId is the object id', async () => {
    const ids = serve((p) => p.includes('select=id'), { id: JANE_OID });
    const page = pages();
    await outlook({ accessToken: 't', userId: JANE_OID }).listBookings({
      range: RANGE,
      pageToken: `${GRAPH}/v1.0/users('${JANE_OID.toUpperCase()}')/calendarView?$skip=50`,
    });
    expect(ids.calls).toBe(0);
    expect(page.calls).toBe(1);
  });
});

describe('AUDIT outlook: links wrong in any other way are refused without a lookup', () => {
  const OID_VIEW = `${GRAPH}/v1.0/users/${JANE_OID}/calendarView?$skip=50`;

  it.each([
    ['a guid link, another collection', `${GRAPH}/v1.0/users/${JANE_OID}/messages?$skip=10`],
    [
      'a guid link, a sub-resource of the view',
      `${GRAPH}/v1.0/users/${JANE_OID}/calendarView/ev1/attachments?$skip=10`,
    ],
    [
      'a guid link, an extra segment before the view',
      `${GRAPH}/v1.0/users/${JANE_OID}/calendar/calendarView?$skip=10`,
    ],
    ['a guid link, no version', `${GRAPH}/users/${JANE_OID}/calendarView?$skip=10`],
    ['a guid link, unknown version', `${GRAPH}/v2.0/users/${JANE_OID}/calendarView?$skip=10`],
    [
      'a guid link, dot-segment escape',
      `${GRAPH}/v1.0/users/${JANE_OID}/../victim@corp.com/calendarView?$skip=10`,
    ],
    [
      'a guid link, encoded slash',
      `${GRAPH}/v1.0/users/${JANE_OID}%2F..%2Fvictim@corp.com/calendarView?$skip=10`,
    ],
    ['another non-guid user', `${GRAPH}/v1.0/users/victim@corp.com/calendarView?$skip=10`],
    [
      'a guid-prefixed UPN (not a guid)',
      `${GRAPH}/v1.0/users/${JANE_OID}@contoso.com/calendarView?$skip=10`,
    ],
    [
      'the {oid}@{tenant} form',
      `${GRAPH}/v1.0/users/${JANE_OID}@${OTHER_OID}/calendarView?$skip=10`,
    ],
    ['a guid with braces', `${GRAPH}/v1.0/users/{${JANE_OID}}/calendarView?$skip=10`],
    ['not a url', `users/${JANE_OID}/calendarView?$skip=10`],
  ])('listBookings: %s', async (_what, token) => {
    const ids = lookup(JANE_UPN, JANE_OID);
    const page = pages();
    const err = await failure(jane().listBookings({ range: RANGE, pageToken: token }));
    expect(err).toMatchObject({ provider: 'outlook', code: 'INVALID_INPUT' });
    expect(ids.calls).toBe(0);
    expect(page.calls).toBe(0);
  });

  it('a me client refuses a users/{guid} link', async () => {
    const ids = serve((p) => p.includes('select=id'), { id: JANE_OID });
    const err = await failure(
      outlook({ accessToken: 't' }).listBookings({ range: RANGE, pageToken: OID_VIEW }),
    );
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
    expect(ids.calls).toBe(0);
  });

  it('a guid-configured client refuses another guid', async () => {
    const ids = serve((p) => p.includes('select=id'), { id: OTHER_OID });
    const err = await failure(
      outlook({ accessToken: 't', userId: OTHER_OID }).listBookings({
        range: RANGE,
        pageToken: OID_VIEW,
      }),
    );
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
    expect(ids.calls).toBe(0);
  });

  it('a guid-configured client refuses a UPN link (no evidence Graph rewrites that way)', async () => {
    const ids = serve((p) => p.includes('select=id'), { id: JANE_OID });
    const err = await failure(
      outlook({ accessToken: 't', userId: JANE_OID }).listBookings({
        range: RANGE,
        pageToken: `${GRAPH}/v1.0/users/victim@corp.com/calendarView?$skip=10`,
      }),
    );
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
    expect(ids.calls).toBe(0);
  });

  it('a calendarId client refuses another calendar in object-id form', async () => {
    const ids = lookup(JANE_UPN, JANE_OID);
    const err = await failure(
      jane({ calendarId: 'AAMk-A=' }).listBookings({
        range: RANGE,
        pageToken: `${GRAPH}/v1.0/users/${JANE_OID}/calendars/AAMk-B%3D/calendarView?$skip=10`,
      }),
    );
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
    expect(ids.calls).toBe(0);
  });

  it('syncBookings and listCalendars refuse the wrong resource in object-id form', async () => {
    const ids = lookup(JANE_UPN, JANE_OID);
    for (const token of [
      `${GRAPH}/v1.0/users/${JANE_OID}/calendarView?$skip=10`,
      `${GRAPH}/v1.0/users/${JANE_OID}/events/delta?$deltatoken=D1`,
    ]) {
      expect((await failure(jane().syncBookings!({ syncToken: token })))?.code, token).toBe(
        'INVALID_INPUT',
      );
    }
    for (const token of [
      `${GRAPH}/v1.0/users/${JANE_OID}/contacts?$skip=10`,
      `${GRAPH}/v1.0/users/${JANE_OID}/calendarView?$skip=10`,
    ]) {
      expect((await failure(jane().listCalendars!({ pageToken: token })))?.code, token).toBe(
        'INVALID_INPUT',
      );
    }
    expect(ids.calls).toBe(0);
  });

  it('searchAvailability refuses Graph’s own nextLink into another user by id', async () => {
    const ids = lookup(JANE_UPN, JANE_OID);
    serve(
      (p) => p.startsWith('/v1.0/users/jane%40contoso.com/calendarView?'),
      {
        value: [],
        '@odata.nextLink': `${GRAPH}/v1.0/users/${OTHER_OID}/calendarView?$skiptoken=X`,
      },
      { persist: false },
    );
    const err = await failure(
      outlook(
        { accessToken: 't', userId: JANE_UPN },
        { now: () => new Date('2026-07-01T00:00:00Z') },
      ).searchAvailability({ range: RANGE, durationMinutes: 60 }),
    );
    expect(err).toMatchObject({ code: 'INVALID_INPUT' });
    expect(ids.calls).toBe(1);
  });
});

describe('AUDIT microsoft_bookings: business links are not resolved by id', () => {
  // A booking business id is its email-like SMTP address
  // (`Contosolunchdelivery@contoso.com`), echoed as `bookingBusinesses('…%40…')`;
  // Graph documents no second id form, so nothing is looked up.
  it('refuses a business named by a guid without any lookup', async () => {
    const any = serve(() => true, { id: JANE_OID });
    const err = await failure(
      microsoftBookings({
        accessToken: 't',
        businessId: 'contoso@contoso.onmicrosoft.com',
      }).listBookings({
        range: RANGE,
        pageToken: `${GRAPH}/v1.0/solutions/bookingBusinesses/${JANE_OID}/calendarView?$skiptoken=X`,
      }),
    );
    expect(err).toMatchObject({ provider: 'microsoft_bookings', code: 'INVALID_INPUT' });
    expect(any.calls).toBe(0);
  });
});
