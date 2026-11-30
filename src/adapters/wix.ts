import type {
  AvailabilitySlot,
  Booking,
  BookingStatus,
  CreateCustomerInput,
  Customer,
  CustomerRecord,
  Service,
  Staff,
} from '../types';
import {
  asArray,
  asRecord,
  bookingsWithinRange,
  decimalToMinorUnits,
  defineAdapter,
  probeConnection,
  reqString,
  unsupported,
} from '../adapter-kit';
import type { HttpContext } from '../http';
import { UnibookingError } from '../errors';
import { assertValidRange, formatWithOffset, isInstant, zonedToInstant } from '../time';
import { localToInstant, zoneOffsetMinutes } from '../tz';

/**
 * Wix Bookings (headless REST). Bookings Writer V2 for create/reschedule/cancel,
 * Reader V2 for get/query, Time Slots V2 for availability, and CRM Contacts v4
 * for customer resolution.
 *
 * Auth: bring your own OAuth access token (Wix app instance / member / user
 * token). It is sent verbatim in the `Authorization` header, no `Bearer`
 * prefix, which is how Wix expects app tokens.
 *
 * NOTE: the paths and payload shapes here match the published reference. The
 * fields `listBookings` filters on: the `startDate` date window, `status`,
 * `contactDetails.contactId`, and the staff/resource path
 * `bookedEntity.item.slot.resource.id`: are exactly the ones Wix documents as
 * filterable in "Extended Bookings: Supported Filters and Sorting".
 */
export type WixCredentials = {
  accessToken: string;
};

const BASE = 'https://www.wixapis.com/';

function enc(id: string): string {
  return encodeURIComponent(id);
}

/** A canonical instant → the offset-less wall-clock time in `tz` (what Wix Time
 *  Slots V2 wants for `fromLocalDate`/`toLocalDate`). */
function toLocalWallClock(instant: string, tz: string): string {
  const epoch = Date.parse(instant);
  const offsetMin = zoneOffsetMinutes(tz, new Date(epoch)) ?? 0;
  return formatWithOffset(epoch, offsetMin).replace(/(Z|[+-]\d{2}:\d{2})$/, '');
}

/** A canonical instant written in UTC (`Z`), as Wix requires of date filters.
 *  Milliseconds survive when there are any. */
function toUtc(instant: string): string {
  return new Date(Date.parse(instant)).toISOString().replace('.000Z', 'Z');
}

function mapStatus(s: unknown): BookingStatus {
  switch (String(s).toUpperCase()) {
    case 'CONFIRMED':
    case 'CREATED': // a created booking is an active reservation
      return 'confirmed';
    case 'PENDING':
    case 'WAITING_LIST':
      return 'pending';
    case 'CANCELED':
    case 'CANCELLED':
      return 'cancelled';
    case 'DECLINED':
      return 'declined';
    default:
      return 'unknown';
  }
}

/** Canonical status → the Wix `status` filter value(s) covering it. Wix's enum is
 *  CREATED/CONFIRMED/CANCELED/PENDING/DECLINED/WAITING_LIST and `mapStatus` folds
 *  several of those into one canonical status, so the inverse of a canonical
 *  status can be a set. Undefined for statuses Wix has no equivalent of
 *  (no_show/completed), so the filter is left off rather than sending a wrong one. */
function wixStatusFilter(s: BookingStatus | undefined): string | { $in: string[] } | undefined {
  const values =
    s === 'confirmed'
      ? ['CONFIRMED', 'CREATED']
      : s === 'pending'
        ? ['PENDING', 'WAITING_LIST']
        : s === 'cancelled'
          ? ['CANCELED']
          : s === 'declined'
            ? ['DECLINED']
            : undefined;
  if (!values) return undefined;
  return values.length === 1 ? values[0]! : { $in: values };
}

function requireService(serviceId: string | undefined): string {
  if (!serviceId) {
    throw new UnibookingError({
      provider: 'wix',
      code: 'INVALID_INPUT',
      message:
        'Wix availability (Time Slots V2) requires a serviceId: it is mandatory except when paging by cursor',
    });
  }
  return serviceId;
}

/** Reschedule and cancel both mark `revision` REQUIRED. When none can be resolved
 *  the request is guaranteed to be rejected, so fail here instead of sending it. */
function requireRevision(revision: unknown, id: string): string | number {
  if (revision === undefined || revision === null || revision === '') {
    throw new UnibookingError({
      provider: 'wix',
      code: 'UPSTREAM',
      message: `could not resolve the current revision of booking ${id} (Wix requires it to reschedule/cancel)`,
    });
  }
  return revision as string | number;
}

/** The bookable slot lives under `bookedEntity.slot` (single session): Wix also
 *  supports `bookedEntity.schedule` for classes, which we surface via `raw`. */
function slotOf(b: Record<string, any>): Record<string, any> | undefined {
  const entity = b.bookedEntity;
  if (entity && typeof entity === 'object') {
    if (entity.slot && typeof entity.slot === 'object') return entity.slot;
    if (entity.schedule && typeof entity.schedule === 'object') return entity.schedule;
  }
  return undefined;
}

function customerOf(b: Record<string, any>): Customer | undefined {
  const cd = b.contactDetails;
  if (!cd || typeof cd !== 'object') return undefined;
  const name = `${cd.firstName ?? ''} ${cd.lastName ?? ''}`.trim();
  const id = cd.contactId;
  if (!id && !name && !cd.email && !cd.phone) return undefined;
  return {
    ...(id ? { id: String(id) } : {}),
    ...(name ? { name } : {}),
    ...(cd.email ? { email: String(cd.email) } : {}),
    ...(cd.phone ? { phone: String(cd.phone) } : {}),
  };
}

/** A slot time to WRITE. Wix documents slot times as local time strings read
 *  with `slot.timezone`, and also accepts them with an offset: so when a
 *  timezone is sent, the instant goes out as that zone's own wall clock with
 *  its offset, which names the same moment whichever way Wix reads it. With no
 *  timezone, the caller's instant is sent as given. */
function slotTime(instant: string, timezone: string | undefined): string {
  if (!timezone) return instant;
  const ms = Date.parse(instant);
  const offset = zoneOffsetMinutes(timezone, new Date(ms));
  if (offset === null) {
    throw new UnibookingError({
      provider: 'wix',
      code: 'INVALID_INPUT',
      message: `unknown timezone "${timezone}": pass an IANA zone such as "America/Los_Angeles"`,
    });
  }
  return formatWithOffset(ms, offset);
}

/** One end of a booking as an instant. Wix: "The top-level `startDate` and
 *  `endDate` fields are UTC timestamps", while `bookedEntity.slot.startDate`/
 *  `endDate` (a schedule's `firstSessionStart`/`lastSessionEnd`) are "local
 *  time strings" in the entity's `timezone`. Read as-is, those named a wall
 *  clock, not an instant, shifting every booking by the zone's offset. So take
 *  the UTC field; failing that, the local one if it carries an offset, or
 *  converted in `timezone`. Undefined when none of these places it. */
function bookingInstant(utc: unknown, local: unknown, timezone: unknown): string | undefined {
  if (typeof utc === 'string' && isInstant(utc)) return utc;
  if (typeof local !== 'string') return undefined;
  if (isInstant(local)) return local;
  const wallClock = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?)(?:[.:]\d+)?$/.exec(local)?.[1];
  if (wallClock === undefined || typeof timezone !== 'string' || !timezone) return undefined;
  try {
    return zonedToInstant(wallClock, timezone);
  } catch {
    return undefined; // unknown zone: no reading of the wall clock is safe
  }
}

function toBooking(raw: unknown): Booking {
  const b = asRecord(raw, 'wix', 'booking');
  const slot = slotOf(b);
  const timezone = typeof slot?.timezone === 'string' && slot.timezone ? slot.timezone : undefined;
  const start = bookingInstant(b.startDate, slot?.startDate ?? slot?.firstSessionStart, timezone);
  const end = bookingInstant(b.endDate, slot?.endDate ?? slot?.lastSessionEnd, timezone);
  if (start === undefined || end === undefined) {
    throw new UnibookingError({
      provider: 'wix',
      code: 'UPSTREAM',
      message:
        'booking has no usable start/end: no UTC startDate/endDate, and the bookedEntity dates carry neither an offset nor a timezone',
    });
  }
  const entity = b.bookedEntity ?? {};
  const customer = customerOf(b);
  return {
    id: reqString(String(b.id ?? ''), 'wix', 'booking.id'),
    provider: 'wix',
    title: typeof entity.title === 'string' && entity.title ? entity.title : 'Appointment',
    range: { start, end, ...(timezone ? { timezone } : {}) },
    ...(slot?.resource?.id ? { staffId: String(slot.resource.id) } : {}),
    ...(slot?.serviceId ? { serviceId: String(slot.serviceId) } : {}),
    ...(customer ? { customer } : {}),
    status: mapStatus(b.status),
    ...(typeof b.createdDate === 'string' ? { createdAt: b.createdDate } : {}),
    ...(typeof b.updatedDate === 'string' ? { updatedAt: b.updatedDate } : {}),
    raw: b,
  };
}

function parseWixError(
  _status: number,
  body: unknown,
): { providerCode?: string; message?: string } {
  const b = body as any;
  const message = b?.message ?? b?.details?.applicationError?.description;
  const code = b?.details?.applicationError?.code ?? b?.code;
  return {
    ...(typeof message === 'string' ? { message } : {}),
    ...(code ? { providerCode: String(code) } : {}),
  };
}

function splitName(name: string): { firstName: string; lastName?: string } {
  const [first, ...rest] = name.trim().split(/\s+/);
  return { firstName: first ?? name, ...(rest.length ? { lastName: rest.join(' ') } : {}) };
}

/** CRM Contacts v4 `info.name` shape ({ first, last }): distinct from the
 *  booking `contactDetails` shape ({ firstName, lastName }). */
function contactName(name: string): { first: string; last?: string } {
  const [first, ...rest] = name.trim().split(/\s+/);
  return { first: first ?? name, ...(rest.length ? { last: rest.join(' ') } : {}) };
}

/** A Wix CRM contact -> a canonical client record. */
function toCustomerRecord(raw: unknown): CustomerRecord {
  const r = asRecord(raw, 'wix', 'contact');
  const info = r.info ?? {};
  const name = [info.name?.first, info.name?.last]
    .filter((x: unknown) => typeof x === 'string' && x)
    .join(' ');
  const email = r.primaryInfo?.email ?? info.emails?.items?.[0]?.email;
  const phone = r.primaryInfo?.phone ?? info.phones?.items?.[0]?.phone;
  return {
    id: reqString(String(r.id ?? ''), 'wix', 'contact.id'),
    ...(name ? { name } : {}),
    ...(typeof email === 'string' && email ? { email } : {}),
    ...(typeof phone === 'string' && phone ? { phone } : {}),
    ...(typeof r.createdDate === 'string' ? { createdAt: r.createdDate } : {}),
    ...(typeof r.updatedDate === 'string' ? { updatedAt: r.updatedDate } : {}),
    raw: r,
  };
}

/** Canonical client fields -> Contacts v4 `info`. Update replaces `info`
 *  wholesale, so callers merge onto the contact's current `info` first. */
function contactInfo(
  input: Pick<CreateCustomerInput, 'name' | 'email' | 'phone'>,
  current: Record<string, any> = {},
): Record<string, unknown> {
  return {
    ...current,
    ...(input.name !== undefined ? { name: contactName(input.name) } : {}),
    ...(input.email !== undefined
      ? { emails: { items: input.email ? [{ email: input.email, primary: true }] : [] } }
      : {}),
    ...(input.phone !== undefined
      ? { phones: { items: input.phone ? [{ phone: input.phone, primary: true }] : [] } }
      : {}),
  };
}

/** Resolve a canonical customer to a Wix CRM contact id, creating one if needed. */
async function findOrCreateContact(
  http: HttpContext<WixCredentials>,
  c: WixCredentials,
  customer: Customer,
): Promise<string> {
  if (customer.id) return customer.id;
  // Contacts v4 queries emails through the `info.emails.email` path and phones
  // through `info.phones.phone` (as `customers.list` does), so a phone-only
  // customer is looked up too instead of being created again on every booking.
  const filter = customer.email
    ? { 'info.emails.email': customer.email }
    : customer.phone
      ? { 'info.phones.phone': customer.phone }
      : undefined;
  if (filter) {
    const search = await http.request(c, {
      method: 'POST',
      path: 'contacts/v4/contacts/query',
      body: { query: { filter } },
    });
    const found = asArray(search?.contacts, 'wix', 'contacts.query')[0];
    if (found?.id) return String(found.id);
  }
  const info = {
    // CRM Contacts v4 `info.name` is { first, last }, NOT { firstName, lastName }
    // (that shape is right for booking.contactDetails, but wrong here, so the
    // contact's name was being silently dropped).
    ...(customer.name ? { name: contactName(customer.name) } : {}),
    ...(customer.email ? { emails: { items: [{ email: customer.email }] } } : {}),
    ...(customer.phone ? { phones: { items: [{ phone: customer.phone }] } } : {}),
  };
  const created = await http.request(c, {
    method: 'POST',
    path: 'contacts/v4/contacts',
    body: { info },
  });
  return reqString(String(created?.contact?.id ?? ''), 'wix', 'contact.id');
}

/** Reader V2 has NO GET-by-id: you query `extended-bookings` with a filter. Each
 *  result is an ExtendedBooking wrapper whose `.booking` holds the real booking.
 *  Returns the raw booking objects plus the next cursor. */
async function queryExtendedBookings(
  http: HttpContext<WixCredentials>,
  c: WixCredentials,
  filter: Record<string, unknown>,
  cursorPaging?: { limit?: number; cursor?: string },
): Promise<{ raw: Record<string, any>[]; next?: string }> {
  const res = await http.request(c, {
    method: 'POST',
    path: 'bookings/bookings-reader/v2/extended-bookings/query',
    // "For following requests, specify the retrieved `cursorPaging.cursor`
    // token and not `query.filter` or `query.sort`": the cursor carries them.
    body: {
      query: {
        ...(cursorPaging?.cursor ? {} : { filter }),
        ...(cursorPaging ? { cursorPaging } : {}),
      },
    },
  });
  const items = asArray(res?.extendedBookings, 'wix', 'extendedBookings');
  const bookings = items.map((e) => (e && typeof e.booking === 'object' ? e.booking : e));
  const next = res?.pagingMetadata?.cursors?.next;
  return { raw: bookings, ...(typeof next === 'string' && next ? { next } : {}) };
}

async function getBooking(
  http: HttpContext<WixCredentials>,
  c: WixCredentials,
  id: string,
): Promise<Booking> {
  const { raw } = await queryExtendedBookings(http, c, { id });
  if (!raw[0]) {
    throw new UnibookingError({
      provider: 'wix',
      code: 'NOT_FOUND',
      message: `booking ${id} not found`,
    });
  }
  return toBooking(raw[0]);
}

/** Reschedule and cancel both need the booking's current `revision` (optimistic
 *  concurrency). Read it via the query unless the caller supplied one. */
async function currentRevision(
  http: HttpContext<WixCredentials>,
  c: WixCredentials,
  id: string,
): Promise<string | number | undefined> {
  const { raw } = await queryExtendedBookings(http, c, { id });
  // No such booking is not a provider fault. Say so, as `getBooking` does:
  // left to `requireRevision` it surfaced as UPSTREAM, which `withRetry` re-runs.
  if (!raw[0]) {
    throw new UnibookingError({
      provider: 'wix',
      code: 'NOT_FOUND',
      message: `booking ${id} not found`,
    });
  }
  return raw[0].revision;
}

export const wix = defineAdapter<WixCredentials>({
  id: 'wix',
  capabilities: {
    availability: true,
    staff: true,
    services: true,
    webhooks: true,
    idempotency: false,
    customers: true,
    customerDirectory: true,
    customerWrite: true,
    customerDelete: true,
    serviceCatalog: true,
    staffDirectory: true,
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
  auth: (c) => ({ headers: { authorization: c.accessToken } }),
  parseError: parseWixError,
  build: (http) => ({
    async listStaff(query) {
      const c = await http.resolve();
      const res = await http.request(c, {
        method: 'POST',
        // Note v1, not v2: the Staff Members API is the documented way in.
        // Wix auto-manages a resource per staff member and states that
        // staff-linked resources must NOT be driven through Resources V2.
        path: 'bookings/v1/staff-members/query',
        body: {
          query: {
            cursorPaging: {
              ...(query?.limit !== undefined ? { limit: query.limit } : {}),
              ...(query?.pageToken ? { cursor: query.pageToken } : {}),
            },
            // The endpoint returns ONLY service providers unless a
            // serviceProvider filter is present. Asking for both keeps
            // non-providers visible as `active: false` instead of vanishing:
            // past bookings still reference them. Only on the first page:
            // "Following requests use the cursor token and not `filter` or
            // `sort`."
            ...(query?.pageToken ? {} : { filter: { serviceProvider: { $in: [true, false] } } }),
          },
          // Without RESOURCE_DETAILS the resource sub-object is absent; we still
          // read the top-level `resourceId`, but requesting it keeps `raw`
          // complete for consumers that need the working-hours schedules.
          fields: ['RESOURCE_DETAILS'],
        },
      });
      const staff = asArray(res?.staffMembers, 'wix', 'staffMembers').map((raw): Staff => {
        const s = asRecord(raw, 'wix', 'staffMember');
        return {
          // MUST be resourceId: createBooking sends staffId as `resource.id`,
          // and Wix documents resourceId as identical to resource.id. The
          // staff member's own `id` is a DIFFERENT value and booking with it
          // would fail upstream.
          id: reqString(s.resourceId, 'wix', 'staffMember.resourceId'),
          name: reqString(s.name, 'wix', 'staffMember.name'),
          ...(s.email ? { email: String(s.email) } : {}),
          ...(s.phone ? { phone: String(s.phone) } : {}),
          // Non-providers never appear in booking flows, which is exactly what
          // inactive means here.
          active: s.serviceProvider !== false,
          raw: s,
        };
      });
      const next = res?.pagingMetadata?.cursors?.next;
      return { staff, ...(typeof next === 'string' && next ? { nextPageToken: next } : {}) };
    },

    async listServices(query) {
      const c = await http.resolve();
      const res = await http.request(c, {
        path: 'bookings/v2/services',
        query: {
          ...(query?.limit !== undefined ? { 'paging.limit': query.limit } : {}),
          ...(query?.pageToken ? { 'paging.cursor': query.pageToken } : {}),
        },
      });
      const services = asArray(res?.services, 'wix', 'services').map((raw): Service => {
        const s = asRecord(raw, 'wix', 'service');
        const money = s.payment?.fixed?.price;
        const amount = decimalToMinorUnits(money?.value);
        const currency = typeof money?.currency === 'string' ? money.currency : undefined;
        return {
          id: reqString(String(s.id ?? ''), 'wix', 'service.id'),
          name: reqString(String(s.name ?? ''), 'wix', 'service.name'),
          ...(s.description ? { description: String(s.description) } : {}),
          ...(amount !== undefined && currency ? { price: { amount, currency } } : {}),
          ...(s.category?.id ? { categoryId: String(s.category.id) } : {}),
          ...(s.category?.name ? { categoryName: String(s.category.name) } : {}),
          active: s.hidden !== true,
          raw: s,
        };
      });
      const next = res?.pagingMetadata?.cursors?.next;
      return {
        services,
        ...(typeof next === 'string' && next ? { nextPageToken: next } : {}),
      };
    },

    async checkConnection() {
      const c = await http.resolve();
      return probeConnection('wix', async () => {
        // Wix exposes no lightweight identity endpoint; the cheapest
        // authenticated read is a one-item services query.
        const res = await http.request(c, {
          path: 'bookings/v2/services',
          query: { 'paging.limit': 1 },
        });
        return { raw: res };
      });
    },
    async createBooking(input) {
      assertValidRange(input.range, 'wix');
      // Resolved before any request: an unknown zone must not leave a contact
      // created behind an error.
      const zone = input.range.timezone;
      const slotStart = slotTime(input.range.start, zone);
      const slotEnd = slotTime(input.range.end, zone);
      const c = await http.resolve();
      let contactId = input.customer?.id;
      if (
        contactId === undefined &&
        input.customer &&
        (input.customer.email || input.customer.phone)
      ) {
        contactId = await findOrCreateContact(http, c, input.customer);
      }
      const cust = input.customer;
      // Wix create requires a participant count, either `totalParticipants` or
      // `participantsChoices`. Default to 1 unless the caller supplies either.
      const hasParticipants =
        input.providerOptions?.totalParticipants !== undefined ||
        input.providerOptions?.participantsChoices !== undefined;
      // Create Booking takes several params BESIDE `booking`. Pull those out so
      // they land at the top level of the request body; everything else still
      // merges into `booking`, which is where providerOptions always went.
      const {
        participantNotification: notificationOption,
        flowControlSettings,
        sendSmsReminder,
        formSubmission,
        ...bookingOptions
      } = input.providerOptions ?? {};
      // Canonical `notify` is Wix's `participantNotification.notifyParticipants`;
      // an explicit providerOptions.participantNotification still wins.
      const participantNotification = {
        ...(input.notify !== undefined ? { notifyParticipants: input.notify } : {}),
        ...(notificationOption && typeof notificationOption === 'object' ? notificationOption : {}),
      };
      const res = await http.request(c, {
        method: 'POST',
        path: 'bookings/v2/bookings',
        body: {
          booking: {
            bookedEntity: {
              title: input.title,
              slot: {
                ...(input.serviceId ? { serviceId: input.serviceId } : {}),
                startDate: slotStart,
                endDate: slotEnd,
                ...(zone ? { timezone: zone } : {}),
                ...(input.staffId ? { resource: { id: input.staffId } } : {}),
              },
            },
            ...(cust
              ? {
                  contactDetails: {
                    ...(contactId ? { contactId } : {}),
                    ...(cust.name ? splitName(cust.name) : {}),
                    ...(cust.email ? { email: cust.email } : {}),
                    ...(cust.phone ? { phone: cust.phone } : {}),
                  },
                }
              : {}),
            ...(hasParticipants ? {} : { totalParticipants: 1 }),
            ...bookingOptions,
          },
          ...(Object.keys(participantNotification).length ? { participantNotification } : {}),
          ...(flowControlSettings !== undefined ? { flowControlSettings } : {}),
          ...(sendSmsReminder !== undefined ? { sendSmsReminder } : {}),
          ...(formSubmission !== undefined ? { formSubmission } : {}),
        },
      });
      return toBooking(res?.booking);
    },

    getBooking(id) {
      return http.resolve().then((c) => getBooking(http, c, id));
    },

    async updateBooking(id, input) {
      // The reschedule below writes no status and returns before the cancel
      // branch, so a status given WITH a range was dropped while the booking
      // moved: `{ range, status: 'cancelled' }` rescheduled a booking the caller
      // asked to cancel. Refuse the pair before anything is sent.
      if (input.range && input.status !== undefined) {
        throw new UnibookingError({
          provider: 'wix',
          code: 'INVALID_INPUT',
          message:
            input.status === 'cancelled'
              ? 'Wix cannot reschedule and cancel in one update; make two calls: updateBooking() with range alone, then cancelBooking() to cancel'
              : `Wix updateBooking can only reschedule or cancel (cannot set "${input.status}"); pass range alone to reschedule`,
        });
      }
      // Same rule for every other field: a reschedule sends only the new slot
      // (range, staffId, serviceId) and a cancel only the revision, so anything
      // else was dropped while the call reported success. `notify` may be
      // ignored, as the canonical type allows; `allDay: false` is a timed
      // booking, which is all Wix writes.
      const cancels = !input.range && input.status === 'cancelled';
      if (input.range || cancels) {
        const dropped = [
          ...(['title', 'description', 'location'] as const).filter((k) => input[k] !== undefined),
          ...(input.allDay === true ? ['allDay'] : []),
          ...(cancels
            ? (['staffId', 'serviceId'] as const).filter((k) => input[k] !== undefined)
            : []),
        ];
        if (dropped.length > 0) {
          throw new UnibookingError({
            provider: 'wix',
            code: 'INVALID_INPUT',
            message: `Wix updateBooking cannot write ${dropped.join(', ')}: ${
              cancels
                ? 'a cancel sends only the revision'
                : 'a reschedule sends only the new slot (range, staffId, serviceId)'
            }, so ${dropped.length > 1 ? 'they' : 'it'} would be dropped; omit ${dropped.length > 1 ? 'them' : 'it'}`,
          });
        }
      }
      const c = await http.resolve();
      // Wix reschedules by posting a new slot; other field edits aren't a
      // reschedule. Cancellation routes to the cancel endpoint.
      if (input.range) {
        assertValidRange(input.range, 'wix');
        // `revision` is REQUIRED on reschedule (optimistic concurrency). The slot
        // identifiers have no canonical field, so they come through
        // providerOptions: echo back the full slot you got from
        // `searchAvailability` (its `raw`) rather than assembling one by hand.
        const {
          revision: optRevision,
          scheduleId,
          sessionId,
          timezone,
          ...rest
        } = input.providerOptions ?? {};
        // Before any request, like createBooking.
        const zone = (timezone as string | undefined) ?? input.range.timezone;
        const slotStart = slotTime(input.range.start, zone);
        const slotEnd = slotTime(input.range.end, zone);
        const revision = requireRevision(optRevision ?? (await currentRevision(http, c, id)), id);
        const res = await http.request(c, {
          method: 'POST',
          path: `bookings/v2/bookings/${enc(id)}/reschedule`,
          body: {
            revision,
            slot: {
              startDate: slotStart,
              endDate: slotEnd,
              ...(input.staffId ? { resource: { id: input.staffId } } : {}),
              ...(input.serviceId ? { serviceId: input.serviceId } : {}),
              ...(scheduleId !== undefined ? { scheduleId } : {}),
              ...(sessionId !== undefined ? { sessionId } : {}),
              ...(zone ? { timezone: zone } : {}),
            },
            ...rest,
          },
        });
        return toBooking(res?.booking);
      }
      if (input.status === 'cancelled') {
        // Wix's cancel endpoint returns the updated booking, so map it directly
        // rather than making a second round-trip. `revision` is REQUIRED; the
        // remaining providerOptions (flowControlSettings, participantNotification)
        // are forwarded, same as on the reschedule branch.
        const { revision: optRevision, ...rest } = input.providerOptions ?? {};
        const revision = requireRevision(optRevision ?? (await currentRevision(http, c, id)), id);
        const res = await http.request(c, {
          method: 'POST',
          path: `bookings/v2/bookings/${enc(id)}/cancel`,
          body: { revision, ...rest },
        });
        return toBooking(res?.booking);
      }
      return unsupported(
        'wix',
        'updateBooking without a range (Wix supports reschedule or cancel, not arbitrary field edits)',
      );
    },

    async cancelBooking(id, options) {
      const c = await http.resolve();
      // `revision` is REQUIRED on cancel. `CancelOptions` has no field to carry
      // one, so it is always read back first, and if it can't be resolved we
      // fail here rather than sending a request Wix is certain to reject.
      // (`updateBooking({ status: 'cancelled' })` accepts one via providerOptions.)
      const revision = requireRevision(await currentRevision(http, c, id), id);
      // Wix only delivers `message` when `notifyParticipants` is true.
      const participantNotification = {
        ...(options?.notify !== undefined ? { notifyParticipants: options.notify } : {}),
        ...(options?.reason ? { message: options.reason } : {}),
      };
      await http.request(c, {
        method: 'POST',
        path: `bookings/v2/bookings/${enc(id)}/cancel`,
        body: {
          revision,
          ...(Object.keys(participantNotification).length ? { participantNotification } : {}),
        },
        parse: 'none',
      });
    },

    async listBookings(query) {
      assertValidRange(query.range, 'wix');
      const c = await http.resolve();
      const status = wixStatusFilter(query.status);
      // Reader V2's only list method is Query Extended Bookings. Every field used
      // here is documented as filterable in "Extended Bookings: Supported Filters
      // and Sorting": the `startDate` date window (with $gte/$lte), `status`,
      // `contactDetails.contactId`, and the staff/resource path
      // `bookedEntity.item.slot.resource.id` (a bare value is an $eq filter).
      const { raw, next } = await queryExtendedBookings(
        http,
        c,
        {
          // "When using filters for dates, you must use UTC time."
          startDate: { $gte: toUtc(query.range.start), $lte: toUtc(query.range.end) },
          ...(status !== undefined ? { status } : {}),
          ...(query.customerId ? { 'contactDetails.contactId': query.customerId } : {}),
          ...(query.staffId ? { 'bookedEntity.item.slot.resource.id': query.staffId } : {}),
        },
        {
          // Documented max is 100; clamp rather than let an upstream 400 through.
          limit: Math.min(query.limit ?? 50, 100),
          ...(query.pageToken ? { cursor: query.pageToken } : {}),
        },
      );
      // `$lte` is inclusive but the canonical range is half-open: a booking
      // starting exactly at `range.end` belongs to the next window, not to both.
      const bookings = bookingsWithinRange(raw.map(toBooking), query.range);
      return { bookings, ...(next !== undefined ? { nextPageToken: next } : {}) };
    },

    async searchAvailability(query): Promise<AvailabilitySlot[]> {
      assertValidRange(query.range, 'wix');
      // `serviceId` is required unless the request pages by cursor (which this
      // adapter never does), so demand it here rather than take the 400.
      const serviceId = requireService(query.serviceId);
      // Time Slots V2 works in LOCAL time: it takes `fromLocalDate`/`toLocalDate`
      // (no offset) plus an IANA `timeZone`, and returns `localStartDate`/
      // `localEndDate` (also offset-less). Convert those back to canonical instants
      // using the same zone, so a query without a timezone can't produce ambiguous
      // times.
      const tz = query.range.timezone;
      if (!tz) {
        throw new UnibookingError({
          provider: 'wix',
          code: 'INVALID_INPUT',
          message:
            'Wix availability (Time Slots V2) is local-time: pass range.timezone (an IANA zone)',
        });
      }
      const c = await http.resolve();
      // List Availability Time Slots covers appointment-based services only:
      // class and course sessions come from List Event Time Slots instead.
      const res = await http.request(c, {
        method: 'POST',
        path: '_api/service-availability/v2/time-slots',
        body: {
          serviceId,
          fromLocalDate: toLocalWallClock(query.range.start, tz),
          toLocalDate: toLocalWallClock(query.range.end, tz),
          timeZone: tz,
          // The default returns bookable AND un-bookable slots; availability
          // means the bookable ones.
          bookable: true,
          // `availableResources` comes back empty unless the request asks for
          // resources, either this staff filter or a caller-supplied
          // `includeResourceTypeIds` (passed through providerOptions below).
          ...(query.staffId ? { resourceTypes: [{ resourceIds: [query.staffId] }] } : {}),
          ...query.providerOptions,
        },
      });
      const slots = asArray(res?.timeSlots, 'wix', 'timeSlots');
      const toInstant = (local: unknown): string | undefined =>
        typeof local === 'string' && local
          ? localToInstant(local, tz, (ms) => formatWithOffset(ms, 0))
          : undefined;
      return slots.flatMap((s: any): AvailabilitySlot[] => {
        // A TimeSlot carries only localStartDate/localEndDate, there is no
        // offset-bearing pair and no duration to derive an end from.
        const start = toInstant(s.localStartDate);
        const end = toInstant(s.localEndDate);
        if (start === undefined || end === undefined) return [];
        const staffId = s.availableResources?.[0]?.resources?.[0]?.id ?? query.staffId;
        return [{ start, end, ...(staffId ? { staffId: String(staffId) } : {}), raw: s }];
      });
    },

    customers: {
      findOrCreate: async (customer) => {
        const c = await http.resolve();
        return findOrCreateContact(http, c, customer);
      },

      // Query Contacts pages by offset (<= 1000 per page); the token is the
      // next offset. Email/phone are Wix filters, so they span every page.
      list: async (query) => {
        const c = await http.resolve();
        const offset = query?.pageToken ? Number(query.pageToken) : 0;
        if (!Number.isInteger(offset) || offset < 0) {
          throw new UnibookingError({
            provider: 'wix',
            code: 'INVALID_INPUT',
            message: 'pageToken must be an offset from a previous list',
          });
        }
        const limit = Math.min(query?.limit ?? 100, 1000);
        const filter = {
          ...(query?.email ? { 'info.emails.email': query.email } : {}),
          ...(query?.phone ? { 'info.phones.phone': query.phone } : {}),
        };
        const res = await http.request(c, {
          method: 'POST',
          path: 'contacts/v4/contacts/query',
          body: {
            query: {
              ...(Object.keys(filter).length ? { filter } : {}),
              paging: { limit, offset },
            },
          },
        });
        const customers = asArray(res?.contacts ?? [], 'wix', 'contacts').map(toCustomerRecord);
        const total = Number(res?.pagingMetadata?.total);
        const next = offset + customers.length;
        const more = Number.isFinite(total) ? next < total : customers.length === limit;
        return { customers, ...(more && customers.length ? { nextPageToken: String(next) } : {}) };
      },

      get: async (id) => {
        const c = await http.resolve();
        const res = await http.request(c, { path: `contacts/v4/contacts/${enc(id)}` });
        return toCustomerRecord(res?.contact);
      },

      create: async (input) => {
        if (!input.name?.trim() && !input.email && !input.phone) {
          throw new UnibookingError({
            provider: 'wix',
            code: 'INVALID_INPUT',
            message: 'A customer needs at least a name, email or phone',
          });
        }
        const c = await http.resolve();
        const res = await http.request(c, {
          method: 'POST',
          path: 'contacts/v4/contacts',
          body: { info: contactInfo(input), ...input.providerOptions },
        });
        return toCustomerRecord(res?.contact);
      },

      // Update needs the current `revision` (a stale one is refused with 409)
      // and replaces `info`, so read the contact and merge onto its info.
      update: async (id, input) => {
        const c = await http.resolve();
        const path = `contacts/v4/contacts/${enc(id)}`;
        const current = asRecord((await http.request(c, { path }))?.contact, 'wix', 'contact');
        const res = await http.request(c, {
          method: 'PATCH',
          path,
          body: {
            revision: current.revision,
            info: contactInfo(input, current.info ?? {}),
            ...input.providerOptions,
          },
        });
        return toCustomerRecord(res?.contact);
      },

      // Wix refuses (428) a contact that is a site member or has a billing
      // subscription; that surfaces as the provider's error, not a silent no-op.
      delete: async (id) => {
        const c = await http.resolve();
        await http.request(c, { method: 'DELETE', path: `contacts/v4/contacts/${enc(id)}` });
      },
    },
  }),
});
