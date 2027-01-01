# auth

Supabase-backed authentication, role gating, and the OWNER → COACH → STUDENT
hierarchy. Every authenticated request in the API passes through this module.

## Purpose

- Sign up, log in, and reset passwords against Supabase Auth.
- Verify Supabase access tokens locally via JWKS (no per-request round-trip
  to Supabase Auth).
- Enforce three roles (`owner`, `coach`, `student`) with OWNER as a
  hierarchy-wide pass-through.
- Bridge Google OAuth into the same role/coach-link pipeline as
  email/password signup.
- Carry the invite-code field through signup so a client can land on a
  coach's roster in a single round-trip.
- Emit a fire-and-forget `app_open` PTM signal on every authenticated
  request (with a 4-hour per-user dedup window) so the heuristic engine
  has a reliable "was the app used in the last 7 days?" data point.

## Key files

| File                 | What it owns                                                                                                                                                                |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth.controller.ts` | `/auth/*` HTTP surface — register, login, Google, signup-with-code, become-coach, select-role, attach-invite-code, signup-policy, validate-invite-code, forgot-password, me |
| `auth.service.ts`    | Supabase admin/anon client wiring; signup, login, Google linkage, role selection, invite-code redemption transaction                                                        |
| `auth.guard.ts`      | `JwtAuthGuard` — registered globally as `APP_GUARD`. Verifies the bearer token, attaches the DB user to `req.user`, and fires the `app_open` PTM signal (dedup-gated).      |
| `jwks.service.ts`    | `JwksVerifierService` — `jose.createRemoteJWKSet` against `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`; ES256 + issuer/audience pinning                                  |
| `roles.guard.ts`     | `RolesGuard` — reads `@Roles(...)` and matches against `req.user.role`; OWNER bypasses everything                                                                           |
| `coach.guard.ts`     | Legacy guard widened in Phase 1B so OWNER passes through every coach route                                                                                                  |
| `auth.dto.ts`        | Class-validator DTOs for every body the controller accepts                                                                                                                  |
| `auth-request.ts`    | `AuthedRequest` type — the shape the guards put on `req`                                                                                                                    |

## Request / data flow

1. `JwtAuthGuard` runs globally. It pulls the bearer token from
   `Authorization: Bearer …`, hands it to `JwksVerifierService.verify`,
   then loads the matching `User` row by `supabase_id` and pins it to
   `req.user`. Routes marked `@Public()` skip this entirely.
2. After all GDPR lifecycle gates pass (see below), the guard calls
   `maybeEmitAppOpen(userId)`. This is fire-and-forget — any failure is
   silently swallowed and the request continues unaffected.
3. Role-gated routes add `@UseGuards(JwtAuthGuard, RolesGuard)` plus
   `@Roles('owner' | 'coach' | 'student')`. OWNER always passes; COACH
   and STUDENT must match exactly.
4. Signup paths (`/auth/register`, `/auth/signup-with-code`, `/auth/google`)
   create or update the `User` row and, when an `invite_code` is supplied,
   atomically link the user to the coach via `InviteCodesService`.
5. `/auth/select-role` is the post-signup role picker. Self-service is
   restricted to `student` — coach elevation is operator-only (see
   `auth.service.ts` `selectRole` for the audit trail). It is **not** an
   invite writer: without a code it is a read-only acknowledgement (role is
   fixed at signup); with a code it delegates to the one canonical attach
   operation, `InviteCodesService.attachUserToCoachByCode`, so it can never
   re-parent a client attached to another coach (409
   `already_attached_to_different_coach`), never demote a coach/sub-coach/
   owner, and applies the same recipient / subscription / seat checks.
6. `/auth/become-coach` is **hard-gated off by default** on every
   deployment. It returns a structured `403 self_service_promotion_disabled`
   pointing the caller at the canonical owner-only path
   (`POST /admin/users/:id/promote`). To re-open the legacy self-service
   path for a one-off migration set `ALLOW_SELF_SERVICE_BECOME_COACH=true`;
   in that mode the password is re-verified against Supabase, the role
   change is audited as `user.role_changed` with
   `metadata.via=self_service_become_coach`, and OWNERs are still refused.
   The gate is intentionally fail-closed — a misconfigured deploy that
   drops the env var keeps the hole shut.

## Sign-in answers

`POST /auth/login`, `POST /auth/google` and `POST /auth/apple` answer the
same `user`: `{ id, email, name, role, coach_id, profile }`. `profile` is
the user's saved `UserProfile` row, or `null` when there is none (a new
account, or a client who has not saved setup yet). The app reads
`profile.onboardingCompleted` to know that a returning client already
finished setup, so a sign-in with Google or Apple does not start the setup
questions again (SIGNIN-PROFILE-BE). Google and Apple read the profile once,
after the last write to the user row (create, link, invite attach).
`GET /auth/me` answers the same `profile`, plus `subscription_tier`.

- `/auth/google` answers `access_token` (the caller's own Supabase session
  token, echoed back); `/auth/apple` answers a new Supabase session
  (`access_token`, `refresh_token`). Both answer `is_new_user` and
  `invite_attached`, plus `invite_attach_error`, `invite_grant` and
  `invite_join` when they apply. A client who was in already also gets
  `already_attached: true`, here and from `/auth/select-role`; a first join
  answers without the field.
- `create_account` (Google only): `/auth/google` with `create_account: false`
  signs an existing account in as usual plus `account_exists: true`. When no
  account matches, it answers only `access_token`, `is_new_user: false` and
  `account_exists: false`, with no `user`, and writes nothing. Omitted,
  `true` and `null` create the account as before. `/auth/apple` refuses the
  field (400).
- `provider_account_check` (Google only): `GET /auth/signup-policy` answers
  `provider_account_check: true` to say that `/auth/google` takes
  `create_account`. `/auth/apple` does not.
- A person whose saved `name` is not a real one (empty, or the person's own
  address) is asked for it once by the phone: `PATCH /users/me/name`
  (`src/users/README.md`). No later sign-in replaces the name saved there.

## The second step at sign-in (TWO-STEP-BE)

A coach can switch on a second step: six digits from a codes app. Supabase
holds the step and checks the digits; `User.second_step_on` only says that
this person is asked. Everything below happens only while
`SECOND_STEP_ENABLED` is `true` (`second-step.ts`).

- **Every signed-in route.** With the column on, `JwtAuthGuard` takes only a
  token whose `aal` is `aal2`. For any other token it asks Supabase whether the
  step is still there ("it is there" is kept for 60 seconds). Gone: the column
  is cleared and the person is in. There, or no answer: 401
  `SECOND_STEP_REQUIRED`. With the column off nothing is read or asked.
- **Sign-in.** An app that sends `X-Second-Step: 1` to `/auth/login`,
  `/auth/google` or `/auth/apple` gets only `second_step_required: true` and the
  tokens it needs to ask Supabase. Any other app, and the browser extension, get
  403 `SECOND_STEP_APP_UPDATE` and the session is ended.
- **`GET /auth/second-step`** answers `{ available, on }`; `available` tells the
  app to show the row. **`POST /auth/second-step`** (no body) asks Supabase and
  sets the column from its answer. Turning on needs a token that passed the
  step (409 `SECOND_STEP_CODE_NEEDED`); no answer is 503
  `SECOND_STEP_NO_ANSWER`; off or a client is 403 `SECOND_STEP_NOT_AVAILABLE`.
- **A lost phone.** The owner removes the step at Supabase (Authentication,
  Users, the person); the coach is in again within 60 seconds. Nobody edits the
  database.

## app_open PTM signal

`JwtAuthGuard` is the canonical emit site for the `app_open` signal
(Phase 1A, introduced alongside the finance-federation inbound endpoint).

### Why the guard, not a dedicated endpoint?

- Works retroactively for existing mobile clients — no client release
  required. The signal starts flowing the day this change deploys.
- The natural definition of "app open" is "first authenticated request
  after a quiet period." The guard already has the `User` row loaded;
  the emit is fire-and-forget with zero added request latency.

### Dedup window

A per-process in-memory `Map<userId, lastEmitMs>` suppresses repeated
emits for the same user within a 4-hour window. The heuristic engine only
asks "did `app_open` happen in the last 7 days?" so per-pod dedup is
accurate enough: worst case N pods emit once per 4h per user, and the
signal is still present/absent at the 7-day boundary.

The map is bounded at `APP_OPEN_DEDUP_MAX_SIZE` (10 000 entries). When
it overflows, the oldest 50% of entries are pruned before inserting the
new one — bounded memory regardless of roster size.

### GDPR safety

The signal only fires after the `deleted_at` and `deletion_scheduled_at`
gates pass. Deleted accounts never produce a signal.

### Metadata

`{ source: 'jwt_validate' }` — PII-free.

## Security and tenancy rules

- Bearer tokens are verified against the Supabase JWKS, not by calling
  `supabase.auth.getUser`. Signature, expiry, issuer, and audience are
  all enforced. The verifier carries a 5s clock skew tolerance to
  survive normal drift around token refresh.
- A token authenticated by another OAuth provider cannot be replayed at
  `/auth/google`. The handler inspects `app_metadata.provider`,
  `app_metadata.providers`, and `identities[].provider` and rejects any
  token that does not assert Google as the issuer.
- `/auth/apple` accepts both body shapes: the current mobile build's
  `{ identity_token, authorization_code?, email?, full_name?: {given_name, family_name}, invite_code? }`
  and the legacy `{ token, full_name?: string, invite_code?, raw_nonce? }`.
  `identity_token` is an alias of `token` (`resolveAppleIdentityToken`
  rejects a body where both are present and differ); `full_name` objects
  are normalised to `"Given Family"`; `authorization_code` and body `email`
  are accepted for contract compatibility but never trusted — the account
  email comes from the verified identity token. Verification itself is
  unchanged (AppleVerifierService + Supabase `signInWithIdToken`).
- `selectRole` refuses any client request to elevate a user to `coach`
  or `owner`. Coach provisioning happens through the admin module or a
  bootstrap script.
- Invite-code redemption runs in an interactive Prisma transaction with
  optimistic concurrency on `used_count`, so a race between two
  redemptions on the last seat fails closed for one of them.
- OWNERs are refused from redeeming invite codes outright — the platform
  admin should not become a student of a coach.
- `forgot-password` always returns a generic 200 message. Errors are
  logged but never surfaced to the caller, so the endpoint cannot be
  used to enumerate registered emails.
- Age gate (AGEGATE16, owner #C8-UNDER18-B): `JwtAuthGuard` answers 403
  `AGE_CONFIRMATION_REQUIRED` to a client (role `student`) whose profile
  `date_of_birth` is missing or under `MIN_CLIENT_AGE` (16), on every route
  without `@AllowBeforeAgeConfirmed()` (`src/auth/client-age.ts`). Opted out:
  `/auth/*`, `/me/onboarding`, `/me/ai-consent`, `/consent/*`, `/profile`
  (where the app saves the answer), account deletion, data export and
  `PATCH /users/me/push-token` (the one server call sign-out makes, FIXAGE2
  R5) and `PATCH /users/me/name` (the name can be asked right after sign-up,
  NAME-ASK-BE); the rest of `/users` stays gated. A payment-locked client may make the
  age step's one save, `PUT /profile` with only `date_of_birth`, through
  `DunningLockoutGuard` (FIXAGE2 R8; `test/age-gate-dunning-chain.spec.ts`).
  Coaches, sub-coaches and owners are never asked. The guard reads only the
  caller's own profile row.

## Throttling

- `POST /auth/register`: 100 / hour / IP by default (`AUTH_SIGNUP_PER_HOUR`).
- `POST /auth/login`: 60 / minute / IP by default; 200 / hour plus the
  unchanged per-account password failure lock.
- `POST /auth/resend-verification`: 100 / hour / IP; anonymous submission
  copy, never account existence or a delivery promise. Uses the same
  confirmation redirect as register; advertised by
  `email_confirmation_resend: true` in signup-policy.
- `POST /auth/signup-with-code`: 100 / hour / IP without a code (`auth-signup`, `AUTH_SIGNUP_PER_HOUR`);
  100 / hour / IP when the body carries a well-formed invite code
  (`auth-signup-with-code`, `AUTH_SIGNUP_WITH_CODE_PER_HOUR`). The higher cap
  lets a 40+ client group event sign up from one venue Wi-Fi IP inside an
  hour; `previewCode` still rejects an unknown code before any account is
  created. See `src/throttler/README.md`.
- `POST /auth/validate-invite-code`: 20 / minute / IP. Brute-force on the
  30-bit code space is infeasible at this rate.

## Environment variables

| Var                         | Required | Purpose                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SUPABASE_URL`              | yes      | Source of the JWKS endpoint and admin SDK base URL. Also pinned as the token issuer.                                                                                                                                                                                                                                                                                                                        |
| `SUPABASE_ANON_KEY`         | yes      | Supabase publishable key (`sb_publishable_…`, Project Settings > API Keys; not the legacy anon JWT) — used for `signInWithPassword`, `signUp`, and `resetPasswordForEmail`.                                                                                                                                                                                                                                 |
| `SUPABASE_SERVICE_ROLE_KEY` | yes      | Supabase secret key (`sb_secret_…`, Project Settings > API Keys; not the legacy service_role JWT) — admin SDK key, used by the Google handler to call `auth.getUser(token)` and resolve the Supabase user.                                                                                                                                                                                                  |
| `SUPABASE_REDIRECT_URL`     | yes      | Email-confirm deep link target (e.g. `tgp://verified`).                                                                                                                                                                                                                                                                                                                                                     |
| `COACH_CODE_GATE_ENABLED`   | optional | When `true`, `/auth/signup-with-code` requires a coach invite code. `/auth/signup-policy` reflects this via `invite_code_required` (canonical), `coach_code_required` (deprecated alias) and `require_invite_code` (legacy name the shipped mobile build reads) so mobile can hide/show the field. The policy also carries `google_signin_enabled` / `apple_signin_enabled` booleans mirroring `providers`. |

`/auth/signup-policy` also exposes the invite-code format spec
(`invite_code.min_length`, `max_length`, `prefix`) so the mobile client
can gate input client-side. `/auth/validate-invite-code` rejects
out-of-spec input with a polished structured 400 carrying
`code: 'invite_code_invalid_format'` — no input echo, no DB lookup, the
same shape regardless of which constraint failed.

### Signup-time role choice (C13, owner direction 2026-09-30)

`/auth/signup-policy` advertises `role_choice: <bool>`,
`role_choice_field: 'intended_role'` and `role_choice_values: ['client','coach']`.
The optional body field `intended_role` (`client` default | `coach`) is
accepted by `/auth/register`, `/auth/google` and `/auth/apple`, and is
honoured **only** on the branch that inserts a brand-new `User` row
(`AuthService.createSignupUser`). Rules that keep the escalation hole closed
(tightened in the PR #597 fix round after two independent audits):

- **Kill switch** `SIGNUP_ROLE_CHOICE_ENABLED` (default `true`). Any of
  `false|0|off` makes `intended_role: 'coach'` a plain client signup on
  every endpoint and flips `signup-policy.role_choice` to `false`; the
  contradiction check below is also disabled (nothing to contradict).
- Existing accounts are never changed by `intended_role`: google/apple
  sign-ins for a known `supabase_id` or a linked email ignore it. Emails
  are canonicalised (`normalizeEmail`: NFKC + trim + lowercase) and the
  duplicate / link lookup is **case-insensitive**, so `Jane@Example.com`
  and `jane@example.com` are the same account. The stored and returned
  `email` is the canonical form. Every password sign-in path
  (`/auth/login`, `/auth/extension/login`) and `/auth/forgot-password`
  canonicalises the same way (Sol B-597-1), and the local row is resolved
  by the verified Supabase user id first, then the canonical address, then
  a case-insensitive match for legacy rows stored as typed.
- **The first OAuth call fixes the role permanently.** A Google/Apple first
  contact with `intended_role: 'coach'` creates a coach; without it, a
  client. There is no self-service path between the two afterwards
  (`/auth/become-coach` is hard-gated, `/auth/select-role` refuses
  coaches); the only recovery is an OWNER `promote`/demote in the admin
  surface. Mobile must therefore ask the question **before** the OAuth
  round-trip.
- `coach` runs one transaction: `User.role='coach', coach_id=null`
  (forced), `CoachSubscription` upsert `{tier:'free', status:'active',
update:{}}` (same as `becomeCoach`; never overwrites a row), a
  `CoachProfile` with a fresh `TGP-` invite code, **and** the
  `user.role_changed` audit row (`AuditService.writeTx`, actor = target,
  `actor_role = null`, `metadata.via='signup_role_choice'`, request IP /
  user-agent on every provider). The audit write is not best-effort here:
  if it fails the whole signup fails and rolls back. Only an
  `invite_code` P2002 (a race on the pre-checked code) is retried, with a
  fresh code, up to 3 attempts; any other error propagates.
- `/auth/register` picks the invite code **before** Supabase `signUp` and
  treats Supabase's obfuscated "already exists" reply (`identities: []`)
  as `409 Email already registered`.
- **Registration never deletes a Supabase identity (Sol A-597-1, fix
  round 4).** Supabase returns the SAME unconfirmed user to every `signUp`
  for an address, and Google/Apple sign-in auto-links a verified address to
  it, so any delete issued after a failed local insert could remove the
  identity of a request that just bound it — and a database lock cannot
  fence an external delete that outlives its transaction. Rules:
  - a `P2002` on `email`/`supabase_id` (a competing signup or OAuth binder
    committed first) is `409 Email already registered`;
  - any other local failure rethrows the original error and **retains** the
    identity (logged by Supabase id only, for reconciliation);
  - a retained **unconfirmed** identity is bound by the next
    `/auth/register` for the address (Supabase hands the same id back)
    **only if that caller proves it knows the identity's password** (Opus
    B-597-2): Supabase never updates the password of an existing
    unconfirmed user, so an identity pre-created through the public anon
    `signUp` with someone else's password must never be bound to a new
    account. Proof = `signInWithPassword` answering `email_not_confirmed`
    (GoTrue checks the password before the confirmation state). Anything
    else is `409 { code: 'signup_pending' }` ("Check your email to finish
    signing up, or reset your password."); nothing is bound or deleted;
  - a retained **confirmed** identity (user clicked the link first) is
    adopted on the first successful password sign-in (`/auth/login` or
    `/auth/extension/login`) **as a client with no coach**, but only if it
    carries a **server-minted** register marker
    `user_metadata.tgp_signup_attempt = <nonce>.<HMAC-SHA256(service-role
key, canonical email)>` (the nonce only makes each request's marker
    unique); `user_metadata` is writable through the
    anon `signUp`, so an unauthenticated marker would not prove the identity
    came from `/auth/register`. Without the key nothing verifies and
    adoption is off. Google /
    Apple first contact for the address binds it the same way. Role choice
    and invite attach are not replayed from user-editable metadata: a coach
    who hit this (a database failure during signup) is promoted by an OWNER,
    and a client re-enters the invite code in the app.
  - Each `signUp` sends a fresh marker; whether the returned user carries
    this request's value decides whether the password proof above is
    needed.
- Google **create or link** requires a verified email
  (`email_confirmed_at` or the Google identity's `email_verified`); an
  unverified first contact is `401`. Returning users matched by
  `supabase_id` are unaffected. Apple identity tokens are verified locally
  (`AppleTokenVerifierService`) and Apple only issues verified addresses.
- Each OAuth-minted **coach** consumes a per-IP slot
  (`AUTH_OAUTH_COACH_SIGNUP_PER_HOUR`, default 5/h, key
  `oauth-coach-signup:ip:<ip>`, 429 on overflow); client intake through QR
  codes is not counted. The IP is the trusted `Fly-Client-IP` (same as the
  guard), never the client-controlled first `X-Forwarded-For` hop. Over the
  limit the key stays **blocked for the full hour** (positive block
  duration; a zero block let the real adapters reset the count), and the
  ceiling **fails closed**: a throttler-storage error returns 503
  `coach_signup_temporarily_unavailable` instead of minting a coach
  (`withFailOpenStorage(...).incrementStrict`). Proven against the real
  in-memory adapter and live Redis in `test/oauth-coach-signup-ceiling.spec.ts`. No successful sign-in (password, Google
  or Apple, new or returning) resets any per-IP counter (C14 fix round).
- **Login throttling (C14).** `POST /auth/login` has never-reset per-IP
  windows (`AUTH_LOGIN_PER_MIN` 60, `AUTH_LOGIN_PER_HOUR` 200) plus a
  **per-account failure lock**: `AUTH_LOGIN_ACCOUNT_FAILURES` (default 10)
  failed passwords for one email within 15 min lock that email for 15 min
  from any IP — the lock is checked _before_ the password, so even the right
  password is refused while locked. Only that account's own success clears
  its counter. The lock covers **every** password sign-in endpoint
  (`/auth/login` and `/auth/extension/login` share one counter per account):
  it runs in `AuthService._passwordLogin` through
  `LoginThrottleResetService.guardPasswordLogin`, not in the controller.
  `/auth/extension/login` also declares the hourly per-IP brake
  (`auth-login-per-hour`) next to its 5/min. `/auth/google` and `/auth/apple` use their own per-IP buckets
  (`AUTH_OAUTH_PER_MIN` 60, `AUTH_OAUTH_PER_HOUR` 400) sized for a 40-person
  room on one Wi-Fi. Lock check / failure record fail closed (503
  `login_temporarily_unavailable`) on a storage error. A fault of the sign-in
  service itself (no status, 0, 429 or 500 and above) answers the same 503 and
  is neither counted nor audited as a failed sign-in (COACH-COUNT-BE). Tests:
  `test/login-account-lock.spec.ts`, `test/throttler-isolation.spec.ts`.
- A coach can never be demoted or re-parented by a client invite code.
  `InviteCodesService.attachUserToCoachByCode` refuses `coach`,
  `sub_coach` (and, as before, `owner`) with
  `403 { code: 'coach_cannot_redeem' }` (exported as
  `INVITE_ATTACH_COACH_CANNOT_REDEEM`); `/auth/select-role` returns the
  same body for coach-like callers; google/apple skip the attach for
  coach-like users and return `invite_attached: false`. C03 (#599) is
  expected to fold this code into its `INVITE_ATTACH_ERROR` map — the
  guard itself lives here.
- `/auth/signup-with-code` always creates a client; `intended_role: 'coach'`
  is refused with `400 { error: 'intended_role_not_allowed_with_invite_code' }`
  when a code is present and `400 { error:
'coach_signup_requires_register_endpoint' }` when it is not. The first
  code is also returned when google/apple receive both `invite_code`
  and `intended_role: 'coach'` (checked before any provider round-trip).
- `/auth/become-coach` and `/auth/select-role` are unchanged for students.
- Email verification is unchanged (`register` still returns
  `requires_verification: true`; the response additionally carries
  `role`). A coach therefore exists before the email is verified. There is
  currently **no** verified-email check in front of coach-only money /
  payout actions (Stripe Connect onboarding, storefront publishing) — that
  is a documented follow-up, not part of this change.

`JWT_SECRET` is reserved and currently unused — verification is JWKS-based.

## Failure modes

- JWKS endpoint outage → every authenticated request returns 401. Login
  itself runs against Supabase Auth, so a true outage breaks login first.
- Supabase user exists but has no row in `User` (rare; created out-of-band)
  → `/auth/me` and the guard both return 401 `User not found`.
- Google token replay: rejected as `Google auth failed — token is not from
Google`.
- Invite-code race lost in the transaction: the second caller gets
  `Invalid or expired invite code` — the redemption is atomic.
- Misconfigured `SUPABASE_URL` → `JwksVerifierService.onModuleInit` throws
  at boot. The app does not start with auth half-configured.
- `app_open` emit failure: silently swallowed. A PTM table outage must
  never 5xx the upstream request.

## Tests

| File                                       | Covers                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `test/auth.service.spec.ts`                | Signup, login, Google linkage, role selection, invite-code redemption (happy path + races + revoked/expired)                                                                                                                                                                                                       |
| `test/auth-guard-deletion-lockout.spec.ts` | GDPR lifecycle gate: scheduled-for-deletion lockout, scrubbed-user lockout, healthy users pass through                                                                                                                                                                                                             |
| `test/auth-guard-age-gate.spec.ts`         | AGEGATE16: every way a client account is made is refused until a date of birth of 16 or older is on file; confirmed clients, coaches and owners unchanged; opted-out routes answer; sign-out's push-token clear and `me/name` answer, the rest of `/users` not (FIXAGE2 R5); only the caller's own profile is read |
| `test/age-gate-dunning-chain.spec.ts`      | FIXAGE2 R8: the real age gate then the real payment lock for a locked client not yet 16+-confirmed: the date-of-birth-only save passes, every other profile write stays locked, recovery opens once confirmed                                                                                                      |
| `test/ptm-app-open-dedup.spec.ts`          | app_open emit on first request, 4-hour dedup window, re-emit after window expiry, no emit for deleted users, overflow pruning                                                                                                                                                                                      |

The DTO mass-assignment guard (`test/dto-mass-assignment.spec.ts`) covers
`whitelist + forbidNonWhitelisted` over every DTO including the auth DTOs.

## Operational notes

- Tokens are verified locally; rotating the Supabase signing key is
  handled automatically by `jose.createRemoteJWKSet`'s cooldown +
  refresh on `kid` miss. No redeploy needed for routine rotation.
- A surge in `JWT verification failed: kid not in JWKS` warnings for
  more than the JWKS cache TTL (default 10 min) means the project's
  signing keys diverged from what the verifier sees — usually the
  `SUPABASE_URL` env is pointed at the wrong project.
- The PostHog `user_registered` event fires server-side from
  `register()` so it cannot be spoofed by a client. `AnalyticsService`
  is a no-op when `POSTHOG_KEY` is unset.

---

## Phase 10 — Role-Gating Hardening (additions)

### Role taxonomy

| Role      | Who it represents                            | Hierarchy position                              |
| --------- | -------------------------------------------- | ----------------------------------------------- |
| `owner`   | Platform administrator (Bradley or ops team) | Highest — passes every role check automatically |
| `coach`   | Fitness coach on the platform                | Middle — can access coach + student routes      |
| `student` | Client / athlete                             | Base — can only access their own data           |

**OWNER bypass:** `RolesGuard` grants pass-through for every `owner` user regardless of the required roles on a route. A coach-only route is reachable by an owner; a student-only route is reachable by all three.

### Decoration rules (non-negotiable)

Every route handler MUST have one of:

| Decorator           | When to use                                                                                               |
| ------------------- | --------------------------------------------------------------------------------------------------------- |
| `@Roles('student')` | Data is scoped to `req.user.id`. All three roles can access (student, coach, owner).                      |
| `@Roles('coach')`   | Action requires a coach or owner (roster management, dashboards, nudges to clients).                      |
| `@Roles('owner')`   | Admin-only action (promote users, view platform metrics, run GDPR scrub).                                 |
| `@Public()`         | Endpoint must be reachable without a JWT (health checks, auth endpoints, landing pages, Stripe webhooks). |

A missing decorator is caught at build time by `test/roles-enforced.spec.ts` — the test fails CI with the exact route name.

### Re-auth flow

Sensitive actions (account deletion, role changes) require proof that the human at the keyboard recently entered their password. This is enforced by `RecentAuthGuard` (`src/auth/recent-auth.guard.ts`).

**Client flow:**

1. User taps a sensitive action (e.g. "Delete account").
2. App prompts for current password.
3. App calls `POST /auth/recent-auth-token` with the password.
4. Backend verifies password via Supabase `signInWithPassword`.
5. Backend returns `{ token, expires_in_ms }`.
6. App passes the token as `X-Recent-Auth-Token` header on the guarded request.
7. `RecentAuthGuard` validates the HMAC + freshness + user binding.

**Token format:**

```
X-Recent-Auth-Token: <user_id>.<issued_at_ms>.<hmac_sha256_hex>
```

HMAC key: `RECENT_AUTH_SECRET` (from environment).  
HMAC input: `"<user_id>:<issued_at_ms>"`.  
Default validity: 5 minutes (`RECENT_AUTH_TTL_MS`).  
Bound to: the authenticated user's id — cross-user replay is rejected.

**Endpoints requiring re-auth (Phase 10):**

| Endpoint                   | Reason                                                        |
| -------------------------- | ------------------------------------------------------------- |
| `DELETE /users/me/account` | Irreversible; confirms the user means to delete their account |

**Planned (see follow-ups):**

| Endpoint                        | Reason                                  |
| ------------------------------- | --------------------------------------- |
| `POST /admin/users/:id/promote` | Role change — privilege escalation risk |
| `POST /admin/gdpr/scrub`        | Irreversible data destruction           |

### RolesEnforced meta-test

`test/roles-enforced.spec.ts` walks every controller registered in `AppModule` using NestJS metadata reflection. If any handler is missing both `@Roles(...)` and `@Public()` (and is not in the documented legacy-guard allowlist), the test fails with:

```
Route is ungated: YourController.yourMethod — add @Roles() or @Public()
```

This runs in `npm test` (the `build-and-test` CI job) so a new route without decoration blocks the PR.

### Cross-tenant scoping rule

Every service method that returns user-scoped data MUST derive `userId` from `req.user.id` (set by `JwtAuthGuard`), not from a URL parameter or query string. The Prisma `where` clause MUST include `user_id: userId`.

Verified by `test/cross-tenant-isolation.spec.ts`.

### New env vars (Phase 10)

| Var                  | Required                         | Default | Purpose                                                                                                                                                                           |
| -------------------- | -------------------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RECENT_AUTH_SECRET` | yes (for RecentAuthGuard routes) | —       | HMAC signing secret. Generate: `openssl rand -hex 32`.                                                                                                                            |
| `RECENT_AUTH_TTL_MS` | no                               | 300000  | Token validity window in ms (5 min).                                                                                                                                              |
| `GOOGLE_CLIENT_ID`   | no                               | —       | Google OAuth client ID(s) — required for Google recent-auth token verification. Omit to disable Google re-auth.                                                                   |
| `GOOGLE_CLIENT_IDS`  | no                               | —       | Google OAuth client ID(s) — required for Google recent-auth token verification. Omit to disable Google re-auth. Comma-separated; supersedes `GOOGLE_CLIENT_ID` when both are set. |

When neither `GOOGLE_CLIENT_ID` nor `GOOGLE_CLIENT_IDS` is set, `/auth/signup-policy` omits `'google'` from `providers` and the `provider=google` branch of `POST /auth/recent-auth-token` rejects every token with a generic 401. Boot is not blocked; the env-validation summary logs a single named warning so operators can correlate the symptom with the missing config.

### New files (Phase 10)

| File                                  | Purpose                                             |
| ------------------------------------- | --------------------------------------------------- |
| `src/auth/recent-auth.guard.ts`       | `RecentAuthGuard` + `issueRecentAuthToken()` helper |
| `test/recent-auth.guard.spec.ts`      | Unit tests: positive + 5 negative paths             |
| `test/roles-enforced.spec.ts`         | Meta-test: every route has @Roles or @Public        |
| `test/cross-tenant-isolation.spec.ts` | Service-layer scoping assertions                    |
| `docs/security/role-gating.md`        | Per-route role table (full audit)                   |

### Tests (Phase 10 additions)

| File                                  | Covers                                                                                                                                                                                |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/recent-auth.guard.spec.ts`      | Missing secret → 403; missing header → 401; malformed token → 401; expired → 401; wrong user → 403; tampered HMAC → 401; valid token → pass; `issueRecentAuthToken` helper round-trip |
| `test/roles-enforced.spec.ts`         | Every route has a decorator or is in the allowlist; ungated routes fail CI with exact route name                                                                                      |
| `test/cross-tenant-isolation.spec.ts` | WeightService, WaterService, FastingService scope queries to the requesting user only                                                                                                 |

### Future work (Phase 10)

- Migrate legacy `CoachGuard` / `CoachOrOwnerGuard` / `OwnerGuard` to `@Roles(...)` to eliminate the legacy-guard allowlist in `roles-enforced.spec.ts`.
- Apply `RecentAuthGuard` to `POST /admin/users/:id/promote` (role changes). The admin force-delete `POST /admin/users/:id/delete` carries it since B-608-13.
- Add biometric-auth token path on mobile (currently password-only).
- Consider a short-lived server-side nonce store to enable re-auth token revocation if 5-minute window is too wide.
