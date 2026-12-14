# Changelog

All notable changes to `@huloglobal/vendure-plugin-fraud-prevention` are
documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.0.0/) and this project
adheres to [semantic versioning](https://semver.org/spec/v2.0.0.html).

## [0.23.2] — 2026-12-14

### Fixed
- **MySQL 8.** The start-up schema check adds columns and indexes with `ADD … IF NOT EXISTS`, which MySQL 8 rejects with a syntax error. The check stopped at the first one ("Schema init failed: … near 'IF NOT EXISTS mode …'"), so on MySQL 8 every table after `fraud_config` (`fraud_log`, `fraud_blocked_orders`, `fraud_blocklist` and the rest) was never created, on new installs as well as upgrades. Licence SDK 0.16.1 turns each statement into an `information_schema` check and a plain one. Nothing changes on MariaDB or PostgreSQL.
- **PostgreSQL.** `addCustomFeed` answered the new feed's id as a string; it is a number, as on MySQL and MariaDB.
- Needs `@huloglobal/vendure-licence-sdk` 0.16.1 or later (MySQL 8 support; ids as numbers on PostgreSQL).

### Changed
- Checked on MySQL 8.4, MariaDB 12 and PostgreSQL 17: the full end-to-end suite passes on each, as a fresh install and as an upgrade from 0.23.1 and 0.20.6.

## [0.23.1] — 2026-12-10

### Security
- Custom feed URLs: bracketed IPv6, IPv4-mapped, CGNAT and other non-public literals are refused, host names must resolve to public addresses at connect time, and every redirect hop is checked again (no requests to internal services from an admin-entered feed).

## [0.23.0] — 2026-12-04

### Added
- The built-in disposable-domain and Tor exit lists come from the HULO licence server as HULO-curated lists (`/licence/hosted/fraud-feed/disposable-domains`, `/tor-exits`): validated and de-duplicated, with HULO's corrections and a guard so mainstream mailbox providers are never listed. Requests send the licence key or evaluation token only. If HULO cannot be reached the sync uses the public upstream that time; a failed sync keeps the last good list.
### Changed
- Update and security notices now come from the HULO licence server and only for installs with a valid licence key or an active evaluation (the request sends the plugin name, its version and the key or evaluation token; nothing about the shop's customers). Installs without one see no update banner, and the one-click "Update now" says to use npm or yarn instead. Installing any version from npm is unaffected.
- The admin shows a security banner when the installed version is affected by a published HULO security advisory, naming the advisory and the fixed version.
- Licence notices: `LICENSE` now states plainly that the AGPL-3.0 applies to this package however it was obtained (GitHub or npm), with no separate licence for the npm build, and explains section 13 for modified versions used over a network; SPDX and copyright headers in every source file; README "Licence and source code" section.

### Added
- The admin page shows a "source code" link to this exact version on GitHub (AGPL section 13) and a support line: support is for licensed customers, quoting the licence key or order number.
- Requires @huloglobal/vendure-licence-sdk ^0.16.0.

## [0.22.1] — 2026-12-02

### Changed
- **The 14-day evaluation can no longer be reset.** It now belongs to the shop, not the machine: the
  plugin reports its `publicBaseUrl` host and the HULO licence server keeps one evaluation per site
  (localhost and private hosts are keyed on the install's public address network). A reinstall, a
  new database or a new container hostname picks up the original evaluation; once it has ended it
  stays ended. Days left come from a signed answer counted on a monotonic clock, so changing the
  system clock or blocking the licence server can't extend it. Licensed installs are unaffected.
- Requires `@huloglobal/vendure-licence-sdk` ^0.15.8.

## [0.22.0] — 2026-11-16

### Added
- **E-mail design.** Customer notices (held, approved, rejected) and admin alerts use one layout: a 600px card with the merchant's logo or store name over an accent bar, an order box, info and warning boxes, buttons, a "Kind regards," sign-off and an optional footer. Inline styles only; every value escaped. Admin alerts use a compact version.
- **Plain-text part** on every e-mail.
- **`email` option:** `storeName`, `accentColor` (default `#155dfc`), `logoUrl` (https only), `logoWidth`, `footerText`, `supportEmail`.
- Customer-message **Preview** shows the e-mail exactly as sent, in a sandboxed frame, and returns its plain-text version.

### Changed
- Default customer messages: British spelling ("e-mail", "working days"); dropped the "keeps prices down" line and the promise of a full refund (refunds depend on `refundOnReject`). Messages you have edited are not changed.
- `sendAdminAlert(subject, content)` takes structured alert content; a string is still accepted as HTML.
- Dev dependencies: `@nestjs/common` ^12.5.0, `@nestjs/schedule` ^12.0.4, `mysql2` ^3.24.6.

### Fixed
- Two admin alerts (protection off, held for review) put the order code, customer e-mail and signal details into the HTML unescaped.
- Variables in an HTML customer message (the customer's first name) were not escaped.
- `GET /fraud-prevention/notification-config` returned the Slack/Discord/Teams webhook URLs, the Telegram bot token and the webhook signing secret to any admin with read permission. They are now masked, and a masked value saved back keeps the stored one.
- Notification settings are validated (alert address, https webhook URLs, lengths).
- Saving a customer message without a channel failed in SQL, and an empty subject was accepted; both now answer 400.
- A non-numeric `take` on the activity log reached SQL as `LIMIT NaN`.

## [0.21.0] — 2026-11-13

### Added
- **Hold mode (free).** A new per-channel mode between Monitor and Enforce: every shop order is scored on its move to `ArrangingPayment`, before any payment is taken, and a block-level order is refused there (neutral `OrderStateTransitionError`, logged as `refused`). Shop API only; admin draft orders are never refused; the check fails open. `preChargeCheck: false` turns it off.
- **Enforce falls back to Hold** when the licence or evaluation lapses (it used to drop to Monitor), so a lapse never weakens protection below the free tier.
- **Approve captures an authorised payment** (premium): approving a case settles the order's `Authorized` payments through `OrderService.settlePayment` (`captureOnApprove`, or `capture: false` per case). On the free tier the approval reports what is still authorised.
- **HTTP fulfilment gate** (premium): `GET /fraud-prevention/gate/:orderId` and `GET /fraud-prevention/held`.
- **Monitor-mode alerts** (premium): risky orders flagged in monitor or hold mode, and orders refused before payment, now alert by e-mail and chat.
- **Unpaid orders are scored**: an order left in `ArrangingPayment` for 15 minutes is scored once as `unpaid`, and refused / unpaid attempts count towards IP velocity.
- **CVC-fail** (30) and **card country ≠ billing country** (15) signals, from Stripe charges, payment metadata or `avsResolver`.
- **Currency-aware limits**: value limits are in the channel's default currency, converted for orders in another currency; spend is summed per currency; amounts are formatted in their currency everywhere (no hard-coded £). New channels in high-unit currencies get scaled defaults.
- **Misconfigured-proxy notice** on the Overview tab, with dismiss.
- **Editable activity-log retention** (Settings), overriding the `logRetentionDays` option.
- **Fraud risk column** on the admin orders list (column picker), backed by `GET /fraud-prevention/order-risk?ids=`.
- **Extension events** on the EventBus (`FraudAssessedEvent`, `FraudPaymentRefusedEvent`, `FraudCaseOpenedEvent`, `FraudCaseResolvedEvent`) and the `extraSignals` option.
- Activity filter for `refused`, `unpaid` and `shadow`.

### Changed
- **Premium:** e-mail and chat alerts, the weekly report and the setup checklist now need a licence or the evaluation (signal weights stay free). The weekly report is not sent and the checklist is empty on the free tier; settings are kept and they resume with a licence. `digest/preview` and `digest/send-test` answer 402 on the free tier.
- The public `/check` answers `allowed: false` for what the pre-charge check would refuse (block level in hold or enforce mode).
- `PREMIUM_FEATURES` matches the code: enforce + review queue, HTTP gate, threat feeds, alerts, weekly report and checklist. Manual lists are free (they always were).

### Fixed
- **IP intelligence called the free ip-api.com endpoint over HTTP on every new address** (commercial use is not allowed there). It is now opt-in (Settings → IP intelligence, off by default and off for existing installs), uses HTTPS `pro.ip-api.com` with the merchant's own key, and never looks up private or reserved addresses. The key is never returned by the API or logged.
- **`holdFulfilment` was stored but never read.** With it off, cases still open in the review queue but `pendingOrderIds()`, `heldOrderIds()` and the gate release the order; rejected orders are always held.
- **`cooldownMinutesAfterFailedPayment` was stored but never read.** An address that reached the failed-payment limit keeps the `failed_payments` signal for that many minutes after its latest failure, and in hold / enforce mode cannot start a payment meanwhile (0 = off).
- **The `init()` options never reached the service**, so `avsResolver`, `smtp`, `defaultAdminEmail`, `publicBaseUrl` and `cancelOnReject` / `refundOnReject` were ignored by the scoring and review paths.
- The daily-value signal counted the order being scored twice once it was placed.
- `isAssessed()` / `assessedOrderIds()` ignore `refused` and `unpaid` rows, so the fulfilment gate never treats an unplaced attempt as assessed.

### Database
- New index `fraud_log(ip, createdAt)`. Settings live in the shared `hulo_plugin_prefs` table. No destructive changes; MariaDB/MySQL and PostgreSQL.

## [0.20.6] — 2026-11-13

### Security
- **Admin REST routes refuse a Shop-API session on Vendure 3.8+.** Vendure 3.8 binds every session to the
  API it was created on and refuses Shop-API sessions on the Admin API (GHSA-5fpx-9m35-w745), but it does not
  check REST routes added by plugins: an administrator's storefront session still carried their admin
  permissions into the Fraud Prevention admin REST routes. Those routes now also require a session created on the Admin API
  (`isAdminApiSession` from the licence SDK 0.15.6, the same rule as Vendure's own AuthGuard). The admin UI
  is unaffected; administrators logged in before the 3.8 upgrade log in again once, as Vendure already
  requires. No change on Vendure 3.5 to 3.7.

### Compatibility
- **Tested with Vendure 3.8.2** (NestJS 12, `@nestjs/graphql` 14, Apollo Server 5), as well as 3.5 to 3.7.
  The peer range stays `@vendure/core >=3.5.0 <4.0.0`; nothing here needs 3.8.
- Requires `@huloglobal/vendure-licence-sdk` ^0.15.6.

## [0.20.5] — 2026-11-05

### Package metadata
- The `license` field is now `AGPL-3.0-only`, matching `LICENSE`, which grants the GNU Affero
  General Public License version 3 (it said `AGPL-3.0-or-later`). Published npm builds remain under the
  separate commercial licence described in `LICENSE`. No code changes.

## [0.20.4] — 2026-11-04

### Fixed
- **PostgreSQL: a review case is decided once.** With licence SDK 0.15.3 or older, the claim on a review decision always looked successful on Postgres, so two decisions on the same case at the same moment (two admins, or the auto-release job and a reject) could both go through. The plugin now requires licence SDK `^0.15.4`, and only the first decision acts. The first weekly report is no longer skipped either (it used to start a week late). MySQL and MariaDB were not affected.
- **PostgreSQL: a licence key activated in the admin is now stored.** The plugin's licence store left out the conflict column that the Postgres upsert needs, so saving a key failed. Pasting a key into the admin applied it, answered with a server error and did not store it, so the plugin was unlicensed again after a restart. A key bought from the admin, which installs itself, was not stored either. MySQL and MariaDB were not affected.

### Package metadata
- `homepage` is now the product page, https://huloglobal.com/vendure-plugins/fraud-prevention/, instead of the GitHub repository.
- A shorter `description` that npm shows in full (npm cuts descriptions at 255 characters).
- The npm package no longer includes the plugin's compiled unit tests.

## [0.20.3] — 2026-11-04

### Documentation
- The README now shows the plugin logo, hosted on huloglobal.com so it displays on npm and GitHub alike, linking to the product page. No code changes.

## [0.20.2] — 2026-11-03

### Security
- The public `POST /fraud-prevention/check` pre-check no longer reveals anything about an e-mail address. It used to run the full assessment, so its `riskLevel` told an anonymous caller whether an address was a customer (returning-customer credit), its last-24 h spend (moving `orderValuePence` across the daily-value limit) and whether it was allow- or blocklisted. It now scores only the caller's own attempt: no allowlist, no e-mail block lists, no e-mail velocity or spend, no customer history. The response shape is unchanged. Placed orders are still scored in full.
- The pre-check's client address can no longer be chosen by the caller. It used to take `cf-connecting-ip` or the left-most `x-forwarded-for` entry from any client, so rotating the header bypassed the rate limit and let a caller have any address scored. Forwarding headers (and `cf-ipcountry`) are now believed only from proxies listed in the new `trustedProxies` option (right-most untrusted hop); otherwise the address is Express's `req.ip` or the socket. **Hosts behind a reverse proxy or Cloudflare should set `trustedProxies`**, or every pre-check is keyed on the proxy's address.

### Fixed
- Two concurrent decisions on one review case (two admins, or the hourly auto-release against a reject) could both succeed, so an order could be refunded and cancelled and also released and the customer told it was approved. The decision is now claimed with a conditional update; the second gets `ok: false`.
- The documented `rateLimit` option was ignored (the endpoint was fixed at 60 / min); it now applies.

## [0.20.1] — 2026-10-28

### Changed
- Every install now gets a 14-day evaluation with all features on and no card (granted by the HULO licence server). The licence banner's buttons read **Subscribe**: during the evaluation the first charge falls on the day it ends, so there is no second free trial.

## [0.20.0] — 2026-10-11

### Added
- Weekly report: every Monday at 08:00 server time the plugin emails the previous week's figures (orders risk-scored, held, blocked, value intercepted, review decisions) with the week before for comparison, the next set-up steps and the licence state when it needs attention. Sent through the plugin's SMTP transport (the `smtp` option or `SMTP_*` env) to the recipient set under Settings → Weekly report, else the alert email, `defaultAdminEmail`, the licence customer or the evaluation reminder address. Endpoints `GET/POST fraud-prevention/digest/settings`, `POST fraud-prevention/digest/send-test`, `GET fraud-prevention/digest/preview`; a "Weekly report" card on the Settings tab with Send-me-a-test and Preview. Scheduled on the worker only, once per install across processes.
- Set-up checklist at the top of the Overview tab (`GET fraud-prevention/setup`): scoring on for a channel, enforce on for a channel, alert email set, threat feeds synced in the last 7 days, first review case worked — real checks, each linking to the tab where it is done. Hideable per browser; returns if an item comes undone.
- Admin navigation entry **Sales → Fraud Prevention** and a dashboard widget (Dashboard → Add widget → Fraud Prevention, `GET fraud-prevention/widget`): orders scored, risky orders intercepted and value intercepted for the last 7 days, plus the licence notice. Both are registered by the new shared `FraudPreventionNavModule` in `uiExtensions`.
- Overview tiles "Risky orders intercepted" and "£ value intercepted" (last 30 days; `stats.intercepted30`), the latter summing the Vendure order totals behind every review case.
- `meta` now carries `notice` (trial/key about to end), `premiumFeatures` and `recentStats` (top three non-zero 30-day figures). The licence banners show the lifecycle notice in an amber strip, the premium feature list on the trial and free tiers, and a "So far: …" line from the recent figures; the licensed banner reads "renews automatically — current key valid until <date>" for subscriptions.
- Usage figures reported to the licence server now cover the last 30 days and include `ordersAssessed`, `ordersHeld`, `ordersBlocked`, `riskyValuePence`, `casesApproved` and `casesRejected`; licensed installs keep reporting through the daily heartbeat (SDK 0.15.0 `Heartbeat.setStatsProvider`).

### Changed
- `@huloglobal/vendure-licence-sdk` `^0.15.0`.
- The 402 responses on the feed endpoints keep `error: 'licence_required'` and add `buyUrl`. In the admin UI any 402 (or a `licence_required` / `premium-feature` body) is shown as "<action> needs a licence — start the free trial or activate a key at the top of this page" instead of the raw message; switching to Enforce on the free tier says the same.
- "Email me before it ends" validates the address, times out after 8 s and remembers the address (shared `hulo_plugin_prefs` table, key `eval.leadEmail`) as the weekly report's last-resort recipient.

## [0.19.2] — 2026-09-28

### Added
- IPv6 CIDR ranges on the block and allow lists (`2001:db8::/32`, `::ffff:203.0.113.0/120`, a bare address is a /128). Matching runs over the expanded 128-bit form, so `::` compression, zone ids and IPv4-mapped forms all match; an IPv4 client is also checked against IPv4-mapped ranges and an IPv4-mapped client against IPv4 ranges. IPv4 ranges keep their integer fast path. Entry validation accepts either family.
- Allowlisted `ip_range` entries are now honoured (previously only exact `ip` entries were checked when deciding whether an address bypasses the checks).

### Changed
- A best-effort `idx_fp_payment_created` index on Vendure's `payment(createdAt)`, created on boot, for the failed-payments signal and the 24 h failed-payment count (Vendure never indexes that column). Failure to create it is logged at debug level and never blocks start-up.

### Fixed
- PostgreSQL: every camelCase column read from Vendure's tables (`order`, `customer`, `payment`, `order_channels_channel`, `channel`) is quoted; `SUM(condition)` counts are written as `SUM(CASE WHEN … THEN 1 ELSE 0 END)`; `order.active` is compared as a boolean; the customer-history query no longer sends an untyped null parameter; the feed-sync cross-process lock uses a Postgres advisory lock (it was MariaDB `GET_LOCK` only).
- The feed-sync lock is taken and released on one connection held for the duration of the sync. Session locks released through the pool could land on a different connection and leave the lock behind, making later syncs report "already running in another process".
- On a fresh install the `fraud_blocked_orders(orderId, status)` index was requested before the table existed and silently skipped; it is now created after the table.
- A PostgreSQL corpus test (`tests/pg-corpus.test.ts`, runs when `HULO_PG_URL` is set) extracts every SQL statement in `src/`, translates it with the SDK's dialect adapter and prepares it against a scratch database with quoted stand-ins for the Vendure tables, so a quoting or dialect regression fails the unit suite.

## [0.19.1] — 2026-09-24

### Fixed
- Nightly threat-feed sync no longer deadlocks: `fraud_blocklist` gains a `source` index, feeds that have not changed (same content hash) are skipped, changed feeds are loaded under a staging key and swapped in id-sized chunks with deadlock retries, and a sync cannot overlap another (in-process flag plus a database lock across server and worker).
- The review case is written before the assessment log in enforce mode, closing the window in which a host fulfilment run could release an order about to be held; a re-delivered event can no longer open a second case.
- IPv4-mapped addresses (`::ffff:1.2.3.4`) are normalised, IPv6 addresses reach the IP-intelligence lookup, blocklisted emails match their canonical form, list entries are validated (type, CIDR syntax, email, domain), thresholds are clamped and ordered, and the public pre-check uses the caller's own address.
- Ops webhooks treat a non-2xx reply as a failure and log it at warn level.

### Changed
- `fraud_log(orderId)` and `fraud_blocked_orders(orderId, status)` indexes for the host fulfilment gate and order panel.
- The IP-intelligence and MX lookups start at the beginning of an assessment and run in parallel with the database signals; a lookup timeout is 2.5 s; failed lookups are remembered for 15 minutes and calls are rate-limited to 40/min so a wave of new addresses cannot stall scoring or exhaust the provider.
- Assessments run at most six at a time; channel/notification config and dashboard stats are memoised for 30 s; the customer-history queries no longer wrap the email in `LOWER()` so the index is used.
- One pooled SMTP transport with 10 s connect / 25 s send deadlines; admin and customer emails are sent after the case row is written, off the assessment path.
- Audit-log pruning runs in 5,000-row chunks; feed downloads are buffered as bytes.

## [0.19.0] — 2026-09-11

### Added
- **Reject really cancels.** Rejecting a review case now cancels the order through Vendure's `OrderService.cancelOrder` (state machine, order history and every `OrderStateTransitionEvent` subscriber see it), voids Authorized payments (card holds, bank transfers) and refunds every settled payment in full through the payment handler's `createRefund`. Previously only `order.active` was cleared, so a rejected order was still fulfilled by hosts gating on open cases alone. New plugin options `cancelOnReject` and `refundOnReject` (both default true); `POST /fraud-prevention/cases/:id/reject` accepts per-case `cancel` / `refund` overrides and returns `cancelled`, `orderState`, `refunds` and `warnings`. Vendure refusals never block the decision — they are reported in `warnings`, the audit log, the ops alert and the admin toast.
- **Stripe Radar and 3-D Secure signals.** The existing Stripe lookup also reads `outcome.risk_level` and `payment_method_details.card.three_d_secure`: `radar_risk_elevated` (15), `radar_risk_highest` (35) and `three_ds_failed` (10 — 3DS ran and the cardholder did not authenticate; `attempt_acknowledged` / `exempted` / `not_supported` are benign). `three_ds_failed` is gated by the channel's existing *3-D Secure* rule, which now does something. The Simulate tab has Radar / 3DS inputs; card-network verdicts (AVS, Radar, 3DS) are highlighted together in the review queue and the order panel.
- **Checkout-guard failed payments.** The *Failed payments from IP* signal also counts `failed` / `client_declined` rows from `checkout_guard_payment_event` (written by `@huloglobal/vendure-plugin-checkout-guard` before any Vendure `Payment` row exists) when that table is present. Detected automatically; nothing to configure.
- **Fulfilment gating helpers.** `FraudPreventionService.isAssessed(orderId)` / `assessedOrderIds(ids)` — true once the order guard has scored the order — close the race between `OrderPlacedEvent` and the asynchronous assessment; `heldOrderIds()` returns pending **and** rejected cases. `pendingOrderIds()` is unchanged.
- Exports: `CardChecks` (`AvsResult` stays as an alias), `RadarRiskLevel`, `ThreeDsResult`, `ResolveCaseResult`, `cardChecksFromStripeCharge`, `cardChecksFromMetadata`, `fetchStripeCardChecks`, `parseRiskLevel`, `parseThreeDsAuthenticated`, `threeDsFailed`.

### Changed
- `avsResolver` may return Radar / 3DS fields alongside the AVS ones; payment metadata readers accept `riskLevel` / `threeDsAuthenticated` / `threeDsResult` (canonical `avs` object), Stripe-style `outcome` / `three_d_secure` objects and flat keys.
- `FraudPreventionService` now injects `OrderService` and `RequestContextService` (both provided by `PluginCommonModule`).

## [0.18.4] — 2026-09-09

### Added
- **Activity log AVS filter.** The same *AVS fails* toggle as the review queue, next to the level and action pickers; combines with both, and the CSV export follows the filtered rows. `GET /fraud-prevention/log` accepts `signal=avs`.

## [0.18.3] — 2026-09-09

### Added
- **Review queue AVS filter.** An *AVS fails* toggle next to the status filters narrows the queue to cases where the card issuer reported a postcode or street-address mismatch; it combines with pending / approved / rejected. `GET /fraud-prevention/cases` accepts `signal=avs` (any signal-key prefix).

## [0.18.2] — 2026-09-09

### Changed
- **Review queue & order page:** card AVS verdicts are shown as red card chips, sorted first in each case's signal list, with the points in the tooltip; the order-page fraud panel highlights the same rows. The bank's verdict is the first thing a reviewer sees.

## [0.18.1] — 2026-09-08

### Fixed
- **Stripe lookup pinned to API version 2022-11-15.** Without a `Stripe-Version` header the request ran at the account's default version, and on accounts created before November 2022 `expand[]=latest_charge` is rejected with HTTP 400 — the lookup silently produced nothing. The GET is now pinned (read-only, so it never changes the account), and the unreachable `charges.data` fallback is gone.
- **Multi-channel hosts:** the Stripe payment method is now resolved for the order's channel, so two channels with different Stripe accounts each use their own key.
- `postcode_mismatch` no longer fires when one postcode is a partial form of the other (5-digit ZIP vs ZIP+4, UK outward code vs full postcode).

## [0.18.0] — 2026-09-08

### Added
- **Postcode / AVS mismatch signals.** Three new weighted signals: `avs_postcode_fail` (35) and `avs_address_fail` (20) fire when the card issuer's AVS verdict on the billing postcode / street address is an explicit *fail*; `postcode_mismatch` (8) fires when the typed billing and shipping postcodes differ within the same country. AVS verdicts come from a host `avsResolver` option (any gateway), from `Payment.metadata` (`avs: { postalCode, line1 }`, Stripe-style `checks`, or flat keys), or — for orders paid through Vendure's `StripePlugin` — automatically, by fetching the PaymentIntent's latest charge with the payment method's own API key. Fails open; `unavailable` / `unchecked` never score.
- **Rules → Signals:** *Check card AVS with Stripe* toggle per channel (`avsLookup`, default on).
- **Simulate:** billing / shipping postcode and card AVS postcode / street result inputs, so the new signals can be tried against live data.
- Exports: `AvsCheck`, `AvsResult`, `avsFromMetadata`, `avsFromStripeCharge`, `fetchStripeAvs`, `normalisePostcode`, `parseAvsCheck`, `postcodesDiffer`.

### Notes
- Stripe only runs AVS when the checkout sends the billing address with the payment. The Payment Element does not collect a street address (and often no postcode) by itself, so pass the order's address in `confirmPayment` → `confirmParams.payment_method_data.billing_details` — see README → Postcode / AVS. Wallet payments (Apple Pay, Google Pay, Link) carry no AVS checks.

### Changed
- `AssessInput` gains `billingPostalCode`, `shippingPostalCode` and `avs`; the order guard fills them from the order's addresses and `FraudPreventionService.resolveAvsForOrder()`.

## [0.17.1] — 2026-09-02

### Changed
- **Branding.** The bundled `hulo-global-logo.svg` is now the HG wordmark on the HULO black rounded square (the same mark as the huloglobal.com header), with explicit `-light` and `-dark` variants alongside the auto-switching default.

## [0.17.0] — 2026-09-02

### Added
- **Licence & billing card in the admin.** Always visible: the current state (free tier, free trial with first-charge date, monthly/annual subscription, lifetime, or master licence) with the actions that apply — start the 14-day free trial or subscribe, buy lifetime, **Manage billing** (Stripe customer portal: update card, cancel, switch plan) and **Upgrade to lifetime** (the old subscription stops billing at the end of its paid period). Requires licence SDK ^0.14.0.

## [0.16.1] — 2026-09-02

### Changed
- **The 14-day free trial is now card-backed.** Unlicensed installs run in the free tier; start the trial from the admin banner (monthly or annual → *Start 14-day free trial*) — Stripe collects a card, nothing is charged until day 15, cancel any time before then, one trial per customer — and the licence installs itself within a minute. The automatic no-card evaluation window is retired (licence SDK ^0.13.0).

## [0.16.0] — 2026-09-02

### Added
- **Buy licence from the admin.** The evaluation / free-tier banner now has a plan picker and a **Buy licence** button: checkout opens in a new tab and, once payment completes, the licence **installs itself** — no email round-trip, no `.env` edit, no restart. Renewed subscription keys are picked up automatically too. New admin endpoints `licence/purchase-link` and `licence/claim-status`.

### Changed
- Requires `@huloglobal/vendure-licence-sdk` ^0.12.0.
- The 7-day card trial at checkout has been retired: every install already gets the 14-day no-card evaluation, and paid plans now bill from day one.

## [0.15.1] — 2026-09-02

### Changed
- **Licence SDK ^0.11.0.** Master licences (one key that activates every HULO plugin) and hardware-bound keys are now accepted by the runtime licence check.
- **Branding.** Refreshed HULO Global logo (inline HG monogram) in the admin UI.

## [0.15.0] — 2026-08-25

### Added
- **PostgreSQL support.** All of the plugin's SQL now runs on Postgres as
  well as MySQL/MariaDB — the licence SDK's new dialect adapter translates
  queries transparently at runtime, so no configuration is needed: the
  plugin follows whatever database your Vendure `dbConnectionOptions` use.
  Verified against PostgreSQL 17. MySQL/MariaDB installs are unaffected
  (byte-identical passthrough).

## [0.14.1] — 2026-08-25

### Added
- **"What's new" in the update banner.** The banner now links
  straight to this plugin's changelog page on huloglobal.com, so you
  can read exactly what a release contains before updating.

## [0.14.0] — 2026-08-23

### Added
- **One-click in-app updates.** The update banner now has an "Update
  now" button: the plugin installs the new version via your project's
  own package manager (yarn/npm/pnpm auto-detected), verifies it landed,
  and gracefully restarts under your process supervisor (pm2/systemd).
  Admin-only; the target version is verified against the npm registry;
  a failed install never restarts anything. Disable with
  HULO_SELF_UPDATE=off; force restart without a detected supervisor
  with HULO_SELF_UPDATE=force. Note: a separate worker process picks
  the update up on its next restart, and the admin UI itself refreshes
  after your next admin build.

## [0.13.0] — 2026-08-22

### Changed
- **"Off" no longer means "blind".** When protection is disabled the
  engine still evaluates every rule and records a shadow assessment
  (action 'shadow', never any holds). Risky shadow-scored orders warn in
  the server log, fan out to the ops channels (new 'shadow.risky'
  event), optionally email the admin, and the order-detail panel shows a
  "scored while protection was off" notice — so switching protection off
  never silently loses the risk picture.

## [0.12.0] — 2026-08-22

### Added
- **Fraud panel on the admin order page.** Every paid order's detail
  page now shows the risk score (/100), level, contributing signals and
  review-case status, colour-coded and adapted to the admin light/dark
  theme. Only rendered once the order has a settled payment. New
  GET order-assessment/:orderId admin endpoint.

## [0.11.0] — 2026-08-21

### Added
- **One-click threat-feed presets.** The Custom feeds section now offers
  seven curated, well-known public lists (IPsum L3+, blocklist.de,
  FireHOL L2/L3, Emerging Threats compromised, CINS Army, StopForumSpam
  toxic domains) as add-with-one-click presets — no more hunting URLs.
  All URLs verified live at publish time; already-added feeds are
  hidden from the preset row.

### Fixed
- Premium buttons (enforce mode, feed sync, custom feeds) were still
  disabled during the full-featured evaluation — gating now keys off
  the tier, so trial installs can use everything the server allows.

## [0.10.0] — 2026-08-21

### Added
- **In-admin licence activation.** Paste your key into the plugin's
  admin page and it verifies (signature, plugin id, domain binding,
  expiry, revocation) and activates instantly — no .env edit, no
  redeploy. The key persists in the shared hulo_licence_store table and
  is re-applied on every boot; an explicitly configured env/init key
  always wins. POST licence/activate + licence/deactivate endpoints.

## [0.9.1] — 2026-08-21

### Added
- Evaluation pings now include anonymous usage aggregates (counts only,
  never personal data) so the opt-in reminder emails can say what the
  plugin actually did during the trial.

## [0.9.0] — 2026-08-21

### Added
- **14-day full-featured evaluation.** Unlicensed installs now get the
  complete feature set for 14 days instead of the restricted free tier.
  Enforce mode, review-queue holds, threat feeds and alerts now also run during the evaluation window. The clock is anchored server-side (a hashed
  instance id — no personal data), so reinstalling does not restart it,
  and it fails open: if the licence server is unreachable the plugin
  keeps running fully. After the window the plugin drops to the free
  tier; all configuration is kept and reactivates instantly with a key.
- Admin-UI evaluation banner with live countdown and an optional
  "email me before it ends" reminder opt-in (explicit consent — no
  email is sent anywhere otherwise).

## [0.8.0] — 2026-08-04

### Added
- **Upload image / asset library** button in the message editor — opens
  Vendure's asset picker (browse or upload) and inserts the image, stored
  in your asset library. Editor selection is saved/restored so toolbar and
  colour actions apply reliably after a dialog opens.

## [0.7.0] — 2026-08-04

### Added
- **Full editor toolbar** for the customer messages: text + highlight
  colour, font size, underline/strikethrough, headings/quotes, numbered
  lists, indent/outdent, image insert, custom button, divider, alignment,
  clear-formatting and undo/redo.

### Fixed
- Editor text showed grey in dark mode (admin theme colouring bare block
  elements). Canvas content now forces dark ink on the white paper.

## [0.6.1] — 2026-08-04

### Fixed
- Dark mode: the customer-message editor canvas now reads as intentional
  white paper (framed, visible caret), and the message preview renders on
  white — it was showing on a dark surface, which misrepresented the
  email and clashed with its inline colours.

## [0.6.0] — 2026-08-04

### Added
- **Visual email editor** for the customer messages (held / approved /
  rejected): formatting toolbar, drag-and-drop variable chips, and a
  Visual / HTML toggle. Message bodies are now HTML-aware — the
  plain-text defaults still render as before, but you can build a fully
  styled HTML email and it passes through untouched.

## [0.5.0] — 2026-08-03

### Added
- **Custom threat feeds.** Add your own public blocklist URLs in the
  Lists tab — any line-based list (one entry per line, `#` comments
  ignored), typed as IP / CIDR range / email / email-domain. They sync
  nightly alongside the built-ins and are matched identically (CIDR
  included), with per-feed enable/disable, on-demand sync, and last
  sync count / error surfaced. Licensed feature.
- Endpoints: `GET/POST /fraud-prevention/feeds/custom`,
  `POST /feeds/custom/:id` (edit / `{sync:true}`), `DELETE /feeds/custom/:id`.

### Security
- Feed fetches reject non-http(s) schemes and internal/private targets
  (localhost, RFC-1918, link-local) as a basic SSRF guard, and cap the
  response at 30 MB.
## [0.4.3] — 2026-08-02

### Fixed
- Public `POST /fraud-prevention/check` returned Nest's default `201` for
  a POST; it's a read-only risk check, so it now returns `200`.

### Added
- End-to-end test suite (`@vendure/testing`, real MariaDB dialect): admin
  auth gating, public-check shape + rate limiting, and the assessment
  engine (disposable email, order value, returning-customer trust credit,
  blocklist incl. CIDR ranges, allowlist bypass, unlicensed enforce
  downgrade). 11 e2e tests.

## [0.4.2] — 2026-08-02

### Fixed
- **Webhook integration row showed nothing, Telegram row was wrong.** A
  regex repair back in 0.3.3 over-matched and deleted the Telegram chat-ID
  field and the entire Webhook case, leaving the Telegram row bound to the
  webhook secret. Both integration rows are restored: Telegram (bot token
  + chat ID) and Webhook (URL + signing secret).

### Added
- **Customer messages: multi-select + bulk reset.** Each of the three
  templates (held / approved / rejected) shows a default / customised
  badge; tick any combination and "Reset selected to default", or "Reset
  all to default" in one click. Per-template reset stays.

## [0.4.1] — 2026-08-02

### Fixed
- **Review queue froze the browser tab** ("page unresponsive") when
  toggling the per-case "email customer" / "blocklist" checkboxes. The
  checkboxes bound to method calls (`[ngModel]="caseNotify(id)"`) which
  Angular re-evaluated every change-detection pass. The per-case ticks
  are now seeded from the global defaults when cases load and bound to
  plain state. The Settings integrations list likewise iterates a stable
  array instead of one rebuilt each cycle.

## [0.4.0] — 2026-08-02

### Added
- **Silent resolution.** Approve and Reject each carry a per-case
  "email customer" tick — untick to resolve without telling the customer
  anything. Defaults follow the global settings.
- **Silent identity blocklist on reject.** A per-case "blocklist" tick
  (and a global default) quietly adds the rejected email + canonical +
  IP to the blocklist, so a fraudster is turned away next time and never
  learns why — the classic don't-tip-them-off move.
- **Global notification defaults**: email-on-approval, email-on-rejection
  and blocklist-on-reject are all channel-wide toggles in Settings; the
  per-case ticks pre-fill from them and override for the single case.

## [0.3.3] — 2026-08-02

### Fixed
- 0.3.2's `&#64;` escape was corrupted by the release tooling (sed `&`
  back-reference) and still shipped a bare `@` — admin builds kept
  failing. Repaired and verified: no bare `@` remains in any template
  text node.

## [0.3.2] — 2026-08-02

### Fixed
- Admin UI failed to compile under Angular 17+ block syntax: the literal
  `@BotFather` in the Telegram help text is now the `&#64;` entity.

### Changed
- New logo: shield + amber pulse trace (live risk monitoring), also used
  in the admin hero.

## [0.3.1] — 2026-08-02

### Changed
- **Rules tab simplified.** New Protection level presets — Relaxed /
  Balanced (recommended) / Strict — set thresholds and velocity limits
  in one click; every numeric field now lives behind an Advanced
  settings toggle. Editing any value flips the level to Custom.
- **Notifications redesigned** as an integrations list: one row per
  channel (Email, Slack, Discord, Teams, Telegram, Webhook) with a
  connected-status dot, expanding in place to its few fields — instead
  of seven URL inputs spread across the page.

## [0.3.0] — 2026-08-02

### Added
- **Ops notification fan-out**: Slack, **Discord**, **Microsoft Teams**,
  **Telegram** (bot token + chat id) and a **generic signed webhook**
  (JSON POST, HMAC-SHA256 in `X-Hulo-Signature`) — every held, approved,
  rejected and auto-released case pings all configured channels. Each
  transport fails independently.
- **Customisable customer messages, per channel**: the three gating
  outcomes (held / approved / rejected) are now editable templates with
  `{{orderCode}}`, `{{firstName}}`, `{{supportEmail}}` and
  `{{reviewHours}}` variables, live preview and one-click reset. Bodies
  are plain text (blank lines = paragraphs) so tone is editable without
  HTML foot-guns. Defaults rewritten to be honest without being alarming
  — a held order is "a quick security check", never an accusation, and a
  rejection includes a human-appeal path.
- **Hold-notice policy per channel**: tell the customer never / only at
  block level (default) / on every held order; plus a configurable
  `reviewHours` promise surfaced in the templates.
- Auto-released cases now email the customer with the approved template
  and post an ops event.

## [0.2.0] — 2026-08-02

### Added
- **IP intelligence** (ip-api.com, cached 30 days in `fraud_ip_intel`,
  fails open): VPN/proxy and datacentre-IP signals — the `blockVpnProxy`
  toggle finally does something — plus **IP vs billing-country mismatch**.
- **Email MX validation**: a domain that can't receive mail can't receive
  licence keys either. Authoritative NXDOMAIN/no-MX scores; DNS timeouts
  fail open. 24h in-memory cache.
- **Identity fan-out**: ≥3 distinct customer emails ordering from one IP
  inside 24h — the classic card-testing pattern.
- **Customer trust credit**: returning customers earn NEGATIVE points
  (−12 for 1–2 settled orders, −25 for 3+), counted by canonical email so
  plus-tag variants share one track record. Score floors at 0. High-value
  first orders still score as before.
- **Gibberish-email heuristic** (digit-heavy or keyboard-mash local
  parts; deliberately low-weight) and **billing/shipping country
  mismatch** signal.
- **Customer Lookup tab**: full dossier per email — orders, lifetime
  value, settled/cancelled split, failed payments, prior cases,
  assessment history, list status, one-click allow/block.
- **Slack alerts**: optional webhook pinged on every held order.
- **Auto-release timer** (per channel, default off): pending cases older
  than N hours auto-approve so held orders don't strand over a weekend.
- **CSV export** of the activity log.

## [0.1.0] — 2026-08-02

First release as a standalone plugin — a full rebuild of the fraud tooling
that previously lived inside the HULO host project, with the piece that
implementation never had: **real enforcement**.

### Added
- **Server-side order guard.** Every `OrderPlacedEvent` is assessed — the
  old `/check` endpoint required the storefront to call it, and nothing did.
- **Signal-based scoring engine** with per-channel weights: velocity
  (IP/hour, IP/day, email/day, email daily value), order value, disposable
  emails, block/allow lists, high-risk countries, failed payments,
  plus-addressing detection (emails canonicalised before velocity counting),
  first-order-high-value.
- **CIDR range matching.** Spamhaus DROP and FireHOL ship ranges; the old
  implementation stored them but never matched them. Prefix-filtered SQL +
  exact `ipInCidr` verification (unit-tested).
- **Enforcement modes** per channel: off / monitor / enforce, with separate
  review and block thresholds and a plain-English status sentence.
- **Review queue workflow.** Pending cases hold fulfilment (host hook:
  `pendingOrderIds()`); approve releases + emails the customer, reject
  cancels + emails. All decisions audited.
- **Multi-tab admin dashboard** on the verified HULO admin design system
  (WCAG AA both themes): Overview (KPIs, daily chart, top IPs with one-click
  block), Rules, Review queue (count badge), Lists (manual + feeds), Simulate
  (full signal breakdown, dry-run), Activity (filterable audit log),
  Settings (notifications).
- **Licensing** via the HULO licence SDK: free tier = monitor + manual lists
  + simulate; enforce, feed sync and alerts require a licence. Update banner
  + heartbeat as across the HULO suite.
- **Retention**: audit log pruned nightly (default 180 days).

### Changed
- Table names are inherited from the pre-plugin implementation
  (`fraud_config`, `fraud_log`, `fraud_blocked_orders`, `fraud_blocklist`,
  `fraud_whitelist`, `fraud_notification_config`) — upgrading preserves all
  live data; new columns are added automatically.

### Security
- Admin REST surface now requires an authenticated admin session
  (`ReadCatalog` / `UpdateCatalog`) — previously these endpoints were
  mounted without any auth guard. The public `/check` endpoint is
  rate-limited and returns a minimal shape (no signal internals to probe).
