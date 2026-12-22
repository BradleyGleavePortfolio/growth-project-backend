# Secrets Rotation Runbook

**Who this is for:** Bradley (and any operator who manages The Growth Project backend).

**Plain-English summary:** This document tells you how to rotate (change) every secret the app uses, step by step. A "secret" is a password, API key, or signing key that the backend needs to work. Rotating a secret means generating a new one, putting it in the right place, and making sure the old one stops working. All of this happens with zero downtime — users will not notice.

**Time required per secret:** 5–15 minutes of commands + up to 24 hours of waiting for JWT keys.

---

## Before you start

You need:

- `flyctl` installed and logged in: `fly auth login`
- Access to the Fly app `backend-spring-lake-3890`
- Your admin JWT token (from logging into the app as an owner)
- Access to each provider's dashboard (Stripe, Supabase, Sentry, etc.)

If you do not have `flyctl`, install it: https://fly.io/docs/hands-on/install-flyctl/

---

## How to set a secret in Fly

Every secret in this playbook is set the same way:

```sh
flyctl secrets set SECRET_NAME="the-new-value" -a backend-spring-lake-3890
```

Fly redeploys the app automatically after you set secrets. You do not need to do anything else to make the new secret active.

To see which secrets are currently set (names only, not values):

```sh
flyctl secrets list -a backend-spring-lake-3890
```

---

## How to record a rotation in the audit log

After every rotation, record it so the `/admin/secrets/status` endpoint stays up to date:

```sh
curl -X POST https://api.trygrowthproject.com/api/admin/secrets/SECRET_NAME/rotation-log \
  -H "Authorization: Bearer YOUR_ADMIN_JWT" \
  -H "Content-Type: application/json" \
  -d '{"notes": "Reason for this rotation"}'
```

Replace `SECRET_NAME` with the exact name (e.g. `JWT_SIGNING_KEY`).

---

## Secret-by-secret playbook

---

### JWT_SIGNING_KEY

| Field            | Details                                                                                  |
| ---------------- | ---------------------------------------------------------------------------------------- |
| **Purpose**      | Signs internal JWT tokens. If someone gets this key, they can forge any user's identity. |
| **Cadence**      | Every 90 days                                                                            |
| **Tier**         | Critical — rotate immediately if exposed                                                 |
| **Who knows it** | Bradley only (stored in Fly secrets)                                                     |

**How to generate a new key:**

```sh
openssl rand -hex 32
```

This prints a 64-character hex string. That is your new key.

**Zero-downtime rotation (takes 24 hours):**

The app supports dual-key rotation — it accepts tokens signed with EITHER the current key OR the previous key for a 24-hour window. This means no one gets logged out.

```sh
# Step 1: Set new key + move old key to "previous" (do both in one command)
flyctl secrets set \
  JWT_SIGNING_KEY="<new-key-from-openssl>" \
  JWT_SIGNING_KEY_PREVIOUS="<your-current-key>" \
  -a backend-spring-lake-3890
```

```sh
# Step 2: Wait 24 hours. New tokens are being signed with the new key.
#         Old tokens (signed with the old key) are still accepted.
```

```sh
# Step 3: After 24 hours, retire the old key
flyctl secrets unset JWT_SIGNING_KEY_PREVIOUS -a backend-spring-lake-3890
```

**Or, use the helper script:**

```sh
npx ts-node scripts/secrets/rotate-jwt.ts
```

This generates the key and prints every command for you, step by step.

**Verify:**

```sh
# Should show JWT_SIGNING_KEY set, JWT_SIGNING_KEY_PREVIOUS absent
flyctl secrets list -a backend-spring-lake-3890 | grep JWT
```

**What breaks if it's wrong:** Every user gets logged out immediately (all JWTs fail verification). The fix is to set the correct key and redeploy.

**Rollback:** Re-set the old value: `flyctl secrets set JWT_SIGNING_KEY="<old-value>" -a backend-spring-lake-3890`

---

### JWT_SIGNING_KEY_PREVIOUS

| Field            | Details                                                                      |
| ---------------- | ---------------------------------------------------------------------------- |
| **Purpose**      | Temporary second JWT key, active only during a 24h rotation window.          |
| **Cadence**      | Set/unset during every JWT_SIGNING_KEY rotation — not independently rotated. |
| **Tier**         | Critical                                                                     |
| **Who knows it** | Bradley only                                                                 |

This secret is set as part of JWT_SIGNING_KEY rotation (see above) and cleared 24h later. You should never have both `JWT_SIGNING_KEY` and `JWT_SIGNING_KEY_PREVIOUS` set for longer than 24h.

---

### DATABASE_URL

| Field            | Details                                                                       |
| ---------------- | ----------------------------------------------------------------------------- |
| **Purpose**      | Postgres connection string. The app cannot read or write any data without it. |
| **Cadence**      | Every 180 days, or immediately if exposed                                     |
| **Tier**         | Critical — if exposed, all user data is at risk                               |
| **Who knows it** | Bradley + anyone with Supabase dashboard access                               |

**How to rotate:**

Supabase lets you reset the database password in Settings → Database → Reset database password.

1. Go to Supabase dashboard → your project → Settings → Database
2. Click "Reset database password"
3. Copy the new connection string (use the "Session pooler" URL)
4. Set it in Fly:

```sh
flyctl secrets set DATABASE_URL="postgresql://postgres.xxx:NEW_PASSWORD@aws-0-us-east-1.pooler.supabase.com:5432/postgres" \
  -a backend-spring-lake-3890
```

**What breaks if it's wrong:** The app crashes on boot with a Prisma connection error. All API calls fail with 500.

**Rollback:** Re-set the previous connection string while you investigate.

**Important:** DATABASE_URL contains your Postgres password. Never paste it into Slack, email, or a GitHub issue.

---

### SUPABASE_SERVICE_ROLE_KEY

| Field            | Details                                                                                    |
| ---------------- | ------------------------------------------------------------------------------------------ |
| **Purpose**      | Supabase admin key that bypasses Row-Level Security. Used for server-side user management. |
| **Cadence**      | Every 90 days, or immediately if exposed                                                   |
| **Tier**         | Critical — bypass of all database security rules                                           |
| **Who knows it** | Bradley only                                                                               |

**How to rotate:**

Fly copies this value from the GitHub Actions secret of the same name through Fly Env Sync (`docs/runbooks/launch-flags.md`, "Supabase API keys"). Never set it with `flyctl`: the next apply copies the GitHub secret back.

1. Go to Supabase dashboard → your project → Settings → API Keys and create a new secret key (`sb_secret_...`)
2. Save it as the GitHub Actions secret `SUPABASE_SERVICE_ROLE_KEY`
3. Run Fly Env Sync: plan, then apply with `confirm=SET` and `deploy_staged=true`, then plan again
4. Retire the old key in Supabase → Settings → API Keys: delete an old `sb_secret_` key (this cannot be undone). A legacy `service_role` JWT stays valid until the legacy JWT keys are deactivated, which waits for the mobile builds (`docs/runbooks/launch-flags.md`, "Supabase API keys", step 5)

**What breaks if it's wrong:** Any endpoint that calls Supabase Admin API (user creation, user deletion, auth admin) returns 500. Normal user-facing auth (JWT verification via JWKS) is unaffected.

**Rollback:** only before the old key is retired, and only to an active, uncompromised `sb_secret_` key: save it in the GitHub secret again, then plan and apply with `confirm=SET` and `deploy_staged=true`. A deleted key cannot be restored and the plan refuses a legacy JWT, so in every other case create a fresh secret key and use the same path.

---

### STRIPE_SECRET_KEY

| Field            | Details                                                            |
| ---------------- | ------------------------------------------------------------------ |
| **Purpose**      | Stripe API key for processing payments and subscriptions.          |
| **Cadence**      | Every 180 days, or immediately if exposed                          |
| **Tier**         | Critical — can initiate refunds, create charges, read payment data |
| **Who knows it** | Bradley only                                                       |

**How to rotate:** no command line; the value goes only into the GitHub environment secret.

1. Only when no one else can see the screen and nothing is recording or sharing it (no screen share, recording or remote session is on; Stripe shows the new key at once): open https://dashboard.stripe.com/apikeys in live mode, open the menu (three dots) of the secret key named `TGP production server`, then click **Rotate key**.
2. Pick an expiration that leaves time for step 5 (both keys work until then, up to 7 days), never **Now**: Now deletes the old key at once, and every Stripe call fails until step 5. The one case for Now is a leak (`docs/runbooks/incident-secrets-leak.md`). Then click **Rotate API key**.
3. Click the new key to copy it (Stripe shows it only once) and paste it straight into the `production-secrets` environment secret `STRIPE_SECRET_KEY` (https://github.com/BradleyGleavePortfolio/growth-project-backend/settings/environments). Never paste it into chat, a PR, a ticket or a command line, or into an email or a document.
4. Back on Stripe's page, in **Add a note**, write where the key is saved (for example, GitHub production-secrets), click **Rotate**, then leave the page. Copy any plain word so the key leaves the clipboard, and clear clipboard history as `docs/stripe-setup.md` section 2.2 step 7 says. If anyone else may have seen the key, or a screen share, recording or remote session was on, treat it as leaked: tell the operator it was seen (never the key) and follow `docs/runbooks/incident-secrets-leak.md` ("Stripe key compromised") at once.
5. The operator runs **Fly Secrets Set (operator)**; it restarts the machines at once. As long as `.github/workflows/fly-secrets-set.yml` still writes `APP_STORE_URL` and `PLAY_STORE_URL`, the run also sets both store links back to the two `/download` pages. Right after it, set the App Store address again, and from launch day on the Google Play address too.
6. At the expiration picked in step 2, the old key stops working.

**What breaks if it's wrong:** All Stripe calls fail. Billing endpoints return 500.

**Rollback:** until the old key expires it still works, so a failed run leaves payments working: fix the environment secret and run **Fly Secrets Set (operator)** again. In live mode Stripe never shows the old key again, so it cannot be put back.

---

### STRIPE_WEBHOOK_SECRET

| Field            | Details                                                                              |
| ---------------- | ------------------------------------------------------------------------------------ |
| **Purpose**      | Validates that webhook events from Stripe are genuine. Prevents fake payment events. |
| **Cadence**      | Every 180 days, or if the webhook endpoint is recreated                              |
| **Tier**         | High                                                                                 |
| **Who knows it** | Bradley only                                                                         |

**How to rotate:** follow `docs/stripe-setup.md` section 7, one destination at a time. Destination 1 (Your account) goes into `STRIPE_WEBHOOK_SECRET` through **Fly Secrets Set (operator)**; destination 2 (Connected accounts) has its own secret, `STRIPE_CONNECT_WEBHOOK_SECRET`, through **Fly Env Sync (operator)** with `deploy_staged=true`. No command line.

**What breaks if it's wrong:** Stripe webhook events (subscription changes, payment completions) are rejected with 400. Billing state stops updating.

---

### SENTRY_DSN

| Field            | Details                                                                                                                |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------- |
| **Purpose**      | Sentry project identifier for error reporting. Not a secret in the traditional sense but rotating it is good practice. |
| **Cadence**      | Every 365 days                                                                                                         |
| **Tier**         | Standard                                                                                                               |
| **Who knows it** | Bradley + anyone with Sentry dashboard access                                                                          |

**How to rotate:** no command line; Fly Secrets Set (operator) rewrites `SENTRY_DSN` from the environment secret on every run, so a value set any other way is overwritten.

1. Go to Sentry dashboard → your project → Settings → Client Keys (DSN)
2. Generate a new DSN (or revoke the current one and get the new value)
3. Save it as the `production-secrets` environment secret `SENTRY_DSN` (https://github.com/BradleyGleavePortfolio/growth-project-backend/settings/environments, the pencil next to it).
4. The operator runs **Fly Secrets Set (operator)**; it restarts the machines at once. As long as `.github/workflows/fly-secrets-set.yml` still writes `APP_STORE_URL` and `PLAY_STORE_URL`, the run also sets both store links back to the two `/download` pages. Right after it, set the App Store address again, and from launch day on the Google Play address too.

**What breaks if it's wrong:** Errors stop being reported to Sentry. The app continues to work normally.

---

### FLY_API_TOKEN

| Field            | Details                                                                     |
| ---------------- | --------------------------------------------------------------------------- |
| **Purpose**      | Allows GitHub Actions to deploy to Fly automatically on every `main` merge. |
| **Cadence**      | Every 90 days                                                               |
| **Tier**         | High — can deploy arbitrary code to production                              |
| **Who knows it** | Bradley (stored as a GitHub Actions secret, not a Fly secret)               |

**How to rotate:**

1. Generate a new deploy token:

```sh
fly tokens create deploy -a backend-spring-lake-3890
```

2. Copy the token (starts with `fo1_`)
3. Go to GitHub → BradleyGleavePortfolio/growth-project-backend → Settings → Secrets and variables → Actions
4. Find `FLY_API_TOKEN` and click "Update"
5. Paste the new token
6. Save

**What breaks if it's wrong:** Deployments stop working. Every `main` push shows a red CI failure on the "Fly Deploy" workflow. The app itself keeps running — it just won't get updates.

**Rollback:** Generate another token and update the GitHub secret again.

---

### PERPLEXITY_API_KEY

| Field            | Details                                             |
| ---------------- | --------------------------------------------------- |
| **Purpose**      | Perplexity AI API key used for the AI chat feature. |
| **Cadence**      | Every 180 days                                      |
| **Tier**         | Standard                                            |
| **Who knows it** | Bradley only                                        |

**How to rotate:**

1. Go to Perplexity API settings → API keys
2. Generate a new key
3. Set it in Fly:

```sh
flyctl secrets set PERPLEXITY_API_KEY="pplx-..." -a backend-spring-lake-3890
```

**What breaks if it's wrong:** AI chat falls back to a deterministic responder. No crashes.

---

### FINANCE_SERVICE_TOKEN

| Field            | Details                                                                                                                 |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| **Purpose**      | Bearer token for service-to-service calls between the fitness and finance backends. Must be identical on both backends. |
| **Cadence**      | Every 90 days                                                                                                           |
| **Tier**         | Critical                                                                                                                |
| **Who knows it** | Bradley only (must be set on both backends simultaneously)                                                              |

**How to rotate:**

1. Generate a new shared token:

```sh
openssl rand -hex 32
```

2. Set it on BOTH backends at the same time:

```sh
# Fitness backend
flyctl secrets set FINANCE_SERVICE_TOKEN="<new-token>" -a backend-spring-lake-3890

# Finance backend (replace with your finance app name)
flyctl secrets set FINANCE_SERVICE_TOKEN="<new-token>" -a backend-finance-app-name
```

**What breaks if it's wrong:** The `/admin/federation/*` endpoints return 503. The fitness and finance backends cannot communicate.

---

## Viewing current rotation status

```sh
# Check all secrets — which are stale, when they were last rotated
curl -s https://api.trygrowthproject.com/api/admin/secrets/status \
  -H "Authorization: Bearer YOUR_ADMIN_JWT" | jq .
```

Or run the staleness check script:

```sh
DATABASE_URL="$DATABASE_URL" npx ts-node scripts/secrets/check-staleness.ts
```

---

## Quick reference: flyctl commands

```sh
# List all secrets (names only, not values)
flyctl secrets list -a backend-spring-lake-3890

# Set a secret
flyctl secrets set SECRET_NAME="value" -a backend-spring-lake-3890

# Remove a secret
flyctl secrets unset SECRET_NAME -a backend-spring-lake-3890

# Set multiple secrets at once (one Fly deploy)
flyctl secrets set KEY1="val1" KEY2="val2" -a backend-spring-lake-3890
```

---

## After any rotation

1. Set the secret in Fly (commands above)
2. Wait for Fly to redeploy (~2 minutes)
3. Check the app is healthy: `curl https://api.trygrowthproject.com/api/health`
4. Record the rotation: `POST /admin/secrets/:name/rotation-log`

---

_This runbook was generated as part of Phase 10 (Secrets Rotation) of The Growth Project backend. Last updated: 2026-05-08._
