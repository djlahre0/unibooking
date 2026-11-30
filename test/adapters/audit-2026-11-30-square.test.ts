import { describe, expect, it } from 'vitest';
import { square } from '../../src/adapters/square';

const RANGE = { start: '2026-07-20T22:00:00Z', end: '2026-07-20T22:45:00Z' };

function booking(customerId: string) {
  return {
    id: 'B1',
    start_at: RANGE.start,
    status: 'ACCEPTED',
    customer_id: customerId,
    appointment_segments: [
      { duration_minutes: 45, team_member_id: 'tm1', service_variation_id: 'sv1' },
    ],
    version: 1,
  };
}

type Call = { method: string; path: string; body: any };

/** Answers each path's replies in order and records every request. */
function fakeSquare(routes: Record<string, unknown[]>) {
  const calls: Call[] = [];
  const fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const { pathname } = new URL(String(input));
    const method = init.method ?? 'GET';
    calls.push({
      method,
      path: pathname,
      body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    const next = routes[`${method} ${pathname}`]?.shift();
    if (next === undefined) throw new Error(`unexpected request: ${method} ${pathname}`);
    return new Response(JSON.stringify(next), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

describe('square: checkConnection', () => {
  it('reports a token that does not cover the configured location as not connected', async () => {
    // The token is valid for the merchant, but LOC1 is not one of its
    // locations: every booking call would fail, so the probe must not answer
    // "ok" under some other location's name.
    const { fetch } = fakeSquare({
      'GET /v2/locations': [{ locations: [{ id: 'OTHER', name: 'Brooklyn' }] }],
    });
    const status = await square(
      { accessToken: 't', locationId: 'LOC1' },
      { fetch },
    ).checkConnection();
    expect(status.ok).toBe(false);
    expect(status).toMatchObject({ reason: 'NOT_FOUND' });
    expect(status.message).toContain('LOC1');
    expect(status.account).toBeUndefined();
  });
});

describe('square: a name-only customer on a retried create', () => {
  const input = {
    title: 'Cut',
    range: RANGE,
    serviceId: 'sv1',
    staffId: 'tm1',
    customer: { name: 'Ann Lee' },
    providerOptions: { service_variation_version: 7 },
  };

  it('reuses the customer key when the caller supplied an idempotencyKey', async () => {
    // A retry replays the booking under the same key. If the customer were
    // created under a fresh random key each time, the retry would carry a
    // different customer_id and Square would refuse the reused booking key.
    const { fetch, calls } = fakeSquare({
      'POST /v2/customers': [{ customer: { id: 'C1' } }, { customer: { id: 'C1' } }],
      'POST /v2/bookings': [{ booking: booking('C1') }, { booking: booking('C1') }],
    });
    const client = square({ accessToken: 't', locationId: 'LOC1' }, { fetch });

    await client.createBooking({ ...input, idempotencyKey: 'attempt-1' });
    await client.createBooking({ ...input, idempotencyKey: 'attempt-1' });

    const keys = calls.filter((c) => c.path === '/v2/customers').map((c) => c.body.idempotency_key);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    // Never the booking's own key: the two creates are different resources.
    expect(keys[0]).not.toBe('attempt-1');
  });

  it('gives different idempotency keys different customer keys', async () => {
    const { fetch, calls } = fakeSquare({
      'POST /v2/customers': [{ customer: { id: 'C1' } }, { customer: { id: 'C2' } }],
      'POST /v2/bookings': [{ booking: booking('C1') }, { booking: booking('C2') }],
    });
    const client = square({ accessToken: 't', locationId: 'LOC1' }, { fetch });

    await client.createBooking({ ...input, idempotencyKey: 'attempt-1' });
    await client.createBooking({ ...input, idempotencyKey: 'attempt-2' });

    const keys = calls.filter((c) => c.path === '/v2/customers').map((c) => c.body.idempotency_key);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('still keeps two walk-ins of the same name apart when there is no idempotencyKey', async () => {
    const { fetch, calls } = fakeSquare({
      'POST /v2/customers': [{ customer: { id: 'C1' } }, { customer: { id: 'C2' } }],
      'POST /v2/bookings': [{ booking: booking('C1') }, { booking: booking('C2') }],
    });
    const client = square({ accessToken: 't', locationId: 'LOC1' }, { fetch });

    await client.createBooking(input);
    await client.createBooking(input);

    const keys = calls.filter((c) => c.path === '/v2/customers').map((c) => c.body.idempotency_key);
    expect(keys[0]).not.toBe(keys[1]);
  });
});
