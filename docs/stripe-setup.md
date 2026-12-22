# Stripe Setup — Coach SaaS Billing

Operational guide for provisioning Stripe for the per-seat coach SaaS plan
backed by the Stripe-mirror tables introduced in PR #53. The mirror lives
in `src/billing/` and the Prisma models `CoachSubscription`, `Invoice`,
`PaymentFailure`, and `StripeProcessedEvent`.

This doc is for operators (Bradley/Dynasia) standing up Stripe in staging
and production. It does **not** require code changes — every step is
performed in the Stripe dashboard or through the operator workflows of
section 3.

> **No secrets in this repo.** Never commit a real `sk_live_*`, `whsec_*`,
> or `price_*` value. Stripe credentials reach production only through the
> operator workflows in section 3 ("Setting production values"), and
> developer machines through `.env.local`.

---

## 1. Plan shape

One product, one recurring price, one Customer Portal config. The pricing
model is intentionally simple to keep the per-seat-billing decision in
human hands (OWNERs decide who goes live; coaches do not self-serve plan
changes).

| Field        | Value                                                            |
| ------------ | ---------------------------------------------------------------- |
| Product name | **Coach SaaS — Flat Plan**                                       |
| Description  | Per-coach platform fee, billed monthly.                          |
| Tax behavior | Inclusive (or per Stripe Tax config)                             |
| Price        | **$300.00 USD / month**, recurring                               |
| Billing      | Monthly, charge automatically                                    |
| Trial        | None at the price level (set per-coach via `start-subscription`) |
| Metadata     | `plan_tier=flat_300`                                             |

The `metadata.plan_tier` value is read by `BillingService.applySubscription`
indirectly through `stripe_price_id` on `CoachSubscription` — keep it stable
across staging and production so the mirror stays portable.

---

## 2. Stripe dashboard — step by step

Repeat sections 2.1–2.5 once per environment (staging and production are
**separate Stripe accounts** — see §6 below).

### 2.1 Create the product

1. Stripe dashboard → **Catalog → Products → + Add product**.
2. Name: `Coach SaaS — Flat Plan`.
3. Description: `Per-coach platform fee, billed monthly.`
4. Pricing model: **Standard pricing**.
5. Price: `$300.00`, currency `USD`, billing period `Monthly`, recurring.
6. Save. Copy the resulting `price_...` id — this becomes
   `STRIPE_PRICE_ID_FITNESS` in the env.

> **Naming note.** The env var is `STRIPE_PRICE_ID_FITNESS` for historical
> reasons (the original Phase 2A spec anticipated a separate
> `STRIPE_PRICE_ID_FINANCE` price for a finance vertical). Today both
> verticals use the same flat $300 price; leave `STRIPE_PRICE_ID_FINANCE`
> unset until a second price is actually created.

### 2.2 Configure the webhook event destinations

Coach payments use separate charges and transfers: the client pays on the
platform account (with the coach's account as `on_behalf_of`), and the server
then transfers the coach's share. So the charge, checkout, invoice, refund,
dispute and transfer events happen on the platform account, while each coach's
account changes and bank payouts happen on that coach's connected account.
Stripe sends those two groups through two different event destinations, and
each destination has its own signing secret. Both destinations of one Stripe
mode point at the same server endpoint, path `/api/v1/webhooks/stripe`, on the
server that holds that mode's values.

The production server (Fly:
`https://backend-spring-lake-3890.fly.dev/api/v1/webhooks/stripe`) holds live
values, so it gets only the live-mode destinations. Test-mode destinations must
never point at the production server, with one exception: while production
holds test values, fix step 1 of "Before PR #1316 deploys" (section 3) can
make a test mode replacement that points at it, and the live switch's step 11
disables it. Point them at a server that holds test values: a staging
server, if one is set up (this repo defines only the production Fly app, in
`fly.toml`), or test on a local server with the Stripe CLI instead (section
5.2), which needs no test-mode destination.

`test/stripe-ready-be-webhooks.spec.ts` fails when server code acts on an
event type this section does not list. An event type the server does not
handle is acknowledged and logged, so sending extra types is harmless;
leaving one out stops what it drives.

First, once per Stripe mode and before either destination is made, check the
account's default API version (change nothing): open
<https://dashboard.stripe.com/workbench/overview> in that mode (live mode for
production: if the page shows a sandbox or test mode, switch it to live mode)
and, under **API versions**, read the version marked (Default). If it ends in
`.acacia`, pick it as the API version of each destination (step 4). If it does
not end in `.acacia`, or no version shows (Default), stop: make no destination
and tell the operator which version it shows. The operator then reads which
versions the API version choice of step 4 offers in live mode (read only,
nothing saved; Stripe offers the account's default and the latest) and rules
on the way on; the owner makes no destination until the operator has ruled.
The owner runs no API call and no command line for this;
`docs/connect-setup.md` step 5 says why (since PR #1316 the server takes only
the `.acacia` family).

Steps, in the Stripe Dashboard, once per Stripe mode and its own server: live
mode for production; test mode only for a server that holds test values. The
Dashboard names are the ones Stripe's webhooks guide
(`docs.stripe.com/webhooks`) showed when checked on 2026-12-21:

1. Open <https://dashboard.stripe.com/webhooks> (**Workbench**, then the
   **Webhooks** tab), then **Create an event destination** (older Dashboards:
   **Developers**, then **Webhooks**, then **Add destination** or **Add
   endpoint**). For production, if the page shows a sandbox or test mode,
   switch it to live mode first.
2. Events from: **Your account** for destination 1; **Connected accounts**
   for destination 2 (older Dashboards: "Listen to events on Connected
   accounts").
3. Payload format: **Snapshot**, never **Thin**, even though Stripe marks
   Thin as recommended. A thin event carries only the event type and ids, with
   no `data`, and this server reads only snapshot events: it answers an event
   without `data` with a 400 ("Malformed Stripe event"), so every event of a
   Thin destination would be refused.
4. API version (Stripe asks for it on a Snapshot destination): pick the
   account's default version when it ends in `.acacia` (the check before step
   1; the server's own is `2024-09-30.acacia`,
   `src/billing/stripe-api.service.ts`). Never pick the latest version
   (`2026-12-16.endive` on 2026-12-21): since PR #1316 the server answers
   every event of a version outside `.acacia` with a 400. If the default does
   not end in `.acacia`, stop and tell the operator; make no destination.
5. Select exactly the events listed for that destination below.
6. Destination type **Webhook endpoint**, endpoint URL of the server that
   holds this mode's values (live mode: the production address above).
7. Take the destination's signing secret. Destination 1's is
   `STRIPE_WEBHOOK_SECRET` on the server; destination 2's is
   `STRIPE_CONNECT_WEBHOOK_SECRET` (while it is unset the server checks only
   the platform secret, so destination 2's events are refused). On the
   destination's page:
   - If the page offers a way to copy the secret without showing it, use
     that and do not click **Reveal secret**.
   - Only when the page offers no such way (Stripe's guide, checked
     2026-12-21, shows the secret only after **Reveal secret**, or **Click to
     reveal** on an existing destination's page): first make sure that
     no one else can see the screen and nothing is recording or sharing it
     (no screen share, recording or remote session is on), and open the
     GitHub form for the value in another tab (**Add environment secret**, or
     the pencil next to the name); only then click it.
   - Copy the value straight into the GitHub environment secret of the same
     name in the `production-secrets` environment
     (<https://github.com/BradleyGleavePortfolio/growth-project-backend/settings/environments>,
     then `production-secrets`; section 3, "Setting production values", says
     more), then leave the page.
   - After saving, copy any plain word so the secret leaves the clipboard.
     That does not clear Windows clipboard history or a clipboard synced to
     other devices: if either is on, open Windows **Settings**, **System**,
     **Clipboard**, and click **Clear** next to "Clear clipboard data".
   - Never paste a signing secret into
     chat, a PR, a ticket or a command line, or into an email or a document.
   - If anyone else may have seen the value, or a screen share, recording or
     remote session was on, treat it as leaked: tell the operator it was
     seen (never the value) and roll it at once, as step 5 of "Stripe key
     compromised" in `docs/runbooks/incident-secrets-leak.md` says. During
     the live switch (section 3), roll it and save the new value the same
     way, but ask for no separate workflow run: the switch's own step 9 or
     step 10 carries it.
8. These server values must all come from the same Stripe mode (test or
   live) and are changed together: `STRIPE_SECRET_KEY`,
   `STRIPE_PUBLISHABLE_KEY` (the server hands it to the app and to the web
   pay page with every client payment), `STRIPE_WEBHOOK_SECRET`,
   `STRIPE_CONNECT_WEBHOOK_SECRET`, `STRIPE_WEBHOOK_SECRET_NEXT` when it holds
   a value (section 7), the coach plan price ids (`STRIPE_PRICE_ID_FITNESS`
   and the team tier prices `STRIPE_PRICE_GROWTH`, `STRIPE_PRICE_PRO`,
   `STRIPE_PRICE_ENTERPRISE` and `STRIPE_PRICE_STAFF_SEAT`, section 8) and
   `STRIPE_CUSTOMER_PORTAL_LOGIN_URL`. One exception: destination 2's live
   signing secret, `STRIPE_CONNECT_WEBHOOK_SECRET`, goes in now, before the
   live switch, whatever Stripe mode production holds (section 3,
   "Destination 2 goes live", says why that is safe). Destination 2 goes live
   in one order, the same here, in section 3 and in `docs/connect-setup.md`
   step 6:
   1. Add destination 2 (Connected accounts, **Snapshot**), steps 1 to 6, in
      live mode, with the API version the check before step 1 found ending
      in `.acacia`; if that check said stop, stop here and report it to the
      operator.
   2. Save its signing secret as the `production-secrets` environment secret
      `STRIPE_CONNECT_WEBHOOK_SECRET`, as step 7 says, and tell the operator
      it is saved.
   3. The operator runs **Fly Env Sync (operator)** the same day (section 3
      says how): plan, then apply with `deploy_staged=true`. Its line for
      `STRIPE_CONNECT_WEBHOOK_SECRET` merges only after step 2.
   4. The operator runs **Fly Deploy** for the `main` head (after the
      backup): step 3 only restarts the build production already runs, and a
      build from before PR #1300 does not read
      `STRIPE_CONNECT_WEBHOOK_SECRET`. A head that holds PR #1316, which
      production does not run yet, is deployed only after "Before PR #1316
      deploys" (section 3) passed.
   5. The operator opens destination 2's **Event deliveries** tab and checks
      that new events show Delivered (open one: `200`).

   Until step 4 the server refuses destination 2's events with a 400;
   section 3 ("Destination 2 goes live") says what waits and how a missed
   event is sent again.

#### Destination 1: Your account (platform events)

One event per line; the reason follows each.

- `checkout.session.completed`: a hosted package checkout or an AI credit
  pack completes; the purchase activates and the coach's share is settled.
- `checkout.session.async_payment_succeeded`: a delayed payment method
  settled; the held purchase activates once.
- `checkout.session.async_payment_failed`: a delayed payment failed; the held
  purchase is closed.
- `checkout.session.expired`: closes an abandoned checkout (a refill becomes
  `failed`, a package purchase becomes `expired`).
- `payment_intent.succeeded`: in-app and web pay page payments activate and
  settle; a guest purchase converts.
- `payment_intent.payment_failed`: a failed in-app, guest or renewal payment.
- `payment_intent.requires_action`: logged only (3D Secure in progress);
  optional.
- `setup_intent.succeeded`: a trial card is saved and made the subscription's
  default.
- `invoice.paid`: a renewal is paid; access extends and the coach's share is
  settled.
- `invoice.payment_succeeded`: the same as `invoice.paid` (Stripe sends one
  or the other; the server treats them the same).
- `invoice.payment_failed`: a renewal failed; the payment retry steps start.
- `customer.subscription.created`: package plans and the coach plan mirror.
- `customer.subscription.updated`: the same mirror.
- `customer.subscription.deleted`: a plan ended or was canceled.
- `customer.subscription.trial_will_end`: the "your free trial ends on"
  notice three days before the first charge (a 10-minute reconciler records
  any notice this event missed).
- `customer.updated`: the saved default card.
- `charge.refunded`: a refund reverses the coach's share and ends access as
  the refund rules say.
- `charge.refund.updated`: a refund's later status (older event name).
- `refund.updated`: a refund's later status.
- `charge.dispute.created`: a dispute pauses access and moves the coach's
  share.
- `charge.dispute.updated`: a dispute's status changed.
- `charge.dispute.closed`: a dispute ended. A win restores access to a one-time
  sale; on a plan that repeats only the coach's restart does.
- `transfer.reversed`: a transfer to a coach was reversed.
- `transfer.failed`: a head-coach split transfer failed and the coach is
  told. Stripe's current event list may not offer it; if the Dashboard does
  not, skip it.

#### Destination 2: Connected accounts (events on each coach's Stripe account)

- `account.updated`: a coach's account status (can take charges, can be
  paid out, what Stripe still needs); this is what turns Get paid to ready.
- `capability.updated`: the same status, when one capability changes.
- `account.application.deauthorized`: a coach disconnected TGP from their
  Stripe account; charges stop at once, and the server records the disconnect
  once PR #1315 is deployed (before that it reads no account from this event
  and records nothing).
- `payout.paid`: a coach's bank payout landed.
- `payout.failed`: a coach's bank payout failed; the coach is told.
- `payout.canceled`: a coach's bank payout was canceled; the coach is told.

A destination 2 made in live mode also sends the test mode events of
connected accounts, signed with its live secret (Stripe's Connect webhooks
guide, checked 2026-12-21: a production Connect destination receives "both
live and test webhooks"); one made in test mode sends only test mode events,
and a sandbox needs its own destination. The server does not read
`livemode`, so production takes both.

Not needed for coach payments: `/api/v1/webhooks/payouts-v2/stripe-connect`
(Bank-Account Payouts v2, off) and `/api/v1/webhooks/talent-marketplace/connect`
(talent marketplace). Add no destination for them.

### 2.3 Configure the Customer Portal

The `/v1/coach/me/billing/portal-session` endpoint requires a configured
Portal. The endpoint has two paths:

- **Per-coach SDK session** (preferred). When `STRIPE_SECRET_KEY` is set,
  the endpoint resolves the coach's `stripe_customer_id` from
  `CoachSubscription` (or `CoachProfile` as fallback) and calls
  `POST /v1/billing_portal/sessions` with `customer` and `return_url`,
  taking each coach straight into their own account with no extra auth.
  The return URL comes from `STRIPE_BILLING_PORTAL_RETURN_URL` and
  defaults to `https://console.thegrowthproject.app/billing`. Returns
  `{ url }`.
- **Hosted login-link fallback**. When `STRIPE_SECRET_KEY` is unset but
  `STRIPE_CUSTOMER_PORTAL_LOGIN_URL` is set, the endpoint returns the
  hosted Customer Portal login link with `fallback: true`. The coach
  authenticates by entering the email Stripe has on file. Useful for
  environments without server-side Stripe credentials, and as a break-glass
  while the SDK path is rolled out. When neither is set the endpoint
  returns `STRIPE_NOT_CONFIGURED` and the console renders the empty state.

1. Stripe dashboard → **Settings → Billing → Customer portal**.
2. Branding: upload product logo and accent colour.
3. **Functionality**:
   - Update payment method: ✅
   - View billing history & invoices: ✅
   - Update billing/shipping address: ✅
   - Cancel subscriptions: ❌ (cancellation goes through OWNER tooling so
     we can reconcile against `CoachProfile`)
   - Switch plans: ❌ (single price today)
   - Pause subscriptions: ❌
4. **Business information**: privacy policy URL, terms of service URL,
   support email/phone.
5. **Login link**: enable the hosted login page. Copy the resulting URL
   (shape `https://billing.stripe.com/p/login/<token>`) — this becomes
   `STRIPE_CUSTOMER_PORTAL_LOGIN_URL`. The current production link is
   `https://billing.stripe.com/p/login/28EbJ1bSi0VVf9keaG4Ni00`; treat
   this as the source of truth for the prod value and never paste it
   into a non-prod environment. Login links are not secrets (they are
   safe to share with end users) but environment separation still
   matters — staging coaches must not be sent to a prod portal.
6. Save.

### 2.4 Configure Stripe Tax (optional but recommended)

Per-coach plans are US-domestic today, so registering for Tax is optional.
If/when Tax is enabled, set `automatic_tax[enabled]=true` on subscription
creation in the Phase 2A follow-up PR.

### 2.5 Smoke-test the endpoint with the Stripe CLI

See §5. Do this **before** flipping `BILLING_ENFORCEMENT=enforce`.

---

## 3. Environment variables

Listed in `.env.example`. Production values go in as described in
"Setting production values" below, never typed into a command line.

| Var                                | Required in prod    | Source / format                                                      | Example (placeholder)                          |
| ---------------------------------- | ------------------- | -------------------------------------------------------------------- | ---------------------------------------------- |
| `STRIPE_SECRET_KEY`                | Yes                 | "Make the live secret key" (section 3): Full access, shown once      | `sk_live_xxx`                                  |
| `STRIPE_PUBLISHABLE_KEY`           | Yes                 | API keys page, Publishable key (same mode as the secret key)         | `pk_live_xxx`                                  |
| `STRIPE_WEBHOOK_SECRET`            | Yes                 | Endpoint signing secret                                              | `whsec_xxx`                                    |
| `STRIPE_CONNECT_WEBHOOK_SECRET`    | Yes (coach payouts) | Signing secret of destination 2, Connected accounts (section 2.2)    | `whsec_xxx`                                    |
| `STRIPE_PRICE_ID_FITNESS`          | Yes                 | Product price id                                                     | `price_xxx`                                    |
| `STRIPE_PRICE_ID_FINANCE`          | No                  | Future second vertical                                               | (unset)                                        |
| `STRIPE_BILLING_PORTAL_RETURN_URL` | No                  | URL Stripe redirects coaches back to after the portal session        | `https://console.thegrowthproject.app/billing` |
| `STRIPE_CUSTOMER_PORTAL_LOGIN_URL` | No (recommended)    | Stripe dashboard → Settings → Billing → Customer portal → Login link | `https://billing.stripe.com/p/login/...`       |
| `BILLING_ENFORCEMENT`              | Yes (after rollout) | `observe` (default) or `enforce`                                     | `enforce`                                      |

Behavior when unset:

- **All `STRIPE_*` unset.** `/v1/coach/me/billing` returns the empty
  mirror (`{ subscription: null, invoices: [] }`). The portal-session and
  start-subscription endpoints return `STRIPE_NOT_CONFIGURED`. The webhook
  endpoint rejects every request with `400`. Tests do not require any of
  these to be set.
- **`STRIPE_CUSTOMER_PORTAL_LOGIN_URL` set, `STRIPE_SECRET_KEY` unset.**
  `/v1/coach/me/billing/portal-session` returns
  `{ url, fallback: true, coachId }` pointing at the hosted Customer
  Portal login page. The coach authenticates with the email Stripe has on
  file. The webhook and start-subscription endpoints still report
  `STRIPE_NOT_CONFIGURED` — only the portal-session path uses this var.
- **Both `STRIPE_SECRET_KEY` and `STRIPE_CUSTOMER_PORTAL_LOGIN_URL` set.**
  The per-coach SDK session takes precedence (returns `fallback: false`).
  The login URL is unused but keeping it set is fine and gives operators
  a documented break-glass if the SDK path ever needs to be disabled.
- **`BILLING_ENFORCEMENT` unset or anything other than `enforce`.**
  `SubscriptionGuard` runs in observe-only mode: the lookup happens but
  every request is allowed through. This is the correct posture during
  rollout.
- **`BILLING_ENFORCEMENT=enforce`.** The guard denies inactive,
  past-due-past-grace, canceled, and paused subscriptions. Set this
  **only after** every active coach has a `CoachSubscription` row written
  by the `customer.subscription.created` webhook.

### Setting production values

The production Fly app is `backend-spring-lake-3890` (`fly.toml`). The owner
never types a Stripe value into a command line, and never pastes one into
chat, a PR or a ticket. Each value goes in as a GitHub environment secret of
the same name in the `production-secrets` environment: open
<https://github.com/BradleyGleavePortfolio/growth-project-backend/settings/environments>,
click `production-secrets`, then **Add environment secret** (for a value that
is already there, the pencil next to it). Once it is saved there, open
<https://github.com/BradleyGleavePortfolio/growth-project-backend/settings/secrets/actions>
(Settings, Secrets and variables, Actions) and look at the **Repository
secrets** list for any `STRIPE_` name: delete each one whose
`production-secrets` twin is saved, because a repository secret reaches any
workflow on any branch with no approval. An operator workflow that runs in
that environment, and waits for the owner's approval on each run, then copies
it to the Fly app:

| Value                              | Copied to Fly by                                                |
| ---------------------------------- | --------------------------------------------------------------- |
| `STRIPE_SECRET_KEY`                | **Fly Secrets Set (operator)**                                  |
| `STRIPE_WEBHOOK_SECRET`            | **Fly Secrets Set (operator)**                                  |
| `STRIPE_CONNECT_WEBHOOK_SECRET`    | **Fly Env Sync (operator)**, once its manifest line is merged   |
| `STRIPE_PUBLISHABLE_KEY`           | pending: **Fly Secrets Set (operator)** and a Stripe mode check |
| `STRIPE_WEBHOOK_SECRET_NEXT`       | nothing yet: pending; it stays unset (section 7)                |
| Team tier prices (section 8)       | nothing yet: needs a **Fly Env Sync (operator)** line for each  |
| `STRIPE_CUSTOMER_PORTAL_LOGIN_URL` | nothing yet: needs a **Fly Env Sync (operator)** line           |
| `BILLING_ENFORCEMENT`              | **Fly Env Sync (operator)**: its manifest line, now `"unset"`   |

- **Fly Secrets Set (operator)** (`.github/workflows/fly-secrets-set.yml`)
  copies `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` and `SENTRY_DSN` from
  those environment secrets. The same run also rewrites the values fixed in
  the workflow file: the public addresses `PUBLIC_INVITE_BASE_URL` and
  `PUBLIC_WEB_SIGNUP_URL`, `CORS_ORIGINS` and `STRIPE_PRICE_ID_FITNESS`.
  Then it restarts the machines at once. So if section 2.1 made a different
  price, or a fixed value is out of date, that workflow line changes first (an
  operator job). As long as that file still writes `APP_STORE_URL` and
  `PLAY_STORE_URL`, every run also sets both store links back to the two
  `/download` pages. Right after it, set the App Store address again, and from
  launch day on the Google Play address too. The run stops before writing
  anything if one of its three environment secrets is missing. `STRIPE_PUBLISHABLE_KEY` has no path yet: an operator job
  (STRIPE-PUBLISHABLE-PATH-BE, PR #1313) makes this workflow copy it from
  the `production-secrets` environment in the same run as
  `STRIPE_SECRET_KEY`, with a check that both keys are the same mode.
- **Fly Env Sync (operator)** (`docs/runbooks/launch-flags.md`) copies a name
  only when `.github/fly-env-desired-state.json` declares it `github-secret`
  and `.github/workflows/fly-env-sync.yml` passes that environment secret in.
  A new name is four lines in two files: in the manifest, its `secrets` line
  and its `gates` line; and one source line in each of the two source blocks
  of `.github/workflows/fly-env-sync.yml` (plan and stage). That is an
  operator job, reviewed like any PR. Its plan fails while the environment
  secret is missing, so the owner saves the value first. Apply only stages: a
  value takes effect at once only with `deploy_staged=true` (one rolling
  restart), otherwise at the next restart.
- `BILLING_ENFORCEMENT` stays `"unset"` (observe-only) for the first deploy;
  section 4 step 7 says when and how it flips.

#### Make the live secret key

Stripe has no live secret key until one is made, and it shows the key only
once, the moment it is made (Stripe's API keys guide, checked 2026-12-21).
Make it at the live switch (below), in one sitting:

1. Before the first click: no one else can see the screen and nothing is
   recording or sharing it (no screen share, recording or remote session is
   on). Stripe shows the key as soon as step 6 makes it.
2. Open <https://dashboard.stripe.com/apikeys>. If the page shows a sandbox or
   test mode, switch it to live mode.
3. Click **Create secret key**.
4. On **Choose how you'll use this key**, pick building your own integration:
   never the choice that gives an AI agent access (Stripe holds such a key's
   refunds and payouts for approval), and not a third-party plugin.
5. Permissions: **Full access** (why: below). Not **Full access (except
   sensitive permissions)**: Stripe leaves out creating connected accounts and
   money leaving the account, and this server needs both.
6. On **Name and review your key**, check that it shows **Full access** (any
   other choice makes a restricted key, which the server refuses: Connect
   turns off), name it `TGP production server`, then click **Create key**.
7. Click the key to copy it and paste it straight into the
   `production-secrets` environment secret `STRIPE_SECRET_KEY`
   (<https://github.com/BradleyGleavePortfolio/growth-project-backend/settings/environments>,
   then `production-secrets`). Paste the key alone, with no space or line
   break before or after it. Never paste it into chat, a PR, a ticket or a
   command line, or into an email or a document.
8. After saving, copy any plain word so the key leaves the clipboard (and
   clear clipboard history as section 2.2 step 7 says), then leave the page.
   If anyone else may have seen the key, or a screen share, recording or
   remote session was on, treat it as leaked: tell the operator it was seen
   (never the key) and follow `docs/runbooks/incident-secrets-leak.md`
   ("Stripe key compromised") at once. During the live switch, before its
   step 10 has passed, no server uses this key yet: do that runbook's steps 1
   to 3 (roll and save), ask for no separate workflow run, and the switch's
   own step 10 carries it.
9. To roll the key (it is lost before it is saved, or the live switch's step
   10 or 13 sends you here), first do step 1's check: no one else can see the
   screen and nothing is recording or sharing it. Then, on
   <https://dashboard.stripe.com/apikeys> in live mode, open the key's
   menu (three dots), pick **Rotate key**, the expiration **Now**, then
   **Rotate API key**. Save the new key as steps 7 and 8 say, but before
   leaving the page, in **Add a note** write where it is saved (for example,
   GitHub production-secrets), then click **Rotate**, then leave the page.
10. Keep the modes together: `STRIPE_PUBLISHABLE_KEY` (the live **Publishable
    key** on the same page, so the same Stripe account), this key and both
    signing secrets must be from the same mode and change together (section 2.2 step 8, and "The live switch"
    below).

Why **Full access**: the server calls Stripe
(`src/billing/stripe-api.service.ts`,
`src/connect/stripe-connect-api.service.ts`) for:

- Connect: each coach's Express account (create and read, and the boot check
  that Connect is on), onboarding links and Express Dashboard links. Stripe
  marks these permissions elevated risk.
- Money movement: transfers of each coach's share (create, read, reverse),
  also elevated risk; and, on a coach's account, its balance, balance history
  and payouts (read).
- Payments: customers, payment methods, payment intents, setup intents,
  ephemeral keys, Checkout Sessions, charges (read), refunds (create and
  read) and disputes (read).
- Billing: products, prices, subscriptions, subscription items, invoices
  (read, finalize, pay, void, mark uncollectible) and Customer Portal
  sessions.

A custom key would need all of these, the two elevated-risk groups included,
so it would be little narrower, and a permission left out shows up only as a
failed real payment or payout. The server's log redaction
(`src/common/redact-secrets.ts`) also knows the full-access key's prefix, not
a custom key's. A narrower key is a later operator job.

#### Destination 2 goes live

One order, the same in section 2.2 step 8 and in `docs/connect-setup.md`
step 6. The owner does it now, whatever Stripe mode production holds, before
the live switch. This is safe: the server checks no Stripe mode on these
events, and while production holds test values a live event names a coach
account the server never made, so the server answers it and changes no coach,
client or package record and sends no alert. A test mode event of a coach
account also comes through it (destination 2 made in live mode sends those
too, section 2.2), and the server handles it as that account's own event, as
a test mode destination 2 would. Skip a step that is already
done; never do one twice (a second destination 2 replaces the saved secret,
and the first one then fails every event).

1. Add destination 2 (Connected accounts, **Snapshot**), section 2.2 steps 1
   to 6, in live mode, with the API version section 2.2's check found ending
   in `.acacia`; if that check said stop, stop here and report it to the
   operator.
2. Save its signing secret as the `production-secrets` environment secret
   `STRIPE_CONNECT_WEBHOOK_SECRET`, as section 2.2 step 7 says, and tell the
   operator it is saved.
3. The operator runs **Fly Env Sync (operator)** the same day: plan, then
   apply with `deploy_staged=true` (one rolling restart). Its line for
   `STRIPE_CONNECT_WEBHOOK_SECRET` (PR #1311) merges only after step 2,
   because every plan fails while the secret is missing, so PR #1311 merges
   before the live switch, and the live switch's wait for PR #1313 (its first
   step) ends after it.
4. The operator runs **Fly Deploy** for the `main` head (the batch deploy,
   after the backup, `docs/deploy-runbook.md`). A head that holds PR #1316,
   which production does not run yet, is deployed only after "Before PR
   #1316 deploys" (below) passed. Step 3 only restarts the
   build production already runs, and a build from before PR #1300 does not
   read `STRIPE_CONNECT_WEBHOOK_SECRET` (on 2026-12-21 production still ran
   such a build).
   Skip this step only when production already runs `main` from PR #1300 on.
5. The operator opens destination 2's **Event deliveries** tab
   (<https://dashboard.stripe.com/webhooks>, then destination 2) and checks
   that new events show Delivered (open one: `200`). In live mode this needs
   a real event, such as a coach's account change. While production holds
   test values no coach has a live Stripe account, so the first live event
   comes after the live switch: the operator checks destination 2's **Event
   deliveries** on the day the first coach finishes live onboarding, and
   treats a delivery that is not Delivered as section 10's first row.

Until step 4 the server refuses destination 2's events with a 400. No money
stops: payments, transfers and refunds come through destination 1 and the
server's own calls to Stripe, and the server also reads each coach's account
status from Stripe itself. What waits for step 4: the payout failed and payout
canceled alerts to the coach, and recording a coach who disconnects TGP from
their Stripe account, which also needs PR #1315 deployed (before it the
server reads no account from that event and records nothing). Stripe retries each refused event for up to 3 days in
live mode, so do steps 2 to 4 within that time. An event older than that, or one that came
while the destination was disabled (section 9 step 2), is not sent again by
itself: the operator resends it from that destination's **Event deliveries**
tab (open the event, then **Resend**; up to 15 days after the event).

#### Before PR #1316 deploys: every destination on the server's API version

PR #1316 makes the server answer with a 400 every event whose API version is
outside its pinned family, `.acacia` (its own version is `2024-09-30.acacia`;
log line `stripe_webhook_api_version_refused`), and Stripe fixes a
destination's version when the destination is made. So before the operator
runs **Fly Deploy** for a `main` head that holds PR #1316, the owner checks
every destination that sends to the production address, by links only, and
the operator deploys only when every one passes:

1. Open <https://dashboard.stripe.com/webhooks> (live mode), then
   <https://dashboard.stripe.com/test/webhooks> (test mode, or the sandbox's
   webhooks page). In each, click every destination whose endpoint is the
   production address: destination 1 (Events from **Your account**) and
   destination 2 (Events from **Connected accounts**).
2. On each destination's page, read its API version. Change nothing. If the
   page shows no API version, it does not pass: tell the operator.
3. Tell the operator, for each destination, its mode, its Events from and its
   API version (a version is not secret). It passes when the version ends in
   `.acacia`.

If one does not pass, the operator does not deploy PR #1316, and the fix goes
in this order, never another:

1. Make the replacement first: a new destination in the same Stripe mode as
   the one it replaces (a test mode one on
   <https://dashboard.stripe.com/test/webhooks>, not in live mode), with the
   same Events from, exactly the events section 2.2 step 5 lists for it and
   the production address, on a version that ends in `.acacia`. The owner
   makes it with section 2.2's steps 1 to 6 in that mode only when the
   account's default version ends in `.acacia` (section 2.2, the check before
   step 1); otherwise the operator makes it through Stripe's API in that
   mode, in live mode only after the owner's go-ahead. Which secret key that
   call uses (a live key in live mode, a test key in test mode) is a stop the
   operator settles with the owner first, never a pasted key. The call's
   answer holds the new destination's secret: the operator never prints or
   keeps it, and before anything is saved the owner rolls it with the expiry
   now, this once (section 7 steps 1 and 2 only, for the new destination, on
   the webhooks page of its own mode, its screen check first; this roll saves
   nothing, and nothing uses it yet). Its signing secret goes in as section 7
   says for the new destination, on the webhooks page of its own mode
   (<https://dashboard.stripe.com/test/webhooks> for a test mode one; section
   7's links open the live mode page), only when production holds the old
   destination's secret now: destination 1 of the Stripe mode production
   holds, or live destination 2. A destination whose secret production does
   not hold gets no secret saved now, as its events already get a 400: a
   test mode destination 2 once live destination 2 is in, and any test mode
   destination after the live switch, need no replacement (step 3 disables
   them); live destination 1 before the live switch gets its replacement,
   whose secret the live switch's step 6 saves. When a secret was saved, the
   operator checks that the new destination's **Event deliveries** show
   Delivered (open one: `200`); the old destination's events then get a 400
   (their secret is no longer saved), while the new one carries the same
   events.
2. The operator resends the events the server refused for their version, if
   PR #1316 was already deployed. No Stripe page says which destination a
   Dashboard **Resend** goes to, so it is not used for this. The dependable
   way is Stripe's CLI with the new destination named:
   `stripe events resend <event id> --webhook-endpoint=<new destination id>`,
   with `--live` in live mode and `--account=<coach account id>` for a
   destination 2 event, up to 30 days after the event (Stripe's CLI
   reference, checked 2026-12-21). For a live mode replacement it is a live
   mode call, which the operator runs only after the owner's go-ahead. It is
   never an owner step: the operator runs it, then checks that the new
   destination's **Event deliveries** show those events Delivered.
3. Only then the owner disables the old destination: on its page, open its
   menu (three dots) and disable it. Never disable it first: Stripe stops
   retrying a disabled destination's events, and does not send again an event
   that got a 400 once its destination is disabled (Stripe's versioning and
   webhooks guides, checked 2026-12-21).

#### The live switch (test mode to live mode)

The values of section 2.2 step 8 change together, in one sitting that ends in
one restart and one deploy; destination 2's signing secret is already in
("Destination 2 goes live", done first). Production's Stripe mode cannot be
read from names, so first look at what is already live, by links only: on
<https://dashboard.stripe.com/apikeys> in live mode, a secret key whose menu
(three dots), **View request logs**, shows recent requests is in use somewhere
(request logs show any caller, not only production); on
<https://dashboard.stripe.com/webhooks> in live mode, a destination for the
production address whose **Event deliveries** show Delivered is live. Skip
each step below that is already done, and never do one twice: a second live
key or destination replaces a value that works. Events Stripe sends to a live
destination before steps 10 and 12 get a 400 and are retried for up to 3
days, so do steps 4 to 13 the same day.

Before this switch, the owner turns on Stripe's emails about disputes:
[Before the first live sale](runbooks/answer-a-dispute.md#before-the-first-live-sale).

1. Do not start until the operator says the publishable key's path is merged
   (pending, PR #1313: Fly Secrets Set (operator) copies
   `STRIPE_PUBLISHABLE_KEY` from the `production-secrets` environment in the
   same run as `STRIPE_SECRET_KEY`, with a mode check). PR #1313 itself
   merges only after the owner saves the publishable key of the Stripe mode
   production holds now, as `docs/runbooks/launch-flags.md` ("Stripe API
   keys", PR #1313) says; that save is not a step of this switch. A live
   secret key with a test publishable key fails every client payment, and
   every Fly Secrets Set run copies whatever is saved, so no value of this
   switch is saved before this step. PR #1313 merges
   after PR #1311, which merges after the owner saved destination 2's signing
   secret, so destination 2 is in before this wait ends.
2. Before anything is saved, the operator checks that the hard-coded
   `STRIPE_PRICE_ID_FITNESS` line of the Fly Secrets Set workflow is a live
   mode price (if not, that line changes first, section 3), and that the
   `production-secrets` environment holds `SENTRY_DSN` (Fly Secrets Set stops
   without it). The owner can confirm the price by link: in live mode, search
   <https://dashboard.stripe.com/products> for the price id the operator
   gives; a test mode price is not found there.
3. The operator checks, before anything is saved, whether production holds
   Stripe ids saved while production held test values, by table and count
   only: for each column below (every column of `prisma/schema.prisma` that
   holds a Stripe id), the count of rows where it is not empty.
   - `CoachProfile`: `stripe_customer_id`, `stripe_subscription_id`
   - `CoachSubscription`: `stripe_customer_id`, `stripe_subscription_id`, `stripe_price_id`
   - `Invoice`: `stripe_invoice_id`, `stripe_customer_id`
   - `PaymentFailure`: `stripe_invoice_id`, `stripe_event_id`
   - `StripeProcessedEvent`: `stripe_event_id`
   - `ConnectAccount`: `stripe_account_id`
   - `TeamSubCoachAssignment`: `stripe_subscription_item_id`
   - `CoachPackage`: `stripe_price_id`, `stripe_product_id`, `recurring_stripe_price_id`
   - `GuestCheckout`: `stripe_payment_intent_id`, `stripe_customer_id`, `stripe_subscription_id`
   - `ConnectCustomer`: `stripe_customer_id`, `default_payment_method_id`
   - `ClientPurchase`: `stripe_checkout_session_id`, `stripe_payment_intent_id`, `stripe_subscription_id`, `stripe_customer_id`, `stripe_destination_account`
   - `PackageTrialNotice`: `stripe_event_id`
   - `PackageTrialConflict`: `stripe_subscription_id`
   - `SplitLedgerEntry`: `payee_stripe_account_id`, `stripe_charge_id`, `stripe_application_fee_id`, `stripe_transfer_id`
   - `ConnectTransfer`: `destination_stripe_account_id`, `source_stripe_charge_id`, `stripe_transfer_id`
   - `TransferReversalOp`: `stripe_reversal_id`
   - `ChargeSettlement`: `stripe_charge_id`, `stripe_balance_transaction_id`, `stripe_invoice_id`, `reconcile_dispute_id`
   - `PayoutAdjustmentNotice`: `stripe_charge_id`
   - `ClientBillingOperation`: `setup_intent_id`
   - `DunningDisputeObligation`: `stripe_dispute_id`, `stripe_charge_id`
   - `PayoutSnapshot`: `stripe_account_id`, `last_payout_stripe_id`
   - `PayoutMethod`: `stripe_external_account_id`
   - `ChargeRefund`: `stripe_refund_id`, `stripe_charge_id`, `transfer_reversal_stripe_id`
   - `PartialRefundDecision`: `stripe_refund_id`
   - `ChargeDispute`: `stripe_dispute_id`, `stripe_charge_id`, `transfer_reversal_stripe_id`, `balance_transaction_id`
   - `CoachCreditPackPurchase`: `stripe_checkout_session_id`, `stripe_invoice_id`, `stripe_payment_intent_id`
   - `MarketplaceConnectEvent`: `stripe_event_id`, `stripe_account_id`
   - `CronLease`: `cursor` of the row `sfee-invoice-backfill-cursor` (the last Stripe invoice id the paid-invoice backfill read)

   The server reuses a saved id with no mode check (`ensureCustomer` and
   `ensurePriceForPackage` in `src/checkout/checkout.service.ts`,
   `createOnboardingLink` in `src/connect/connect.service.ts`, and the portal
   session reads the saved customer of `CoachSubscription` or `CoachProfile`,
   section 2.3), and in live mode Stripe answers a test mode id with a 404:
   that client cannot pay, that package cannot be bought, that coach cannot
   onboard or be paid, and the sweepers that retry settlements and transfers
   fail on it, while both destinations still show Delivered. If it holds
   any, the operator lists them by table and count, and step 10 waits for a
   ruling on them (clear them so they are made again in live mode, or keep
   them off). A kept test mode `ConnectAccount` row also keeps getting that
   account's test mode events, because destination 2 made in live mode sends
   those too (section 2.2). The same ruling covers the team tier prices
   (`STRIPE_PRICE_GROWTH`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_ENTERPRISE`,
   `STRIPE_PRICE_STAFF_SEAT`, section 8) and
   `STRIPE_CUSTOMER_PORTAL_LOGIN_URL`, the values of section 2.2 step 8 that
   no other step of this switch changes. It also checks whether
   production holds `STRIPE_WEBHOOK_SECRET_NEXT` (by its name only: it may
   hold a test mode secret, which the server still accepts after the switch)
   and rules on it the same way.

4. Unless the live secret key named `TGP production server` is already saved
   as the `production-secrets` environment secret `STRIPE_SECRET_KEY`
   (<https://github.com/BradleyGleavePortfolio/growth-project-backend/settings/environments>,
   then `production-secrets`), the owner makes one ("Make the live secret
   key", above; its review shows **Full access**). Save no other key as
   `STRIPE_SECRET_KEY`: a restricted key (made from a template, custom
   permissions or "except sensitive permissions") turns Connect off. Do not
   expire or delete another live key here: something else may still use it
   (the request logs above show which keys are in use). Then, on
   <https://dashboard.stripe.com/apikeys> in live mode, open that key's menu
   (three dots): if it offers **Restore access**, click it, then **Restore**.
   Stripe limits a key that has made no transfer or payout, and changed no
   payout destination, for over 180 days, and a limited key cannot pay
   coaches their share.
5. Unless live destination 1 already exists, the owner adds it (section 2.2
   steps 1 to 6).
6. On <https://dashboard.stripe.com/webhooks> in live mode, the owner clicks
   destination 1 (Your account; the enabled one on `.acacia`, never a
   disabled one) and saves its signing secret as the `production-secrets`
   environment secret `STRIPE_WEBHOOK_SECRET` (section 2.2 step 7;
   <https://github.com/BradleyGleavePortfolio/growth-project-backend/settings/environments>).
7. Unless live destination 2 already exists ("Destination 2 goes live", done
   before step 1), the owner does steps 1 and 2 of "Destination 2 goes live"
   now; if it does, skip this step.
8. The owner saves the live **Publishable key** from the same Stripe account
   and mode as step 4's key (<https://dashboard.stripe.com/apikeys>, the same
   page) as the `production-secrets` environment secret
   `STRIPE_PUBLISHABLE_KEY`
   (<https://github.com/BradleyGleavePortfolio/growth-project-backend/settings/environments>,
   then `production-secrets`), with no space or line break before or after
   it.
9. The operator runs **Fly Env Sync (operator)**: plan, then apply without
   `deploy_staged`. It only stages `STRIPE_CONNECT_WEBHOOK_SECRET`, whose line
   (PR #1311) is merged by now (step 1's PR #1313 merges after it); nothing
   restarts yet. Skip it only when step 7 was skipped and no destination 2
   signing secret was saved during this sitting: then "Destination 2 goes
   live" step 3 already put the live secret on Fly.
10. The operator runs **Fly Secrets Set (operator)**. (What the run does to the
    store links `APP_STORE_URL` and `PLAY_STORE_URL` stands above in this
    section, next to the workflow's file name.) It writes
    `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY` and `STRIPE_WEBHOOK_SECRET`
    and restarts the machines at once, and a restarted machine also takes
    every value staged in step 9 (Fly's secrets guide): one restart for all of
    one mode. If the run stops with an error that names a key, nothing was
    written to Fly and nothing restarted, and the fix depends on the key. For
    `STRIPE_PUBLISHABLE_KEY`, the owner saves that key again from
    <https://dashboard.stripe.com/apikeys> in live mode (the same Stripe
    account as step 4's key, no space before or after), as step 8 says. For
    `STRIPE_SECRET_KEY`, Stripe never shows a live secret key again, so the
    owner rolls `TGP production server` as "Make the live secret key" step 9
    says and saves the new key; when the error says it is not a full secret
    key, the owner makes a Full access key instead (step 4). An error that
    names both keys means their modes differ: the owner saves the live
    publishable key again first, and if the same error comes back, rolls the
    secret key as above. Then the operator runs this step again. Step 11
    waits until this step has passed.
11. The owner disables any destination in test mode whose endpoint is the
    production address: open <https://dashboard.stripe.com/test/webhooks> (or
    the sandbox's webhooks page), click that destination, open its menu
    (three dots) and disable it (section 9 step 2). Test mode destinations
    never point at production (section 2.2), except a test mode replacement
    from fix step 1 of "Before PR #1316 deploys" (above), which this step
    disables too.
12. The operator runs **Fly Deploy** for the `main` head (after the backup),
    unless production already runs `main` from PR #1300 on: a build from
    before it does not read `STRIPE_CONNECT_WEBHOOK_SECRET` ("Destination 2
    goes live" step 4). A head that holds PR #1316, which production does
    not run yet, is deployed only after "Before PR #1316 deploys" (above)
    passed.
13. The operator checks that both live destinations' **Event deliveries**
    show Delivered (open one: `200`), and reads the boot log for
    `Stripe Connect platform check passed` (`docs/connect-setup.md` step 8).
    A `Connect routes disabled` line means no coach can onboard or be paid
    and no card sheet opens, though both destinations still show Delivered;
    the reason after its colon picks the fix. A secret key that does not look
    right, or a Stripe answer about the key, means the owner rolls the key
    ("Make the live secret key" step 9) and the operator runs step 10 again.
    "Stripe Connect platform not enabled" with any other Stripe answer means
    Connect is not on in live mode: the owner does `docs/connect-setup.md`
    steps 1 to 4 in live mode, with no new key, then the operator restarts
    the server as `docs/connect-setup.md` step 8 says. No Stripe answer at
    all (a network error) means the operator restarts once and reads the log
    again. Destination 2's first live event comes only once a coach has a
    live Stripe account: the operator checks destination 2's **Event
    deliveries** on the day the first coach finishes live onboarding, and
    treats a delivery that is not Delivered as section 10's first row.

### Setting staging secrets

Use the staging Stripe account's test-mode keys (`sk_test_*`, `whsec_*`,
`price_*`). This repo defines no staging Fly app (`fly.toml` names only
production), so a staging server, if one is set up, takes these test values
its own way, never through the production workflows above.

---

## 4. Rollout sequence

The mirror was designed so each step is independently revertible.

1. **Deploy the code** (already on `main` via PR #53). No Stripe
   credentials configured — the routes return `STRIPE_NOT_CONFIGURED` and
   the webhook returns `400`. This is safe; nothing is gated yet.
2. **Provision Stripe products and webhook endpoint** (this doc, §2).
3. **Set staging secrets**, run §5 smoke, verify mirror rows appear in the
   staging DB.
4. **Set production secrets** (without `BILLING_ENFORCEMENT`): section 3,
   "The live switch".
5. **Onboard each existing coach** by calling
   `POST /v1/admin/coaches/:id/start-subscription` with body
   `{ "plan": "flat_300", "trialDays": 0 }` (or up to 90). The handler
   creates the Stripe Customer + Subscription, mirrors immediately into
   `CoachSubscription` and `CoachProfile`, and the
   `customer.subscription.created` webhook idempotently re-applies the
   same row.
6. **Verify** every active coach has a `CoachSubscription` row with
   `status` in `(active, trialing)`.
7. **Flip `BILLING_ENFORCEMENT=enforce`.** Change its line in
   `.github/fly-env-desired-state.json` to `"enforce"` (one PR,
   `docs/runbooks/launch-flags.md`), then run **Fly Env Sync (operator)**:
   plan, then apply with `deploy_staged=true` (one rolling restart; apply
   alone only stages). The guard now blocks coaches without an active
   subscription.

---

## 5. Replay testing with the Stripe CLI

Goal: confirm the webhook endpoint accepts a real Stripe-signed delivery,
the mirror tables get updated, and idempotency holds. This is the only test
that exercises the live HMAC verification path. Test-mode events go only to
a local server (5.2) or a server that holds test values, never the
production server.

### 5.1 Install the CLI

Use Stripe CLI 1.51.0 or later: `--all-snapshot` (5.2) needs it (Stripe's
webhooks guide, checked 2026-12-21), and `stripe version` prints the version.
On versions newer than 1.50.0, an account administrator must first turn on
CLI access in the Dashboard (**Settings**, **Team and security**, **MCP and
CLI access**), or `stripe login` cannot sign in (Stripe's CLI reference).

```sh
brew install stripe/stripe-cli/stripe   # mac
# or download the binary: https://docs.stripe.com/stripe-cli
stripe login                            # opens browser, picks an account
```

### 5.2 Test locally with the Stripe CLI (never the production server)

Run the server locally (port 3000 by default) with test-mode values, then
forward both destinations' events to it: `--forward-to` carries platform
events (destination 1), `--forward-connect-to` carries connected-account
events (destination 2), and `--all-snapshot` sends snapshot events, the only
kind the server reads (section 2.2). This needs no test-mode destination in
the Dashboard and never the production server.

The CLI prints one signing secret and signs both kinds of event with it. Set
it as `STRIPE_WEBHOOK_SECRET` on the local server only, in `.env.local`. It
does not change when `stripe listen` restarts (Stripe's CLI reference), so
stopping the CLI does not end it: it only stops being used, because the CLI
forwards events only while it runs. It is a test-mode value: never put it in
a GitHub secret or on the production server.

```sh
stripe listen --all-snapshot --forward-to localhost:3000/api/v1/webhooks/stripe --forward-connect-to localhost:3000/api/v1/webhooks/stripe
# Set the signing secret it prints as STRIPE_WEBHOOK_SECRET in .env.local only.

# Trigger a synthetic event end-to-end through Stripe (CLI generates and
# signs the event, Stripe delivers it to your endpoint):
stripe trigger customer.subscription.created
stripe trigger customer.subscription.updated
stripe trigger customer.subscription.deleted
stripe trigger invoice.paid
stripe trigger invoice.payment_failed
stripe trigger customer.updated
```

Expected response: `200 OK` with body `{"processed": true}` (first
delivery) or `{"processed": false, "alreadyProcessed": true}` (duplicate).

### 5.3 Replay a real past event

Useful when investigating an incident.

```sh
stripe events resend evt_1Nx... \
  --webhook-endpoint we_1NxYZ...
```

The signing secret on the endpoint is unchanged, so the resent event has
the same id and our idempotency table short-circuits the duplicate
without writing again.

### 5.4 Local smoke without the Stripe CLI

For tightest-loop development (no Stripe account needed), use the
in-repo replay script:

```sh
npx ts-node scripts/stripe-webhook-smoke.ts
# or feed a custom fixture:
npx ts-node scripts/stripe-webhook-smoke.ts subscription.created
```

The script signs fixture payloads with a local `whsec_` value, posts them
to a running dev server, and asserts the response. It does **not** call
Stripe — there is no network egress and no real key required. See the
script header comment for fixture names.

---

## 6. Staging vs. production separation

- **Separate Stripe accounts.** Do not mix test-mode and live-mode keys
  on the same account-mode endpoint. Stripe rejects it, but more
  importantly the mirror rows would commingle.
- **Separate webhook secrets.** Each environment has its own
  `STRIPE_WEBHOOK_SECRET`. A signature signed by staging will not verify
  in production and vice versa — by design.
- **Separate price ids.** Even if the price is "the same $300 plan",
  Stripe assigns distinct `price_...` ids per account/mode. Set
  `STRIPE_PRICE_ID_FITNESS` per environment.
- **Separate Customer Portal configs.** The Portal config is per-account;
  no cross-environment sharing.

---

## 7. Webhook secret rotation (zero-downtime)

Each event destination has its own signing secret, and each goes to its own
server value: destination 1 (Your account) to `STRIPE_WEBHOOK_SECRET`,
destination 2 (Connected accounts) to `STRIPE_CONNECT_WEBHOOK_SECRET`. Rotate
one destination at a time, with the steps for that destination. Destination
2's secret never goes in `STRIPE_WEBHOOK_SECRET`: destination 1's secret would
then be on no server value, and every checkout, payment, invoice, refund and
dispute event would get a 400.

There is no gap: until the old secret expires, Stripe signs each event once
per active secret (Stripe's webhooks guide, checked 2026-12-21), and the
server tries every configured secret against every signature
(`src/billing/stripe-signature.ts`). So the server's old value keeps working
until the new one is live, as long as the new one is live before the old one
expires. So a routine roll always keeps the old secret for a while: the one
case for expiring it now is a leaked secret
(`docs/runbooks/incident-secrets-leak.md`).

### 7.1 Destination 1 (Your account): `STRIPE_WEBHOOK_SECRET`

1. Only when no one else can see the screen and nothing is recording or
   sharing it (no screen share, recording or remote session is on; Stripe's
   guide does not say whether **Roll secret** shows the new secret at once):
   open <https://dashboard.stripe.com/webhooks>, click destination 1 (Your
   account; the enabled one on `.acacia`, never a disabled one), open its
   menu (three dots), then click **Roll secret**.
2. For destination 1's current secret, pick a delayed expiry of at least a
   day (Stripe allows up to 7 days), never the choice that expires it now:
   with now, destination 1's events fail until the new value is live.
3. Take destination 1's new secret as section 2.2 step 7 says, straight into
   the `production-secrets` environment secret `STRIPE_WEBHOOK_SECRET` (the
   pencil next to it replaces the value).
4. For destination 1's new secret, ask the operator to run **Fly Secrets Set
   (operator)**; it restarts the machines at once.
5. Before destination 1's old secret expires, open destination 1's **Event
   deliveries** tab and check that new events show Delivered (open one:
   `200`).

### 7.2 Destination 2 (Connected accounts): `STRIPE_CONNECT_WEBHOOK_SECRET`

1. Only when no one else can see the screen and nothing is recording or
   sharing it (no screen share, recording or remote session is on; Stripe's
   guide does not say whether **Roll secret** shows the new secret at once):
   open <https://dashboard.stripe.com/webhooks>, click destination 2
   (Connected accounts; the enabled one on `.acacia`, never a disabled one),
   open its menu (three dots), then click **Roll secret**.
2. For destination 2's current secret, pick a delayed expiry of at least a
   day (Stripe allows up to 7 days), never the choice that expires it now:
   with now, destination 2's events fail until the new value is live.
3. Take destination 2's new secret as section 2.2 step 7 says, straight into
   the `production-secrets` environment secret `STRIPE_CONNECT_WEBHOOK_SECRET`
   (the pencil next to it replaces the value). Never into
   `STRIPE_WEBHOOK_SECRET`: that value stays destination 1's.
4. For destination 2's new secret, ask the operator to run **Fly Env Sync
   (operator)**: plan, then apply with `deploy_staged=true` (one rolling
   restart; apply alone only stages).
5. Before destination 2's old secret expires, open destination 2's **Event
   deliveries** tab and check that new events show Delivered (open one:
   `200`).

### 7.3 Stopping part way

Stopping a rotation part way works only while Stripe still accepts the old
secret, that is, before the expiry picked in step 2: until then the server's
old value still checks every event, and nothing on the server needs undoing.
After that time Stripe signs only with the new secret, so the new value must
be live by then. If the operator's run failed, fix it and run it again before
the expiry.

### 7.4 `STRIPE_WEBHOOK_SECRET_NEXT`

The server also accepts a third value, `STRIPE_WEBHOOK_SECRET_NEXT`. The steps
above do not use it, and in steady state it stays unset. Production holds it
today (the Fly names list of 2026-11-05; names only, no value was read), and
while it holds a value the server accepts events signed with it. Clearing it
waits for its house path, a manifest line that declares it `"unset"`
(pending, an operator job; section 3).

---

## 8. Team-mode tier prices (ADR-0001 §10)

The flat `$300` plan above is the legacy single-tier SKU. Team Mode adds three
canonical tiers consumed by `TeamModeTierResolverService` for the per-coach
tier gate and the staff-seat billing posture:

| Tier       | Public price (from /llms.txt) | Env var                   |
| ---------- | ----------------------------- | ------------------------- |
| Growth     | $1,079 / month                | `STRIPE_PRICE_GROWTH`     |
| Pro        | $2,499 / month                | `STRIPE_PRICE_PRO`        |
| Enterprise | $6,225 / month                | `STRIPE_PRICE_ENTERPRISE` |

Provision each tier as a separate Stripe Product (or as three prices on a
shared product) and save the resulting `price_...` ids as `production-secrets`
environment secrets; no house path copies them to Fly yet (section 3).
The resolver maps `CoachSubscription.stripe_price_id` to one of
`growth | pro | enterprise | unknown`. An unmatched id falls through to
`unknown`, which the team-mode controllers treat as "deny by default".

**Smoke check before flipping enforcement:** `test/team-mode-tier-resolver.spec.ts`
contains a `configuredTiers()` round-trip that catches three common
misconfigurations: blank env, duplicate price id pasted into two tiers,
and resolver / mapping drift. Run the suite as part of the deploy
pipeline; do not flip `BILLING_ENFORCEMENT=enforce` until it passes
against the prod-equivalent env.

`STRIPE_PRICE_STAFF_SEAT` is the recurring subscription-item price the
Pro tier uses to bill per assigned sub-coach (quantity=1 per seat).
Enterprise has staff seats bundled into the base price, so this price
is not used for Enterprise tenants.

---

## 9. Rollback

The architecture supports per-component rollback. From safest to most
disruptive:

1. **Disable enforcement only.** Set its line in
   `.github/fly-env-desired-state.json` back to `"unset"` and run **Fly Env
   Sync (operator)**: plan, then apply with `deploy_staged=true` (apply alone
   only stages, so nothing changes until the next restart). The guard reverts
   to observe-only; all coach writes succeed regardless of subscription
   state. Mirror updates continue.
2. **Disable the webhook endpoint.** In the Stripe dashboard, set the
   endpoint to **Disabled**. New deliveries stop arriving; the mirror
   freezes at the last accepted event. No application changes needed.
   Stripe does not send those events again by itself: once the destination
   is on again, the operator resends each one from its **Event deliveries**
   tab (open the event, then **Resend**; up to 15 days after the event).
3. **Disable Stripe entirely.** No house path removes the Stripe values
   from production yet: Fly Secrets Set (operator) only writes them, and
   removing them through Fly Env Sync (operator) needs their manifest lines
   (pending, an operator job). Until then, stop Stripe from the Stripe side,
   with no command: disable both destinations (step 2), then on
   <https://dashboard.stripe.com/apikeys> open the live secret key's menu
   (three dots) and pick **Expire key**. Every server call to Stripe then
   fails with an authentication error, so no charge, transfer or refund
   starts. Existing mirror rows remain readable. Turning Stripe back on
   needs a new key ("Make the live secret key", section 3).
4. **Roll back the deploy.** The operator reverts the change on `main` and
   runs **Fly Deploy** for the new `main` head (the forward-only house path,
   `.github/workflows/fly-deploy.yml`). A head that holds PR #1316, which
   production does not run yet, is deployed only after "Before PR #1316
   deploys" (section 3) passed. The mirror tables remain (Prisma
   migrations are forward-compatible) but the routes disappear.

> Do **not** drop the mirror tables on rollback — they are the only
> record of which coach owns which `stripe_customer_id`, and Stripe's
> retry buffer is a few days at most. Replaying lost deliveries from
> Stripe is straightforward (`stripe events resend`); reconstructing the
> coach↔customer mapping is not.

---

## 10. Incident playbook (abbreviated)

- **Webhook deliveries failing (4xx in Stripe dashboard).** Check that the
  failing destination's signing secret is on the server: destination 1's in
  `STRIPE_WEBHOOK_SECRET`, destination 2's in `STRIPE_CONNECT_WEBHOOK_SECRET`.
  Stripe rotates secrets when an endpoint is recreated. Since PR #1316, a 400
  with the log line `stripe_webhook_api_version_refused` means the
  destination's API version is outside `.acacia`: section 3, "Before PR #1316
  deploys", says the fix.
- **Coach blocked unexpectedly.** Unblock with section 9 step 1 (Fly Env
  Sync apply with `deploy_staged=true`); investigate the
  `CoachSubscription.status` for the coach and resend the most recent
  `customer.subscription.updated` event via the CLI.
- **Duplicate billing.** Should not happen — `Invoice.stripe_invoice_id`
  is `@unique` and `StripeProcessedEvent.stripe_event_id` is the primary
  key. Confirm by `SELECT count(*), stripe_invoice_id FROM "Invoice"
GROUP BY 2 HAVING count(*) > 1`. If duplicates exist, file an incident
  — the schema makes this a hard error.

---

## 11. References

- Stripe webhook signing: <https://docs.stripe.com/webhooks#verify-manually>
- Stripe CLI: <https://docs.stripe.com/stripe-cli>
- Customer Portal config: <https://docs.stripe.com/customer-management>
- Companion code: `src/billing/`, `prisma/schema.prisma` (mirror models),
  `test/stripe-webhook.spec.ts`, `test/subscription.guard.spec.ts`.

## Runbook: free-trial alerts (B-TRIALS-3)

- `TRIAL_CONFLICT_CANCEL_FAILING` (Sentry, tags `purchase_id`): a subscription
  that tried to start a second free trial with the same coach could not be
  cancelled after 3 attempts. The sweep keeps retrying every 5 minutes with
  backoff (max 1 hour). Look up the purchase's `stripe_subscription_id` and
  cancel it in the Stripe Dashboard before its trial ends; the next
  `customer.subscription.deleted` event settles the row.
- `TRIAL_CONFLICT_SUPERSEDED` (Sentry, tags `purchase_id`): every cancel failed
  until the trial ended and Stripe billed the regular price. The client has
  access as a regular paid plan without a trial. Offer the client a refund of
  that first charge through the normal refund path.
