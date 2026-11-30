'use client';

import {
  createRegistry,
  isRetryable,
  codeForStatus,
  isUnibookingError,
  UnibookingError,
} from 'unibooking';
import type { Capabilities, ProviderId } from 'unibooking';

/* ── Webhook verifiers (pure crypto: run client-side) ── */
import { verifySquareSignature } from 'unibooking/webhooks/square';
import { verifyAcuitySignature } from 'unibooking/webhooks/acuity';
import { verifyCalendlySignature } from 'unibooking/webhooks/calendly';
import { verifyGoogleChannelToken } from 'unibooking/webhooks/google';
import { verifyMindbodySignature } from 'unibooking/webhooks/mindbody';
import { graphValidationToken, verifyGraphClientState } from 'unibooking/webhooks/outlook';
import { verifyBoulevardSignature } from 'unibooking/webhooks/boulevard';
import { verifyVagaroToken } from 'unibooking/webhooks/vagaro';
import { verifyWixWebhook } from 'unibooking/webhooks/wix';
import { verifyBookeoSignature } from 'unibooking/webhooks/bookeo';

import { ADAPTERS, isDirect, isLocal } from './providers';
import { type Op } from './dispatch';
import { serializeError, type ActionResult, type Connection } from './result';
import { runDirect } from './transport-direct';
import { runProxy } from './transport-proxy';
import { runLocal } from './transport-local';
import { runSession } from './transport-session';
import { CAPABILITIES as SAMPLE_CAPABILITIES } from './sample/client';
import { SAMPLE_ID } from './sample/types';
import { assertSafeBaseUrl } from './environments';

export type { ActionResult, Connection } from './result';

/* ═══════════════════════════════════════════════════════════
   Transport picker: the one place that chooses direct vs proxy.
   This is also the ONE place both transports pass through, so it is where the
   base URL is validated for BOTH: the proxy route re-validates server-side
   (that check is the real security boundary and must stay), but the 7 direct
   providers never reach the server, without a check here, a pasted baseUrl
   would reach `makeClient` (and the visitor's live token with it) unguarded.
   ═══════════════════════════════════════════════════════════ */
async function run(
  provider: string,
  conn: Connection,
  op: Op,
  args: unknown,
): Promise<ActionResult> {
  // A local provider has no host, so there is nothing for assertSafeBaseUrl to
  // check -- and it must never reach the proxy allowlist either.
  if (isLocal(provider)) return runLocal(op, args);
  // Signed in via My Calendar (Google/Outlook only): the session transport
  // ignores creds/baseUrl entirely -- the sealed cookie supplies the token
  // server-side -- so this must be checked before the baseUrl guard below,
  // which exists only for the pasted-credential transports.
  if (conn.signedIn) return runSession(op, args);
  if (conn.baseUrl) {
    try {
      assertSafeBaseUrl(provider, conn.baseUrl);
    } catch (e) {
      return {
        ok: false,
        error: { code: 'INVALID_INPUT', message: e instanceof Error ? e.message : String(e) },
      };
    }
  }
  return isDirect(provider)
    ? runDirect(provider, op, conn, args)
    : runProxy(provider, op, conn, args);
}

/* ═══════════════════════════════════════════════════════════
   Pure operations, no network, run client-side for every provider.
   ═══════════════════════════════════════════════════════════ */
export async function getCapabilities(providerId: string): Promise<ActionResult> {
  // The sample client is deliberately not in ADAPTERS (it is not a library
  // adapter), so it needs its own branch here instead of the map lookup below.
  // Reads CAPABILITIES/SAMPLE_ID directly rather than constructing a whole
  // client just to read two static fields off it.
  if (isLocal(providerId)) {
    return { ok: true, data: { id: SAMPLE_ID, capabilities: SAMPLE_CAPABILITIES } };
  }
  if (!Object.hasOwn(ADAPTERS, providerId)) {
    return { ok: false, error: { message: `Unknown provider: ${providerId}` } };
  }
  const adapter = ADAPTERS[providerId];
  return { ok: true, data: { id: adapter.id, capabilities: adapter.capabilities } };
}

/** Capabilities for a provider, synchronously: tabs gate their UI on these
 *  before any call is made. Returns null for an unknown id. */
export function providerCapabilities(providerId: string): Capabilities | null {
  if (isLocal(providerId)) return SAMPLE_CAPABILITIES;
  if (!Object.hasOwn(ADAPTERS, providerId)) return null;
  return ADAPTERS[providerId].capabilities;
}

export async function demoRegistry(): Promise<ActionResult> {
  try {
    const registry = createRegistry(Object.values(ADAPTERS));
    const ids = registry.ids();
    const details = ids.map((id: ProviderId) => {
      const adapter = registry.get(id);
      return { id: adapter.id, capabilities: adapter.capabilities };
    });
    return {
      ok: true,
      data: {
        registeredProviders: ids,
        count: ids.length,
        details,
        hasSquare: registry.has('square'),
        tryGetNonExistent: registry.tryGet('nonexistent' as ProviderId) === undefined,
      },
    };
  } catch (e) {
    return serializeError(e);
  }
}

export async function demoErrorHelpers(): Promise<ActionResult> {
  return {
    ok: true,
    data: {
      codeForStatus: {
        '401 → ': codeForStatus(401),
        '403 → ': codeForStatus(403),
        '404 → ': codeForStatus(404),
        '409 → ': codeForStatus(409),
        '422 → ': codeForStatus(422),
        '429 → ': codeForStatus(429),
        '500 → ': codeForStatus(500),
        '503 → ': codeForStatus(503),
      },
      isRetryable: {
        AUTH: isRetryable('AUTH'),
        RATE_LIMIT: isRetryable('RATE_LIMIT'),
        UPSTREAM: isRetryable('UPSTREAM'),
        NETWORK: isRetryable('NETWORK'),
        TIMEOUT: isRetryable('TIMEOUT'),
        NOT_FOUND: isRetryable('NOT_FOUND'),
        CONFLICT: isRetryable('CONFLICT'),
        INVALID_INPUT: isRetryable('INVALID_INPUT'),
        UNSUPPORTED: isRetryable('UNSUPPORTED'),
      },
      isUnibookingError: {
        'new UnibookingError(...)': isUnibookingError(
          new UnibookingError({ provider: 'google', code: 'AUTH', message: 'test' }),
        ),
        'new Error(...)': isUnibookingError(new Error('plain error')),
        string: isUnibookingError('not an error'),
      },
    },
  };
}

export async function verifyWebhook(
  provider: string,
  fields: Record<string, string>,
): Promise<ActionResult> {
  try {
    let result: unknown;
    switch (provider) {
      case 'square':
        result = await verifySquareSignature({
          signatureKey: fields.signatureKey || '',
          notificationUrl: fields.notificationUrl || '',
          body: fields.body || '',
          signature: fields.signature || '',
        });
        break;
      case 'acuity':
        result = await verifyAcuitySignature({
          apiKey: fields.apiKey || '',
          body: fields.body || '',
          signature: fields.signature || '',
        });
        break;
      case 'calendly':
        result = await verifyCalendlySignature({
          signingKey: fields.signingKey || '',
          body: fields.body || '',
          signatureHeader: fields.signatureHeader || '',
        });
        break;
      case 'google':
        result = verifyGoogleChannelToken({
          expectedToken: fields.expectedToken || '',
          channelToken: fields.channelToken || '',
        });
        break;
      case 'mindbody':
        result = await verifyMindbodySignature({
          signatureKey: fields.signatureKey || '',
          body: fields.body || '',
          signature: fields.signature || '',
        });
        break;
      case 'outlook':
        if (fields.mode === 'validation') {
          result = graphValidationToken(fields.queryString || '');
        } else {
          let payload: unknown;
          try {
            payload = JSON.parse(fields.payload || '{}');
          } catch {
            payload = {};
          }
          result = verifyGraphClientState(payload, fields.expectedClientState || '');
        }
        break;
      case 'boulevard':
        result = await verifyBoulevardSignature({
          signingSecret: fields.signingSecret || '',
          salt: fields.salt || '',
          body: fields.body || '',
          signature: fields.signature || '',
        });
        break;
      case 'vagaro':
        result = verifyVagaroToken(fields.received || '', fields.expected || '');
        break;
      case 'bookeo':
        result = await verifyBookeoSignature({
          secretKey: fields.secretKey || '',
          timestamp: fields.timestamp || '',
          messageId: fields.messageId || '',
          webhookUrl: fields.webhookUrl || '',
          body: fields.body || '',
          signature: fields.signature || '',
        });
        break;
      case 'wix':
        result = await verifyWixWebhook({
          jwt: fields.jwt || '',
          publicKey: fields.publicKey || '',
        });
        break;
      default:
        return { ok: false, error: { message: `Unknown webhook provider: ${provider}` } };
    }
    return { ok: true, data: { provider, verified: result } };
  } catch (e) {
    return serializeError(e);
  }
}

/** Any dispatch op with raw args, over the same transport choice as every
 *  typed call below. For flows that talk to two providers at once (Calendar
 *  Sync reads a booking platform and writes a calendar). */
export function callOp(
  providerId: string,
  conn: Connection,
  op: Op,
  args: Record<string, unknown>,
): Promise<ActionResult> {
  return run(providerId, conn, op, args);
}

/* ═══════════════════════════════════════════════════════════
   Client-requiring operations: same signatures the page already
   used, so call sites are unchanged. Each picks its transport.
   ═══════════════════════════════════════════════════════════ */
export function callCreateBooking(
  providerId: string,
  conn: Connection,
  input: {
    title: string;
    start: string;
    end: string;
    serviceId?: string;
    staffId?: string;
    customerName?: string;
    customerEmail?: string;
    customerPhone?: string;
    idempotencyKey?: string;
    /** Provider-specific fields, e.g. `{ admin: true }` for Acuity. */
    providerOptions?: Record<string, unknown>;
  },
): Promise<ActionResult> {
  return run(providerId, conn, 'createBooking', input);
}

export function callGetBooking(
  providerId: string,
  conn: Connection,
  bookingId: string,
): Promise<ActionResult> {
  return run(providerId, conn, 'getBooking', { bookingId });
}

export function callUpdateBooking(
  providerId: string,
  conn: Connection,
  bookingId: string,
  input: {
    title?: string;
    start?: string;
    end?: string;
    staffId?: string;
    serviceId?: string;
    /** On calendars: confirmed | pending | cancelled, via setEventStatus. */
    status?: string;
  },
): Promise<ActionResult> {
  return run(providerId, conn, 'updateBooking', { bookingId, input });
}

export function callCancelBooking(
  providerId: string,
  conn: Connection,
  bookingId: string,
  reason?: string,
): Promise<ActionResult> {
  return run(providerId, conn, 'cancelBooking', { bookingId, reason });
}

/** Calendar providers only: keep the event, marked cancelled. See cancel-event.ts. */
export function callMarkCancelled(
  providerId: string,
  conn: Connection,
  bookingId: string,
  reason?: string,
): Promise<ActionResult> {
  return run(providerId, conn, 'markCancelled', { bookingId, reason });
}

export function callListBookings(
  providerId: string,
  conn: Connection,
  query: { start: string; end: string; limit?: number; pageToken?: string },
): Promise<ActionResult> {
  return run(providerId, conn, 'listBookings', query);
}

export function callSearchAvailability(
  providerId: string,
  conn: Connection,
  query: {
    start: string;
    end: string;
    timezone?: string;
    serviceId?: string;
    staffId?: string;
    /** Required by Google, whose freeBusy returns busy intervals that have to
     *  be sized into slots. Harmless elsewhere. */
    durationMinutes?: number;
  },
): Promise<ActionResult> {
  return run(providerId, conn, 'searchAvailability', query);
}

export function callCheckConnection(providerId: string, conn: Connection): Promise<ActionResult> {
  return run(providerId, conn, 'checkConnection', {});
}

export function callListCategories(providerId: string, conn: Connection): Promise<ActionResult> {
  return run(providerId, conn, 'listCategories', {});
}

export function callGetBusinessHours(providerId: string, conn: Connection): Promise<ActionResult> {
  return run(providerId, conn, 'getBusinessHours', {});
}

export function callListCalendars(providerId: string, conn: Connection): Promise<ActionResult> {
  return run(providerId, conn, 'listCalendars', {});
}

export function callListClasses(
  providerId: string,
  conn: Connection,
  query: {
    start?: string;
    end?: string;
    staffId?: string;
    serviceId?: string;
    limit?: number;
  } = {},
): Promise<ActionResult> {
  return run(providerId, conn, 'listClasses', query);
}

export function callEnrollInClass(
  providerId: string,
  conn: Connection,
  args: {
    classId: string;
    customerId?: string;
    customerName?: string;
    customerEmail?: string;
    customerPhone?: string;
    allowWaitlist?: boolean;
    notes?: string;
  },
): Promise<ActionResult> {
  return run(providerId, conn, 'enrollInClass', args);
}

export function callListServices(
  providerId: string,
  conn: Connection,
  query: { limit?: number; pageToken?: string; staffId?: string; categoryId?: string } = {},
): Promise<ActionResult> {
  return run(providerId, conn, 'listServices', query);
}

export function callListStaff(
  providerId: string,
  conn: Connection,
  query: { limit?: number; pageToken?: string; serviceId?: string } = {},
): Promise<ActionResult> {
  return run(providerId, conn, 'listStaff', query);
}

/* ── Staff & services writes. `fields` are the form's raw values; dispatch.ts
   turns them into the library's inputs, so both transports agree. ── */
export type CatalogFields = Record<string, string | boolean | undefined>;

export function callGetService(p: string, conn: Connection, id: string): Promise<ActionResult> {
  return run(p, conn, 'getService', { id });
}
export function callGetStaff(p: string, conn: Connection, id: string): Promise<ActionResult> {
  return run(p, conn, 'getStaff', { id });
}
export function callCreateService(
  p: string,
  conn: Connection,
  fields: CatalogFields,
): Promise<ActionResult> {
  return run(p, conn, 'createService', fields);
}
export function callUpdateService(
  p: string,
  conn: Connection,
  id: string,
  fields: CatalogFields,
): Promise<ActionResult> {
  return run(p, conn, 'updateService', { ...fields, id });
}
export function callDeleteService(p: string, conn: Connection, id: string): Promise<ActionResult> {
  return run(p, conn, 'deleteService', { id });
}
export function callCreateStaff(
  p: string,
  conn: Connection,
  fields: CatalogFields,
): Promise<ActionResult> {
  return run(p, conn, 'createStaff', fields);
}
export function callUpdateStaff(
  p: string,
  conn: Connection,
  id: string,
  fields: CatalogFields,
): Promise<ActionResult> {
  return run(p, conn, 'updateStaff', { ...fields, id });
}
export function callDeleteStaff(p: string, conn: Connection, id: string): Promise<ActionResult> {
  return run(p, conn, 'deleteStaff', { id });
}
export function callAssignStaff(
  p: string,
  conn: Connection,
  serviceId: string,
  staffId: string,
): Promise<ActionResult> {
  return run(p, conn, 'assignStaff', { serviceId, staffId });
}
export function callUnassignStaff(
  p: string,
  conn: Connection,
  serviceId: string,
  staffId: string,
): Promise<ActionResult> {
  return run(p, conn, 'unassignStaff', { serviceId, staffId });
}

/* ── Client records ── */
export function callListCustomers(
  p: string,
  conn: Connection,
  query: { limit?: number; pageToken?: string; email?: string; phone?: string } = {},
): Promise<ActionResult> {
  return run(p, conn, 'listCustomers', query);
}
export function callGetCustomer(p: string, conn: Connection, id: string): Promise<ActionResult> {
  return run(p, conn, 'getCustomer', { id });
}
export function callCreateCustomer(
  p: string,
  conn: Connection,
  fields: CatalogFields,
): Promise<ActionResult> {
  return run(p, conn, 'createCustomer', fields);
}
export function callUpdateCustomer(
  p: string,
  conn: Connection,
  id: string,
  fields: CatalogFields,
): Promise<ActionResult> {
  return run(p, conn, 'updateCustomer', { ...fields, id });
}
export function callDeleteCustomer(p: string, conn: Connection, id: string): Promise<ActionResult> {
  return run(p, conn, 'deleteCustomer', { id });
}

export function callFindOrCreateCustomer(
  providerId: string,
  conn: Connection,
  customer: { name?: string; email?: string; phone?: string },
): Promise<ActionResult> {
  return run(providerId, conn, 'findOrCreate', customer);
}

export function demoWithRetry(
  providerId: string,
  conn: Connection,
  query: { start: string; end: string },
): Promise<ActionResult> {
  return run(providerId, conn, 'withRetryList', query);
}

export function demoCollectAll(
  providerId: string,
  conn: Connection,
  query: { start: string; end: string },
): Promise<ActionResult> {
  return run(providerId, conn, 'collectAll', query);
}

export function demoListAll(
  providerId: string,
  conn: Connection,
  query: { start: string; end: string },
): Promise<ActionResult> {
  return run(providerId, conn, 'listAll', query);
}
