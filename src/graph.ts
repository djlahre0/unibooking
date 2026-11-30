import { UnibookingError } from './errors';
import { formatWithOffset } from './time';
import type { ProviderId } from './types';
import { localToInstant } from './tz';

/**
 * Shared Microsoft Graph helpers (used by the Outlook and Microsoft Bookings
 * adapters). Graph represents times as `{ dateTime, timeZone }` where dateTime
 * has no offset. We always request UTC via the `Prefer: outlook.timezone`
 * header and convert to/from canonical RFC3339 instants here.
 */

/** Canonical instant → Graph `dateTimeTimeZone` (UTC). */
export function graphDateTime(instant: string): { dateTime: string; timeZone: string } {
  const utc = formatWithOffset(Date.parse(instant), 0); // e.g. 2026-07-20T22:00:00Z
  return { dateTime: utc.slice(0, -1), timeZone: 'UTC' };
}

/** Graph `dateTimeTimeZone` → canonical instant (UTC), or undefined if unusable. */
export function graphToInstant(dtz: any): string | undefined {
  if (!dtz || typeof dtz.dateTime !== 'string') return undefined;
  const raw: string = dtz.dateTime;
  const hasOffset = /(Z|[+-]\d{2}:?\d{2})$/i.test(raw);
  if (hasOffset) {
    const epoch = Date.parse(raw);
    return Number.isNaN(epoch) ? undefined : formatWithOffset(epoch, 0);
  }
  // No offset. We request UTC via `Prefer`, but not every Graph surface honors
  // it (e.g. Microsoft Bookings can return business-local times), so resolve
  // against the accompanying `timeZone` rather than blindly assuming UTC.
  const tz: string | undefined = typeof dtz.timeZone === 'string' ? dtz.timeZone : undefined;
  const local = raw.replace(/\.\d+$/, ''); // drop Graph's 7-digit fractional seconds
  if (tz && tz.toUpperCase() !== 'UTC') {
    return localToInstant(local, tz, (epochMs) => formatWithOffset(epochMs, 0));
  }
  const epoch = Date.parse(local + 'Z');
  return Number.isNaN(epoch) ? undefined : formatWithOffset(epoch, 0);
}

/** The full Graph `@odata.nextLink` URL, or undefined. Returning the whole URL
 *  (rather than just `$skiptoken`) lets the caller follow it verbatim, so
 *  `$skip`-based paging works too. */
export function nextLinkFrom(res: unknown): string | undefined {
  const link = (res as any)?.['@odata.nextLink'];
  return typeof link === 'string' && link ? link : undefined;
}

/** The path of a Graph URL as comparable segments, or undefined if one cannot
 *  be decoded. Graph spells the same entity several ways in the links it hands
 *  out: a path segment or an OData key (`users/{id}`, `users('{id}')`), raw or
 *  percent-encoded (`@`, `%40`), in any case, and a function with or without
 *  its parentheses (`delta`, `delta()`). Segments are split on the raw `/`
 *  before decoding, so an encoded `%2F` stays inside its segment. */
function linkSegments(pathname: string): string[] | undefined {
  const out: string[] = [];
  for (const raw of pathname.split('/').slice(1)) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw);
    } catch {
      return undefined;
    }
    const key = /^([^(]+)\('((?:[^']|'')*)'\)$/.exec(segment);
    if (key) out.push(key[1]!, key[2]!.replace(/''/g, "'"));
    else out.push(segment.replace(/^microsoft\.graph\./i, '').replace(/\(\)$/, ''));
  }
  return out.map((s) => s.toLowerCase());
}

const GRAPH_VERSIONS = new Set(['v1.0', 'beta']);

/** A directory object id, as Graph spells one in a path (no braces). */
const OBJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The path a link would request, as `linkSegments`, or why it cannot be
 *  followed at all (it is not an absolute URL). */
function parseLink(
  provider: ProviderId,
  link: string,
): { pathname: string | undefined; got: string[] | undefined } {
  if (!/^https?:\/\//i.test(link)) {
    throw new UnibookingError({
      provider,
      code: 'INVALID_INPUT',
      message:
        'pageToken must be the full @odata.nextLink URL from a previous page; ' +
        'Graph paging tokens cannot be reconstructed',
    });
  }
  // Parsed as the HTTP layer will parse it, so dot segments (`..`, `%2e%2e`)
  // are already resolved in the path compared here.
  let pathname: string | undefined;
  try {
    pathname = new URL(link).pathname;
  } catch {
    pathname = undefined;
  }
  return { pathname, got: pathname !== undefined ? linkSegments(pathname) : undefined };
}

/** Whether `got` (a link's segments, version first) is `want` (lower-cased,
 *  no version), segment for segment. `alias`, when given, is the one index
 *  of `want` that may instead hold a different object id; only the shape is
 *  checked here, the id itself is the caller's to verify. */
function sameResource(got: string[], want: string[], alias?: number): boolean {
  return (
    got.length === want.length + 1 &&
    GRAPH_VERSIONS.has(got[0]!) &&
    want.every((segment, i) =>
      i === alias
        ? OBJECT_ID.test(got[i + 1]!) && !OBJECT_ID.test(segment)
        : got[i + 1] === segment,
    )
  );
}

function refuseLink(provider: ProviderId, expected: string[], pathname: string | undefined): never {
  throw new UnibookingError({
    provider,
    code: 'INVALID_INPUT',
    message:
      `pageToken must be an @odata.nextLink for ${expected.join('/')} ` +
      `(this request's own resource); it addresses ${pathname ?? 'an unparseable URL'}`,
  });
}

/**
 * A caller-supplied paging or delta token, which is the full `@odata.nextLink`
 * or `@odata.deltaLink` URL from an earlier page, to follow verbatim. Graph's
 * paging docs say to use the whole URL and never to rebuild one, so anything
 * else is refused.
 *
 * The HTTP layer only keeps the request on Graph's host. Without this check, a
 * token passed through from a client could name any Graph path the credential
 * can reach: another user's calendar under application permissions
 * (`users/victim@corp.com/calendarView`), or another collection entirely. So
 * the link must address exactly the resource the call itself requests:
 * `expected` (raw ids, e.g. `['users', 'jane@contoso.com', 'calendarView']`)
 * after the version segment, in any of Graph's spellings for it. The query
 * (the paging state) is left to Graph.
 */
export function followGraphLink(provider: ProviderId, link: string, expected: string[]): string {
  const { pathname, got } = parseLink(provider, link);
  const want = expected.map((s) => s.toLowerCase());
  if (got !== undefined && sameResource(got, want)) return link;
  return refuseLink(provider, expected, pathname);
}

/** A segment of a followed link's expected path that Graph may name by its
 *  directory object id rather than the spelling the request used. */
export interface GraphObjectIdSegment {
  /** Index into `expected` of that segment (a user's UPN, say). */
  index: number;
  /** That segment's object id. Called only for a link that is the expected
   *  resource except for a GUID in this one place. */
  objectId: () => Promise<string>;
}

/**
 * `followGraphLink`, but one segment of `expected` may come back as an object
 * id. A request made as `users/jane@contoso.com/...` is the same mailbox as
 * `users/{jane's object id}/...`. Microsoft's paging examples only show `me`,
 * but the Exchange-backed surfaces do rename a user by GUID elsewhere (change
 * notifications carry `Users('{guid}')/messages(...)`, or `users/{guid}@{tenant}`
 * for a subscription to `/me/...`), so a pinned UPN must not refuse its own
 * second page. Such a link is followed only if the GUID is `alias.objectId()`
 * (any case). A link wrong in any other way (another resource, an extra
 * segment, another non-GUID name, a GUID where `expected` already has one) is
 * refused as `followGraphLink` refuses it, without asking for the id.
 */
export async function followGraphLinkResolving(
  provider: ProviderId,
  link: string,
  expected: string[],
  alias: GraphObjectIdSegment | undefined,
): Promise<string> {
  const { pathname, got } = parseLink(provider, link);
  const want = expected.map((s) => s.toLowerCase());
  if (got !== undefined && sameResource(got, want)) return link;
  if (alias && got !== undefined && sameResource(got, want, alias.index)) {
    const id = await alias.objectId();
    if (id.toLowerCase() === got[alias.index + 1]) return link;
  }
  return refuseLink(provider, expected, pathname);
}

export function parseGraphError(
  _status: number,
  body: unknown,
): { providerCode?: string; message?: string } {
  const err = (body as any)?.error;
  if (!err) return {};
  return {
    ...(typeof err.message === 'string' ? { message: err.message } : {}),
    ...(typeof err.code === 'string' ? { providerCode: err.code } : {}),
  };
}

/**
 * Prefer header: UTC times, plus immutable ids.
 *
 * Graph event ids are NOT stable by default: the docs state the value "changes
 * when the item is moved from one container (such as a folder or calendar) to
 * another". For a booking library whose contract is "persist this id, call
 * getBooking(id) later", that is a durability defect, so we opt into
 * `IdType="ImmutableId"`.
 *
 * Tradeoff: Microsoft's known-issues page notes immutable ids can miss some
 * `/delta` notifications for *messages*. This adapter reads calendar events and
 * never uses message delta, so the tradeoff does not apply here.
 */
export const PREFER_UTC = { prefer: 'outlook.timezone="UTC", IdType="ImmutableId"' };
