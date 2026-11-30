import type { NextConfig } from "next";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

// `unibooking` is linked from the repo root via `file:..`, which npm installs
// as a symlink. Turbopack will not resolve modules outside its root, so the
// root must be the repository, not this directory: pinning it to `demo/`
// makes every `unibooking` import fail to resolve at build time.
//
// The response headers below go on every route. The explorer holds pasted
// provider tokens in its form fields (and, by default, in localStorage), so it
// must not be frameable: a third-party page could otherwise overlay it and
// steer a visitor's clicks onto "Create booking" with their credentials loaded.
// `frame-ancestors` is the current control and X-Frame-Options the one older
// browsers understand. There is deliberately no script-src here: Next inlines
// its bootstrap scripts, and restricting those needs per-request nonces.
const SECURITY_HEADERS = [
  { key: "X-Frame-Options", value: "DENY" },
  {
    key: "Content-Security-Policy",
    value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
  },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

const nextConfig: NextConfig = {
  turbopack: {
    root: resolve(dirname(fileURLToPath(import.meta.url)), ".."),
  },
  async headers() {
    return [{ source: "/:path*", headers: SECURITY_HEADERS }];
  },
};

export default nextConfig;
