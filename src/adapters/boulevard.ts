import type { Booking, BookingStatus, Customer, CustomerRecord, Service, Staff } from '../types';
import {
  asArray,
  asRecord,
  basicAuth,
  defineAdapter,
  probeConnection,
  reqString,
  unsupported,
} from '../adapter-kit';
import type { HttpContext } from '../http';
import { UnibookingError, type ErrorCode } from '../errors';
import { assertValidRange, parseOffsetMinutes, wallClockIn } from '../time';
import { base64ToBytes, hmacSha256BytesBase64 } from '../crypto';

/**
 * Boulevard (joinblvd.com): Admin GraphQL API (`/api/2020-01/admin`). Gated to
 * Enterprise-tier merchants. Auth is a per-request HMAC token wrapped in Basic:
 *   payload = "blvd-admin-v1" + businessId + unixSeconds
 *   mac     = base64( HMAC-SHA256( base64Decode(apiSecret), payload ) )
 *   token   = mac + payload
 *   header  = Authorization: Basic base64(apiKey + ":" + token)
 * The async HMAC is why the kit's `AuthFn` is awaitable.
 *
 * Point `options.baseUrl` at `https://sandbox.joinblvd.com/api/2020-01/` to work
 * against the sandbox tenant.
 *
 * Three things shape this adapter:
 *  - **`locationId` is required** on the `appointments` query, so it lives in
 *    credentials rather than being guessed per call.
 *  - **Filtering goes through a `QueryString` DSL**, not typed arguments. Only
 *    `id`, `startAt`, `createdAt`, `cancelled` and `staffId` are filterable:
 *    notably there is no `endAt`, so a range is expressed on `startAt` alone.
 *  - **Booking is a multi-step mutation chain**, not one call:
 *    `bookingCreate` → `bookingAddService` → `bookingComplete`. Only
 *    `bookingComplete` yields a real `Appointment`.
 *
 * Reads are UTC (`DateTime`); booking-flow writes are `NaiveDateTime`: local
 * wall-clock with no offset, resolved against the location's zone. Sending a
 * `Z`-suffixed instant to a `NaiveDateTime` field would be read as local time and
 * silently shift the booking, so outgoing instants are converted to the
 * location's wall clock first (see `timezone` below).
 */
export type BoulevardCredentials = {
  businessId: string;
  /** Required by the `appointments` query and the booking flow. */
  locationId: string;
  apiKey: string;
  apiSecret: string;
  /** The location's IANA zone (e.g. `America/Los_Angeles`). Booking writes and
   *  reschedule searches speak the location's wall clock, so every outgoing
   *  instant is converted into this zone (DST-correct) before it is sent.
   *  Optional: when absent, the adapter reads the location's own `tz` once per
   *  call that needs it (one extra GraphQL request), and setting it skips that
   *  lookup. Only if neither is available is the caller's own offset used as
   *  the location's wall clock. */
  timezone?: string;
};

const BASE = 'https://dashboard.boulevard.io/api/2020-01/';

// --- GraphQL documents -----------------------------------------------------

const APPOINTMENT_FIELDS = `
  id startAt endAt state cancelled createdAt notes duration
  cancellation { reason cancelledAt }
  client { id name email mobilePhone }
  appointmentServices { id serviceId staffId service { id name } staff { id name } }
`;

const GET_APPOINTMENT = `query GetAppointment($id: ID!) {
  appointment(id: $id) { ${APPOINTMENT_FIELDS} }
}`;

const LIST_APPOINTMENTS = `query ListAppointments($locationId: ID!, $query: QueryString, $clientId: ID, $first: Int, $after: String) {
  appointments(locationId: $locationId, query: $query, clientId: $clientId, first: $first, after: $after) {
    edges { node { ${APPOINTMENT_FIELDS} } }
    pageInfo { endCursor hasNextPage }
  }
}`;

// Selections are kept to what the mapper actually reads: an unread field is a
// claim about the schema nobody verifies.
const BOOKING_CREATE = `mutation BookingCreate($input: BookingCreateInput!) {
  bookingCreate(input: $input) {
    booking { id bookingClients { id } errors { code message } }
  }
}`;

const BOOKING_ADD_SERVICE = `mutation BookingAddService($input: BookingAddServiceInput!) {
  bookingAddService(input: $input) {
    bookingService { id }
  }
}`;

const BOOKING_COMPLETE = `mutation BookingComplete($input: BookingCompleteInput!) {
  bookingComplete(input: $input) {
    bookingAppointments { appointment { ${APPOINTMENT_FIELDS} } }
  }
}`;

// The schema types the field as ONE `AppointmentRescheduleAvailableTimesPayload`
// (every published version: 2020-01, 2026-06, unstable). The reader below also
// accepts a list of payloads, the shape this adapter used to assume.
const RESCHEDULE_AVAILABLE_TIMES = `mutation RescheduleTimes($input: AppointmentRescheduleAvailableTimesInput!) {
  appointmentRescheduleAvailableTimes(input: $input) {
    availableTimes { bookableTimeId startTime }
  }
}`;

const APPOINTMENT_RESCHEDULE = `mutation AppointmentReschedule($input: AppointmentRescheduleInput!) {
  appointmentReschedule(input: $input) { appointment { ${APPOINTMENT_FIELDS} } }
}`;

const UPDATE_APPOINTMENT = `mutation UpdateAppointment($input: UpdateAppointmentInput!) {
  updateAppointment(input: $input) { appointment { ${APPOINTMENT_FIELDS} } }
}`;

const CANCEL_APPOINTMENT = `mutation CancelAppointment($input: CancelAppointmentInput!) {
  cancelAppointment(input: $input) { appointment { id state cancelled } }
}`;

/** `query` is the QueryString DSL; the clients connection documents
 *  `mobilePhone` as one of its filterable fields. */
const FIND_CLIENTS = `query FindClients($emails: [String!], $query: QueryString) {
  clients(first: 1, emails: $emails, query: $query) { edges { node { id } } }
}`;

const GET_CLIENT = `query GetClient($id: ID!) {
  client(id: $id) { id firstName lastName email mobilePhone }
}`;

/** `Location.tz` is `Tz!`: the IANA zone NaiveDateTime writes are read in. */
const LOCATION_TZ = `query LocationTz($id: ID!) {
  location(id: $id) { tz }
}`;

/** Only the fields createClient itself takes, so the query asks for nothing
 *  the schema might not have. */
const LIST_CLIENTS = `query ListClients($first: Int!, $after: String, $emails: [String!]) {
  clients(first: $first, after: $after, emails: $emails) {
    edges { node { id firstName lastName email mobilePhone } }
    pageInfo { endCursor hasNextPage }
  }
}`;

const CREATE_CLIENT = `mutation CreateClient($input: CreateClientInput!) {
  createClient(input: $input) { client { id } }
}`;

// --- helpers ---------------------------------------------------------------

/** Documented cancellation reasons. Anything else is rejected client-side rather
 *  than sent as free text, which the enum would reject upstream. */
const CANCELLATION_REASONS = new Set([
  'BLVD_CANCELLED',
  'CLIENT_CANCEL',
  'CLIENT_LATE_CANCEL',
  'MERGED',
  'MISTAKE',
  'NO_SHOW',
  'OFFBOARDED',
  'STAFF_CANCEL',
  'VOIDED',
]);

/** `AppointmentStateInput` excludes CANCELLED and FINAL: cancel goes through
 *  `cancelAppointment`, and FINAL is not settable. */
const SETTABLE_STATES = new Set(['ACTIVE', 'ARRIVED', 'BOOKED', 'CONFIRMED']);

function mapStatus(state: unknown, cancellationReason: unknown): BookingStatus {
  switch (String(state).toUpperCase()) {
    case 'ACTIVE':
    case 'BOOKED':
    case 'CONFIRMED':
    case 'ARRIVED':
      return 'confirmed';
    case 'FINAL':
      return 'completed';
    case 'CANCELLED':
      // NO_SHOW is a cancellation *reason*, not a state: it is the only way a
      // no-show is representable.
      return String(cancellationReason).toUpperCase() === 'NO_SHOW' ? 'no_show' : 'cancelled';
    default:
      return 'unknown';
  }
}

/** Boulevard's `NaiveDateTime` form: the instant's wall clock in the location's
 *  `zone`, offset dropped. With no zone known, the wall clock as written in the
 *  caller's own offset (correct only when that is the location's offset). */
function toNaiveDateTime(iso: string, zone: string | undefined): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) {
    throw new UnibookingError({
      provider: 'boulevard',
      code: 'INVALID_INPUT',
      message: `not a parseable timestamp: ${iso}`,
    });
  }
  if (zone !== undefined) {
    const local = wallClockIn(iso, zone);
    if (local === undefined) {
      throw new UnibookingError({
        provider: 'boulevard',
        code: 'INVALID_INPUT',
        message: `unknown location time zone: ${zone}`,
      });
    }
    return local;
  }
  const offset = parseOffsetMinutes(iso) ?? 0;
  return new Date(ms + offset * 60_000).toISOString().slice(0, 19);
}

/** `yyyy-mm-dd` of the same wall clock. */
function toDate(iso: string, zone: string | undefined): string {
  return toNaiveDateTime(iso, zone).slice(0, 10);
}

/** QueryString is a text DSL: apostrophes inside values must be backslash-escaped. */
function q(value: string): string {
  return `'${value.replace(/'/g, "\\'")}'`;
}

function toCustomerRecord(n: any): CustomerRecord {
  const name = [n.firstName, n.lastName].filter(Boolean).join(' ');
  return {
    id: reqString(String(n.id ?? ''), 'boulevard', 'client.id'),
    ...(name ? { name } : {}),
    ...(n.email ? { email: String(n.email) } : {}),
    ...(n.mobilePhone ? { phone: String(n.mobilePhone) } : {}),
    raw: n,
  };
}

function customerOf(client: any): Customer | undefined {
  if (!client || typeof client !== 'object') return undefined;
  return {
    ...(client.id ? { id: String(client.id) } : {}),
    ...(client.name ? { name: String(client.name) } : {}),
    ...(client.email ? { email: String(client.email) } : {}),
    ...(client.mobilePhone ? { phone: String(client.mobilePhone) } : {}),
  };
}

function toBooking(raw: unknown): Booking {
  const a = asRecord(raw, 'boulevard', 'appointment');
  const start = a.startAt;
  const end = a.endAt;
  if (typeof start !== 'string' || typeof end !== 'string') {
    throw new UnibookingError({
      provider: 'boulevard',
      code: 'UPSTREAM',
      message: 'appointment is missing startAt/endAt',
    });
  }
  const svc = Array.isArray(a.appointmentServices) ? (a.appointmentServices[0] as any) : undefined;
  const customer = customerOf(a.client);
  const cancellation = a.cancellation as any;
  return {
    id: reqString(String(a.id ?? ''), 'boulevard', 'appointment.id'),
    provider: 'boulevard',
    title: svc?.service?.name ? String(svc.service.name) : 'Appointment',
    range: { start, end },
    ...(svc?.staffId ? { staffId: String(svc.staffId) } : {}),
    ...(svc?.serviceId ? { serviceId: String(svc.serviceId) } : {}),
    ...(customer ? { customer } : {}),
    status: mapStatus(a.state, cancellation?.reason),
    ...(typeof a.createdAt === 'string' ? { createdAt: a.createdAt } : {}),
    raw: a,
  };
}

/**
 * Classify a GraphQL error. Boulevard reports validation, not-found and
 * permission failures as HTTP 200 + `errors[]`, and UPSTREAM is retryable, so
 * blanket-mapping them there makes `withRetry` re-issue non-idempotent
 * mutations. Prefer the machine-readable `extensions.code`, fall back to a
 * conservative message match, and leave anything genuinely unrecognized (i.e.
 * possibly transient) on UPSTREAM.
 */
function gqlErrorCode(err: any): ErrorCode {
  const extension = String(err?.extensions?.code ?? '').toUpperCase();
  if (extension) {
    if (extension.includes('NOT_FOUND')) return 'NOT_FOUND';
    if (extension.includes('UNAUTHENTICATED')) return 'AUTH';
    if (
      extension.includes('FORBIDDEN') ||
      extension.includes('UNAUTHORIZED') ||
      extension.includes('PERMISSION')
    ) {
      return 'FORBIDDEN';
    }
    if (extension.includes('CONFLICT')) return 'CONFLICT';
    if (
      extension.includes('BAD_USER_INPUT') ||
      extension.includes('VALIDATION') ||
      extension.includes('INVALID') ||
      extension.includes('ARGUMENT')
    ) {
      return 'INVALID_INPUT';
    }
  }
  const message = String(err?.message ?? '').toLowerCase();
  if (/not found|does not exist|no such|couldn't find|could not find/.test(message))
    return 'NOT_FOUND';
  if (/unauthenticated|invalid credentials|not signed in/.test(message)) return 'AUTH';
  if (/forbidden|not authorized|unauthorized|not allowed|permission/.test(message))
    return 'FORBIDDEN';
  // Document-level GraphQL failures (unknown field, wrong type, missing
  // variable) will never succeed on a retry either.
  if (
    /invalid|must be|is required|can't be blank|cannot be blank|expected type|unknown (field|argument)|didn't provide/.test(
      message,
    )
  ) {
    return 'INVALID_INPUT';
  }
  return 'UPSTREAM';
}

/** POST a GraphQL document and return `data`, mapping a GraphQL `errors` array
 *  (which Boulevard returns with HTTP 200) to a UnibookingError. */
async function gql<T = any>(
  http: HttpContext<BoulevardCredentials>,
  c: BoulevardCredentials,
  query: string,
  variables: Record<string, unknown>,
): Promise<T> {
  const res = await http.request(c, { method: 'POST', path: 'admin', body: { query, variables } });
  const errors = (res as any)?.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    const first = errors[0];
    throw new UnibookingError({
      provider: 'boulevard',
      code: gqlErrorCode(first),
      message: first?.message ? String(first.message) : 'GraphQL error',
      ...(first?.extensions?.code ? { providerCode: String(first.extensions.code) } : {}),
    });
  }
  return (res as any)?.data as T;
}

/** The booking flow reports per-booking failures in a payload-level `errors`
 *  list rather than the GraphQL envelope, so a booking can come back "created"
 *  and unusable. Surface it before the chain proceeds to addService/complete. */
function assertNoBookingErrors(errors: unknown, ctx: string): void {
  const first = asArray(errors, 'boulevard', ctx)[0];
  if (!first) return;
  throw new UnibookingError({
    provider: 'boulevard',
    code: 'INVALID_INPUT',
    message: first.message ? String(first.message) : `${ctx} failed`,
    ...(first.code ? { providerCode: String(first.code) } : {}),
  });
}

/** Relay `first`/`after` for a canonical list query. */
function connectionPage(query: { limit?: number; pageToken?: string } | undefined): {
  first: number;
  after?: string;
} {
  return {
    first: Math.min(query?.limit ?? 100, 100),
    ...(query?.pageToken ? { after: query.pageToken } : {}),
  };
}

/** The cursor of the next page of a connection, or undefined on the last. */
function nextCursor(conn: any): string | undefined {
  const end = conn?.pageInfo?.endCursor;
  return conn?.pageInfo?.hasNextPage === true && typeof end === 'string' && end ? end : undefined;
}

function requireField(value: string | undefined, hint: string): string {
  if (!value) {
    throw new UnibookingError({
      provider: 'boulevard',
      code: 'INVALID_INPUT',
      message: `Boulevard requires ${hint}`,
    });
  }
  return value;
}

async function findOrCreateClient(
  http: HttpContext<BoulevardCredentials>,
  c: BoulevardCredentials,
  customer: Customer,
): Promise<string> {
  if (customer.id) return customer.id;
  const [first, ...rest] = (customer.name ?? '').trim().split(/\s+/).filter(Boolean);
  if (!first && !customer.email && !customer.phone) {
    throw new UnibookingError({
      provider: 'boulevard',
      code: 'INVALID_INPUT',
      message: 'Boulevard needs a name, email or phone to find or create a client',
    });
  }
  // `clients` takes `emails: [String!]`, not a scalar `email`. Without an
  // email, the phone is the identity: matching on it is what stops a
  // phone-only customer becoming a new client on every booking.
  const lookup = customer.email
    ? { emails: [customer.email] }
    : customer.phone
      ? { query: `mobilePhone = ${q(customer.phone)}` }
      : undefined;
  if (lookup) {
    const data = await gql(http, c, FIND_CLIENTS, lookup);
    const node = data?.clients?.edges?.filter(Boolean)?.[0]?.node;
    if (node?.id) return String(node.id);
  }
  // CreateClientInput's firstName and lastName are both nullable: send only
  // what the caller gave rather than writing a made-up surname into the
  // salon's client record.
  const data = await gql(http, c, CREATE_CLIENT, {
    input: {
      ...(first ? { firstName: first } : {}),
      ...(rest.length > 0 ? { lastName: rest.join(' ') } : {}),
      ...(customer.email ? { email: customer.email } : {}),
      ...(customer.phone ? { mobilePhone: customer.phone } : {}),
    },
  });
  return reqString(String(data?.createClient?.client?.id ?? ''), 'boulevard', 'client.id');
}

/** The location's zone: the credential's when given, else `Location.tz` (one
 *  GraphQL read; each method calls this at most once). Undefined when neither
 *  is available, including when the live schema rejects `tz` (see below). */
async function locationZone(
  http: HttpContext<BoulevardCredentials>,
  c: BoulevardCredentials,
): Promise<string | undefined> {
  if (c.timezone) return c.timezone;
  let data: any;
  try {
    data = await gql(http, c, LOCATION_TZ, { id: c.locationId });
  } catch (e) {
    // `Location.tz` is taken from the schema Boulevard's developer portal
    // embeds, not checked against a live account. If the live schema refuses
    // the document, book as before (the caller's own offset) instead of
    // failing every booking. Anything else (auth, permission, throttling, a
    // transport failure or 5xx) is still reported.
    if (rejectsQuery(e)) return undefined;
    throw e;
  }
  const tz = data?.location?.tz;
  return typeof tz === 'string' && tz ? tz : undefined;
}

/**
 * Whether the server refused the `location { tz }` document itself. A
 * validation error maps to INVALID_INPUT when the server tags it so (Apollo's
 * GRAPHQL_VALIDATION_FAILED, or an HTTP 400/422), but the plain wording
 * (graphql-js / Absinthe "Cannot query field", graphql-ruby "Field 'tz' doesn't
 * exist") falls through `gqlErrorCode` to UPSTREAM, so a GraphQL-level UPSTREAM
 * (HTTP 200, no status) that names the field counts too. An unrelated
 * GraphQL-level UPSTREAM may be transient and is not swallowed.
 */
function rejectsQuery(e: unknown): boolean {
  if (!(e instanceof UnibookingError)) return false;
  if (e.code === 'INVALID_INPUT') return true;
  return e.code === 'UPSTREAM' && e.httpStatus === undefined && /\btz\b/.test(e.message);
}

async function getAppointment(
  http: HttpContext<BoulevardCredentials>,
  c: BoulevardCredentials,
  id: string,
): Promise<Booking> {
  const data = await gql(http, c, GET_APPOINTMENT, { id });
  // A missing appointment is `data.appointment: null` under HTTP 200, without
  // this it surfaces as UPSTREAM "expected an object, got object".
  if (data?.appointment == null) {
    throw new UnibookingError({
      provider: 'boulevard',
      code: 'NOT_FOUND',
      message: `appointment ${id} not found`,
    });
  }
  return toBooking(data.appointment);
}

export const boulevard = defineAdapter<BoulevardCredentials>({
  id: 'boulevard',
  capabilities: {
    // Stateless slot search lives on the Client cart API, which uses different
    // credentials. The Admin API only exposes reschedule-scoped availability.
    availability: false,
    staff: true,
    services: true,
    webhooks: true,
    idempotency: false,
    customers: true,
    customerDirectory: true,
    customerWrite: false,
    customerDelete: false,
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
  auth: async (c) => {
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const payload = `blvd-admin-v1${c.businessId}${timestamp}`;
    const mac = await hmacSha256BytesBase64(base64ToBytes(c.apiSecret), payload);
    const token = `${mac}${payload}`;
    return { headers: { authorization: `Basic ${basicAuth(c.apiKey, token)}` } };
  },
  build: (http) => ({
    // Both catalogs are Relay connections, paged with first/after exactly like
    // `appointments` and `clients` above. Asking without `first` returned one
    // server-sized page and no way to reach the rest.
    async listServices(query) {
      const c = await http.resolve();
      const res = await gql(
        http,
        c,
        `query Services($locationId: ID!, $first: Int, $after: String) {
          services(locationId: $locationId, first: $first, after: $after) {
            edges { node { id name description defaultDuration } }
            pageInfo { endCursor hasNextPage }
          }
        }`,
        { locationId: c.locationId, ...connectionPage(query) },
      );
      const edges = asArray((res as any)?.services?.edges, 'boulevard', 'services.edges');
      const services = edges.map((edge: any): Service => {
        const s = asRecord(edge?.node, 'boulevard', 'service');
        const duration = Number(s.defaultDuration);
        return {
          id: reqString(String(s.id ?? ''), 'boulevard', 'service.id'),
          name: reqString(String(s.name ?? ''), 'boulevard', 'service.name'),
          ...(s.description ? { description: String(s.description) } : {}),
          ...(Number.isFinite(duration) && duration > 0 ? { durationMinutes: duration } : {}),
          active: true,
          raw: s,
        };
      });
      const next = nextCursor((res as any)?.services);
      return { services, ...(next ? { nextPageToken: next } : {}) };
    },

    async listStaff(query) {
      const c = await http.resolve();
      const res = await gql(
        http,
        c,
        `query Staff($locationId: ID!, $first: Int, $after: String) {
          staff(locationId: $locationId, first: $first, after: $after) {
            edges { node { id firstName lastName email mobilePhone } }
            pageInfo { endCursor hasNextPage }
          }
        }`,
        { locationId: c.locationId, ...connectionPage(query) },
      );
      const edges = asArray((res as any)?.staff?.edges, 'boulevard', 'staff.edges');
      const staff = edges.map((edge: any): Staff => {
        const s = asRecord(edge?.node, 'boulevard', 'staff');
        const name = [s.firstName, s.lastName].filter(Boolean).join(' ');
        return {
          id: reqString(String(s.id ?? ''), 'boulevard', 'staff.id'),
          name: reqString(name, 'boulevard', 'staff.name'),
          ...(s.email ? { email: String(s.email) } : {}),
          ...(s.mobilePhone ? { phone: String(s.mobilePhone) } : {}),
          active: true,
          raw: s,
        };
      });
      const next = nextCursor((res as any)?.staff);
      return { staff, ...(next ? { nextPageToken: next } : {}) };
    },

    async checkConnection() {
      const c = await http.resolve();
      return probeConnection('boulevard', async () => {
        // Deliberately reuses the `clients(first:)` field the adapter already
        // relies on elsewhere, rather than a business/viewer query invented for
        // the probe. An unknown field is a GraphQL schema error, which would
        // make checkConnection throw on EVERY call instead of reporting health.
        // Boulevard exposes no cheap identity query here, so no account is
        // surfaced: the credentials already name the business and location.
        const res = await gql(
          http,
          c,
          'query Probe { clients(first: 1) { edges { node { id } } } }',
          {},
        );
        return { account: { id: c.businessId }, raw: res };
      });
    },
    async createBooking(input) {
      assertValidRange(input.range, 'boulevard');
      const c = await http.resolve();
      const serviceId = requireField(input.serviceId, 'a serviceId to book');
      // `bookingComplete.bookWithStaffId` is non-null, so a staff-less booking
      // is not expressible through this flow.
      const staffId = requireField(
        input.staffId,
        'a staffId: bookingComplete requires bookWithStaffId',
      );
      // Resolved before any write, so an unusable zone fails the call before a
      // client record is created for it.
      const startTime = toNaiveDateTime(input.range.start, await locationZone(http, c));
      let clientId = input.customer?.id;
      if (
        clientId === undefined &&
        input.customer &&
        (input.customer.email || input.customer.phone)
      ) {
        clientId = await findOrCreateClient(http, c, input.customer);
      }
      requireField(clientId, 'a customer: bookingAddService needs a bookingClientId');

      // Step 1: open a pending booking. startTime is NaiveDateTime (location-local).
      const created = await gql(http, c, BOOKING_CREATE, {
        input: {
          locationId: c.locationId,
          clientId,
          startTime,
          ...input.providerOptions,
        },
      });
      const booking = created?.bookingCreate?.booking;
      assertNoBookingErrors(booking?.errors, 'bookingCreate');
      const bookingId = reqString(String(booking?.id ?? ''), 'boulevard', 'booking.id');
      // bookingAddService wants the BookingClient id, not the Client id.
      const bookingClientId = reqString(
        String(booking?.bookingClients?.[0]?.id ?? ''),
        'boulevard',
        'booking.bookingClients[0].id',
      );

      // Step 2: attach the service. No bookingService id back means nothing was
      // attached, and completing would commit an empty booking.
      const added = await gql(http, c, BOOKING_ADD_SERVICE, {
        input: { bookingId, bookingClientId, serviceId, staffId },
      });
      reqString(
        String(added?.bookingAddService?.bookingService?.id ?? ''),
        'boulevard',
        'bookingService.id',
      );

      // Step 3: commit. Only here does a real Appointment exist.
      const completed = await gql(http, c, BOOKING_COMPLETE, {
        input: {
          bookingId,
          bookWithStaffId: staffId,
          ...(input.notify !== undefined ? { notifyClient: input.notify } : {}),
        },
      });
      const appointment = completed?.bookingComplete?.bookingAppointments?.[0]?.appointment;
      return toBooking(appointment);
    },

    getBooking(id) {
      return http.resolve().then((c) => getAppointment(http, c, id));
    },

    async updateBooking(id, input) {
      const c = await http.resolve();

      // Reschedule and field edits are separate mutations, so validate the whole
      // patch up front: rejecting half-way would leave the appointment moved but
      // otherwise unchanged.
      if (input.status === 'cancelled') {
        return unsupported(
          'boulevard',
          "updateBooking({ status: 'cancelled' }): cancelAppointment requires an explicit " +
            'reason enum; use cancelBooking(id, { reason }) instead',
        );
      }

      if (input.staffId || input.serviceId) {
        return unsupported(
          'boulevard',
          'updateBooking of staff/service (UpdateAppointmentInput accepts only notes, state and customFields)',
        );
      }

      const state = input.status ? String(input.status).toUpperCase() : undefined;
      if (state !== undefined && !SETTABLE_STATES.has(state)) {
        throw new UnibookingError({
          provider: 'boulevard',
          code: 'INVALID_INPUT',
          message: `state ${state} is not settable; allowed: ${[...SETTABLE_STATES].join(', ')}`,
        });
      }
      if (input.range) assertValidRange(input.range, 'boulevard');

      let rescheduled: Booking | undefined;
      if (input.range) {
        // Reschedule is two-step: a bookableTimeId can only come from
        // appointmentRescheduleAvailableTimes: it is opaque and not constructible.
        // `date` is a location-local day. With the location's zone known it is
        // computed there and `tz` is left null, which the schema defines as
        // the location's zone: so the day searched is the right one whether
        // Boulevard reads `date` in `tz` or in the location's zone. Matches
        // are DateTimes and compared as instants, so `tz` changes nothing else.
        const zone = await locationZone(http, c);
        const times = await gql(http, c, RESCHEDULE_AVAILABLE_TIMES, {
          input: {
            appointmentId: id,
            date: toDate(input.range.start, zone),
            ...(zone === undefined && input.range.timezone ? { tz: input.range.timezone } : {}),
          },
        });
        const field = times?.appointmentRescheduleAvailableTimes;
        const payloads = Array.isArray(field) ? field : field == null ? [] : [field];
        const available = payloads.flatMap((payload: any) =>
          asArray(payload?.availableTimes, 'boulevard', 'availableTimes'),
        );
        const wanted = Date.parse(input.range.start);
        const match = available.find((t: any) => Date.parse(String(t?.startTime)) === wanted);
        if (!match) {
          throw new UnibookingError({
            provider: 'boulevard',
            code: 'CONFLICT',
            message: `no bookable reschedule slot at ${input.range.start}`,
          });
        }
        const data = await gql(http, c, APPOINTMENT_RESCHEDULE, {
          input: {
            appointmentId: id,
            bookableTimeId: String((match as any).bookableTimeId),
            // Non-null in the schema, so it must always be sent.
            sendNotification: input.notify ?? false,
            ...input.providerOptions,
          },
        });
        rescheduled = toBooking(data?.appointmentReschedule?.appointment);
        // `title`/`status` don't ride on AppointmentRescheduleInput; fall through
        // to updateAppointment rather than dropping them.
        if (input.title === undefined && state === undefined) return rescheduled;
      }

      const data = await gql(http, c, UPDATE_APPOINTMENT, {
        input: {
          id,
          // The field is `notes`, plural.
          ...(input.title !== undefined ? { notes: input.title } : {}),
          ...(state ? { state } : {}),
          // providerOptions already went to the reschedule input when there was one.
          ...(rescheduled ? {} : input.providerOptions),
        },
      });
      return toBooking(data?.updateAppointment?.appointment);
    },

    async cancelBooking(id, options) {
      const c = await http.resolve();
      // `reason` is a non-null enum: a free-text reason cannot be forwarded.
      const reason = options?.reason
        ? String(options.reason).toUpperCase().replace(/\s+/g, '_')
        : 'CLIENT_CANCEL';
      if (!CANCELLATION_REASONS.has(reason)) {
        throw new UnibookingError({
          provider: 'boulevard',
          code: 'INVALID_INPUT',
          message:
            `cancellation reason must be one of ${[...CANCELLATION_REASONS].join(', ')} ` +
            `(got ${JSON.stringify(options?.reason)})`,
        });
      }
      await gql(http, c, CANCEL_APPOINTMENT, {
        input: {
          id,
          reason,
          // The enum is lossy, but `notes` is free text: keep the caller's own
          // wording rather than discarding it.
          ...(options?.reason ? { notes: options.reason } : {}),
          ...(options?.notify !== undefined ? { notifyClient: options.notify } : {}),
        },
      });
    },

    async listBookings(query) {
      assertValidRange(query.range, 'boulevard');
      const c = await http.resolve();
      // Only id/startAt/createdAt/cancelled/staffId are filterable, and there is
      // no endAt, so the range is expressed on startAt alone.
      // `cancelled` is the only status-ish filter. It has to be sent BOTH ways:
      // without `cancelled = false` a confirmed-only query still returns
      // cancellations. no_show is a cancellation reason, so it lives on the
      // cancelled side too; every other status is post-filtered below.
      const cancelled =
        query.status === undefined
          ? undefined
          : query.status === 'cancelled' || query.status === 'no_show';
      const clauses = [
        `startAt >= ${q(query.range.start)}`,
        `startAt < ${q(query.range.end)}`,
        ...(query.staffId ? [`staffId = ${q(query.staffId)}`] : []),
        ...(cancelled !== undefined ? [`cancelled = ${cancelled}`] : []),
      ];
      const data = await gql(http, c, LIST_APPOINTMENTS, {
        locationId: c.locationId,
        query: clauses.join(' AND '),
        ...(query.customerId ? { clientId: query.customerId } : {}),
        first: query.limit ?? 50,
        ...(query.pageToken ? { after: query.pageToken } : {}),
      });
      const conn = data?.appointments ?? {};
      // edges and node are both nullable in the schema.
      const nodes = Array.isArray(conn.edges)
        ? conn.edges.map((e: any) => e?.node).filter(Boolean)
        : [];
      const bookings = nodes
        .map(toBooking)
        // `cancelled` can't express confirmed-vs-completed-vs-no_show, so narrow
        // the rest here rather than returning statuses the caller excluded.
        .filter((b: Booking) => query.status === undefined || b.status === query.status);
      const endCursor = conn.pageInfo?.endCursor;
      const hasNext = conn.pageInfo?.hasNextPage;
      return {
        bookings,
        ...(hasNext && typeof endCursor === 'string' ? { nextPageToken: endCursor } : {}),
      };
    },

    async searchAvailability() {
      // The Admin API has no stateless slot search; bookable-time queries live on
      // the Client cart API (different credentials). Reschedule-scoped
      // availability is reachable through updateBooking({ range }).
      return unsupported('boulevard', 'availability (requires the Boulevard Client cart API)');
    },

    customers: {
      findOrCreate: async (customer) => {
        const c = await http.resolve();
        return findOrCreateClient(http, c, customer);
      },

      // `client(id:)` is a direct lookup. defineAdapter's fallback walk of
      // `list` stops after a bounded number of pages, so it reported a real
      // client as NOT_FOUND at any business with more clients than that.
      get: async (id) => {
        const c = await http.resolve();
        const data = await gql(http, c, GET_CLIENT, { id });
        if (data?.client == null) {
          throw new UnibookingError({
            provider: 'boulevard',
            code: 'NOT_FOUND',
            message: `client ${id} not found`,
          });
        }
        return toCustomerRecord(data.client);
      },

      // The same `clients` connection findOrCreate searches; email is its own
      // filter, phone filters each page.
      list: async (query) => {
        const c = await http.resolve();
        const data = await gql(http, c, LIST_CLIENTS, {
          first: Math.min(query?.limit ?? 100, 100),
          ...(query?.pageToken ? { after: query.pageToken } : {}),
          ...(query?.email ? { emails: [query.email] } : {}),
        });
        const conn = data?.clients ?? {};
        let customers = asArray(conn.edges ?? [], 'boulevard', 'clients.edges')
          .map((e: any) => e?.node)
          .filter(Boolean)
          .map(toCustomerRecord);
        if (query?.phone) customers = customers.filter((x) => x.phone === query.phone);
        const end = conn.pageInfo?.endCursor;
        return {
          customers,
          ...(conn.pageInfo?.hasNextPage && typeof end === 'string' ? { nextPageToken: end } : {}),
        };
      },
    },
  }),
});
