# The Growth Project, Backend

<!-- prettier-ignore-start -->
> Status: pre-TestFlight audit complete; Connect Phase 1 (Express account + onboarding links + webhook mirror) landed; client checkout/payouts still absent; see /CONNECT_MASTER_PLAN.md

## Placeholders / TODO env vars

The pre-TestFlight audit landed several fixes that gate on env vars the
owner must populate on Fly before the coach-facing wave goes wide. The
audit-wide blocker (Stripe Connect / platform-of-record) is **not** in
this list — it is a separate human-decision item in
`/audits/00_MASTER_REPORT.md`. The vars below cover invite deep-links,
billing rotation, and the new admin / observability surfaces shipped in
PRs #198 and #199.

| Env var | Why it matters | Example shape |
|---|---|---|
| `APPLE_TEAM_ID` | Required by `GET /.well-known/apple-app-site-association`. Without it the file returns 503 and every Universal Link from a coach invite SMS/email fails silently into Safari. | 10-char Apple Team ID (e.g. `A1B2C3D4E5`) — from Apple Developer → Membership |
| `IOS_BUNDLE_ID` | Bundle ID emitted in the AASA file. Defaults to `com.growthproject.app` if unset; override only if a separate TestFlight bundle is used. | `com.growthproject.app` |
| `ANDROID_PACKAGE_NAME` | Package name emitted in `/.well-known/assetlinks.json`. Defaults to `com.growthproject.app`; override only if a separate Play track uses a different package. | `com.growthproject.app` |
| `ANDROID_CERT_SHA256_FINGERPRINTS` | Comma-separated SHA-256 fingerprints of every Android signing cert (debug + Play upload + Play app-signing). Without this the assetlinks file omits the cert array and Android Intent links degrade. Pull from `keytool -list -v` or Play Console → App integrity. | `AA:BB:CC:…,DD:EE:FF:…` |
| `STRIPE_WEBHOOK_SECRET_NEXT` | Leave unset. Webhook secret rotation does not use it: `docs/stripe-setup.md` section 7 (7.4 says why production still holds it). | (unset) |
| `FINANCE_SERVICE_TOKEN_NEXT` | New: dual-secret rotation for the inbound federation bearer (`POST /api/admin/federation/ptm-signal`). Mirrors the `STRIPE_WEBHOOK_SECRET_NEXT` pattern. Rotation playbook: (1) generate `openssl rand -hex 32`, set this var on the fitness backend and set `FINANCE_SERVICE_TOKEN=<new>` on the finance backend, deploy both; (2) confirm `event=federation.auth.next-secret-used` in fitness logs; (3) promote — set `FINANCE_SERVICE_TOKEN=<new>` on fitness and clear `FINANCE_SERVICE_TOKEN_NEXT`, redeploy. Leave unset in normal operation. | 256-bit random hex |
| `STRIPE_PRICE_GROWTH`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_ENTERPRISE`, `STRIPE_PRICE_STAFF_SEAT` | Canonical price IDs for the three coach tiers + the per-staff add-on. The new tier-resolver smoke test refuses to boot if any of these are missing or duplicated. Source of truth lives in Stripe Dashboard. | `price_…` |
| `STRIPE_BILLING_PORTAL_RETURN_URL`, `STRIPE_CUSTOMER_PORTAL_LOGIN_URL` | Used by the new cancel-subscription / portal flow shipped in PR #199. | `https://app.trygrowthproject.com/account/billing` |
| `REDIS_URL` | **Production refuses to boot without this.** Pre-Connect cleanup hardened `assertEnv()` AND `buildThrottlerOptions` to throw when `NODE_ENV=production` and `REDIS_URL` is missing — a single-machine in-memory throttler cannot defend a multi-machine Fly deploy. Dev/test still fall back to in-memory. | `rediss://default:PASSWORD@<host>:6379` |
| `SENTRY_DSN`, `SENTRY_TRACES_SAMPLE_RATE` | DSN is required for error reporting; sample rate defaults to `0.1`. Release tag is now set from `GIT_SHA` in `src/instrument.ts` (falls back to `RELEASE_VERSION`). | `https://…@o…ingest.sentry.io/…` |
| `GIT_SHA` | Sentry release tag for the running image. Wired through `fly.toml` `[build.args]` → Dockerfile `ARG/ENV GIT_SHA` → `src/instrument.ts`. Pass on every deploy: `fly deploy --build-arg GIT_SHA=$(git rev-parse HEAD)`. Without it, falls back to `RELEASE_VERSION` and finally to no release. | `3ec015bd…` (40-char SHA) |
| `STRIPE_CONNECT_REFRESH_URL` | **Connect Phase 1.** Leave unset: the server builds this HTTPS landing from `FLY_APP_NAME` (`docs/connect-setup.md` step 7). It hands the coach back to the app at tgp://connect/onboarding/refresh when the link expired. | `https://backend-spring-lake-3890.fly.dev/api/v1/connect/onboarding/refresh` |
| `STRIPE_CONNECT_RETURN_URL` | **Connect Phase 1.** Leave unset: the server builds this HTTPS landing from `FLY_APP_NAME` (`docs/connect-setup.md` step 7). It hands the coach back to the app at tgp://connect/onboarding/return after Express onboarding. | `https://backend-spring-lake-3890.fly.dev/api/v1/connect/onboarding/return` |

For every other env var the backend reads at boot, see `.env.example`
(top to bottom is grouped by subsystem; the audit added inline comments
above each new entry). The full feature-flag and tier matrix lives in
`docs/stripe-setup.md`, which PR #199 updated with the dual-secret
rotation playbook.

## Stripe Connect setup (one-time, by owner)

The owner's Connect steps live in two places only, with direct links and no
command: `docs/connect-setup.md` (turn Connect on, branding, Express, the
second event destination and the restart check) and `docs/stripe-setup.md`
(section 2.2 for both event destinations, section 3 for the keys and the
live switch). The routes stay off until the platform has Connect on; the boot
log says what is missing. The return and refresh addresses stay unset: the
server builds them (`docs/connect-setup.md` step 7). Coach account events go
to destination 2 (Connected accounts), never to destination 1.

Connect uses **Stripe Express** (not Standard) — Express does NOT need
`STRIPE_CONNECT_CLIENT_ID`; OAuth is only for Standard accounts. The
master plan's earlier mention of that env var is superseded by this
README.


NestJS 10 + Prisma 5 + Supabase API for a coaching platform with per-seat
SaaS billing for coaches. Deployed to Fly.io. The backend hosts the
mobile API, the coach-console BFF, the public invite landing, the public
trust pages, and the Stripe webhook receiver.

This README is the operator-facing entry point. It explains every
environment variable, every feature flag, the high-level data
structures used to run the platform, the route contracts the mobile
app and the coach console depend on, and the deployment + smoke-test
shape of a live environment. For per-module behavior, follow the
links into [`docs/README.md`](docs/README.md) and the module READMEs.

## Stack

- **NestJS 10** for the HTTP framework, `APP_GUARD` global auth,
  global validation pipe, and request-scoped role guards.
- **Prisma 5** for the data layer, against Supabase Postgres.
  Migrations are forward-only and applied at boot via
  `prisma migrate deploy`.
- **Supabase Auth** for sign-in. Tokens are verified locally against
  the Supabase JWKS (ES256) so authenticated requests do not round-trip
  to Supabase Auth.
- **Stripe** for coach SaaS billing. The Stripe SDK is not a runtime
  dependency: webhook signatures are verified locally with HMAC, and
  invoice/subscription state is mirrored into Postgres.
- **Sentry** for server-side error reporting and **PostHog** for
  product analytics. Both no-op when their credentials are not set.
- **Perplexity** (OpenAI-compatible endpoint) for the in-app AI coach.
  Falls back to a deterministic responder when the API key is unset.
- **USDA FoodData Central** + **OpenFoodFacts** for food lookup, with our own
  copy of their brand foods (`brand_foods`) read beside them.
  `USDA_API_KEY` is **required at boot** (free at
  https://api.data.gov/signup, takes ~1 minute). See
  [Food logger](#food-logger--trainerize-grade-floor) below for the
  canonical nutrient-basis contract, density table location, and seed
  refresh playbook.
- **Fly.io** for deploys; `Dockerfile` + `release_command` apply
  migrations before traffic flips.

## Setup

```bash
npm install
cp .env.example .env
# fill in values; see "Environment variables" below
npx prisma generate
npx prisma migrate deploy
npm run start:dev
```

The API listens on `http://localhost:3000`. All routes are mounted
under `/api/*` except the unprefixed paths listed in
[Public, unprefixed routes](#public-unprefixed-routes) below, which
are excluded from the global prefix in `src/main.ts`.

## Food logger — Trainerize-grade floor

The food logger reads from four sources (USDA FDC, OpenFoodFacts, local
`FoodItem` table, and our own brand list `brand_foods`, which is empty until
`scripts/load-brand-foods.ts` is run) and persists logs to `LoggedFoodEntry`. The
"Trainerize-grade floor" PR
(`fix/food-logger-trainerize-floor`) landed five contracts the mobile
client now relies on:

### Canonical nutrient basis: PER_100G

Every `FoodItem` row carries a `nutrient_basis` enum
(`PER_100G | PER_SERVING`). Both upstream APIs return per-100g data, so
new rows default to `PER_100G` — the `calories / protein_g / carbs_g /
fat_g` columns are the per-100g values verbatim, and `serving_size_grams`
is stored alongside as a *hint* for the picker's "1 serving" chip.
Mobile multiplies by `(grams_consumed / 100)` at log time.

`PER_SERVING` is reserved for legacy / hand-curated rows where per-100g
data isn't available. The mobile client branches on this enum and never
guesses.

### Volume → grams (cup / tbsp / tsp)

`src/food/food-density.ts` carries a category-level density table
(g/ml) keyed on USDA `foodCategory` labels plus the local `FoodCategory`
enum values. `getGramsForVolume(category, unit, qty)` returns either a
gram value or `null` when the category is unknown — callers MUST fail
soft (mobile disables the cup/tbsp/tsp chips via the
`supports_volume_units: boolean` field on `FoodResult`).

Per-food density is the right long-term answer (Cronometer's approach);
this table is the floor that stops "1 cup oats" being treated as "1
serving (379 kcal/100g)".

### Natural-language quantity parser

`src/food/food-query-parser.ts` extracts a leading `<qty> <unit>` from
the search query (`"6oz chicken breast"`, `"1/2 cup oats"`) and hands
the remaining noun phrase to the upstream search. The parsed
`{ quantity, unit }` is echoed in the `/foods/search` response as
top-level `parsed_quantity` and `parsed_unit` so mobile can pre-fill
the picker.

### Persisted original quantity + unit

`LoggedFoodEntry.original_quantity` and `original_unit` preserve what
the user actually typed. Coach views render "6 oz chicken" instead of
"1.7008x chicken". The canonical math value remains
`quantity_multiplier`.

`LoggedFoodEntry.plan_slot_id` names the plan meal an entry was logged for
(kept only for the caller's own plan on that date; ON DELETE SET NULL) and
`fills_usual_meal` marks a coachless "Your usual day" meal. Both are
optional on `POST /log/food`, returned by `GET /log/daily`, never editable.

`GET /log/daily?date=D&days=7` also returns `before`: the caller's entries of
the days before `D` (up to six, newest first, `{ date, entries }`, an empty
day as empty), so the Food page reads its week in one answer.

### Redis cache for searches

`FoodService` caches the merged + scored search result list in Redis
(when `REDIS_URL` is set) or an in-process map otherwise. Key:
`food:search:v8:<normalized food name>`, TTL 24h, always the 50-row list.
Cache hits skip USDA, OFF and the brand list. An answer is not cached when
any of those failed.

### Seeded common foods

`prisma/data/seed-foods.json` is a curated static fixture of common
foods (per-100g, hand-verified against USDA FDC). Run:

```bash
npm run seed:foods             # idempotent insert
npm run seed:foods -- --refresh   # update existing rows with the seed values
```

Refreshing the fixture is intentionally manual: live USDA pulls drift
over time and we want auditable diffs. To add a food, edit the JSON,
run with `--refresh` against staging, and PR the change.

Every deploy now does the insert for you: `scripts/release.sh` step 5
runs a compiled copy of `scripts/seed-built-in-foods.ts`
(`tsconfig.food-seed.json`, built in the Dockerfile) that adds each food in
this file the shared catalog (`created_by_user_id` NULL) is missing, keyed on
name + brand with letter case and spacing folded (so a USDA import named
`BANANA,  RAW` counts as `Banana, raw`), as the same row `npm run seed:foods` makes. It never updates
or deletes a row and never touches a member's own food, and it prints
`[release] built-in foods: <n> present, <m> added`. If any seed food is still
missing afterwards, or the database refuses the insert, the release fails and
the previous image keeps serving. `--refresh` stays a developer tool; the
deploy never changes an existing row. `test/food-seed-file.spec.ts` checks the
file in CI (65 foods, unique name + brand, sane per-100 g values).

Step 6 then adds the USDA foods: `prisma/data/usda-foods.jsonl.gz` holds the
USDA SR Legacy and Foundation foods (7,980: SR Legacy less the 60 that a
built-in food already stands for, listed in `prisma/data/usda-built-in-map.json`,
plus Foundation less the 75 named like a built-in or SR Legacy food and the one
with no protein, carbohydrate or fat figure), built from USDA's own CSV downloads by `scripts/usda-foods/build.py` (the file's first line names both files and
their sha256; run the script again to rebuild it byte for byte). A compiled
copy of `scripts/load-usda-foods.ts` adds each one the shared catalog lacks,
keyed on its `usda:<fdcId>` tag, as the row the live USDA import stores, and
prints `[release] USDA foods: <n> present, <m> added`. Like step 5 it never
updates or deletes a row, and a food still missing fails the release.

The menus of Chick-fil-A, Subway, Chipotle and McDonald's (a part of it, from
USDA's file) need no step: the search reads
`prisma/data/chain-foods.jsonl` itself (`src/food/chain-foods.ts`), and a food
of it is stored only when somebody logs it, under an id made of its numbers.
To change a number, edit its line: the next release shows it, and a meal logged
before keeps the old one. Never remove a line or change its `key`; the first
line of the file holds the other rules. A file that cannot be read never stops
the server: the error log names the line, and the search goes on without the
menus.

The step-by-step menus (Chipotle, Subway, Chick-fil-A) are one file each in
`prisma/data/chain-menus/`, read by `src/food/chain-menus.ts` and sent whole by
`GET /foods/chains/:key`. Change a number in place: the version is made of the
file, so every phone fetches it again. A part that is no longer sold gets
`"off": true` and stays, because kept meals hold it. `test/chain-menus.spec.ts`
refuses a file with a doubled key, a missing part or numbers that do not fit.

### Required env

`USDA_API_KEY` is **boot-required** (was previously `optional` and
silently degraded). Get a free key at https://api.data.gov/signup.

## Environment variables

`src/common/env-validation.ts` is the source of truth for which
variables are required at boot. Each rule carries a tier:

- **hard**: required in every environment, including local
  development. Boot crashes if missing or if the value looks like an
  unfilled placeholder (such as `<value>`, `REPLACE_ME`, or a long run
  of `X`).
- **prod**: required when `NODE_ENV` is `production` or `staging`.
  Optional in development; the boot logs an info line, not an error.
- **feature**: never required. One feature falls back or is off when the
  variable is unset; the boot logs a warning line and goes on.
- **optional**: never required. The associated feature degrades or
  no-ops when the variable is unset.

The validation helper rejects placeholder values for hard- and
prod-tier vars and rejects `CORS_ORIGINS=*` outright.

### Variable matrix

| Variable | Tier | Owner | Purpose |
|---|---|---|---|
| `DATABASE_URL` | hard | Supabase | Postgres connection string used by Prisma. Use the session pooler for runtime queries. Append `?connection_limit=10&pool_timeout=10` for production pool sizing — see [`docs/database-pool.md`](docs/database-pool.md). |
| `SUPABASE_URL` | hard | Supabase | Project URL. Used as the JWKS source, the admin SDK base, and the pinned token issuer. |
| `SUPABASE_SERVICE_ROLE_KEY` | hard | Supabase | Service-role key. Used by the auth admin SDK and by `SupabaseService` for realtime broadcast. Treat as a secret. |
| `SUPABASE_ANON_KEY` | hard | Supabase | Anon key. Used by the auth controller for `signInWithPassword`, `signUp`, and `resetPasswordForEmail`. |
| `SUPABASE_REDIRECT_URL` | hard | Supabase + mobile | Email-confirm deep-link target consumed by the Supabase email template (for example `tgp://verified`). |
| `PUBLIC_INVITE_BASE_URL` | prod | Backend operator | Base URL surfaced on `/coaches/me/invite-link` and on the invite landing pages. |
| `PUBLIC_WEB_SIGNUP_URL` | prod | Backend operator | Web-signup destination linked from the invite landing when no app is installed. Until a marketing landing exists, point this at the durable backend route under the public host. |
| `APP_STORE_URL` | feature | Backend operator | Where the iPhone app is: its App Store address, or the backend `/download/ios` page while there is none. Production holds the App Store address (seen 12-22); Apple answers 404 there until the app is published. Read by `/download/ios`, the invite page, the page of a public space and the pages after a web payment; emails always link to `/download/ios`. A value that is neither, on whatever host, is never used: `/download/ios` stands in its place, and one warning line at the start names the setting (`src/common/store-links.ts`). |
| `PLAY_STORE_URL` | feature | Backend operator | Where the Android app is: the backend `/download/android` page until the Android app is on Google Play (v1 is on iPhone only), then the Google Play address in its short form (`https://play.google.com/store/apps/details?id=` and the package name of `ANDROID_PACKAGE_NAME`). Between the two, while the app is open by Google's invite test only: Google's invite link, `https://play.google.com/apps/internaltest/<number>` or `https://play.google.com/apps/testing/<package>`; then `/download/android` shows the three steps, every page leads there and the pay page says that Android is by invitation. Same rule and same warning as `APP_STORE_URL`. Only the Google Play address or the invite link makes "Download for Android" appear after a web payment and in the welcome emails (there it links to `/download/android`), and takes "TGP Fitness is on iPhone for now." off the pay page. Set earlier, it offers people an app that is not there. |
| `CORS_ORIGINS` | prod | Backend operator | Comma-separated allow-list of browser origins. Wildcard is rejected at boot. Empty deny-all is the default and is correct for mobile-only environments. |
| `STRIPE_SECRET_KEY` | prod | Stripe dashboard | API key used by the portal-session and start-subscription handlers. `sk_test_` in staging, `sk_live_` in production. |
| `STRIPE_WEBHOOK_SECRET` | prod | Stripe dashboard | HMAC signing secret for `/v1/webhooks/stripe`. Without it every webhook is rejected with 400. |
| `STRIPE_PRICE_ID_FITNESS` | prod | Stripe dashboard | Price id of the flat coach SaaS plan. |
| `SENTRY_DSN` | prod | Sentry dashboard | Server-side DSN. Without it, production errors are not forwarded. |
| `REDIS_URL` | prod | Backend operator | `redis://` or `rediss://` URL used by `ThrottlerModule` for shared rate-limit state across Fly machines. When unset, the throttler falls back to in-memory tracking (safe for dev/test or single-machine deploys, but limits do **not** cross machines). Required before scaling out. See "Rate limiting" below. |
| `POSTHOG_KEY` | optional | PostHog dashboard | Project key. AnalyticsModule no-ops when unset. |
| `POSTHOG_HOST` | optional | PostHog dashboard | Override host (only set when self-hosting PostHog). |
| `PERPLEXITY_API_KEY` | optional | Perplexity dashboard | API key for `/api/ai/chat`. The deterministic fallback responder runs when unset or on provider error. |
| `USDA_API_KEY` | optional | USDA FDC | Key for food search. Required for non-degraded food results in production; do not ship `DEMO_KEY`. |
| `COACH_CODE_GATE_ENABLED` | optional | Backend operator | Feature flag. When `true`, `/auth/signup-with-code` requires a valid coach invite code. |
| `BILLING_ENFORCEMENT` | optional | Backend operator | Feature flag. `enforce` blocks coach writes for `past_due` past grace and for `canceled` / `paused`. `active`, `trialing`, and `grandfathered` are always allowed. Anything else is observe-only. Run `npm run backfill:coach-subscriptions` before flipping to `enforce`. |
| `STRIPE_PRICE_ID_FINANCE` | optional | Stripe dashboard | Reserved for the second vertical. Currently unused. |
| `FINANCE_API_BASE_URL` | optional | Backend operator | Absolute `http(s)` base URL for the finance backend (`tgp-finance-app`). Drives the cross-product admin federation. Unset = federation reports `not_configured`; the operator console still renders the fitness block. Validated as absolute http(s); placeholders rejected at boot. |
| `FINANCE_SERVICE_TOKEN` | optional | Finance backend operator | Static service-to-service bearer used on every federation call. Required when `FINANCE_API_BASE_URL` is set; without it federation reports `auth_unconfigured` and never reaches the network. |
| `FINANCE_FEDERATION_TIMEOUT_MS` | optional | Backend operator | Per-call timeout for finance federation. Defaults to 2500 ms; clamped to `[250, 15000]`. |
| `LAST_SECURITY_DEPLOY_AT` | optional | Backend operator | ISO-8601 timestamp surfaced verbatim by `/api/system/trust-meta` as `lastSecurityUpdate`. When unset, the trust meta endpoint returns `null` rather than fabricating a date. Set on every production deploy of a security fix. |
| `JWT_SECRET` | legacy | n/a | Reserved. Token verification is JWKS-based; the value is not consulted. |
| `RELEASE_ALLOW_DB_PUSH` | optional | Backend operator | One-time bootstrap escape hatch in `scripts/release.sh`. Allows `prisma db push --accept-data-loss` only when the DB has no `_prisma_migrations` table. Leave unset on any environment that holds real data. |
| `BOOTSTRAP_OWNER_EMAILS` | optional | Backend operator | Comma-separated emails consumed by `scripts/bootstrap-owners.ts` to seed the initial OWNER list. Idempotent. |
| `ALLOW_SELF_SERVICE_BECOME_COACH` | optional | Backend operator | Feature flag. Default unset = `POST /auth/become-coach` returns `403 self_service_promotion_disabled`. Set to `true` only for a one-off legacy migration where any logged-in non-OWNER user may self-elevate after a password re-auth; the role change is then audited as `user.role_changed` with `metadata.via=self_service_become_coach`. The canonical promotion path is OWNER-only `POST /admin/users/:id/promote`. |
| `GDPR_SCRUB_DRY_RUN` | optional | Backend operator | When `true`, `scripts/gdpr-scrub.ts` and `POST /admin/gdpr/scrub` report candidate users without writing — no `deleted_at`, no PII tombstoning, no audit row. Used to land the cron schedule in staging observably-inert before flipping to a real scrub. |
| `GDPR_SCRUB_BATCH_LIMIT` | optional | Backend operator | Per-run cap on `GdprScrubService.run`. Defaults to 100 candidates per tick; raise only after you have watched a few cron runs complete cleanly. |
| `PTM_SCORING_ENABLED` | optional | Backend operator | Feature flag — when `false`, the nightly PTM recompute cron is a no-op and the admin teaching endpoints are disabled. Defaults to engine-runs. Use as a kill switch when a heuristic regression ships. |
| `PTM_SCORING_CRON` | optional | Backend operator | Override for the nightly PTM recompute cron expression. Defaults to `0 4 * * *` (04:00 UTC, one hour after the GDPR scrub at 03:00 UTC). Must be a valid 5-field cron expression. |
| `PTM_RECOMPUTE_BATCH_LIMIT` | optional | Backend operator | Per-run cap on the number of clients the PTM nightly cron recomputes. Defaults to 5000; clamped to `[1, 50000]`. Larger rosters are processed across multiple nights. |
| `PTM_WEIGHTED_ACTIVATION_OUTCOMES` | optional | Backend operator | Override the minimum number of labelled `ClientOutcome` rows before the weighted v2 engine activates. Defaults to 20. Below this threshold every recompute uses `heuristic_v1`. |
| `PTM_RISK_BOARD_PAGE_SIZE` | optional | Backend operator | Default page size for `GET /admin/ptm/risk-board`. Defaults to 50; clamped to `[1, 100]` regardless of caller-supplied limit. |
| `COACH_EFFECTIVENESS_ENABLED` | optional | Backend operator | Feature flag — when `false`, the nightly Coach Effectiveness recompute cron is disabled. Defaults to `true`. See [`src/coach/README.md`](src/coach/README.md#coach-effectiveness-score-phase-6a) and [`docs/coach-signals.md`](docs/coach-signals.md). |
| `COACH_EFFECTIVENESS_CRON` | optional | Backend operator | Override for the nightly Coach Effectiveness recompute cron. Defaults to `0 5 * * *` (05:00 UTC, one hour after the PTM recompute). |
| `COACH_ALERT_RED_TRANSITION_ENABLED` | optional | Backend operator | Feature flag — when `false`, the PTM-recompute hook does NOT create `CoachAlert` rows on green/amber → red transitions. Defaults to `true`. Use to silence the alert channel without disabling the underlying recompute. |
| `COACH_ALERT_BATCH_LIMIT` | optional | Backend operator | Per-request cap on `/coach/alerts` and `/admin/coach-alerts`. Defaults to 50; clamped to `[1, 200]`. |
| `COACH_ONBOARDING_AUTO_START` | optional | Backend operator | Phase 6D — when `true` (default), `AdminService.promoteUser` auto-starts the 6-step onboarding wizard for newly-promoted coaches. Set to `false` to disable (e.g. during bulk back-fills). Wizard creation failures never block promotion regardless of this flag. |
| `VOICE_NOTE_MAX_DURATION_SEC` | optional | Backend operator | Phase 6C — server-enforced max duration for voice attachments on coach <-> client messages. Defaults to `300` s; clamped to `[10, 600]`. Validated at upload-URL issuance and again at message-send. |
| `VOICE_NOTE_MAX_SIZE_MB` | optional | Backend operator | Phase 6C — server-enforced max file size for voice attachments. Defaults to `5` MB; clamped to `[1, 25]`. |
| `SUPABASE_VOICE_BUCKET` | optional | Backend operator | Phase 6C — Supabase Storage bucket name for voice attachments. Defaults to `voice-notes`. Bucket must exist in Supabase Storage; the signed-upload flow returns `501 VOICE_STORAGE_UNAVAILABLE` if the bucket is unreachable or the JS SDK is too old. |
| `DIAGNOSTIC_AI_ENABLED` | optional | Backend operator | Inert: the diagnostic routes are not mounted (B-QUIZ-OFF). Set to `false` to skip Perplexity calls for `POST /api/diagnostic/submit` and store a placeholder roadmap. Defaults to `true`. Useful for CI / preview deploys without a Perplexity key. |
| `DIAGNOSTIC_RATE_LIMIT_PER_HOUR` | optional | Backend operator | Inert: the diagnostic routes are not mounted (B-QUIZ-OFF). Per-IP hourly cap on `POST /api/diagnostic/submit` (named throttler `diagnostic-submit`). Defaults to 5; clamped to `[1, 1000]`. The endpoint is unauthenticated by design (lead capture), so the limit is the primary defense. |
| `BUILD_WEEK_ENABLED` | optional | Backend operator | Feature flag — when `false`, the Phase 4 Build Week controllers refuse new writes and the admin funnel reports zeroed counts. Defaults to `true`. See [`src/build-week/README.md`](src/build-week/README.md) and [`docs/build-week.md`](docs/build-week.md). |
| `BUILD_WEEK_AUTO_START_ON_SIGNUP` | optional | Backend operator | Feature flag — when `true`, new client signups auto-enrol in Build Week. Defaults to `false`. The flag is exposed for staged rollout; auto-enrolment wiring lands in a follow-on PR. |
| `AUDIT_LOGGING_ENABLED` | optional | Backend operator | Kill switch for audit writes. Set to `off` to suppress all `AuditService.write()` calls without removing call sites. Reads via `GET /admin/audit/log` are unaffected. Use only for short-lived debugging windows; the default (`on`) is the correct production value. See [`src/audit/README.md`](src/audit/README.md). |
| `EMAIL_TRANSPORT` | prod | Backend operator | `resend` or `log`. `log` prints structured lines without sending (dev/test). Anything else throws at boot. See **Resend (transactional email)** above. |
| `RESEND_API_KEY` | prod | Resend dashboard | Server-side API key. Required when `EMAIL_TRANSPORT=resend`; the app refuses to boot without it (no fake email success). |
| `EMAIL_FROM_ADDRESS` | prod | Backend operator | The verified From: address on every transactional email. Must be on a domain that has DKIM/SPF/DMARC configured with Resend. Required when `EMAIL_TRANSPORT=resend`. |
| `PORT` | optional | Fly.io | HTTP port. Defaults to 3000; Fly overrides this. |
| `NODE_ENV` | optional | Backend operator | `development`, `staging`, or `production`. Drives the validation tier and the AI debug payload. |

### Feature flags

| Flag | Default | Effect |
|---|---|---|
| `COACH_CODE_GATE_ENABLED` | unset (off) | When `true`, `/auth/signup-with-code` rejects requests that lack a valid coach invite code. The `/auth/signup-policy` endpoint reflects this so mobile can hide or show the field. |
| `BILLING_ENFORCEMENT` | unset (observe-only) | When `enforce`, `SubscriptionGuard` denies coach writes for `past_due` (past 7-day grace), `canceled`, `paused`, `incomplete`, and `unpaid` subscriptions. `active`, `trialing`, and `grandfathered` are always allowed. Anything else lets every request through, with the verdict still computed. Run `npm run backfill:coach-subscriptions` before flipping this to `enforce` so existing alumni keep their access. |
| `ALLOW_SELF_SERVICE_BECOME_COACH` | unset (off — hard gate) | When unset, `POST /auth/become-coach` always returns `403 self_service_promotion_disabled` and points the caller at `POST /admin/users/:id/promote`. When `true`, the legacy self-service path re-opens behind a Supabase password re-auth; OWNERs are still refused and the role change is audited as `user.role_changed` with `metadata.via=self_service_become_coach`. Production should leave this unset. |
| `GDPR_SCRUB_DRY_RUN` | unset (real scrub) | When `true`, the GDPR scrub worker reports candidates without writing. Use to land the cron schedule in staging observably before flipping the flag off. |

### Public URL variables

The four public URL variables are consumed by the invite landing
controller (`src/invite-landing/`) and the public download/signup
pages (`src/public-pages/`):

- `PUBLIC_INVITE_BASE_URL` is the base used to build the per-coach
  invite URLs returned from `/coaches/me/invite-link`.
- `PUBLIC_WEB_SIGNUP_URL` is the destination linked from the invite
  landing when no native app is installed.
- `APP_STORE_URL` and `PLAY_STORE_URL` say where the two apps are. The
  invite page, the page of a public space and the pages after a web
  payment link to them, and `/download/ios` and `/download/android` send
  a person on to them once they hold the real store addresses. An email
  links to those two `/download` pages, never to a store.

While an app has no store address, point its setting at the durable
server-rendered route under the public hostname (`/download/ios`,
`/download/android`), and `PUBLIC_WEB_SIGNUP_URL` at `/signup`. Today
that is so for `PLAY_STORE_URL`; `APP_STORE_URL` already holds the App
Store address. These routes are the destinations the
invite landing falls back to when the listings do not yet exist; they
are intentionally stable so reviewers and customers always reach a
real page.

### Stripe variables

`STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, and
`STRIPE_PRICE_ID_FITNESS` together drive the billing surface. With all
three set, the webhook accepts events and is idempotent on
`stripe_event_id`, the coach-billing controller returns a real mirror,
the OWNER-only `/v1/admin/coaches/:id/start-subscription` endpoint
provisions a new coach subscription against a real Stripe customer +
subscription, the coach-only `/v1/coach/me/billing/portal-session`
endpoint mints a live Stripe Customer Portal session, and
`SubscriptionGuard` has data to reason over.

When any of the three is unset (the default in dev), the routes stay
mounted but return deterministic responses: the webhook returns 400
`Stripe webhook secret not configured`, the start-subscription and
portal-session endpoints return `STRIPE_NOT_CONFIGURED`, and
`SubscriptionGuard` is observe-only. The console renders the right
empty state without a real Stripe key.

Webhook idempotency: `BillingService` records every event id on
`StripeProcessedEvent` in a `finally` block so a Stripe retry — even
on a poison-pill payload that throws — never double-counts. The
processed-event row carries `event_type` and a creation timestamp so
operators can audit which events have already been consumed.

For the full setup (products, prices, webhook signing secret, customer
portal), see [`docs/stripe-setup.md`](docs/stripe-setup.md).

### Sentry, PostHog, Supabase, Fly variables

- **Sentry**: `SENTRY_DSN` is the only required variable. The Sentry
  client is initialized in `src/instrument.ts` before the Nest app is
  created so auto-instrumentation can patch the runtime. Sourcemaps are
  uploaded to Sentry on every Fly deploy via
  `scripts/sentry-upload-sourcemaps.sh`; see the **Sentry sourcemaps**
  section below for the build-time secrets that gate the upload.
- **PostHog**: `POSTHOG_KEY` and the optional `POSTHOG_HOST`. The
  `AnalyticsModule` is a no-op when the key is unset, so all
  `analytics.track(...)` calls in the codebase are safe to leave
  in place during local development.
- **Supabase**: `SUPABASE_URL`, `SUPABASE_ANON_KEY`,
  `SUPABASE_SERVICE_ROLE_KEY`, and `SUPABASE_REDIRECT_URL`. Two
  separate Supabase projects (staging + production) must be used; do
  not share keys.
- **Fly**: no `FLY_*` variables are read by the runtime. The platform
  exposes `PORT`, and the deploy pipeline uses `flyctl` against
  `fly.toml`. The deploy workflow at `.github/workflows/fly-deploy.yml`
  needs a `FLY_API_TOKEN` GitHub Actions secret; production secrets
  are pushed via the operator-only workflow at
  `.github/workflows/fly-secrets-set.yml`. See
  [`docs/deploy-runbook.md`](docs/deploy-runbook.md) section 7b for
  the operator workflow contract.

### Resend (transactional email)

All transactional email — bulk coach-invites-client sends, payment
reminders, dunning, welcome emails, weekly digest — is delivered via
Resend through `src/email/email.service.ts`. The doctrine is **no fake
success**: if `EMAIL_TRANSPORT=resend` and `RESEND_API_KEY` is unset (or
`EMAIL_FROM_ADDRESS` is unset), the app refuses to boot rather than
silently swallowing sends.

Required env (production / staging):

- `EMAIL_TRANSPORT=resend`
- `RESEND_API_KEY=re_...` — server-side API key from the Resend
  dashboard; one key per environment.
- `EMAIL_FROM_ADDRESS=team@thegrowthproject.app` — must be on a domain
  you have verified with Resend.

Dev default (`EMAIL_TRANSPORT=log`) prints structured log lines for
each send without hitting the network. The 'log' transport still writes
an `EmailSendLog` row with `status='logged'` so idempotency works the
same way in tests.

#### One-time DNS setup for the sending domain

Resend will not send from a domain it has not verified. Add the
following DNS records on your sending domain (`thegrowthproject.app` or
whichever subdomain you pick — `send.thegrowthproject.app` is a
common choice so the apex is reserved for marketing).

1. **SPF** — TXT on the sending domain. Tells receivers that Resend is
   authorized to send for you.
   ```
   TYPE  HOST                    VALUE
   TXT   send                    v=spf1 include:amazonses.com -all
   ```
   (Resend uses Amazon SES under the hood. If you already publish an
   SPF record, merge `include:amazonses.com` into it — only one SPF
   record per domain is allowed.)

2. **DKIM** — three CNAME records on the sending domain, copied
   verbatim from the Resend dashboard after you add the domain. Each
   record is of the form:
   ```
   TYPE   HOST                                  VALUE
   CNAME  resend._domainkey.send                resend._domainkey.<region>.dkim.amazonses.com
   CNAME  resend2._domainkey.send               resend2._domainkey.<region>.dkim.amazonses.com
   CNAME  resend3._domainkey.send               resend3._domainkey.<region>.dkim.amazonses.com
   ```
   Wait for Resend to flip the domain to "Verified" before flipping
   `EMAIL_TRANSPORT=resend` in your environment.

3. **DMARC** — TXT on `_dmarc.<root-domain>`. Tells receivers what to
   do with mail that fails SPF/DKIM and where to send the aggregate
   reports.
   ```
   TYPE  HOST                    VALUE
   TXT   _dmarc                  v=DMARC1; p=none; rua=mailto:dmarc@thegrowthproject.app; pct=100
   ```
   Start at `p=none` so you can read the aggregate reports for two
   weeks without rejecting any mail. Once SPF and DKIM are aligning,
   move to `p=quarantine` and then `p=reject`. Track aggregates with
   Postmark DMARC monitoring or similar.

#### Email send log + idempotency

Every call to `EmailService.send()` requires a stable `idempotencyKey`
(e.g. `invite:<invite_code_id>` for invite emails). A unique index on
`EmailSendLog.idempotency_key` turns retries into no-ops — the second
call returns `status:'skipped'` without re-hitting Resend. Use this
table to confirm "did we send X email to Y on Z" during support
investigations.

#### Operator runbook for missing config

If you see `Internal Server Error: EMAIL_TRANSPORT=resend requires
RESEND_API_KEY` at boot, the deployment is missing email secrets.
Either:

1. Set both `RESEND_API_KEY` and `EMAIL_FROM_ADDRESS` via
   `fly secrets set ...`, then redeploy, **or**
2. Set `EMAIL_TRANSPORT=log` to fall back to the dev transport
   (emails will not be delivered to real users).

There is intentionally no third option — silently dropping sends is
the failure mode this guard prevents.

### Sentry sourcemaps

The compiled JavaScript Sentry sees on Fly is one bundled, transpiled
file per module. Without sourcemaps, every captured stack trace is a
list of `dist/*.js:row:col` lines that nobody can debug from. The
deploy pipeline uploads sourcemaps to Sentry on every release so the
dashboard renders the original TypeScript source.

The upload runs in `scripts/sentry-upload-sourcemaps.sh` from inside
the Docker build, after `npm run build`. The release name is the
commit SHA, passed as the `RELEASE_VERSION` build arg, and is also
exported as a runtime ENV so `src/instrument.ts` tags captured events
with the same release. Events and sourcemaps line up by construction.

The script no-ops gracefully when any of the four credentials are
unset, so `docker build` and local `npm run build` work without Sentry
configured. Required GitHub Actions secrets for the upload to actually
run on prod deploys (set on the repository, not on Fly):

| Secret              | Where to find it                                                                |
| ------------------- | ------------------------------------------------------------------------------- |
| `SENTRY_AUTH_TOKEN` | Sentry → Settings → Auth Tokens → Create. Scope: `project:releases`.            |
| `SENTRY_ORG`        | Sentry org slug, e.g. `the-growth-project`.                                     |
| `SENTRY_PROJECT`    | Sentry project slug for this app, e.g. `growth-project-backend`.                |
| `SENTRY_DSN`        | Already required; reused so the build can confirm the project before uploading. |

One-time operator setup (GitHub repo → Settings → Secrets → Actions):

```bash
gh secret set SENTRY_AUTH_TOKEN --body '<token>' --repo BradleyGleavePortfolio/growth-project-backend
gh secret set SENTRY_ORG        --body 'the-growth-project' --repo BradleyGleavePortfolio/growth-project-backend
gh secret set SENTRY_PROJECT    --body 'growth-project-backend' --repo BradleyGleavePortfolio/growth-project-backend
```

`SENTRY_DSN` is already set as a Fly secret; mirror it into the GitHub
Actions environment with the same `gh secret set` form so the build
can read it. The runtime DSN on Fly stays the source of truth — the
GitHub copy is build-time only.

## Rate limiting

Rate limiting is wired through `ThrottlerModule` (`src/app.module.ts`)
with `UserThrottlerGuard` (`src/throttler/user-throttler.guard.ts`)
registered as a global `APP_GUARD`. The guard overrides `getTracker()`
so **authenticated requests are bucketed by user-id** and
**unauthenticated requests by client IP**. This avoids shared-NAT
lockouts (offices, campuses, coffee shops, mobile CGNAT) and keeps
per-user fairness on authenticated routes. IP resolution respects the
Fly.io trusted-proxy chain: `Fly-Client-IP` header first, then the
first hop of `X-Forwarded-For`, then `req.ip`.

Health check endpoints (`/health`, `/healthz`, `/readyz`) are
whitelisted and **never count toward any bucket**, so Fly.io liveness
probes cannot exhaust the per-IP quota.

A **successful login resets both auth-login counters** for the caller's
IP so a user who fat-fingered their password on bad Wi-Fi is not locked
out for an hour after finally succeeding.

### Backend storage

When `REDIS_URL` is set the throttler uses
`@nest-lab/throttler-storage-redis` over `ioredis` so limits hold
across all Fly machines in a region. When unset, the built-in
in-memory tracker is used; that is the right default for `npm run
dev`, Jest, and single-machine deploys, but limits will **not** cross
machines, so production must set `REDIS_URL`. Boot logs the chosen
backend at `LOG` level under the `ThrottlerConfig` context.

### Named throttlers (Phase 10)

| Name | Default limit | Window | Surface |
|---|---|---|---|
| `auth-login-per-min` | 5 | 1 min | `POST /auth/login`, `/auth/apple`, `/auth/google` (IP-keyed) |
| `auth-login-per-hour` | 30 | 1 hr | same routes (sustained-attack brake) |
| `auth-password-reset` | 3 | 1 hr | `POST /auth/forgot-password` (IP-keyed) |
| `auth-signup` | 5 | 1 hr | `POST /auth/register`, `/auth/signup-with-code` (IP-keyed) |
| `coach-messages` | 30 | 1 min | `POST /coach/clients/:id/messages` (user-id keyed) |
| `notifications-prefs` | 30 | 1 min | `PUT /notifications/preferences` (user-id keyed) |
| `bloodwork-write` | 30 | 1 min | `POST /bloodwork/*` (user-id keyed — applied when module ships) |
| `coach-command-center` | 60 | 1 min | `GET /coach/command-center/*` (user-id keyed — applied when module ships) |
| `diagnostic-submit` | 5 | 1 hr | `POST /diagnostic/submit` (IP-keyed, unauthenticated) |
| `default` | 300 (authed) / 100 (anon) | 1 min | every other route |

Limits are overridable via env vars (see `RATELIMIT_*` and per-route
vars). All values are clamped to sane ranges so a misconfiguration
cannot accidentally open a DoS window. Limits live in one place —
`src/throttler/throttler.config.ts`. See `src/throttler/README.md` for
the full route table, 429 response shape, and future-work notes.

When the limit is exceeded, `ThrottlerExceptionFilter`
(`src/filters/throttler-exception.filter.ts`) returns a 429 with a
`Retry-After` header (integer seconds) and a sanitized body — no leak
of which named throttler fired, no echo of the user's input.

## Public, unprefixed routes

`src/main.ts` excludes the following paths from the `/api` global
prefix because they have to resolve as bare paths under the public
hostname:

| Path | Purpose |
|---|---|
| `/health` | Liveness probe used by Fly. Returns `{ ok, uptime, timestamp }`. |
| `/join/:code`, `/invite/:code` | HTML invite landing for a coach link. The universal-link config (`apple-app-site-association`, `assetlinks.json`) targets these paths. |
| `/download/ios`, `/download/android`, `/download/android/:code` | Durable pages for the two apps (the third: the steps of the Android invite test, with the coach and the code of an invite); an email links to these, never to a store. Each sends a person on to the store once `APP_STORE_URL` or `PLAY_STORE_URL` holds the real store address (`/download/ios` does already), and is a calm status page until then. |
| `/signup`, `/signup/:code` | Durable status page used as the destination of `PUBLIC_WEB_SIGNUP_URL`, with optional invite-code passthrough. |
| `/privacy`, `/terms`, `/security`, `/status` | Public trust pages required by the App Store, Play Store, and Stripe Customer Portal listings. |

The JSON alias for the invite preview lives at
`/api/invite/:code/preview` and is intentionally left under `/api`
alongside the other JSON routes.

## Domain structures

These are the platform-level entities. The full schema lives in
[`prisma/schema.prisma`](prisma/schema.prisma). The structures called
out below are the ones an enterprise operator needs to reason about
when sizing tenancy, billing, and audit work.

### Roles: OWNER, COACH, STUDENT

The `Role` enum has three values: `owner`, `coach`, `student`.
Hierarchy is OWNER > COACH > STUDENT.

- **OWNER** is the platform-wide superuser. OWNER bypasses
  `RolesGuard`, `CoachGuard`, `CoachOrOwnerGuard`, and
  `SubscriptionGuard`. OWNER is added in Phase 1A and is opt-in;
  existing rows are unaffected.
- **COACH** is a paying seat. A COACH operates on the clients linked
  to them via `User.coach_id`. COACH writes flow through
  `SubscriptionGuard` once `BILLING_ENFORCEMENT=enforce`.
- **STUDENT** (also referred to as CLIENT in the messaging,
  guidelines, and meal-plan paths) is the end user of the mobile app.
  A student is bound to at most one coach via `User.coach_id`.

Self-service role elevation is restricted: `/auth/select-role` only
permits self-set to `student`. Coach elevation goes through the
admin module (`/admin/users/:id/promote`) or the bootstrap script
(`scripts/bootstrap-owners.ts`).

### User

The base identity row. One row per Supabase user.

Key columns: `supabase_id` (unique), `email`, `name`, `role`,
`coach_id` (self-referential FK to another `User.id` for the
coach -> student link), `archived_at` (soft-archive marker on a
roster), `created_at`. The `coach_id` column is the durable coach
link: invite-code rotations and re-redemptions do not change it.

The companion 1:1 rows on `User` are:

- `UserProfile`: macros, height/weight, sex, activity level, goal
  type, workout experience, target macros, avatar, weight unit,
  meals per day, water goal, calorie display, dietary pattern,
  dietary restrictions, weekly workout cadence, and the
  `onboardingCompleted` flag.
- `UserPreferences`: home-module ordering, notification cadence,
  motivational tone, units, first day of week.
- `NotificationPreferences`: per-channel toggles, quiet hours,
  timezone.

### CoachProfile

Per-coach business and billing metadata. One row per coach. Lazy-
created when a student is promoted to coach via the admin module.

Columns of operational interest:

- `invite_code` (unique): the default per-coach link, formatted
  `GP-XXXXXX` over the unambiguous alphabet
  `23456789ABCDEFGHJKMNPQRSTUVWXYZ`. Rotating this code does not
  break existing roster links.
- `business_name`, `bio`, `timezone`, `branding_accent_color`,
  `branding_logo_url`: surfaced on the public invite preview and on
  the coach console.
- `stripe_customer_id`: resolved by the webhook to find the matching
  coach when applying a Stripe event.
- `stripe_subscription_id`, `subscription_status`, `plan_tier`,
  `current_period_end`, `trial_end`: the short-form mirror used by
  Phase 2A. The longer-form mirror lives on `CoachSubscription`.
- `ai_monthly_spend_cap_cents`: per-coach AI spend cap.
- `created_by_owner_id`: audit pointer to the OWNER who provisioned
  the coach.

### CoachSubscription (Stripe mirror)

Local mirror of Stripe subscription state. One row per coach.
Stripe is the source of truth; this row is a denormalized
projection so the coach console reads subscription state without
touching Stripe directly.

Columns: `stripe_customer_id`, `stripe_subscription_id` (unique),
`stripe_price_id`, `status` (`active`, `trialing`, `past_due`,
`canceled`, `paused`, `incomplete`, `unpaid`),
`current_period_end`, `trial_end`, `cancel_at_period_end`,
`last_payment_failed_at`, `failed_payments_this_month`,
`billing_email`, `card_last4`.

`SubscriptionGuard` reads this table. The 7-day `past_due` grace is
computed against `last_payment_failed_at`. OWNER bypasses the guard.

### Invoice and PaymentFailure

Stripe-driven audit rows.

- `Invoice`: one row per `stripe_invoice_id` (unique). Records
  amounts, currency, status (`open`, `paid`, `void`,
  `uncollectible`), period bounds, the hosted-invoice URL, and the
  PDF URL. Indexed on `(coach_id, created_at)` for the billing
  history surface.
- `PaymentFailure`: one row per failure event. Records
  `stripe_invoice_id`, `stripe_event_id`, the dunning amount, and a
  freeform `reason`. The webhook also increments
  `CoachSubscription.failed_payments_this_month` so the OWNER outreach
  trigger has a concrete signal.

### StripeProcessedEvent

Idempotency table for the webhook. Unique on `stripe_event_id`,
written in a `finally` block in `BillingService` so a poison-pill
payload still gets recorded and does not loop through Stripe's
retry queue.

### MessageDraft

Compose-state autosave for the coach console. One row per
`(coach_id, client_id)` pair (composite unique
`MessageDraft_coach_client_key`). Autosave overwrites in place; the
send path clears the draft as part of the same transaction.

### ActivityEvent

Audit / activity event stream. One row per discrete event. Schema
follows the integration notes:

- `actor_id`, `actor_role`: who triggered the event.
- `coach_id`, `client_id`: which coach and which client (either may
  be null when not applicable).
- `type`: a string identifier; the consumer reads the catalog.
- `summary`: short human-readable line.
- `payload` (jsonb): the event body. Schemas are per-type; the
  column is intentionally untyped so adding a new event type does
  not require a migration.

The console reads this table for the recent-activity feed; future
fan-out workers will read it for push and email notifications. The
combination `(actor_id, type, created_at)` is also the most useful
audit index for incident response.

### AuditLog

Append-only record of sensitive actions, written by `AuditService`.
One row per privileged event. Columns of operational interest:

- `action`: canonical event name, e.g. `user.role_changed`,
  `user.data_export_requested`, `user.account_deletion_scheduled`.
  The full constant set lives at `AuditAction` in
  `src/audit/audit.service.ts`.
- `actor_id`, `actor_role`, `actor_email_snapshot`: who acted, with
  the email captured at write time so it survives a later PII scrub.
- `target_user_id`, `target_type`, `target_id`: what the action
  affected.
- `tenant_coach_id`: the coach whose tenant the action touched, so
  OWNER queries can be scoped to one tenant.
- `ip`, `user_agent`: best-effort transport context; `ip` is
  `x-forwarded-for[0]` from Fly's edge.
- `metadata` (jsonb): action-specific structured data.
- `created_at`: indexed for cursor pagination.

Append-only by convention; `AuditService.write` never updates or
deletes. Two OWNER-only read surfaces: `GET /api/admin/audit-log`
(legacy, on `AdminController`) and `GET /api/admin/audit/log`
(new in Phase 10, on `AuditController`). Both are documented under
the route contracts below. The full schema, index list, and currently
wired call sites are in [`src/audit/README.md`](src/audit/README.md)
and [`docs/audit-and-gdpr.md`](docs/audit-and-gdpr.md).

Phase 10 expanded `AuditAction` with 16 new constants and wired four
services: `auth.service.ts` (`auth.login`, `auth.login_failed`,
`auth.apple_signin`), `coach.service.ts` (`coach.viewed_client_data`),
`admin-ptm.service.ts` (`ptm.risk_board_view`), and
`notifications.service.ts` (`notification.pref_change`). Constants for
bloodwork and leaderboard actions are defined here and wired in their
respective PRs (#103, #148).

### DataExportRequest

One row per fulfilled GDPR data-export request. Holds the assembled
JSON snapshot of the requesting user's personal data (no coach-tenant
rows; messages or nudges sent by the user as a coach are deliberately
excluded so a coach export does not leak other clients' data).
Strictly scoped to `user_id = req.user.id`; cross-user reads return
404. Schema and the inline-vs-S3 trade-off are documented in
[`docs/audit-and-gdpr.md`](docs/audit-and-gdpr.md).

### Audit and GDPR posture

The self-service GDPR surface shipped in PR #73:

- `POST /api/users/me/data-export` synchronously assembles a JSON
  snapshot and persists it on `DataExportRequest`.
- `GET /api/users/me/data-export/:id` fetches the assembled payload.
  Cross-user reads return 404, not a redaction.
- `DELETE /api/users/me/account` soft-deletes with a 30-day grace
  window via `User.deletion_scheduled_at`. Idempotent within the
  grace window.
- `POST /api/users/me/account/cancel-deletion` clears the flag.
- `GET /api/users/me/account/deletion-status` returns the current
  state.

Auth-guard lockout: once `deletion_scheduled_at` is set, every route
returns 403 except the two recovery routes
(`/users/me/account/cancel-deletion`, `/users/me/account/deletion-status`,
plus the mobile alias `/users/me/account/status`), which opt in via
the `@AllowDeletionScheduled()` decorator. Once `deleted_at` is set
by the post-grace scrub, every route — recovery included — returns
403; the account is terminal.

The PII scrub worker shipped in PR #81 (`src/users/gdpr-scrub.service.ts`,
`scripts/gdpr-scrub.ts`, OWNER-only `POST /admin/gdpr/scrub?dry_run=&limit=`).
After `deletion_scheduled_at + 30d` it tombstones identifying columns
on `User` (`email` → `deleted-{id}@scrub.invalid`, `name` → `Deleted user`,
`phone` → null, `supabase_id` → `deleted-{id}` so the unique
constraint holds), zeroes PII on `UserProfile`, sets `deleted_at` and
`archived_at`, and writes one immutable `user.account_deleted` audit
row per scrubbed user with `metadata.scope='gdpr_scrub_worker'` and
the original email captured in `metadata.original_email_snapshot` for
forensic traceability. Worker is fully idempotent and per-user
transaction failures are reported but never poison the rest of the
batch. Run via cron (`scripts/gdpr-scrub.ts`), the OWNER endpoint, or
direct service call; all three share `GdprScrubService.run`. Set
`GDPR_SCRUB_DRY_RUN=true` to land the cron schedule observably-inert
in staging; `GDPR_SCRUB_BATCH_LIMIT` caps the per-tick batch (default
100). Full operator runbook in [`docs/audit-and-gdpr.md`](docs/audit-and-gdpr.md).

The remaining audit / privacy posture:

- `User.archived_at` for soft-archive on a roster.
- `ActivityEvent` for actor-attributed product-side history (used by
  the recent-activity feed).
- `AuditLog` for actor-attributed sensitive-action history (the
  compliance audit trail).
- `StripeProcessedEvent` for billing event provenance.
- Sentry and PostHog both no-op when their credentials are unset;
  PII exposure to those vendors is opt-in per environment.

The full operator runbook (applying the migration, reading the audit
log, honoring a manual GDPR delete, follow-ups) lives in
[`docs/audit-and-gdpr.md`](docs/audit-and-gdpr.md).

### CheckIn, MealPlan, CoachGuideline, CommunityWin

- `CheckIn` is the daily client log (mood, energy, soreness,
  sleep_hours, weight_kg, type). Unique on `(user_id, date)` so
  `POST /check-ins` is an idempotent daily upsert. `coach_id` is
  denormalized at write so historical check-ins stay attached to
  the coach-of-record. `answers` holds what the client answered that
  day to a coach's own questions: `GET /check-ins/ask` gives the
  questions, `POST /check-ins` takes the answers in `ask`.
- `MealPlan` is the coach-authored, server-persisted plan for a
  specific client. `items` is jsonb, validated at the DTO boundary.
  `archived_at` is the soft-delete column.
- `CoachGuideline` is one document per `(coach_id, client_id)` pair
  (composite unique `CoachGuideline_coach_client_key`).
- `CommunityWin` is the client-authored post; `coach_id` is
  denormalized for the roster feed.

The remaining models (`Habit`, `Lesson`, `LessonCompletion`,
`WaterLog`, `WeightLog`, `WorkoutSession`, `ExerciseSet`,
`WorkoutRoutine`, `RoutineExercise`, `FastingWindow`, `Recipe`,
`SavedRecipe`, `ListItem`, `FoodItem`, `LoggedFoodEntry`,
`UserBadge`, `WinReaction`, `CoachMessage`, `CoachNudge`,
`InviteCode`) cover the user-facing tracking surfaces and the
messaging + invite flows. Their per-module READMEs are the source
of truth.

### Profile completeness

The AI structured-context endpoint can only coach against the
fields that actually live on `UserProfile`. The columns that
matter for that decision today are:

| Column | Purpose | Notes |
|---|---|---|
| `height_cm`, `current_weight_lbs`, `date_of_birth`, `sex` | Mifflin-St Jeor TDEE via the single calculator (`src/macros/macro-calculator.ts`). Without these no target is computed (no silent defaults); see [docs/profile-contract.md](docs/profile-contract.md). | Set by lean onboarding (`LeanQ4MetricsScreen`) and editable on `ProfileScreen`. |
| `goal_type`, `activity_level`, `workout_experience` | Macro split + intensity heuristics. | Set by lean onboarding Q1–Q3. |
| `target_weight_lbs` | Aggressiveness gauge for fat-loss / muscle-gain plans. | Editable on `ProfileScreen`. |
| `has_gym_membership` | Coarse "gym vs not" signal kept for legacy clients that still write only the boolean. | Editable on `ProfileScreen`. New clients should also set `equipment_access`. |
| `equipment_access` | Granular `String[]` of available equipment. The DTO restricts new writes to `{full_gym, home_gym, dumbbells, kettlebells, barbell, resistance_bands, pull_up_bar, cardio_machine, bodyweight_only, other}`; reads of any token stay valid. Empty array is "unanswered" — the explicit confirmed-bodyweight answer is `["bodyweight_only"]`. | New. AI prompt forwards under `equipment:` so the workout-builder can pick between barbell, dumbbell, band, and bodyweight programming without a clarifying question. |
| `dietary_pattern` | Free-form diet shape — `none`, `vegan`, `vegetarian`, `keto`, `pescatarian`, `paleo`, `other`. The DTO validates writes against that list, but the column is `String?` so future values do not require a migration. | New in this surface. AI prompt forwards it under `diet:` and treats `null` as "unknown" rather than "none". |
| `dietary_restrictions` | Allergens / avoid-list as `String[]`. Empty array is the explicit "no restrictions" answer. | New. The AI must not fabricate restrictions when the list is absent. |
| `workout_days_per_week` | Self-reported weekly training cadence (0–7). | New. Lets the AI size weekly volume targets without assuming "3 days a week." |

Anything missing surfaces in `client-ai-context.service.ts`'s
`renderForPrompt` as the literal token `unknown` so the AI prompt
can decide whether to ask before answering.

## Route contracts

Everything below is mounted under `/api`. Tenancy and role gating
are listed alongside the path. For full per-route behavior, follow
the link to the module README.

### Auth, invite, and signup

Module: [`src/auth/`](src/auth/README.md),
[`src/invite-codes/`](src/invite-codes/README.md).

| Method | Path | Auth | Notes |
|---|---|---|---|
| `POST` | `/auth/register` | public | 10 / hour / IP. |
| `POST` | `/auth/login` | public | 10 / minute / IP. |
| `POST` | `/auth/google` | public | Verifies the token's provider before linking. |
| `POST` | `/auth/signup-with-code` | public | 10 / hour / IP. Requires invite code when `COACH_CODE_GATE_ENABLED=true`. |
| `POST` | `/auth/become-coach` | authed | **Hard-gated off by default.** Returns `403 self_service_promotion_disabled` unless `ALLOW_SELF_SERVICE_BECOME_COACH=true`. Canonical promotion is OWNER-only `POST /admin/users/:id/promote`. When the legacy gate is open, requires Supabase password re-auth and writes a `user.role_changed` audit row with `metadata.via=self_service_become_coach`; OWNERs are still refused. |
| `POST` | `/auth/select-role` | authed | Self-service to `student` only. |
| `POST` | `/auth/attach-invite-code` | authed | Atomic invite-code redemption. OWNER refused. |
| `POST` | `/auth/validate-invite-code` | public | 20 / minute / IP. |
| `GET` | `/auth/signup-policy` | public | Reflects `COACH_CODE_GATE_ENABLED`. |
| `POST` | `/auth/forgot-password` | public | Always 200 to prevent enumeration. |
| `GET` | `/auth/me` | authed | Returns the current `User` row. |
| `GET` | `/invite/:code/preview` | public | 30 / minute / IP. JSON. Coach card or `{ valid: false }`. |
| `POST` | `/auth/attach-coach-code` | authed | Older alias of `attach-invite-code`. |
| `GET` | `/coaches/me/invite-link` | coach | Default per-coach link, lazy-created. |
| `POST` | `/coaches/me/invite-link/regenerate` | coach | Rotates the default link. |
| `GET`, `POST`, `DELETE` | `/coach/invite-codes*` | coach | Legacy multi-row codes (`expires_at`, `max_uses`). |

### AI context and chat

Module: [`src/ai/`](src/ai/README.md).

| Method | Path | Auth | Notes |
|---|---|---|---|
| `POST` | `/ai/chat` | authed | 20 / hour / user. `userId` is taken from `req.user`; body cannot influence identity. |
| `GET` | `/ai/context` | authed | Returns the `ClientAIContext` used to build the prompt. |
| `GET` | `/ai/structured-context` | authed | Same shape as `/ai/context`, used by the mobile disclosure screen. |

The fallback responder runs whenever `PERPLEXITY_API_KEY` is unset
or the upstream call fails. Guardrails (calorie floor, macro
contradiction, referral, banned-substance redaction, AI-tell scrub)
run on every reply.

### Messaging

Module: [`src/messaging/`](src/messaging/README.md).

Coach surface:

| Method | Path | Auth | Notes |
|---|---|---|---|
| `GET` | `/coach/clients/:client_id/messages?before=&limit=` | coach | Paginated thread. |
| `POST` | `/coach/clients/:client_id/messages` | coach | 30 / minute / caller. |
| `POST` | `/coach/clients/:client_id/messages/read` | coach | Idempotent. |
| `POST` | `/coach/clients/:client_id/messages/done` | coach | `{ up_to_message_id }`. This client needs no answer. |
| `GET` | `/coach/messages/unread-count` | coach | Unread numbers and `unanswered_by_client`; shape in the module README. |

Client surface:

| Method | Path | Auth | Notes |
|---|---|---|---|
| `GET` | `/messages?before=&limit=` | student | Thread with the assigned coach. |
| `POST` | `/messages` | student | 30 / minute / caller. Requires `coach_id` set. |
| `POST` | `/messages/read` | student | Idempotent. |
| `GET` | `/messages/unread-count` | student | Returns `{ total: 0 }` when no coach is assigned. |

The coach console BFF uses
[`src/v1/`](src/v1/README.md) instead, with `SubscriptionGuard`
mounted on the two write paths.

### Billing

Module: [`src/billing/`](src/billing/README.md).

| Method | Path | Auth | Notes |
|---|---|---|---|
| `POST` | `/v1/webhooks/stripe` | public, signature-verified | HMAC-SHA256 v1, 300s tolerance. Webhook applies emit `billing.subscription_updated` / `_canceled` / `.invoice_paid` / `.invoice_payment_failed` audit rows with `metadata.stripe_event_id`. |
| `GET` | `/v1/coach/me/billing` | coach | Reads `CoachSubscription` for the caller. Coach-console BFF surface (full payload). |
| `POST` | `/v1/coach/me/billing/portal-session` | coach | Creates a Stripe Customer Portal session. With `STRIPE_SECRET_KEY` set, mints a per-coach session via the Stripe SDK. With it unset and `STRIPE_CUSTOMER_PORTAL_LOGIN_URL` pointing at a hosted Stripe portal login link, returns `{ url, fallback: true, coachId }`. Otherwise returns `STRIPE_NOT_CONFIGURED`. **Not** behind `SubscriptionGuard` — `canceled`/`past_due` coaches must reach the portal to update payment. |
| `GET` | `/coach/billing/status` | coach | **Mobile alias** of the BFF billing read. Trimmed payload — subscription summary only. Returns `status='unprovisioned'` when no subscription mirror exists (does not synthesize an `active` response). Shares `BillingService.getCoachBilling` with the BFF surface so the wire contract cannot drift. Shipped in PR #81. |
| `POST` | `/coach/billing/portal-session` | coach | **Mobile alias** of the BFF portal-session route — identical behavior, including the `STRIPE_CUSTOMER_PORTAL_LOGIN_URL` static-link fallback when `STRIPE_SECRET_KEY` is unset. Shipped in PR #81. **Not** behind `SubscriptionGuard` for the same reason as the BFF route. |
| `POST` | `/v1/admin/coaches/:id/start-subscription` | owner | Provisions a new subscription for a coach. Returns `STRIPE_NOT_CONFIGURED` until `STRIPE_SECRET_KEY` is set. |

`SubscriptionGuard` policy matrix:

| Status | Behavior |
|---|---|
| `active`, `trialing` | Allow. |
| `past_due` | Allow within 7 days of `last_payment_failed_at`. Deny when enforce mode is on past 7 days. |
| `canceled`, `paused` | Deny when enforce mode is on. |
| `incomplete`, `unpaid`, unknown | Deny when enforce mode is on. |
| Missing `CoachSubscription` row | Allow (rollout state). |

OWNER bypasses the guard.

### Coach console BFF

Module: [`src/v1/`](src/v1/README.md). Path layout mirrors
`tgp-coach-console/INTEGRATION_NOTES.md`.

| Method | Path | Auth | Notes |
|---|---|---|---|
| `GET` | `/v1/coach/me` | coach or owner | Coach identity, branding, subscription summary. |
| `GET` | `/v1/coach/me/clients` | coach or owner | Console roster (presence, adherence, risk). |
| `GET` | `/v1/coach/me/threads` | coach or owner | Thread list with last-message preview. |
| `GET` | `/v1/coach/me/threads/:clientId` | coach or owner | Thread + draft. |
| `POST` | `/v1/coach/me/threads/:clientId/messages` | coach or owner + subscription gate | 30 / minute. |
| `GET` | `/v1/coach/me/threads/:clientId/draft` | coach or owner | Reads the draft. |
| `POST` | `/v1/coach/me/threads/:clientId/draft` | coach or owner + subscription gate | 120 / minute. Idempotent upsert keyed on `(coach_id, client_id)`. |

OWNER may pass any `coachId`. COACH must act as themselves; passing
a foreign id returns 403.

### Coach mobile surface and admin

Modules: [`src/coach/`](src/coach/README.md),
[`src/admin/`](src/admin/README.md).

| Method | Path | Auth | Notes |
|---|---|---|---|
| `GET` | `/coach/dashboard`, `/coach/clients`, `/coach/clients/:id/timeline`, `/coach/clients/:id/summary`, `/coach/alerts`, `/coach/guidelines/:client_id` | coach or owner | Roster, timeline, alerts, guidelines reads. |
| `GET` | `/coach/my-guidelines` | client (package required) | The signed-in client's guideline from their current coach (text and dates only), or an empty body. |
| `POST` | `/coach/clients/:id/archive`, `/coach/clients/:id/unarchive`, `/coach/guidelines/:client_id` | coach or owner | Roster mutations and guideline upsert. Archive / unarchive write `coach.client_archived` / `coach.client_unarchived` audit rows scoped to the client's `tenant_coach_id`; idempotent re-archive on an already-archived client writes no audit row. |
| `GET` | `/admin/coaches`, `/admin/coaches/:id`, `/admin/users` | owner | OWNER-only inventory. |
| `POST` | `/admin/users/:id/promote` | owner | Role change with lazy `CoachProfile` provisioning. Canonical coach-promotion path; `/auth/become-coach` defers to this when the legacy self-service flag is off. |
| `GET` | `/admin/metrics?since_days=` | owner | Authoritative counters from Postgres. `since_days` clamped to `(0, 365]`, defaults to 30. Stripe-sourced figures come from the webhook mirror; no synthesized money figures. Documented in [`docs/metrics.md`](docs/metrics.md). |
| `GET` | `/admin/audit-log` | owner | Cursor-paginated read over `AuditLog`. Filters: `action`, `target_user_id`, `tenant_coach_id`, `before` (ISO timestamp), `limit` (clamped `[1, 200]`, default 50). |
| `GET` | `/admin/audit/log` | owner | Phase 10 alias on `AuditController`. Identical filter contract; preferred endpoint going forward. See [`src/audit/README.md`](src/audit/README.md). |
| `POST` | `/admin/gdpr/scrub?dry_run=&limit=` | owner | Manual / dry-run trigger for the GDPR PII scrub worker. Same code path as `scripts/gdpr-scrub.ts`. `dry_run=true` reports candidates without writing; `limit` clamps the per-call batch. The audit row is attributed to the calling OWNER (`actor_email_snapshot`); cron-driven runs leave actor null and `actor_role='system'`. Shipped in PR #81. Full operator runbook in [`docs/audit-and-gdpr.md`](docs/audit-and-gdpr.md). |
| `GET` | `/admin/clients/:id/consent` | owner | Read-only consent matrix for one client across every coach they have ever interacted with. Each row is `{coach_id, scope, granted, granted_at, revoked_at, updated_at}`. Backed by `ConsentService.listForClientAdmin`. See "Consent layer (client → coach data access)" below and [`docs/audit-and-gdpr.md`](docs/audit-and-gdpr.md). |
| `GET` | `/coach/alerts?acknowledged=&limit=&before=` | coach or owner | Phase 6B — own-coach red-flag inbox. Cursor on `created_at`. See [`src/coach/README.md`](src/coach/README.md#red-flag-alerts-phase-6b) and [`docs/coach-signals.md`](docs/coach-signals.md). |
| `POST` | `/coach/alerts/:id/acknowledge` | coach | Phase 6B — idempotent ack. Foreign-coach calls 404. |
| `GET` | `/admin/coach-effectiveness` | owner | Phase 6A — latest score per active coach, sorted score DESC. |
| `GET` | `/admin/coach-effectiveness/:coachId` | owner | Phase 6A — `{ latest, history }` for one coach. `?limit=` clamped `[1, 365]`. |
| `GET` | `/admin/coach-alerts?coach_id=&since=&limit=` | owner | Phase 6B — cross-coach red-flag aggregator. |

### Consent layer (client → coach data access)

Clients control which slices of their data their coach can see. The
consent table (`ClientCoachConsent`) holds one row per
`(client_id, coach_id, scope)`. Effective state is derived:
*granted* iff `granted_at IS NOT NULL` and (`revoked_at IS NULL` or
`revoked_at < granted_at`). Both timestamps are kept on the row so the
last transition is recoverable; the canonical history lives in
`AuditLog` under `consent.granted` / `consent.revoked`.

Scope strings are validated in `ConsentService` (not a SQL enum), so
adding a new scope is a code change with no migration. Today's scopes:

- **Fitness**: `fitness.profile`, `fitness.body_metrics`,
  `fitness.workouts`, `fitness.food_macros`, `fitness.habits_progress`
- **Finance**: `finance.summary`, `finance.balances`,
  `finance.transaction_categories`, `finance.transaction_line_items`,
  `finance.reports`

| Method | Path | Auth | Notes |
|---|---|---|---|
| `GET` | `/consent/scopes` | any | Static list of canonical scope strings for the mobile UI to render toggles against. |
| `GET` | `/consent/me?coach_id=` | client | Full per-scope state for one coach (defaults to the caller's primary coach). Always returns one row per known scope; unset scopes are `granted: false`. |
| `POST` | `/consent/grant` | client | Body `{coach_id, scope}`. Idempotent — re-granting an already-granted scope does not double-write the audit log. Writes a `consent.granted` audit row scoped to `tenant_coach_id`. |
| `POST` | `/consent/revoke` | client | Body `{coach_id, scope}`. Idempotent. Writes a `consent.revoked` audit row only when transitioning away from a truly granted state. |
| `GET` | `/consent/check/:client_id/:scope` | coach or owner | Coach-side read: is this caller granted access to `client_id` for `scope`? Owners always get `true`. |
| `GET` | `/admin/clients/:id/consent` | owner | OWNER-only consent matrix across all coaches for one client. |

Coach reads (`/coach/clients/:id/timeline`, `/coach/clients/:id/summary`)
gate per slice: scopes the client has not granted return an empty array
on that slice rather than 403, and the response carries a `consent`
block so the console can render a "client revoked access" affordance.
Owner callers bypass the check entirely (audit log records the access).

### Admin console (Healthie/EHR-style)

The admin console is the OWNER-only operator surface that surfaces a
single screen across both the fitness backend (this repo) and the
finance backend (`tgp-finance-app`). It is **admin-only** by
definition — every route below is class-gated by
`JwtAuthGuard + RolesGuard + @Roles('owner')`, and a coach or student
token gets a clean 403. The console never exposes itself to client
roles, and the federation layer never substitutes synthetic data when
finance is unreachable.

The console's backend surface is split into two cooperating layers:

1. **Federation primitives** under `/api/admin/federation/*`
   (`src/admin/federation/`). These are the canonical cross-product
   reads, keyed on email today and forward-compatible with a durable
   `account_id` join key once the finance backend emits one. Shipped
   in PR #79.
2. **Console aliases** under `/api/admin/{search,coaches/:id/overview,clients/:id,clients/:id/unified,finance/health,integrations/status}`
   (`src/admin/console/`). These are id-keyed verbs the console
   renders against; they translate id → fitness email and delegate to
   the federation layer so the unified payload is identical to the
   federation response. Shipped in PR #80.

Modules: [`src/admin/federation/`](src/admin/federation/README.md),
[`src/admin/console/`](src/admin/console/README.md). For the
**control-room target spec** — KPI cards, ARR/MRR math, cohorts,
retention, universal person search, person profile, support flags,
and the endpoint gap inventory future runtime PRs are graded
against — see
[`docs/admin/control-room-spec.md`](docs/admin/control-room-spec.md).

#### Federation primitives

| Method | Path | Notes |
|---|---|---|
| `GET` | `/admin/federation/search?q=&limit=` | Unified search across fitness Postgres and the finance backend. Hits are merged by lowercased email and carry a `products` array (`["fitness"]`, `["finance"]`, or both). `limit` clamped `[1, 50]`. |
| `GET` | `/admin/federation/clients/lookup?email=` | One-client unified view. Returns `fitness` block (role, coach, archived, 7d activity), `finance` block, and a derived product split. |
| `GET` | `/admin/federation/coaches/lookup?email=` | One-coach unified view. Roster + subscription side by side from each product. |

Every response carries an explicit `finance.status`:
`ok`, `not_found`, `not_configured`, `auth_unconfigured`, `timeout`,
`network_error`, `http_error`, `malformed_response`. `finance.data`
is `null` for every status except `ok`.

Every record-level federation response (and every console-alias record
response) also carries a first-class `entitlements` block summarising
*what the account has access to*: a `bundle` of `none` / `fitness_only`
/ `finance_only` / `performance_os`, an `overall` of
`active` / `past_due` / `canceled` / `suspended` / `inactive` /
`unknown`, and a per-product `{status, reason}` for each of fitness and
finance. A degraded finance call surfaces as `unknown` (never silently
`inactive`) so the console can render "temporarily unavailable" instead
of misleading the operator. See [`docs/entitlements.md`](docs/entitlements.md)
for the full status table, the GDPR-grace-period suspension rule, and
the additive Phase-2 override-table sketch (no migration in Phase 1).

#### Console aliases

| Method | Path | Backed by |
|---|---|---|
| `GET` | `/admin/search?q=&limit=` | `FederationService.unifiedSearch` |
| `GET` | `/admin/coaches/:id/overview` | `AdminConsoleService.getCoachOverview` |
| `GET` | `/admin/clients/:id` | `AdminConsoleService.getClientUnified` |
| `GET` | `/admin/clients/:id/unified` | `AdminConsoleService.getClientUnified` |
| `GET` | `/admin/clients/:id/entitlements` | `AdminConsoleService.getClientEntitlements` — first-class entitlement read (bundle, per-product status). See [`docs/entitlements.md`](docs/entitlements.md). |
| `GET` | `/admin/coaches/:id/entitlements` | `AdminConsoleService.getCoachEntitlements` — same shape, 404 for non-coach roles. |
| `GET` | `/admin/finance/health` | `FinanceFederationService.getHealth` (real probe; status is `ok` / `not_found` (still healthy) / `not_configured` / `auth_unconfigured` / `degraded` with `reason`). |
| `GET` | `/admin/integrations/status` | `FinanceFederationService.getIntegrationsStatus` |

`/admin/finance/health` runs a real probe against the finance backend's
`lookup` endpoint with a deterministic, well-known probe email
(`admin-console-health-probe@trygrowthproject.com`) and reports the
actual outcome. No values are synthesized; missing config short-circuits
the probe and surfaces the missing piece directly.

#### Cross-app finance federation

The finance backend (`tgp-finance-app`) is a separate service. The
join key today is lowercased email; the wire format already carries
an optional `account_id` so a future durable shared identity can
replace email without a wire break. The federation layer:

- **Never falls back to synthetic data.** When finance is
  unreachable, the response carries the underlying status and
  `finance.data: null`. The console renders a degraded-state pill
  from the status; no fake numbers are shown to operators.
- **Times out and retries once** on transient failures (timeout, 5xx,
  network error). 404 maps to `not_found` and is not retried.
- **Authenticates** with a static service-token bearer plus
  `X-Federation-Source: fitness-backend`. The finance backend is
  expected to verify both. When the finance backend later moves to
  short-lived JWTs, the only swap is in
  `FinanceAdminClient.attempt`; the contract types are unaffected.

#### Product usage split

Each unified client / coach payload carries a `products` field with
the per-product blocks alongside a derived split:

- **Fitness block**: role, coach assignment, `archived_at`, and the
  7-day activity counts (logs, workouts, messages) computed from the
  fitness Postgres in this repo. The 7-day window is hard-coded; if a
  follow-up needs 30/90-day history, widen it server-side and do not
  push the date filter to the client.
- **Finance block**: the finance backend's record for the same
  identity, with the `finance.status` envelope above.
- **Product split**: `["fitness"]` if the user is unknown to finance
  but exists in the fitness backend, `["finance"]` for the inverse,
  `["fitness", "finance"]` when both blocks resolve. The split is
  what drives the Healthie-style product-pill UI on the console.

### GDPR account lifecycle

Module: [`src/users/`](src/users/README.md) (lifecycle handlers),
[`docs/audit-and-gdpr.md`](docs/audit-and-gdpr.md) (full operator
runbook).

| Method | Path | Auth | Notes |
|---|---|---|---|
| `POST` | `/users/me/data-export` | authed | Synchronously assembles the caller's data into a `DataExportRequest`. Strict `user_id = req.user.id` scoping. Audited as `user.data_export_requested` / `_fulfilled` / `_failed`. |
| `GET` | `/users/me/data-export/:id` | authed | Fetches the assembled JSON payload. Cross-user reads return 404, not a redaction. |
| `DELETE` | `/users/me/account` | authed | Sets `User.deletion_scheduled_at = now()` and starts the 30-day grace clock. Idempotent within the window. Audited as `user.account_deletion_scheduled`. |
| `POST` | `/users/me/account/cancel-deletion` | authed (deletion-scheduled OK) | Clears `deletion_scheduled_at`. Audited as `user.account_deletion_canceled`. Opt-in via `@AllowDeletionScheduled()`. |
| `GET` | `/users/me/account/deletion-status` | authed (deletion-scheduled OK) | Returns the current state (`active` / `scheduled` / `deleted`). |
| `GET` | `/users/me/account/status` | authed (deletion-scheduled OK) | **Mobile alias** of `deletion-status` — same shape, same service call. Shipped in PR #81 to align with the mobile contract; both routes share `AccountService.getDeletionStatus` so the wire contract cannot drift. |

Once `deletion_scheduled_at` is set, `JwtAuthGuard` rejects every
request from that user with 403 except the two recovery routes
above. Once `deleted_at` is set by the post-grace scrub worker,
every route — including the recovery routes — returns 403; the
account is terminal.

### Trust meta and public trust pages

Module: [`src/system/`](src/system/) (read-only meta),
[`src/public-pages/`](src/public-pages/README.md) (HTML pages).

| Method | Path | Auth | Notes |
|---|---|---|---|
| `GET` | `/api/system/trust-meta` | public | Returns `{ lastSecurityUpdate }` from the `LAST_SECURITY_DEPLOY_AT` env var verbatim. When unset, `lastSecurityUpdate` is `null`; no date is fabricated. |

The unprefixed public trust pages (`/privacy`, `/terms`, `/security`,
`/status`) read from this same source so the date the page renders
matches the JSON.

## Coach Brief (R43)

A once-per-day narrative the TGP platform writes to a coach. Mode-aware
(solo / sub-coach / head-coach), with deterministic fallback when the
Anthropic call is unavailable or fails the voice contract. The full
spec — endpoint contracts, response shape, cron behaviour, AI fallback,
mobile consumption notes, and the 3–5 sentence "we"-voice contract —
lives at [`docs/SPEC_coach_brief.md`](docs/SPEC_coach_brief.md).

## Deployment

The deploy contract lives in
[`docs/deploy-runbook.md`](docs/deploy-runbook.md). The short form:

1. **Tag the commit** intended for deploy.
2. **Set Fly secrets**. Use the variable matrix above. For
   production, push the credentialled subset via the operator
   workflow `Fly Secrets Set (operator)` so values do not sit in an
   operator's terminal history; the workflow reads the
   `production-secrets` environment secrets (an environment secret
   wins over a repository secret of the same name) and writes them
   to Fly. The remaining
   vendor credentials (`DATABASE_URL`, `SUPABASE_*`, `USDA_API_KEY`,
   `PERPLEXITY_API_KEY`, `POSTHOG_KEY`, `POSTHOG_HOST`) are pushed
   from a trusted shell.
3. **Take a DB snapshot** before any deploy that includes a
   migration.
4. **Deploy**: `fly deploy -a <app>`. The `release_command`
   (`bash ./scripts/release.sh`) runs `prisma migrate deploy` first;
   if the DB has not been baselined it falls back to
   `prisma db push --accept-data-loss` only when
   `RELEASE_ALLOW_DB_PUSH=1` is set and the DB has no
   `_prisma_migrations` table.

   The release command invokes the script through **`bash`**, not
   `sh`. Dash (Debian's `/bin/sh`) rejects shell scripts that contain
   any CRLF line endings, aborting the deploy with the cryptic
   `./scripts/release.sh: 25: set: Illegal option -`. `.gitattributes`
   pins `*.sh` to LF endings repo-wide so a Windows commit cannot
   reintroduce CRLF. See `docs/deploy-runbook.md` §7.1 for the failure
   signature, prevention rule, and repair recipe.
5. **Watch the boot log** for the env-validation banner and the
   `port` line.
6. **Run the smoke script** (see below).
7. **Bootstrap OWNERs and flip flags** in the order documented in
   the runbook (OWNER promote, then `COACH_CODE_GATE_ENABLED`, then
   the coach-subscription backfill, then `BILLING_ENFORCEMENT=enforce`).
   The backfill — `npm run backfill:coach-subscriptions` — gives
   every existing coach a `grandfathered` `CoachSubscription` row so
   the flag flip does not lock alumni out of the coach console. The
   guard treats `grandfathered` the same as `active`. The script is
   idempotent; safe to re-run.

`Dockerfile` runs `node dist/main.js` directly. There is no
`start.sh`. CI lives in `.github/workflows/ci.yml` and runs
`npm install`, `prisma generate`, `tsc --noEmit`, build, and
`npm test` on every PR and push to `main`.

### No production migrations

Production never receives a destructive Prisma operation. The deploy
contract is forward-only `prisma migrate deploy`. The
`db push --accept-data-loss` fallback in `scripts/release.sh` is
gated by **two** conditions: `RELEASE_ALLOW_DB_PUSH=1` must be set,
and the target database must have no `_prisma_migrations` table
(i.e. it has never been baselined). Both of those are only true on a
fresh staging shard. On a database that holds real data, the fallback
is unreachable.

Concretely:

- Every recent migration ships **additive** DDL only. The
  `add_audit_log_and_gdpr_lifecycle` migration that backs PR #73 adds
  two nullable columns to `User` (`deletion_scheduled_at`,
  `deleted_at`) and creates `AuditLog` + `DataExportRequest` with
  their indexes; no existing row is mutated, no existing index is
  touched.
- `release_command` in `fly.toml` runs `prisma migrate deploy` before
  traffic flips. A failed migration aborts the deploy.
- Out-of-band SQL is forbidden. Honoring a manual GDPR delete goes
  through `DELETE /api/users/me/account` (which writes the audit
  row), not through hand-edits of `User.deleted_at`.

## README-with-every-PR rule

Every PR must update the corresponding README and module docs in the
same change. The convention is:

- **Module change** → update the module's `README.md` (e.g. a billing
  controller change updates [`src/billing/README.md`](src/billing/README.md)).
- **New env var, new feature flag, or contract-level surface change**
  → also update this root README and `.env.example` so an operator
  reading the root README sees the variable with its tier and owner.
- **Cross-cutting policy change** (deploy steps, smoke-test contract,
  audit posture) → also update `docs/README.md` and the relevant
  runbook under `docs/`.
- **No placeholders** — no `TODO`, `FIXME`, `<value>`, `REPLACE_ME`,
  fake dates, or example secrets. The env-validation pass at boot
  rejects these in hard / prod tiers; the docs follow the same bar.

### Deploy-affecting PRs are a stricter case

If a PR changes how the platform is **deployed**, **configured**, or
**operated**, the operator-facing docs must update in the same PR.
Triggers (full list in [`docs/deploy-runbook.md`](docs/deploy-runbook.md) §10):

- New / removed env var, or a tier change in
  `src/common/env-validation.ts`.
- New feature flag or a default flip on an existing flag.
- New cron / worker / script (e.g. `scripts/gdpr-scrub.ts`).
- Migration that requires a baseline, backfill, or order-sensitive
  rollout.
- Change to the secret-rotation procedure (Stripe, Sentry, Supabase,
  federation token).
- Any change that flips an external dependency (Stripe webhook URL,
  Supabase JWKS, finance backend host, App Store / Play listing).

The minimum surfaces a deploy-affecting PR must touch are this root
README, `.env.example`, the relevant module README, and either
`docs/deploy-runbook.md` or `docs/audit-and-gdpr.md` depending on
which contract changed. The failure mode this rule prevents is a
deploy that boots green and silently breaks an operator workflow the
runbook still describes the old way.

The `route-doc-drift.spec.ts` test (added in PR #78) is the
regression net for the subset of this rule that can be machined: it
asserts that publicly documented endpoint paths still resolve to
controllers that mount them. It is intentionally narrow; the
README-with-every-PR rule covers the rest, and the
deploy-affecting-PR rule above is the stricter cut for the operator
surface.


## Compliance

`<<COMPANY_NAME>>` is working toward SOC 2 Type I certification. The compliance
documentation lives at [`docs/soc2/`](docs/soc2/) and includes:

- **[SOC 2 Overview](docs/soc2/README.md)** — where we are on the journey, trust services
  criteria in scope, and the pre-audit checklist.
- **[Policies](docs/soc2/policies/)** — eight signed policy templates (Information Security,
  Acceptable Use, Access Control, Data Classification, Incident Response, Business
  Continuity, Vendor Management, Change Management).
- **[Controls Matrix](docs/soc2/controls/controls-matrix.md)** — every SOC 2 Trust Services
  Criterion mapped to the implementing code (NestJS guards, audit log, rate limiting, etc.).
- **[Evidence Collection Guide](docs/soc2/controls/evidence-collection.md)** — step-by-step
  instructions for gathering auditor evidence.
- **[Quarterly Review Runbook](docs/soc2/runbook-quarterly-review.md)** — what Bradley runs
  every quarter to maintain the evidence trail.

### Evidence snapshot endpoint

```
GET /api/admin/soc2/evidence-snapshot
Authorization: Bearer <owner-JWT>
```

OWNER-only. Returns a JSON bundle of Fly.io app config, Prisma schema hash,
role-decorated route list, redacted audit log sample (last 100 entries), and
deployment history. Use this for auditor walk-throughs and quarterly snapshots.

See `src/admin/soc2/` for the implementation and `test/soc2-evidence.spec.ts`
for the test suite.

## Open work and merge order

The merged-vs-open layering across the most recent shipped work, so
operators reading this in order know which PR is the source of truth
for each surface:

| PR | Title | State | Surface |
|---|---|---|---|
| #69 | enterprise module READMEs | merged | per-module READMEs |
| #72 | public trust pages | merged | `/privacy`, `/terms`, `/security`, `/status` |
| #73 | audit log + GDPR data-export & soft-delete foundation | merged | `AuditLog`, `DataExportRequest`, `/users/me/data-export*`, `/users/me/account*`, `/admin/audit-log` |
| #74 | PostHog event taxonomy + admin metrics endpoint | merged | `src/analytics/events.ts`, `/admin/metrics` |
| #75 | invite-code contract aligned with mobile QA | merged | `/auth/signup-with-code`, `/auth/attach-invite-code` |
| #76 | live Stripe Customer Portal + start-subscription + webhook idempotency | merged | `/v1/coach/me/billing/portal-session`, `/v1/admin/coaches/:id/start-subscription`, `StripeProcessedEvent` |
| #78 | trust meta + operator-doc `/api` prefix + E2E prereqs + doc-drift regression test | merged | `/api/system/trust-meta`, `LAST_SECURITY_DEPLOY_AT`, `route-doc-drift.spec.ts` |
| #77 | root README + docs index for enterprise vars and structures | merged | this file + `docs/README.md` |
| #79 | cross-product federation for admin console | merged | `/admin/federation/*`, `FINANCE_API_BASE_URL`, `FINANCE_SERVICE_TOKEN`, `FINANCE_FEDERATION_TIMEOUT_MS` |
| #80 | console-friendly alias routes (search / coach overview / client unified / finance health / integrations status) | merged | `/admin/{search,coaches/:id/overview,clients/:id,clients/:id/unified,finance/health,integrations/status}` |
| #81 | hard-gate become-coach + GDPR scrub worker + broader audit + mobile coach billing/account aliases | merged | `ALLOW_SELF_SERVICE_BECOME_COACH`, `GDPR_SCRUB_DRY_RUN`, `GDPR_SCRUB_BATCH_LIMIT`, `/admin/gdpr/scrub`, `/coach/billing/status`, `/coach/billing/portal-session`, `/users/me/account/status`, audit actions `coach.client_archived`/`coach.client_unarchived`/`billing.subscription_updated`/`_canceled`/`.invoice_paid`/`.invoice_payment_failed` |
| Phase 10 | audit logging expansion: 16 new `AuditAction` constants, `AuditController`, kill switch, hooks in auth / coach / ptm / notifications | open | `AUDIT_LOGGING_ENABLED`, `/admin/audit/log`, `src/audit/README.md`, `test/audit-phase10.spec.ts` |

Operator actions for the recently merged work:

- After #79 / #80: set `FINANCE_API_BASE_URL`, `FINANCE_SERVICE_TOKEN`,
  and optionally `FINANCE_FEDERATION_TIMEOUT_MS` in Fly secrets on
  **both** this backend and the finance backend; the token is shared
  and a one-side-only set produces 401s on the federation surface.
  Rotation procedure in [`docs/deploy-runbook.md`](docs/deploy-runbook.md) §7c.
  Until configured, the federation surface returns `not_configured`
  and the console renders the "finance not configured" pill.
- After #76 (already merged): set `STRIPE_SECRET_KEY`,
  `STRIPE_WEBHOOK_SECRET`, and `STRIPE_PRICE_ID_FITNESS` in Fly
  secrets to flip the billing surface from `STRIPE_NOT_CONFIGURED` to
  live.
- After #73 (already merged): no operator action; the migration is
  fully additive and ran at the merge deploy. Honor manual GDPR
  delete requests via `DELETE /api/users/me/account` per
  [`docs/audit-and-gdpr.md`](docs/audit-and-gdpr.md).
- After #78 (already merged): set `LAST_SECURITY_DEPLOY_AT` to the
  ISO-8601 timestamp of the deploy on every production cut that
  ships a security fix. Until set, `/api/system/trust-meta` returns
  `lastSecurityUpdate: null`.
- After #81 (already merged): leave `ALLOW_SELF_SERVICE_BECOME_COACH`
  unset so `/auth/become-coach` stays hard-gated to its
  `403 self_service_promotion_disabled` response — coach promotion
  goes through OWNER-only `/admin/users/:id/promote`. Wire
  `scripts/gdpr-scrub.ts` to a Fly cron / Kubernetes CronJob with
  `GDPR_SCRUB_DRY_RUN=true` initially; watch a few cron runs report
  candidates correctly, then flip the flag off. The mobile coach
  aliases (`/coach/billing/status`, `/coach/billing/portal-session`,
  `/users/me/account/status`) require no operator action — they are
  thin aliases over services already in use.

## Smoke tests

`scripts/smoke.ts`, exposed as `npm run smoke:staging` (and a
production variant). The script is safe to run anonymously against
any environment; every check is either anonymous or asserts an
unauthenticated 401 / 400 shape. It exits non-zero on the first
failure.

What the smoke covers:

- `GET /health` returns 200 with `{ ok: true }`.
- `GET /api/auth/signup-policy` returns the gate state.
- `GET /api/invite/<code>/preview` returns a JSON shape with
  `valid` / `exists`.
- `GET /api/v1/coach/me` returns 401 without a token.
- `POST /api/v1/webhooks/stripe` returns 400 without a Stripe
  signature.
- `GET /join/<code>` HTML landing renders without 5xx.
- `GET /api/ai/context` returns 401 without a token, or the context
  shape when `SMOKE_TOKEN` is set.

### What "live" means

A green smoke is a boot-and-shape signal, not a SaaS end-to-end
signal. Specifically, smoke green means:

- The app booted and the env-validation banner is clean.
- The global guards, the global validation pipe, and the BFF mount
  are all wired.
- The Stripe webhook signature gate is active.
- The invite landing renders.

It does **not** mean a real user can sign up, redeem a coach invite,
exchange a message, generate an AI reply, and complete a Stripe
checkout end-to-end. Those flows require credentialled mobile,
console, and Stripe assets that the smoke script intentionally does
not exercise. The full end-to-end QA pass lives in
[`docs/e2e-qa-runbook.md`](docs/e2e-qa-runbook.md) and is a manual
sweep that runs after smoke.

In short: backend live equals smoke green, not full SaaS E2E green.

## Project layout

```
src/
  admin/         OWNER-only platform admin
                  federation/  cross-product reads (fitness + finance)
                  console/     id-keyed alias routes the admin console renders
                  soc2/        SOC 2 evidence snapshot endpoint
  ai/            GP assistant: context, prompt, guardrails, fallback
  audit/         AuditLog writer + AuditAction constants
  analytics/    PostHog passthrough (no-op when key unset)
  auth/          Supabase-backed auth, JWKS verification, role gating
  billing/       Stripe webhook, mirror, SubscriptionGuard, OWNER + coach billing
  build-week/    7-day Build Week guided experience (catalog + enrolment + funnel)
  check-ins/     Daily and weekly check-ins
  coach/         Coach mobile surface (roster, timeline, alerts, guidelines)
  common/        Shared decorators, guards, env validation
  community/     Leaderboard and wins
  diagnostic/    40-point diagnostic + AI roadmap: switched off, not mounted (TGP Finance product; see docs/diagnostic.md)
  fasting/       Fasting windows
  filters/       Global exception filters
  food/          Food DB (local + USDA + OpenFoodFacts)
  habits/        Habit tracker and logs
  health/        Liveness probe (GET /health)
  invite-codes/  Per-coach invite codes (default link + legacy multi-row)
  invite-landing/ HTML landing for /join/:code and /invite/:code
  lessons/       Coach-authored lesson content
  log/           Logged food entries
  meal-plans/    Coach-authored meal plans
  messaging/     Coach + client messaging, Realtime ping, read markers
  notifications/ User push-notification preferences
  nudges/        Coach-authored nudges
  prep-guide/    Recipes to cook ahead and their foods, one row a food: teaspoons, tablespoons and cups are added together
  profile/       User profile, macro math
  ptm/           Predictive Tracking Model: signal collection, scoring, recompute
  public-pages/  /download/*, /signup, /privacy, /terms, /security, /status
  recipes/       Recipe library
  supabase/      Supabase Realtime helper
  system/        Trust meta read (LAST_SECURITY_DEPLOY_AT)
  users/         User self-service + GDPR account lifecycle
  v1/            Coach console BFF (subscription-gated)
  water/         Water intake
  weight/        Weight logs
  workout/       Routines and sessions
prisma/          Schema, migrations, seed
scripts/         release.sh, bootstrap-owners.ts, env-secret printer, smoke
docs/            Operator runbooks and reading-order index
```

Each major module has its own README. Start with
[`docs/README.md`](docs/README.md) for the index and the suggested
reading order.

## Scripts

| Command | What it does |
|---|---|
| `npm run start:dev` | Watch-mode Nest dev server. |
| `npm run build` | Compile TypeScript into `dist/`. |
| `npm run start:prod` | Run the compiled server (`node dist/main`). |
| `npm run lint` | Run ESLint over `src/`. |
| `npm test` | Run the Jest test suite. |
| `npm run smoke:staging` | Anonymous smoke check against the staging API. |
| `npm run smoke:prod` | Anonymous smoke check against production. |
| `npm run backfill:coach-subscriptions` | One-time backfill that gives every existing coach a `CoachSubscription` row with status `grandfathered` so flipping `BILLING_ENFORCEMENT=enforce` does not lock alumni out of the coach console. Idempotent. Run before the flag flip. Logs scanned / backfilled / already-had counts. |

## Test

```bash
npm test
```

CI runs the same suite plus `tsc --noEmit` on every PR.

## Health check

`GET /health` returns `{ ok: true, uptime, timestamp }` and is
unauthenticated. It is the Fly liveness probe and is safe to call
from anywhere.

## Production observability

Structured JSON logging, request tracing, Prometheus metrics, deep health
checks, and CPU profiling are owned by [`src/observability/`](src/observability/README.md).

### Quick reference

| What | Where |
|---|---|
| Structured log shape | Every request emits a JSON line with `timestamp`, `level`, `request_id`, `user_id`, `method`, `path`, `status`, `latency_ms` |
| Request tracing | `RequestIdMiddleware` adds `X-Request-ID` to every request and response |
| Metrics scrape | `GET /metrics` — Prometheus text format, no auth required |
| Deep health check | `GET /health/deep` — checks DB + Redis connectivity, no auth required |
| CPU profiler | `GET /debug/profile` — OWNER role + `PROFILE_ENABLED=on` required |
| Sentry wiring | `src/instrument.ts` (imported first in `main.ts`) — gated by `SENTRY_DSN` |

### Key env vars

| Variable | Default | Purpose |
|---|---|---|
| `LOG_LEVEL` | `log` | Minimum log severity |
| `LOG_FORMAT` | `json` | `json` or `pretty` |
| `METRICS_ENABLED` | `on` | Enable `/metrics` endpoint |
| `SENTRY_DSN` | _(unset)_ | Sentry project DSN — Sentry is a no-op when unset |
| `SENTRY_TRACES_SAMPLE_RATE` | `0.1` | Transaction sampling rate (0.0–1.0) |
| `PROFILE_ENABLED` | `off` | Enable `/debug/profile` CPU profiler |

See [`src/observability/README.md`](src/observability/README.md) for the full
doctrine, log shape specification, Prometheus metric names and label schemas,
Sentry PII-stripping rules, health check response shapes, and future work
(log shipping, Grafana Cloud, OpenTelemetry).

## API documentation

The API publishes an OpenAPI 3.1 spec generated from controllers and
DTOs via `@nestjs/swagger`. Two endpoints are mounted, and **both are
gated** so production stays opt-in:

| Path         | Purpose                                              |
| ------------ | ---------------------------------------------------- |
| `/docs`      | Interactive Swagger UI (Try-it-out, schema browser). |
| `/docs-json` | Raw OpenAPI 3.1 JSON, for SDK generators / diffing.  |

**Gating.** Docs are enabled when `NODE_ENV !== 'production'`, OR when
`ENABLE_API_DOCS=true` is set explicitly. To turn docs on in prod:

```bash
fly secrets set ENABLE_API_DOCS=true
```

In dev, just hit `http://localhost:3000/docs` after `npm run start:dev`.
Note: these paths are mounted **outside** the global `/api` prefix.

**Auto-generated artifact.** A snapshot of the spec lives at
[`docs/openapi.json`](docs/openapi.json). Regenerate it with:

```bash
npm run openapi:export
```

CI can use this to publish the spec to a partner portal or to diff for
breaking changes between PRs.

**Annotation convention.** Auth, user-account, and health endpoints are
fully annotated with `@ApiOperation`, `@ApiResponse`, and DTO-level
`@ApiProperty`. Every other controller carries an `@ApiTags(...)` so
endpoints group correctly in Swagger UI. **All new endpoints must add
`@ApiOperation` + `@ApiResponse`** — see
[`docs/api-conventions.md`](docs/api-conventions.md) for the rule and
the reference example.

## Sprint A — Audit fixes

GPT-5.5 client + coach audits ran against the post-Sprint-A merge
and scored TGP at 71/100 on each side with verdict DO NOT SHIP. This
section lists the backend fixes that landed on
`feat/sprint-a-audit-fixes` to clear those audits before the next
TestFlight push. Each item cites the audit ID it resolves.

- **Coach #6 — Federation inbound bearer compare is constant time.**
  `src/admin/federation/federation-inbound.service.ts` now wraps
  `crypto.timingSafeEqual` in a `constantTimeEqual` helper with a
  length-equality precheck (timingSafeEqual throws on length
  mismatch otherwise). The Step-2 bearer compare on the inbound PTM
  signal endpoint goes through the helper. The configured token is
  high-entropy so practical timing exploitation is hard, but a
  service-to-service auth path should not ship a non-constant-time
  compare on a long-lived secret.
- **H-2 — Federation env-var naming canonicalised.**
  `FINANCE_SERVICE_TOKEN` is the canonical name on both backends.
  The legacy `FEDERATION_SERVICE_TOKEN` alias has been removed from
  `src/admin/federation/README.md` and `.env.example` carries an
  explicit "same name on both backends" note plus the audit-ID
  pointer for ops engineers reading old runbooks.

Tests added: 5 new assertions in `test/federation-inbound-constant-time.spec.ts`,
all pass. Suite total post-audit-fix: 1060 tests, 0 failing.
Typecheck: clean.

### Items deferred to a follow-up

- The audit's **Coach #5** (finance backend coach client list is
  unpaginated), **Coach #7** (`coach_promotion_audits` retention),
  and **Coach #15** (sparse finance admin endpoints) live on the
  finance repo and are being handled by a parallel agent.

## Sprint B — Coach toolset and holistic insights

Sprint B closes the toolset gap flagged in the GPT-5.5 audit (peer-rec
score 2/10 for the fitness coach toolset) by shipping five additive
backend features. Mobile and finance counterparts ship as Sprint B-2
and Sprint B-3 in their own repos.

### Workout Builder + Exercise Library

`src/exercise-library/` serves our own exercise list: 392 rows in rank
order (calisthenics, compound lifts, single muscles, cardio, mobility)
in `exercise-list.data.ts`. It is the only list. Search, the automatic
builders and the weekly set counts all read it, and none of them needs
an outside service.

`src/workout-builder/` adds three Prisma models — `WorkoutPlan`,
`WorkoutPlanExercise`, `ClientWorkoutAssignment` — and CRUD + assign
+ complete endpoints under `/workout-plans` and `/assignments`. The
client side gets `GET /assignments/me` and `GET /assignments/:id`
to render today's prescribed workout.

### Macro setter (`/coach/clients/:id/macros`)

`src/macros/` adds a `MacroTarget` Prisma model and a service with a
Mifflin-St Jeor TDEE preset calculator (`computePreset`). The "current"
target for a client is the most recent row whose `effective_from <=
now`; history is preserved.

C06: `src/macros/macro-calculator.ts` is the single macro calculator used by
`PUT /profile`, the coach preset and onboarding complete (floors 1,500 male,
1,200 female, 1,500 prefer not to say; prefer not to say uses the male
equation; protein 1 g/lb goal weight capped at 35% of calories; no default
inputs). `GET /me/macros/current` falls back to the
profile targets with `source: "profile"`. `PUT /profile` accepts the legacy
mobile field names (`dob`, `current_weight`, `primary_goal`, `fitness_level`,
`*_target`, ...). Full mapping: [docs/profile-contract.md](docs/profile-contract.md).

### Consultation onboarding (C05 / C07)

`src/onboarding/`: `PUT /me/onboarding/consultation` (versioned, append-only
answer revisions), `GET /me/onboarding`, `POST /me/onboarding/complete`
(idempotent; 409 codes `not_attached`, `consultation_incomplete`,
`consent_missing`, `clinic_not_configured`, `completion_in_progress`), and the
coach read `GET /coach/clients/:clientId/consultation`. Completion writes the
initial `MacroTarget`, picks one of three programs with a pure rule table,
assigns a client clone through `assignProgramToClient`, joins the coach's
partner-wide and per-program community cohorts, and flags the coach on any
screening yes. Programs are seeded by `scripts/seed-clinic-programs.ts` from
`seed/clinic-programs.v1.json` (draft; production seeding needs owner
approval). Full shapes: [docs/consultation-onboarding.md](docs/consultation-onboarding.md).

### Real meal plans

`src/real-meal-plans/` adds reusable `MealTemplate` rows, a
`DailyMealPlan` (slots × meal templates), and a per-client
`DailyMealPlanAssignment` over a date range. Coach surface lives under
`/coach/meal-templates` and `/coach/daily-meal-plans`. Client surface
is `GET /me/meal-plan/today`.

`POST /coach/daily-meal-plans/:id/assignments/:assignmentId/end` with
`{ ends_on: "YYYY-MM-DD" }` (204) sets the client's last day on the plan.
It never extends one, and an end before the start removes it. Only the
plan's coach can end it, for a client who is still theirs. A plan its
coach archives leaves that coach's clients' `GET /me/meal-plan/today`.

### Bulk client invite

Two additive routes on `InviteCodesController`:

- `POST /coach/invite-codes/bulk` — generates one single-use 14-day
  code per row, deduplicates by lower-cased email, returns
  `{total, created[], rejected[]}`. Throttled to 5/min.
- `POST /coach/invite-codes/bulk/parse` — pure paste-area parser
  used by the mobile preview UI.

### Holistic Insights engine v1 (`/insights/holistic`)

`src/insights/` replaces the four hardcoded if-statements that drew the
"screenshot risk" comment in the audit. Pulls fitness data from
Postgres and finance data from the federation surface, buckets weekly,
runs a Pearson correlation per fitness/finance pair, and surfaces
insights only when `|r| >= 0.30` AND at least 4 weeks of overlapping
data. When the threshold is missed, returns an honest empty-state
note rather than fabricating. Cached 24h per user via the
`HolisticInsightCache` table; finance unreachable returns
`status='finance_unavailable'` with paused copy.

### Migrations

- `prisma/migrations/20260508000000_add_workout_builder/` — adds
  `WorkoutPlanType` enum + 3 workout-builder tables.
- `prisma/migrations/20260509000000_add_sprint_b_macros_meals_insights/`
  — adds 6 tables (MacroTarget, MealTemplate, DailyMealPlan,
  DailyMealPlanSlot, DailyMealPlanAssignment, HolisticInsightCache).

Both are reversible (drop tables in reverse order).

### Required env vars

- `EXERCISEDB_API_KEY` — optional; used only to read the name of an old
  outside exercise id in a saved workout. Search never needs it. See
  `.env.example` for the full set.

## Video library v1 — exercise catalog + Mux

`src/exercise-catalog/` and `src/video/` ship the platform's own
exercise catalog with Mux-hosted demo videos. This lives alongside the
existing `src/exercise-library/` list:

- `/exercises/*` — our own exercise list, in code. Wide. Used by the
  workout builder to pick exercises. `GET /exercises/:id` carries the
  link to our own clip of a row when there is one
  ([docs/exercise-clips.md](docs/exercise-clips.md)).
- `/exercise-catalog/*` — canonical, owner-curated catalog. Smaller,
  but each row can carry a Mux HLS playback URL.

We did NOT add a Wger adapter. The original brief mentioned Wger, but
the repo already has its own exercise list (see Sprint B above) and the
mobile app speaks to a
brand-new contract (`/exercise-catalog/*`) anyway. Adding Wger on top
would be a third overlapping source for the same shape of data with
no caller. If a coach surface ever wants the much wider Wger inventory
we can wire an adapter behind the same controllers — the
`ExerciseCatalogItem` model is intentionally provider-agnostic.

### Endpoints

| Method | Route                                          | Auth        | Behavior |
|--------|------------------------------------------------|-------------|----------|
| GET    | `/exercise-catalog`                            | JWT         | List with `q`, `category`, `primaryMuscle`, `equipment`, `limit`, `cursor`. Returns `{ items, nextCursor, total }`. |
| GET    | `/exercise-catalog/:idOrSlug`                  | JWT         | Detail. Returns `playbackUrl` (signed/public HLS, else the link to our own clip) or `null` if there is neither. |
| POST   | `/admin/exercise-catalog`                      | OWNER       | Create a new catalog row (slug + metadata only — videos attached separately). |
| POST   | `/admin/exercise-catalog/:idOrSlug/video/upload` | OWNER     | Mints a Mux Direct Upload URL. Requires Mux configured — 503 with `{ error: 'mux_disabled', action }` otherwise. |
| PUT    | `/admin/exercise-catalog/:idOrSlug/video`      | OWNER       | Attach an existing Mux asset id. Verifies the asset on Mux before persisting. |
| DELETE | `/admin/exercise-catalog/:idOrSlug/video`      | OWNER       | Clear all Mux state from a row (does NOT delete the asset on Mux). |
| POST   | `/v1/webhooks/mux`                             | HMAC        | Mux event receiver. Verifies `Mux-Signature` against `MUX_WEBHOOK_SECRET`. Handles `video.asset.ready`, `video.asset.errored`, `video.upload.asset_created`. |

The list + detail reads tolerate Mux being unconfigured: every row's
`playbackUrl` is our own clip or `null` until an owner attaches an asset. The
owner-only attach + upload routes fail loud with 503 — no fake
playback URLs, ever.

### Video state machine on `ExerciseCatalogItem`

```
none  →  uploading  →  processing  →  ready
                              ↘
                               errored
```

- `none` — no Mux asset attached. `mux_*` columns are null.
- `uploading` — direct-upload URL minted; client is uploading.
- `processing` — asset created on Mux; transcoding in flight.
- `ready` — webhook `video.asset.ready` landed; `mux_playback_id`
  is usable. `/exercise-catalog/:idOrSlug` mints `playbackUrl` here.
- `errored` — `video.asset.errored` arrived; `mux_error_message`
  carries the upstream reason. Treated identically to `none` for
  playback.

### Required env vars

- `MUX_TOKEN_ID`, `MUX_TOKEN_SECRET` — Required for owner upload +
  attach + webhook (the webhook handler doesn't fetch from Mux but the
  attach path does). Missing → 503 `mux_disabled` on those routes only.
- `MUX_WEBHOOK_SECRET` — Required for Mux to deliver `ready` /
  `errored` events. Missing → webhook 400's every request.
- `MUX_SIGNING_KEY_ID`, `MUX_SIGNING_KEY_PRIVATE` — Optional. Only
  required when a catalog row's playback policy is `signed`. v1 defaults
  to `public`.

See `.env.example` for the canonical block.

### Seed

`npm run seed:exercise-catalog` upserts one catalog row for each row of
our exercise list (392), read through
`src/exercise-library/seed-catalog.ts`. The seed only manages metadata; Mux
state on rows that already have a video is never overwritten.

### Workout builder enrichment

`GET /assignments/me` and `GET /assignments/:id` now enrich each plan
exercise row with `playbackUrl` and `catalog` (full
`ExerciseCatalogItem` DTO) when the row's `exercise_external_id`
resolves to an internal catalog row. Legacy ExerciseDB ids pass
through unchanged (`playbackUrl: null`, `catalog: null`).

### Mobile contract (companion PR — `growth-project-mobile #140`)

This PR is the backend half of mobile `feat/video-library-v1-mobile`.
The mobile types in `src/types/exerciseCatalog.ts` and the API client
in `src/api/exerciseCatalog.ts` were used as the contract source —
endpoint paths, query keys, response field names, and the
`mux_disabled` error shape are matched verbatim. The mobile PR
documents itself as **DO NOT MERGE** pending this PR; once this lands
both can ship in lockstep.

## Team Mode v1

Pro and Enterprise coaches can run a multi-coach team out of one
account. ADR-0001 §10 resolutions (locked 2026-05-10):

- Q1 — Pro: each staff seat is a paid Stripe quantity line (one
  `subscription_item` per sub-coach). Enterprise: included unlimited.
  Growth: feature blocked at the controller with a structured upsell
  envelope.
- Q2 — A sub-coach may be assigned under up to 2 head coaches at
  once. Cap enforced by service-layer guard + DB trigger.
- Q3 — Removal auto-reassigns the sub-coach's clients to the
  initiating head coach in a single transaction, with one
  `client_reassigned` audit event per reassigned client and one
  `sub_coach_removed` summary event. Stripe failure does not roll
  back the local archive.
- Q4 — Audit log is a curated 15-event_kind ledger
  (`session_held`, `message_sent`, `plan_assigned`, `checkin_logged`,
  `macro_target_set`, `meal_plan_assigned`, `workout_assigned`,
  `client_progress_logged`, `sub_coach_assigned`, `sub_coach_removed`,
  `client_reassigned`, `invite_sent_by_sub_coach`, `tier_changed`,
  `staff_seat_added`, `staff_seat_removed`). Not a CRUD firehose.
  Invalid `event_kind` query params return 400 (BadRequest), not
  403, with `{ kind: 'invalid_event_kind', allowed: [...] }`.
- Q5 — Sub-coaches may issue client invites directly. The invite-
  codes service auto-detects sub-coach context via a
  `TeamSubCoachAssignment` lookup and stamps `coach_id = head coach`,
  `invited_by_user_id = sub-coach`. A matching
  `invite_sent_by_sub_coach` audit event is written best-effort.
- Q6 — Pro and Enterprise allowed; Growth and unknown tiers blocked
  with the same envelope from both controller and service (defence
  in depth).

Endpoints (all under `JwtAuthGuard + CoachGuard`):

- `POST   /team/sub-coaches`              assign
- `GET    /team/sub-coaches`              list active
- `DELETE /team/sub-coaches/:subCoachId`  remove + reassign
- `GET    /team/audit-events`             paginated curated feed

Migration: `prisma/migrations/20260510000000_add_team_mode/`. Adds
`TeamSubCoachAssignment`, `TeamAuditEvent`, the `TeamAuditEventKind`
enum, and `InviteCode.invited_by_user_id`. Additive only; reversible
by dropping in reverse order (documented in the migration header).

Required env vars: `STRIPE_PRICE_GROWTH`, `STRIPE_PRICE_PRO`,
`STRIPE_PRICE_ENTERPRISE`, `STRIPE_PRICE_STAFF_SEAT`. See
`.env.example` for the full block. Preview deploys without Stripe
credentials still create assignment rows and audit events locally;
the outbound Stripe call is skipped with a logged warning.

See `docs/architecture/adr-0001-team-mode-foundation.md` for the
full ADR including §10a resolutions and the permission matrix, and
`CHANGELOG.md` for the v1 ship notes.

## AI Gateway (foundation)

Tenant-safe gateway between feature modules and external LLM providers.
Merged 2026-05-10 in PR #140 (squash `acbec56b`). All future AI
inference paths (coach-message drafting, meal-plan AI, holistic-insights
narrative, bloodwork trend summaries) must route through this module —
direct provider SDK calls in feature code are no longer permitted.

Posture:

- **Fail-closed by default**. With `AI_GATEWAY_ENABLED` unset or
  `false`, the gateway returns a stub envelope. No outbound provider
  traffic. Every feature module sees the same shape whether AI is on
  or off, so a tier rollout is a config flip rather than a code path.
- **Per-request audit**. `AiRequestAudit` records request id,
  capability (e.g. `chat.client_coach`, `draft.coach_message`),
  requester id and role, subject and tenant ids, provider routed
  to, model id, redaction summary, token estimates, prompt and
  response hashes (not bodies), and approval status. Safe to retain
  long-term; no PII accumulates.
- **Human-approval gate for consequential outputs**. `AiActionDraft`
  rows land as `pending` for capabilities flagged as
  approval-required (drafted coach messages, meal-plan adjustments,
  flag escalations). An authorized human (coach or owner) must
  approve before downstream action. The service guards against
  self-approval (`decided_by_id != requester_id`).
- **Redaction layer**. Inbound text is run through the redactor
  before it reaches a provider; the gateway records a counts-only
  summary (`{ email: n, phone: n, ssn: n, ... }`) on every audit
  row so reviewers can verify what the model actually saw.

See `src/ai/gateway/` for the module, `docs/ai-gateway.md` for the
operator runbook, and the `AiRequestAudit` and `AiActionDraft` models
in `prisma/schema.prisma` for the storage shape.

## Bloodwork Rails

Client-entered bloodwork panels with coach review. Merged 2026-05-10
in PR #141 (squash `02e1541e`). v1 is manual entry only — no EHR
import, no OCR, no lab integration, and no LLM inference path today.

What ships:

- **`BloodworkPanel`**, **`BloodworkResult`**, **`BloodworkAttachment`**
  Prisma models. Tenancy is the `(client_id, coach_id)` pair on the
  panel; `coach_id` is nullable because a client can submit labs
  before they have a coach assigned.
- **Review state machine** on the panel:
  `draft -> submitted -> needs_info | reviewed | flagged | hidden`.
  Coach approval is blocked when attachment `scan_status` is not
  `clean` or panel `validation_status` is `errors`.
- **AI-actor guard**. AI / non-human callers cannot mutate
  authoritative state. The bloodwork module rejects mutation by
  `actorRole === 'ai'` at the service boundary regardless of consent.
- **Consent scopes** wired into `ConsentService`:
  - `health.bloodwork` — storage scope (gates write paths).
  - `health.bloodwork_ai` — captured as `ai_processing_allowed` on
    the panel at submit time. The AI gateway must re-check live
    consent per request rather than trusting the snapshot.
- **KMS-aware columns**. `encryption_key_ref` and `kms_key_version`
  are metadata pointers only. v1 stores values in plaintext;
  production deploys must set `BLOODWORK_KMS_KEY_REF` and migrate
  sensitive columns to column-level encryption before storing real
  labs.
- **Daily stale-marker cron** marks panels as `is_stale` after
  `BLOODWORK_STALE_AFTER_DAYS`; reviewed panels are preserved.

When the trend-summary feature ships in v2, it must route through
`src/ai/gateway/AiGatewayService` per the gateway doctrine above —
direct provider calls in the bloodwork module are prohibited. See
`docs/bloodwork.md` for the full v1 surface area, the real-vs-stub
matrix, and the mobile contract.

## Admin Console (docs canonicalised)

PR #130 (merged 2026-05-10 as squash `fdf88bd5`) reconciled the
earlier draft admin-console specs (PR #127 admin-web-dashboard, PR
#128 control-room-spec) into a single canonical source. The
specification now lives under `docs/admin/` and is the authoritative
reference for the future `tgp-admin-web` app. Highlights:

- `docs/admin/control-room-spec.md` — operator surface specification,
  byte-identical to PR #128's source.
- `docs/admin/pr-sequence.md` — supersedes the stale #117 through
  #126 admin PR map; reserves `TBD-admin-A` through `TBD-admin-O`
  placeholder slots for the implementation tranche.
- `docs/admin/rbac-matrix.md`, `docs/admin/capability-matrix.md`,
  `docs/admin/coaches-surface.md`, `docs/admin/future-endpoints.md`,
  `docs/admin/overview.md` — composed from PR #127's section
  structure with the upgrades noted in the PR body.

The implementation app does not exist yet; this PR locks the spec
so future implementation PRs reference a stable target.

## House rules

`docs/HOUSE_RULES.md` is the canonical doctrine for code, copy, and
commit discipline on this repository. Every PR must comply.
Highlights — see the file for the authoritative version:

- No emoji and no exclamation points anywhere — code, comments,
  copy, commit messages, PR bodies, log lines, error strings.
- Strict TypeScript posture. No `any`, no `@ts-ignore`. Lint must
  pass (`no-empty` is `error` with `allowEmptyCatch: false`).
- Forbidden token list with explicit carve-outs (notably `finance`
  is permitted because it names the cross-pillar product domain).
- HTTP status semantics — pick the code that describes what is
  actually wrong (400 for malformed input, 403 for permission
  gates, 404 for tenancy boundary, 409 for invariant violations).
- Migrations are additive only. No `DROP TABLE`, no `DROP COLUMN`,
  no destructive `ALTER COLUMN` against tables with rows in prod.
- Migration directory names are `YYYYMMDDHHMMSS_short_slug` and
  must be monotonic above `main` HEAD.
- Per-route `@UseGuards(JwtAuthGuard, CoachGuard)` on every
  coach-only surface, matching the pattern enforced in PR #188's
  Sprint B v2.1 fix sprint.

## Canonical migration sequence on `main` HEAD (2026-05-10)

The migrations listed below are the ones that landed in the
2026-05-07 through 2026-05-11 window. Earlier migrations are
documented inline in their own ship notes.

| Timestamp | Slug | Source PR |
|-----------|------|-----------|
| `20260507000000` | `add_notification_center` | Phase 9 |
| `20260508000000` | `add_workout_builder` | Sprint B v2 (#188) |
| `20260509000000` | `add_sprint_b_macros_meals_insights` | Sprint B v2 (#188) |
| `20260509120000` | `coach_practice_type_stage3` | Stage 3 federation |
| `20260510000000` | `add_ai_gateway_audit_and_drafts` | AI Gateway (#140) |
| `20260510000000` | `add_team_mode` | Team Mode v1 (#118) |
| `20260511000000` | `add_bloodwork` | Bloodwork Rails (#141) |

Note: the two `20260510000000` directories share a numeric prefix
because PR #140 and PR #118 landed on the same day. Prisma keys on
the full directory name, so both apply correctly; tooling that
sorts by prefix alone should be aware. Future migrations must pick
a fresh monotonic slot.

## Operator Fill-Ins Required

Operator-action checklist for the TestFlight / production launch. This is the subset of the [Variable matrix](#variable-matrix) that an operator must set by hand before traffic flips. Existing dev defaults / `.env.example` placeholders are NOT operator-actionable; they live in the matrix above. All `Used in` references were verified by grep against `main` HEAD on 2026-05-12.

### TestFlight-blocking secrets (must be set on Fly app `backend-spring-lake-3890`)

| Variable | Used in (file:line) | Where to set | How to generate / source |
|---|---|---|---|
| `KMS_MASTER_KEY` | `src/common/kms/kms.service.ts:165` | Fly secret (app: `backend-spring-lake-3890`) | `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` — 32-byte base64. Rotate via `KMS_KEY_ALIAS` + `KMS_KEY_VERSION`. |
| `STRIPE_PRICE_GROWTH` | `src/team-mode/tier-resolver.service.ts:60` | Fly secret (app: `backend-spring-lake-3890`) | Stripe dashboard → Products → Growth tier → copy price ID `price_XXX`. |
| `STRIPE_PRICE_PRO` | `src/team-mode/tier-resolver.service.ts:61` | Fly secret (app: `backend-spring-lake-3890`) | Stripe dashboard → Products → Pro tier → copy price ID. |
| `STRIPE_PRICE_ENTERPRISE` | `src/team-mode/tier-resolver.service.ts:62` | Fly secret (app: `backend-spring-lake-3890`) | Stripe dashboard → Products → Enterprise tier → copy price ID. |
| `STRIPE_PRICE_STAFF_SEAT` | `src/team-mode/team-mode.service.ts:131` | Fly secret (app: `backend-spring-lake-3890`) | Stripe dashboard → Products → per-seat staff add-on → copy price ID. |
| `STRIPE_PRICE_ID_FITNESS` | `src/billing/owner-billing.controller.ts:102` | Fly secret (app: `backend-spring-lake-3890`) | Stripe dashboard → Products → legacy fitness solo tier → copy price ID. |
| `STRIPE_SECRET_KEY` | `src/billing/stripe-api.service.ts:86` | `production-secrets` GitHub environment secret; the operator's **Fly Secrets Set (operator)** run copies it to Fly | The live secret key with **Full access**, made as `docs/stripe-setup.md` section 3 ("Make the live secret key") says. Never typed on a command line. |
| `STRIPE_WEBHOOK_SECRET` | `src/billing/stripe-webhook.controller.ts:53` | `production-secrets` GitHub environment secret; the operator's **Fly Secrets Set (operator)** run copies it to Fly | Signing secret of Stripe event destination 1 (Your account), as `docs/stripe-setup.md` section 3 says (the destination itself: section 2.2). Never typed on a command line. |
| `FINANCE_API_BASE_URL` | `src/insights/finance-insights.client.ts:38` | Fly secret (app: `backend-spring-lake-3890`) | Fly URL of the finance app: `https://tgp-finance-api.fly.dev`. |
| `FINANCE_SERVICE_TOKEN` | `src/insights/finance-insights.client.ts:39` | Fly secret (app: `backend-spring-lake-3890`) | 256-bit random hex: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. Must match `FEDERATION_SERVICE_TOKEN` byte-for-byte on the finance Fly app. |
| `DATABASE_URL` | `src/prisma.service.ts:9` | Fly secret (app: `backend-spring-lake-3890`) | Supabase dashboard → Settings → Database → Connection pooler (session mode, port 5432). Append `?connection_limit=10&pool_timeout=10`. |
| `SUPABASE_URL` | `src/supabase/supabase.service.ts:11` | Fly secret (app: `backend-spring-lake-3890`) | Supabase dashboard → Settings → API → Project URL. |
| `SUPABASE_SERVICE_ROLE_KEY` | `src/supabase/supabase.service.ts:12` | Fly secret (app: `backend-spring-lake-3890`) | Supabase dashboard → Settings → API → `service_role` key. Secret — never ship to clients. |
| `SUPABASE_ANON_KEY` | `src/auth/auth.service.ts:74` | Fly secret (app: `backend-spring-lake-3890`) | Supabase dashboard → Settings → API → `anon` public key. |
| `SUPABASE_REDIRECT_URL` | `src/auth/auth.service.ts:81` | Fly secret (app: `backend-spring-lake-3890`) | Deep-link target for email confirm (e.g. `tgp://verified`). Must also be allow-listed in Supabase Auth → URL Configuration. |
| `CORS_ORIGINS` | `src/main.ts:57` | Fly secret (app: `backend-spring-lake-3890`) | Comma-separated list of allowed origins. Wildcard `*` is rejected at boot. |
| `APP_URL` | `src/scheduling/google-oauth/google-oauth.controller.ts:129` | Fly secret (app: `backend-spring-lake-3890`) | Public host of the backend, e.g. `https://backend-spring-lake-3890.fly.dev`. |
| `APPLE_AUDIENCES` | `src/auth/apple-verifier.service.ts:51` | Fly secret (app: `backend-spring-lake-3890`) | Comma-separated list of Apple bundle IDs allowed to present Sign-in-with-Apple tokens. Must include `com.growthproject.app`. |

### Production secrets (already set; verify before launch)

These are required in production and are already populated as Fly secrets per prior deploys. Re-verify against the Fly dashboard, do not introspect from the repo.

| Variable | Used in (file:line) | Where to set | How to generate / source |
|---|---|---|---|
| `ANTHROPIC_API_KEY` | `src/ai/gateway/ai-gateway.config.ts:105` | Fly secret (app: `backend-spring-lake-3890`) | console.anthropic.com → API Keys. VERIFY in Fly dashboard. |
| `OPENAI_API_KEY` | `src/ai/gateway/ai-gateway.config.ts:104` | Fly secret (app: `backend-spring-lake-3890`) | platform.openai.com → API Keys. VERIFY in Fly dashboard. |
| `PERPLEXITY_API_KEY` | `src/first-win/first-win.service.ts:39` | Fly secret (app: `backend-spring-lake-3890`) | perplexity.ai → API. VERIFY in Fly dashboard. |
| `USDA_API_KEY` | `src/food/food.service.ts:273` | Fly secret (app: `backend-spring-lake-3890`) | api.data.gov → sign up → request USDA FoodData Central key. VERIFY in Fly dashboard. |
| `SENTRY_DSN` | `src/instrument.ts:6` | Fly secret (app: `backend-spring-lake-3890`) | Sentry → Project → Client Keys (DSN). VERIFY in Fly dashboard. |
| `POSTHOG_KEY` | `src/analytics/analytics.service.ts:55` | Fly secret (app: `backend-spring-lake-3890`) | PostHog → Project Settings → Project API Key. VERIFY in Fly dashboard. |
| `POSTHOG_HOST` | `src/analytics/analytics.service.ts:57` | Fly secret (app: `backend-spring-lake-3890`) | PostHog instance URL (defaults to `https://us.i.posthog.com`). VERIFY in Fly dashboard. |
| `REDIS_URL` | `src/app.module.ts:81` | Fly secret (app: `backend-spring-lake-3890`) | Upstash Redis URL (`rediss://...`). VERIFY in Fly dashboard. |
| `STRIPE_BILLING_PORTAL_RETURN_URL` | `src/billing/mobile-coach-billing.controller.ts:119` | Fly secret (app: `backend-spring-lake-3890`) | Deep link mobile uses to re-enter app after Stripe portal (e.g. `tgp://billing/return`). VERIFY in Fly dashboard. |
| `STRIPE_CUSTOMER_PORTAL_LOGIN_URL` | `src/billing/mobile-coach-billing.controller.ts:90` | Fly secret (app: `backend-spring-lake-3890`) | Stripe dashboard → Settings → Billing → Customer portal → login link URL. VERIFY in Fly dashboard. |
| `SUPABASE_VOICE_BUCKET` | `src/messaging/messaging.service.ts:105` | Fly secret (app: `backend-spring-lake-3890`) | Supabase Storage bucket name for voice notes (default `voice-notes`). VERIFY bucket exists + policies set. |
| `APP_STORE_URL` | `src/common/store-links.ts` and its callers | Fly secret (app: `backend-spring-lake-3890`) | `https://apps.apple.com/app/id6765847915`, as production had it on 12-22 (Apple answers 404 there until the app is published). VERIFY in Fly dashboard. |
| `PLAY_STORE_URL` | `src/common/store-links.ts` and its callers | Fly secret (app: `backend-spring-lake-3890`) | `https://app.trygrowthproject.com/download/android` until the Android app is on Google Play, Google's invite link while it is open by invite test only, then `https://play.google.com/store/apps/details?id=com.growthproject.app`. VERIFY in Fly dashboard. |
| `PUBLIC_INVITE_BASE_URL` | `src/invite-landing/invite-landing.controller.ts:63` | Fly secret (app: `backend-spring-lake-3890`) | Public host base for invite links (typically same as `APP_URL`). VERIFY in Fly dashboard. |
| `PUBLIC_WEB_SIGNUP_URL` | `src/invite-landing/invite-landing.controller.ts:64` | Fly secret (app: `backend-spring-lake-3890`) | Web signup destination from invite landing. Point at backend `/coach/signup` until marketing site ships. |
| `RELEASE_VERSION` | `src/instrument.ts:12` | Fly env (auto-set in fly.toml) or Fly secret | Git SHA or semver tag for Sentry release. Set in Fly deploy command, not by hand. VERIFY `fly.toml`. |

### Phase 2 / off-by-default (OPTIONAL — do NOT set for TestFlight)

These variables exist in code but are gated behind feature flags that default to `false`. Leave unset for the TestFlight launch.

| Variable | Used in (file:line) | Where to set | How to generate / source |
|---|---|---|---|
| `FEATURE_GOOGLE_CALENDAR_SYNC` | `src/scheduling/google-oauth/google-oauth.service.ts:82` | Fly secret (app: `backend-spring-lake-3890`) | OPTIONAL — Phase 2. Set to `true` only when Google OAuth credentials are provisioned. Default `false`. |
| `GOOGLE_OAUTH_CLIENT_ID` | `src/scheduling/google-oauth/google-oauth.service.ts:86` | Fly secret (app: `backend-spring-lake-3890`) | OPTIONAL — Phase 2. Google Cloud Console → APIs & Services → Credentials → OAuth 2.0 Client ID. |
| `GOOGLE_OAUTH_CLIENT_SECRET` | `src/scheduling/google-oauth/google-oauth.service.ts:87` | Fly secret (app: `backend-spring-lake-3890`) | OPTIONAL — Phase 2. Paired with `GOOGLE_OAUTH_CLIENT_ID` from Google Cloud Console. |
| `GOOGLE_OAUTH_REDIRECT_URI` | `src/scheduling/google-oauth/google-oauth.service.ts:88` | Fly secret (app: `backend-spring-lake-3890`) | OPTIONAL — Phase 2. Must match the redirect URI registered in Google Cloud Console. |
| `GOOGLE_CALENDAR_WEBHOOK_TOKEN` | `src/scheduling/google-calendar/google-calendar-webhook.controller.ts:79` | Fly secret (app: `backend-spring-lake-3890`) | OPTIONAL — Phase 2. Random hex token shared with Google for push channel verification. |

## Open PRs by Status

Triage of open PRs as of 2026-05-12. Pulled from `gh pr list --state open`. See parent objective doc for the closure-pass rationale.

### Bucket B: Stale but relevant (needs rebase before merge)

- **#164** GDPR Article 17 right to erasure (account deletion) — EU compliance, not replaced. Rebase + merge before public launch.
- **#165** Secrets rotation playbook + zero-downtime JWT rotation — production hardening, not replaced.
- **#166** Per-route / per-user / per-IP rate limiting — currently NO rate limiting in prod.
- **#167** Role-gating hardening + `RecentAuthGuard` + `RolesEnforced` meta-test — security hardening.
- **#169** SOC 2 prep stubs (policies, controls, evidence snapshot) — compliance scaffold for enterprise sales.
- **#170** Audit logging expansion (16 actions, `AuditController`, kill switch, 4 service hooks) — partially overlaps PR #194 (AI gateway audit) but covers different surfaces.
- **#171** GDPR Article 20 data portability — pair with #164.
- **#173** Phase 10 observability — structured logging, request tracing, Prometheus metrics, `/health/deep`, profiling.
- **#180** Paginate coach timeline slices — small bug fix, easy rebase.
- **#184** Notification category enum on Expo push payloads — pairs with mobile #111.

### Bucket C: N-coach gated (deferred until coach count grows)

- **#181** Sub-coach management — roster + analytics + reassignment APIs. Trigger: any coach has 2+ sub-coaches.
- **#182** Workout builder — exercise library + plan + assignment models. Trigger: when workout builder is next surface to ship.
- **#183** Talent marketplace — application pool + Stripe Connect Express scaffold. Trigger: coach supply > demand.

### Bucket D: UNSTABLE dependabots (CI failing, needs code fix)

- **#105** `@prisma/client` 5.22 → 7.8 — major version, needs schema/API migration work.
- **#150** `@supabase/supabase-js` 2.104 → 2.105 — likely quick fix.
- **#151** `@sentry/node` 9.5 → 10.52 — major, new init API.
- **#153** `@typescript-eslint/parser` 6 → 8 — eslint v9 compat.
- **#154** `eslint` 8 → 10 — new flat config required.
- **#155** `openai` 4 → 6 — major SDK rewrite.
- **#157** `@typescript-eslint/eslint-plugin` 6 → 8 — pairs with #153.

### Other open PRs (not in B/C/D buckets above)

- **#156** `pdfkit` 0.15 → 0.18 — dependabot, not classified in triage; review and merge if CI green.


## Coach AI v1 — Claude Sonnet engine

> Status: code-complete behind `ANTHROPIC_API_KEY`. Boot-gated; the engine reports `ready=false` and every `/coach/ai/*` route returns 503 `{ error: "ai_disabled", action: "set ANTHROPIC_API_KEY in Fly secrets" }` until the secret is set.

### WHY
The pre-Connect audit (`/audits/coach_ai_capability_audit.md`) recorded that a coach could not, today, ask the backend to generate a per-client workout program or meal plan. The gateway, redaction, audit, and approval rails were already in place, but no real provider adapter was wired and no `/coach/ai/*` surface existed. v1 plugs that gap with a single Anthropic Claude Sonnet adapter, a per-client context builder, three structured prompts, a `DRAFT → APPROVED|REJECTED` flow, and a per-call cost log so $20/coach/mo budgets are observable.

### WHEN
- **On demand** — a coach taps "Generate" in the console for a workout program, meal plan, or weekly insight. Throttled at 60/hour/coach on each of the three routes (a safety ceiling; the coach AI credit pool is the real limit).
- **Weekly digest** (dormant by default) — `WeeklyInsightCron` registered with `@Cron(EVERY_WEEK)`. Set `CRON_COACH_AI_INSIGHT=on` in Fly secrets to enable; otherwise the job exits early on every tick.

### WHERE — file map
| Concern | File |
|---|---|
| SDK adapter (retries, repair, cost log) | `src/ai/adapters/anthropic.adapter.ts` |
| Boot gate + status surface | `src/ai/coach/coach-ai-state.service.ts` |
| Per-client context builder | `src/ai/context/client-context.service.ts` |
| Context type | `src/ai/context/client-context.types.ts` |
| Workout program prompt | `src/ai/prompts/workout-program.prompt.ts` |
| Meal plan prompt | `src/ai/prompts/meal-plan.prompt.ts` |
| Client insight prompt | `src/ai/prompts/client-insight.prompt.ts` |
| Prompt registry | `src/ai/prompts/index.ts` |
| Coach AI service (orchestration + materialize) | `src/ai/coach/coach-ai.service.ts` |
| Coach AI controller | `src/ai/coach/coach-ai.controller.ts` |
| Weekly insight cron (dormant) | `src/ai/coach/weekly-insight.cron.ts` |
| Gateway-side anthropic adapter (re-uses the same client) | `src/ai/gateway/providers/anthropic-provider.adapter.ts` |
| Schema additions (UserProfile, AIDraft, AICallLog) | `prisma/schema.prisma` + `prisma/migrations/20260530000000_coach_ai_engine_v1/migration.sql` |
| Model id / pricing constants | `src/ai/coach/coach-ai.constants.ts` |

### HOW — enable in Fly
```bash
fly secrets set ANTHROPIC_API_KEY=sk-ant-...
fly deploy
```
On boot the engine runs a 4-token probe against `claude-sonnet-4-6`. On success the engine logs `[coach-ai] ready (model=claude-sonnet-4-6)`; on failure it logs `[coach-ai] disabled — set ANTHROPIC_API_KEY (probe failed: <message>)` and `ready=false` is reported by `GET /coach/ai/status`. In `NODE_ENV=test` the probe is skipped — tests trust the env var presence.

To enable the weekly insight digest:
```bash
fly secrets set CRON_COACH_AI_INSIGHT=on
```
Disable by clearing the secret (the cron exits early on the next tick).

### WHO
All `/coach/ai/*` routes are guarded by `JwtAuthGuard + CoachGuard` (owner role bypasses, same convention as the rest of `/coach/*`). Coaches only see drafts they generated; controller helpers refuse 404 when a coach asks for a draft they do not own. The boot gate is queried per route; if `coachAIState.isReady()` is false the controller returns 503 with `{ error: "ai_disabled", action: "set ANTHROPIC_API_KEY in Fly secrets" }`.

### WHAT — endpoints

| Method | Path | Throttle | Body |
|---|---|---|---|
| GET | `/coach/ai/status` | — | — |
| POST | `/coach/ai/workout-program` | 60/hour | `{ clientId, weeks: 1..12, daysPerWeek: 1..7, focus?, notes? }` |
| POST | `/coach/ai/meal-plan` | 60/hour | `{ clientId, days: 1..14, notes? }` |
| POST | `/coach/ai/client-insight` | 60/hour | `{ clientId, windowDays?=7 }` |
| GET | `/coach/ai/drafts/:draftId` | — | — |
| POST | `/coach/ai/drafts/:draftId/approve` | — | — |
| POST | `/coach/ai/drafts/:draftId/edit` | — | `{ patch: object }` |
| POST | `/coach/ai/drafts/:draftId/reject` | — | `{ reason: string }` |

Example response from `POST /coach/ai/workout-program`:
```json
{
  "draftId": "9d6c…",
  "payload": {
    "summary": "Four-week intermediate hypertrophy block.",
    "weeks": 4,
    "days_per_week": 4,
    "days": [{ "week": 1, "day": 1, "name": "Upper A", "type": "strength", "duration_estimate_minutes": 60, "exercises": [{ "exercise_external_id": "barbell-bench-press", "name": "Barbell Bench Press", "order": 1, "sets": 4, "reps_or_duration_seconds": 8 }] }],
    "coach_notes": "…"
  }
}
```

### Cost ceiling
The Claude Sonnet pricing constants live in `src/ai/coach/coach-ai.constants.ts` (input $3/Mtok, output $15/Mtok as of 2026-05-13). Every call writes an `AICallLog` row with `costCents` so a coach's monthly spend can be aggregated. v1 target: ~$20/coach/mo at 20 clients/coach.

### Disable / fallback semantics
- `ANTHROPIC_API_KEY` is the only secret that gates the engine. If unset, every `/coach/ai/*` route returns 503 `{ error: "ai_disabled" }` and the boot log emits `[coach-ai] disabled — set ANTHROPIC_API_KEY`.
- `ai.service.ts` (the client-facing `/ai/chat` surface) prefers Perplexity when `PERPLEXITY_API_KEY` is set; otherwise it tries the Anthropic adapter when the engine is ready; otherwise it falls back to the deterministic responder. This rewires the food-logger audit §7 path so the deterministic template is the third option, not the second.

---

## Exercise Library + Workout Builder (Phase 11)

### Overview

Two new modules shipped in `feat/phase-11-workout-builder`:

| Module | Path | Purpose |
|---|---|---|
| `ExerciseLibraryModule` | `src/exercise-library/` | Our own exercise list: search, and one exercise by id |
| `WorkoutBuilderModule` | `src/workout-builder/` | CRUD for coach-authored plans, exercise rows, and client assignments |

### Environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `EXERCISEDB_API_KEY` | No (feature) | — | RapidAPI subscription key for `exercisedb.p.rapidapi.com`. Used only by `GET /exercises/:id` for an old outside id that a saved workout still holds; when unset, that one read returns a sanitised 503 (`EXERCISEDB_NOT_CONFIGURED`). Search never uses it. |
| `EXERCISEDB_API_HOST` | No | `exercisedb.p.rapidapi.com` | Override RapidAPI host if using a mirror |

**No cache, nothing stored:** the list is in memory. An outside answer for an old id is passed on and forgotten.

### Exercise Library endpoints

All routes require a valid JWT (`Authorization: Bearer <token>`).

```
GET /exercises/search
  ?q=<typed text>           name, other names, muscle, body part, equipment
  &muscleGroup=<bodyPart>   e.g. chest, back, upper+legs
  &equipment=<equipment>    e.g. barbell, dumbbell, body+weight
  &limit=<1-500>            default 20; 500 answers the whole list
  &cursor=<opaque>          pagination cursor from prior response

Response: { items: Exercise[], nextCursor: string | null, total: number }

GET /exercises/:id
  Returns one Exercise: seed:<id> from our list, or an old outside id.
```

### Workout Builder endpoints

```
GET    /workout-plans                         List coach's non-archived plans
POST   /workout-plans                         Create a plan
GET    /workout-plans/:planId                 Get plan with exercise rows
PATCH  /workout-plans/:planId                 Update plan metadata
DELETE /workout-plans/:planId                 Soft-archive plan
PUT    /workout-plans/:planId/exercises       Replace all exercise rows (full list)
POST   /workout-plans/:planId/assignments     Assign plan to a client
GET    /workout-plans/:planId/assignments     List all assignments for a plan
PATCH  /assignments/:assignmentId/complete    Client marks assignment complete (+ RPE/notes)
```

### Data models

- **`WorkoutPlan`** — coach_id (FK User), name, type (strength | cardio | mobility), duration_estimate_minutes, archived_at
- **`WorkoutPlanExercise`** — workout_plan_id, exercise_external_id (`seed:<id>` from our list, or an old ExerciseDB id), order, sets, reps_or_duration_seconds, weight_lbs, rest_seconds, superset_group_id, notes
- **`ClientWorkoutAssignment`** — workout_plan_id, client_id, assigned_by_coach_id, scheduled_for, completed_at, post_rpe (1–10), post_notes

Migration: `prisma/migrations/20260508000000_add_workout_builder/migration.sql`

## Talent Marketplace

A two-sided, public job board for coaches. Verified hirers post listings; anyone
can browse published listings without an account; an applicant applies in a few
taps, minting a lightweight pre-coach account. Stripe Connect onboarding is
reused from the existing coach surface.

The canonical reference lives in
[`docs/talent-marketplace/`](docs/talent-marketplace/README.md):

- [README](docs/talent-marketplace/README.md) — overview, who it is for, the
  lane board, and what is in `main` today.
- [architecture](docs/talent-marketplace/architecture.md) — request flow, RLS
  posture, error envelope, idempotency ledger, cursor signing.
- [endpoints](docs/talent-marketplace/endpoints.md) — public browse + SEO
  detail, hirer CRUD, the Connect webhook, and the merge-ready apply funnel.
- [error-contract](docs/talent-marketplace/error-contract.md) — the
  `{ error, message, code }` envelope and its discriminators.
- [pii-and-rls](docs/talent-marketplace/pii-and-rls.md) — PII-omission posture
  and per-table RLS.
- [roadmap](docs/talent-marketplace/roadmap.md) — what is queued next.

Design rationale and the operator-locked decisions live in
[ADR-0002](docs/architecture/adr-0002-talent-marketplace-rebuild.md). The apply
funnel (TM-5) is merge-ready (PR #435), awaiting operator PII sign-off.

<!-- prettier-ignore-end -->
