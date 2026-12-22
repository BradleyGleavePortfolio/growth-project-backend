# Incident Runbook: Secret Exposed

**Who this is for:** Bradley (and any operator managing The Growth Project backend).

**Plain-English summary:** This document tells you exactly what to do in the first 60 minutes after you suspect a secret has been exposed — meaning an API key, password, or signing key has potentially been seen by someone who should not have it. Move fast. The slower you act, the more damage can happen.

---

## First: stay calm, move quickly

A secret exposure is a serious incident but it is survivable. The most important thing is to revoke the secret immediately — before worrying about how it happened or who saw it.

**Do not:**

- Spend time investigating the root cause before revoking
- Post the secret value in Slack, email, or GitHub issues (even to describe it)
- Commit the secret to git to "preserve evidence"
- Wait to see if anyone misuses it

---

## Step 1: Identify what was exposed (1 minute)

Figure out which secret was exposed. Common scenarios:

| What happened                           | Which secret to revoke                                |
| --------------------------------------- | ----------------------------------------------------- |
| Secret committed to a git repo          | Whatever was in the commit — check `git log --all -p` |
| Accidentally pasted in Slack/email      | That specific key                                     |
| Error message shows a connection string | `DATABASE_URL` or `REDIS_URL`                         |
| Log line shows a JWT or bearer token    | `JWT_SIGNING_KEY` or `SUPABASE_SERVICE_ROLE_KEY`      |
| Old `.env` file found on a dev machine  | All secrets — assume all were exposed                 |
| Fly.io account compromised              | All secrets                                           |

---

## Step 2: Revoke immediately (minutes 2–10)

Do NOT wait for confirmation. Revoke now, investigate later. Use the `docs/runbooks/secrets-rotation.md` playbook for each secret, following the "rotate immediately" path.

### Fast revocation commands (copy-paste ready)

**JWT signing key compromised:**

```sh
# Generate new key
NEW_KEY=$(openssl rand -hex 32)

# Set immediately — do NOT set a "previous" key during an incident
# (you want the old key to stop working right now)
flyctl secrets set JWT_SIGNING_KEY="$NEW_KEY" -a backend-spring-lake-3890
flyctl secrets unset JWT_SIGNING_KEY_PREVIOUS -a backend-spring-lake-3890
```

Note: This will log out all users immediately. That is the correct behavior during an incident — better than an attacker using the compromised key.

**Database password compromised:**

1. Go to Supabase → Settings → Database → Reset database password (this invalidates all existing connections immediately)
2. Copy the new connection string
3. `flyctl secrets set DATABASE_URL="postgresql://new-url" -a backend-spring-lake-3890`

**Supabase service-role key compromised:**

1. Go to Supabase → Settings → API Keys → create a new secret key (`sb_secret_...`)
2. Save it as the GitHub Actions secret `SUPABASE_SERVICE_ROLE_KEY`, then run Fly Env Sync plan, then apply with `confirm=SET` and `deploy_staged=true` (not `flyctl`: the next apply would copy the old GitHub secret back)
3. Retire the leaked key ([Supabase API keys](https://supabase.com/docs/guides/api/api-keys)). A leaked `sb_secret_` key: delete it in Supabase → Settings → API Keys (this cannot be undone). A leaked legacy `service_role` JWT: creating a new key does not revoke it; only deactivating the legacy JWT keys (Supabase → Settings → API Keys → Legacy) retires it, and that also breaks installed mobile builds that still carry the legacy anon key. Waiting for those builds is the normal switch order, not a finished revocation, so decide that trade-off as part of the incident.

**Stripe key compromised:** (no command line)

1. Only when no one else can see the screen and nothing is recording or sharing it (no screen share, recording or remote session is on; Stripe shows the new key at once): open https://dashboard.stripe.com/apikeys in live mode, open the menu (three dots) of the secret key named `TGP production server`, click **Rotate key**, pick the expiration **Now** (a leak is the one case for Now: the old key is deleted at once, and Stripe calls fail until step 4), then click **Rotate API key**.
2. Click the new key to copy it (Stripe shows it only once) and paste it straight into the `production-secrets` environment secret `STRIPE_SECRET_KEY` (https://github.com/BradleyGleavePortfolio/growth-project-backend/settings/environments). Never paste it into chat, a PR, a ticket or a command line, or into an email or a document.
3. Back on Stripe's page, in **Add a note**, write where the key is saved, click **Rotate**, then leave the page. Copy any plain word so the key leaves the clipboard, and clear clipboard history as `docs/stripe-setup.md` section 2.2 step 7 says.
4. The operator runs **Fly Secrets Set (operator)**; it restarts the machines at once. As long as `.github/workflows/fly-secrets-set.yml` still writes `APP_STORE_URL` and `PLAY_STORE_URL`, the run also sets both store links back to the two `/download` pages. Right after it, set the App Store address again, and from launch day on the Google Play address too.
5. A leaked signing secret: roll it as `docs/stripe-setup.md` section 7 says for its destination, with the same screen guard, but with the expiry set to now (section 7: a leak is the one case for now). Destination 1 goes into `STRIPE_WEBHOOK_SECRET` through **Fly Secrets Set (operator)**, destination 2 into `STRIPE_CONNECT_WEBHOOK_SECRET` through **Fly Env Sync (operator)** with `deploy_staged=true`.

**Finance service token compromised:**

```sh
NEW_TOKEN=$(openssl rand -hex 32)
flyctl secrets set FINANCE_SERVICE_TOKEN="$NEW_TOKEN" -a backend-spring-lake-3890
# IMPORTANT: Also set this on the finance backend immediately
```

**All secrets compromised (worst case — assume full breach):**

```sh
# Do this in order (hardest/most critical first)
# 1. Database — first because data is most valuable
#    Go to Supabase and reset the database password, then:
flyctl secrets set DATABASE_URL="new-url" -a backend-spring-lake-3890

# 2. Supabase service role key
#    Create a new secret key in Supabase, save it as the GitHub secret SUPABASE_SERVICE_ROLE_KEY, run
#    Fly Env Sync plan, then apply with confirm=SET and deploy_staged=true (not flyctl). Then delete a
#    leaked sb_secret_ key; a leaked legacy service_role JWT is retired only by deactivating the legacy
#    JWT keys (Settings → API Keys → Legacy), which also breaks mobile builds on the legacy anon key.
#    See https://supabase.com/docs/guides/api/api-keys

# 3. JWT signing key (logs out all users)
flyctl secrets set JWT_SIGNING_KEY="$(openssl rand -hex 32)" -a backend-spring-lake-3890
flyctl secrets unset JWT_SIGNING_KEY_PREVIOUS -a backend-spring-lake-3890

# 4. Stripe: no command. Follow "Stripe key compromised" above: rotate the
#    secret key and roll each signing secret (expiry now) in the Stripe
#    Dashboard, save each new value as its production-secrets environment
#    secret, then the operator runs Fly Secrets Set (operator), and Fly Env
#    Sync (operator) with deploy_staged=true for STRIPE_CONNECT_WEBHOOK_SECRET.

# 5. Other secrets
flyctl secrets set PERPLEXITY_API_KEY="new..." -a backend-spring-lake-3890
flyctl secrets set FINANCE_SERVICE_TOKEN="$(openssl rand -hex 32)" -a backend-spring-lake-3890
```

---

## Step 3: Verify the app is still running (minute 10–15)

After revoking, confirm the app redeployed successfully:

```sh
# Should return JSON with "ok": true, plus process uptime and timestamp.
curl -fsS https://backend-spring-lake-3890.fly.dev/health
```

If the health check fails, check Fly logs:

```sh
fly logs -a backend-spring-lake-3890
```

---

## Step 4: Audit for misuse (minutes 15–60)

After the revocation, investigate whether the exposed secret was actually misused.

**For DATABASE_URL / SUPABASE_SERVICE_ROLE_KEY:**

Check Supabase logs for unusual queries or data exports:

- Supabase dashboard → Logs → Database logs
- Look for: bulk exports (`SELECT * FROM users`), deletions, or logins from unfamiliar IPs

**For STRIPE_SECRET_KEY:**

Check Stripe dashboard → Developers → Events:

- Look for: unexpected refunds, new customers, payment method changes, plan downgrades
- Sort by "most recent" and filter for the window when the key was exposed

**For JWT_SIGNING_KEY:**

Check for unusual admin actions in the audit log:

```sh
curl -s https://api.trygrowthproject.com/api/admin/reports/audit \
  -H "Authorization: Bearer YOUR_ADMIN_JWT" \
  -G --data-urlencode "since_days=1" | jq .
```

Look for: unknown user IDs, owner-role promotions, bulk data exports, GDPR deletion events.

**For FLY_API_TOKEN:**

Check GitHub Actions audit log:

- GitHub → Settings → Security → Audit log
- Filter for: `workflow_run`, unexpected deploys, changes to workflow files

---

## Step 5: Remove the exposed secret from wherever it was found

**Git commit:**

If the secret was committed to git, you must remove it from git history:

```sh
# This rewrites history — coordinate with Bradley before running
git filter-repo --path .env --invert-paths

# OR for a specific file
git filter-repo --path-match '<path-to-file-with-secret>' --invert-paths

# Force push (requires repo admin)
git push origin main --force
```

After force-pushing, anyone who has cloned the repo needs to re-clone it. The old commits are gone from the repo but may still exist in forks, GitHub search cache, or anyone's local clone. GitHub Support can help purge the cached content.

**Slack/email:**

Contact the channel admin to delete the message or email. Note: the exposure already happened — the goal is cleanup, not prevention at this point.

---

## Step 6: Record the incident

After the immediate response, write a brief incident report. This does not need to be formal — it just needs to capture what happened so it cannot happen again.

Minimum content:

- What secret was exposed
- When it was exposed (first known exposure time)
- How it was exposed (commit, paste, log line, etc.)
- When it was revoked
- Whether any misuse was detected

Store this in `docs/incidents/YYYY-MM-DD-secret-name-exposed.md` (create the folder if it doesn't exist). Do not include the secret value in the report.

---

## Step 7: Record the rotation in the audit log

```sh
curl -X POST https://api.trygrowthproject.com/api/admin/secrets/SECRET_NAME/rotation-log \
  -H "Authorization: Bearer YOUR_ADMIN_JWT" \
  -H "Content-Type: application/json" \
  -d '{"notes": "Incident response rotation — see docs/incidents/YYYY-MM-DD-..."}'
```

---

## After the incident: prevent recurrence

Common root causes and fixes:

| How it happened              | Prevention                                                                                   |
| ---------------------------- | -------------------------------------------------------------------------------------------- |
| `.env` file committed to git | Add `.env` to `.gitignore` immediately. Use `git secret` or similar tooling.                 |
| Pasted in Slack              | Use Slack's "secret" message type for sensitive values. Use 1Password shared vaults instead. |
| Logged in an error message   | Route all error messages through `redactSecrets()` from `src/common/redact-secrets.ts`.      |
| Old dev machine had access   | Revoke developer access when someone leaves; rotate shared secrets periodically.             |
| Exposed in an HTTP response  | Audit your API responses — never include raw connection strings or keys in API output.       |

---

## Emergency contacts

- Fly.io support: https://community.fly.io / support@fly.io
- Supabase support: https://supabase.com/support
- Stripe support: https://stripe.com/contact (use the "Security issue" category)
- Sentry support: https://sentry.io/contact/support/

---

_This incident runbook is part of Phase 10 (Secrets Rotation) of The Growth Project backend. Review and update it annually or after any incident._
