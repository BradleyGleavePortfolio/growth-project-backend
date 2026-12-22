# Stripe Connect setup — Phase 1

This is the operator-facing setup guide for Phase 1 of the Connect master
plan (`/CONNECT_MASTER_PLAN.md`). Phase 1 ships:

- `ConnectAccount` Prisma model (1 row per coach).
- `POST /api/v1/connect/accounts/create` — idempotent Express account
  creation.
- `POST /api/v1/connect/accounts/onboarding-link` — one-time
  Stripe-hosted onboarding URL.
- `POST /api/v1/connect/accounts/dashboard-link` — Express Dashboard
  login URL (only after `charges_enabled=true`).
- `GET /api/v1/connect/accounts/me` — current Connect status for the
  signed-in coach.
- Stripe webhook handlers for `account.updated`, `capability.updated`,
  `account.application.deauthorized`.

The backend will refuse to register the routes (every endpoint returns 503) until the Stripe Connect platform itself is enabled. This is the
"real or flagged, never fake" gate — no mocked Connect state is ever
returned.

## Owner-only Stripe Dashboard steps

> Order matters: do these in sequence. Steps 1–5 enable Connect; steps
> 6–8 polish the coach-facing experience.

### 1. Enable Connect on the platform Stripe account

1. Sign in to https://dashboard.stripe.com and switch to the TGP
   platform account.
2. Visit https://dashboard.stripe.com/connect/overview.
3. Click **Get started**.
4. Choose **Platform or marketplace**.

> [screenshot placeholder] dashboard-connect-overview.png

### 2. Complete the platform profile

- Business name: `The Growth Project, LLC`
- Industry: `Health & Fitness`
- Description: `Personal training and coaching marketplace`
- Estimated transaction volume: leave defaults; Stripe re-asks at the
  100-tx milestone.

> [screenshot placeholder] platform-profile.png

### 3. Branding (Connect → Settings → Branding)

Coaches see this branding inside the Stripe Express onboarding webview.

- Upload the TGP logo (square, ≥ 128×128 px, transparent background).
- Set primary brand color to the TGP teal (hex value lives in
  `docs/brand.md`).
- Optionally upload an icon for the Express Dashboard tab.

> [screenshot placeholder] branding.png

### 4. Express accounts (Connect → Settings → Express)

- Toggle **Allow Express accounts** on.
- Default country: `US` (Phase 1 scope is US-only; international is a
  v2 item).
- Default currency: `USD`.
- Disable Standard if the toggle is on by default — Phase 1 uses
  Express exclusively.

> [screenshot placeholder] express-toggle.png

### 5. Confirm API version

Stripe Dashboard → **Developers → API version**.

Confirm the dashboard API version matches the version pinned in
`src/billing/stripe-api.service.ts` (currently
`STRIPE_API_VERSION = '2024-09-30.acacia'`). If they differ, leave the
dashboard pinned to the backend's version — moving the dashboard alone
will not break anything (webhooks carry the version we requested), but
operators reading the dashboard will see slightly different payload
shapes.

### 6. Webhook destination for connected accounts

Coach account events (`account.updated`, `capability.updated`,
`account.application.deauthorized`) and coach bank payouts (`payout.*`)
happen on each coach's connected account, so the platform destination never
receives them. Add the second event destination, **Connected accounts**,
exactly as `docs/stripe-setup.md` section 2.2 lists it (destination 2). It
points at the same server endpoint as destination 1 of the same Stripe mode,
`POST /api/v1/webhooks/stripe`, and its own signing secret is
`STRIPE_CONNECT_WEBHOOK_SECRET` on the server. Its payload format is
**Snapshot**, never **Thin**, as `docs/stripe-setup.md` section 2.2 says: the
server reads only snapshot events.

Destination 2 goes live in one order, the same as `docs/stripe-setup.md`
section 2.2 and section 3 ("Destination 2 goes live", which also says what is
held back before step 4 and how a missed event is sent again). The owner does
it now, whatever Stripe mode production holds:

1. Add destination 2 (Connected accounts, **Snapshot**) at
   <https://dashboard.stripe.com/webhooks>, as `docs/stripe-setup.md` section
   2.2 lists it.
2. Save its signing secret as the `production-secrets` environment secret
   `STRIPE_CONNECT_WEBHOOK_SECRET`
   (<https://github.com/BradleyGleavePortfolio/growth-project-backend/settings/environments>,
   then `production-secrets`, then **Add environment secret**). Take the signing
   secret this way:
   - If the page offers a way to copy the secret without showing it, use
     that and do not click **Reveal secret**.
   - Only when the page offers no such way (Stripe's guide shows the secret
     only after **Reveal secret**, or **Click to reveal** on an existing
     destination's page): first make sure that
     no one else can see the screen and nothing is recording or sharing it
     (no screen share, recording or remote session is on), and open the
     GitHub form for it in another tab (**Add environment secret**, or the
     pencil next to the name); only then click it.
   - Copy the value straight into that environment secret, then leave the
     page.
   - After saving, copy any plain word so the secret leaves the clipboard.
     That does not clear Windows clipboard history or a clipboard synced to
     other devices: if either is on, open Windows **Settings**, **System**,
     **Clipboard**, and click **Clear** next to "Clear clipboard data".
   - Never paste it into chat, a PR, a ticket or a command line, or into an
     email or a document.
   - If anyone else may have seen the value, or a screen share, recording or
     remote session was on, treat it as leaked: tell the operator it was seen
     (never the value) and roll it at once, as step 5 of "Stripe key
     compromised" in `docs/runbooks/incident-secrets-leak.md` says.
   - Then tell the operator it is saved.
3. The operator runs **Fly Env Sync (operator)** the same day: plan, then
   apply with `deploy_staged=true`. Its line for
   `STRIPE_CONNECT_WEBHOOK_SECRET` merges only after step 2 (at the live
   switch, `docs/stripe-setup.md` section 3 "The live switch" says the order).
4. The operator runs **Fly Deploy** for the `main` head (after the backup):
   step 3 only restarts the build production already runs, and a build from
   before PR #1300 refuses destination 2's events with a 400.
5. The operator opens destination 2's **Event deliveries** tab and checks that
   new events show Delivered (open one: `200`).

These server values must all come from the same Stripe mode (test or live)
and are changed together: `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`,
`STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET`,
`STRIPE_WEBHOOK_SECRET_NEXT` when it holds a value, the coach plan price ids
(`STRIPE_PRICE_ID_FITNESS`, `STRIPE_PRICE_GROWTH`, `STRIPE_PRICE_PRO`,
`STRIPE_PRICE_ENTERPRISE`, `STRIPE_PRICE_STAFF_SEAT`) and
`STRIPE_CUSTOMER_PORTAL_LOGIN_URL` (`docs/stripe-setup.md` section 2.2 step 8).
One exception: destination 2's live signing secret,
`STRIPE_CONNECT_WEBHOOK_SECRET`, goes in now, before the live switch, whatever
Stripe mode production holds (`docs/stripe-setup.md` section 3, "Destination 2
goes live", says why that is safe).

Stripe usually completes a new connected account's first payout 7 to 14 days
after its first live payment, so a coach's first payout that has not reached
the bank in that time is not a fault.

> Test mode and live mode use the same endpoint path but never the same
> server. The production server holds live values and gets only the live-mode
> destinations; test-mode destinations point at a server that holds test
> values, never at production (`docs/stripe-setup.md` section 2.2). The server
> does not read `livemode`: its signing secrets decide which events it takes.

### 7. Return and refresh addresses: nothing to set

The server builds both Stripe Connect addresses itself from the Fly app name
(`FLY_APP_NAME`, which Fly sets on every machine), so the owner sets nothing:

- return: `https://<FLY_APP_NAME>.fly.dev/api/v1/connect/onboarding/return`
- refresh: `https://<FLY_APP_NAME>.fly.dev/api/v1/connect/onboarding/refresh`

In production that is `https://backend-spring-lake-3890.fly.dev/...`. Both
pages hand the coach straight back to the app
(`tgp://connect/onboarding/return` and `tgp://connect/onboarding/refresh`).
`STRIPE_CONNECT_RETURN_URL` and `STRIPE_CONNECT_REFRESH_URL` stay unset; a
value set there wins, but only an https URL (anything else answers 503). With
neither a setting nor `FLY_APP_NAME` (local runs, tests), the onboarding-link
routes answer 503 `configuration_missing` as before. One resolver serves the
boot check and both routes: `src/connect/connect-onboarding-urls.ts`.

### 8. Restart and verify (operator)

The owner runs no command here. The server checks that Connect is on only
when it starts, so the operator restarts it the house way: the **Fly Secrets
Set (operator)** run of the live switch (`docs/stripe-setup.md` section 3)
restarts it, and otherwise the operator runs the **Fly Deploy** workflow for
the current `main` head (after the backup, `docs/deploy-runbook.md`). Then the
operator reads the boot log.

Expected boot log line:

```
[ConnectModule] Stripe Connect platform check passed — routes enabled.
```

If the platform probe fails, the log instead contains:

```
[ConnectModule] Connect routes disabled: Stripe Connect platform not enabled —
  visit https://dashboard.stripe.com/connect/overview and click "Get started".
```

## End-to-end smoke (operator only, in staging)

Not an owner step: it uses API calls and a terminal.

1. Create a test coach in staging (via the existing OWNER onboarding
   surface).
2. From the coach session, `POST /api/v1/connect/accounts/create`.
   Expect a 200 with `stripe_account_id` and `is_fully_onboarded: false`.
3. `POST /api/v1/connect/accounts/onboarding-link`. Open the returned
   `url` in a mobile browser (or `xdg-open` from terminal).
4. Complete Stripe's Express onboarding with test data (use SSN `000-00-0000`
   and bank routing `110000000` / account `000123456789`).
5. Land back on the `return_url` — the mobile app deep-link handles it.
6. `GET /api/v1/connect/accounts/me` — expect `charges_enabled: true`,
   `payouts_enabled: true`, `is_fully_onboarded: true`.
7. `POST /api/v1/connect/accounts/dashboard-link` — open the URL,
   confirm the Express Dashboard renders.

## What is NOT yet built (out of Phase 1 scope)

- Coach packages (Phase 2).
- Client checkout with `application_fee_percent` (Phase 3).
- Payouts UI (Phase 6).
- Admin Connect surface on `tgp-platform-site/admin` (Phase 7-8).

If any of those are needed sooner, escalate to the owner — Phase 1 is
just the foundation.
