# invite-codes

Per-coach invite codes. Two coexisting models:

- **Default per-coach link** — `CoachProfile.invite_code`. One
  human-friendly code per coach. The Phase 1C surface and the URL the
  coach shares.
- **Legacy multi-row** `InviteCode` — supports `expires_at` and
  `max_uses`. Still honored on read; new flows prefer the default
  link.

A signup or attach call works against either source; preview /
validate / attach all probe `CoachProfile.invite_code` first and fall
back to `InviteCode` rows.

## Purpose

- Mint, list, revoke, and rotate invite codes.
- Preview a code publicly (coach name, business name, branding) so the
  signup screen and the public landing page can render a coach card
  before the user commits.
- Atomically attach a user to a coach when a code is redeemed (race-
  safe under concurrent redemption of the last seat).
- Carry the OWNER bypass — OWNERs cannot redeem their own coach
  invites and the validator refuses codes belonging to a non-coach
  user.

## Key files

| File                         | What it owns                                                                                           |
| ---------------------------- | ------------------------------------------------------------------------------------------------------ |
| `invite-codes.controller.ts` | `/coach/invite-codes*`, `/coaches/me/invite-link*`, `/invite/:code/preview`, `/auth/attach-coach-code` |
| `invite-codes.service.ts`    | Code generation, validate / preview, atomic attach, default-link create / regenerate                   |
| `invite-codes.dto.ts`        | `CreateInviteCodeDto`                                                                                  |

## Code shape

New codes are `TGP-XXXXXXX` (owner 138-8): seven characters from the
unambiguous alphabet `23456789ABCDEFGHJKMNPQRSTUVWXYZ` (no `0/O/1/I/L`),
31^7 ≈ 2.75×10^10 (~34.7 bits). Generation uses `crypto.randomInt` and
retries on `P2002` for the unique constraint on `code` / `invite_code`;
ten collisions in a row surfaces an internal error. Codes minted before
(`GP-XXXXXX`, 31^6) and owner vanity codes keep working on every path:
lookups use the stored string, never its shape.

Guessing is bounded by the A7 wrong-code limit
(`LoginThrottleResetService.guardInviteCodeLookup`): 60 wrong codes an
hour per network, and per account when signed in, shared by every public
lookup (preview, `/join`, `/invite`, validate, accept) and every route
that redeems a code. A network is one IPv4 address or one IPv6 /64
(`ipRateLimitBucket`), so rotating addresses inside one IPv6 block buys
no fresh budget.

## Endpoints

### Coach (authenticated)

| Method   | Path                                 | Behavior                                                                                               |
| -------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `POST`   | `/coach/invite-codes`                | Create a multi-use, optionally-expiring code                                                           |
| `GET`    | `/coach/invite-codes`                | List the caller's codes                                                                                |
| `DELETE` | `/coach/invite-codes/:id`            | Revoke (IDOR-checked)                                                                                  |
| `GET`    | `/coaches/me/invite-link`            | The default link (lazy create): `code`, `url`, `share_needs_get_paid` (see `GET /coach/codes`)         |
| `POST`   | `/coaches/me/invite-link/regenerate` | Rotate it (same answer); the old code is archived revoked, so a new signup with it gets `code_revoked` |

### Public

| Method | Path                    | Behavior                                               |
| ------ | ----------------------- | ------------------------------------------------------ |
| `GET`  | `/invite/:code/preview` | Coach card for a valid code; `{valid:false}` otherwise |

### Authenticated user (any role except OWNER)

| Method | Path                      | Behavior                                       |
| ------ | ------------------------- | ---------------------------------------------- |
| `POST` | `/auth/attach-coach-code` | Atomically link the caller to a coach via code |

The canonical attach path on the auth controller
(`/auth/attach-invite-code`) calls into the same service method and
is preferred for new clients.

## Validate / preview

`validate(code)` returns a structured `{ valid, coach_id, coach_name,
invite_code_id }` or `{ valid: false, reason }`. `previewCode` resolves
to a public-safe coach card (name, business name, branding) suitable
for unauthenticated callers. COACH-CARD-134: the card also carries the coach
consultation's `headline` (K1 headline, else the K1 `bio`) and `specialties`
(K2, known keys only, at most five), for CoachProfile codes and per-row
`InviteCode` invites alike; `null` and `[]` when the coach never answered.

Both refuse:

- Codes owned by a user whose role is no longer `coach` (defense
  against post-demotion redemption).

There is no coach plan or subscription check (owner TM-P1: no coach plans).

## Atomic attach (the ONE canonical writer)

`attachUserToCoachByCode(userId, code)` is the only code path that sets
`User.coach_id` from an invite code. `/auth/attach-invite-code`,
`/auth/select-role`, `/auth/signup-with-code`, `/auth/google` and
`/auth/apple` all delegate to it.

1. Trim and resolve the code to its coach (`CoachProfile` permanent code
   first, then `InviteCode` row) with **no** lifecycle checks yet. The typed
   form is tried exactly first, then upper-case, then with the dash after
   `TGP` or `GP` restored (`inviteCodeLookupCandidates`), so `tgpk7m2qx3`,
   `gp-bradley` and `GPBRADLEY` reach the stored code; everything after uses the stored
   code. `previewCode` (signup-screen check and `/join/<code>` landing) uses
   the same forms.
2. Refuse `owner` (`owner_cannot_redeem`) and `coach` / `sub_coach`
   (`coach_cannot_redeem`) — never demoted, never re-parented.
3. Redeemer already attached:
   - to the **same** coach → idempotent success `already_attached: true`:
     no write, no seat, no `INVITE_REDEEMED` event — even if the invite is
     now exhausted, expired or revoked (a retried single-use invite must
     succeed; attach state cannot change, so there is nothing to protect);
   - to a **different** coach → `409 already_attached_to_different_coach`.
4. New redemption: full lifecycle (revoked / expired / exhausted / coach
   role), then in ONE
   transaction on a fresh read: intended-recipient check
   (`invite_intended_email_mismatch`), capacity-conditional seat bump
   (`used_count < max_uses`), first-redeemer attribution
   (`accepted_by_user_id`), and the conditional attach
   `updateMany({ id, role: 'student', coach_id: null })`. A lost race rolls
   the seat back and resolves to `already_attached` (same coach) or 409.

Response contract for callers (mobile): `already_attached: true` means "this
client already belongs to this coach"; it is **not** a fresh redemption. A
returning Google/Apple sign-in that still carries a cached code gets
`invite_attached: true` from this replay path. The replay does not re-check
the coach's subscription, because it changes no state. Do not show
"you joined" UI or count a new client from it; only `already_attached: false`
is a new redemption.

### Every join carries one package (B-PACKAGE-135)

`join-package.ts` picks the package: the one bound to the code while usable, else the coach's oldest usable
package, else a free "Getting started" package made on first use. That one nobody chose, so it steps back
(JOIN-LINK-FREE-BE): while it is still free and still has that name, it is the default only for a coach with no
other usable package, and it is never made twice while one is usable. Free or prepaid: granted inside the attach
transaction (a failed grant rolls the attach back). Paid: no attach, no seat and no ledger row before the money is
there; the result carries `join.status: 'checkout_required'` and the app sends `join_code` to payment-intent or
subscription-intent (`paidJoinAllowed`). The purchase's entitlement attaches the client (`attachPaidJoinTx`). Every
result carries `join` (`invite_join` on the auth routes). Tests: `test/invite-grant.spec.ts` (B-PACKAGE-135 block).

The coach can turn on one free, live package for everyone who joins without paying (START-SELF:
`PUT /v1/coach/packages/:id/welcome` `{ on }`, `CoachPackage.welcome`, off at first). A free join for which nobody
picked a package is then given that one (`welcomeInstead`); a join that is paid stays paid, and a code with its own
package gives its own. Its meal plan stays out while one is in force, and its program starts when the training the
client has ahead is over (WELCOME-AFTER, `trainAfterRunning` in `src/packages/welcome-package.ts`): within a minute it
stands in the calendar behind it, and it goes along when the coach takes that training off or moves it
(`welcomeFollowsInTx`). After a yes among the health questions it waits the same way until the gentle program of the
consultation is over (`welcomeAfterInTx`). Proof: `test/rls/start-self-rls.spec.ts`.

PAID-JOIN-INVITE-BE: the code a paid join was allowed with stays on the purchase (`grant_metadata.join_code` as
stored, `join_invite_code_id` when it is an invite) and never with a `source`, which only free access has. The
transaction that attaches the client then takes a place of the invite and writes the ledger row, with the package
bought (`countPaidJoinTx`); a free trial counts when it starts. The money wins: an invite that was turned off, ran
out or was filled meanwhile still lets the client in and the ledger names them, `used_count` never goes over
`max_uses`, and the first `accepted_by_user_id` stays. A repeated notice, a renewal, a client who has a coach and a
purchase without a code write nothing. Tests: `test/rls/paid-join-invite-rls.spec.ts`.

JOINQUOTE: a paid join's `join.package.quote` is what that checkout charges this client (`packageQuote`, the
rule of the client package reads: their trial offer and the attempt the checkout would resume), read fresh on
every call; `null` when granted. Tests: `test/joinquote-144-join-quote.spec.ts`.

#ALM-E109: a paid join (`checkout_required`) also carries `join.options`, every package that code may buy:
`join.package` first (equal to it), then the coach's other usable paid packages oldest first (`created_at`,
`id`), each with its quote. An option whose quote overflows a date (a malformed cadence, `RangeError`) is left
out with one warning line naming the package and the error class, and the others still answer (`quoteEach`,
CODE-PACKAGES-FOLLOWUP-BE); any other error, and a throw on `join.package` itself, still fails the join, as before
(MONEY-FOLLOWUP-BE). Free packages are not listed (they take the grant path) and a granted answer has no
`options`. `paidJoinAllowed` accepts any listed package (`isJoinOption`). Tests:
`test/code-packages-pick-be.spec.ts`.

REFUND-WORDS-BE: `join.package` and each option carry `description`, the coach's own words on the plan as saved
(`null` without any), so that a client reads them, a refund rule with them, before paying. Only an account gets a
`join`: the public preview, check and accept of a code never carry one. Tests: `test/code-packages-pick-be.spec.ts`.

JOIN-LINK-FREE-BE: a client of this coach who enters the code again is never asked to pay for what is held. The
answer is `already_attached: true`, `join.status: 'granted'` and the package held: a listed one first, else the
oldest live one of this coach, also one the coach has archived, or a grant that waits for the agreement
(`heldJoin`). No seat and no ledger row is written and no second package is given; when the package held is the
free one the code gives, the grant path answers with that same row. A free or prepaid package the coach picked for
that code is still given. A client who holds nothing live, or only a plan that has ended and is no longer listed,
reads the `join` of a new client. Tests: `test/code-packages-pick-be.spec.ts`,
`test/rls/join-link-free-rls.spec.ts`.

LOCK-HOLDS-BE: a payment lock ends by paying, or by access the coach gives on purpose. While it stands, the
default package is answered and not given, by the same rule as `DunningLockoutGuard` and
`GET /v1/checkout/dunning` (`effectiveLock`). The free package that the set-up puts on the coach's own link is
the default too, not a pick (`givenOnPurpose`): a client who holds a live package reads that one and gets no second.
From the first day of an open payment `POST /v1/packages/:id/claim-free` and, for the default,
`POST /v1/invite-codes/:code/claim-grant` add nothing either: `409 PLAN_PAYMENT_OPEN` with the `purchase_id` of the
plan held. One rule for the three doors: `InviteGrantService.unpaidPlanBeside`.
Tests: `test/lock-holds-be.spec.ts`.

Tests: `test/invite-attach-idempotent-replay.spec.ts`,
`test/select-role-canonical-attach.spec.ts`,
`test/invite-attach-reliability.spec.ts`.

## Coach code tools (A2, flag `FEATURE_COACH_CODE_TOOLS`, default OFF)

`coach-code-tools.controller.ts` / `coach-code-tools.service.ts`. Every route
is `JwtAuthGuard + CoachGuard`, `@Roles('coach','owner')`, tenancy from
`req.user.id` only, and answers `404 coach_code_tools_disabled` while the
flag is off. `:id` is an `InviteCode` id or the literal `coach-link`.

| Method | Path                           | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------ | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/coach/codes`                 | Coach link first, then shareable codes (no single-recipient invites) with status (`active`, `retiring`, `revoked`, `expired`, `used_up`), `join_url` = `qr_payload` (`https://app.trygrowthproject.com/join/<code>`), package, lineage, exact ledger usage (`signups_total`, `signups_7d`) and `share_needs_get_paid`: it takes new clients and Get paid is not finished, free packages too (`share-readiness.ts`; left out if not read)      |
| `POST` | `/coach/codes`                 | Create a `TGP-XXXXXXX` code (unlimited, no expiry unless set; optional label, `max_uses`, `expires_at`, package + grant mode checked by `InviteGrantService.assertBindablePackage` and written in the same INSERT as the code). `Idempotency-Key` header (8-128 visible characters, else `400 idempotency_key_invalid`): a retry returns the first code (`replayed: true`)                                                                    |
| `POST` | `/coach/codes/:id/rotate`      | New code with the same settings, linked by `rotated_from_id`; the old one is revoked now (`grace_hours` 0, default) or keeps working until `now + grace_hours` (max 168). A retried rotate returns the existing successor. `coach-link` requires `expected_code` (the link on screen), archives the old link code as an InviteCode row (with `successor_code`) so it keeps resolving, and a retry returns the first successor without writing |
| `POST` | `/coach/codes/:id/revoke`      | Turn a code off (idempotent). The coach link can only be rotated (`409 coach_link_not_revocable`)                                                                                                                                                                                                                                                                                                                                             |
| `GET`  | `/coach/codes/signups?days=30` | Exact daily signups (1-90 days) in the coach's time zone (`CoachProfile.timezone`, else `America/Los_Angeles`), zero-filled, overall / `by_code` / `by_package`, with `unusual_today` (today >= 3 and >= 3x the trailing 7-day average) to catch a leaked code                                                                                                                                                                                |

Team Mode (`resolveTeamAttribution`, as the legacy create): an active team
sub-coach's codes are stored under the head coach with `invited_by_user_id` =
the sub-coach. A sub-coach lists, rotates, revokes and counts only their own
codes, has no coach link (`403 coach_link_head_coach_only`) and cannot put a
package on a code (`403 code_package_head_coach_only`, nothing written); the head coach
sees and manages every team code (`issued_by_user_id` in each view).

Every create / rotate / revoke writes an audit row (`invite_code.created`,
`invite_code.rotated`, `invite_code.revoked`). Rotating or revoking never
touches `User.coach_id`, so clients who already joined stay with the coach.

### Signup ledger (`InviteRedemption`, always on)

`attachUserToCoachByCode` writes one row per NEW redemption inside the attach
transaction (code string, `coach_link` / `invite_code`, the package bound at
that moment). Replays and refusals write nothing. RLS: the coach reads own
rows, owner reads all, no public writes, anon denied
(`20270302000000_coach_code_tools`). Counts start at deploy.

### Specific refusals for an existing code

A NEW redemption of a code that resolves to a coach but cannot take a signup
now answers `code_revoked`, `code_expired` (including the end of a rotation
grace window) or `code_exhausted` with copy that says what to do next.
Unknown codes stay `invite_code_invalid`; public preview / validate stay
collapsed to `{ valid: false }`.

## Security and tenancy rules

- Coach-management endpoints are gated by
  `JwtAuthGuard + CoachGuard`. CoachGuard is widened in Phase 1B so
  OWNER passes through.
- `revokeForCoach` checks the IDOR guard explicitly — a coach can
  only revoke their own codes. An invite whose every place is taken answers
  409 `invite_already_accepted` and stays as it is; a shared code with places
  left is turned off, joined or not.
- `previewCode` and `validate` deliberately collapse not-found,
  revoked, expired, max-uses-reached, and non-coach-role into a
  single `{ valid: false }` so callers cannot enumerate which case
  applies.
- The throttler is the only enumeration defense; raise it cautiously.

## Environment variables

| Var                      | Purpose                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| `PUBLIC_INVITE_BASE_URL` | Base URL surfaced on `/coaches/me/invite-link` (defaults to `https://app.tgp.com/join`). Required in prod/staging. |

## Failure modes

- `expires_at` in the past on create → 400 `expires_at must be in the
future`.
- 10 consecutive unique-constraint collisions on code generation →
  500 `Could not generate a unique invite code`. Astronomically
  unlikely; means the unique index or random source is broken.
- Concurrent redemption race lost → 400 `Invalid or expired invite
code`. The user can retry — the redemption is atomic per request.
- Coach has been demoted → preview / validate return
  `{ valid: false }`. Existing students keep their `coach_id`; only
  new redemptions are blocked.

## Tests

| File                                   | Covers                                                                              |
| -------------------------------------- | ----------------------------------------------------------------------------------- |
| `test/invite-codes.service.spec.ts`    | Mint, validate, preview, attach, race-loss, expired/revoked/max-uses, OWNER refusal |
| `test/invite-codes.controller.spec.ts` | Route guards, preview public path, IDOR on revoke                                   |

## Operational notes

- Rotating a coach's default link via `regenerate` does _not_ break
  existing clients on that coach's roster — `coach_id` on the
  `User` row is the durable link. Only future redemptions of the old
  code stop resolving.
- The legacy `InviteCode` rows are kept for the per-link analytics
  story (limited-seat onboarding cohorts). Default-link redemption
  does not write to that table.
- The `/api/invite/:code/preview` JSON route lives alongside the
  unprefixed HTML landing under `/invite/:code` (see
  [`../invite-landing/README.md`](../invite-landing/README.md)).
