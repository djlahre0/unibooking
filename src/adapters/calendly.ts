import type { AvailabilitySlot, Booking, BookingStatus, Customer, Service } from '../types';
import {
  asArray,
  asRecord,
  defineAdapter,
  probeConnection,
  reqString,
  unsupported,
} from '../adapter-kit';
import type { HttpContext } from '../http';
import { UnibookingError } from '../errors';
import { assertValidRange, endFromDuration, isInstant } from '../time';

/**
 * Calendly (API v2). Read/list/cancel have been stable; programmatic booking
 * arrived with the Scheduling API "Create Event Invitee" (Oct 2025), so
 * `createBooking` requires a paid Calendly plan.
 *
 * Calendly has NO reschedule endpoint, so `updateBooking` with a new range
 * re-books: it reads the event's type + invitee, books the new time, then
 * cancels the old event. Booking first means a slot that is gone leaves the
 * original untouched; the returned booking has a new id.
 *
 * Auth: bring your own bearer (Personal Access Token or OAuth). `user` (or
 * `organization`) scopes `listBookings`; when omitted it is discovered via
 * `GET /users/me`.
 */
export type CalendlyCredentials = {
  token: string;
  /** Calendly user URI, used to scope `listBookings`. */
  user?: string;
  /** Calendly organization URI (alternative scope for `listBookings`). */
  organization?: string;
  /** IANA zone sent as the invitee's `timezone` when a booking's range carries
   *  none. Calendly requires the field on every create; defaults to `UTC`. */
  defaultTimezone?: string;
};

const BASE = 'https://api.calendly.com/';
// The Scheduling API "Create Event Invitee" endpoint (GA Oct 2025).
const CREATE_PATH = 'invitees';

function enc(id: string): string {
  return encodeURIComponent(id);
}

/** Calendly ids are the final path segment of a resource URI. Accept a bare id too. */
function uuidFromUri(uriOrId: string): string {
  const trimmed = uriOrId.replace(/\/+$/, '');
  const seg = trimmed.slice(trimmed.lastIndexOf('/') + 1);
  return seg || uriOrId;
}

/** The same instant in UTC (`Z`). Calendly documents its time parameters as
 *  UTC ("The start time in UTC", "This time should use the UTC timezone"), so a
 *  caller's `-04:00` instant is re-expressed rather than forwarded verbatim. An
 *  instant already in `Z` is sent as given, keeping any sub-millisecond digits. */
function toUtc(instant: string): string {
  if (instant.endsWith('Z')) return instant;
  const ms = Date.parse(instant);
  if (Number.isNaN(ms)) return instant;
  return new Date(ms).toISOString().replace('.000Z', 'Z');
}

/** Upper bound on `/invitees` pages read for one event. */
const INVITEE_MAX_PAGES = 50;

/**
 * The event's invitees that have not cancelled, across every page.
 *
 * `/invitees` lists cancelled invitees too, oldest first, so `collection[0]` can
 * be someone who already left: taking it rebooked (or flagged) the wrong
 * person. A group event also has several active invitees, which callers must
 * see to avoid acting on all of them.
 */
async function activeInvitees(
  http: HttpContext<CalendlyCredentials>,
  c: CalendlyCredentials,
  uuid: string,
): Promise<any[]> {
  const active: any[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < INVITEE_MAX_PAGES; page++) {
    const res = await http.request(c, {
      path: `scheduled_events/${enc(uuid)}/invitees`,
      query: { page_token: pageToken },
    });
    for (const inv of asArray(res?.collection, 'calendly', 'invitees')) {
      if (mapStatus(inv?.status) !== 'cancelled') active.push(inv);
    }
    const next = res?.pagination?.next_page_token;
    if (typeof next !== 'string' || !next || next === pageToken) return active;
    pageToken = next;
  }
  throw new UnibookingError({
    provider: 'calendly',
    code: 'UPSTREAM',
    message: `event ${uuid} has more than ${INVITEE_MAX_PAGES} pages of invitees`,
  });
}

/** Whether a failed create may still have booked: no response at all (a
 *  timeout or network failure), a 5xx, or a 2xx whose body could not be used.
 *  A 4xx, 408 and 429 included, is the server saying it did not act. Same rule
 *  as `withRetry` applies to a cancel. */
function createMayHaveLanded(e: UnibookingError): boolean {
  if (e.code !== 'TIMEOUT' && e.code !== 'NETWORK' && e.code !== 'UPSTREAM') return false;
  return e.httpStatus === undefined || e.httpStatus < 400 || e.httpStatus >= 500;
}

function mapStatus(s: unknown): BookingStatus {
  switch (String(s).toLowerCase()) {
    case 'active':
      return 'confirmed';
    case 'canceled':
    case 'cancelled':
      return 'cancelled';
    default:
      return 'unknown';
  }
}

/** Canonical status → Calendly's `status` list filter (`active`/`canceled`).
 *  Undefined for statuses Calendly has no equivalent of, so the filter is left
 *  off rather than silently returning the wrong set. */
function calendlyStatus(s: BookingStatus | undefined): 'active' | 'canceled' | undefined {
  if (s === 'cancelled') return 'canceled';
  if (s === 'confirmed') return 'active';
  return undefined;
}

function requireService(serviceId: string | undefined): string {
  if (!serviceId) {
    throw new UnibookingError({
      provider: 'calendly',
      code: 'INVALID_INPUT',
      message: 'Calendly requires a serviceId (the event_type URI) to book or search availability',
    });
  }
  return serviceId;
}

function toBookingFromEvent(raw: unknown): Booking {
  const ev = asRecord(raw, 'calendly', 'scheduled_event');
  const start = ev.start_time;
  const end = ev.end_time;
  if (typeof start !== 'string' || typeof end !== 'string') {
    throw new UnibookingError({
      provider: 'calendly',
      code: 'UPSTREAM',
      message: 'scheduled event is missing start_time/end_time',
    });
  }
  const uri = reqString(String(ev.uri ?? ''), 'calendly', 'scheduled_event.uri');
  return {
    id: uuidFromUri(uri),
    provider: 'calendly',
    title: typeof ev.name === 'string' && ev.name ? ev.name : 'Meeting',
    range: { start, end },
    ...(ev.event_type ? { serviceId: String(ev.event_type) } : {}),
    status: mapStatus(ev.status),
    ...(typeof ev.created_at === 'string' ? { createdAt: ev.created_at } : {}),
    ...(typeof ev.updated_at === 'string' ? { updatedAt: ev.updated_at } : {}),
    raw: ev,
  };
}

function parseCalendlyError(
  _status: number,
  body: unknown,
): { providerCode?: string; message?: string } {
  const b = body as any;
  const message = b?.message ?? b?.title;
  return {
    ...(typeof message === 'string' ? { message } : {}),
    ...(b?.title ? { providerCode: String(b.title) } : {}),
  };
}

async function getEvent(
  http: HttpContext<CalendlyCredentials>,
  c: CalendlyCredentials,
  id: string,
): Promise<Booking> {
  const res = await http.request(c, { path: `scheduled_events/${enc(uuidFromUri(id))}` });
  return toBookingFromEvent(res?.resource);
}

/** Book a time via the Scheduling API and return the resulting Booking. Shared by
 *  `createBooking` and the cancel+rebook path in `updateBooking`. */
async function createEventInvitee(
  http: HttpContext<CalendlyCredentials>,
  c: CalendlyCredentials,
  args: {
    eventType: string;
    start: string;
    /** The requested end; only used if the new event cannot be read back. */
    end: string;
    /** Title for that same fallback (the event's own name is unknown then). */
    title?: string;
    customer: Customer | undefined;
    timezone?: string;
    providerOptions?: Record<string, unknown>;
  },
): Promise<Booking> {
  if (!args.customer?.email) {
    throw new UnibookingError({
      provider: 'calendly',
      code: 'INVALID_INPUT',
      message: 'Calendly requires an invitee email to create a booking',
    });
  }
  const res = await http.request(c, {
    method: 'POST',
    path: CREATE_PATH,
    body: {
      event_type: args.eventType,
      // Calendly wants a UTC instant that is a currently-open slot.
      start_time: toUtc(args.start),
      invitee: {
        email: args.customer.email,
        // `name` and `timezone` are required by the Create Event Invitee API and
        // live INSIDE the invitee object (not at the top level). `timezone` is
        // display-only in the canonical contract and therefore usually absent,
        // so fall back rather than let every default create 400.
        name: args.customer.name ?? args.customer.email,
        timezone: args.timezone ?? c.defaultTimezone ?? 'UTC',
      },
      // Event types with a location require `location: { kind, ... }` on create;
      // pass it (and anything else the API needs) through providerOptions.
      ...args.providerOptions,
    },
  });
  const resource = asRecord(res?.resource, 'calendly', 'create.resource');
  // The create response may be the scheduled event itself, or an invitee that
  // references its event by URI: handle both.
  if (typeof resource.start_time === 'string') return toBookingFromEvent(resource);
  const eventUri = resource.event ?? resource.uri;
  if (typeof eventUri !== 'string' || !eventUri) {
    // The booking exists but nothing names it. A retryable code here would let
    // `withRetry` book the invitee a second time, so say so as CONFLICT.
    throw new UnibookingError({
      provider: 'calendly',
      code: 'CONFLICT',
      message:
        'Calendly created the invitee but returned no event reference; check the host calendar before booking again',
    });
  }
  try {
    return await getEvent(http, c, eventUri);
  } catch {
    // The create already succeeded, so a failed read-back must not become a
    // failed booking: the caller would have no id, and a retry (by hand or by
    // `withRetry`, for NETWORK/TIMEOUT/UPSTREAM) would book again while the
    // first booking is live. Report what the request and the 201 already say.
    return {
      id: uuidFromUri(eventUri),
      provider: 'calendly',
      title: args.title || 'Meeting',
      range: { start: toUtc(args.start), end: toUtc(args.end) },
      serviceId: args.eventType,
      status: 'confirmed',
      ...(typeof resource.created_at === 'string' ? { createdAt: resource.created_at } : {}),
      raw: resource,
    };
  }
}

export const calendly = defineAdapter<CalendlyCredentials>({
  id: 'calendly',
  capabilities: {
    availability: true,
    staff: false,
    services: true,
    webhooks: true,
    idempotency: false,
    customers: false,
    customerDirectory: false,
    customerWrite: false,
    customerDelete: false,
    serviceCatalog: true,
    staffDirectory: false,
    serviceCatalogWrite: false,
    staffDirectoryWrite: false,
    staffDeactivate: false,
    staffDelete: false,
    serviceDelete: false,
    calendarList: false,
    calendarWrite: false,
    staffServiceAssignment: false,
    staffServiceAssignmentWrite: false,
    serviceCategories: false,
    businessHours: false,
    classCatalog: false,
    classEnrollment: false,
    classWaitlist: false,
    changeFeed: false,
    changeNotifications: false,
    versionedWrites: false,
  },
  baseUrl: BASE,
  auth: (c) => ({ headers: { authorization: `Bearer ${c.token}` } }),
  parseError: parseCalendlyError,
  build: (http) => ({
    async listServices(query) {
      const c = await http.resolve();
      // event_types is scoped to a user or organization, and the token alone
      // does not say which, so resolve the current user first. One extra
      // request for the whole list, never one per event type.
      const me = await http.request(c, { path: 'users/me' });
      const user = reqString(String(me?.resource?.uri ?? ''), 'calendly', 'users.me.resource.uri');
      const res = await http.request(c, {
        path: 'event_types',
        query: {
          user,
          ...(query?.limit !== undefined ? { count: query.limit } : {}),
          ...(query?.pageToken ? { page_token: query.pageToken } : {}),
        },
      });
      const services = asArray(res?.collection, 'calendly', 'event_types').map((raw): Service => {
        const t = asRecord(raw, 'calendly', 'event_type');
        const duration = Number(t.duration);
        return {
          // createBooking takes the event type URI as serviceId, so the URI --
          // not the slug or name -- is what must round-trip.
          id: reqString(String(t.uri ?? ''), 'calendly', 'event_type.uri'),
          name: reqString(String(t.name ?? ''), 'calendly', 'event_type.name'),
          ...(t.description_plain ? { description: String(t.description_plain) } : {}),
          ...(Number.isFinite(duration) && duration > 0 ? { durationMinutes: duration } : {}),
          active: t.active !== false,
          raw: t,
        };
      });
      const next = res?.pagination?.next_page_token;
      return {
        services,
        ...(typeof next === 'string' && next ? { nextPageToken: next } : {}),
      };
    },

    async checkConnection() {
      const c = await http.resolve();
      return probeConnection('calendly', async () => {
        const res = await http.request(c, { path: 'users/me' });
        const u = res?.resource;
        return {
          account: {
            ...(u?.uri ? { id: String(u.uri) } : {}),
            ...(u?.name ? { name: String(u.name) } : {}),
            ...(u?.email ? { email: String(u.email) } : {}),
          },
          raw: res,
        };
      });
    },
    async createBooking(input) {
      assertValidRange(input.range, 'calendly');
      const c = await http.resolve();
      const eventType = requireService(input.serviceId);
      return createEventInvitee(http, c, {
        eventType,
        start: input.range.start,
        end: input.range.end,
        title: input.title,
        customer: input.customer,
        ...(input.range.timezone ? { timezone: input.range.timezone } : {}),
        ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
      });
    },

    getBooking(id) {
      return http.resolve().then((c) => getEvent(http, c, id));
    },

    async updateBooking(id, input) {
      const c = await http.resolve();
      if (input.range) {
        assertValidRange(input.range, 'calendly');
        // Calendly has no reschedule endpoint: cancel + rebook.
        const uuid = uuidFromUri(id);
        const current = asRecord(
          (await http.request(c, { path: `scheduled_events/${enc(uuid)}` }))?.resource,
          'calendly',
          'scheduled_event',
        );
        const eventType =
          input.serviceId ??
          reqString(String(current.event_type ?? ''), 'calendly', 'scheduled_event.event_type');
        // Carry the original invitee, including their timezone, which the
        // create endpoint requires: across to the new booking.
        let customer: Customer | undefined;
        let inviteeTimezone: string | undefined;
        const active = await activeInvitees(http, c, uuid);
        if (active.length > 1) {
          // The old side of a reschedule is cancelling the EVENT, and Calendly
          // has no per-invitee cancel: on a group event that silently cancelled
          // every other invitee. Naming one invitee cannot change that, so this
          // is refused outright, before anything is booked or cancelled.
          throw new UnibookingError({
            provider: 'calendly',
            code: 'UNSUPPORTED',
            message:
              `event ${uuid} has ${active.length} active invitees; rescheduling cancels the whole ` +
              'event, so one invitee cannot be moved without cancelling the others',
          });
        }
        const first = active[0];
        if (first?.email) {
          customer = {
            email: String(first.email),
            ...(first.name ? { name: String(first.name) } : {}),
          };
          if (typeof first.timezone === 'string' && first.timezone)
            inviteeTimezone = first.timezone;
        }
        const timezone = input.range.timezone ?? inviteeTimezone;
        let rebooked: Booking;
        try {
          rebooked = await createEventInvitee(http, c, {
            eventType,
            start: input.range.start,
            end: input.range.end,
            ...(typeof current.name === 'string' ? { title: current.name } : {}),
            customer,
            ...(timezone ? { timezone } : {}),
            ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
          });
        } catch (e) {
          // A create that may have landed (its response was lost, or a 5xx or
          // unreadable 2xx came back) left as a retryable code lets `withRetry`
          // run the whole reschedule again: a second new booking, or one
          // nobody reports beside the live original. A refusal (4xx, 408, 429)
          // booked nothing and is safe to re-run, so it is left as it is.
          if (!(e instanceof UnibookingError) || !createMayHaveLanded(e)) throw e;
          throw new UnibookingError({
            provider: 'calendly',
            code: 'CONFLICT',
            message:
              `reschedule outcome unknown: creating the new booking failed (${e.message}), so it ` +
              `may or may not exist, and the original ${uuid} was not cancelled; check the host ` +
              `calendar before rescheduling again, and if the new booking exists, cancel the ` +
              `original with cancelBooking('${uuid}')`,
            cause: e,
          });
        }
        try {
          await http.request(c, {
            method: 'POST',
            path: `scheduled_events/${enc(uuid)}/cancellation`,
            body: { reason: 'Rescheduled' },
            parse: 'none',
          });
        } catch (e) {
          // The new booking exists and the old one is still live. Rethrowing the
          // raw failure lost the only record of the new id, and a retryable code
          // (a network blip, a 5xx) let `withRetry` run the whole reschedule
          // again and book a THIRD time. Name both ids, as a code nothing retries.
          throw new UnibookingError({
            provider: 'calendly',
            code: 'CONFLICT',
            message:
              `rescheduled to new booking ${rebooked.id}, but the original ${uuid} could not be ` +
              `cancelled (${e instanceof Error ? e.message : String(e)}); ` +
              `cancel it with cancelBooking('${uuid}')`,
            cause: e,
          });
        }
        return rebooked;
      }
      if (input.status === 'cancelled') {
        const uuid = uuidFromUri(id);
        // The cancellation endpoint returns a Cancellation resource
        // ({canceled_by, reason, canceler_type, created_at}), no uri, no
        // start_time, no end_time. Feeding it to toBookingFromEvent always threw
        // UPSTREAM, so discard it and re-read the event instead.
        await http.request(c, {
          method: 'POST',
          path: `scheduled_events/${enc(uuid)}/cancellation`,
          body: {},
          parse: 'none',
        });
        return getEvent(http, c, id);
      }
      if (input.status === 'no_show') {
        const uuid = uuidFromUri(id);
        // A no-show rides on the INVITEE, not the event: read the event's
        // active invitees and flag the one meant. `invitee_no_shows` returns an
        // InviteeNoShow resource (uri/invitee/created_at), no start_time, so
        // discard it and re-read the event, like the cancellation branch does.
        const active = await activeInvitees(http, c, uuid);
        // On a group event the caller names the invitee (its URI or uuid),
        // as `providerOptions.invitee`: the field `invitee_no_shows` takes.
        const want = input.providerOptions?.invitee;
        let target: any;
        if (want !== undefined) {
          const wanted = typeof want === 'string' ? uuidFromUri(want) : '';
          target = wanted
            ? active.find((inv) => uuidFromUri(String(inv?.uri ?? '')) === wanted)
            : undefined;
          if (!target) {
            throw new UnibookingError({
              provider: 'calendly',
              code: 'NOT_FOUND',
              message: `${String(want)} is not an active invitee of event ${uuid}`,
            });
          }
        } else if (active.length > 1) {
          throw new UnibookingError({
            provider: 'calendly',
            code: 'INVALID_INPUT',
            message:
              `event ${uuid} has ${active.length} active invitees; name the no-show as ` +
              `providerOptions.invitee (one of: ${active.map((inv) => String(inv?.uri)).join(', ')})`,
          });
        } else {
          target = active[0];
        }
        const inviteeUri = reqString(String(target?.uri ?? ''), 'calendly', 'invitees[0].uri');
        await http.request(c, {
          method: 'POST',
          path: 'invitee_no_shows',
          body: { invitee: inviteeUri },
          parse: 'none',
        });
        return getEvent(http, c, id);
      }
      return unsupported(
        'calendly',
        'updateBooking without a range or cancellation (Calendly has no reschedule; change the time to cancel+rebook)',
      );
    },

    async cancelBooking(id, options) {
      const c = await http.resolve();
      await http.request(c, {
        method: 'POST',
        path: `scheduled_events/${enc(uuidFromUri(id))}/cancellation`,
        body: { ...(options?.reason ? { reason: options.reason } : {}) },
        parse: 'none',
      });
    },

    async listBookings(query) {
      assertValidRange(query.range, 'calendly');
      // Calendly has no customer ids: an invitee is known by email, which is
      // what `invitee_email` filters on server-side. Anything else cannot be
      // filtered, and ignoring it returned every invitee's bookings.
      const customerEmail = query.customerId;
      if (customerEmail !== undefined && !customerEmail.includes('@')) {
        throw new UnibookingError({
          provider: 'calendly',
          code: 'INVALID_INPUT',
          message: `Calendly filters bookings by invitee email; customerId "${customerEmail}" is not an email`,
        });
      }
      const c = await http.resolve();
      // staffId is a host's user URI. `user` may name another user only
      // together with `organization` (an admin's org-wide listing); on its own
      // it is limited to the token's own user, so there the filter is applied
      // to each page instead (`event_memberships` lists an event's hosts).
      const staff = query.staffId;
      let userUri = c.organization && staff ? staff : c.user;
      if (!userUri && !c.organization) {
        const me = await http.request(c, { path: 'users/me' });
        userUri = reqString(String(me?.resource?.uri ?? ''), 'calendly', 'users/me.uri');
      }
      const res = await http.request(c, {
        path: 'scheduled_events',
        query: {
          ...(userUri ? { user: userUri } : {}),
          ...(c.organization ? { organization: c.organization } : {}),
          ...(customerEmail !== undefined ? { invitee_email: customerEmail } : {}),
          min_start_time: toUtc(query.range.start),
          max_start_time: toUtc(query.range.end),
          // Documented max is 100; clamp rather than let an upstream 400 through.
          count: Math.min(query.limit ?? 50, 100),
          page_token: query.pageToken,
          ...(calendlyStatus(query.status) !== undefined
            ? { status: calendlyStatus(query.status) }
            : {}),
        },
      });
      let events = asArray(res?.collection, 'calendly', 'scheduled_events');
      if (staff) {
        const host = uuidFromUri(staff);
        events = events.filter(
          (ev: any) =>
            Array.isArray(ev?.event_memberships) &&
            ev.event_memberships.some((m: any) => uuidFromUri(String(m?.user ?? '')) === host),
        );
      }
      const bookings = events.map(toBookingFromEvent);
      const next = res?.pagination?.next_page_token;
      return { bookings, ...(typeof next === 'string' && next ? { nextPageToken: next } : {}) };
    },

    async searchAvailability(query): Promise<AvailabilitySlot[]> {
      assertValidRange(query.range, 'calendly');
      const eventType = requireService(query.serviceId);
      // Calendly returns start times only (no duration), so a slot size is required.
      if (typeof query.durationMinutes !== 'number' || query.durationMinutes <= 0) {
        throw new UnibookingError({
          provider: 'calendly',
          code: 'INVALID_INPUT',
          message:
            'Calendly available times are start-only; pass a positive durationMinutes to size each slot',
        });
      }
      const durationMinutes = query.durationMinutes;
      // Documented limit: the range may not exceed 31 days (it was 7 before
      // 2026-07-09). Surface it here rather than as an upstream 400.
      if (Date.parse(query.range.end) - Date.parse(query.range.start) > 31 * 24 * 60 * 60 * 1000) {
        throw new UnibookingError({
          provider: 'calendly',
          code: 'INVALID_INPUT',
          message: 'Calendly availability ranges may not exceed 31 days',
        });
      }
      const c = await http.resolve();
      const res = await http.request(c, {
        path: 'event_type_available_times',
        query: {
          event_type: eventType,
          start_time: toUtc(query.range.start),
          end_time: toUtc(query.range.end),
        },
      });
      const times = asArray(res?.collection, 'calendly', 'available_times');
      return times.flatMap((t: any): AvailabilitySlot[] => {
        const start = t.start_time;
        if (typeof start !== 'string' || !isInstant(start)) return [];
        return [{ start, end: endFromDuration(start, durationMinutes), raw: t }];
      });
    },
  }),
});
