# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.0.0] - 2026-11-30

A production audit of the core runtime, every provider adapter, the calendar
flows and the demo. Every fix landed with a test that failed first.

**Upgrading from 1.x:** several fixes change what callers see. A call that used
to succeed while doing the wrong thing may now fail with a clear error: for
example a Vagaro update without a `range`, a Wix or Zenoti reschedule that also
sets a status or title, or an Acuity booking that relied on implicit admin mode.
Error codes for unmapped HTTP statuses, `withRetry`'s handling of creates and
long `Retry-After` waits, Wix's OAuth grant and two id formats changed too. The
`Changed` section lists them, and entries marked **BREAKING** need action.

### Security

- **Outlook and Microsoft Bookings: a forwarded `pageToken` could read another
  mailbox.** The HTTP layer checked only that a followed link stayed on
  `graph.microsoft.com`, so an app using app permissions that passed a
  client's `pageToken` (or `syncToken`) through could be steered to
  `users/{someone-else}/calendarView` or any other Graph collection with its
  own token. A followed link must now address the same mailbox (or booking
  business) and the same resource the call itself requests; anything else is
  `INVALID_INPUT`. Real Graph `nextLink` / `deltaLink` spellings (`users('…')`,
  encoded ids, `delta()`, `beta`) are still followed. A link that names the configured
  mailbox by its directory object id (`users/{guid}/…`) instead of its UPN is
  followed after one `GET users/{userId}?$select=id` per client confirms the id
  (under application permissions that read needs `User.Read.All`; without it,
  following such a link fails with `FORBIDDEN` and says so).
- **BREAKING:** **Acuity: a booking with a `staffId` skipped Acuity's availability check.**
  The adapter booked as an admin whenever a `staffId` was given, and Acuity
  documents that admin bookings disable availability validation: an occupied
  slot was booked anyway. The calendar is now chosen with `calendarID` as a
  client booking, so Acuity refuses a taken slot, and that refusal is reported
  as `CONFLICT` (Acuity sends it as a 400, which used to read as
  `INVALID_INPUT`). Admin mode is opt-in with `providerOptions: { admin: true }`.
- **An id of `..` addressed the parent resource.** Adapters build paths from ids
  (`calendars/{calendar}/events/{id}`), `encodeURIComponent('..')` is still
  `..`, and the URL parser resolves it away: `cancelBooking('..')` sent a
  `DELETE` to the calendar rather than to an event. An app that passes an id
  through from its own request could be steered that way. A relative request
  path with a `.` or `..` segment (the `%2e` spellings included) is now refused
  with `INVALID_INPUT`, before any credential is built or any request is sent.
- **`withRetry` could double-book on most providers.** A create was retried
  whenever an `idempotencyKey` was passed, but only Square, Outlook and Apple
  forward the key; the rest ignore it. A create that timed out after it had
  succeeded was therefore replayed, and booked twice, on exactly the providers
  the README said were protected. `createBooking` is now retried only when the
  adapter honours the key (`capabilities.idempotency`), and `enrollInClass`,
  for which no provider accepts a key, never. `unsafeRetryCreates` still
  overrides both.
- **Provider ids were looked up through `Object.prototype`.** `constructor`,
  `__proto__` or `toString` as a provider id passed `connectionFor`'s
  unknown-provider check and surfaced as the wrong error, or as a raw
  `TypeError` once a record was stored under it. Lookups in `connectionFor` and
  the credential-schema helpers now read own properties only, and the helpers
  answer for an unknown id (no kinds, no required fields, every key secret)
  rather than throwing.
- **A crafted CalDAV event could hang an update.** Re-timing an event read its
  `TZID` with a pattern that backtracked exponentially on a `DTSTART`/`DTEND`
  line with many parameters and no `TZID`: 30 parameters took 16 seconds, each
  further one doubling it. The line comes from the server, so one stored event
  could stall `updateBooking`. The parameters are now split, in linear time.
- **Demo: Next.js 16.2.10 → 16.4.6.** The pinned version carried a critical
  advisory set, including unauthenticated remote code execution through
  `next/og` image responses (the demo's OpenGraph image uses it) and an
  HttpOnly-cookie exposure. `npm audit --omit=dev` is now clean for the demo;
  the library itself has no runtime dependencies. What remains is in the
  Vitest 2 development toolchain only, and needs a major upgrade to clear.
- **Demo: the server no longer follows a provider's redirect to another host.**
  When the demo calls a provider on a visitor's behalf, it pinned the first
  request to the provider's host but then followed any redirect, and the
  runtime re-sends every header except `Authorization` and `Cookie`: a redirect
  from a provider host would have carried a visitor's API key (several
  providers send it in another header or the query string) to whoever it named.
  Server-side calls now follow redirects only within the same origin (and
  between iCloud's own hosts for Apple), and refuse any other before sending
  anything. A refused redirect is reported as such (not as
  a generic network error) and is not marked retryable.

- **Demo: the explorer can no longer be framed.** It holds pasted provider
  tokens in its form fields, and a page that framed it could steer a visitor's
  clicks onto "Create booking" with their credentials loaded. Every route now
  sends `Content-Security-Policy: frame-ancestors 'none'`, `X-Frame-Options:
  DENY`, `X-Content-Type-Options: nosniff`, a referrer policy and a permissions
  policy.

### Changed

- **BREAKING:** **HTTP statuses with no explicit mapping are no longer retried.** 408 is
  `TIMEOUT` and 425 `RATE_LIMIT` (both retried); 501 is `UNSUPPORTED`; every
  other 4xx is `INVALID_INPUT`; 5xx stays `UPSTREAM`. Before, all of them were a
  retryable `UPSTREAM`, so a request that could never succeed was re-sent with
  backoff (Wix's documented 428 on contact delete among them).
- **BREAKING:** **`withRetry` no longer retries before the server's `Retry-After`.** A wait
  longer than `maxDelayMs` is thrown as `RATE_LIMIT` with `retryAfterMs`, for
  the caller to honour; it used to wait `maxDelayMs` and re-send inside the
  server's window, extending the throttling.
- **BREAKING:** **Wix OAuth uses the grant Wix documents.** `exchangeCode(instanceId)` posts
  `client_credentials` with `instance_id` and gets a 4-hour token. Wix issues no
  refresh token, so the instance id comes back as `refreshToken` and `refresh`
  re-mints with it, which keeps `withAutoRefresh` and `connectionFor` working. A
  stored legacy Wix refresh token will not renew: call `exchangeCode` once.
- **BREAKING:** **Id formats.** Booker class ids are `<ClassInstanceID>@<start>` (bare ids are
  still accepted within ±90 days); a waitlisted Mindbody enrolment is
  `waitlist:<classId>:<clientId>`.
- **Square `listCategories()` returns every category** across all pages, and
  no `nextPageToken`.
- **BREAKING:** **Calendly `listBookings({ customerId })` takes the invitee's email** (sent as
  `invitee_email`); any other value is `INVALID_INPUT`.
- **`typesVersions` in `package.json`** lets TypeScript projects on
  `moduleResolution: node` resolve the subpath types
  (`unibooking/adapters/*`, `/oauth/*`, …).
- `tokenFetch` in `unibooking/oauth/core` resolves `{ res, text }` rather than a
  `Response`: the body has to be read inside the timeout. It is an internal
  helper of the OAuth clients, reachable only by deep import.
- The package declares where to support it (`funding` in `package.json`, and
  `.github/FUNDING.yml` for the repository's Sponsor button).

### Fixed

- **Booker `getBooking` reported `NOT_FOUND` when its 40-page search ran out**
  on a busy location. It throws `UNSUPPORTED` saying the search was cut short.
- **A Calendly reschedule could book twice under `withRetry`.** When the request
  that creates the new booking lost its answer, the whole reschedule was re-run.
  That case is now a non-retryable `CONFLICT` naming the original booking (which
  is left uncancelled), so the caller can check before trying again.
- **`withRetry` reported a failed cancel as done after an HTTP 408.** A 408 says
  the server did nothing, so a 404 on the retry is now reported as `NOT_FOUND`;
  only a failure that may have reached the server (no response, 5xx) lets a
  later 404 count as success.
- **Boulevard keeps booking if its schema has no `Location.tz`.** The timezone
  lookup falls back to the caller's offset instead of failing the booking.
- **`listBookings` ignored `staffId` and `customerId` on seven adapters**
  (Microsoft Bookings, Calendly, Setmore, Zenoti, Vagaro, Booker and Bookeo),
  returning everyone's bookings for "this customer's history". Each now applies them, server-side where the
  provider can and on every page otherwise, keeping `nextPageToken`.
- **Phone-only customers were created again on every booking** in Phorest, Wix,
  Zenoti, Boulevard and Microsoft Bookings: the lookup ran only with an email.
  They are looked up by phone now. Setmore reuses a customer only when the
  match is verified (email or phone, else full name), where it used to take the
  first customer with the same first name.
- **Microsoft Bookings**
  - Availability was an hour late for most of the year in any zone with
    daylight saving: Graph labels times with a Windows display name, which fell
    back to its fixed standard offset. Windows display names and ids now map to
    IANA zones (the CLDR table), which also corrects two Windows ids that were
    an hour off all year and nine that did not resolve at all.
  - `createBooking` ignored `customer.id`, so Graph created a new customer for
    every booking. It is sent as `customerId`, and read back.
  - `customers.findOrCreate` dropped the phone, and created a duplicate when its
    bounded scan ran out; it now throws `UNSUPPORTED` instead.
  - `searchAvailability` ignored `serviceId`.
- **Outlook**
  - `cancelBooking` with a reason failed for an event the user does not
    organise, or one with no attendees: Graph's `/cancel` is organizer-only. It
    falls back to deleting the event there.
  - A mailbox that `getSchedule` left out of its answer was treated as free.
  - The `watchBookings` subscription resource was sent URL-escaped.
- **Google**
  - `deleteCalendar` let the primary calendar through under its email id, and
    gave an opaque error for a calendar the user does not own. Both are refused
    clearly before anything is sent; renaming a calendar the user does not own
    sets the user's own name for it.
- **Apple / CalDAV**
  - Repeating events with a `TZID` were an hour off after a DST change on
    servers that do not expand recurrences (the fallback stepped in UTC), and a
    moved occurrence of such a series was listed twice. Expansion now follows
    the zone's wall clock.
  - Discovery falls back to `/.well-known/caldav` (RFC 6764), so a server's root
    URL works as `baseUrl`.
  - An occurrence of a repeating event with no duration could not be read,
    updated or cancelled by its id.
- **Acuity**
  - `listBookings` returned the newest 100 appointments, newest first, and
    silently dropped the rest. It pages oldest first now, with a
    `nextPageToken`.
  - Date windows were read in the caller's offset, missing the evening or
    morning of the account's own day at the edges; classes were looked up by
    UTC month and reported `NOT_FOUND` near a month end.
  - A one-word name and enrolment `notes` (which Acuity drops outside admin
    mode) are refused up front instead of failing upstream or vanishing.
  - Basic auth encodes UTF-8.
- **Boulevard**
  - Bookings and reschedules used the caller's offset as the location's wall
    clock: a UTC time booked a Pacific salon seven hours late. The location's
    zone is now used, from the new `credentials.timezone` or read from
    Boulevard once per call.
  - Every real reschedule failed: Boulevard answers with one object where the
    adapter expected a list.
  - `findOrCreate` no longer invents a "Guest" surname, and `customers.get` is a
    direct lookup instead of a capped walk that could miss a client.
- **Booker**: business hours came back empty (Booker sends `/Date(...)/` times);
  class lookups only saw ±90 days; paging stopped at the first short page; date
  filters are sent in the `/Date(ms)/` form the API uses.
- **Square**: a one-word rename kept the old surname; `customers.list` ignored
  `phone` when `email` was also given; `categoryId` reads Square's current
  `categories` / `reporting_category` fields rather than the deprecated
  `category_id`.
- **Mindbody**: `waitlistCapacity` reported the online-booking limit; cancelling
  a waitlisted enrolment called the class-removal endpoint instead of the
  waitlist's; enrolment `notes` were silently dropped (now refused).
- **Calendly**: rescheduling an event with several invitees cancelled all of
  them (now refused); a failed read after a reschedule's create made a retry
  book twice; times were sent in the caller's offset instead of UTC.
- **Zenoti**: cancelling one appointment cancelled every appointment and
  purchase on its invoice. The invoice is now checked first and a shared one is
  refused with `CONFLICT`; `comments` is always sent.
- **Setmore**: availability asked for the wrong days when the range's offset
  differed from its `timezone`, and was cut at Setmore's slot limit without a
  word (now `slot_limit` is sent and a cut-off day is an error).
- **Wix booking times were the business's local wall clock, not instants.**
  Wix documents `bookedEntity.slot.startDate` / `endDate` as local time strings
  read with `slot.timezone`; the adapter returned them as `range.start` /
  `range.end`, so every Wix booking was off by the business's UTC offset, and
  `listBookings` trimmed its window against the wrong times. Times now come from
  the booking's UTC `startDate` / `endDate` (or the slot's time converted in its
  zone), `range.timezone` carries the slot's zone, and course bookings map
  instead of failing. When a booking or reschedule names a timezone, the slot
  time is written as that zone's own wall clock with its offset, which is the
  same instant whichever way Wix reads it; an unknown zone is `INVALID_INPUT`.
- **BREAKING:** **Wix and Zenoti reschedules** refuse `title`, `description` and `location`,
  which they would have dropped; Wix's later list pages send only the cursor,
  as Wix requires, and its date filters are sent in UTC.
- **`withRetry` reported a successful cancel as `NOT_FOUND`** when the first
  attempt's response was lost and the retry found the booking gone.
- **Refresh tokens**: two `withAutoRefresh` instances for one grant (e.g. two
  concurrent `connectionFor` calls) both spent the refresh token, and a provider
  that rotates them (Calendly) refused the second, so a healthy tenant looked
  revoked; a failed `onRefresh` dropped a rotated token for good;
  `connectionFor` wrote back a stale copy of the record over concurrent edits.
  Within one process, a refresh is now shared by every instance of the grant,
  and if its write fails the new tokens are handed to the next instance (for up
  to an hour, or until they expire) instead of the retired refresh token being
  spent again. `onRefresh` is retried up to three times within a call, so it may
  run more than once with the same tokens and should be idempotent.
- **By-id fallbacks reported `NOT_FOUND` for records past their 20-page walk.**
  They throw `UNSUPPORTED` when the walk was cut short.
- **Smaller**: a blank or non-string credential counted as present; a stale
  `fields.accessToken` could win over the stored token; `addMinutes` dropped
  fractional seconds; the dot-segment guard missed segments wrapped in spaces or
  control characters; an unread `parse: 'none'` response body held its socket.
- **`timeoutMs` did not cover the response body.** The timer was cleared as
  soon as the headers arrived, so a response whose body then stalled was
  awaited for ever, and a connection dropped mid-body escaped as a raw
  `TypeError` that `withRetry` could not retry. The timeout now runs until the
  body has been read: a stalled body is `TIMEOUT`, a broken one `NETWORK`. The
  same holds for OAuth token requests.
- **`timeoutMs: Infinity` aborted every request.** `setTimeout` reads
  `Infinity`, `NaN` and anything above 2^31−1 as about 1ms. `0`, a negative
  number, `NaN` and `Infinity` now mean no timeout, and larger values are
  clamped.
- **Wall-clock times inside a DST change resolved differently by hemisphere.**
  `localToInstant` (CalDAV `TZID` times, Microsoft Graph, Mindbody, Booker,
  Setmore, Wix) read a time that does not exist with the offset after the gap
  in zones west of UTC, and a time that happens twice as its second occurrence
  in zones east of it. Both now follow RFC 5545 §3.3.5, as `zonedToInstant`
  already did: the offset before a gap, the first occurrence of an overlap.
  Only times inside a transition hour change.
- **An instant with milliseconds produced a fractional offset.**
  `zoneOffsetMinutes` returned 329.99 rather than 330 for `…:00.500Z` in
  Asia/Kolkata, which formatted as `+05:29.99…` and reached Mindbody, Wix and
  Booker requests as a malformed time.
- **Impossible dates were accepted.** `isInstant` and `assertValidRange` let
  `2026-02-31T10:00:00Z` through, because `Date.parse` rolls it over into March,
  so a booking silently landed on another day. A day that does not exist in its
  month is now rejected.
- **`verifyWixWebhook` threw on a body that was not a string.** It returns
  `null`, as it does for a malformed token and as the other verifiers do.
- **Google: a throttled account was reported as disconnected.** Google Calendar
  signals rate limits as HTTP 403 with reason `rateLimitExceeded`,
  `userRateLimitExceeded` or `quotaExceeded`. Those mapped to `FORBIDDEN`, which
  `withRetry` never retries and which `checkConnection` reads as a dead
  connection: a healthy, busy account came back `{ ok: false }` and a consumer
  following the README would have disconnected it. They are now `RATE_LIMIT`, so
  retries back off and `checkConnection` throws rather than passing a verdict.
  A real permission 403 is unchanged.
- **Google `listBookings({ status: 'cancelled' })` always returned nothing.**
  Google leaves cancelled events out unless asked, so the filter had nothing to
  match. The query now sends `showDeleted` for that status; a cancelled entry
  Google returns with no times is skipped.
- **Google `createCalendar` / `updateCalendar` rejected a bad colour after the
  write.** The colour was checked once the calendar had been created or renamed,
  so the caller got `INVALID_INPUT` for a change that had happened, and a retry
  made a second calendar. It is checked before any request.
- **Outlook availability treated an unreadable mailbox as free.** `getSchedule`
  marks a mailbox it could not read with an `error` and no items; only the first
  entry was read and the error ignored, so the whole window came back bookable.
  That is now `UPSTREAM`, and with several `schedules` a slot is free only when
  it is free in all of them.
- **Apple / CalDAV: credentials outside Latin-1 threw, and accented ones were
  rejected.** Basic auth was built with `btoa` on the raw string, which throws
  above U+00FF and sends Latin-1 instead of UTF-8 below it. It now encodes the
  UTF-8 bytes (the helper Phorest already used, now shared).
- **Apple / CalDAV: a long-running series vanished from `listBookings`** on a
  server that does not expand recurrences. The fallback counted its 1000
  candidates from `DTSTART`, so a daily event older than about three years
  expanded to nothing. It now starts at the window, with `COUNT` still counted
  from `DTSTART`. On the same servers an override outside the window is no
  longer returned, and a rescheduled occurrence is listed once (it appeared at
  both its old and new time).
- **Apple / CalDAV: an updated event ended with a blank line.**
- **Square `checkConnection` answered `ok` for a location the token cannot
  reach.** When `locationId` was not among the account's locations the probe
  fell back to the first one and reported it, hiding the one failure the check
  exists to find: every booking call is scoped to `locationId` and would fail.
  It now returns `{ ok: false, reason: 'NOT_FOUND' }` naming the location.
- **Square: a retried create for a name-only customer was refused.** A customer
  with no email or phone was created under a random key, so a retry carrying
  the caller's `idempotencyKey` made a second customer and replayed the booking
  key with a different `customer_id`, which Square rejects as a reused key: an
  error for a booking that already existed, and two orphan customers. The
  customer key is now derived from the request's `idempotencyKey` when there is
  one. Two walk-ins of the same name are still kept apart.
- **Wix: an unknown booking id was a retryable `UPSTREAM`.** `cancelBooking` and
  `updateBooking` now throw `NOT_FOUND`, as `getBooking` does, so `withRetry` no
  longer re-runs a lookup that cannot succeed.
- **Wix `listBookings` returned a booking starting exactly at `range.end`.** The
  range is half-open everywhere else, so that booking appeared in two adjacent
  windows. It now belongs only to the window it starts in.
- **BREAKING:** **Wix and Zenoti `updateBooking` dropped `status` when `range` was given.**
  `updateBooking(id, { range, status: 'cancelled' })` rescheduled a booking the
  caller asked to cancel and reported success. The pair is now refused with
  `INVALID_INPUT` before anything is sent; reschedule and cancel are two calls.
- **Zenoti `listBookings` could ask for eight days.** The 7-day cap was checked
  on the span between the two instants, but the request is made of whole dates
  with an exclusive end, so seven days starting at 10:00 touched eight dates.
  The cap is now applied to the dates actually sent.
- **Vagaro `updateBooking` without a `range` moved the appointment.** Vagaro
  returns times in UTC and expects business-local time on writes, and
  `startTime` is required on every update, so a title-, note- or staff-only
  update wrote the UTC time back as local and shifted the appointment by the
  location's offset. **BREAKING** for those calls: an update without a `range`
  (or a `providerOptions.startTime`) is now refused with `INVALID_INPUT`, since
  the adapter cannot know the location's offset.
- **Demo: a blip at the token endpoint signed the user out of My Calendar.**
  Every failed token refresh was treated as a revoked grant, so a timeout, rate
  limit or 5xx from Google's or Microsoft's token endpoint cleared the session.
  Only a refusal does now; a transient failure is reported as itself and the
  session survives it.
- **Demo: a session outlived its OAuth app and got stuck.** After "Change
  setup" (or a redeploy without the env vars) every call from an existing
  session failed with `Google sign-in is not configured`, and the session was
  never cleared. A token that has not expired now keeps working, and a refresh
  the removed app can no longer do asks the user to reconnect.
- **Demo: words run together in 18 places.** Next's compiler drops the leading
  space of a JSX text node that spans several lines and contains an HTML entity,
  so the real build read "Saved on this device.These credentials…". Those spaces
  are now written as `{' '}`, and a test checks the source for the pattern,
  because the unit tests compile JSX differently and could not see it.
- **Demo: a write button came back to life mid-request.** One shared "loading"
  value meant a call in another tab re-enabled Create while the create was in
  flight, and a second click booked twice. In-flight state is now tracked per
  section. An answer that arrives after the provider was switched is also
  dropped rather than shown under the new provider's heading.
- **Demo: a saved credential that is not a string no longer breaks provider
  selection.**
- **Demo: Create Booking can send a customer phone and provider options.** With
  Acuity no longer booking as an admin by default, the form needed a way to opt
  in: the new Advanced box takes `providerOptions` as JSON (`{"admin": true}`),
  and the phone field reaches providers that match or require it.

## [1.0.0] - 2026-09-28


### Added

- **Client records: `customers.list / get / create / update / delete`.** Each
  behind its own flag (`customerDirectory`, `customerWrite`, `customerDelete`),
  returning the new `CustomerRecord` whose `id` is the provider's stable id: 
  what an import/link layer keys on. Square and Microsoft Bookings (all five),
  Wix (all five; update merges onto the contact's current `info` and
  `revision`), Phorest and Zenoti (no delete: neither API has one), Boulevard
  (read only). `customers.get` falls back to a bounded walk of
  `customers.list` where a provider has no by-id endpoint.
  **BREAKING** for custom `defineAdapter` consumers: add the three flags.
- **`getCalendar(id)`** wherever `calendarList` is true, and
  **`createCalendar` / `updateCalendar` / `deleteCalendar`** (`calendarWrite`)
  on Google, Outlook and Apple (CalDAV `MKCALENDAR` / `PROPPATCH` / `DELETE`,
  confined to the account's own calendar home). **BREAKING** for custom
  `defineAdapter` consumers: add `calendarWrite`.

- **Full staff & service CRUD, and assigning staff to services.** New optional
  client methods, each behind its own capability because providers genuinely
  differ:
  - `getService(id)` / `getStaff(id)`, on every provider that can list them.
    Square and Microsoft Bookings use their by-id endpoints; the rest page
    through the list and throw `NOT_FOUND` when it isn't there.
  - `deleteService(id)` (`serviceDelete`): Square and Microsoft Bookings. On
    Square only the one variation is deleted, unless it is the item's last.
  - `deleteStaff(id)` (`staffDelete`): Microsoft Bookings. Square has no
    team-member delete.
  - `assignStaffToService` / `unassignStaffFromService`
    (`staffServiceAssignmentWrite`): Square and Microsoft Bookings. Idempotent;
    both return the service with its updated `staffIds`.
  - `updateService(id, { active })` / `updateStaff(id, { active })`: change
    status in the same call as other fields, on every adapter alike (other
    fields first, then the status). Where staff have no inactive state
    (`staffDeactivate` false, e.g. Microsoft Bookings) `active` throws
    `UNSUPPORTED` instead of being silently dropped.
  - **Microsoft Bookings** gains service and staff writes (`createService`,
    `updateService`, `setServiceActive` via `isHiddenFromCustomers`,
    `createStaff`, `updateStaff`) and reports `Service.staffIds`
    (`staffServiceAssignment`), with the `staffId` / `serviceId` list filters.

- **Multi-tenant connections**: `unibooking/connections`, a new server-only
  subpath for consumers running many tenants against many providers.

  - `ConnectionStore` is an interface you implement against your own database.
    The library defines the port and ships no implementation: it still stores
    nothing, and still supplies no credential of its own.
  - `connectionFor({ tenantId, provider, store, app })` returns a ready
    `BookingClient` for one tenant's stored connection, wiring the per-provider
    OAuth client and credential mapping that every consumer previously
    hand-wrote for all 17 providers.
  - A refreshed token is persisted through `store.put` **before** the request
    goes out, so a failed write aborts the request instead of continuing with
    tokens your database never received, which is how a rotated refresh token
    gets lost permanently. A rejected refresh leaves the stored token untouched.
  - A fresh client per call, with no cross-tenant cache: a cache keyed wrong
    hands one tenant another's credentials.

  The module is server-only because it imports `unibooking/oauth/*`. A test
  asserts the package root has no transitive `oauth` import, so the root stays
  usable in a browser.

- **Credential schema at the package root**: `PROVIDER_CREDENTIALS`,
  `requiredCredentials()`, `matchCredentialSet()`, `isSecretField()` and
  `authKinds()`. Declares, per provider, which fields are required, which are
  optional and which are secret, so a consumer can render their own connect
  form without re-deriving it from the README. Metadata only; no values.

  `required` mirrors each adapter's own credential type and is tested against
  it. Acuity is the one provider with two alternatives (HTTP Basic **or** an
  OAuth token), which `PROVIDER_CREDENTIALS` expresses as two credential sets.

  The README gains a generated required-credentials table, checked by
  `test/readme-credentials.test.ts`, and guidance on encrypting credentials at
  rest, which remains the consumer's responsibility, by design.

- **New provider: Booker** (Mindbody Booker, booker.com): a distinct product
  from the already-supported **Bookeo** (bookeo.com), despite the near-identical
  name. Bookings (create, read, cancel, list), treatments as services, employees
  as staff, categories, business hours, and group classes with enrollment.

  Two time hazards drive its implementation, and both are load-bearing:

  1. Booker serialises datetimes in .NET form, `/Date(1758067200000-0500)/`.
  2. **Booker's server always speaks Eastern Time.** That epoch, rendered in
     `America/New_York`, is the *business's local wall clock*, not the real
     instant. Recovering a true instant means rendering in Eastern, taking those
     wall-clock digits, and re-anchoring them in the location's own zone; writes
     invert the same transform. Pass the location's IANA `timezone` or every
     time is out by the Eastern offset difference.

  `searchAvailability` reports `UNSUPPORTED`: Booker's appointment (non-class)
  slot endpoint is not publicly documented, and guessing at it would be worse
  than saying so. **Class** availability works: use `listClasses()`.
  `updateBooking` likewise reports `UNSUPPORTED`; Booker documents only confirm
  and cancel, and silently confirming an appointment the caller asked to move
  would be a worse answer than refusing. Cancel and rebook instead.

- **Staff ↔ service assignments.** Where
  `capabilities.staffServiceAssignment` is true (Square, Acuity), `Service`
  carries `staffIds`, the `Staff.id` values that can perform it, and both list
  queries take the matching filter: `listServices({ staffId })` and
  `listStaff({ serviceId })`.

  `staffIds` distinguishes "nobody is assigned" (`[]`) from "the provider did
  not say" (`undefined`); collapsing the two would turn an unanswered question
  into a definite no.

- **`listCategories()` and the canonical `ServiceCategory` type**
  (`capabilities.serviceCategories`) on Square and Acuity, plus a
  `categoryId` filter on `listServices`. Every `ServiceCategory.id` joins onto
  `Service.categoryId`. Square has real catalog category objects; Acuity names
  categories without ids, so there the name *is* the id, and `categoryId` is
  set to the same string so the join holds on both.

- **`getBusinessHours()` and the canonical `BusinessHours` type**
  (`capabilities.businessHours`) on Square: the recurring weekly opening
  pattern as `{ dayOfWeek, start, end }` wall-clock periods plus the location's
  IANA zone.

  These are weekly patterns, not instants: anchor them with `zonedToInstant`.
  Periods are sorted Monday-first then by start time, a closed day has no
  period, and two on one day are a split shift. A malformed period is dropped
  rather than emitted as a window nobody can place, with the original left in
  `raw`. Opening hours are not availability: they say when the business is
  open, while `searchAvailability` says whether a slot is bookable.

- **Group classes: `listClasses()`, `getClass()` and `enrollInClass()`** on
  Mindbody and Acuity, behind the new `classCatalog` / `classEnrollment` /
  `classWaitlist` capability flags. A `ClassSession` is one scheduled occurrence
  of a class: capacity, spots taken, waitlist counts and an authoritative
  `full` flag; the class *definition* stays an ordinary `Service`.

  ```ts
  const { classes } = await client.listClasses!({ range });
  const booking = await client.enrollInClass!({ classId: classes[0]!.id, customer });
  await client.cancelBooking(booking.id);
  ```

  Enrolling returns an ordinary `Booking` carrying `classId`, so cancelling,
  listing, retrying and paginating all reuse the booking lifecycle rather than a
  parallel one. Providers with no group-class concept (Google, Outlook, Apple,
  Square, Calendly, Microsoft Bookings and the rest) declare the flags false and
  omit the methods.

  `full` is deliberately not derived from `capacity - booked`: a provider can
  report a class as closed while spots remain (cancelled, already started,
  staff-only), and only its own flag knows.

- **Conflict prevention on enrollment.** A full, cancelled or finished class
  throws `CONFLICT` *before* the write, instead of surfacing whatever the
  provider says after the fact. `allowWaitlist: true` joins the waitlist where
  `capabilities.classWaitlist` is true (Mindbody), yielding
  `status: 'waitlisted'`; where it is false (Acuity), a full class still throws
  and the message says the provider has no waitlist.


- **`listCalendars()` and the canonical `Calendar` type** on Google, Outlook and
  Apple (`capabilities.calendarList`). Each `Calendar.id` is exactly what that
  adapter takes to target the calendar: Google/Outlook `calendarId`, Apple
  `calendarUrl`: along with `name`, `timezone`, `primary`, `readOnly` and
  `color`. The same terminal-page `limit` backstop as `listServices` applies, and
  `withRetry` retries it as a read.

  ```ts
  const { calendars } = await google({ accessToken }).listCalendars!();
  const work = google({ accessToken, calendarId: calendars[1]!.id });
  ```

- **Apple CalDAV discovery: `calendarUrl` is now optional.** `listCalendars()`
  walks `current-user-principal` → `calendar-home-set` → the home collection
  (RFC 4791/5397) from the server root: iCloud by default, any CalDAV server via
  `options.baseUrl`, so an Apple ID and an app-specific password are all a
  caller needs. `checkConnection()` works without a calendar too. Event
  operations without `calendarUrl` fail fast with `INVALID_INPUT` naming
  `listCalendars()`, before any request.

- **`description`, `location` and `allDay` on events** (`Booking`,
  `CreateBookingInput`, `UpdateBookingInput`), mapped by the calendar adapters:
  Google `description`/`location`/`start.date`, Outlook `body`/`location`/
  `isAllDay`, iCal `DESCRIPTION`/`LOCATION`/`VALUE=DATE`. All-day dates are the
  calendar dates of `range.start`/`range.end` **as written in the caller's
  offset**, end exclusive; they read back as UTC midnights with
  `allDay: true`. Updates switch timed ↔ all-day cleanly (Google nulls the
  other form; `patchICS` rewrites the value type). An empty string clears a
  field. Outlook all-day reads are correct whether Graph reports midnight or
  converts the event into UTC. Booking platforms ignore the fields, like `notify`.

- **`zonedToInstant()` / `instantToZoned()`**: wall-clock date and time in an
  IANA (or Windows) zone ↔ canonical instant:
  `zonedToInstant('2026-09-21T10:00', 'Asia/Kolkata')` →
  `'2026-09-21T10:00:00+05:30'`. DST gaps resolve forward, overlaps to the
  earlier instant, and an unknown zone throws `RangeError` rather than falling
  back to UTC.

- `sha256Hex()` in the crypto helpers, for deriving stable, bounded-length keys
  from arbitrary input, not for signing.

- **Demo: 📆 My Calendar.** Connect Google or Outlook with one click (OAuth +
  PKCE through `unibooking/oauth`), or Apple iCloud with an app-specific
  password, then pick a calendar and create, read, update and delete events with
  date, start/end time, timezone, all-day, location and description. Tokens are
  sealed (AES-256-GCM) into an HttpOnly cookie and refreshed automatically with
  `withAutoRefresh`; the demo server stores nothing. The deployer sets the OAuth
  app credentials once through environment variables (see
  `demo/.env.example`); without them the tab explains what is missing and the
  explorer tabs keep working.

### Changed

- **BREAKING: `Capabilities` gains the required `staffDeactivate`,
  `staffDelete`, `serviceDelete` and `staffServiceAssignmentWrite` fields**, and
  `staffDirectoryWrite` now covers `createStaff` / `updateStaff` only;
  `setStaffActive` moved to `staffDeactivate` (Square keeps it). Custom
  `defineAdapter` consumers add the four as `false`.

- **BREAKING: `Capabilities` gains the required `staffServiceAssignment`,
  `serviceCategories` and `businessHours` fields.** Custom `defineAdapter`
  consumers add all three as `false`; every shipped adapter declares them.

- **BREAKING: `Capabilities` gains the required `classCatalog`,
  `classEnrollment` and `classWaitlist` fields.** Only custom adapters built
  with `defineAdapter` are affected: add all three as `false`. Every shipped
  adapter already declares them.

- **BREAKING: `BookingStatus` gains `'waitlisted'`.** The union widened, so an
  exhaustive `switch` over booking statuses no longer compiles until the new arm
  is handled. Only `enrollInClass` produces it.

- `Booking` gains an optional `classId`, set only on class enrollments.



- **Square now reports Appointments *plan* limits as `UNSUPPORTED` rather than
  `AUTH`/`FORBIDDEN`.** Two Square failures are about the seller's subscription,
  not their credentials, and both were observed live:

  - `401 UNAUTHORIZED: "Merchant not onboarded to Appointments"` on every
    Bookings call, when the seller has no Appointments subscription.
  - `403 FORBIDDEN: "Merchant subscription does not support write operations."`
    on booking creates/updates/cancels, when the seller is on the **free**
    Appointments plan. Availability search and booking reads still work.

  Read literally those became `AUTH` and `FORBIDDEN`: two of the three codes
  this library treats as "these credentials no longer work", so a merchant on
  the wrong plan would have a healthy integration torn down and be sent through
  a re-auth that could not possibly fix it. Both now report `UNSUPPORTED`, with
  a message naming the cause and the remedy. A genuinely bad or revoked token is
  untouched and still reports `AUTH`.

- `HttpConfig.parseError` may now return a canonical `code` to override the one
  the HTTP status implies, for the cases where a provider's status is actively
  misleading. Additive and optional: omitting it keeps the status-derived
  default, so no other adapter changes behaviour.

- **BREAKING: `Capabilities` gains the required `calendarList` field.** Only
  custom adapters built with `defineAdapter` are affected: add
  `calendarList: false` (or `true` alongside a `listCalendars` method). Every
  shipped adapter already declares it.

- **Outlook writes honor `range.timezone`.** When the zone resolves, `start`/`end`
  are sent as wall-clock time plus that zone (Graph accepts IANA and Windows
  names), so Outlook shows the event in the zone the user picked instead of
  UTC. An unresolvable zone keeps the previous UTC write. Outlook event requests
  also ask for plain-text bodies (`Prefer: outlook.body-content-type="text"`),
  so `description` never carries Outlook's HTML wrapper.

- `HttpRequest.onResponse` now also receives the response `url` (after
  redirects, falling back to the requested URL). Additive.

- OAuth configs take `timeoutMs` (default 15000, like `ClientOptions.timeoutMs`),
  and `wixOAuth` / `setmoreOAuth` take the same injectable `now` clock as every
  other OAuth client. Additive.

### Security

- **A `pageToken` could send the Graph bearer token to any host.** Outlook and
  Microsoft Bookings page by following the full `@odata.nextLink` URL they hand
  out as `nextPageToken` (and Outlook's `syncToken` is a full `deltaLink`), and
  the HTTP layer sent the credentials to whatever absolute URL a path named. A
  consumer passing a `pageToken` through from its own request (a query string,
  a form) could therefore be made to deliver the user's access token to an
  attacker's server. The HTTP layer now refuses, before building any
  credential: a request whose URL is off the base URL's host. Only the Apple
  / CalDAV adapter opts out (`defineAdapter({ allowCrossOrigin: true })`),
  because iCloud serves calendars from partition hosts learned at discovery;
  its caller-supplied calendar URLs are already confined to the account's own
  calendar home. **BREAKING** only for a custom `defineAdapter` that relied on
  requesting absolute URLs on another host: set `allowCrossOrigin`.

### Fixed

- **Paged lists that never handed out a next page.** Anything past the first
  page was unreachable: through the list itself and through the
  `getService` / `getStaff` / `customers.get` fallbacks that walk it:
  - Mindbody `listServices`, `listStaff`, `listClasses` (100 per page) now
    return the next offset from `PaginationResponse.TotalResults`.
  - Phorest `listServices`, `listStaff` read only page 0 at the default size;
    they now page with `page` / `size` and `page.totalPages`.
  - Zenoti `listServices`, `listStaff` accepted a page token but never returned
    one; a full page now hands out the next.
  - Boulevard `listServices`, `listStaff` queried their connections without
    `first` / `after`; they now page by cursor like `listBookings`.

- **Setmore `listBookings({ limit })` dropped bookings.** The limit was applied
  to every page, including one with a cursor, so the bookings between the cut
  and the next page were never returned. It now trims only the last page.

- **Booker `getBooking` reported real appointments as `NOT_FOUND`.** It read
  one page of 500 from an 800-day window, which at a busy location covers a few
  weeks. It now pages through the window. `listBookings` also now validates its
  range (`INVALID_INPUT`) before any request, like every other adapter.

- **Square `updateBooking({ serviceId })` could never land.** The new service
  was written onto the current segment together with the OLD service's
  `service_variation_version` and duration, which Square rejects. The new
  service's catalog version is now read and pinned, and its own duration
  applies.

- **Microsoft Bookings `updateBooking({ status })` silently did nothing** for
  any status other than `cancelled`. Every status is now `INVALID_INPUT`, as
  documented. A `pageToken` that is not an `@odata.nextLink` is now refused on
  `listServices` / `listStaff` / `customers.list` too, instead of being sent
  as `$skiptoken` and returning page 1 forever.

- **Calendly reschedule lost the new booking when the cancel step failed.** The
  new event is booked before the old one is cancelled; a failed cancel threw
  the raw error, so the caller never learned the new id, and a retryable one
  let `withRetry` run the whole reschedule again and book a third time. It now
  throws `CONFLICT` naming both ids.

- **Vagaro availability silently dropped a day.** A range under 31 days can
  touch 32 dates; the per-day loop stopped at 31 without saying so. It now
  throws `INVALID_INPUT`, as Acuity does.

- **OAuth token requests could hang forever.** They had no timeout, unlike
  every adapter request, and under `withAutoRefresh` every request waiting on
  that refresh hung with it. They now time out as `TIMEOUT`.

- **Phorest lists read nothing from a live account.** The documented paged
  shape is `_embedded: { clients: [...] }` (a named list), but it was read as a
  bare array, so every list came back empty, and `customers.findOrCreate`
  never found an existing client, creating a duplicate on every call. Both
  shapes are now accepted.

- **Microsoft Bookings `listServices()` / `listStaff()` paging returned page 1
  forever.** The `nextPageToken` handed out is the full `@odata.nextLink`, but
  it was sent back as `$skiptoken=<url>`, which Graph silently ignores; so
  `listAll` repeated the first page up to its cap. The link is now followed
  verbatim, as `listBookings` already did.

- **`withRetry` dropped the new client methods.** `getService`, `getStaff`,
  `deleteService`, `deleteStaff`, `assignStaffToService` and
  `unassignStaffFromService` vanished from a wrapped client; they are now
  forwarded (all retry-safe: reads, deletes and idempotent assignment).

- **Square `listCategories()` 404'd on every account.** It posted to
  `catalog/search-catalog-objects`, which does not exist; Square's
  SearchCatalogObjects is `POST /v2/catalog/search`.

- **Square `createBooking` no longer demands `service_variation_version`.**
  When `providerOptions.service_variation_version` is omitted, the adapter now
  reads the variation's current version from the catalog (one extra
  `GET catalog/object/{serviceId}`) instead of rejecting the call. Previously a
  plain canonical `createBooking({ serviceId, staffId, … })` could never succeed
  without digging the version out of a raw availability slot. Passing it still
  works and skips the lookup.

- **Square catalog writes were broken outright.** `createService`,
  `updateService` and `setServiceActive` read the upsert reply from `object`,
  but Square's `UpsertCatalogObject` answers with `catalog_object` (only
  `RetrieveCatalogObject` uses `object`). Every catalog write therefore threw
  `UPSTREAM: catalog.object: expected an object, got undefined` *after* the
  write had already succeeded upstream, so the service really was created or
  edited, and the caller got an error and no id for it.

  Caught by running the adapter against a live Square account. The unit tests
  had mocked the upsert with the retrieve's envelope, so they passed against a
  shape Square never returns; they now use the real one.

- **Square `createService` produced services that could never be booked.**
  Square's `team_member_ids`, the staff who perform a service, lives on the
  catalog VARIATION, but `providerOptions` was spread onto the ITEM, so there was
  no way to set it short of replacing the whole `variations` array. A service
  created without it is accepted by the catalog and then rejected by every
  availability search with "Search did not find a team member who performs the
  selected service variation".

  `team_member_ids` is now pulled out of `providerOptions` and routed to the
  variation on both `createService` and `updateService`: the same treatment
  `service_variation_version` already gets in `createBooking`.

- **Square `Service.active` ignored `available_for_booking`.** It was derived
  from `is_deleted` alone, while `setServiceActive` writes
  `available_for_booking`, so the method contradicted itself:
  `setServiceActive(id, false)` returned a Service still reporting
  `active: true`, and `listServices` reported unbookable services as active.
  Both now agree. A variation that omits the flag is unaffected.

- **Square `customers.findOrCreate` could duplicate a customer.** Square's
  customer search index is eventually consistent: a record created now is not
  findable via `customers/search` for a second or two (measured live: a miss at
  0.9s, a hit at 2.3s). Two calls for the same person inside that window both
  missed the lookup and both created, leaving duplicate customers attached to
  different bookings.

  The create now carries an idempotency key derived from the identity being
  deduped on (email, else phone), so Square collapses the repeat server-side
  where the race actually is. Verified live: three *concurrent* `findOrCreate`
  calls for one email now return a single customer id, which the previous
  lookup-then-create could not do at all. A name-only customer deliberately
  keeps a random key: "John Smith" is not an identity, and collapsing two
  walk-ins of that name would attach a booking to the wrong person.

## [0.4.0] - 2026-08-12

### Added

- **OAuth connect helpers under `unibooking/oauth`**: **server-only**, and
  stateless like everything else here: `authorizationUrl()` → `exchangeCode()`
  → `refresh()` return token data and store nothing. `withAutoRefresh()` bridges
  stored tokens into `CredsInput`, refreshing just before expiry and handing the
  new tokens to an `onRefresh` callback for you to persist. It persists *before*
  returning credentials: a failed write propagates rather than proceeding as
  though the token were saved.

  Modules: `google`, `microsoft` (`outlookOAuth` + `microsoftBookingsOAuth`),
  `square`, `acuity`, `calendly`, plus two partials: `setmore` (`refresh` only;
  no authorization-code flow exists) and `wix` (no `authorizationUrl`; the grant
  keys on an install-time `instanceId`). Apple/CalDAV, Bookeo, Boulevard,
  Mindbody, Phorest and Zenoti get no module because they do not use OAuth2.
  Vagaro is excluded pending confirmation of its grant type.

  Opt into PKCE with `authorizationUrl({ pkce: true })`.

  These take a **client secret**, so they ship as separate entry points that no
  adapter imports: bundling an adapter cannot pull secrets-handling code into a
  browser build.

- **`listServices()` and `listStaff()`** on Setmore, Square, Microsoft Bookings,
  Acuity, Mindbody, Zenoti, Phorest and Boulevard, plus `listServices()` only on
  Bookeo, Calendly and Wix (Wix gained `listStaff` too). Behind the new
  `serviceCatalog` / `staffDirectory`
  flags: check those rather than assuming, since they differ per provider.

  Setmore, Square and Microsoft Bookings are mapped against captured payloads;
  the rest are **spec-derived with no live tenant**, the same caveat the README's
  verification-status note carries for every adapter. Vagaro is absent because
  its API is gated behind manual approval and its request shapes could not be
  confirmed.

  `Service` carries name, description, duration, price, category and active
  state; `Staff` carries name, email, phone and active state.

  `Service.id` and `Staff.id` are guaranteed to be the values `createBooking`
  accepts, on Square that means catalog items are flattened into one service
  **per variation**, since its booking API takes the variation id. Prices are
  integer minor units with an ISO-4217 currency, omitted rather than guessed
  when the provider supplies no currency (pass `currency` in Setmore's
  credentials to populate it).

- **Catalog writes on Square**: `createService`, `updateService`,
  `setServiceActive`, `createStaff`, `updateStaff`, `setStaffActive`, behind the
  new `serviceCatalogWrite` / `staffDirectoryWrite` flags. Square is the only
  provider with them; most catalogs are read-only to third parties.

  Updates are partial: omitted fields are left alone. On Square that requires a
  read-modify-write, because its upsert *replaces* the object: anything not
  sent back is erased.

  **There is deliberately no `deleteService` or `deleteStaff.`** Square has no
  team-member delete at all (only `status: INACTIVE`), and its catalog delete
  **cascades**: removing an item removes every variation under it, and
  `Service.id` *is* a variation id. A canonical `delete` would mean something
  different, and irreversible, per provider. `setServiceActive(id, false)`
  expresses the intent without destroying booking history.

  Creates are **not** auto-retried by `withRetry`, neither Square write accepts
  a caller-supplied idempotency key, so a retry after a create that actually
  succeeded would duplicate the record. Updates and the active toggles are
  idempotent and are retried.

  These need `ITEMS_WRITE` / `EMPLOYEES_WRITE`, which
  `unibooking/oauth/square` does not request by default. Opt in with the
  exported `SQUARE_WRITE_SCOPES`: decide before merchants connect, since
  widening scopes later forces every one of them to re-consent.

- **`checkConnection()` on every adapter.** Answers "do these credentials still
  work?" using values you loaded from your own database, and **does not throw**
  when the answer is no: a dead connection is the expected result, returned as
  `{ ok: false, reason }` where `reason` is `AUTH`, `FORBIDDEN` or `NOT_FOUND`.
  Transient faults (network, timeout, rate limit, 5xx) still **throw**, so a
  blip cannot be mistaken for a revoked integration and cause a consumer to
  disconnect a healthy salon. Where the provider exposes it, `account` carries
  the connected identity (Square reports the location the credentials are bound
  to, not merely the first one listed).

  ```ts
  const status = await square(storedCreds).checkConnection();
  if (!status.ok) await markDisconnected(salonId, status.reason);
  ```

- **`Service`, `Staff`, `Money` and `ConnectionStatus` canonical types**, plus
  the `serviceCatalog` / `staffDirectory` capability flags (and their `*Write`
  counterparts). These are deliberately **separate** from the existing
  `services` / `staff` flags, which say only that a booking can *reference* a
  service or staff member: several providers have one without the other, so
  check the flag that matches the call you intend to make.
- **`probeConnection` is exported** for custom-adapter authors, so a
  hand-written adapter classifies connection failures identically.

### Changed

- **BREAKING: `Capabilities` gains two required fields** (`serviceCatalog`,
  `staffDirectory`) and **`AdapterMethods` gains a required `checkConnection`**.
  This only affects code that builds a custom adapter with `defineAdapter`;
  consumers of the built-in adapters are unaffected. To migrate, add both flags
  (`false` unless you implement enumeration) and a probe:

  ```ts
  build: (http) => ({
    // ...existing methods...
    async checkConnection() {
      const c = await http.resolve();
      return probeConnection('your_provider', async () => {
        const res = await http.request(c, { path: 'cheapest/authenticated/read' });
        return { raw: res };
      });
    },
  }),
  ```

### Security

- **Every HMAC webhook verifier threw a `TypeError` instead of returning `false`
  when the signature header was absent.** The canonical handler reads the header
  straight off the request: `req.headers['x-square-hmacsha256-signature']` and
  friends are `string | undefined` in every Node framework, so an unsigned
  request produced an unhandled throw (a 500, or a crashed handler) rather than
  the 401 the caller wrote. It also gave anyone who simply omitted the header a
  different, noisier code path from anyone who sent a wrong one. Square, Acuity,
  Mindbody, Bookeo, Calendly and Boulevard were all affected; only the Vagaro
  token check guarded its input.

  `timingSafeEqual` now rejects a non-string outright, and the three verifiers
  that touch the header before comparing it (Mindbody's `sha256=` strip,
  Calendly's `t=,v1=` parse, Boulevard's base64 secret decode) guard first. A
  Boulevard signing secret that is not valid base64 is likewise `false` rather
  than an opaque `DOMException` out of `atob`. No signature that verified before
  stops verifying: this only changes the failure mode.

### Fixed

- **`ListServicesQuery.limit` / `ListStaffQuery.limit` were silently ignored**
  by Acuity, Bookeo, Boulevard, Phorest and Setmore, whose endpoints expose no
  page-size parameter: a caller asking for ten entries received the entire
  catalogue. `defineAdapter` now trims the page, the same backstop
  `ListBookingsQuery.status` already has. Trimming applies only to a terminal
  page: slicing one that carries a `nextPageToken` would hide the entries
  between the cut and the next page.
- **`setmore.listServices` failed entirely when the categories lookup failed.**
  `categoryName` is decorative, so a narrower token or an outage on that one
  route no longer costs the caller their services.
- **`google` sent a percent-encoded calendar id to `freeBusy`**, in both the
  request body and the response lookup key. Every Google calendar id except
  `primary` contains an `@`: the `c_…@group.calendar.google.com` form and the
  plain-email form alike, so `searchAvailability` was broken for every real
  calendar and failed as an opaque `UPSTREAM` about a missing `calendars` entry.
  The id is now sent raw. The response key is additionally resolved
  case-insensitively (Google lowercases email-form ids), falling back to a lone
  entry, and the error now names the calendar that was requested.
- **`square.createBooking` allowed a request Square always rejects.** Square
  requires segment `team_member_id`, `service_variation_id` and
  `service_variation_version`; all three were optional, so omitting one surfaced
  as an opaque `400 MISSING_REQUIRED_PARAMETER`. They are now checked
  client-side with an error naming the missing field. Supplying
  `providerOptions.appointment_segments` still bypasses the check, that escape
  hatch is unchanged. The README's Square examples were teaching the failing
  form and now read `service_variation_version` off the availability slot's
  `raw` segment, which is where Square already returns it.
- **`setmore`**: corrected a doc comment claiming access tokens last ~7 days.
  They last 7200 seconds (two hours), so a long-lived process must refresh
  rather than cache.

- **`ListBookingsQuery.status` was silently ignored by most providers.** The
  field is documented without caveat, but Google, Square, Mindbody, Setmore,
  Acuity and Vagaro had no status filter to forward it to and dropped it: a
  `status: 'confirmed'` query returned cancelled bookings. Adapters still send
  whatever their provider supports (it is cheaper upstream and keeps pages
  dense); `defineAdapter` now applies the canonical status as a backstop, so the
  documented filter is true everywhere and future adapters inherit it. Adapters
  that already filtered themselves are unaffected: re-filtering is a no-op.

  A page that filters down to nothing keeps its `nextPageToken`: the matches may
  be on a later page, and dropping the token would end pagination early.

- **`status: 'no_show'` could only ever return empty on Acuity and Bookeo.** In
  both providers a no-show *is* a cancelled record (`noShow` rides on top of
  `canceled`, as each adapter's own status mapping notes), but the upstream
  filter asked for cancelled rows only when the query said `'cancelled'`. A
  no_show query therefore excluded exactly the rows it was looking for. Both now
  request the cancelled side for either status, matching what Boulevard and
  Zenoti already did.

- **Setmore's `listBookings` ignored `limit` and returned whole days.**
  `startDate`/`endDate` are day-first *dates*, so a query for three hours came
  back with both entire end days; and the endpoint takes no page-size parameter,
  so `limit` did nothing at all. Both are now applied client-side, as Acuity,
  Phorest, Vagaro and Zenoti already did for the range. The shared
  `bookingsWithinRange` helper replaces what had become five copies of the same
  predicate.

  It is applied per-adapter rather than at the `defineAdapter` boundary on
  purpose: providers that filter server-side (Google, Outlook, Graph) return
  bookings that merely *overlap* the window, and re-trimming those centrally
  would discard an in-progress booking the provider deliberately included.

- **Mindbody mixed two spellings of the same offset in one result set.** An
  instant anchored straight from a provider string carried the site offset
  verbatim (`2026-07-20T09:00:00+00:00`) while any instant that had arithmetic
  applied went through the shared formatter (`2026-07-20T10:00:00Z`), so a
  single slot list could contain both. Both forms parse to the same moment, but
  grouping or de-duplicating slots by string quietly broke. Mindbody now emits
  every instant through `formatWithOffset`.

- **`searchAvailability` results were not in chronological order.** Providers
  group their answers by whatever they iterate over: Mindbody and Microsoft
  Bookings return a whole shift per staff member (all of staff A's day, then all
  of staff B's), and the single-date adapters concatenate one day's answer after
  the next. So `slots[0]` meant "first thing the provider happened to mention",
  not "earliest opening", and the same logical availability came back in a
  different order depending on which provider served it, which is precisely the
  cross-provider variance this package exists to erase.

  Slots are now sorted by start instant. The sort is applied in `defineAdapter`,
  so it covers every adapter (including third-party ones built on the same kit)
  and none has to remember. It compares instants rather than strings: 
  `08:00-07:00` is later than `12:00Z` despite sorting earlier lexically, and is
  stable, so slots sharing a start keep the provider's own order.

- **Acuity silently truncated availability ranges past its 31-day cap.** The
  per-day fan-out loop simply stopped at 31 iterations and returned what it had,
  so a quarter-long query answered with a month of slots and no indication the
  rest had been dropped. The README already promised the opposite ("Beyond the
  cap you get an error rather than a silently truncated slot list"), and Vagaro
  and Setmore both throw. Acuity now throws `INVALID_INPUT` too, before issuing
  any request rather than after 31 of them.

- **Phorest could emit availability slots whose timestamps were not canonical
  instants.** `startTime`/`endTime` were forwarded verbatim after a bare
  `typeof === 'string'` check. Phorest deals in branch-local times elsewhere in
  its API, and an offset-less value is an ambiguous instant, while a
  non-RFC3339 one (e.g. a single-digit hour) is worse than ambiguous, since
  `Date.parse` reads it as `NaN` and every downstream comparison then fails
  silently. Both ends are now validated with `isInstant` and the entry skipped
  otherwise, matching what Acuity and Calendly already did.

- **`searchAvailability` returned slots outside the requested range on every
  provider whose availability endpoint is date-granular.** Mindbody, Setmore and
  Zenoti answered a partial-day query with the whole business day: asking for
  12:00–14:00 came back with 09:00, 10:00, … 16:00. Callers who trusted `range`
  (the obvious reading) were offering customers times they had explicitly
  excluded.

  The endpoints cannot express the window: Setmore takes a `selected_date`,
  Zenoti's transient booking is scoped to a `date`, and Mindbody's
  `Availabilities[]` entry is a staff *shift* that merely overlaps the query, so
  the narrowing has to happen adapter-side. Acuity and Vagaro already did it,
  each with its own copy of the predicate; that is how the other three drifted.
  It is now one shared helper (`slotsWithinRange`) that all five call.

  A slot survives if it **starts** at or after `range.start` and strictly before
  `range.end`. The end is deliberately unbounded: for a start-only provider the
  length comes from the service duration, so the last bookable start of a window
  routinely runs past it and is still a real, bookable slot.

  - Mindbody keeps its bookable grid anchored to the shift's own start rather
    than to `range.start`: re-anchoring would invent start times the provider
    never offers (a 45-minute service on a 09:00 shift is bookable at 12:00, not
    at 12:10 because that is when you asked).
  - Mindbody's no-duration fallback (no `durationMinutes`, no
    `SessionType.DefaultTimeLength`) still returns the shift rather than
    nothing, but clamped to its overlap with the query: coarse but truthful,
    and never wider than what was asked for. A shift that does not overlap at
    all is now dropped instead of returned in full.
  - Setmore's per-day fan-out counted a day that the range only touched at its
    exclusive end, so a whole-day query (`00:00Z` → next `00:00Z`) spent a second
    request on the following day and returned that day's slots as if they were in
    range. It now fans out to one day, as Acuity and Vagaro already did.

  Providers whose endpoint takes real instants: Square, Calendly, Bookeo,
  Phorest, Wix, Google, Outlook, Microsoft Bookings: filter server-side and were
  never affected.

- **Setmore: cancel/delete and reschedule now work: they were on the other API
  generation.** Setmore serves `api/v1/bookingapi` and `api/v2/bookingapi` side
  by side on the same host, and neither is a superset of the other. Previous
  releases pinned every call to v1 and, reading the published v1 spec, concluded
  that cancel/delete and reschedule simply did not exist; `cancelBooking` and
  `updateBooking({ range | staffId | serviceId })` threw `UNSUPPORTED`.

  Probing the live host (401 = routed, 404 = not routed, 405 = wrong method for a
  routed path) shows the split clearly:

  | operation                      | v1  | v2  | now uses |
  | ------------------------------ | --- | --- | -------- |
  | `POST /slots`                  | 401 | 404 | **v1**   |
  | `PUT /appointments/{id}`       | 405 | 401 | **v2**   |
  | `DELETE /appointments/{id}`    | 401 | 401 | **v2**   |
  | `GET /appointments/{id}`       | 405 | 405 | - absent |

  Each operation is now pinned to the generation that actually routes it.
  Availability is why the adapter can't move wholesale to v2 (`slots` is 404
  there); reschedule is why it can't stay wholly on v1 (405).

  - `cancelBooking` issues `DELETE` on the v2 appointment resource. Setmore
    *deletes* rather than cancels, it has no status field, and carries neither
    a reason nor a notify flag, so `CancelOptions.reason`/`notify` are ignored.
    A `response: false` envelope on an HTTP 200 still surfaces as `UPSTREAM`.
  - `updateBooking` splits by intent: a title-only edit stays on the documented
    v1 label sub-resource (narrower, and it cannot disturb the booking's time),
    while any `range`/`staffId`/`serviceId` change uses the v2 `PUT`. The range
    is validated before the request goes out.
  - `updateBooking({})` with no updatable field is now `INVALID_INPUT` instead of
    reporting a misleading "requires a title".
  - `providerOptions: { apiVersion: 'v1' | 'v2' }` overrides the pinned
    generation on `updateBooking` (both the reschedule and the label branch, since
    `/label` routes on both) and `cancelBooking`. It is stripped from the request
    body rather than merged in as a bogus field; every *other* key in
    `providerOptions` is still shallow-merged as `CancelOptions` documents, and an
    `apiVersion` outside `'v1'`/`'v2'` is `INVALID_INPUT` rather than a silently
    mis-routed call. `createBooking`, `listBookings` and `searchAvailability` do
    not read it: their generation is fixed.
  - README's Setmore row gains **Cancel ✅**, and its docs link now points at
    `developers.setmore.com`: the old `setmore.docs.apiary.io` blueprint is
    gone (`setmoreapi.docs.apiary.io` now serves Apiary's default "Polls"
    boilerplate, not Setmore's spec).

  `getBooking` still throws `UNSUPPORTED`: `GET /appointments/{id}` answers 405
  on **both** generations, so no fetch-by-id exists. Use `listBookings` over a
  date range.

  Routing for the v2 routes is verified against the live host; their request and
  response **bodies** are inferred from the create endpoint's shape and remain
  unverified: Setmore has no sandbox. Confirm against a throwaway account.

## [0.3.0] - 2026-07-23

### Added

Provider capabilities the vendors document but the adapters had not yet exposed
each verified against the provider's published API, none against a live
tenant.

- **Google and Outlook now support `searchAvailability`.** Both are plain
  calendars with no native slot search, so availability is derived from their
  free/busy APIs, Google `freeBusy`, Outlook `getSchedule`, via a shared,
  unit-tested `freeSlots` helper (range minus busy, sliced by `durationMinutes`).
  A positive `durationMinutes` is required; Outlook additionally needs the
  mailbox address in `providerOptions.schedules` (or a UPN-form `userId`), since
  `getSchedule` cannot resolve the `me` alias.
- **Microsoft Bookings now exposes `customers.findOrCreate`** via the
  `bookingCustomer` API: matches an existing customer by email (following
  pagination) or creates one.
- **Acuity accepts OAuth2 bearer credentials** (`{ accessToken }`) alongside the
  existing Basic auth (`{ userId, apiKey }`): the recommended mode for
  multi-account apps.
- **Calendly `updateBooking({ status: 'no_show' })`** marks the event's invitee
  a no-show via `/invitee_no_shows`, instead of throwing `UNSUPPORTED`.
- **Square `createBooking` now attaches a name-only customer** (previously it
  resolved a customer only when an email or phone was present, silently dropping
  a name-only one).
- **Square `cancelBooking` supports optimistic concurrency.** `CancelOptions`
  gains a `providerOptions` escape hatch (matching the other input types);
  Square forwards `booking_version` through it so a cancel can require the
  version you last saw.
- **Apple/CalDAV `listBookings` expands recurring events client-side** when a
  server ignores the CalDAV `<C:expand>` request (some Fastmail / Nextcloud /
  Baïkal setups) and returns the unexpanded master. Previously that surfaced a
  single booking at the wrong time; it now expands a bounded RFC 5545 subset
  (`FREQ`/`INTERVAL`/`COUNT`/`UNTIL`/`WKST`, plus weekly `BYDAY`), honoring
  `EXDATE`. Any RRULE feature outside that subset falls back to the old
  pass-through rather than emitting wrong occurrences. iCloud is unaffected: it
  expands server-side.

### Changed

- **Wix `listBookings({ staffId })` now filters by staff again.** 0.2.0 made it
  throw `UNSUPPORTED` because the audit could not find a documented filter field;
  Wix's published "Supported Filters and Sorting" reference has since confirmed
  `bookedEntity.item.slot.resource.id`, so the filter is sent rather than
  rejected. (Zenoti slot-time timezone, Setmore's label-update body, and
  Vagaro's write endpoints remain unverifiable against first-party docs and are
  left as documented TODOs rather than guessed.)

## [0.2.0] - 2026-07-22

The last published release is 0.1.5. This version carries **two** audit passes:
the provider API audit of 2026-07-20 (which was version-bumped but never
published) and the follow-up pass below. Upgrading from 0.1.5 means taking both
read both Breaking sections.

### Second audit pass (2026-07-22)

Again diffing each adapter against its provider's current published
documentation, plus RFC 4791/5545 for the CalDAV stack. Nine adapters had
defects that produced silently wrong results rather than errors.

#### Breaking

- **`SETMORE_MAX_PAGE_SIZE` is removed** from `unibooking/adapters/setmore`. It
  documented a 150-appointment cap that `listBookings` never actually applied
  (no page-size parameter is sent), so it described behavior the adapter did not
  have. Nothing in the package referenced it.
- **Several `updateBooking` calls that silently did nothing now throw.** Square,
  Acuity, Mindbody and Microsoft Bookings cannot write a booking `status`, and
  Acuity cannot change a service (or reassign staff outside a reschedule). These
  previously returned a healthy-looking `Booking` while the provider ignored the
  field. Use `cancelBooking()` to cancel. Setmore likewise rejects `status`, and
  Wix rejects `listBookings({ staffId })`: Wix exposes no staff filter, so the
  old behavior sent a filter that was ignored or rejected upstream.
- **Bookeo `createBooking` requires `providerOptions.participants`** with a
  `peopleCategoryId`. The previous hard-coded participants block omitted that
  required field, so every create failed upstream anyway; there is no safe
  default to infer, so it now fails client-side with a message naming the field.
- **Phorest `createBooking` requires `staffId`**: `ServiceSchedule.staffId` is
  required by the spec, so a create without it was a guaranteed 400.
- **Bookeo `updateBooking` rejects `title`/`staffId`/`serviceId`/`status`.** Its
  PUT is not a documented partial-update contract, so only a reschedule is safe
  to send; these fields were previously accepted and dropped.
- **Zenoti `searchAvailability` rejects a multi-day range,** and `listBookings`
  rejects a `pageToken`. Both previously accepted the input and silently
  returned partial results. Availability stays single-day deliberately: each
  query creates a transient upstream booking, so fanning out per day would leave
  a throwaway booking behind for every day in the range.
- **Vagaro and Setmore availability ranges are capped** (31 and 62 days) with a
  clear error, replacing a silent truncation to a partial slot list.

#### Fixed

- **Microsoft Bookings `searchAvailability` returned nothing.** It read the
  OData `value` wrapper, but `getStaffAvailability` returns its collection under
  `staffAvailabilityItem`. It also dropped `slotsAvailable` windows (bookable
  capacity on 1:n group services) and truncated businesses with more than one
  page of staff members.
- **Microsoft Bookings availability times could be 8 hours off.** Bookings
  labels offset-less times with a Windows *display* name
  (`"(UTC-08:00) Pacific Time (US & Canada)"`), which resolves via neither the
  IANA map nor `Intl`; the value silently fell back to UTC. The `(UTC±HH:MM)`
  prefix is now parsed as a last-resort offset.
- **Microsoft Bookings `updateBooking` silently swallowed `status` and `title`,**
  and omitted the `@odata.type` annotation its own create path sends. A
  `status: 'cancelled'` update now throws and points at `cancelBooking()`.
- **Calendly `createBooking` failed whenever `range.timezone` was unset.** The
  Create Event Invitee API requires `invitee.timezone`, but the canonical
  `TimeRange.timezone` is optional and display-only. It now falls back to a new
  `defaultTimezone` credential, then `UTC`. The cancel-and-rebook path also
  carries the original invitee's timezone across.
- **Calendly `listBookings` ignored `status: 'confirmed'`** (which maps to
  `active`) and forwarded a `limit` above the documented `count` max of 100.
- **iCalendar: a VALARM overwrote its event.** `parseICS` had no
  component-nesting guard, so an EMAIL alarm's `SUMMARY`, `ATTENDEE` and
  `DURATION` became the booking's title, customer and end time.
- **iCalendar: rescheduling a DURATION-sized event produced an invalid object.**
  `patchICS` inserted a `DTEND` while leaving the existing `DURATION`, which
  RFC 5545 §3.6.1 forbids in the same VEVENT.
- **CalDAV: `listBookings` could return nothing at all.** XML numeric character
  references were never decoded, so servers that escape the CR of a folded line
  as `&#13;` (sabre-based: Nextcloud, Baïkal) yielded ICS lines ending in a
  literal `&#13;` - `BEGIN:VEVENT` never matched.
- **iCalendar: a DQUOTEd `TZID` was dropped on reschedule,** flattening a zoned
  series to a fixed UTC offset that drifts an hour at every DST transition.
- **iCalendar: a CRLF in `uid` or the attendee email could inject arbitrary
  properties.** Both are now sanitized (they are opaque tokens, not TEXT).
- **CalDAV `getBooking`/`updateBooking` could act on the wrong occurrence.**
  Both used the first VEVENT; override-before-master ordering is legal, so they
  now select the component with no `RECURRENCE-ID`. `parseICS` exposes
  `recurrenceId`, and requests now send CalDAV-appropriate `accept` headers
  instead of the shared `application/json` default.
- **Acuity never reported a no-show.** `noShow` rides on top of `canceled` in
  Acuity's model, so testing `canceled` first made `'no_show'` unreachable.
- **Acuity `listBookings` returned bookings outside the requested range,** since
  `minDate`/`maxDate` are whole dates; results are now trimmed to the instants.
- **Acuity `updateBooking` silently discarded `status`, `serviceId`, and a
  `staffId` without a range.** Acuity ignores non-white-listed fields, so these
  now throw rather than report a success that never happened.
- **Square `createBooking` dropped the title**: it is written as
  `customer_note`, which is what reads back as the title.
- **Square `updateBooking` accepted a `status` it cannot apply** (the field is
  read-only); it now throws and points at `cancelBooking()`.
- **`verifyGraphClientState` accepted forged payloads when the expected
  `clientState` was empty** (e.g. an unset env var). Matches the guard the
  Google and Vagaro verifiers already had.
- **`verifyRs256Jwt` rejected instead of returning `null`** for a token whose
  signature segment is not valid base64url: the decode ran outside the guarded
  `verify()`, so a malformed Wix webhook threw instead of cleanly failing.
- **`createRegistry` suggested an import that does not exist** for
  `microsoft_bookings` (the export is `microsoftBookings`).
- **Mindbody `getBooking` only worked for appointments happening today.** It sent
  `AppointmentIds` alone, but `StartDate` defaults to today and `EndDate` to
  `StartDate`, so any other booking came back empty and surfaced as `NOT_FOUND`.
- **Mindbody `updateBooking` turned every reschedule into a resize.** It omitted
  `EndDateTime`, which defaults to the staff member's default duration, silently
  discarding `range.end`. It also dropped `serviceId` and `title`, and accepted a
  `status` it cannot write.
- **Mindbody `searchAvailability` reported a whole shift as one slot.** An
  `Availabilities[]` entry is a staff availability *window*, not a bookable slot;
  it is now sliced by `durationMinutes` (or the session type's default length),
  honoring `BookableEndDateTime` as the last permitted start.
- **Mindbody `createBooking` discarded the title** even though `toBooking` reads
  it back from `Notes`, so every created booking returned titled "Appointment".
- **Bookeo creates were schema-invalid.** The participants block hard-coded
  `{ number: 1 }` without the required `peopleCategoryId`. There is no safe
  default, so `createBooking` now fails client-side with a message naming the
  field, rather than sending a request the API always rejects.
- **Bookeo never returned a customer.** `expandCustomer` defaults to false and
  was never sent, so `booking.customer` was always undefined. It also ignored
  `customer.id` (the documented way to book an existing customer), reported
  no-shows and unaccepted bookings as `confirmed`, and never set `updatedAt`.
- **Wix `searchAvailability` sent an invalid request and returned unbookable
  slots.** `serviceId` is required (it was conditional), `bookable: true` was
  never sent (the default returns un-bookable slots too), and the staff id was
  read from a list that is empty unless resources are explicitly requested.
- **Wix reschedule and cancel could send a request guaranteed to fail.**
  `revision` is required on both; when it could not be resolved the field was
  simply omitted. They now fail fast client-side.
- **Wix `createBooking` could not reach its own top-level parameters.**
  `providerOptions` was merged into the `booking` object, making
  `participantNotification`, `flowControlSettings`, `sendSmsReminder` and
  `formSubmission` unreachable and silently dropping `notify`.
- **Phorest `searchAvailability` could never return a slot.** It expected a
  top-level array, but the endpoint returns `{data: [...]}` with `endTime` and
  `staffId` nested under `clientSchedules[].serviceSchedules[]`, so the guard
  filtered out 100% of results and the call threw `UPSTREAM`.
- **Phorest `createBooking` always threw.** Its post-processing read an
  `appointmentId` that the create response does not carry, then fell back to
  filtering by `group_booking_id` (a different field from the `bookingId` it
  was given), and finally mapped the booking envelope as if it were an
  appointment. The id is read from `clientAppointmentSchedules[]` instead.
- **Phorest reschedule sent the wrong time type and could not cross days.**
  `startTime`/`endTime` are `LocalTime` paired with a separate `appointmentDate`,
  but full ISO instants were sent, and inconsistently, since the backfill path
  copied the provider's already-correct `LocalTime`.
- **Phorest `listBookings` returned an extra day and could shift the window.**
  `to_date` is inclusive, and the dates were sliced off the offset-local string
  although Phorest dates are UTC. It also ignored `status` entirely (cancelled
  bookings need `fetch_canceled`) and forwarded an unclamped `size` past the
  documented maximum of 100.
- **Phorest `updateBooking` silently dropped `status`;** it now routes to the
  documented cancel/confirm transitions and rejects statuses with no equivalent.
- **Phorest basic auth threw on non-Latin-1 credentials**: `btoa` now receives
  UTF-8 bytes.
- **Setmore `updateBooking({ status })` failed with a misleading error** about a
  missing title, because the unsupported-field guard did not check `status`. Its
  availability fan-out also truncated ranges past 62 days silently, and computed
  the last day using the start's offset for both endpoints.
- **Zenoti had cancelled and no-show inverted,** plus four more values wrong
  against the documented status enum (`NoShow = -2, Cancelled = -1, New = 0,
  Closed = 1, Checkin = 2, Confirm = 4, Voided = 21`). `Closed` was reported as
  `pending` rather than `completed`, `Confirm` as `completed` rather than
  `confirmed`, `Voided` fell through to `unknown`, and three branches matched
  values Zenoti never sends.
- **Zenoti `listBookings` returned nothing for a same-day range.** Both endpoints
  were sliced to a date, but the API requires `start_date` and `end_date` to
  differ and treats the end as exclusive, so a 09:00–17:00 window collapsed to
  an empty one. It also silently dropped `status`, `limit` and `pageToken`, and
  could never return cancellations (`include_no_show_cancel` was never sent).
- **Zenoti availability fabricated a UTC offset.** Slot `Time` values are
  center-local without an offset, but one code path appended `Z` while another
  treated the same value as wall-clock, so the two disagreed and
  `AvailabilitySlot.start` claimed an instant it was not.
- **Zenoti usually lost the guest phone**: it read `mobile.number`, which the
  documented sample shows as null, ignoring the populated `display_number`.
- **Boulevard reschedule failed every time** with a spurious `CONFLICT`.
  `appointmentRescheduleAvailableTimes` returns a *list* of payloads, but
  `.availableTimes` was read off the array itself, yielding `undefined` and an
  empty candidate set.
- **Boulevard retried failures that can never succeed.** GraphQL errors arrive as
  HTTP 200 with an `errors[]` body and were all mapped to `UPSTREAM`, which
  `withRetry` treats as retryable: re-issuing non-idempotent mutations. They are
  now classified from `extensions.code` (falling back to the message) into
  `NOT_FOUND`/`AUTH`/`FORBIDDEN`/`CONFLICT`/`INVALID_INPUT`. A missing booking
  also returned `UPSTREAM` instead of `NOT_FOUND`, because GraphQL answers a bad
  id with `data.appointment: null` and HTTP 200.
- **Boulevard ignored the booking errors it asked for.** `bookingCreate` selected
  `booking { errors { code message } }` but never read them, so a booking that
  came back with errors proceeded to add a service and complete regardless.
- **Vagaro `listBookings` ignored the requested range entirely**, never
  validated, never filtered: returning the customer's whole history. It could
  also emit a `nextPageToken` forever (`rows.length >= rows.length` is always
  true), so paginating to exhaustion never terminated.
- **Vagaro `searchAvailability` returned only the first day** of a multi-day
  range and never filtered slots to the window; it now iterates days, capped at
  31 with a clear error beyond it.
- **Vagaro `updateBooking` could omit a field it documents as required**
  (`serviceProviderId` resolved to `undefined` and was dropped by
  `JSON.stringify`), and silently discarded `title`.
- **Wix `listBookings` filtered staff on an undocumented field.** Wix exposes no
  staff/resource filter on extended-bookings, so `staffId` now throws
  `UNSUPPORTED` instead of sending a filter that 400s or is ignored. `status` and
  `customerId` are now forwarded, and the page limit is clamped to 100.

#### Added

- `verifyCalendlySignature` accepts `toleranceMs` (and an injectable `now`) to
  reject replayed deliveries, as Calendly's docs recommend: the same opt-in
  shape the Bookeo verifier already had.
- `CalendlyCredentials.defaultTimezone`.
- Square `searchAvailability` honors `query.providerOptions`.
- Acuity honors `notify: false` on create and reschedule (`noEmail`).
- Mindbody honors `notify` on create (`SendEmail`), and forwards `customerId`
  (`ClientId`) and the site location on `listBookings`.
- Bookeo honors `notify` on create and cancel (`notifyCustomer`/`notifyUsers`),
  returns cancelled bookings when asked (`includeCanceled`), and rejects a range
  wider than the documented 31-day maximum client-side.
- Wix maps `notify` and a cancellation `reason` onto `participantNotification`,
  and passes `scheduleId`/`sessionId`/`timezone` through on reschedule.
- Apple/CalDAV `listBookings` honors `query.limit` and `query.status`
  client-side (CalDAV has no server-side paging or status filter).
- `AuthResult` is exported from the package root; it was reachable only as the
  return type of the already-exported `AuthFn`.
- 60+ additional Windows/Exchange timezone ids, all validated against `Intl`.

#### Changed

- **The README's verification claims were overstated and are now accurate.** It
  said the conformance suite asserts "URL, headers and request body"; it matches
  on request path and method only, and never inspects headers or bodies. It also
  implied adapters with open sandboxes are exercised live: none are. No adapter
  is verified against a live tenant; correctness rests on spec diffs like this
  one.

#### Removed

- `BuildVEventInput.status` and the `STATUS` branch in `buildICS`, no caller.
- Mindbody's `AppointmentTypeId` fallback (not a field in v6) and Wix's
  `availabilityTimeSlots`/`startDate`/`endDate`/`resource` response branches
  (none exist on the documented Time Slots V2 shape).
- Vestigial `export` on `extractCalendarData` and `WINDOWS_TO_IANA`; a no-op
  fractional-seconds strip in `instantToICalUTC`; five unreferenced Next.js
  template SVGs in the demo; and several stale comments (a Node 18 floor that is
  now 20, a "live integration tests" note for tests that do not exist, a
  resolved Calendly `TODO`).

### First audit pass (2026-07-20)

Every adapter was diffed against its provider's current published API
documentation. Three were non-functional and eleven had wire-format defects. All
findings below are grounded in a first-party specification: an OpenAPI/Swagger
document, a GraphQL introspection schema, or an official reference page.

> **Verification status.** These fixes match the published specifications. They
> are **not** confirmed against live tenants, no adapter in this package is.
> The exception is the Bookeo webhook verifier, which reproduces the vendor's
> own published test vector. (An earlier wording claimed the tests assert
> headers and request bodies across the board; they do not: see Changed above.)

#### Breaking

- **`VagaroCredentials` requires `businessId`.** Every appointment call needs it;
  it is discoverable via `POST /{region}/api/v2/locations`.
  ```ts
  // before
  vagaro({ region: 'us04', accessToken })
  // after
  vagaro({ region: 'us04', businessId: 'biz_123', accessToken })
  ```
- **`BoulevardCredentials` requires `locationId`.** The `appointments` query
  declares it non-null, and the booking flow needs it.
  ```ts
  boulevard({ businessId, locationId: 'urn:blvd:Location:…', apiKey, apiSecret })
  ```
- **Setmore `searchAvailability` requires `range.timezone`** (an IANA name). Slot
  times arrive as bare wall-clock strings with no date and no offset; inferring a
  zone from the caller's range misplaces every slot across a DST boundary.
- **Setmore `getBooking` and `cancelBooking` now throw `UNSUPPORTED`.** Neither
  endpoint exists: the Booking API is 11 routes with no fetch-by-id and no
  cancel or delete. Read bookings via `listBookings` over a date range. Setmore
  `updateBooking` accepts only a title (label); time, staff and service changes
  throw.
- **Vagaro `listBookings` requires `query.customerId`.** Vagaro has no
  date-range list; `POST /appointments` accepts `appointmentId` or `customerId`.
- **Acuity `createBooking` validates required customer fields up front**, raising
  `INVALID_INPUT` instead of surfacing an opaque upstream 400. `customer.name` is
  always required; `customer.email` is required except on admin bookings (i.e.
  when a `staffId` is supplied).
- **Boulevard `createBooking` requires a `staffId`**: `bookingComplete`
  declares `bookWithStaffId` non-null, so a staff-less booking is not
  expressible. `updateBooking` no longer accepts staff or service changes
  (`UpdateAppointmentInput` covers only notes, state and custom fields), and
  cancellation requires one of the documented reason enum values.
- **Outlook and Microsoft Bookings reject a non-URL `pageToken`.** It was
  previously forwarded as `$skiptoken`; see Fixed below.

#### Fixed

Adapters that could not work at all:

- **Vagaro** authenticated with `Authorization: Bearer` where the spec declares
  an apiKey scheme using a raw `accessToken` header, every request returned 401.
  A spurious `merchants/` path segment 404'd the two implemented methods, and
  `createBooking`/`updateBooking`/`cancelBooking`/`listBookings` were marked
  UNSUPPORTED on the false claim that no such endpoints exist. All are now
  implemented. Writes emit business-local wall clock while reads stay UTC;
  round-tripping a fetched instant into a write previously shifted the booking by
  the location's offset. `parseError` read `errorCode`/`code`, neither of which
  Vagaro sends: now `responseCode`.
- **Setmore** had six of eight paths wrong, and two operations addressed
  endpoints that do not exist. All three date encodings are corrected
  (`dd-mm-yyyy` list, `DD/MM/YYYY` slots, `yyyy-MM-ddTHH:mm` create), slots is a
  POST rather than a GET, dot-separated slot times parse, `cell_no` is now the
  documented `cell_phone` (phone numbers were silently dropped), and a
  `response: false` body raises even on HTTP 200.
- **Boulevard**'s webhook verifier omitted the colon separator and keyed the HMAC
  with the undecoded base64 secret, so **every genuine webhook was rejected**. It
  also accepted a hex signature Boulevard never emits. GraphQL operations now use
  the real argument shapes: `appointments` takes a required `locationId` and a
  `QueryString` filter (there is no `endAt` field, so ranges use `startAt`),
  booking is the documented three-step `bookingCreate` → `bookingAddService` →
  `bookingComplete` chain, reschedule resolves an opaque `bookableTimeId` first,
  and `clients` takes `emails: [String!]`.

Breaking defects in otherwise-working adapters:

- **Wix** `getBooking`, `listBookings` and `currentRevision` 404'd: the
  extended-bookings path was missing a segment (`bookings/reader/v2` →
  `bookings/bookings-reader/v2`). Because cancel and reschedule both resolve a
  revision first, most of the adapter was down.
- **Mindbody** `cancelBooking` threw UNSUPPORTED claiming no cancel endpoint
  exists. There is no cancel *path*, but cancellation is a documented action on
  `updateappointment` (`Execute: 'cancel'`). `createBooking` also dropped
  `range.end`, so a 90-minute request silently became the staff default duration.
  `searchAvailability` now pages instead of truncating at the first 100 results.
- **Calendly** `updateBooking({ status: 'cancelled' })` always threw `UPSTREAM`:
  the cancellation endpoint returns a Cancellation resource with no
  `uri`/`start_time`/`end_time`, which was fed to the booking mapper.
  Availability ranges are checked against the documented 31-day cap.
- **Bookeo** `createBooking` omitted the required `participants` field, failing
  for essentially every product. `parseError` read `code`/`errorCode`; the
  documented field is `errorId`, so `providerCode` was always `undefined`.
  `itemsPerPage` is clamped to the documented maximum of 100.
- **Zenoti** nested the service as a flat `service_id`; the spec requires
  `item: { id, item_type }`. `updateBooking` now uses the first-class reschedule
  (carrying `invoice_id` and `invoice_item_id`) rather than booking fresh and
  cancelling the old invoice, which changed the booking id, orphaned a cancelled
  invoice and could trigger cancellation fees. Slots flagged `Available: false`
  are no longer offered as bookable.
- **Phorest** `updateBooking` omitted `staffId` and `startTime`, both marked
  required, so any partial patch was rejected. They are now backfilled from
  current state. Note that Phorest recomputes duration from the new staff or
  service and ignores `endTime` on such a change.
- **Outlook / Microsoft Bookings** forwarded a non-URL `pageToken` as
  `$skiptoken`. `calendarView` pages via `$skip` and Graph ignores unrecognized
  query parameters silently, so callers received page 1 indefinitely and looped.
  `$top` is now range-checked against the documented 1–1000.
- **Apple / iCal**: `unescapeText` expanded the escaped-newline sequence before
  the escaped-backslash sequence, so a literal backslash followed by `n` decoded
  to a line feed. `escapeText` emitted bare CRs, for which RFC 5545 defines no
  escape and which re-split the content line. `patchICS` flattened
  `TZID`-anchored events to UTC, converting a recurring wall-clock series into a
  fixed-offset one that drifts an hour at every DST transition and orphans the
  `VTIMEZONE`. All three are covered by tests that fail against the previous
  implementation.

#### Added

- **Bookeo webhook verification** (`unibooking/webhooks/bookeo`). Bookeo signs
  deliveries with HMAC-SHA256 (hex) over
  `timestamp + messageId + webhookUrl + rawBody`, contradicting a code comment
  claiming otherwise. Verified against Bookeo's published test vector, which
  ships as a test. Supports the documented ±120s timestamp freshness check.
- **Microsoft Bookings `searchAvailability`** via `getStaffAvailability`, which
  is GA in Graph v1.0. Note it is **application-permission only**: a delegated
  user token works for every other call on that adapter but not this one.
- **Outlook immutable event ids** (`Prefer: IdType="ImmutableId"`). Graph event
  ids otherwise change when an item moves between calendars, breaking the
  persist-the-id contract this library is built on.
- **Acuity `cancelBooking` sends `admin=true`**, so cancellations succeed past
  the account's client-cancellation window.
- A test asserting the README's provider table against the adapters' real
  `capabilities` objects: it had silently drifted twice.

#### Changed

- **Square API version pinned to `2026-07-15`** (was `2025-10-16`, four releases
  behind). Square's changelog records no Bookings changes across that span.
- Provider names in the README table now link to their official API
  documentation. The notes distinguish *platform limitations* (the provider
  cannot do this) from *adapter gaps* (it can; unibooking has not modelled it): 
  previously a single dash meant both.

## [0.1.5] - 2026-07-19

### Fixed

- **Provider-audit follow-ups** (extends the 0.1.4 audit; verified against current
  docs, pending live-credential confirmation):
  - **Apple/CalDAV now expands recurring events.** `listBookings` requests CalDAV
    `<C:expand>` (RFC 4791 §9.6.5), so a repeating series returns one booking per
    in-window occurrence with the correct instance time (was: the unexpanded master
    at a possibly out-of-window time). Instances of one series share a DAV resource
    (and thus a booking `id`); use `raw`'s `RECURRENCE-ID` to disambiguate.
  - **Wix rewritten to the documented Bookings V2 contract.** `getBooking`/
    `listBookings` now POST the Query Extended Bookings endpoint (Reader V2 has no
    GET-by-id) and unwrap `.booking`; `searchAvailability` uses Time Slots V2
    (`fromLocalDate`/`toLocalDate`/`timeZone`, mapping offset-less local times back
    to instants: now requires `range.timezone`); `createBooking` sends the required
    participant count and `reschedule`/`cancel` send the required `revision`.
  - **Square** `createBooking` routes `providerOptions.service_variation_version`
    onto the appointment segment (where Square needs it).
  - **Setmore** default host switched to the documented `developer.setmore.com`
    (override via `options.baseUrl`).
  - **Acuity `searchAvailability` now spans a multi-day range.** Acuity's
    `availability/times` is single-date, so the adapter pages one call per day the
    range overlaps (capped at 31 days) and keeps only in-window slots: a multi-day
    query previously returned only the first day.

### Added

- **`notify?: boolean` on `CreateBookingInput`/`UpdateBookingInput`.** Wired into
  the Google adapter (`notify: true` → `sendUpdates=all` so attendees are emailed
  on create/update, `false` → `none`, omitted → Google's default). Ignored by
  providers that don't support it.

## [0.1.4] - 2026-07-19

### Fixed

- **Full provider audit (2026-07-19)**, all 16 adapters reviewed and verified
  against each vendor's *current* API docs (Square, Microsoft Graph/Bookings,
  Acuity, Calendly, Wix, Mindbody, Bookeo, Zenoti, and the gated tier). Report:
  `docs/audits/2026-07-19-booking-providers.md`.
  - **Microsoft Bookings was broken on every read/write.** The `bookingAppointment`
    resource carries its times as `start`/`end` (`dateTimeTimeZone`), but the
    adapter read and sent `startDateTime`/`endDateTime`, so every
    `getBooking`/`listBookings` threw "appointment is missing start/end times" and
    create/update sent fields Graph ignores. Now uses `start`/`end`. `updateBooking`
    also handles the `204 No Content` Graph returns on PATCH by re-GETting the
    appointment (it was trying to parse an empty body).
  - **Mindbody `updateBooking` used `PUT`; the v6 method is `POST`** on
    `appointment/updateappointment`. Also, `LocationId` is **required** by
    `AddAppointment` (was only sent when set): `createBooking` now rejects a
    missing `locationId` client-side, and the `Requested` status maps to `pending`
    (was `unknown`).
  - **Calendly `createBooking` posted to a non-existent path.** The Scheduling API
    "Create Event Invitee" is `POST /invitees`, and `name`/`timezone` belong
    *inside* the `invitee` object. Fixed the path and placement; `providerOptions`
    now flows into the create body so event types that require a `location` can
    supply one.
  - **Acuity silently dropped `notes` on non-reschedule updates**: Acuity only
    lets an admin write `notes`, so that PUT now sends `admin=true`. And
    `createBooking` sends `admin=true` **only** when a `staffId` (calendarID) is
    present, because Acuity rejects admin-mode creates without a calendarID.
  - **Square `cancelBooking` sent an invalid `seller_note`** field (not part of
    CancelBooking): removed. Square's cancel endpoint carries no reason field.
  - **Wix created CRM contacts with the wrong name shape**: Contacts v4
    `info.name` is `{ first, last }`, not `{ firstName, lastName }`, so a new
    contact's name was silently dropped.

### Documented

- Confirmed-against-docs limitations now called out in the provider docs + report:
  **the Wix adapter's `getBooking`/`listBookings`/`searchAvailability` use
  endpoints/shapes that don't match the current Bookings V2 API** (Reader V2 has
  no GET-by-id; availability is Time Slots V2 with local-time fields), and
  create/reschedule/cancel omit the required `totalParticipants`/`revision`: it
  needs a live-tenant rewrite; **Square** appointment creates require a `staffId`
  (team_member_id) plus a service-variation version; **Bookeo** creates require
  `participants` (and `eventId` for fixed products) via `providerOptions`;
  **Acuity** `listBookings` truncates at `max` (no cursor) and availability is
  single-date. **Zenoti**, **Vagaro** (read-only), and the **Mangomint** stub were
  verified correct; **Boulevard**/**Phorest**/**Setmore** carry small unverified
  notes (mutation casing, cancel-param shape, and API host, respectively).

## [0.1.3] - 2026-07-19

### Fixed

- **Calendar-integration audit (2026-07-19).** Findings verified against the
  current Google Calendar v3, Microsoft Graph v1.0, and CalDAV (RFC 4791 / RFC
  5545) specs. See `docs/audits/2026-07-19-calendar.md`.
  - **HTTP `412 Precondition Failed` now maps to `CONFLICT`, not `UPSTREAM`.**
    412 is how CalDAV signals an `If-Match` (lost-update) or `If-None-Match:*`
    (create-collision) failure. Mapping it to the retryable `UPSTREAM` meant
    `withRetry` would silently re-run the write and clobber the concurrent edit
    the Apple/CalDAV `ETag` guard was there to protect. `CONFLICT` is
    non-retryable, so the optimistic-concurrency guard now holds under retry.
  - **iCalendar `DURATION` week form (`P1W`) is now parsed.** A valid RFC 5545
    week-form duration previously failed to match, collapsing the event to a
    zero-length range (`end === start`); it now sizes correctly (`P1W` = 7 days).
  - **Google `updateBooking` now maps a canonical `status`.** `pending` →
    `tentative` and `confirmed`/`completed` → `confirmed` on the event `status`
    field (previously only `cancelled` was honored; other statuses were dropped),
    matching how the Outlook and Apple adapters already map status on update.

### Documented

- Known limitations surfaced by the audit (behavior unchanged, now called out in
  the provider docs): Apple/CalDAV `listBookings` returns recurring events as the
  **unexpanded master** (its `DTSTART` can fall outside the queried window, and a
  series yields one booking, not one per instance): Google and Outlook expand
  recurrences; Outlook `cancelBooking` with `notify`/`reason` uses Graph's
  organizer-only `/cancel` action, which returns `400` for a non-organizer or an
  attendee-less personal event; Google/Outlook do not notify attendees on
  `createBooking` by default.

## [0.1.2] - 2026-07-19

### Added

- Interactive **demo app** (`demo/`): a Next.js "Try-It" explorer that exercises
  all 16 adapters against the published package: direct client-side calls for
  CORS-friendly providers, and a strict-allowlist `/api/call` proxy (with an SSRF
  guard on the Apple/CalDAV URL) for the ones that block browser calls. It lives
  in the repo only and is not shipped in the npm tarball.

The library's public API, types, and runtime behavior are unchanged from 0.1.1.

## [0.1.1] - 2026-07-16

### Changed

- **Minimum Node is now 20** (was 18). The library is built on the Web Crypto
  global (`globalThis.crypto`), which is only available by default on Node 19+: 
  so 0.1.0's `engines.node: ">=18"` was wrong and `crypto.subtle`/`randomUUID`
  threw on Node 18 (now end-of-life). Edge runtimes, Deno, Bun, and browsers are
  unaffected. CI now runs on Node 20, 22, and 24.

## [0.1.0] - 2026-07-16

### Added

- New adapters: `wix` (Wix Bookings V2: full lifecycle, Time Slots V2, CRM
  contacts), `calendly` (API v2: create via the Scheduling API, read/cancel,
  available times; `updateBooking` does cancel+rebook since Calendly has no
  reschedule endpoint), and `setmore` (gated beta: full appointment CRUD, slots,
  customers).
- `boulevard` is now a **real adapter** (Enterprise GraphQL Admin API) replacing
  the stub: create/read/reschedule/cancel/list + `customers.findOrCreate` +
  webhooks. `searchAvailability` throws `UNSUPPORTED` (bookable-time queries live
  on Boulevard's separate Client cart API).
- Webhook signature verifiers: `verifyCalendlySignature` (HMAC-SHA256 hex),
  `verifyMindbodySignature` (HMAC-SHA256 base64), `verifyWixWebhook` (RS256 signed
  JWT), and best-effort `verifyBoulevardSignature` (salted HMAC). Mindbody's
  `webhooks` capability is now `true`.
- Crypto helpers: `hmacSha256Hex`, `hmacSha256BytesBase64`, `base64ToBytes`, and
  `verifyRs256Jwt` (Web Crypto, no deps).
- Tier-2 provider adapters: `phorest` and `zenoti` (full CRUD), `vagaro` (read-only)
  with a `verifyVagaroToken` webhook helper. `mangomint` is registered
  as a stub (methods throw `UNSUPPORTED`) pending a public API.
- Core library: `Booking`/`TimeRange`/`Customer` canonical model, discriminated `UnibookingError`,
  typed `Capabilities`, bound-client factory API with refreshable credentials.
- Portable HTTP layer (injectable `fetch`, timeout, `Retry-After`, status→code mapping,
  and an `onResponse` request hook for reading response headers e.g. CalDAV `ETag`).
- Time utilities (RFC3339 parsing/validation, end-from-duration, `end > start` invariant).
- `createRegistry`, `withRetry`, and `listAll` helpers.
- Adapters: Google Calendar, Square Appointments, Outlook (Microsoft Graph), Microsoft Bookings,
  Acuity Scheduling, Bookeo, Mindbody, Apple/CalDAV.
- Webhook signature verifiers (Square, Outlook, Acuity, Google, Vagaro) built on Web Crypto.
- Shared adapter conformance test suite.
- `AvailabilityQuery.providerOptions`: a typed escape hatch for provider-specific
  availability inputs (e.g. Zenoti's booking-scoped `guestId`).

### Changed

- Adapter-kit `AuthFn` may now return a `Promise` (its result is awaited), so an
  adapter can sign each request asynchronously (Boulevard's per-request HMAC).
  Backward-compatible: existing synchronous `AuthFn`s are unaffected.
- **BREAKING:** `assertValidRange` now rejects offset-less timestamps. Canonical
  `TimeRange.start`/`end` must carry an explicit UTC offset (`Z` or `±HH:MM`); an
  offset-less string is ambiguous and was previously accepted, then reinterpreted
  in the host timezone by downstream date math.
- `withRetry` no longer auto-retries `customers.findOrCreate` (a non-idempotent
  create could duplicate a customer on a network retry), and now caps a
  server-supplied `Retry-After` at `maxDelayMs`.
- The shared conformance suite is stricter: it asserts `end > start` (no
  zero-length ranges), requires offset-bearing instants, and covers `410`/`422`
  error mapping.

### Fixed

- **Apple/CalDAV `updateBooking` no longer discards event data.** It now patches
  the fetched VCALENDAR in place (new `ical.patchICS`) instead of rebuilding from
  the lean model, so `RRULE` (recurrence), `LOCATION`, `DESCRIPTION`, extra
  `ATTENDEE`s, `VALARM`s, and `VTIMEZONE` survive an edit. A status update with no
  iCal form (e.g. `no_show`) now leaves the existing `STATUS` untouched rather than
  erasing it.
- **Apple/CalDAV addresses resources by their DAV href, not the UID.** `listBookings`
  now sets each booking `id` from the resource href (via `ical.parseCalendarEntries`),
  so `getBooking`/`updateBooking`/`cancelBooking` work for events a server stored
  under a name that isn't the iCal UID (common for externally-created events). The
  parser also keeps the first `ATTENDEE` as the canonical customer (was: the last).
- **Acuity no longer emits zero-length ranges/slots.** A booking with no positive
  `duration` raises `UPSTREAM` (matching Square), and `searchAvailability` requires a
  positive `durationMinutes` (matching Calendly/Zenoti/Setmore) instead of returning
  `end === start`.
- **Mindbody**: credentials accept an IANA `timezone` (e.g. `America/Los_Angeles`),
  which is DST-correct; the fixed `utcOffset` still works but is wrong for half the
  year in DST zones. `timezone` takes precedence when both are set.
- **Vagaro** `searchAvailability` skips a slot it can't size (no `endTime` and no
  `durationMinutes`) rather than emitting a zero-length range. **Phorest** raises
  `UPSTREAM` for a same-instant start/end. **Setmore** maps an unrecognized status
  to `unknown` instead of assuming `confirmed`. **Square** `listBookings` forwards
  the `customerId` filter.
- iCalendar/Apple: Windows/Exchange `TZID` names (e.g. `Eastern Standard Time`) are
  resolved instead of throwing an uncaught `RangeError` that could fail an entire
  `listBookings`; all-day/`DTEND`-less events derive an RFC5545 default end; line
  folding is octet-based (no split multibyte characters); `ATTENDEE;CN` is quoted.
- Apple/CalDAV: optimistic concurrency via `If-Match` (update) and `If-None-Match:*`
  (create); full canonical↔iCal `STATUS` mapping.
- Microsoft Graph: non-UTC (`timeZone`) datetimes are resolved rather than assumed
  UTC; pagination follows the full `@odata.nextLink` so `$skip` paging works.
- Outlook: `responseStatus`/`showAs` drive status (declined/tentative no longer
  surface as `confirmed`); `cancelBooking` honors `notify`/`reason`.
- Square: `updateBooking` maps `staffId`/`serviceId`/`title`; availability requires a
  `serviceId` and validates the range; phone-only customers are de-duplicated;
  bookings with no derivable duration raise `UPSTREAM` instead of a zero-length range.
- Acuity: `noShow` maps to `no_show`; `timezone` is populated; availability validates
  the range; a non-reschedule update maps `title` → notes.
- Bookeo: `listBookings` paginates via `pageNavigationToken`; numeric provider error
  codes are captured. Mindbody: `Completed` → `completed`; list/availability windows
  are sent as site-local. Phorest: `updateBooking` sends both `startTime` and
  `endTime`. Zenoti: bookings use the wall-clock date (fixes spurious near-midnight
  `CONFLICT`s); availability is reachable via the typed API and sizes slots properly.
- Pagination: `listAll` guards against multi-step token cycles, not just immediate repeats.
