<div align="center">

# 🚀 unibooking

### One API for Every Booking Provider

**Build booking, appointment, scheduling, reservation, and calendar integrations using one strongly typed TypeScript API.**

No more provider-specific business logic.

Google Calendar • Outlook • Microsoft Bookings • Square • Calendly • Wix • Acuity • Bookeo • Mindbody • Setmore • Vagaro • Phorest • Zenoti • Boulevard • Apple CalDAV

<sub>MangoMint is scaffolded and planned: see [Supported Providers](#supported-providers).</sub>

<br/>

[![npm version](https://img.shields.io/npm/v/unibooking.svg)](https://www.npmjs.com/package/unibooking)
[![npm downloads](https://img.shields.io/npm/dw/unibooking)](https://www.npmjs.com/package/unibooking)
[![License](https://img.shields.io/npm/l/unibooking)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-blue)](https://www.typescriptlang.org/)
[![Node](https://img.shields.io/badge/Node-20+-green)](https://nodejs.org/)
[![Buy Me a Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-support-FFDD00?logo=buymeacoffee&logoColor=black)](https://buymeacoffee.com/djlahre0)

🌐 **Documentation:** https://unibooking.vercel.app

📦 **npm:** https://www.npmjs.com/package/unibooking

⭐ **If this project saves you time, please consider giving it a GitHub Star.**

☕ **Want to support the work?** [Buy me a coffee](https://buymeacoffee.com/djlahre0)

</div>

---

<details>
<summary><strong>Table of Contents</strong></summary>

- [Stop Writing Booking Logic Twice](#stop-writing-booking-logic-twice)
- [Why Developers Use unibooking](#why-developers-use-unibooking)
- [Designed For](#designed-for)
- [Features](#features)
- [Installation](#installation)
- [30-Second Example](#30-second-example)
- [Architecture](#architecture)
- [Documentation](#documentation)
- [Complete Booking Lifecycle](#complete-booking-lifecycle)
  - [Create a Client](#create-a-client)
  - [Provider Capabilities](#provider-capabilities)
  - [Search Availability](#search-availability)
  - [Create or Find Customer](#create-or-find-customer)
  - [Create a Booking](#create-a-booking)
  - [Read a Booking](#read-a-booking)
  - [Update a Booking](#update-a-booking)
  - [Cancel a Booking](#cancel-a-booking)
  - [List Bookings](#list-bookings)
  - [Automatic Pagination](#automatic-pagination)
  - [Automatic Retry](#automatic-retry)
  - [Dynamic Provider Selection](#dynamic-provider-selection)
- [Booking Model](#booking-model)
- [Time Handling](#time-handling)
- [Group Classes](#group-classes)
- [Staff, Services and Categories](#staff-services-and-categories)
- [Business Hours](#business-hours)
- [Supported Providers](#supported-providers)
- [Unified Error Handling](#unified-error-handling)
- [Webhooks](#webhooks)
- [Security](#security)
- [Runtime Support](#runtime-support)
- [Bundle Size](#bundle-size)
- [Framework Support](#framework-support)
- [Frequently Asked Questions](#frequently-asked-questions)
- [Why Not Use the Provider SDK Directly?](#why-not-use-the-provider-sdk-directly)
- [Philosophy](#philosophy)
- [Contributing](#contributing)
- [Development](#development)
- [Project Structure](#project-structure)
- [Adapter Architecture](#adapter-architecture)
- [Writing Your Own Adapter](#writing-your-own-adapter)
- [Testing](#testing)
- [Versioning](#versioning)
- [Browser Support](#browser-support)
- [Performance Philosophy](#performance-philosophy)
- [Roadmap](#roadmap)
- [Community](#community)
- [Support the Project](#support-the-project)
- [License](#license)

</details>

---

# Stop Writing Booking Logic Twice

Every booking provider exposes a completely different API.

| Google Calendar | Square | Outlook | Calendly | Wix |
|----------------|---------|----------|-----------|-----|
| Events API | Bookings API | Graph API | Scheduled Events | Booking Services |

That means...

- Different authentication
- Different request payloads
- Different pagination
- Different error models
- Different availability APIs
- Different customer objects
- Different webhook signatures
- Different retry strategies

Supporting multiple providers often means maintaining **thousands of lines of duplicate code**.

## unibooking changes that.

Write your business logic once.

Switch providers without rewriting your application.

---

# Why Developers Use unibooking

Instead of learning fifteen APIs...

```ts
google.events.insert(...)

square.bookings.create(...)

graph.calendar.events.post(...)

calendly...

acuity...

wix...
```

You write

```ts
client.createBooking(...)
```

That's it.

The adapter handles the provider.

---

# Designed For

✅ SaaS Platforms

✅ Healthcare

✅ Salons

✅ Hotels

✅ Universities

✅ Gym Management

✅ Internal Scheduling

✅ Enterprise Booking

✅ Marketplace Platforms

---

# Features

## One API

One interface for every supported provider.

No vendor lock-in.

---

## Strongly Typed

Full TypeScript support.

Autocomplete.

Compile-time safety.

No stringly-typed APIs.

---

## Stateless

Credentials are never stored.

Pass either

```ts
credentials
```

or

```ts
() => refreshToken()
```

Every request gets fresh credentials.

Perfect for OAuth refresh.

---

## Many Tenants

`unibooking/connections` turns "one tenant, one provider" into "many tenants,
any provider", without the library storing anything.

You implement one interface against your own database. The library never
persists a credential, and ships none, every client id, secret and key below
is yours, supplied from your own environment.

```ts
import { connectionFor, type ConnectionStore } from "unibooking/connections";

const store: ConnectionStore = {
  async get(tenantId, provider) { /* your DB: decrypt here */ },
  async put(tenantId, provider, record) { /* your DB: encrypt here */ },
  async delete(tenantId, provider) { /* your DB */ },
};

const client = await connectionFor({
  tenantId: "acme",
  provider: "google",
  store,
  app: {
    clientId: process.env.GOOGLE_CLIENT_ID!,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    redirectUri: process.env.GOOGLE_REDIRECT_URI!,
  },
});

await client.listBookings({ range });
```

An expiring token is refreshed and written back through `store.put` **before**
the request goes out. A failed write aborts the request rather than continuing
with tokens your database never received, which is how a rotated refresh
token gets lost permanently.

A fresh client is returned per call. There is deliberately no cross-tenant
cache: a cache keyed wrong hands one tenant another's credentials.

> **Note**
> This module is **server-only**: it imports `unibooking/oauth/*`. The
> credential schema below is at the package root instead, because your connect
> form needs it in the browser.

### Storing credentials securely

Encryption at rest is yours to implement, deliberately: your platform already
has a key management story and the library guessing at one would be worse than
none.

- Encrypt `tokens` and `fields` before they reach disk. Use your platform's
  KMS, or `node:crypto` AES-256-GCM with a key from your environment.
- Keep the key out of your repository, and rotate it independently of the data.
- Never log a record. `isSecretField(provider, key)` says which values must be
  masked if you log anything at all.
- The library puts no credential in an error message: errors name the missing
  *field*, never the value.

### What each provider requires

Read it from the schema rather than this table, so it cannot go stale:

```ts
import { PROVIDER_CREDENTIALS, requiredCredentials } from "unibooking";

requiredCredentials("square"); // [{ key: "accessToken", … }, { key: "locationId", … }]
```

| Provider | Required | Optional |
| --- | --- | --- |
| `google` | `accessToken` | `calendarId` |
| `outlook` | `accessToken` | `userId`, `calendarId` |
| `microsoft_bookings` | `accessToken`, `businessId` | - |
| `square` | `accessToken`, `locationId` | - |
| `acuity` | `userId`, `apiKey` | `currency` |
| `bookeo` | `apiKey`, `secretKey` | - |
| `booker` | `accessToken`, `subscriptionKey`, `locationId` | `timezone` |
| `mindbody` | `apiKey`, `siteId`, `accessToken` | `locationId`, `timezone`, `utcOffset` |
| `wix` | `accessToken` | - |
| `calendly` | `token` | `user`, `organization`, `defaultTimezone` |
| `vagaro` | `region`, `businessId`, `accessToken` | - |
| `zenoti` | `apiKey`, `centerId` | - |
| `boulevard` | `businessId`, `locationId`, `apiKey`, `apiSecret` | - |
| `phorest` | `username`, `password`, `businessId`, `branchId` | `currency` |
| `setmore` | `accessToken` | `currency` |
| `mangomint` | `apiKey` | - |
| `apple` | `username`, `appPassword` | `calendarUrl` |

Acuity is the one provider with two alternatives: HTTP Basic (`userId` +
`apiKey`) **or** an OAuth `accessToken`. `PROVIDER_CREDENTIALS.acuity` holds
both sets; the table shows the first.

---

## Unified Booking Model

Every provider maps into one canonical booking object.

No more provider-specific models throughout your application.

---

## Capability Detection

Every provider exposes different capabilities.

Instead of runtime surprises...

```ts
client.capabilities
```

tells you exactly what is supported.

---

## Unified Error Model

Never parse provider-specific error messages again.

Instead...

```ts
switch(error.code){

case "NOT_FOUND":

case "CONFLICT":

case "AUTH":

case "RATE_LIMIT":

}
```

works across every provider.

---

## Zero Runtime Dependencies

No axios.

No lodash.

No moment.

Uses only modern platform APIs.

- fetch
- AbortController
- Web Crypto

Runs on

- Node.js
- Bun
- Deno
- Cloudflare Workers
- Vercel Edge
- Fastly Compute

---

## Tree Shakeable

Import only the adapters you use.

```ts
import { square } from "unibooking/adapters/square";
```

No unnecessary providers in your bundle.

---

# Installation

```bash
npm install unibooking
```

or

```bash
pnpm add unibooking
```

or

```bash
yarn add unibooking
```

---

# 30-Second Example

```ts
import { square } from "unibooking/adapters/square";

const client = square(() => ({
    accessToken: process.env.SQUARE_TOKEN!,
    locationId: process.env.SQUARE_LOCATION!,
}));

const booking = await client.createBooking({
    title: "Haircut",
    range: {
        start: "2026-07-20T09:00:00-07:00",
        end: "2026-07-20T09:45:00-07:00",
    },
    staffId: "TM_...",
    serviceId: "SVC_VARIATION_...",
    // Square pins the catalog version on every booking. `searchAvailability`
    // hands it to you on each slot: see "Create a Booking" below.
    providerOptions: { service_variation_version: 1621345678900 },
});

console.log(booking.id);
```

> **Note**
>
> Square requires `staffId`, `serviceId` and `service_variation_version` on every
> create; omitting any is a `400`. unibooking checks them client-side and names
> the missing one rather than letting the provider answer with
> `MISSING_REQUIRED_PARAMETER`. Providers with fewer requirements (Google,
> Outlook, CalDAV) need only `title` and `range`.

Now replace

```ts
square(...)
```

with

```ts
google(...)
```

or

```ts
outlook(...)
```

or

```ts
calendly(...)
```

Everything else stays exactly the same.

---

# Architecture

```text
                 Your Application

                        │

                        ▼

              BookingClient Interface

                        │

                 unibooking Core

                        │

        ┌───────────────┼────────────────┐

        ▼               ▼                ▼

     Google         Square          Outlook

        ▼               ▼                ▼

   Provider APIs  Provider APIs   Provider APIs
```

The adapter is the only thing that changes.

Your business logic never does.

---

# Documentation

📖 https://unibooking.vercel.app

Includes

- Getting Started

- Authentication

- Providers

- Examples

- Cookbook

- API Reference

- Webhooks

- FAQ

- Migration Guides

---

# Complete Booking Lifecycle

Every adapter implements the same `BookingClient` interface, so switching
providers requires changing only the adapter, not your application logic.

The typical booking flow looks like this:

```text
Customer
    │
    ▼
Find Available Slots
    │
    ▼
Create / Find Customer
    │
    ▼
Create Booking
    │
    ▼
Read Booking
    │
    ▼
Update Booking
    │
    ▼
List Bookings
    │
    ▼
Cancel Booking
```

---

# Create a Client

Choose the provider you want to connect to.

```ts
import { square } from "unibooking/adapters/square";

const client = square(() => ({
    accessToken: process.env.SQUARE_TOKEN!,
    locationId: process.env.SQUARE_LOCATION!,
}));
```

Credentials can be either

```ts
{
    accessToken: "...",
}
```

or

```ts
() => refreshCredentials()
```

The credential function is executed for every request, making OAuth refresh
flows simple and preventing stale tokens from being stored.

---

# Provider Capabilities

Not every booking platform supports every feature.

Instead of guessing...

```ts
console.log(client.capabilities);
```

Example

```ts
{
    availability: true,
    staff: true,
    services: true,
    customers: true,
    webhooks: true,
    idempotency: true,
    serviceCatalog: false,
    staffDirectory: false,
    serviceCatalogWrite: false,
    staffDirectoryWrite: false,
    calendarList: false,
}
```

No more trial-and-error.

Your application knows exactly what the provider supports.

> **Note**
>
> `services` and `serviceCatalog` are different questions, and so are `staff`
> and `staffDirectory`. The first pair asks whether a **booking can reference**
> a service or staff member; the second asks whether you can **enumerate** them.
> Plenty of providers have one without the other.

---

# Check a Connection

Salons revoke access, tokens get rotated, and OAuth apps get uninstalled. Every
adapter exposes `checkConnection()`: pass it the credentials you loaded from
your own database and it tells you whether they still work.

```ts
const status = await square(storedCreds).checkConnection();

if (!status.ok) {
    // status.reason is "AUTH" | "FORBIDDEN" | "NOT_FOUND"
    await markDisconnected(salonId, status.reason);
    return;
}

console.log(status.account); // { id: "LOC1", name: "Manhattan Glow" }
```

**It does not throw when the connection is dead**, that is the expected answer
to the question, so it comes back as `ok: false`.

**It does throw on a transient fault.** A network blip, timeout, rate limit or
5xx is *not* evidence that a salon revoked access. If those were reported as
`ok: false`, a momentary outage would disconnect every healthy integration you
have. Only `AUTH`, `FORBIDDEN` and `NOT_FOUND` mean the credentials themselves
stopped working.

```ts
try {
    const status = await client.checkConnection();
    if (!status.ok) await promptReconnect(salonId);
} catch (err) {
    // Transient: leave the integration connected and retry later.
    logger.warn({ err }, "connection check failed, will retry");
}
```

`checkConnection()` is present on **every** adapter, with no capability flag to
consult first: a health check you must ask permission to run is not a health
check. (The one exception is the MangoMint stub, which has no API to probe and
throws `UNSUPPORTED` like its other methods.)

---

# Connect a Provider (OAuth)

> **Server-only.** These helpers take a client secret. Never import
> `unibooking/oauth` into browser code. No adapter imports it, so bundling an
> adapter can't pull it in by accident.

unibooking **never stores a token**. The OAuth helpers are pure functions:
data in, tokens out, and you persist the result.

```ts
import { googleOAuth } from "unibooking/oauth/google";

const oauth = googleOAuth({
    clientId: process.env.GOOGLE_CLIENT_ID!,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    redirectUri: "https://app.example.com/google/callback",
});

// 1. Send the salon owner here. Store `state` and compare it on callback:
//    we can't verify it for you without keeping state.
const { url, state } = await oauth.authorizationUrl();
await db.saveOAuthState(salonId, state);
redirect(url);
```

```ts
// 2. On callback, exchange the code. Nothing is stored by us.
const tokens = await oauth.exchangeCode(code);
await db.saveTokens(salonId, tokens);
// { accessToken, refreshToken?, expiresAt?, scope?, raw }
```

## Keeping tokens fresh

`withAutoRefresh` turns stored tokens into a credential function that refreshes
just before expiry and hands you the new tokens to persist.

```ts
import { withAutoRefresh } from "unibooking/oauth";
import { google } from "unibooking/adapters/google";

const client = google(
    withAutoRefresh({
        oauth,
        tokens: await db.loadTokens(salonId),
        onRefresh: (t) => db.saveTokens(salonId, t),
        toCreds: (t) => ({ accessToken: t.accessToken, calendarId }),
    }),
);

await client.listBookings({ range });
```

`onRefresh` runs **before** the credentials are handed out. If your database
write throws, the request does not proceed: continuing as though the token were
saved is how a rotated refresh token gets lost permanently. A failed write is
retried up to three times within the call, so make `onRefresh` idempotent. If it
still fails, the new tokens are kept in memory (for up to an hour, or until they
expire) and the next call in this process, from this client or any other built
from the same grant, writes them before doing anything else, without spending
the refresh token again.

Concurrent refreshes of one grant are shared within the process, across every
`withAutoRefresh` (and `connectionFor`) built from it, so two parallel requests
never both spend a refresh token that the provider rotates. Across processes,
serialize refreshes yourself (e.g. a row lock around loading the tokens).

## Provider support

OAuth2 coverage is narrower than adapter coverage, because several providers
don't use OAuth2 at all.

| Provider | Module | Notes |
|----------|--------|-------|
| Google | `unibooking/oauth/google` | Forces `access_type=offline` + `prompt=consent`, without both, Google issues **no refresh token** |
| Outlook | `unibooking/oauth/microsoft` | `outlookOAuth`; forces `offline_access` |
| Microsoft Bookings | `unibooking/oauth/microsoft` | `microsoftBookingsOAuth` |
| Square | `unibooking/oauth/square` | Returns `expires_at` as a string, not `expires_in`; `merchant_id` is in `raw` |
| Acuity | `unibooking/oauth/acuity` | Token endpoint is form-encoded and rejects JSON |
| Calendly | `unibooking/oauth/calendly` | Codes expire in 10 minutes; PKCE recommended |
| Setmore | `unibooking/oauth/setmore` | **`refresh` only**, no authorization-code flow exists. The owner pastes a long-lived refresh token |
| Wix | `unibooking/oauth/wix` | **No `authorizationUrl`**: `exchangeCode(instanceId)` mints a 4-hour token with the `client_credentials` grant Wix documents. There is no refresh token, so the instance id is returned as `refreshToken` and `refresh` re-mints with it |

**Apple/CalDAV, Bookeo, Boulevard, Mindbody, Phorest and Zenoti have no module**
they authenticate with app passwords, API keys, HTTP Basic or signed tokens.
For those, "connect" is just collecting credentials, and `checkConnection()`
validates them. **Vagaro is excluded** pending confirmation of its grant type.

## PKCE

Opt in with `pkce: true`; store the returned `codeVerifier` beside `state` and
pass it back on exchange. Providers that don't support PKCE ignore the extra
parameters, so enabling it is never a breaking choice.

```ts
const { url, state, codeVerifier } = await oauth.authorizationUrl({ pkce: true });
// ...later
const tokens = await oauth.exchangeCode(code, { codeVerifier });
```

---

# List Services and Staff

Import a salon's catalog and team. Gated by `serviceCatalog` and
`staffDirectory`, which are **not** the same as `services` and `staff` (those
only say a booking can reference them).

```ts
if (client.capabilities.serviceCatalog) {
    const { services } = await client.listServices!();
    // { id, name, description?, durationMinutes?, price?, categoryName?, active, raw }
}

if (client.capabilities.staffDirectory) {
    const { staff } = await client.listStaff!();
    // { id, name, email?, phone?, active, raw }
}
```

`price` is `{ amount, currency }` in **integer minor units** (`4500` = $45.00),
and is omitted rather than guessed when the provider gives no currency: Setmore
returns a bare `cost`, so pass `currency` in its credentials to populate it.

`Service.id` and `Staff.id` are always the values `createBooking` accepts as
`serviceId` / `staffId`. On Square that means each catalog item is flattened into
one service **per variation**, because its booking API takes the variation id.

Both results paginate like `listBookings`, so `listAll` works on them.

## Writing to the catalog

**Square** and **Microsoft Bookings** only. Most providers' catalogs are
read-only to third parties. Each operation has its own flag, because the two
providers genuinely differ:

| Operation | Flag | Square | Microsoft Bookings |
|---|---|---|---|
| `createService` / `updateService` / `setServiceActive` | `serviceCatalogWrite` | ✅ | ✅ (inactive = hidden from customers) |
| `deleteService` | `serviceDelete` | ✅ | ✅ |
| `createStaff` / `updateStaff` | `staffDirectoryWrite` | ✅ | ✅ (email required) |
| `setStaffActive` | `staffDeactivate` | ✅ | - (Graph has no inactive state) |
| `deleteStaff` | `staffDelete` | - (Square cannot delete team members) | ✅ |
| `assignStaffToService` / `unassignStaffFromService` | `staffServiceAssignmentWrite` | ✅ | ✅ |
| `getService` / `getStaff` | `serviceCatalog` / `staffDirectory` | ✅ | ✅ |

`getService` / `getStaff` exist wherever the list does: providers without a
by-id endpoint page through the list for you (up to 20 pages) and throw
`NOT_FOUND` if the list ends without it. If the list goes on past that, they
throw `UNSUPPORTED` rather than claim it does not exist: page through the list
yourself. `customers.get` and `getCalendar` work the same way.

```ts
const service = await client.createService!({
    name: "Gel Manicure",
    description: "Gel polish with standard prep",
    durationMinutes: 45,
    price: { amount: 4500, currency: "USD" },
});

await client.updateService!(service.id, { price: { amount: 5000, currency: "USD" } });
await client.getService!(service.id);

// Retire it without destroying it or its booking history...
await client.setServiceActive!(service.id, false);
// ...or change details and status in one call (same for updateStaff):
await client.updateService!(service.id, { name: "Colour & gloss", active: true });
// ...or remove it outright, where `serviceDelete` is true.
await client.deleteService!(service.id);
```

Updates are **partial**: omitted fields are left alone. On Square that means a
read-modify-write internally, because its upsert *replaces* the object: anything
not sent back is genuinely erased.

### Retire or delete

`setServiceActive(id, false)` / `setStaffActive(id, false)` make something
unbookable and keep its history, so past bookings stay resolvable. Prefer it
where it exists. `deleteService` / `deleteStaff` remove the one service or staff
member named, never its siblings: on Square, where `Service.id` is a variation
and deleting the parent item cascades, only the variation is deleted, unless it
is the item's last one.


> **Scopes.** Square catalog writes need `ITEMS_WRITE` and staff writes need
> `EMPLOYEES_WRITE`. `unibooking/oauth/square` does **not** request either by
> default: unused write scopes are a needless escalation. Opt in explicitly:
>
> ```ts
> import {
>     squareOAuth,
>     SQUARE_APPOINTMENT_SCOPES,
>     SQUARE_WRITE_SCOPES,
> } from "unibooking/oauth/square";
>
> await squareOAuth(config).authorizationUrl({
>     scopes: [...SQUARE_APPOINTMENT_SCOPES, ...SQUARE_WRITE_SCOPES],
> });
> ```
>
> Decide this before merchants connect: widening scopes later forces **every
> already-connected merchant to re-consent**.

---

# List Calendars

A connected Google, Outlook or Apple account usually has more than one
calendar. Gated by `calendarList`:

```ts
if (client.capabilities.calendarList) {
    const { calendars } = await client.listCalendars!();
    // { id, name, timezone?, primary, readOnly, color?, raw }
}
```

`Calendar.id` is exactly what that adapter takes to target the calendar, so it
round-trips like `Service.id`:

| Provider | Pass `Calendar.id` as |
|----------|-----------------------|
| Google   | `calendarId`          |
| Outlook  | `calendarId`          |
| Apple    | `calendarUrl`         |

**Apple needs no calendar URL up front.** `listCalendars()` runs CalDAV
discovery from the server root (iCloud by default, any CalDAV server through
`options.baseUrl`), so an Apple ID and an
[app-specific password](https://support.apple.com/en-us/102654) are enough:

```ts
import { apple } from "unibooking/adapters/apple";

const account = { username: "jane@icloud.com", appPassword: "abcd-efgh-ijkl-mnop" };
const { calendars } = await apple(account).listCalendars!();
const home = apple({ ...account, calendarUrl: calendars[0]!.id });
```

Event operations without a `calendarUrl` fail fast with `INVALID_INPUT` pointing
at `listCalendars()`.

---

# Search Availability

Find bookable time slots.

```ts
const slots = await client.searchAvailability({
    range: {
        start: "2026-07-20T00:00:00-07:00",
        end: "2026-07-21T00:00:00-07:00",
    },
    serviceId,
});
```

Result

```ts
[
    {
        start: "...",
        end: "...",
        staffId: "...",
    }
]
```

Two guarantees hold across every provider, regardless of what the upstream API
returns:

- **Slots are ordered by start**, earliest first, so `slots[0]` is the earliest
  opening. Providers order their answers however they iterate: Mindbody and
  Microsoft Bookings return a whole shift per staff member, and the single-date
  providers return one day after another, so this is normalized for you. Slots
  sharing a start keep the provider's own order (usually staff order).
- **Slots fall inside `range`.** A slot is included when it *starts* at or after
  `range.start` and strictly before `range.end`. Its `end` may run past
  `range.end`: providers that return start times only have the length come from
  the service duration, so the last bookable start of a window legitimately
  overruns it. Several providers can only be queried a whole day at a time
  (Acuity, Setmore, Vagaro, Zenoti) or answer with a whole staff shift
  (Mindbody); the adapter narrows those to your window rather than handing back
  the entire business day.

---

# Create or Find Customer

Providers that support customer management expose an optional customer API.

```ts
const customerId = await client.customers?.findOrCreate({
    name: "Jane Doe",
    email: "jane@example.com",
});
```

This keeps your application provider-agnostic while avoiding duplicate customer
records.

---

# Create a Booking

```ts
const booking = await client.createBooking({
    title: "Haircut",

    serviceId,

    customer: {
        id: customerId,
    },

    range: {
        start: slot.start,
        end: slot.end,
    },

    idempotencyKey: crypto.randomUUID(),
});
```

On Square, the slot you are booking already carries the catalog version the
create needs, so read it straight back off `slot.raw` instead of making a
separate catalog call:

```ts
const segment = (slot.raw as any).appointment_segments[0];

const booking = await client.createBooking({
    title: "Haircut",

    serviceId,

    staffId: slot.staffId,

    customer: {
        id: customerId,
    },

    range: {
        start: slot.start,
        end: slot.end,
    },

    idempotencyKey: crypto.randomUUID(),

    providerOptions: {
        service_variation_version: segment.service_variation_version,
    },
});
```

The returned object is the unified `Booking` model regardless of provider.

```ts
console.log(booking.id);
console.log(booking.status);
console.log(booking.range.start);
```

## Event details and all-day events

Calendar providers (Google, Outlook, Apple) also take a `description`, a
`location`, and whole-day events. Booking platforms ignore these fields, the
same way they ignore `notify`.

```ts
import { zonedToInstant } from "unibooking";

await calendar.createBooking({
    title: "Quarterly planning",
    range: {
        start: zonedToInstant("2026-09-21T10:00", "Asia/Kolkata"),
        end: zonedToInstant("2026-09-21T11:30", "Asia/Kolkata"),
        timezone: "Asia/Kolkata", // Google and Outlook show the event in this zone
    },
    description: "Agenda: roadmap, hiring",
    location: "Room 4",
});

// All day on 21 and 22 Sep: the dates as written, end exclusive.
await calendar.createBooking({
    title: "Offsite",
    range: { start: "2026-09-21T00:00:00+05:30", end: "2026-09-23T00:00:00+05:30" },
    allDay: true,
});
```

An all-day booking reads back with `allDay: true` and a range of UTC midnights
(`2026-09-21T00:00:00Z` … `2026-09-23T00:00:00Z`). On update, an empty string
clears `description` or `location`, and switching between timed and all-day
requires a `range`.

---

# Read a Booking

```ts
const booking = await client.getBooking(id);
```

No provider-specific mapping required.

---

# Update a Booking

```ts
await client.updateBooking(id, {
    title: "VIP Appointment",

    range: {
        start: "...",
        end: "...",
    },
});
```

Changing

- time
- staff
- service
- title

uses the same API across supported providers.

---

# Cancel a Booking

```ts
await client.cancelBooking(id, {
    reason: "Client requested cancellation",
    notify: true,
});
```

Provider-specific options are automatically applied where supported.

---

# List Bookings

Retrieve bookings within a date range.

```ts
const page = await client.listBookings({
    range: {
        start: "...",
        end: "...",
    },
});
```

Response

```ts
page.bookings

page.nextPageToken
```

`status` filters on the **canonical** status, so it means the same thing on every
provider even though almost none of them expose a matching filter: adapters
forward whatever their API supports and the rest is applied to the mapped result.
Because the filter runs per page, a page can come back with fewer bookings than
`limit` (or empty) while still carrying a `nextPageToken`; that is normal, and
`listAll` walks through it for you. Bookings fall inside `range` on the same
half-open, starts-within basis as availability slots.

---

# Automatic Pagination

Most providers paginate results differently.

Instead of writing pagination logic...

```ts
import { listAll } from "unibooking";

for await (const booking of listAll(client, {
    range,
})) {

    console.log(booking.id);

}
```

Works identically across providers.

Need everything as an array?

```ts
import { collectAll } from "unibooking";

const bookings = await collectAll(client, {
    range,
});
```

---

# Automatic Retry

Network failures happen.

```ts
import { withRetry } from "unibooking";

const resilient = withRetry(client, {
    retries: 3,
});
```

Features

- Exponential backoff
- Retry-After support (a wait longer than `maxDelayMs` is thrown to you, with
  `retryAfterMs`, rather than retried early)
- Network retry
- Rate-limit retry
- Safe idempotent retries

`createBooking()` is never retried automatically unless an
`idempotencyKey` is provided **and the provider honours it**
(`capabilities.idempotency`: Square, Outlook and Apple today).

Everywhere else the key is ignored, so replaying a create that timed out after
it succeeded would book twice. `enrollInClass()` is never retried: no provider
accepts a key for it. `unsafeRetryCreates: true` overrides both.

This prevents accidental duplicate bookings.

`timeoutMs` (default 15000) covers the whole exchange, response body included.
`0` or `Infinity` turns it off.

---

# Dynamic Provider Selection

Applications often need to connect to multiple booking providers.

Instead of writing switch statements...

```ts
import { createRegistry } from "unibooking";

import { google } from "unibooking/adapters/google";
import { square } from "unibooking/adapters/square";
import { outlook } from "unibooking/adapters/outlook";

const registry = createRegistry([
    google,
    square,
    outlook,
]);
```

Later...

```ts
const client = registry.get(
    account.provider
)(
    account.credentials
);
```

Your application never imports providers dynamically.

The registry remains fully tree-shakeable.

---

# Booking Model

Every provider maps into one canonical booking model.

```ts
interface Booking {

    id: string;

    provider: ProviderId;

    title: string;

    status: BookingStatus;

    range: TimeRange;

    customer?: Customer;

    staffId?: string;

    serviceId?: string;

    createdAt?: string;

    updatedAt?: string;

    raw: unknown;

}
```

The `raw` field always contains the original provider response for advanced
use cases.

You get the best of both worlds:

- A consistent API
- Full access to provider-specific data

---

# Time Handling

All timestamps use **RFC3339** with timezone offsets.

```text
2026-07-20T10:30:00-07:00
```

This guarantees unambiguous instants across every provider.

Display timezones are represented separately using IANA timezone names.

Example

```text
America/New_York

Europe/London

Asia/Kolkata
```

## From a date, time and timezone

Forms and calendars think in "10:00 on 21 Sep in Asia/Kolkata". Two helpers
convert between that and canonical instants, using the platform's own time-zone
database, no date library:

```ts
import { zonedToInstant, instantToZoned } from "unibooking";

zonedToInstant("2026-09-21T10:00", "Asia/Kolkata");
// → "2026-09-21T10:00:00+05:30"

instantToZoned("2026-09-21T04:30:00Z", "America/Los_Angeles");
// → { date: "2026-09-20", time: "21:30" }
```

A time that falls in a daylight-saving gap resolves forward (02:30 on a
spring-forward day becomes 03:30), a time that happens twice resolves to the
earlier one, and an unknown zone throws a `RangeError` instead of silently
falling back to UTC.

---

# Group Classes

A class is a scheduled occurrence with finite capacity that many customers
enroll into: a 6pm yoga session, not a one-to-one appointment. Providers model
it in two parts, and so does unibooking: the **definition** is an ordinary
`Service`, and the **occurrence** is a `ClassSession`.

Available where `capabilities.classCatalog` is true (**Mindbody**, **Acuity**).
Plain calendars have events, which carry no capacity or enrollment, so they
report `false` and omit the methods entirely.

```ts
const client = mindbody({ apiKey, siteId, accessToken, timezone: 'America/Los_Angeles' });

const { classes } = await client.listClasses!({
  range: { start: '2026-06-11T00:00:00Z', end: '2026-06-18T00:00:00Z' },
});

for (const k of classes) {
  console.log(k.title, k.range.start, `${k.booked}/${k.capacity}`, k.full ? 'FULL' : '');
}
```

## Enrolling

`enrollInClass` returns an ordinary `Booking` carrying `classId`. That is the
whole integration: cancelling an enrollment is `cancelBooking`, and enrollments
appear in `listBookings` beside appointments. There is no separate enrollment
lifecycle to keep in sync.

```ts
const booking = await client.enrollInClass!({
  classId: classes[0]!.id,
  customer: { id: 'client-1', name: 'Dana Lee' },
});

await client.cancelBooking(booking.id); // same call as any other booking
```

## Full classes and waitlists

A full class throws `CONFLICT` **before** the write, rather than letting the
provider reject it with a message only that provider understands:

```ts
try {
  await client.enrollInClass!({ classId, customer });
} catch (err) {
  if (err instanceof UnibookingError && err.code === 'CONFLICT') {
    // full, cancelled, or already over
  }
}
```

Pass `allowWaitlist: true` to join the waitlist instead. This requires
`capabilities.classWaitlist`, Mindbody has one, Acuity does not, and yields a
booking with `status: 'waitlisted'`:

```ts
const booking = await client.enrollInClass!({ classId, customer, allowWaitlist: true });
if (booking.status === 'waitlisted') { /* not enrolled yet */ }
```

Where the provider has no waitlist, `allowWaitlist` cannot rescue a full class:
it still throws `CONFLICT`, with a message saying why.

## Reading capacity

`full` is authoritative and is **not** derived from `available`. Several
providers can report that a class is closed to booking while spots remain
(cancelled, already started, staff-only), so trust `full` for the yes/no and
treat `capacity`/`booked`/`available` as display numbers that may be absent.

| Field | Meaning |
|---|---|
| `capacity` | Total spots, when the provider caps and reports it |
| `booked` | Spots taken |
| `available` | `capacity - booked`, floored at 0 |
| `full` | Whether enrollment is possible: the one to branch on |
| `waitlistCapacity` / `waitlistCount` | Waitlist size and usage, where supported |

## Class ids

`ClassSession.id` is whatever that provider's enroll path accepts, exactly as
`Service.id` is. It is opaque: pass it back verbatim and do not parse it.
Acuity has no per-occurrence id, so its ids encode appointment type and start
time; Mindbody enrollment ids encode the class and client, because its removal
endpoint needs both.

---

# Staff, Services and Categories

## Client records

Where `customerDirectory` is true, a provider's existing clients can be read,
which is what importing and linking them on your side needs.

| | list / get | create / update | delete |
|---|---|---|---|
| Square | ✅ | ✅ | ✅ |
| Microsoft Bookings | ✅ | ✅ | ✅ |
| Wix | ✅ | ✅ | ✅ (not site members or subscribers) |
| Phorest | ✅ | ✅ | - (Phorest only archives) |
| Zenoti | ✅ | ✅ | - (no API) |
| Boulevard | ✅ | - | - |
| Setmore | - (lookup needs a first name; no list) | | | `CustomerRecord.id` is the provider's stable id: store
it to link a record in your system to the provider's.

```ts
const page = await client.customers!.list!({ limit: 100 }); // pages like listBookings
const byEmail = await client.customers!.list!({ email: "ana@example.com" });
const ana = await client.customers!.get!(page.customers[0].id);

// customerWrite / customerDelete
const created = await client.customers!.create!({ name: "Ana Silva", email: "ana@example.com" });
await client.customers!.update!(created.id, { phone: "+15550100" });
await client.customers!.delete!(created.id);
```

`create` always creates; use `customers.findOrCreate` to reuse a match instead.
The email/phone filters are exact: Square searches server-side, Microsoft
Bookings filters each page after reading it.

Calendars have a matching by-id read: `client.getCalendar!(id)` wherever
`calendarList` is true. Where `calendarWrite` is true (**Google**, **Outlook**,
**Apple**), the calendars themselves can be made, renamed and removed:

```ts
const cal = await client.createCalendar!({ name: "Salon", timezone: "Europe/Dublin", color: "#0F5C4A" });
await client.updateCalendar!(cal.id, { name: "Salon: Front desk" });
await client.deleteCalendar!(cal.id); // removes every event in it too
```

The primary (Google) / default (Outlook) calendar can't be deleted. On Apple a
calendar id must be a calendar inside the account's own calendar home; any
other URL is refused before a request (and the credentials) are sent.

## Who performs what

Where `capabilities.staffServiceAssignment` is true (**Square**, **Acuity**,
**Booker**, **Microsoft Bookings**),
services and staff carry each other's ids, so you never have to guess which
member can perform which service:

```ts
const { services } = await client.listServices!();
services[0]!.staffIds; // ['tm_1', 'tm_2'] -- these are Staff.id values
```

Both list queries take the matching filter:

```ts
await client.listServices!({ staffId: 'tm_1' });   // what can Ana do?
await client.listStaff!({ serviceId: 'var_2' });   // who can do a colour?
```

`staffIds` distinguishes **"nobody"** from **"the provider did not say"**: an
empty array means no one is assigned, `undefined` means the field was absent.

Where `staffServiceAssignmentWrite` is also true (**Square**, **Microsoft
Bookings**), the link can be changed. Both calls are idempotent: assigning
someone already assigned, or unassigning someone who isn't, is not an error:
and return the service with its updated `staffIds`:

```ts
await client.assignStaffToService!('var_2', 'tm_1');   // Ana can now do colour
await client.unassignStaffFromService!('var_2', 'tm_1');
```

On Square a team member must have a bookable profile (Appointments → Staff) to
be offered in availability, even once assigned.
Do not collapse the two: booking against a service with `staffIds: []` will
fail, while `undefined` says nothing either way.

## Categories

`listCategories()` returns the catalog's own groupings, and every
`ServiceCategory.id` joins straight onto `Service.categoryId`:

```ts
const { categories } = await client.listCategories!();
const hair = categories.find((c) => c.name === 'Hair')!;
const { services } = await client.listServices!({ categoryId: hair.id });
```

Providers differ in what a category *is*. Square has real catalog objects with
their own ids. Acuity has only a name string on each appointment type, so the
name **is** the id, which is exactly why `Service.categoryId` is set to that
same string on Acuity. The join works either way, and that is the point.

---

# Business Hours

`getBusinessHours()` returns the recurring **weekly** opening pattern, where
`capabilities.businessHours` is true (**Square**):

```ts
const hours = await client.getBusinessHours!();
hours.timezone; // 'America/Los_Angeles'
hours.periods;  // [{ dayOfWeek: 'MON', start: '09:00', end: '17:30' }, ...]
```

These are **not instants**. `"09:00 on MON"` repeats every week and only becomes
a moment once anchored to a date in `timezone`: use `zonedToInstant` for that.
Without a `timezone` the periods cannot be anchored at all, so treat them as
display-only.

Periods are sorted Monday-first then by start time. A closed day simply has no
period; two periods on one day are a split shift. A period the provider returns
malformed is dropped rather than emitted as a window nobody can place: the
original is still in `raw`.

Opening hours are not availability. They say when the business is open;
`searchAvailability` says whether a specific slot can actually be booked.

---

# Supported Providers

unibooking currently supports the following providers.

| Provider | Read | Create | Update | Cancel | Availability | Customers | Staff | Services | Webhooks | Catalog | Directory | Catalog RW | Directory RW | Calendars | Classes | Assign | Categories | Hours | Sync | Push | Versions |
|-----------|:---:|:------:|:------:|:------:|:------------:|:---------:|:-----:|:--------:|:---------:|:-------:|:---------:|:----------:|:------------:|:---------:|:-------:|:------:|:----------:|:-----:|:----:|:----:|:--------:|
| [Google Calendar](https://developers.google.com/workspace/calendar/api/guides/overview) | ✅ | ✅ | ✅ | ✅ | ⚠️ | - | - | - | ✅ | - | - | - | - | ✅ | - | - | - | - | ✅ | ✅ | ✅ |
| [Outlook / Microsoft 365](https://learn.microsoft.com/en-us/graph/api/resources/event?view=graph-rest-1.0) | ✅ | ✅ | ✅ | ✅ | ⚠️ | - | - | - | ✅ | - | - | - | - | ✅ | - | - | - | - | ⚠️ | ✅ | ✅ |
| [Microsoft Bookings](https://learn.microsoft.com/en-us/graph/api/resources/booking-api-overview?view=graph-rest-1.0) | ✅ | ✅ | ✅ | ✅ | ⚠️ | ✅ | ✅ | ✅ | - | ✅ | ✅ | ✅ | ✅ | - | - | ✅ | - | - | - | - | - |
| [Square](https://developer.squareup.com/reference/square/bookings-api) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | - | - | ✅ | ✅ | ✅ | - | - | - |
| [Calendly](https://developer.calendly.com/api-docs) | ✅ | ⚠️ | ⚠️ | ✅ | ✅ | - | - | ✅ | ✅ | ✅ | - | - | - | - | - | - | - | - | - | - | - |
| [Wix Bookings](https://dev.wix.com/docs/rest/business-solutions/bookings/bookings/about-the-bookings-apis) | ✅ | ✅ | ⚠️ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | - | - | - | - | - | - | - | - | - | - |
| [Acuity](https://developers.acuityscheduling.com/reference/quick-start) | ✅ | ✅ | ⚠️ | ✅ | ✅ | - | ✅ | ✅ | ✅ | ✅ | ✅ | - | - | - | ✅ | ✅ | ✅ | - | - | - | - |
| [Bookeo](https://www.bookeo.com/api/) | ✅ | ✅ | ⚠️ | ✅ | ✅ | - | - | ✅ | ✅ | ✅ | - | - | - | - | - | - | - | - | - | - | - |
| [Booker](https://developers.mindbodyonline.com/ui/documentation/booker-api) | ✅ | ✅ | - | ✅ | - | - | ✅ | ✅ | - | ✅ | ✅ | - | - | - | ✅ | ✅ | ✅ | ✅ | - | - | - |
| [Mindbody](https://api.mindbodyonline.com/public/v6/swagger/index) | ✅ | ✅ | ✅ | ✅ | ✅ | - | ✅ | ✅ | ✅ | ✅ | ✅ | - | - | - | ✅ | - | - | - | - | - | - |
| [Setmore](https://developers.setmore.com/) | - | ✅ | ⚠️ | ✅ | ✅ | ✅ | ✅ | ✅ | - | ✅ | ✅ | - | - | - | - | - | - | - | - | - | - |
| [Vagaro](https://docs.vagaro.com/public/reference/api-introduction) | ✅ | ✅ | ✅ | ✅ | ✅ | - | ✅ | ✅ | ✅ | - | - | - | - | - | - | - | - | - | - | - | - |
| [Phorest](https://developer.phorest.com/docs/getting-started) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | - | ✅ | ✅ | - | - | - | - | - | - | - | - | - | - |
| [Zenoti](https://docs.zenoti.com/reference) | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | - | ✅ | ✅ | - | - | - | - | - | - | - | - | - | - |
| [Apple CalDAV](https://www.rfc-editor.org/rfc/rfc4791.html) | ✅ | ✅ | ✅ | ✅ | - | - | - | - | - | - | - | - | - | ✅ | - | - | - | - | ⚠️ | - | ✅ |
| [Boulevard](https://developers.joinblvd.com/2020-01/admin-api/overview) | ✅ | ✅ | ⚠️ | ✅ | - | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | - | - | - | - | - | - | - | - | - | - |
| MangoMint | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned | 🚧 Planned |

> **Note**
>
> **Platform limitations**: the provider itself does not offer this, so no
> adapter can:
>
> - Calendly has no reschedule endpoint; rescheduling is cancel + recreate.
> - Wix updates support reschedule or cancel, not arbitrary field edits.
> - Boulevard availability requires the separate Client cart API, and its
>   `UpdateAppointmentInput` accepts only notes, state and custom fields: staff
>   and service changes are not expressible. Rescheduling is supported natively.
> - Setmore runs **two API generations at once** (`api/v1/bookingapi` and
>   `api/v2/bookingapi`) and neither is a superset of the other, so the adapter
>   pins each operation to the generation that routes it: availability (`slots`)
>   is v1-only, while reschedule (`PUT` on the appointment) and cancel/delete are
>   v2. You do not have to think about this, but `providerOptions.apiVersion`
>   (`'v1'`/`'v2'`) overrides the choice on `updateBooking`/`cancelBooking` if
>   your account is provisioned differently.
> - Setmore has **no** fetch-by-id on either generation, so `getBooking` throws;
>   read bookings via `listBookings` over a date range. `cancelBooking` **deletes**
>   the appointment rather than moving it to a cancelled state (Setmore has no
>   status field), which is also why `updateBooking({ status })` throws.
> - Vagaro has no date-range list; `listBookings` requires a `customerId`.
> - Mindbody has no cancel *path*: cancellation is an action on the update
>   endpoint, which `cancelBooking` handles for you.
> - Square and Acuity booking `status` is read-only, and Microsoft Bookings has
>   no status field at all; `updateBooking({ status })` throws on all three, so
>   use `cancelBooking()` rather than a status write. Acuity also cannot change
>   an appointment type, and can only reassign staff as part of a reschedule.
> - Square's availability search window must be at least 24 hours and at most 31
>   days; its list window is also capped at 31 days.
> - Square's **Bookings API requires the merchant to have a Square Appointments
>   subscription**, and **booking writes additionally require a paid plan**. With
>   no subscription every booking and availability call answers `401 UNAUTHORIZED
>   - "Merchant not onboarded to Appointments"`; on the free plan, reads work but
>   `createBooking`/`updateBooking`/`cancelBooking` answer `403: "Merchant
>   subscription does not support write operations."` In both cases the token is
>   perfectly valid and catalog/staff/customer calls keep working, so both are
>   surfaced as `UNSUPPORTED` (not `AUTH`/`FORBIDDEN`): they cannot be mistaken
>   for a revoked grant and trigger a pointless re-auth. Sandbox test accounts
>   need Appointments switched on too, via the Sandbox Seller Dashboard.
> - Square services are only bookable if staff are assigned to them. `Service.id`
>   is a catalog *variation*, and the staff who perform it live on that variation
>   as `team_member_ids`, so pass it through `providerOptions` when creating one,
>   or availability search will reject it with "did not find a team member who
>   performs the selected service variation":
>
>   ```ts
>   await client.createService({
>     name: "Gel Nails",
>     durationMinutes: 45,
>     providerOptions: { team_member_ids: ["TM_123"] },
>   });
>   ```
> - Acuity has no list cursor of its own, so unibooking makes one: bookings
>   come back oldest first, and a full page carries a `nextPageToken` that
>   resumes after the last appointment returned. `createBooking` with a
>   `staffId` books that calendar as a client would, so Acuity still checks
>   availability; pass `providerOptions: { admin: true }` to book as an admin
>   (no availability check, email optional).
> - Apple/CalDAV deletes a whole resource, so cancelling a recurring booking
>   removes the entire series. Expanded occurrences share one id: tell them
>   apart via `RECURRENCE-ID` in `raw`.
> - Google and Outlook are plain calendars with no native slot search, so
>   `searchAvailability` derives free slots from their free/busy APIs
>   (`freeBusy` / `getSchedule`). It requires a positive `durationMinutes` to
>   size each slot, and Outlook additionally needs the mailbox address in
>   `providerOptions.schedules` (or a UPN-form `userId`): `getSchedule` cannot
>   resolve the `me` alias.
> - Zenoti availability is single-day and needs `providerOptions.guestId` plus a
>   `durationMinutes`; a multi-day range throws. Each query creates a transient
>   upstream booking, so fanning out per day would litter throwaway bookings.
>   `listBookings` has no cursor: a `pageToken` throws rather than being ignored.
> - Availability ranges are capped where the provider is single-date and the
>   adapter fans out one request per day: Vagaro 31 days, Setmore 62, Acuity 31.
>   Beyond the cap you get an error rather than a silently truncated slot list.
> - Bookeo needs `providerOptions.participants` (with a `peopleCategoryId`) on
>   create, and Phorest needs a `staffId`, both are required by their specs and
>   cannot be defaulted. Bookeo updates reschedule only; its PUT is not a
>   documented partial-update contract, so title/staff/product edits throw
>   rather than risk a partial body clearing fields.
>
> **Permission caveats:**
>
> - Microsoft Bookings availability uses `getStaffAvailability`, which Graph
>   documents as **application-permission only**: a delegated user token works
>   for every other call on that adapter but not this one.
>
> **Adapter gaps**: the provider supports this, but unibooking does not model it
> yet:
>
> - **Service enumeration** is missing only on Vagaro, whose API reference sits
>   behind a login wall: the auth scheme and endpoint shapes could not be
>   confirmed, and an enumeration returning ids `createBooking` rejects is worse
>   than none. Google, Outlook
>   and Apple/CalDAV are plain calendars with no service or staff concept at all.
> - **Staff enumeration** is additionally absent on Bookeo and Calendly, neither
>   models staff in this adapter.
> - Customer *enumeration* is not modelled anywhere; use
>   `customers.findOrCreate`.
> - Bookeo fixed-product booking by `eventId` (pass it via `providerOptions`).
>
> **Credential requirements worth knowing before you start:** Vagaro needs a
> `businessId` and account `region`; Boulevard needs a `locationId`; Mindbody
> needs the site `timezone` for correct instants; Setmore availability needs an
> IANA `range.timezone`.
>
> Provider names in the table link to the official API documentation. MangoMint
> is unlinked because it publishes no public API reference: integration is
> arranged directly with their support team.
>
> **Verification status.** Every adapter is checked against its provider's
> current published specification: an OpenAPI/Swagger document, a GraphQL
> schema, or an official reference page. **No adapter is verified against a live
> tenant.** Several providers gate API access behind sales or manual approval,
> and the rest were not exercised end-to-end either.
>
> What the tests actually cover: the shared conformance suite asserts the
> canonical contract (offset-bearing instants, `end > start`, the status enum,
> error-code mapping) against mocked HTTP matched on request path and method.
> Individual adapter tests additionally assert request bodies and headers where
> a specific wire detail matters, but that is per-case, not blanket coverage.
> Because the mocks are authored alongside the adapter, they cannot catch a
> wrong endpoint or a misread response field, only a spec diff can, which is
> what the audits in [CHANGELOG.md](CHANGELOG.md) do.
>
> If you hit a discrepancy against a live tenant, please open an issue, that is
> exactly the gap this project cannot close on its own.

---

# Unified Error Handling

Every provider returns different errors.

Instead of this...

```ts
if (error.message.includes("RESOURCE_NOT_FOUND")) { }

if (error.errorCode === 4043) { }

if (error.status === 404) { }
```

Use one consistent model.

```ts
try {

    await client.getBooking(id);

}
catch (error) {

    if (
        isUnibookingError(error)
        &&
        error.code === "NOT_FOUND"
    ) {

        console.log("Booking not found");

    }

}
```

Supported error codes

| Code | Meaning | HTTP | Retried by `withRetry` |
|------|---------|------|------------------------|
| AUTH | Authentication failed | 401 | no |
| FORBIDDEN | Permission denied | 403 | no |
| INVALID_INPUT | Invalid request | 400, 422, any other 4xx | no |
| NOT_FOUND | Resource does not exist | 404, 410 | no |
| CONFLICT | Booking or version conflict | 409, 412 | no |
| RATE_LIMIT | Too many requests | 429, 425 | yes |
| NETWORK | Network failure | - | yes |
| TIMEOUT | Request timed out | 408, or `timeoutMs` | yes |
| UNSUPPORTED | Provider limitation | 501 | no |
| UPSTREAM | Provider returned an unexpected error | 5xx | yes |

Every error may also contain

```ts
error.httpStatus

error.providerCode

error.retryAfterMs

error.requestId
```

No provider-specific parsing required.

---

# Webhooks

Most booking platforms send webhook events.

Every provider signs requests differently.

unibooking provides verification helpers so you don't have to implement them yourself.

Each verifier lives at its own subpath, so you only bundle what you use.

```ts
import { verifySquareSignature } from "unibooking/webhooks/square";
import { verifyCalendlySignature } from "unibooking/webhooks/calendly";
import { verifyAcuitySignature } from "unibooking/webhooks/acuity";
import { verifyBookeoSignature } from "unibooking/webhooks/bookeo";
import { verifyBoulevardSignature } from "unibooking/webhooks/boulevard";
import { verifyMindbodySignature } from "unibooking/webhooks/mindbody";
import { verifyWixWebhook } from "unibooking/webhooks/wix";
import { verifyGoogleChannelToken } from "unibooking/webhooks/google";
import { verifyVagaroToken } from "unibooking/webhooks/vagaro";
import {
    graphValidationToken,
    verifyGraphClientState,
} from "unibooking/webhooks/outlook";
```

| Provider | Helper | Async | Returns |
|-----------|---------|:-----:|---------|
| Square | `verifySquareSignature` | ✅ | `boolean` |
| Calendly | `verifyCalendlySignature` | ✅ | `boolean` |
| Acuity | `verifyAcuitySignature` | ✅ | `boolean` |
| Bookeo | `verifyBookeoSignature` | ✅ | `boolean` |
| Boulevard | `verifyBoulevardSignature` | ✅ | `boolean` |
| Mindbody | `verifyMindbodySignature` | ✅ | `boolean` |
| Wix | `verifyWixWebhook` | ✅ | decoded payload, or `null` |
| Google Calendar | `verifyGoogleChannelToken` | - | `boolean` |
| Outlook | `verifyGraphClientState` | - | `boolean` |
| Vagaro | `verifyVagaroToken` | - | `boolean` |

Calendly and Bookeo also accept an optional `toleranceMs` (plus an injectable
`now`) to reject replayed deliveries, as both vendors recommend.

Microsoft Bookings has no webhook helper because Graph v1.0 does not support
change-notification subscriptions on Bookings resources.

Your application hosts the endpoint.

unibooking only verifies authenticity.

Example

```ts
import { verifySquareSignature } from "unibooking/webhooks/square";

// The exact raw body, never a parsed-and-re-serialized object.
const body = await request.text();

const ok = await verifySquareSignature({
    signatureKey: process.env.SQUARE_WEBHOOK_KEY!,
    notificationUrl: "https://example.com/webhooks/square",
    body,
    signature: request.headers.get("x-square-hmacsha256-signature") ?? "",
});

if (!ok) {

    return new Response("Unauthorized", {
        status: 401,
    });

}
```

> **Note**
>
> Most verifiers are `async`: always `await` them. Writing
> `if (!verifySquareSignature(...))` negates a Promise, which is always truthy,
> so every request would be accepted as authentic.
>
> Always pass the **exact raw body**. A re-serialized object will not match
> the signature.
>
> Microsoft Graph subscriptions also require a one-time handshake: echo
> `graphValidationToken(url.searchParams)` back as `text/plain` with status 200.
>
> Vagaro does not HMAC-sign payloads: `verifyVagaroToken` is a constant-time
> comparison against a static shared token, not a signature check.

---

# Security

unibooking never stores credentials.

Authentication is always provided by your application.

Supported approaches

✅ OAuth

✅ Refresh tokens

✅ API Keys

✅ Service Accounts

✅ Personal Access Tokens

Credentials can be supplied as

```ts
credentials
```

or

```ts
() => refreshCredentials()
```

allowing automatic token refresh before every request.

---

# Runtime Support

Runs anywhere modern JavaScript runs.

| Runtime | Supported |
|----------|:---------:|
| Node.js 20+ | ✅ |
| Bun | ✅ |
| Deno | ✅ |
| Cloudflare Workers | ✅ |
| Vercel Edge | ✅ |
| Fastly Compute | ✅ |

No Node-specific APIs are required.

---

# Bundle Size

Designed for modern bundlers.

Features

- Tree shakeable
- Zero runtime dependencies
- Native fetch
- Native AbortController
- Native Web Crypto

Import only the adapters you need.

```ts
import { square } from "unibooking/adapters/square";
```

Unused providers are removed by the bundler.

---

# Framework Support

Works with any JavaScript framework.

### Backend

- Express
- Fastify
- NestJS
- Hono
- Koa

### Frontend

- React
- Next.js
- Remix
- Vue
- SvelteKit

### Serverless

- AWS Lambda
- Cloudflare Workers
- Vercel Functions
- Netlify Functions

---

# Frequently Asked Questions

## Does unibooking manage OAuth?

No.

It expects valid credentials.

Your application remains responsible for OAuth flows.

---

## Does it refresh tokens?

It can.

Simply provide credentials as an async function.

```ts
const client = square(async () => {

    return refreshAccessToken();

});
```

---

## Does it store tokens?

Never.

The library is completely stateless.

---

## Does it support recurring bookings?

Only when the provider supports recurring events.

Recurrence is not part of the canonical `Booking` model and has no capability
flag: pass provider-native recurrence fields through `providerOptions`, and read
them back from `booking.raw`.

Apple/CalDAV is the exception: it serializes iCalendar rather than JSON, so
`providerOptions` has nowhere to merge into and is ignored. `updateBooking`
still preserves an existing `RRULE`, and `listBookings` asks the server to
expand each in-window occurrence, but creating a recurring series through this
adapter is not supported.

---

## Can I access provider-specific data?

Yes.

Every booking contains the original provider payload.

```ts
booking.raw
```

---

## Does it support custom providers?

Yes.

The adapter interface is public.

You can build internal adapters for proprietary booking systems.

---

## Is it production ready?

The core, types, errors, retry, pagination, the adapter kit, is stable and
heavily tested.

Per-adapter maturity varies, and it is worth being precise about what the tests
prove. Every official adapter runs the shared conformance suite, which pins the
canonical `Booking` shape, status mapping, error normalization and pagination
against mocked HTTP matched on request path and method. Individual adapters add
wire-format tests for the specific URLs, headers and request bodies where a
detail matters.

What that does **not** prove is that a provider accepts those requests. The
suite mocks the transport, and the mocks are written alongside the adapter, so
a wrong endpoint, a misread response field, or a bad auth header is invisible to
it. An adapter can be fully green and still fail against the real API. **No
adapter is verified against a live tenant**; correctness rests on diffing each
one against the provider's published spec, which is what the audits recorded in
[CHANGELOG.md](CHANGELOG.md) do.

So: treat the widely-used adapters (Google, Outlook, Square, Acuity, Calendly)
as the best-exercised, and validate any adapter against your own tenant before
depending on it, especially the gated ones (Vagaro, Setmore, Boulevard, Zenoti,
Phorest, Mindbody, Wix), whose specs are the only available ground truth.
Discrepancy reports are the most useful contribution you can make.

---

# Why Not Use the Provider SDK Directly?

Because provider SDKs solve different problems.

They expose platform-specific APIs.

unibooking exposes one business API.

| Provider SDK | unibooking |
|--------------|------------|
| Google only | All providers |
| Different payloads | One booking model |
| Different errors | Unified errors |
| Different pagination | Shared helpers |
| Different auth | Common interface |
| Vendor lock-in | Provider agnostic |

---

# Philosophy

unibooking is intentionally **not** an ORM for bookings.

It does **not**

- manage OAuth
- host webhooks
- persist bookings
- synchronize providers
- replace provider SDKs

Instead, it provides one consistent abstraction layer over provider APIs.

Bring your own authentication.

Bring your own persistence.

Bring your own business logic.

We'll handle the API differences.

---

# Contributing

Contributions of all sizes are welcome.

Whether you're fixing a typo, improving documentation, implementing a provider,
or reporting a bug: you are helping make booking integrations easier for everyone.

Start with [CONTRIBUTING.md](CONTRIBUTING.md) (change standards, commit messages,
releases) and the contributor docs in [`docs/`](docs/):
[Architecture](docs/ARCHITECTURE.md) · [Development guide](docs/DEVELOPMENT.md) ·
[Provider reference](docs/PROVIDERS.md).

## Ways to Contribute

- 🐛 Report bugs
- 💡 Suggest new features
- 📚 Improve documentation
- ✨ Add provider adapters
- 🧪 Improve tests
- ⚡ Performance improvements
- 🔒 Security improvements
- 🌍 Translations

---

# Development

Clone the repository

```bash
git clone https://github.com/djlahre0/unibooking.git

cd unibooking
```

Install dependencies

```bash
npm install
```

Run the test suite

```bash
npm test
```

Type checking

```bash
npm run typecheck
```

Lint

```bash
npm run lint
```

Build

```bash
npm run build
```

---

# Project Structure

```text
src/

    adapters/          google.ts, square.ts, outlook.ts, ... (17)

    webhooks/          square.ts, calendly.ts, wix.ts, ... (10)

    oauth/             server-only OAuth helpers: core.ts, google.ts, microsoft.ts, ...

    adapter-kit.ts     defineAdapter(): the adapter authoring toolkit

    http.ts            shared fetch layer, auth, timeouts

    errors.ts          UnibookingError + error normalization

    registry.ts        createRegistry() for dynamic dispatch

    retry.ts           withRetry()

    paginate.ts        listAll() / collectAll()

    types.ts           canonical Booking, Capabilities, BookingClient

    time.ts  tz.ts  availability.ts  ical.ts  caldav.ts  crypto.ts  graph.ts

    index.ts           public barrel

examples/

test/
```

The project is intentionally organized around adapters.

Every provider follows the same architecture.

---

# Adapter Architecture

Every provider implements the same interface.

```ts
AdapterFactory<TCredentials>

↓

BookingClient

↓

Provider Adapter

↓

Provider API
```

This guarantees consistent behavior regardless of the provider.

---

# Writing Your Own Adapter

Need support for an internal booking platform?

Use `defineAdapter` to wire an adapter definition into a callable factory.

```ts
import { defineAdapter } from "unibooking";

export const myAdapter = defineAdapter({

    id: "mangomint",

    // Every flag is required. An optional method (listServices, listCalendars,
    // customers, …) must exist exactly when its flag is true.
    capabilities: {
        availability: true,
        staff: true,
        services: true,
        webhooks: false,
        idempotency: false,
        customers: false,
        serviceCatalog: false,
        staffDirectory: false,
        serviceCatalogWrite: false,
        staffDirectoryWrite: false,
        staffDeactivate: false,
        staffDelete: false,
        serviceDelete: false,
        calendarList: false,
        // …plus the remaining flags; the Capabilities type lists every one.
    },

    baseUrl: "https://api.example.com/",

    auth: (creds) => ({
        headers: { authorization: `Bearer ${creds.token}` },
    }),

    build: (http) => ({

        // Required on every adapter: the cheapest authenticated read, wrapped
        // in probeConnection so a dead grant is returned, not thrown.
        async checkConnection(){ /* ... */ },

        async createBooking(input){ /* ... */ },

        async getBooking(id){ /* ... */ },

        async updateBooking(id, input){ /* ... */ },

        async cancelBooking(id, options){ /* ... */ },

        async listBookings(query){ /* ... */ },

        async searchAvailability(query){ /* ... */ },

    }),

});
```

`build` receives a ready HTTP context (auth, timeouts and error normalization
already wired) and returns the method implementations. Retries are not built in:
wrap the client with `withRetry()`, which knows which methods are safe to retry.

`id` must be one of the `ProviderId` values, so a private integration reuses an
existing id (as above) or casts its own.

Your adapter immediately works with

- withRetry()
- listAll()
- collectAll()
- createRegistry()

without any additional code.

---

# Testing

Every official adapter is validated using the shared conformance suite.

The suite verifies

- Booking lifecycle
- Status mapping
- Error normalization
- Pagination
- Time handling
- Capability consistency
- Provider invariants

This ensures every adapter behaves consistently.

---

# Versioning

unibooking follows Semantic Versioning.

- Patch → Bug fixes
- Minor → New features
- Major → Breaking changes

---

# Browser Support

Modern environments only.

Supported

- Node.js 20+
- Bun
- Deno
- Cloudflare Workers
- Vercel Edge

Legacy browsers are intentionally not supported.

---

# Performance Philosophy

unibooking is designed to stay lightweight.

Goals

- Zero runtime dependencies
- Minimal bundle size
- Fast cold start
- Tree shakeable
- Native platform APIs
- No global state

The library avoids unnecessary abstractions and favors predictable,
transparent behavior.

---

# Roadmap

The roadmap is driven by real-world use cases.

### Providers

- Microsoft Exchange
- HubSpot Meetings
- Shopify Bookings
- Fresha
- SimplyBook.me
- Timify

### Features

- Interactive Playground
- Live API Explorer
- CLI
- Code Generator
- OpenAPI Definitions
- More Examples
- Better Documentation

---

# Community

Questions?

- GitHub Discussions
- GitHub Issues

Found a bug?

Please open an issue.

Have an idea?

Feature requests are always welcome.

---

# Support the Project

If unibooking has saved you time, there are several ways you can help.

⭐ Star the repository

🐛 Report bugs

💡 Suggest features

📖 Improve documentation

🧪 Contribute tests

❤️ Share it with other developers

☕ [Buy me a coffee](https://buymeacoffee.com/djlahre0)

unibooking is free and MIT licensed. Keeping 17 provider integrations correct
as their APIs change takes ongoing time, and a coffee helps fund it.

<a href="https://buymeacoffee.com/djlahre0"><img src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-FFDD00?style=for-the-badge&logo=buymeacoffee&logoColor=black" alt="Buy Me a Coffee" height="40" /></a>

Every contribution, large or small, helps improve the project.

---

# License

MIT

---

<div align="center">

# ⭐ Write Booking Logic Once.

### Connect Anywhere.

**Google Calendar**

**Square**

**Outlook**

**Calendly**

**Wix**

**Mindbody**

**...and more.**

---

Built with ❤️ for developers building the next generation of booking software.

If you found this project useful, consider giving it a ⭐ on GitHub.

**Happy building!**

</div>