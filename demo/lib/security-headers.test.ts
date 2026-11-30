import { describe, expect, it } from 'vitest';
import nextConfig from '../next.config';

/**
 * The explorer holds pasted provider tokens in form fields (and, by default,
 * in localStorage), so the page must not be frameable: a third-party site
 * could otherwise overlay it and steer a visitor's clicks onto "Create
 * booking" or "Delete" with their own saved credentials loaded.
 */
async function headersFor(path: string): Promise<Record<string, string>> {
  const rules = (await nextConfig.headers?.()) ?? [];
  const out: Record<string, string> = {};
  for (const rule of rules) {
    // The only pattern in use: every route.
    if (rule.source === '/:path*' || rule.source === path) {
      for (const h of rule.headers) out[h.key.toLowerCase()] = h.value;
    }
  }
  return out;
}

describe('security headers', () => {
  it('forbids framing on every route, both the legacy and the CSP way', async () => {
    const headers = await headersFor('/');
    expect(headers['x-frame-options']).toBe('DENY');
    expect(headers['content-security-policy']).toContain("frame-ancestors 'none'");
  });

  it('stops MIME sniffing and keeps full URLs out of cross-site referrers', async () => {
    const headers = await headersFor('/api/call');
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
  });

  it('does not ship a script-src policy the framework inline scripts would violate', async () => {
    // Next inlines its bootstrap scripts; a script-src without per-request
    // nonces would blank the page. Tightening that needs middleware, not this.
    const csp = (await headersFor('/'))['content-security-policy'] ?? '';
    expect(csp).not.toMatch(/script-src|default-src/);
  });
});
