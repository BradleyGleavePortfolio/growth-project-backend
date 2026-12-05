# Changelog

All notable changes to `growth-project-backend` are recorded here. Entries are grouped by phase; latest phase is at the top.

---

## Team Mode v1 — ADR-0001 §10 resolved (2026-05-10)

**Branch:** `feat/team-mode-foundation-rfc` (PR #118)

### What shipped

- **Sub-coach assignment surface**: `POST /team/sub-coaches`, `GET /team/sub-coaches`, `DELETE /team/sub-coaches/:subCoachId`. All endpoints carry per-route `@UseGuards(JwtAuthGuard, CoachGuard)` matching the Sprint B v2.1 pattern. Writes throttled at 30/min.
- **Curated audit feed**: `GET /team/audit-events` with cursor pagination, `event_kind` / `target_client_id` / date-range filters. Default page size 50, max 200. The 15 enum values in `TeamAuditEventKind` (session_held, message_sent, plan_assigned, checkin_logged, macro_target_set, meal_plan_assigned, workout_assigned, client_progress_logged, sub_coach_assigned, sub_coach_removed, client_reassigned, invite_sent_by_sub_coach, tier_changed, staff_seat_added, staff_seat_removed) deliberately bound the surface — not a CRUD firehose.
- **Stripe staff seats**: Pro tier adds one `subscription_item` (quantity = 1) per sub-coach. Removal deletes the item. Idempotency keys on both calls. Enterprise tier creates the assignment row but skips the Stripe call (included). When `STRIPE_SECRET_KEY` or `STRIPE_PRICE_STAFF_SEAT` is unset, the local row + audit events still land and the Stripe call is skipped with a logged warning.
- **Tier gate**: `TeamModeTierResolverService` resolves tier from `CoachSubscription.stripe_price_id` via env-var mapping. Pro and Enterprise pass; Growth and unknown receive a 403 with `{ kind: 'team_mode_locked', current_tier, required_tier: 'pro', upsell_url: '/pricing' }`. Defence in depth at both controller and service.
- **Sub-coach client invites (Q5)**: `InviteCodesService.createForCoach` auto-detects sub-coach context via a `TeamSubCoachAssignment` lookup. Invite is then attributed: `coach_id` is set to the head coach (so existing tenancy + signup flows keep working) and `invited_by_user_id` is the sub-coach. A matching `invite_sent_by_sub_coach` audit event is written best-effort.
- **Many-to-2 sub-coach relationship (Q2)**: A sub-coach may be assigned under up to 2 head coaches at once. Enforced at the service layer (clean 409 envelope) AND by a Postgres trigger `enforce_subcoach_head_cap()` so a concurrent double-write cannot exceed the cap.
- **Removal auto-reassigns clients (Q3)**: Removal flips `User.coach_id` from sub-coach to initiating head coach for every active student in a single Prisma transaction, writes one `client_reassigned` audit event per reassigned client, plus a `sub_coach_removed` summary event and a `staff_seat_removed` event when a Stripe item id was attached. Stripe failure does not roll back the local archive — the error is recorded in audit metadata for ops reconciliation.
- **2 new tables + 1 enum + 1 column**: `TeamSubCoachAssignment`, `TeamAuditEvent`, `TeamAuditEventKind` (15-value Postgres enum), `InviteCode.invited_by_user_id` (nullable, FK to User, ON DELETE SET NULL). Migration `20260510000000_add_team_mode/`. Additive only.
- **Validation**: `event_kind` query param validates against the 15-value enum and returns 400 (BadRequest) with `{ kind: 'invalid_event_kind', allowed: [...] }` on mismatch.
- **Env vars** (set in production): `STRIPE_PRICE_GROWTH`, `STRIPE_PRICE_PRO`, `STRIPE_PRICE_ENTERPRISE`, `STRIPE_PRICE_STAFF_SEAT`. Documented in `.env.example` and `docs/architecture/adr-0001-team-mode-foundation.md` §10a.

### Tests

129 suites, 1237 passing, 0 failing (was 1103 baseline post-Sprint-B-v2.1; +101 from this PR's five new specs, +28 absorbed from AI Gateway #140 rebase, +5 from audit-fix specs).

### Out of scope (deliberate)

- Pro → Enterprise mid-flight tier upgrade is not handled in v1 (existing line items remain billable until removed). v2 follow-up.
- The broader 6-role permission matrix (`team_owner`, `setter`, `ops`, etc.) is preserved as documentation in `src/common/team-mode/` but not yet wired into the v1 runtime.
- Mobile screens for sub-coach add/remove are Sprint B-2 work.

### Known limitation

- The `enforce_subcoach_head_cap()` trigger has a millisecond race window under PostgreSQL `READ COMMITTED` if two concurrent inserts both observe `head_count = 1` for the same sub-coach. Recoverable by an admin archiving one row. Follow-up: add `SELECT … FOR UPDATE` on existing rows inside the trigger or escalate isolation.

---

## Phase 9 — Notifications Matrix (2026-05-07)

**Branch:** `feat/phase-9-notifications-matrix`

### What shipped

- **Notification center API**: `GET /notifications` (paginated, cursor-based, unread filter), `POST /notifications/:id/read`, `POST /notifications/mark-all-read`
- **Notification preferences API**: `GET /notifications/preferences`, `PATCH /notifications/preferences` — replaces Phase 6B `PUT` with semantically correct `PATCH`; 27 per-kind-per-channel flags plus global `muted` toggle
- **7 emitters** in `src/notifications/emitters/`:
  - `milestone-reached` — client hits a personal body/streak/build-week milestone
  - `message-received` — coach sends a message to a client
  - `missed-checkin` — client misses 3+ consecutive check-ins (notifies both client and coach)
  - `weight-trend-alert` — multi-day weight trend detected
  - `checkin-submitted` — client submits daily check-in (notifies coach)
  - `build-week-day-unlocked` — coach approves a gate and next day opens
  - `coach-alert` — mirrors `CoachAlert` table entries into the unified inbox
- **Email digest**: Handlebars templates for client daily, coach daily, client weekly, coach weekly. Templates in `src/notifications/templates/`
- **Digest cron jobs** (`DigestScheduler`): three configurable cron schedules; idempotency enforced via `NotificationDigestLog` unique constraint on `(user_id, digest_kind, window_date)`
- **2 new DB tables**: `Notification` (in-app inbox), `NotificationDigestLog` (idempotency guard)
- **Extended `NotificationPreferences`**: 27 new boolean columns (9 kinds × 3 channels) + `muted` global flag
- **Push rate limiting**: 1 push per user per kind per 60 seconds (in-process; Redis path documented for scale)
- **Privacy**: digest bodies use first names only; no weight/income/financial data from other users in any notification
- **READMEs**: `src/notifications/README.md` (full matrix, endpoint table, model table, env vars, tests), `src/notifications/templates/README.md`

### Migrations

- `prisma/migrations/20260507000000_add_notification_center/migration.sql` — adds `Notification` table, `NotificationDigestLog` table, 28 new columns on `NotificationPreferences`

### New env vars

| Var | Default | Notes |
|---|---|---|
| `EMAIL_DIGEST_CLIENT_ENABLED` | `on` | Set to `off` to disable |
| `EMAIL_DIGEST_COACH_ENABLED` | `on` | Set to `off` to disable |
| `CLIENT_DAILY_CRON` | `0 7 * * *` | UTC cron |
| `COACH_DAILY_CRON` | `0 6 * * *` | UTC cron |
| `WEEKLY_DIGEST_CRON` | `0 8 * * 0` | UTC cron, Sunday |
| `EMAIL_FROM_ADDRESS` | `noreply@thegrowthproject.app` | Sender address |
| `EMAIL_TRANSPORT` | `log` | `resend`, `sendgrid`, `postmark`, or `log` |
| `RESEND_API_KEY` | — | When `EMAIL_TRANSPORT=resend` |
| `SENDGRID_API_KEY` | — | When `EMAIL_TRANSPORT=sendgrid` |
| `POSTMARK_SERVER_TOKEN` | — | When `EMAIL_TRANSPORT=postmark` |
| `APP_URL` | `https://app.thegrowthproject.app` | Client digest CTA |
| `CONSOLE_URL` | `https://console.thegrowthproject.app` | Coach digest CTA |

### Follow-ups

- Wire real APNs/FCM SDK in `NotificationsService.pushToCoach` once `User.push_token` column is added
- Migrate in-process push rate-limit to Redis for multi-replica deployments
- Add `GET /notifications/digest-log` (owner-only) for send-history inspection

---

## [0.1.1](https://github.com/BradleyGleavePortfolio/growth-project-backend/compare/v0.1.0...v0.1.1) (2026-12-05)


### Features

* [195] SET-ASKED-BE — each logged set keeps what the plan asked that day ([fce4538](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/fce45387162013c78c31d46e988b3d3526a924c2))
* [198] ROMAN-HOLD — report target for a Roman reply (server half) ([d55dd48](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d55dd48f30128231e6d878e545fccf05d293a178))
* [199] MONEY-DAILY — the money check runs every day over every purchase and tells the owner clean or needs review ([491ed11](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/491ed1176868d9305c530867f094d21bbbade834))
* [202] MONEY-ALARM-BE — the daily money check's own status route and alarm ([76a1de0](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/76a1de0cf3c4b84ee909ffe593e6004c4878c93e))
* [203] CHECKIN-DRAFT-BE — Roman drafts a coach's reply to one check-in, sent only on the coach's Send ([d35b77d](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d35b77dbce1049b788edc9720e53508af617752c))
* [203] COACH-ROW-CHAT-BE — a coach's message push names its client by id ([7e25bd4](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7e25bd464b043fefd600f9c1520ee3edc6d6ee9d))
* [203] COMMUNITY-DM-FORMER-REACH-BE — a former client finds their DM thread with the old coach, and the coach's list names them (server) ([fd1ff3c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/fd1ff3ce2d236109c49af4485301a603daf4425a))
* [203] COMMUNITY-DM-RULES-BE — community DMs on by default; a coach and a former client keep their thread ([70bf9b7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/70bf9b7cff98e0b2f39776ee7bd00f8894cc762a))
* [203] CRISIS-TEXT-BE — community text goes through Roman's crisis check ([33d4f1d](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/33d4f1d6ee4238b7fee4deac2634c596e47bfb57))
* [203] CRISIS-TEXT-BE step 2 — one method runs the word list and the crisis check ([5f5d041](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/5f5d041c6dbfb59d6fab03f4c389396aab9c654d))
* [203] CRISIS-TEXT-BE step 3 — wire all 8 write paths; the answer carries crisis_flag ([743f4a0](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/743f4a0e31d8cffe209806156f1b923598395268))
* [203] CRISIS-TEXT-BE step 4 — urgent staff alert in generic words, ids only ([cda4ee4](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/cda4ee4b73d605551b9e5252e707bc3bb7475fde))
* [203] CRISIS-TEXT-BE step 5 — COMMUNITY_CRISIS_CHECK_ENABLED switch (unset = on) ([35feb5b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/35feb5bfd5067d0ccd3758160caba412d7e3f6df))
* [203] CRISIS-TEXT-BE step 6 — crisis sentences live once in ai-crisis-router ([#202](https://github.com/BradleyGleavePortfolio/growth-project-backend/issues/202)-S5) ([ca61352](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/ca6135276e4f2b6e8e2412fad0333731316e4db7))
* [203] LOCKED-SECTIONS-BE — a member's list shows a locked stub for a section or space she cannot open (Style 3) ([879a7a1](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/879a7a1dd64920d06481e93bfb5436a1c25f6ea4))
* [203] MEAL-PHOTO-BE — a meal photo saved with the food entry, seen by the coach (server) ([6633df3](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6633df37da1beb7766eaa213b62881cc5f468c5f))
* [203] MEAL-PLAN-NOTICE-BE — a client is told once per burst when their coach changes their meal plan, and the tap opens the plan ([6d8c709](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6d8c7093908b41f9e9eb4b80452585e3f10da22a))
* [203] WORKOUT-REFUSAL-CODES-BE — a refused workout answers with a reason code and a plain next step ([1a052ef](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1a052ef2b32165fe39940c5a0db610488019780f))
* [204] BUILD-1253 — a former client finds their DM thread with the old coach, and the coach's list names them (server) ([3629dfa](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/3629dfada0ad27d39383425203ac038016188b68))
* [alm] COACH-SPACE-SETTINGS-BE — both setup spaces stored as default spaces, Replies in threads per space and a first-run flag (no member-DM switch, 203-D80) ([540779e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/540779ef2a5bc703e81177cc0686b972206785f4))
* [alm] COMMUNITY-ACTIVITY-BE — the Activity feed (all, mentions, replies), paged, with a read marker ([54ee465](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/54ee46577f914f879ad199fca9bc26d05f429adb))
* [alm] COMMUNITY-LAYERS-BE — a coach puts spaces inside sections, up to 3 levels deep, and saves the layout in one call ([0050ccc](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/0050ccc4515d2b88826c82d67283f9885f11d36f))
* [alm] COMMUNITY-PACKAGE-REACH-BE — how many of a coach's clients a package space would open to (the number behind "{n} clients get access now") ([be7f52c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/be7f52c2f5a19226bbe1ba852416b5facd1d47b5))
* [alm] COMMUNITY-PUBLIC-SPACES-BE — a public space takes people in by link (one invite link per public space, mint and reset; join by link) ([8c0cafa](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8c0cafa4651ddfc2aa9dec5f1d678cfe5d81abb2))
* [alm] COMMUNITY-SEARCH-BE — search one community for the spaces, people and messages the person may read now ([106d9c5](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/106d9c55dee64746dbe423b2ed7a5d28cffd28df))
* [alm] DM-FORMER-COACH-BE — /me names the former coach and keeps only the most recent ([96b091e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/96b091e19c31ee2a47d3f791403e700cd8ef9843))
* [alm] DM-FORMER-COACH-BE — /me names the former coach and keeps only the most recent ([ef242cf](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/ef242cffafb92ccf41bac2fdc0d2479ee75f427a))
* [alm] DM-PARITY-CC-SWITCH-BE — server switch messaging_space_rows_off, off by default, puts the old coaching chat screens back without a store build ([508d30f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/508d30f387202543a175afc76b12e77068b65b30))
* [alm] PLAN-SWAPS-MACROS-BE — each swap on today's meal plan carries its carbs and fat (C2 Style C) ([e2f82f0](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e2f82f0810aad592157695728e4c1f2d0542b39b))
* a meal photo kept with one food entry, seen by the client's coach (MEAL-PHOTO-BE) ([dc4bc53](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/dc4bc539152ebf9653b396c1b009c9f8439494de))
* **check-ins:** one reply draft per check-in, sent only on the coach's Send ([023ad02](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/023ad02f7a5e61ee224c4080e190618a441b5427))
* **check-ins:** start the check-in reply draft lane ([8eefcc8](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8eefcc8401c486f2e5d71fc0655974f3d266b75a))
* COMMUNITY-ACTIVITY-BE the Activity feed (all, mentions, replies), paged, with a read marker ([6711021](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6711021e8b337e3326bdacc9cec43ad484a0cb88))
* COMMUNITY-LAYERS-BE — spaces sit inside sections up to 3 levels; one call saves the layout ([af72e83](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/af72e83411c6444dabbba9d2deb60a233b56f489))
* COMMUNITY-LAYERS-BE down migration for 20270502011730 (R106: drops the triggers, the function and the parent link) ([c7dce74](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c7dce748ed45abecaf5ded45b50681420c3585fb))
* COMMUNITY-PUBLIC-SPACES-BE — a public space takes people in by link: the coach mints or resets the link, a signed-in client joins with it ([b64030b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b64030b972ed93267b091d23413bef4c0c5e93dd))
* COMMUNITY-PUBLIC-SPACES-BE — migration 20270502012400: one invite link per public space, its join records, row security, and the link follows the space ([8c675f5](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8c675f5bc7ff182efa81af69fdc34cb7d60d0d7f))
* COMMUNITY-SEARCH-BE search groups (?view=groups): spaces, people and messages the person may read now ([f3943e2](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f3943e22a1eec96839fbcb0a65c23cccef439f0e))
* each plan meal swap carries its carbs and fat (PLAN-SWAPS-MACROS-BE) ([219d412](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/219d41281f891384d396ffceecbbc651e507e08c))
* LOCKED-SECTIONS-BE — a member's GET /community/cohorts names, in a separate locked array, each live space or section of her coach's community she cannot open (Style 3) ([5a1847a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/5a1847a6cee03bac37362b15f0c291f5be7f86bf))
* MEAL-PLAN-NOTICE-BE one function tells the client once per burst when their coach changes or assigns their meal plan; the tap opens the plan ([6c8d8cd](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6c8d8cdfd525f1a82267c809b4e388b4e30fbf69))
* messaging_space_rows_off server switch, off by default (DM-PARITY-CC-SWITCH-BE) ([6366929](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/63669297e4003584fac27814509d8dbb35ff80c0))
* **money:** the daily money check's own status route and alarm (MONEY-ALARM-BE) ([9197823](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/9197823573daed7b8518996b0b4ab6f2f50c7037))
* **notifications:** [203] COACH-ROW-CHAT-BE — a coach's message push names its client by id (actionParams.clientId, the deep link's id, no name) ([f7dd4a6](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f7dd4a6935f2b2001660e03b984b5fee0839ae94))
* package reach count for a coach's package space (COMMUNITY-PACKAGE-REACH-BE) ([ae24388](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/ae243882510761444a334b84d9ff8cf8e80ada19))
* **plan-swaps:** swaps and recipe on a plan meal, today's plan changes, plan items on the grocery list (C2 S2) ([dc3ea4d](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/dc3ea4d287f451a3ae907352c5870b8e3b39fd95))
* space settings, Posting and first-run server pieces (COACH-SPACE-SETTINGS-BE) ([0bff013](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/0bff013cf2b8e3dad0b7d1d615ab3b15c4cd09b7))
* WORKOUT-REFUSAL-CODES-BE — a refused workout answers with a reason code and a plain next step ([4e6b946](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4e6b9462581b665081a0f0a86dd5c2ed39675452))


### Bug Fixes

* [182] FIRST-PAY-WEB — a sale through the web pay page counts as the coach's first payment ([1bef2db](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1bef2db66111c9e4bf8acd39d4159a114a7bccd5))
* [194] HELD-RENEWAL-BE — a renewal TGP holds is sent as held, not past due ([cb59ff5](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/cb59ff5d485b36904d91cd879202f9ddba42f6ae))
* [195] TIMED-SETS-CONTEXT-BE — Roman and the AI workout context read each exercise's reps or seconds ([da2f0f7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/da2f0f7054005c0b7aa838d5e81cc881fa0ef5f3))
* [197] FIX-1222 b[#1222](https://github.com/BradleyGleavePortfolio/growth-project-backend/issues/1222) round 1: real low-energy foods, stored alcohol, held rows, legacy missing macros, 404 not 500 ([74fe516](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/74fe51649c74cc6f8adabacb0122c02654df5441))
* [197] FIX-1222 LO-1222 N2: search cache key v5 (a v4 answer may hide real foods); README names it ([17d8a00](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/17d8a0036b76916ff8a2ff2044035786c37bd098))
* [197] FIX-1222R2 lists tell a USDA Branded row by its stored brand (USDA gives one only on Branded); a generic USDA row's 0 g stays listed (round-1 matrix) ([d8bf5a8](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d8bf5a8ddf4ea93ad75e0cc8d98a8c921d97c444))
* [197] FIX-1222R2 one held-row check on every path: stored numbers read with what the source lists; a stored 0 g only when the source lists 0 (lists: USDA Branded too); fibre outside carbohydrate ([2d372d5](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2d372d50d8cfff22dbba63e95772868e67500382))
* [197] FIX-1222R2 search cache key v6 (a v5 answer may show a legacy Branded zero or hide a fibre-outside food); README names it ([89999e9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/89999e912675e984c9bb46d82baccbb2ee903f5e))
* [197] FOOD-TRUE-BE — a food whose numbers cannot be true never shows; missing macros never read as 0 g ([1016add](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1016add4d1f8c4c75795fb1df6b453afbf978a53))
* [197] FOOD-TRUE-BE — a food whose numbers cannot be true never shows; missing macros never read as 0 g ([93b87fa](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/93b87fab6201fc90a0ef01736084cdf4d6ccd0fa))
* [199] FIX-1181 — a trial's card save never claims the first-payment notice; the first paid invoice after a web trial does (owner [#198](https://github.com/BradleyGleavePortfolio/growth-project-backend/issues/198)-E9 op 1) ([bc29c3f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/bc29c3fdfdd366ce3c5f1155aa1205405a3dfc64))
* [199] NUDGE-REACH-BE — a coach's nudge reaches the client (inbox row and push) ([843cd82](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/843cd82a63d9a52d0d498c99bcbc414f9ba980f2))
* [200] FIX-1225 one money check per UTC day, every money state, the whole inbox text ([d117e32](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d117e329e7e19ab293d2d5a511c8cdbb2ab4ad20))
* [200] FIX-1225R2 every written money state checked, never charged means no charge of any kind ([708ee69](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/708ee69d6740dc53c460a6bb648d82963c28a0ae))
* [200] FIX-1226 a nudge resent after a lost reply is one nudge, one inbox row and one push ([3310358](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/3310358b688465a173dd9821bfb1bf17eb9d98a0))
* [200] SEND-ONCE-SERVER — a challenge comment lands once under an Idempotency-Key ([4c9a615](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4c9a61580f1f5cf37b2481c17c9c39d07cdf37d4))
* [200] SEND-ONCE-SERVER — a one-to-one message lands once under an Idempotency-Key ([f58ef2a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f58ef2a1f9413c664e66eb47b2082758c7d31ded))
* [200] SEND-ONCE-SERVER — a post lands once under an Idempotency-Key ([b1b08ed](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b1b08eda3acb8e1f56b66ace20ba6ecbe4e35c45))
* [200] SEND-ONCE-SERVER — a post's comment lands once under an Idempotency-Key ([66df11c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/66df11cef4657fa59ed1bb5e88ff5df43443dc64))
* [200] SEND-ONCE-SERVER — a Roman turn lands once under an Idempotency-Key ([07c0703](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/07c07031c8875db73b1c150e24d9097efa832cd2))
* [200] SEND-ONCE-SERVER — a Roman turn, a one-to-one message, a post and its comments land once under an Idempotency-Key ([b4972b4](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b4972b460d3ad5df10fbffa2471a8b851cd97b44))
* [201] FIX-1225R3 every known charge is read before ok, a web trial's SetupIntent is not a payment intent ([e9283bb](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e9283bb08e620c74ef04b0001d7452621a89d2a8))
* [201] FIX-1225R3 the ledger fallback reads the newest destination slice from the rows already loaded ([44194a0](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/44194a0356e25e91805a9ade7611ced2c0855390))
* [203] BE-AUDIT-EFFECT — effect 3.22.1 under @prisma/config (GHSA-7589-6fvf-x4pw), the required npm audit check green again ([496f885](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/496f885fd60a6069a92c6cd2368a4cd1eae17d49))
* [203] BE-AUDIT-EFFECT — effect 3.22.1 under @prisma/config@6.19.3 (GHSA-7589-6fvf-x4pw) ([a2b78da](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a2b78dad2b935d31502149e365f6910cca14db88))
* [203] COACH-DM-BE — a coach can message their own clients in community DMs ([34cacf0](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/34cacf09b8661f5d65878b93e80de8b8273cc834))
* [203] COACH-DRAFT-CAP-BE — production's AI allow-list lets Roman write coaches' message drafts (two closed values; wearable insight stays off until ALL-ON-BE) ([05fec31](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/05fec31117789855bcfda1c6f11ca2856db251df))
* [203] COMMUNITY-LINKS-BE — every push and notice link opens the phone's own route for its thing, or is named for a phone job ([7f566a5](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7f566a59c19abd9bb9df42c5680bd13db0b971d5))
* [203] CRISIS-STAFF-OFF-BE — a community crisis match tells no owner-role account for v1 ([#203](https://github.com/BradleyGleavePortfolio/growth-project-backend/issues/203)-E34) ([6fbd253](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6fbd253cada8939d25b0ec3164ac20b47cedc006))
* [203] CRISIS-STAFF-OFF-BE — the community crisis staff alert is off for v1 ([#203](https://github.com/BradleyGleavePortfolio/growth-project-backend/issues/203)-E34) ([42ca67c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/42ca67cad66335873a5b3a125c9caa80c534d411))
* [203] CRISIS-STAFF-OFF-BE — the push worker drops a staff crisis push still queued ([#203](https://github.com/BradleyGleavePortfolio/growth-project-backend/issues/203)-E34) ([c2991bc](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c2991bccfea2ed702dcff3a678a9241fdb95e53d))
* [203] CRISIS-STAFF-OFF-BE — the switch's comment does not name the poster's answer key ([27afc0a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/27afc0ac2b78b86b68e9949c37f5cdaa14d52f62))
* [203] DM-REACTION-WRITE-RLS-BE — a reaction row is written only where the API lets its reactor make it ([dda2ff7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/dda2ff72cb88d7a5c72f03fbfa1c59dd5e5f2294))
* [203] DM-SELECT-RLS — a community DM reads only for its sender and its recipient ([e24409b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e24409bc1a955f6be60a6bc7ac1cd07af4d281fe))
* [203] EXERCISE-HISTORY-UNIT-BE — an exercise's history carries each set's stored unit (reps or seconds), null when none was stored ([fe6dd4e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/fe6dd4edb20ee2dbed9be9d189fc1a0895635ed0))
* [203] FIX-1232R1 — staff crisis row listed by the inbox rule; a normal push (Mute all, quiet hours, one per poster per UTC day, [#203](https://github.com/BradleyGleavePortfolio/growth-project-backend/issues/203)-E21); staff told right after each write; a page that reached nobody is logged ([596fc40](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/596fc40980da9f5add9b559d768c2a193fb3af80))
* [203] FIX-1243R1 the DM device push carries the thread's deep link (community_dm_received only) ([0487293](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/04872939a8830aa09933095dea4ba816f53dedac))
* [203] HELD-ROW-WORDS-BE — the held-for-refund notice names itself, says nothing was charged for a held web trial, and is stored whole ([9251b4e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/9251b4eb723d975e6125ab54ba0d5bc2a4dd8ad0))
* [203] MEAL-NOTICE-EDGES-BE — a meal plan notice is not skipped for an unlike one, and a failed notice never fails the coach's save or another client's notice ([f47013f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f47013f4407db27939feec4c6d0d204db9b3d4d2))
* [203] MONEY-EMAIL-BE — the daily money check emails its result to the owner once a day, and an accepted email counts the day ([35b6d6f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/35b6d6f60c67a8c74d097e93dff7b6fcb43f8b71))
* [203] MONEY-NOTICE-BE — the daily money check counts a day only when it finished and saved its result for the owner ([2b95299](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2b9529910d08f487ee3ca59e718e11e9da410c41))
* [203] MONEY-ROW-INBOX-BE — the money-check row and the held-for-refund notice list in their own recipient's inbox ([359a85e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/359a85eb85b1bf300c7d9327903caf25d257d9d8))
* [203] MONEY-TAP-BE — the daily money-check push opens the owner's notification list ([9d0db7e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/9d0db7eb7f53577f4a7fad3cd9781c11e23304f5))
* [203] OFF-PHOTO-BE — every Open Food Facts row search lists can be logged by its id, as one shared food with its photo ([b0a00f5](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b0a00f515e7edb17cf5d8fa06e85a405d03b6d10))
* [203] OFF-PHOTO-BE — search lists no Open Food Facts row without a code or _id, and makes no random off_ id ([6458de9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6458de932f253943acc96d8d80e82f61bb3545c9))
* [203] ROMAN-QUOTE-READERS-BE — a quote proves only as the phone's exact excerpt; the notes writer and the history tool read the member's own words ([114d402](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/114d402ace2fca3e017e00c75a6bee4f52f30fc8))
* [203] ROMAN-QUOTE-READERS-BE — Roman's other readers of a quoted turn use the member's own words; a quote proves only as the phone's exact excerpt ([1462408](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1462408a763b4343f889fab33eb177786c34afdb))
* [203] ROMAN-QUOTE-SAFETY-BE — the crisis check reads a quoted Roman turn by the member's own words ([579104f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/579104f0b22b4fb2573651e120b190ec12a47393))
* [203] SEND-ONCE-CLEAR-BE — a Roman turn nothing can still answer stops reading as still being written ([647c671](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/647c671fe9a4cbe4c055654906fbef5a260785cb))
* [203] SEND-ONCE-PENDING-BE — a same-key Roman resend still being written gets its own code ([f239683](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f239683f32b83604aac00da4d45757c8b4ea3faf))
* [alm] AUDIT-BUMP-BE — ws 8.23.1 and cross-spawn 7.1.x for two new advisories (the npm audit gate is red for every backend PR) ([d46c30f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d46c30fcca7464293f2c4198d8f6d049212b3236))
* [alm] DM-WS-ID-BE — community DM routes use the stored workspace id ([31b489c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/31b489c5cbd1e0304e0275187e8f144b8af81d07))
* [alm] FIX-DMFC-1 — /me lists only the most recent former coach, none when his thread is not kept ([f221e1a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f221e1a51ce18b1a1069b4c324b6666177e7032f))
* [alm] FIX-DMFC-1 — /me reads no plan or community list for a client with no place under a coach she left ([55f2234](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/55f2234bbfa4c5953e12f414cd1682cbb8e26bc1))
* [alm] ROMAN-HISTORY-UNIT-BE — Roman's exercise history tells a timed hold in seconds, never as reps ([27be647](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/27be6474a5669548d2b16068aa8d14bf6537d0e4))
* [alm] SAVED-FOODS-TRUTH-BE — saved meals and favourites run the food truth check ([2ba31cb](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2ba31cbc35d6739a71abf247adf168ed04628132))
* a deleted space counts for nothing in the layout trigger; its refusal answers 400 (FIX-CLB-1) ([5bca5d9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/5bca5d9f2f44acdcf626ffd84a5347acb2b46421))
* a reaction row is written only where the API lets its reactor make it, by two RESTRICTIVE policies on one definer function (DM-REACTION-WRITE-RLS-BE) ([92b471a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/92b471afa0b7e4aa93b823f8162570d6597134ce))
* a same-key Roman resend still being written gets ROMAN_REPLY_PENDING ([5b6d109](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/5b6d109b79b6d932c25ed4a8a6f4754297ee80a6))
* AI allow-list gains two closed values with draft.coach_message; the manifest declares workout + coach drafts ([b091ccf](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b091ccfd4ad43359b66062eee79d211ff8d6b52f))
* **check-ins:** a changed check-in withholds its draft; a pain or medical note is drafted with Roman's router hint ([2ff9682](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2ff9682c806f9f0aab7dcd4ed772492b4dac0a96))
* **check-ins:** an owner token cannot send a reply to a check-in ([75bdf60](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/75bdf602d3bf3dac3ff38c6c4fe9c210c479428d))
* COACH-DM-BE part 1, the workspace coach and their own current client may DM; the coach's list keeps only their clients before the page cut ([d1d59d9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d1d59d978fc3cf1e7db2eac39246972d401f2961))
* COACH-DM-BE part 3, the DM push link is tgp://community/dm/&lt;sender id&gt;, the form the phone reads ([94bc6a1](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/94bc6a1fa80ace4c6b63d194bbdaa2fc1b4299c5))
* COMMUNITY-DM-RULES-BE community DMs on by default, and a coach and a former client keep their thread (owner [#203](https://github.com/BradleyGleavePortfolio/growth-project-backend/issues/203)-E49) ([5487679](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/548767989298451062c28001de6dd42f55d3fe87))
* COMMUNITY-LINKS-BE the post reply link is the phone's thread form, every community push carries its own link, and the New content push opens its purchase ([8eae460](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8eae460128488fe8e15793014bb1265ff896bacb))
* COMMUNITY-PUBLIC-SPACES-BE — a person in a public space only by its link shows on every coach view by first name and no email (LS B1 + LS C1, FIX-CPSB-1) ([4b24d8b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4b24d8be05b5d3318e34a6df6bf62eff608f1553))
* COMMUNITY-PUBLIC-SPACES-BE — a public space's photo safety alert names a person there only by its link by first name on the Command Center (LS B2, FIX-CPSB-2) ([1929549](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1929549d1862cfc77ebe482a2254a5f40cba32e4))
* COMMUNITY-PUBLIC-SPACES-BE — coach and owner accounts get 403 on the join route, before anything is read or written (LO B1, FIX-CPSB-1) ([09f6ed7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/09f6ed75119747bb9afaeb204aee99d3337735a8))
* COMMUNITY-PUBLIC-SPACES-BE — Search People names a person in a public space only by its link as the coach's roster does (LO B1 = LS B1, FIX-CPSB-2) ([686082e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/686082e8a8d2668746b396725d0d2eed06ef9808))
* COMMUNITY-PUBLIC-SPACES-BE — the erasure manifest deletes a person's joined-by-link rows ([8a3c95f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8a3c95fdfc1a468cfc60b6c3a580aad845d99eb3))
* COMMUNITY-PUBLIC-SPACES-BE — the migration header names the trigger community_cohorts_invite_follows_space (LO N3, FIX-CPSB-1) ([8ff62e4](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8ff62e48b9ec1a4e25b246067d4e411341bf695b))
* COMMUNITY-SEARCH-BE moves the search index migration to 20270502011870 (a unique timestamp prefix) ([a2c0417](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a2c04175573ac4065c18ead724bd17eb78085296))
* COMMUNITY-SEARCH-BE registers the Search page's message read (KT-2) and returns each search version from its own line (C-610-2 guard) ([d7ad411](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d7ad4111dd45089e7363390931dd2b9aae273ec0))
* CRISIS-TEXT-BE env row without a closed set (the manifest lives in .github); pin the new alert line ([d3c1574](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d3c15742f41aee83039699bb6e47b92b65dc2a6a))
* **deps:** ws 8.23.1 and cross-spawn 7.1.2 for two new advisories (AUDIT-BUMP-BE) ([4ba4eaf](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4ba4eaf48db64497dcc5c19d4a80ebd304b02e1d))
* DM-SELECT-RLS — a community DM reads only for its sender and its recipient (migration 20270502011400) ([6ab82b1](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6ab82b1a981cb929c69aded7d93911e96e78037f))
* DM-WS-ID-BE — community DM routes use the stored workspace id ([dba07f5](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/dba07f5f40f97e34b504905e3cee0fc62a5c08f5))
* EXERCISE-HISTORY-UNIT-BE — an exercise's history carries each set's stored unit (reps or seconds), null when none was stored ([71a7d19](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/71a7d1939f258684c7d29c3f0e783cda60723810))
* FIX-1221 copy a revision by spread (a revision is not a slot write) ([db03494](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/db03494a34cfa0b17c98579ef82a6a4370cefe3d))
* FIX-1221 template links checked in the database, freeze carries history and grocery links, feed bounded to the local day ([262bc79](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/262bc79a042e796668da0b872efc738444aa5ced))
* FIX-1221R2 a meal named only in a plan's changes is held for a moved client (service lookup and caller_keeps_meal_template) ([0233f25](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/0233f25121d979b57802ac740ae76fe016a56e75))
* FIX-1221R2 one removal is one change (multiset per label); swap_template_ids null is a 400; tests ([5c724f8](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/5c724f8e135379e44de5fb2117aad0483845d4ca))
* FIX-1245R1 — a reaction on a community DM reads only for its two people, every other reaction as today (migration 20270502011400) ([9019429](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/9019429f4101bf85cc884991820730dfeeec503c))
* FIX-1245R1 — no semicolon inside the function's COMMENT (timed-sets-unit-migration-rls splits every later migration on each ';') ([41cd004](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/41cd004287f441e2aa14fe295a9186e8b51bd5ef))
* FIX-1251-FORMER-BLOCK a former client can block the old coach; the block closes the kept thread (owner 203-D51 op 1, LS-1251R1 C1) ([4f0dede](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4f0dedeb2d07425fc2f1ada55883935ce903f35a))
* FIX-1251R1 the coach and a former client who keep their DM thread report each other's messages there (LS-1251R1 B1) ([0114099](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/011409900164fd48d55897fa1e621cd5a73b0c85))
* held-for-refund notice names itself, says nothing was charged for a held web trial, is stored whole (HELD-ROW-WORDS-BE) ([b1d6908](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b1d69083a720da44124607a8f55e715d28bec1a9))
* list the money-check row and the held-for-refund notice for their own recipient (two one-key inbox arms, shared constants) ([8b1816b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8b1816b9d733ed62ca9dcd8212d6472d4df63abc))
* log instead of swallowing a failed meal photo erase (R75 empty-catch) ([0f12536](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/0f125367e7473018383d632004edcbd70b0317fc))
* MEAL-NOTICE-EDGES-BE — on tgp://plan only the same kind folds, the pre-write reads never fail the archive or end, and one client's failure costs that client only ([4191fc0](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4191fc0a94cbe68481bd4e79f8787c8d02694b50))
* **money-daily:** read Stripe's paid invoices for each subscription purchase (LS-1225R4 B1) ([6ebdc2c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6ebdc2c9af706df9b8ba8d74ddd26951c9492b68))
* MONEY-EMAIL-BE — the daily money check emails its result (counts only) to OWNER_ALERT_EMAIL once a day; an accepted email counts the day ([da7e269](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/da7e269b4ca4d2ae5e44b8a398d73ac6f4e5fe28))
* MONEY-NOTICE-BE — the daily money check counts a day only when it finished and saved its result for the owner ([46c800a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/46c800a90c77edd8c7488eb8b4cf212b22a92d6c))
* MONEY-TAP-BE the daily money-check push opens the owner's notification list ([72d4e40](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/72d4e407bafe3379d010c64fd6adc8d54e432097))
* **money:** count a day by its queued push; plain owner words in the alarm issue ([14d4244](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/14d42445debce97039fff7ad17e3045d1d9febce))
* name the mark's column only where it is used ([91a33bc](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/91a33bc17d7c199790b315bd8a2bee22636dfeb6))
* no semicolon inside the table comment (the replay splitter splits on it) ([3d4e9fb](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/3d4e9fb4c738d4643fff4128006abfb44bd28fe8))
* **plan-swaps:** read ?date as a string only (CodeQL type confusion) ([9f7f6e6](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/9f7f6e646ad2a2ce6c3d66822f8af7b1a25461e5))
* **plan-swaps:** the client's today read drops the template's raw swap and recipe ids ([a0e2c59](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a0e2c597188022f35bc0b19e1b2066ad9807a4f9))
* POST /coach/clients/:id/nudges writes the client's inbox row in the nudge's ([f995955](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f9959555e7eb2c30cd2fc24a19d6af6fb10d7a2d))
* remove the coach's member-DM switch, PATCH /community/workspaces/:id (FIX-CSSB-1) ([74c690f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/74c690f3d72ff797aeb26313b157d3605104102a))
* Roman's exercise history tells a timed hold in seconds, never as reps (ROMAN-HISTORY-UNIT-BE) ([43757a2](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/43757a2a078f8a7320ebee8bb86c656afe9c6e07))
* **roman:** a turn nothing can still answer stops reading as still being written (SEND-ONCE-CLEAR-BE) ([b0c80f1](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b0c80f12187d2d1a7085d7fd71acf94a520ae6a1))
* **roman:** open keyed turns survive a service built without its constructor (test/send-once.table.spec.ts builds one with Object.create) ([b7f74af](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b7f74af9e05fcac69e06ac39f92293efe32271f4))
* **roman:** the crisis check reads a proven Roman quote by the member's own words ([fe4d55e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/fe4d55eee88bb3f001c880ea9d8906197ec470b6))
* saved meals and favourites run the food truth check (SAVED-FOODS-TRUTH-BE) ([567eac3](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/567eac39af5cd9e34fd0c2b87a3a28b17063e035))
* the update policy's comment carries no semicolon, so suites that split each later migration on every ';' replay it (DM-REACTION-WRITE-RLS-BE) ([efc5449](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/efc54495fa84caa926dca46c9a76f6fbcd227f01))


### Documentation

* [203] CRISIS-STAFF-OFF-BE — the registry row and the READMEs say the staff alert is off for v1 ([c993d27](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c993d275c5fc75f56dac4f093ab4ba5aab4f268b))
* [alm] GATE-DOCS-BE — the deploy runbook and the deploy workflow say what the release gate does since [#1261](https://github.com/BradleyGleavePortfolio/growth-project-backend/issues/1261) (no required production reviewer, owner ALM-D7 op 2) ([cafc999](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/cafc9997987a3a930633a329d8882bb865bc42f5))
* COACH-DM-BE part 4, the DM rule's comments and the KT-2 registry text say what the code does ([d4f0021](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d4f00216f09fc678fdbc3697d3df5e5ad3f40a3f))
* GATE-DOCS-BE names the merge commit of [#1261](https://github.com/BradleyGleavePortfolio/growth-project-backend/issues/1261) in the reviewer undo step ([2c117a9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2c117a9c7fbd5937d27b0e6e505f1b22a0a3c828))
* GATE-DOCS-BE says what the release gate does since [#1261](https://github.com/BradleyGleavePortfolio/growth-project-backend/issues/1261) (no required reviewer, ALM-D7 op 2) ([b1c0ff3](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b1c0ff32eccb3f9c7d1871be162c0945c4d4020a))
* notifications README names the shared coach nudge sender ([985d8fa](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/985d8fa8fe40b162ef153d9c65d8fc8776b94371))
* PRODUCTION-SECRETS-ENV-BE says house-seed waits for the owner in production-secrets too ([e060943](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e06094354a7119778d53aebb94bfcad65623afc6))
* PRODUCTION-SECRETS-ENV-BE says seven operator workflows wait for the owner in production-secrets ([bbcb892](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/bbcb892c88c85dc853c4a8206bdea97ac08e6094))

## 2026-05-15 — Phase 10: Observability

### What shipped

**New module: `src/observability/`**

Production-grade observability for The Growth Project backend.

- **Structured logging** (`app-logger.service.ts`): replaces the default NestJS
  pretty-printer with a JSON logger.  Every line is a single-line JSON object
  with `timestamp`, `level`, `context`, `request_id`, `user_id`, `method`,
  `path`, `status`, `latency_ms`, and `message`.  Controlled by `LOG_LEVEL`
  and `LOG_FORMAT` env vars.

- **Log redaction** (`log-redaction.ts`): recursive `redactObject` walk
  replaces 31 sensitive key names (passwords, tokens, bloodwork, Stripe keys,
  CVV) with `"[REDACTED]"` before any line is written.  A belt-and-suspenders
  `redactLogLine` pass runs on the serialised string as well.

- **Request tracing** (`request-id.middleware.ts`): `RequestIdMiddleware`
  generates a cryptographic `X-Request-ID` per request (or honours an incoming
  one), attaches it to the log context, and returns it as a response header.
  Added to all error response bodies via `HttpExceptionFilter` so support
  engineers can correlate mobile client errors to server logs.

- **Request logging** (`logging.interceptor.ts`): `LoggingInterceptor` emits
  one structured log line per request on completion (success and error paths)
  and drives Prometheus counter/histogram updates.

- **Prometheus metrics** (`metrics.service.ts`, `metrics.controller.ts`):
  `GET /metrics` (no auth) serves Prometheus text format 0.0.4 with:
  - `http_requests_total` (counter, labels: method/route/status)
  - `http_request_duration_ms` (histogram, buckets: 10/25/50/100/250/500/1000/2500/5000 ms)
  - `db_query_total` (counter, labels: model/operation)
  - `redis_op_total` (counter, labels: command)

- **Deep health check** (`health-deep.controller.ts`): `GET /health/deep`
  (no auth) checks DB connectivity via `SELECT 1` and Redis connectivity via
  `PING`.  Returns 200 when all dependencies are healthy; 503 with an `errors`
  array when any fail.

- **CPU profiler** (`profiling.controller.ts`): `GET /debug/profile` starts a
  30-second V8 CPU profile and streams the `.cpuprofile` file.  Requires OWNER
  role AND `PROFILE_ENABLED=on`.  Defaults to off.

**Updated: `src/filters/http-exception.filter.ts`**
- Added `request_id` field to all 4xx/5xx JSON response bodies.
- Added `request_id` to Sentry scope tags for cross-tool correlation.

**Updated: `src/app.module.ts`**
- `ObservabilityModule` registered as the **first** module import so
  `RequestIdMiddleware` runs before `JwtAuthGuard` and `AuditModule`.

**New env vars** (all optional, safe defaults):
- `LOG_LEVEL=log`
- `LOG_FORMAT=json`
- `METRICS_ENABLED=on`
- `SENTRY_TRACES_SAMPLE_RATE=0.1`
- `PROFILE_ENABLED=off`

**Tests** (`test/observability.spec.ts`):
- 30 assertions covering: redaction, request-id generation, metrics format,
  health check response shapes.

### Not changed
- `src/audit/` — owned by the audit-logging agent; untouched.
- No Prisma migrations — this module adds no database tables.

---

## Phase 10 — Rate limiting (2025-01)

### Added

- **Extended throttler config** (`src/throttler/throttler.config.ts`): replaced the single `auth-login` named throttler with a two-layer set of 10 named throttlers covering every route family in the spec. New throttlers: `auth-login-per-min` (5/min/IP), `auth-login-per-hour` (30/hr/IP), `auth-password-reset` (3/hr/IP), `auth-signup` (5/hr/IP), `coach-messages` (30/min/user), `notifications-prefs` (30/min/user), `bloodwork-write` (30/min/user, applied when module ships), `coach-command-center` (60/min/user, applied when module ships), `diagnostic-submit` (5/hr/IP), `default` (300/min/user or 100/min/IP). All limits are overridable via env vars with sane defaults and clamped ranges.

- **`LoginThrottleResetService`** (`src/throttler/login-throttle-reset.service.ts`): clears both `auth-login-per-min` and `auth-login-per-hour` counters for the caller's IP after a successful login. Called from `POST /auth/login`, `/auth/apple`, and `/auth/google`. Prevents a user on a bad Wi-Fi connection from being locked out for an hour after eventually succeeding.

- **`ThrottlerModule`** (`src/throttler/throttler.module.ts`): lightweight module that exports `LoginThrottleResetService` for injection into `AuthModule` and any future module that needs to interact with throttler state.

- **Updated `UserThrottlerGuard`** (`src/throttler/user-throttler.guard.ts`): added `canActivate()` override to skip all throttle checks for health-probe paths (`/health`, `/healthz`, `/readyz`) so Fly.io liveness probes can never exhaust the per-IP quota. Added `Fly-Client-IP` header support as the highest-priority IP source in `getTracker()` (before `X-Forwarded-For` and `req.ip`).

- **Updated `ThrottlerExceptionFilter`** (`src/filters/throttler-exception.filter.ts`): 429 responses now include a `Retry-After` HTTP header (integer seconds, RFC 7231) and a `retryAfter` field in the JSON body. The sanitized body still reveals no internal limit details.

- **Updated `AuthController`** (`src/auth/auth.controller.ts`): login/apple/google handlers now use `auth-login-per-min` + `auth-login-per-hour` dual throttlers (5/min + 30/hr per IP, down from 10/min). Password-reset uses `auth-password-reset` (3/hr, down from 5/15min). All `@Throttle` decorators reference `THROTTLER_NAMES` constants rather than bare strings.

- **Updated `CoachMessagingController`** (`src/messaging/coach-messaging.controller.ts`): `POST /coach/clients/:id/messages` now uses the named `coach-messages` throttler instead of the anonymous `default` bucket.

- **Updated `NotificationsController`** (`src/notifications/notifications.controller.ts`): `PUT /notifications/preferences` now uses the named `notifications-prefs` throttler (30/min/user).

- **Env vars**: 10 new optional env vars (`RATELIMIT_ENABLED`, `RATELIMIT_AUTHED_PER_MIN`, `RATELIMIT_ANON_PER_MIN`, `AUTH_LOGIN_PER_MIN`, `AUTH_LOGIN_PER_HOUR`, `AUTH_PWD_RESET_PER_HOUR`, `COACH_MESSAGES_PER_MIN`, `NOTIF_PREFS_PER_MIN`, `BLOODWORK_WRITE_PER_MIN`, `COACH_CMD_CENTER_PER_MIN`). Added to `.env.example` and `src/common/env-validation.ts`.

- **`src/throttler/README.md`**: full route table (route → limit → window → tracker key), 429 response shape, env-var reference, storage backend docs, future-work notes.

- **`test/rate-limit.spec.ts`**: comprehensive test suite — named limit table, `@Throttle` metadata assertions on every throttled handler, `getTracker` IP resolution (Fly-Client-IP priority, XFF fallback, IP fallback, unknown), health-path skip, 429 response shape + `Retry-After`, global `APP_GUARD` wiring, Redis/in-memory fallback, `THROTTLER_NAMES` uniqueness + completeness.

### Changed

- `auth-login` (single 10/min limit) → split into `auth-login-per-min` (5/min) + `auth-login-per-hour` (30/hr). Both must be declared in the `@Throttle` decorator on each login endpoint; the throttler fires whichever is exhausted first.
- `auth-password-reset` window: 5/15min → 3/hr (tighter sustained cap, wider window).
- Default catch-all limit: 60/min → 300/min for authenticated users (was conservative; user-id keying makes 300/min safe), 100/min for unauthenticated.

### Notes for the next operator

- The `bloodwork-write` and `coach-command-center` throttlers are fully configured in the limit table and tested but not yet applied as `@Throttle` decorators — those route families don't exist yet. Add the decorator to the handler when the module ships.
- Set `REDIS_URL` before scaling beyond one Fly machine so limits are shared across the fleet.

---

## Phase 10 — GDPR delete (right to erasure) — 2026-05-08

Added a complete two-phase deletion flow in `src/account-deletion/`.

**What changed:**

- New module `src/account-deletion/` with controller, service, tests, and README.
- New endpoints:
  - `POST /me/delete-account` — requests deletion, sends a single-use 24-hour email confirmation link.
  - `GET /me/delete-account/confirm?token=...` — confirms deletion via one-time token; starts the 14-day grace period.
  - `POST /me/delete-account/cancel` — cancels a pending deletion within the grace window.
  - `GET /me/delete-account/status` — returns machine-readable deletion state (`none | requested | confirmed | deleted`).
  - `POST /admin/users/:id/delete` — admin (OWNER role) force-delete; bypasses confirmation and grace period; fully audited.
- New Prisma migration `20260507100000_add_gdpr_deletion_flow`:
  - Adds `deletion_requested_at`, `deletion_confirmed_at`, `deletion_token_hash`, `deletion_token_expires_at` to `User`.
  - Creates `deletion_audit` table for GDPR audit trail.
- Per-model cascade strategy: documented inline in service. Hard-delete for user-owned data; delete for cross-party rows with non-nullable FKs; anonymize (null actor) for AuditLog; delete for CoachMessage threads (sender body cleared).
- Nightly finalize cron (default 03:00 UTC via `DELETION_FINALIZE_CRON`) scrubs PII on accounts past the grace period. Idempotent.
- New env vars: `DELETION_GRACE_DAYS=14`, `DELETION_FINALIZE_CRON`, `DELETION_TOKEN_TTL_HOURS=24`.
- `AccountDeletionModule` wired into `AppModule`.

**Dependencies / follow-ups:**

- Data export (Phase 10 Wave C) must ship before this flow is enabled in production — GDPR Art. 20 portability must precede erasure.
- Email confirmation is logged to console in this PR; wire to Phase 9 transactional mailer before go-live.
- Supabase Auth user cleanup (delete auth row when account is finalized) is a follow-up.

---

## Phase 10 — Data Export (2026-05-08)

### Added

- **GDPR right to data portability (Article 20)** — users can request a complete JSON export of all their personal data.
  - `POST /v1/me/data-export/request` — enqueue export; rate-limited to 1 per 24 hours.
  - `GET /v1/me/data-export/status` — poll export status (`PENDING` → `RUNNING` → `READY`).
  - `GET /v1/me/data-export/download?token=` — redirects to S3 presigned URL; never pipes file through API.
  - Export includes: user profile, weight/food/water/workout logs, fasting windows, habits, check-ins, meal plans, coaching messages (own messages verbatim, third-party messages redacted), build week progress, diagnostic submissions, PTM signals, audit log entries about the user, and more. Full model table in `src/data-export/README.md`.
  - 7-day signed download link emailed to user on completion.
  - S3-compatible storage with server-side AES256 encryption. Falls back to local filesystem when `DATA_EXPORT_BUCKET` is unset.
  - Nightly cleanup cron (03:00 UTC) marks expired exports and deletes files from storage.
  - Prisma migration: `data_export_request` table with `DataExportStatus` enum.

- **Mobile: Data Export screen** — `src/screens/settings/DataExportScreen.tsx`
  - "Request my data" button with explanation of what's included.
  - Status display: pending / in-progress (auto-polling every 5 s) / ready / failed / expired.
  - "Download file" button when ready — opens signed URL in external browser.
  - Wired into Client Settings and Coach Settings screens.

- **Compliance docs** — `docs/compliance/data-portability.md` (GDPR Article 20 implementation notes).

### New env vars

| Variable | Default | Purpose |
|----------|---------|---------|
| `DATA_EXPORT_TOKEN_SECRET` | (must set in prod) | Signs the download JWT. |
| `DATA_EXPORT_BUCKET` | — | S3 bucket. Falls back to filesystem if unset. |
| `DATA_EXPORT_S3_ENDPOINT` | AWS default | Custom S3 endpoint (Fly/MinIO). |
| `DATA_EXPORT_FS_DIR` | `/tmp/exports` | Filesystem fallback directory. |
| `DATA_EXPORT_EXPIRY_DAYS` | `7` | Days the download link stays valid. |
| `DATA_EXPORT_RATE_LIMIT_HRS` | `24` | Hours between requests per user. |
| `SMTP_HOST` / `SMTP_PORT` / `SMTP_USER` / `SMTP_PASS` / `SMTP_FROM` | — | Email delivery for the ready notification. |

---

## [Unreleased] — Phase 10: Audit Logging Expansion

### Added

- **`AuditAction` enum expanded** — 16 new action constants in `src/audit/audit.service.ts`:
  `auth.login`, `auth.login_failed`, `auth.apple_signin`, `auth.password_change`,
  `auth.biometric_unlock_setup`, `coach.assigned_client_change`, `coach.viewed_client_data`,
  `ptm.risk_board_view`, `notification.pref_change`, `bloodwork.view`,
  `bloodwork.disclaimer_acked`, `bloodwork.entry_created`, `bloodwork.entry_updated`,
  `leaderboard.optin_changed`, `consent.granted`, `consent.revoked`.

- **`AuditController`** — new `GET /admin/audit/log` endpoint (owner-only, JWT + RolesGuard).
  Identical filter and pagination contract to the legacy `/admin/audit-log`. Added to
  `AuditModule` controllers array.

- **`AUDIT_LOGGING_ENABLED` kill switch** — optional env var read on every `AuditService.write()`
  call. Set to `off` to suppress audit writes without touching call sites. Documented in
  `.env.example` and `src/audit/README.md`.

- **Auth hooks** — `auth.service.ts` writes `auth.login` on successful email/password login,
  `auth.login_failed` on credential failure (metadata: `{ reason: "invalid_credentials" }` —
  password never stored), and `auth.apple_signin` on successful Apple Sign-In. Controller
  passes `auditContext(req)` for IP and user-agent capture.

- **Coach hooks** — `coach.service.ts` writes `coach.viewed_client_data` after the client
  ownership check passes in `getClientTimeline()` and `getClientSummary()`. Fire-and-forget
  (`void`), so failures never block the response.

- **PTM hooks** — `admin-ptm.service.ts` writes `ptm.risk_board_view` when the controller
  supplies an actor context. Existing `ptm.outcome_labelled` hook unchanged.

- **Notification hooks** — `notifications.service.ts` writes `notification.pref_change` on
  `updatePreferences()`. Metadata contains only the changed key names, never the new values.

- **`src/audit/README.md`** — full module README covering the endpoint contract, Prisma model,
  the complete action enum table with metadata fields, redaction policy, services wired,
  test coverage, retention policy, and future work.

- **`test/audit-phase10.spec.ts`** — 11 test groups covering kill switch behavior, action
  constant correctness, append-only contract enforcement, `AuditController` role guard, auth
  audit payload shapes (login, login_failed never contains password, apple_signin never
  contains token), coach/PTM/notification audit payload shapes.

### Changed

- **`src/audit/audit.module.ts`** — added `AuditController` to the `controllers` array.
- **Root `README.md`** — added `AUDIT_LOGGING_ENABLED` to the variable matrix; updated the
  `AuditLog` section to reference Phase 10 wiring; added `GET /admin/audit/log` to route
  contracts; added Phase 10 row to the Open Work / merge-order table.

### Notes

- No new Prisma migration required — the `AuditLog` model and all required indexes already
  existed on `main` from PR #73.
- Bloodwork (`bloodwork.*`) and leaderboard (`leaderboard.optin_changed`) constants are defined
  in this PR; wiring lives in PR #103 (`feat-bloodwork-rails`) and PR #148
  (`feat/phase-7c-peer-leaderboard`) respectively.
- All new service method params use `= {}` defaults to preserve backward compatibility with
  existing tests that construct services without the audit context argument.

---

## 2026-05-08 — Phase 10 Track 7: Secrets Rotation

**Branch:** `feat/phase-10-secrets-rotation`

### What shipped

- **Secrets rotation module** (`src/secrets/`): OWNER-only admin surface for tracking when secrets were last rotated and whether any are stale.
  - `GET /admin/secrets/status` — returns the full secret inventory with per-secret rotation metadata (last rotated date, tier, cadence, staleness). Never returns secret values.
  - `POST /admin/secrets/:name/rotation-log` — records a rotation event in the database after the operator has rotated the secret in Fly.

- **Migration** (`prisma/migrations/20260515100000_add_secret_rotation_log/`): Adds the `secret_rotation_log` table with indexed columns for secret name, rotation timestamp, and the user who performed the rotation.

- **`src/common/redact-secrets.ts`**: A utility that strips sensitive values from any object, string, or error before it reaches a log line or HTTP response. Redacts JWTs, database URLs, Stripe keys, and any field whose key matches common secret-naming patterns.

- **JWT dual-key rotation support**: The app now reads `JWT_SIGNING_KEY` and `JWT_SIGNING_KEY_PREVIOUS` to support zero-downtime rotation of the JWT signing key. During a 24-hour transition window, tokens signed with either key are accepted. New tokens are always signed with the current key.

- **Helper scripts** (`scripts/secrets/`):
  - `list.ts` — scans the source tree for `process.env.X` references and cross-references them against the `SECRET_INVENTORY`, flagging any secrets referenced in code but missing from the rotation inventory.
  - `rotate-jwt.ts` — generates a new JWT signing key and prints copy-paste-ready `flyctl secrets set` commands for every step of the dual-key rotation process.
  - `check-staleness.ts` — queries the rotation log and prints a table showing which secrets are overdue for rotation; exits 1 if any are stale.

- **Runbooks** (`docs/runbooks/`):
  - `secrets-rotation.md`: per-secret playbook for JWT_SIGNING_KEY, DATABASE_URL, SUPABASE_SERVICE_ROLE_KEY, STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, SENTRY_DSN, FLY_API_TOKEN, PERPLEXITY_API_KEY, and FINANCE_SERVICE_TOKEN. Each entry covers: purpose, cadence, generate command, set command, verify command, rollback command.
  - `incident-secrets-leak.md`: incident response playbook for a secret exposure — fast revocation commands, audit steps, root-cause prevention.

- **`src/auth/README.md`**: Documents how Supabase JWKS verification works, the JWT dual-key rotation design, and every environment variable this module reads.

- **`.env.example`**: Added `JWT_SIGNING_KEY` and `JWT_SIGNING_KEY_PREVIOUS` with documentation.

### New env vars

| Variable | Tier | Purpose |
|---|---|---|
| `JWT_SIGNING_KEY` | feature | HMAC-SHA256 JWT signing key (current). `openssl rand -hex 32` to generate. |
| `JWT_SIGNING_KEY_PREVIOUS` | feature | Previous JWT signing key. Set during 24h rotation window. Clear after 24h. |

### New tables

| Table | Purpose |
|---|---|
| `secret_rotation_log` | Immutable audit trail for secret rotation events. No secret values stored. |

### Security invariants

- Zero secret values in any log line, HTTP response, or error message (enforced by `redact-secrets.ts`).
- The `/admin/secrets/status` endpoint returns only metadata, never values.
- The `POST /admin/secrets/:name/rotation-log` endpoint does not accept secret values — the `notes` field is limited to 500 characters.
- All endpoints are OWNER-only (403 for coach/student roles).

---

## Phase 10 — Track 8: SOC 2 Prep Stubs (2025-05-07)

**Branch:** `feat/phase-10-soc2-prep`

Stages the compliance foundation for The Growth Project's eventual SOC 2 Type I audit. No audit is being conducted now — this track puts the policies, controls documentation, evidence-collection tooling, and quarterly review runbook in place so that when Bradley is ready to book an auditor, the paperwork and evidence trail are already started.

### Documentation shipped

| File | Purpose |
|---|---|
| `docs/soc2/README.md` | SOC 2 journey overview: Type I vs Type II, where we are, pre-audit checklist, expected timeline |
| `docs/soc2/policies/information-security-policy.md` | Master security policy template — Bradley fills `<<PLACEHOLDERS>>` and signs |
| `docs/soc2/policies/acceptable-use-policy.md` | Staff / contractor system-use rules |
| `docs/soc2/policies/access-control-policy.md` | Logical access lifecycle (grant, review, revoke); references role-gating track |
| `docs/soc2/policies/data-classification-policy.md` | Four-tier classification (Public → Highly Confidential); bloodwork is Highly Confidential |
| `docs/soc2/policies/incident-response-plan.md` | P1–P4 severity tiers; 5-phase response; GDPR 72-hr notification; secrets-leak runbook cross-ref |
| `docs/soc2/policies/business-continuity-plan.md` | RTO/RPO targets; Fly.io multi-region strategy; Supabase PITR backup discipline |
| `docs/soc2/policies/vendor-management-policy.md` | Subprocessor table with DPA status and SOC 2 cert for each vendor |
| `docs/soc2/policies/change-management-policy.md` | PR review gates, CI requirements, branch protection, emergency change process |
| `docs/soc2/controls/controls-matrix.md` | AICPA Trust Services Criteria CC1–CC9, A1, P mapped to implementing code |
| `docs/soc2/controls/evidence-collection.md` | Step-by-step guide: how to gather audit evidence for each control |
| `docs/soc2/runbook-quarterly-review.md` | 8-step quarterly procedure: access review, snapshot, backup test, secrets rotation, vuln scan, audit log review |

### Code shipped

| File | Purpose |
|---|---|
| `src/admin/soc2/soc2-evidence.controller.ts` | OWNER-only `GET /admin/soc2/evidence-snapshot` |
| `src/admin/soc2/soc2-evidence.service.ts` | Builds snapshot bundle: Fly config, schema hash, route list, redacted audit log, deploy history |
| `src/admin/soc2/soc2-evidence.module.ts` | NestJS module wiring |
| `src/admin/admin.module.ts` | Updated to register `Soc2EvidenceController` + `Soc2EvidenceService` |

### Tests shipped

| File | What it asserts |
|---|---|
| `test/soc2-evidence.spec.ts` | Role guard: owner allowed, coach/student/unauthenticated rejected with 403. Snapshot shape: all top-level keys present, `snapshotAt` is valid ISO-8601, `roleDecoratedRoutes` is non-empty with correct structure, `evidence-snapshot` route carries `owner` role. PII safety: actor email is redacted (`br...@example.com`), IP excluded, user-agent excluded, metadata (health data) excluded. Resilience: empty audit log and Prisma error both handled gracefully. |

### Placeholders Bradley must fill before any policy is "live"

Every policy document is a template. Before signing, fill these placeholders (search across `docs/soc2/` for `<<`):

| Placeholder | Appears in | What to fill |
|---|---|---|
| `<<COMPANY_NAME>>` | All policies | Legal company name (e.g. "The Growth Project Ltd.") |
| `<<EFFECTIVE_DATE>>` | All policies | Date of signing |
| `<<POLICY_OWNER_NAME>>` | All policies | Person responsible for the policy (likely Bradley) |
| `<<POLICY_OWNER_TITLE>>` | All policies | Job title |
| `<<POLICY_OWNER_EMAIL>>` | Incident Response | Contact email |
| `<<DPO_EMAIL>>` | Data Classification, Vendor Management | DPO or privacy contact email |
| `<<CEO_NAME>>` | All policies | Founder name |
| `<<CEO_OR_FOUNDER_TITLE>>` | All policies | Title (e.g. "Founder & CEO") |
| `<<NEXT_REVIEW_DATE>>` | All policies | 12 months from effective date |
| `<<JWT_EXPIRY>>` | Access Control, Controls Matrix | JWT expiry hours (check Supabase settings) |
| `<<FLYIO_ADMINS>>` | Access Control | Names/emails with Fly.io org access |
| `<<SUPABASE_ADMINS>>` | Access Control | Names/emails with Supabase project access |
| `<<GITHUB_ADMINS>>` | Access Control | GitHub org admin list |
| `<<STRIPE_ADMINS>>` | Access Control | Stripe team admin list |
| `<<SENTRY_ADMINS>>` | Access Control | Sentry org admin list |
| `<<ACCESS_LOG_LOCATION>>` | Access Control | Google Drive folder path or URL |
| `<<TRAINING_LOG_LOCATION>>` | Information Security | Location of training records |
| `<<EXCEPTION_LOG_LOCATION>>` | Information Security | Location of policy exception log |
| `<<VULN_SLA_CRITICAL_DAYS>>` | Information Security | Days to fix critical CVEs (recommend: 7) |
| `<<VULN_SLA_HIGH_DAYS>>` | Information Security | Days to fix high CVEs (recommend: 30) |
| `<<UPTIME_TARGET>>` | Information Security, BCP | e.g. "99.5%" |
| `<<RTO_HOURS>>` | BCP | Recovery Time Objective in hours (recommend: 4) |
| `<<RPO_HOURS>>` | BCP | Recovery Point Objective in hours (recommend: 1) |
| `<<SUPABASE_PLAN>>` | BCP | Supabase billing plan (Pro/Enterprise for PITR) |
| `<<PITR_ENABLED>>` | BCP | Yes/No — check Supabase dashboard |
| `<<BACKUP_RETENTION_DAYS>>` | BCP, Quarterly Runbook | Supabase backup retention window |
| `<<PRIMARY_REGION>>` | BCP | Fly.io primary region (e.g. "iad") |
| `<<SECONDARY_REGION>>` | BCP | Fly.io secondary region (e.g. "lhr") |
| `<<FLY_APP_NAME>>` | BCP, IRP, Quarterly Runbook | Fly.io app name |
| `<<STATUS_PAGE_URL>>` | BCP | Public status page URL |
| `<<SUPPORT_EMAIL>>` | BCP | Public support email for user communication |
| `<<INCIDENT_LOG_LOCATION>>` | IRP | Google Drive folder for incident records |
| `<<BACKUP_STORAGE_LOCATION>>` | BCP, Quarterly Runbook | S3 or GCS bucket for manual backups |
| `<<EVIDENCE_FOLDER>>` | Evidence Collection, Quarterly Runbook | Root path for evidence files |
| `<<VENDOR_EVIDENCE_LOCATION>>` | Evidence Collection | Path for vendor SOC 2 reports |
| `<<VENDOR_LOG_LOCATION>>` | Vendor Management | Log of vendor changes |
| `<<INFRA_CHANGE_LOG_LOCATION>>` | Change Management | Log of infrastructure changes |
| `<<REQUIRED_APPROVERS>>` | Change Management | Number of required PR reviewers |
| `<<RECOMMENDED_PASSWORD_MANAGER>>` | Acceptable Use | Recommended password manager (e.g. "1Password") |
| `<<BLOODWORK_MODEL>>` | Data Classification | Prisma model name for bloodwork (add when feature ships) |
| `<<HIGHLY_CONFIDENTIAL_RETENTION_YEARS>>` | Data Classification | Health data retention (recommend: 7) |
| `<<CONFIDENTIAL_RETENTION_YEARS>>` | Data Classification | PII retention (recommend: 3) |
| `<<SUPABASE_REGION>>` | Vendor Management | Supabase project region |
| `<<FLY_REGIONS>>` | Vendor Management | Active Fly.io regions |
| `<<POSTHOG_REGION>>` | Vendor Management | PostHog cloud region |
| `<<EMAIL_PROVIDER>>` | Vendor Management | Transactional email provider (e.g. Resend, SendGrid) |
| `<<OBJECT_STORAGE_PROVIDER>>` | BCP | Object storage provider (e.g. AWS S3, Cloudflare R2) |
| `<<RISK_REGISTER_LOCATION>>` | Controls Matrix | Location of formal risk register |
| `<<DEFICIENCY_LOG_LOCATION>>` | Controls Matrix | Location of control deficiency log |
| `<<JWKS_CACHE_TTL>>` | BCP | JwksVerifierService cache TTL (check src/auth/jwks.service.ts) |

### Cross-references to other Phase 10 tracks

These are referenced in the docs and code. Link to the final PR once each track merges:

- `feat/phase-10-audit-logging` — `AuditLog` table and `AuditService` backing the audit log sample
- `feat/phase-10-role-gating` — `RolesGuard`, `@Roles()` decorator, `RolesEnforced` meta-test
- `feat/phase-10-observability` — Sentry + structured logging referenced in controls matrix
- `feat/phase-10-rate-limiting` — `ThrottlerModule` referenced in CC6.6
- `feat/phase-10-gdpr-delete` — `GdprScrubService` referenced in P6.6
- `feat/phase-10-data-export` — DSAR endpoint referenced in P6.1
- `feat/phase-10-secrets-rotation` — secrets rotation runbook referenced in IRP and quarterly review

### No new env vars, no new Prisma models, no migrations

This track is docs + minimal backend code only. Zero schema changes.

### No new env vars added to `.env.example`

The evidence-snapshot endpoint reads existing env vars (`FLY_APP_NAME`, `FLY_PRIMARY_REGION`, feature flags). A new optional var `FLY_API_TOKEN` is read by `Soc2EvidenceService` for the Fly.io releases fetch — it defaults to empty and the endpoint gracefully returns an empty `deploymentHistory` array when absent.

## Phase 10 — Role-Gating Hardening (2026-05-08)

**Branch:** `feat/phase-10-role-gating-hardening`  
**Track:** 5 of 10 (Phase 10)

#### What shipped

- **Comprehensive role audit.** Every one of the ~115 backend route handlers was audited for role decoration. Found 23 controllers (~65 routes) that relied solely on `JwtAuthGuard` without an explicit `@Roles(...)` decorator.

- **@Roles('student') added to 23 student-facing controllers.** Routes that return user-owned data now declare `@Roles('student')` at the class level. This is documented intent — it means "any authenticated user (student, coach, or owner) can access their own copy of this data." Combined with service-layer `user_id` scoping, this is defense-in-depth.

- **RecentAuthGuard.** New guard (`src/auth/recent-auth.guard.ts`) that validates a short-lived HMAC token on sensitive actions. The token is issued by `POST /auth/recent-auth-token` after the user re-enters their password. Default validity: 5 minutes. Token is bound to the authenticated user's id.

- **RecentAuthGuard applied to `DELETE /users/me/account`.** Account deletion now requires re-authentication within 5 minutes. This is the highest-impact irreversible action available to a student.

- **RolesEnforced meta-test.** `test/roles-enforced.spec.ts` walks every controller in `AppModule` via NestJS metadata reflection. If any new handler is added without `@Roles(...)` or `@Public()`, the test fails CI with the exact route name. Bradley sees "Route is ungated: MyController.myMethod" in the build log.

- **Cross-tenant isolation test.** `test/cross-tenant-isolation.spec.ts` asserts service-layer `userId` scoping — user A's query never returns user B's data.

- **`docs/security/role-gating.md`.** Full per-route table: route → roles → guard → notes, generated from the audit.

- **`src/auth/README.md` extended.** Added role taxonomy, decoration rules, re-auth flow diagram, new env vars, new test coverage.

- **`.env.example` updated.** Added `RECENT_AUTH_SECRET` and `RECENT_AUTH_TTL_MS`.

#### Files changed

- `src/auth/recent-auth.guard.ts` — New: RecentAuthGuard + issueRecentAuthToken helper
- `src/auth/auth.service.ts` — Added issueRecentAuthToken method
- `src/auth/auth.controller.ts` — Added POST /auth/recent-auth-token endpoint
- `src/auth/auth.dto.ts` — Added IssueRecentAuthTokenDto
- `src/auth/auth.module.ts` — Export RecentAuthGuard
- `src/auth/README.md` — Extended with Phase 10 section
- `src/users/users.controller.ts` — Added @Roles('student') + RecentAuthGuard on DELETE /users/me/account
- `src/profile/profile.controller.ts` — Added @Roles('student')
- `src/timeline/timeline.controller.ts` — Added @Roles('student')
- 20 × student-facing controllers — Added @Roles('student') + RolesGuard
- `docs/security/role-gating.md` — New: full per-route audit table
- `.env.example` — Added RECENT_AUTH_SECRET, RECENT_AUTH_TTL_MS
- `test/roles-enforced.spec.ts` — New: meta-test, fails CI on ungated routes
- `test/recent-auth.guard.spec.ts` — New: 8 unit tests for RecentAuthGuard
- `test/cross-tenant-isolation.spec.ts` — New: service-layer scoping tests

#### Follow-ups

- Apply `RecentAuthGuard` to `POST /admin/users/:id/promote` and the Phase 10 GDPR force-delete endpoint when those PRs land.
- Migrate legacy bespoke guards (`CoachGuard`, `CoachOrOwnerGuard`, `OwnerGuard`) to `@Roles(...)` to eliminate the legacy-guard allowlist in `roles-enforced.spec.ts`.
- Add biometric re-auth token path on mobile (currently password-only).
