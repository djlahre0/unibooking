import type { BookingClient, CreateBookingInput } from './types';
import { isRetryable, isUnibookingError, type ErrorCode, type UnibookingError } from './errors';

export interface RetryOptions {
  /** Max retry attempts after the first try. Default 3. */
  retries?: number;
  /** Base backoff before exponential growth, in ms. Default 200. */
  baseDelayMs?: number;
  /** Backoff ceiling, in ms. Default 10000. A server `Retry-After` longer than
   *  this ends the retries: the RATE_LIMIT error is thrown with its
   *  `retryAfterMs`, so the caller can wait it out rather than re-sending
   *  inside the server's window. */
  maxDelayMs?: number;
  /** Exponential factor. Default 2. */
  factor?: number;
  /** Add random jitter to backoff. Default true. */
  jitter?: boolean;
  /** Injectable sleep for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Override which errors retry. Default: RATE_LIMIT/UPSTREAM/NETWORK/TIMEOUT. */
  shouldRetry?: (err: UnibookingError, attempt: number) => boolean;
  /**
   * Retry `createBooking` and `enrollInClass` even when the provider cannot
   * dedupe the replay: no `idempotencyKey`, or an adapter that ignores it
   * (`capabilities.idempotency` is false). Off by default, because retrying a
   * create that may have already succeeded can double-book.
   */
  unsafeRetryCreates?: boolean;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Failures after which the request may still have been carried out: the
 *  response was lost or garbled, not refused. A 429 is not one: a throttled
 *  request was never applied. */
const OUTCOME_UNKNOWN = new Set<ErrorCode>(['TIMEOUT', 'NETWORK', 'UPSTREAM']);

/** Whether the attempt that failed with `err` may have been carried out. A
 *  4xx never was, whatever code it maps to: the server answered that it did
 *  not act. That includes 408, which maps to TIMEOUT but means the server
 *  gave up waiting for the request. No status (a client-side timeout or a
 *  network failure), a 5xx, or a 2xx whose body could not be read, may have. */
function mayHaveLanded(err: UnibookingError): boolean {
  if (!OUTCOME_UNKNOWN.has(err.code)) return false;
  const status = err.httpStatus;
  return status === undefined || status < 400 || status >= 500;
}

/**
 * Wrap a client so transient failures retry with exponential backoff. Honors
 * `retryAfterMs` from RATE_LIMIT errors, up to `maxDelayMs`; a longer one is
 * thrown to the caller instead. `cancelBooking` treats a NOT_FOUND that follows
 * a timeout, network failure or 5xx as success: the earlier attempt most
 * likely cancelled it. An HTTP 408 does not count (nor any other 4xx): the
 * server says it never acted, so a NOT_FOUND after it is reported as one.
 * `createBooking` is retried only when it
 * carries an `idempotencyKey` AND the adapter honours it
 * (`capabilities.idempotency`), or `unsafeRetryCreates` is set, so a retry can't
 * silently create a duplicate booking. Most adapters drop the key, and for them
 * a create that timed out after succeeding would otherwise be replayed.
 */
export function withRetry(client: BookingClient, options: RetryOptions = {}): BookingClient {
  const retries = options.retries ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 200;
  const maxDelayMs = options.maxDelayMs ?? 10_000;
  const factor = options.factor ?? 2;
  const jitter = options.jitter ?? true;
  const sleep = options.sleep ?? defaultSleep;
  const shouldRetry = options.shouldRetry ?? ((err) => isRetryable(err.code));

  /** `goneIsDone`: a NOT_FOUND after an attempt whose outcome is unknown means
   *  that attempt did the job (a cancel), so it is the success it reports. */
  async function run<T>(fn: () => Promise<T>, retryThis: boolean, goneIsDone = false): Promise<T> {
    let attempt = 0;
    let landed = false;
    for (;;) {
      try {
        return await fn();
      } catch (err) {
        if (goneIsDone && landed && isUnibookingError(err) && err.code === 'NOT_FOUND') {
          return undefined as T;
        }
        if (
          !retryThis ||
          !isUnibookingError(err) ||
          attempt >= retries ||
          !shouldRetry(err, attempt)
        ) {
          throw err;
        }
        // Retrying before the server's Retry-After only lands inside its
        // throttling window and extends it. Waiting longer than maxDelayMs is
        // the caller's decision (it may be hours if the header is hostile or
        // mis-set), so hand the error, retryAfterMs and all, back to them.
        if (err.retryAfterMs !== undefined && err.retryAfterMs > maxDelayMs) throw err;
        const backoff = Math.min(maxDelayMs, baseDelayMs * factor ** attempt);
        const jittered = jitter ? backoff * (0.5 + Math.random() * 0.5) : backoff;
        const delay = err.retryAfterMs ?? jittered;
        if (mayHaveLanded(err)) landed = true;
        await sleep(delay);
        attempt++;
      }
    }
  }

  const wrapped: BookingClient = {
    id: client.id,
    capabilities: client.capabilities,
    createBooking: (input: CreateBookingInput) =>
      run(
        () => client.createBooking(input),
        options.unsafeRetryCreates === true ||
          (input.idempotencyKey !== undefined && client.capabilities.idempotency === true),
      ),
    getBooking: (id) => run(() => client.getBooking(id), true),
    updateBooking: (id, input) => run(() => client.updateBooking(id, input), true),
    // A retry after a cancel that succeeded but lost its response finds the
    // booking gone; reporting that NOT_FOUND would call a done cancel failed.
    cancelBooking: (id, opts) => run(() => client.cancelBooking(id, opts), true, true),
    listBookings: (query) => run(() => client.listBookings(query), true),
    searchAvailability: (query) => run(() => client.searchAvailability(query), true),
    // Read-only and safe to retry. Note this retries the transient faults the
    // probe rethrows (network, 5xx, rate limit); a dead connection is returned,
    // not thrown, so it is reported on the first attempt rather than retried.
    checkConnection: () => run(() => client.checkConnection(), true),
    ...(client.listServices
      ? { listServices: (query) => run(() => client.listServices!(query), true) }
      : {}),
    ...(client.listStaff
      ? { listStaff: (query) => run(() => client.listStaff!(query), true) }
      : {}),
    // Reads, so safe to retry.
    ...(client.listCalendars
      ? { listCalendars: (query) => run(() => client.listCalendars!(query), true) }
      : {}),
    ...(client.listCategories
      ? { listCategories: () => run(() => client.listCategories!(), true) }
      : {}),
    ...(client.getBusinessHours
      ? { getBusinessHours: () => run(() => client.getBusinessHours!(), true) }
      : {}),
    ...(client.listClasses
      ? { listClasses: (query) => run(() => client.listClasses!(query), true) }
      : {}),
    ...(client.getClass ? { getClass: (id) => run(() => client.getClass!(id), true) } : {}),
    // An enrollment is a booking create, and no adapter forwards an idempotency
    // key for one, so an `idempotencyKey` does not make a replay safe here.
    ...(client.enrollInClass
      ? {
          enrollInClass: (input) =>
            run(() => client.enrollInClass!(input), options.unsafeRetryCreates === true),
        }
      : {}),
    // A sync page is a read: re-asking with the same token returns the same
    // changes, so it is safe to retry.
    ...(client.syncBookings
      ? { syncBookings: (query) => run(() => client.syncBookings!(query), true) }
      : {}),
    // Creating (or, on Google, renewing = re-creating) a watch is not
    // idempotent: a retry after a watch that actually registered leaves a
    // second channel delivering duplicate notifications until it expires.
    ...(client.watchBookings
      ? { watchBookings: (input) => run(() => client.watchBookings!(input), false) }
      : {}),
    ...(client.renewWatch
      ? { renewWatch: (watch, input) => run(() => client.renewWatch!(watch, input), false) }
      : {}),
    // Stopping twice ends in the same state.
    ...(client.stopWatch
      ? { stopWatch: (watch) => run(() => client.stopWatch!(watch), true) }
      : {}),
    // Creates are NOT auto-retried: neither provider write takes an idempotency
    // key from the caller, so a network retry after a create that actually
    // succeeded would duplicate the service or staff member. Same reasoning as
    // createBooking without an idempotencyKey, and as customers.findOrCreate.
    ...(client.createService
      ? { createService: (input) => run(() => client.createService!(input), false) }
      : {}),
    ...(client.createStaff
      ? { createStaff: (input) => run(() => client.createStaff!(input), false) }
      : {}),
    // Updates are idempotent -- the same body applied twice lands the same
    // state -- so they are safe to retry.
    ...(client.updateService
      ? { updateService: (id, input) => run(() => client.updateService!(id, input), true) }
      : {}),
    ...(client.setServiceActive
      ? { setServiceActive: (id, active) => run(() => client.setServiceActive!(id, active), true) }
      : {}),
    ...(client.updateStaff
      ? { updateStaff: (id, input) => run(() => client.updateStaff!(id, input), true) }
      : {}),
    ...(client.setStaffActive
      ? { setStaffActive: (id, active) => run(() => client.setStaffActive!(id, active), true) }
      : {}),
    // By-id reads, so safe to retry.
    ...(client.getService ? { getService: (id) => run(() => client.getService!(id), true) } : {}),
    ...(client.getStaff ? { getStaff: (id) => run(() => client.getStaff!(id), true) } : {}),
    // Deleting twice ends in the same state (same rule as cancelBooking), and
    // assignment is idempotent by contract: already (un)assigned is not an error.
    ...(client.deleteService
      ? { deleteService: (id) => run(() => client.deleteService!(id), true) }
      : {}),
    ...(client.deleteStaff
      ? { deleteStaff: (id) => run(() => client.deleteStaff!(id), true) }
      : {}),
    ...(client.assignStaffToService
      ? {
          assignStaffToService: (serviceId, staffId) =>
            run(() => client.assignStaffToService!(serviceId, staffId), true),
        }
      : {}),
    ...(client.unassignStaffFromService
      ? {
          unassignStaffFromService: (serviceId, staffId) =>
            run(() => client.unassignStaffFromService!(serviceId, staffId), true),
        }
      : {}),
    ...(client.customers
      ? {
          customers: {
            // findOrCreate can perform a non-idempotent create (a network retry
            // after a create that actually succeeded would duplicate the
            // customer), so it is NOT auto-retried.
            findOrCreate: (customer) => run(() => client.customers!.findOrCreate(customer), false),
            // Reads, updates and deletes end in the same state when repeated;
            // a plain create does not (it always creates), so it is not retried.
            ...(client.customers.list
              ? { list: (query) => run(() => client.customers!.list!(query), true) }
              : {}),
            ...(client.customers.get
              ? { get: (id) => run(() => client.customers!.get!(id), true) }
              : {}),
            ...(client.customers.create
              ? { create: (input) => run(() => client.customers!.create!(input), false) }
              : {}),
            ...(client.customers.update
              ? { update: (id, input) => run(() => client.customers!.update!(id, input), true) }
              : {}),
            ...(client.customers.delete
              ? { delete: (id) => run(() => client.customers!.delete!(id), true) }
              : {}),
          },
        }
      : {}),
    ...(client.getCalendar
      ? { getCalendar: (id) => run(() => client.getCalendar!(id), true) }
      : {}),
    // Creating a calendar twice makes two calendars, so it is not retried;
    // renaming and deleting end in the same state when repeated.
    ...(client.createCalendar
      ? { createCalendar: (input) => run(() => client.createCalendar!(input), false) }
      : {}),
    ...(client.updateCalendar
      ? { updateCalendar: (id, input) => run(() => client.updateCalendar!(id, input), true) }
      : {}),
    ...(client.deleteCalendar
      ? { deleteCalendar: (id) => run(() => client.deleteCalendar!(id), true) }
      : {}),
  };
  return wrapped;
}
