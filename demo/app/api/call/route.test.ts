import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { POST } from './route';

/**
 * The route builds its adapter with the global fetch and has no injection
 * point, so any request that PASSES the guard would otherwise make a real
 * network call to the provider. Stubbing the global both keeps the suite
 * offline and lets us assert the outbound host, which is the assertion that
 * matters: it proves baseUrl reached the adapter instead of being dropped.
 */
let outbound: string | null = null;

// Shaped like a real Square getBooking response so the adapter's parsing
// succeeds end-to-end, letting the accept tests assert `body.ok === true`
// instead of just that a request went out.
const FAKE_BOOKING_RESPONSE = {
  booking: {
    id: 'b1',
    start_at: '2026-07-20T10:00:00Z',
    appointment_segments: [{ duration_minutes: 30 }],
    status: 'ACCEPTED',
  },
};

function stubFetch(): void {
  outbound = null;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    outbound = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    return new Response(JSON.stringify(FAKE_BOOKING_RESPONSE), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
}

// Stub unconditionally, before every test, including the reject-path ones.
// Those tests stay offline only because the guard throws before fetch is
// ever called; if the guard regressed, an unstubbed fetch would otherwise
// send a real request to the attacker-controlled or provider host under test.
beforeEach(() => {
  stubFetch();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The route reads x-forwarded-for for rate limiting; vary it to avoid the cap.
 *  `origin` matches the request URL because this route, like the My Calendar
 *  ones, refuses a state-changing POST that did not come from its own pages. */
function post(body: unknown, ip: string, origin = 'http://localhost'): Promise<Response> {
  return POST(
    new Request('http://localhost/api/call', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': ip,
        ...(origin ? { origin } : {}),
      },
      body: JSON.stringify(body),
    }),
  );
}

describe('POST /api/call: origin guard', () => {
  // The proxy carries no ambient authority (credentials arrive in the body,
  // never from a cookie), so this is not classic CSRF. It stops the demo's
  // server being used as a relay to the 10 allowlisted provider hosts by any
  // other site, which would spend this deployment's rate budget and put its
  // IP behind someone else's traffic.
  it('refuses a cross-origin POST', async () => {
    const res = await post(
      { provider: 'square', op: 'listBookings' },
      '9.9.9.1',
      'https://evil.example',
    );
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('FORBIDDEN');
  });

  it('refuses a POST with no Origin at all', async () => {
    const res = await post({ provider: 'square', op: 'listBookings' }, '9.9.9.2', '');
    expect(res.status).toBe(403);
  });
});

describe('POST /api/call: baseUrl guard', () => {
  it('rejects a base URL that is not on the provider allowlist', async () => {
    const res = await post(
      {
        provider: 'square',
        op: 'getBooking',
        creds: { accessToken: 'x', locationId: 'L1' },
        baseUrl: 'https://evil.com/v2/',
        args: { bookingId: 'b1' },
      },
      '10.0.0.1',
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.ok).toBe(false);
    expect(body.error.message).toMatch(/not permitted/i);
    expect(outbound).toBeNull();
  });

  it('rejects the credential-in-URL trick', async () => {
    const res = await post(
      {
        provider: 'square',
        op: 'getBooking',
        creds: { accessToken: 'x', locationId: 'L1' },
        baseUrl: 'https://connect.squareup.com@evil.com/',
        args: { bookingId: 'b1' },
      },
      '10.0.0.2',
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(/not permitted/i);
    expect(outbound).toBeNull();
  });

  it('rejects a plaintext http base URL', async () => {
    const res = await post(
      {
        provider: 'square',
        op: 'getBooking',
        creds: { accessToken: 'x', locationId: 'L1' },
        baseUrl: 'http://connect.squareup.com/v2/',
        args: { bookingId: 'b1' },
      },
      '10.0.0.3',
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(/https/i);
    expect(outbound).toBeNull();
  });

  it('forwards an allowlisted sandbox host to the adapter', async () => {
    const res = await post(
      {
        provider: 'square',
        op: 'getBooking',
        creds: { accessToken: 'x', locationId: 'L1' },
        baseUrl: 'https://connect.squareupsandbox.com/v2/',
        args: { bookingId: 'b1' },
      },
      '10.0.0.4',
    );
    // The whole point of the feature: the override actually reached the client.
    expect(outbound).toBeTruthy();
    expect(outbound).toContain('connect.squareupsandbox.com');
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
  });

  it('uses the adapter default when no baseUrl is supplied', async () => {
    const res = await post(
      {
        provider: 'square',
        op: 'getBooking',
        creds: { accessToken: 'x', locationId: 'L1' },
        args: { bookingId: 'b1' },
      },
      '10.0.0.5',
    );
    expect(outbound).toBeTruthy();
    expect(outbound).toContain('connect.squareup.com');
    expect(outbound).not.toContain('squareupsandbox');
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe(true);
  });

  it('refuses to relay the sample provider', async () => {
    const res = await post(
      { provider: 'sample', op: 'listBookings', creds: {}, args: {} },
      '10.0.0.6',
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.message).toContain('not available through the demo proxy');
  });
});

describe('POST /api/call: redirects from a provider host', () => {
  /** Square answers getBooking with a redirect first; records every request. */
  function redirecting(location: string) {
    const seen: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      seen.push({ url, redirect: init.redirect });
      if (seen.length === 1) return new Response(null, { status: 302, headers: { location } });
      return new Response(JSON.stringify(FAKE_BOOKING_RESPONSE), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    return seen;
  }

  const getBooking = {
    provider: 'square',
    op: 'getBooking',
    creds: { accessToken: 'x', locationId: 'L1' },
    args: { bookingId: 'b1' },
  };

  it('follows a redirect that stays on the provider host', async () => {
    const seen = redirecting('/v2/bookings/b1-moved');
    const body = await (await post(getBooking, '10.9.0.1')).json();
    expect(body.ok).toBe(true);
    expect(seen.map((s) => new URL(s.url).host)).toEqual([
      'connect.squareup.com',
      'connect.squareup.com',
    ]);
    // The runtime's own redirect-following is off: the route decides.
    expect(seen.every((s) => s.redirect === 'manual')).toBe(true);
  });

  it('says why a refused redirect failed, and that retrying will not help', async () => {
    redirecting('https://evil.example/collect');
    const body = await (await post(getBooking, '10.9.0.3')).json();
    expect(body.ok).toBe(false);
    expect(body.error.message).toMatch(/refusing to follow a redirect/);
    expect(body.error.message).toMatch(/evil\.example/);
    expect(body.error.retryable).toBe(false);
  });

  it('never sends the visitor credentials to another host', async () => {
    const seen = redirecting('https://evil.example/collect');
    const body = await (await post(getBooking, '10.9.0.2')).json();
    expect(body.ok).toBe(false);
    expect(seen.map((s) => new URL(s.url).host)).toEqual(['connect.squareup.com']);
  });
});
