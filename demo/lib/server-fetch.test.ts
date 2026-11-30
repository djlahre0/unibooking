import { describe, expect, it, vi } from 'vitest';
import { RedirectRefusedError, redirectGuardedFetch } from './server-fetch';

type Hop = { status: number; location?: string; body?: string };

/** A network that answers by URL and records every request it receives. */
function network(routes: Record<string, Hop>) {
  const seen: Array<{
    url: string;
    method: string;
    body: string | undefined;
    auth: string | null;
    redirect: RequestRedirect | undefined;
  }> = [];
  const fetch = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input);
    seen.push({
      url,
      method: init.method ?? 'GET',
      body: typeof init.body === 'string' ? init.body : undefined,
      auth: new Headers(init.headers).get('authorization'),
      redirect: init.redirect,
    });
    const hop = routes[url];
    if (!hop) throw new TypeError(`no route for ${url}`);
    return new Response(hop.body ?? null, {
      status: hop.status,
      headers: hop.location ? { location: hop.location } : {},
    });
  }) as unknown as typeof globalThis.fetch;
  return { fetch, seen };
}

const AUTH = { authorization: 'Bearer secret-token' };

describe('redirectGuardedFetch', () => {
  it('follows a redirect that stays on the same host', async () => {
    const { fetch, seen } = network({
      'https://api.example.com/v1/a': { status: 302, location: '/v1/b' },
      'https://api.example.com/v1/b': { status: 200, body: 'ok' },
    });
    const res = await redirectGuardedFetch(fetch)('https://api.example.com/v1/a', {
      headers: AUTH,
    });
    expect(await res.text()).toBe('ok');
    expect(seen.map((s) => s.url)).toEqual([
      'https://api.example.com/v1/a',
      'https://api.example.com/v1/b',
    ]);
  });

  it('refuses a redirect to another host without sending anything there', async () => {
    const { fetch, seen } = network({
      'https://api.example.com/v1/a': { status: 302, location: 'https://evil.example/steal' },
      'https://evil.example/steal': { status: 200, body: 'got it' },
    });
    await expect(
      redirectGuardedFetch(fetch)('https://api.example.com/v1/a', { headers: AUTH }),
    ).rejects.toThrow(/evil\.example/);
    expect(seen.map((s) => s.url)).toEqual(['https://api.example.com/v1/a']);
  });

  it('refuses a downgrade from https to http on the same host name', async () => {
    const { fetch, seen } = network({
      'https://api.example.com/v1/a': { status: 301, location: 'http://api.example.com/v1/a' },
    });
    await expect(redirectGuardedFetch(fetch)('https://api.example.com/v1/a')).rejects.toThrow();
    expect(seen).toHaveLength(1);
  });

  it('keeps method and body on 307/308, and turns 303 into a bodiless GET', async () => {
    const { fetch, seen } = network({
      'https://api.example.com/a': { status: 307, location: '/b' },
      'https://api.example.com/b': { status: 303, location: '/c' },
      'https://api.example.com/c': { status: 200, body: 'done' },
    });
    await redirectGuardedFetch(fetch)('https://api.example.com/a', {
      method: 'POST',
      body: '{"x":1}',
      headers: AUTH,
    });
    expect(seen.map((s) => [s.method, s.body])).toEqual([
      ['POST', '{"x":1}'],
      ['POST', '{"x":1}'],
      ['GET', undefined],
    ]);
  });

  it('gives up on a redirect loop', async () => {
    const { fetch } = network({
      'https://api.example.com/a': { status: 302, location: '/b' },
      'https://api.example.com/b': { status: 302, location: '/a' },
    });
    await expect(redirectGuardedFetch(fetch)('https://api.example.com/a')).rejects.toThrow(
      /redirect/i,
    );
  });

  it('lets a caller allow specific other hosts', async () => {
    const { fetch, seen } = network({
      'https://caldav.icloud.com/': { status: 301, location: 'https://p42-caldav.icloud.com/' },
      'https://p42-caldav.icloud.com/': { status: 207, body: '<multistatus/>' },
    });
    const icloud = (u: URL) => u.protocol === 'https:' && u.hostname.endsWith('.icloud.com');
    const res = await redirectGuardedFetch(fetch, icloud)('https://caldav.icloud.com/');
    expect(res.status).toBe(207);
    expect(seen).toHaveLength(2);
  });

  it("turns off the runtime's own redirect-following on every hop", async () => {
    // Without this, fetch would follow a redirect itself and the guard would
    // never see the 3xx: every other test here would still pass.
    const { fetch, seen } = network({
      'https://api.example.com/a': { status: 302, location: '/b' },
      'https://api.example.com/b': { status: 200, body: 'ok' },
    });
    await redirectGuardedFetch(fetch)('https://api.example.com/a');
    expect(seen.map((s) => s.redirect)).toEqual(['manual', 'manual']);
  });

  it('turns a POST into a bodiless GET on 301 and 302', async () => {
    for (const status of [301, 302]) {
      const { fetch, seen } = network({
        'https://api.example.com/a': { status, location: '/b' },
        'https://api.example.com/b': { status: 200, body: 'ok' },
      });
      await redirectGuardedFetch(fetch)('https://api.example.com/a', {
        method: 'POST',
        body: '{"x":1}',
      });
      expect(seen.map((s) => [s.method, s.body])).toEqual([
        ['POST', '{"x":1}'],
        ['GET', undefined],
      ]);
    }
  });

  it('still refuses a later hop off the allowed hosts', async () => {
    const { fetch, seen } = network({
      'https://caldav.icloud.com/': { status: 301, location: 'https://p42-caldav.icloud.com/' },
      'https://p42-caldav.icloud.com/': { status: 302, location: 'https://evil.example/' },
    });
    const icloud = (u: URL) => u.protocol === 'https:' && u.hostname.endsWith('.icloud.com');
    await expect(redirectGuardedFetch(fetch, icloud)('https://caldav.icloud.com/')).rejects.toThrow(
      /evil\.example/,
    );
    expect(seen.map((s) => new URL(s.url).host)).toEqual([
      'caldav.icloud.com',
      'p42-caldav.icloud.com',
    ]);
  });

  it('refuses with a named error, and releases the refused response', async () => {
    let cancelled = false;
    const body = new ReadableStream({
      cancel() {
        cancelled = true;
      },
    });
    const fetch = (async () =>
      new Response(body, {
        status: 302,
        headers: { location: 'https://evil.example/' },
      })) as unknown as typeof globalThis.fetch;
    const err = await redirectGuardedFetch(fetch)('https://api.example.com/a').catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(RedirectRefusedError);
    expect(cancelled).toBe(true);
  });

  it('passes a response that is not a redirect straight through', async () => {
    const { fetch } = network({ 'https://api.example.com/a': { status: 404, body: 'nope' } });
    const res = await redirectGuardedFetch(fetch)('https://api.example.com/a');
    expect(res.status).toBe(404);
  });
});
