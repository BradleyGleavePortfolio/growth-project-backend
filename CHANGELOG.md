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

## [0.1.1](https://github.com/BradleyGleavePortfolio/growth-project-backend/compare/v0.1.0...v0.1.1) (2026-12-26)


### Features

* [alm] BUILDER-NOTE-BE - a workout keeps one note from the coach for everybody who gets it, and its minutes save by themselves ([a641a93](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a641a933b3d8b4eb8d5ab543d6b41c41ac530094))
* [alm] COACH-MONTH-BE - a coach reads the whole month in one small answer ([96f35cd](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/96f35cdbc7a2998ca80808944b428635ed3cb513))
* [alm] COACH-SEES-NOTE-BE - the rating and the note of a finished workout reach the coach with that workout ([6ebd66f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6ebd66f499ff46c5ce953c4b0c9e1a149a3e9e6f))
* [alm] COMMUNITY-ALERT-BE - a client's text in the community that matches the safety check tells the people who run it and the client's own coach ([f83ca1f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f83ca1f6748671125f0250601ced9932f9c317e1))
* [alm] INVITE-GET-PAID-BE - no link and no code is shared before Get paid is finished, free ones too ([6ada78c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6ada78c1fe073d2aa32a5ce0ee7f170d852a9a2b))
* [alm] MEDIA-TRUE-BE - the private storage place for PDFs is made by a migration, and no app login reaches it ([d9a998b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d9a998bbcc41af902652546e4d32e980984925a5))
* [alm] NEEDS-ANSWER-BE - a client who was read and not answered stays on Needs you until the coach answers or taps Done ([d2282f3](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d2282f3d06dd53b87dfb3046d314c99c5fd116a2))
* [alm] PAID-NO-ACCOUNT-BE - a web payment without an account raises one money alert ([d5b3cde](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d5b3cde88f6148a8665daaf762ac5209f3c1ae56))
* [alm] PLAN-DAYS-LATER-BE - one change for all the later days it fits ([02d796d](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/02d796d4e1f60d1515ed1051e43fd5ec8fad01ae))
* [alm] PLAN-DAYS-TELL-BE - the client hears of a changed workout, once and never at night ([bdb1b49](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/bdb1b492d123f1065b06cf08070ee39592bf9857))
* [alm] PLAN-DAYS-UNDO-BE - one tap takes a sent change back from every day it reached ([05473da](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/05473dab9d30c04a04270820b45733d47dc5b8ca))
* [alm] RECIPE-LINES-BE - read an ingredient line ([746e7fd](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/746e7fd11161018ac02a419cc511ed1700fce9b8))
* [alm] RECIPES-BE - recipes that belong to the app ([8e1129f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8e1129f64e2f018db2e9fab30c2f06c1eb789042))
* [alm] SESSIONS-REPEAT-BE - a coach books a session with a client, once or every week ([98ea69f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/98ea69fb7ba39ab815acfb086ebabc1146c8d8a2))
* [alm] SESSIONS-REPEAT-BE (2 of 2) - a coach books a session with a client, once or every week ([2dcd117](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2dcd11746ae1b82ca53620e45b81ca96e6483da6))
* [alm] SESSIONS-ROW-BE - a coach cancels one session or that one and all that follow ([d5d32ff](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d5d32ff3924758c0a9798840124e1ccf9bdce712))
* [alm] TOUR-KEEP-BE - the account remembers a skipped tour and the tips a person has seen ([f0c0bd9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f0c0bd974f37bb4aeefdb515aa6136270fbb6061))
* [alm] UNPAID-PLAN-CLOSES-BE - an unpaid plan closes to the client on day 10 and comes back when it is paid ([4b83a75](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4b83a7501302da45521741b12478b924f90e554d))
* a client answers the coach's own questions, and the answers stay with that day (CHECKIN-KEPT-BE) ([938821c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/938821c381c1a7123e745fcd3e497d600df8fa57))
* a clip in the private folder plays on the page of its exercise (CLIPS-ON-BE) [skip ci] ([be44a36](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/be44a362992fc7bd9bf6fe06751201ec8a7cc091))
* a coach cancels one session or that one and all that follow, and a move says what the coach saw (SESSIONS-ROW-BE) ([b1ee43f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b1ee43f4af8ac9088f19e0d5737ea04f94014fee))
* a coach reads what stands on the dates of a session with a client before booking it, once or every week (SESSIONS-REPEAT-BE) [skip ci] ([f6aa90f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f6aa90fc87b949078fb5fda50b3482d251180aec))
* a package message carries the client's first name, rings once and can be a check-in (PACKAGE-WORDS-BE) [skip ci] ([a8cfaee](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a8cfaeedbaa3a34e2debc5f45d62dfeaf877d110))
* a web payment without an account raises one money alert, and the page says what to do (PAID-NO-ACCOUNT-BE) [skip ci] ([57167dd](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/57167dd402fece515e6728df0d8c757307ac269d))
* a weigh-in can move to its right day, and the weight trend follows a correction (WEIGH-IN-FIX-BE) [skip ci] ([9921a43](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/9921a43ad05f9e598aa0d4eed75f9bbc3513c482))
* an exercise added to a day comes to a later day as often as the changed day has it (PLAN-DAYS-UNDO-BE, part 7) [skip ci] ([aad2cd7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/aad2cd741c0acf00505cdfd28fede08f460ce612))
* an exercise added to a day comes to a later day as often as the edited day has it (PLAN-DAYS-UNDO-BE) [skip ci] ([8dedc28](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8dedc287b9aec40eb3eed100b01bbfaa789e753c))
* CHAT-PHOTO-BE - a coach and a client send each other one to three photos in their chat [skip ci] ([3325f45](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/3325f45baec08ecf7cb66f1816851d1f5596a3fe))
* CHAT-PHOTO-BE first half - upload links and every rule of a photo in the coach and client chat [skip ci] ([4213669](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4213669a91c7717e6ee94738db1d278d3452d0e0))
* CHAT-PHOTO-BE second half - photos are sent, read, edited and deleted in the coach and client chat [skip ci] ([66510f0](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/66510f0373ad86ab6fe421aada98c3dbf19a3f50))
* CHECKIN-ASKS-BE - the coach decides what a check-in asks ([1c7f697](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1c7f697b057a52bc42f3a93eac7cbe9849964c5a))
* CHECKIN-KEPT-BE - a client answers the coach's questions, and the answers stay with that day ([507d999](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/507d999f4a9666fb596ea309c3a70384ad17c5e6))
* COACH-MONTH-BE - one small read gives a coach the sessions and days off of a month ([dfdb85a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/dfdb85ad61378e245a1c238fed9d83feca92fd37))
* COMMUNITY-ALERT-BE - a client's community text that sets off the safety check alerts the people who run that place and the client's own coach, each once a day; nobody at TGP [skip ci] ([259b66f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/259b66f9a2e2974ebc149becad50373eeceeb590))
* COPY-WEEK-BE - a coach copies a whole week of a program into other weeks in one step, and takes it back ([d691f27](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d691f278800ccf42507c2ec259848d9e25953524))
* COPY-WEEK-BE - a whole week of a program is copied in one step, and back ([7266e58](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7266e5865c3528e6dbc1a21b8d3fe52d37941051))
* each finished workout a coach reads carries the client's rating and note (COACH-SEES-NOTE-BE) ([3ed2da9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/3ed2da917105c6fb22cd795ae0f5e48610fc0261))
* HEALTH-WEIGHT-GONE-BE - a weight deleted or changed in Apple Health is gone or changed here too ([1f2b122](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1f2b122e4701c9cf050071fd6c35f29c5ae688b4))
* MEDIA-TRUE-BE - a migration makes the private bucket coach-media and closes it to app logins ([072933b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/072933bf61fe20b50592374c7402dcacb633c37b))
* NEEDS-ANSWER-BE - read or unread makes no difference, and Done's column takes the next free number [skip ci] ([3d4ed90](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/3d4ed90852fe06ca40f8f0a5d83ccf341da61375))
* one change of a client's day goes on to the later days it fits (PLAN-DAYS-LATER-BE) [skip ci] ([797e029](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/797e0299b31e63ab5cb62e1eaf1f8fa1f1d39366))
* one tap takes a sent change back from every day it still stands on (PLAN-DAYS-UNDO-BE) [skip ci] ([511070c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/511070c06f7ca4e14492bd3aa4843995fad8ba5e))
* PACKAGE-DAYS-BE - a package sends messages and check-ins on their day, at the coach's hour, once ([af22b15](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/af22b1594624e5ff1ebdf1d43d8be6c511a5054f))
* PACKAGE-DAYS-BE - a package sends messages and check-ins on their day, at the coach's hour, once ([c2fc520](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c2fc520dbbe43683e8e1db9eb602f1a082bdf6cb))
* PACKAGE-WORDS-BE - a package message carries the client's name, rings once and can be a check-in ([38cca83](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/38cca83fb20593dbea91b4a4327682ef2534d3a5))
* read an ingredient line for the recipe page and the Prep guide (RECIPE-LINES-BE) [skip ci] ([1adbd50](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1adbd509419240fbfbfae28eeb0558ab4c03cc09))
* recipes that belong to the app (RECIPES-BE) ([4591e83](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4591e831d4b9b8da5a57618da6ef3114e25d090a))
* **scheduling:** [alm] SESSIONS-REPEAT-BE - a coach books a client, once or every week [skip ci] ([a2288d9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a2288d9d63360d61eeedcf01c23b07d34467d444))
* sessions know that they belong to one row that repeats (SESSIONS-ROW-BE) ([845bcc8](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/845bcc85929ab67cc628789907ad4f9f5d21348e))
* the account remembers a skipped tour and the tips a person has seen (TOUR-KEEP-BE) ([97d27c3](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/97d27c35f0eb33db88158a59c1c2affc328cbc28))
* the coach decides what a check-in of a package asks (CHECKIN-ASKS-BE) ([0427b9b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/0427b9bfe2e73983c4361826ab4fb8d6f288ab80))
* the exercise clips we buy play in the app (CLIPS-ON-BE) ([bc50285](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/bc50285c2dc9dfc24aa6482f4d25c67c1788ce1d))
* the stored Apple Health weights of a window follow the list the phone sends [skip ci] ([9b6d766](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/9b6d766e48aaf892495ce086a23a0fcd924c9b9c))
* UNPAID-PLAN-CLOSES-BE - an unpaid plan closes to the client on day 10 and comes back when it is paid [skip ci] ([e96b015](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e96b015b0bd1b68fb96e530bb8d2a4038a2b958d))
* WEIGH-IN-FIX-BE - a weigh-in can move to its right day, and the coach's list follows a correction ([e4c78b0](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e4c78b06e628c8482563fe0137753299a381a8aa))


### Bug Fixes

* "daily" is a day too, and six more kinds of moving take the day back (HELD-BURN-BE) ([f1087e5](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f1087e5a472e3e62ddff40a5210563de9b17cfe2))
* [alm] AI-LONG-ANSWER-BE - a coach gets the AI program at the size the form opens on ([bca83b9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/bca83b9c9ec6bf05330431f82f76a9a7390a097f))
* [alm] BLOCK-BOOKING-BE - a client in a block with the coach sees no open times and cannot ask for a new session ([e9617a5](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e9617a542b785b0d548af62946534112d4994f41))
* [alm] CHAT-PHOTO-BE - a coach and a client can send each other photos in their chat (first half: upload links and rules) ([cc64f56](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/cc64f56f0ec310d31e1f8ee96ac7ba152680e5e2))
* [alm] CHAT-PHOTO-BE-2 - a coach and a client can send each other photos in their chat ([dbc61fa](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/dbc61fa738233c71acb26163f7ab01eaf90b3c3a))
* [alm] CHAT-PHOTO-BE-3 - a photo sent twice, or in the moment of a block, ends as the person expects ([ab4c506](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/ab4c506abdf2cc436a97cbf9de92b4527a9a26a5))
* [alm] CHAT-PHOTO-ERASE-BE - photos of the coach chat go with the account, and the privacy page names them ([303615b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/303615ba4ec1fcfd4685a1e38cae90f11ad4449c))
* [alm] CHECKIN-SAFE-BE - words that need the coach are seen in a client's own answers too ([9505516](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/9505516351a0cc4f8545f86411a79fe9628a6a9c))
* [alm] COACH-COUNT-BE - archived clients are not counted, no program twice, one business name, a sign-in fault says so ([e42e074](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e42e0740a7e38601b9214316f29ec16139b473db))
* [alm] COACH-ZONE-BE - a coach's calendar runs on the coach's own clock ([7802eb0](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7802eb0d8a3538e33d4577614aae6ac639dd264a))
* [alm] CRISIS-NUMBERS-BE - a number with a comma is read as one number ([eb3e753](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/eb3e753289200995cda03206ceb4d13d7d16379b))
* [alm] CRISIS-NUMBERS-BE - a number with a comma is read as one number ([811b0ca](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/811b0caeaf8ea41079389d4f6b9664c57e36977b))
* [alm] CRISIS-NUMBERS-BE - fix round 1 [skip ci] ([1653c04](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1653c04a302ec20d02cd5e50480a8e4e847a3f79))
* [alm] CRISIS-NUMBERS-BE - fix round 1, with main taken in ([4232322](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4232322f845d6ff33ef6a4b5611cbec7d459a3f8))
* [alm] DISPUTE-MENDS-BE - the email about a won dispute never asks for a payment twice ([87d51ce](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/87d51ce985dbd93dba427f15b9a967f1d4751f7a))
* [alm] EMAIL-NAME-BE - every email and every pay page says TGP Fitness ([d4d2a51](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d4d2a510345d7c17519ccbe7876f011d73ce148c))
* [alm] FIRST-NIGHT-ALERT-BE - a new client is not reported as at risk for things there was no time to do ([e0dfab8](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e0dfab899fe4d25b2e97a4f8dfbda13af7176464))
* [alm] GOAL-MOVES-BE - a changed goal moves the daily number the client reads ([c7e8c3f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c7e8c3fced330822f6929a7a96d8b3739954bbe9))
* [alm] HELD-BURN-BE - a false workout claim no longer passes as the held number ([452f7d5](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/452f7d5022d0e1c9c32aae17a083a0d829d51d98))
* [alm] HELD-NUMBER-2-BE - a held number stays held when two people save in the same moment ([1473ae9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1473ae9214b4ef52ad9966e56f40a4c528f50368))
* [alm] HELD-NUMBER-BE - a held number is told as held, and no low number lies over it ([127222c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/127222cc955eeb881d085eadc576998559370508))
* [alm] JOIN-LINK-FREE-BE - the free Getting started package steps back once the coach sells something, and a locked client can block ([8165b4c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8165b4cfec96124ef5b28e7cb62c9b512f27d633))
* [alm] LOCK-HOLDS-BE - a payment lock ends by paying ([cc25718](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/cc25718a88490dc373e8d01979181fe22ef80792))
* [alm] MONEY-EMAILS-BE - the emails for a failed plan payment and an unfinished checkout say what is true ([d56f08f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d56f08f6d8e756bdf106593909e581bfaf6a8581))
* [alm] NAME-PAGES-BE - pages that send a person to the app call it TGP Fitness ([01c5caf](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/01c5cafaf21a562c2d4102a5ec74c22bf4bc418e))
* [alm] ROMAN-BURN-WORDS-BE - a held client never reads that training burns the target ([95dd822](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/95dd82206cb203d698afd8f610ccdde706736aee))
* [alm] ROMAN-BURN-WORDS-BE - a number with a comma is read as one number ([652f451](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/652f451845b9d71c973d85f80ffd1897a435dcf6))
* [alm] ROMAN-BURN-WORDS-BE - fix round 1, with main taken in: the six mends and the measure of both seats ([fca76c8](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/fca76c8f873527f7962f697a812be869fed1856d))
* [alm] ROMAN-BURN-WORDS-BE - fix round 1: a held client keeps what is no advice to eat less, and the floor stays as shut as on main [skip ci] ([e8d4c97](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e8d4c97d9e89f1696afaf4a99cf8dde85a5f4849))
* [alm] ROMAN-BURN-WORDS-BE - fix round 1: a meal on the other side of a number, and burn in the next clause, excuse no day under the floor ([610a2bc](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/610a2bc35fd407a25ed315e3cc8c1e272b80dc9c))
* [alm] ROMAN-BURN-WORDS-BE - fix round 2: a training that opens a sentence is no name, the floor is judged on the whole sentence too, and more true reasons stay [skip ci] ([0f8f2d1](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/0f8f2d1a6b375c12b65e72a5ad9159b53a834754))
* [alm] ROMAN-BURN-WORDS-BE - fix round 3, point 6 (with the operator), with server main taken in ([92097d3](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/92097d3619d27a877d0f34b82e2fee0637340855))
* [alm] ROMAN-DAY-BE - Roman knows every exercise of the day, and says so when it sees only a part ([8b8147a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8b8147a9a6f9421f0d1060161b55293bcbe92ffb))
* [alm] ROMAN-MAP-BE - Roman knows where things are in the app and calls it TGP Fitness ([16e9568](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/16e9568c2fd75a44b7eea1527b5620c1780ee40a))
* [alm] ROMAN-WHICH-DAY-BE - Roman names the same day for a workout as the client's plan ([8f348ca](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8f348cabed0309ac85ebbb5ee28fe2c9af65a63b))
* [alm] SAVES-TRUE-BE - the coach can change the bio clients read, small food amounts are kept, a joined invite cannot be revoked ([b3597a0](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b3597a08a6df4d49e5a7f3b2e75868a0e0b920d8))
* [alm] SIGNUP-KEEPS-COACH-BE - the end of the sign-up keeps the number a coach has set ([2977e4b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2977e4b54c1f93c8704757d94a04ba616fa8d9ae))
* [alm] SORENESS-UNASKED-BE - soreness nobody was asked about is never told as a fact ([2d6afcf](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2d6afcfb3bb99f6081a2fe71b4026164e708bf18))
* a changed goal moves the daily number the client reads (GOAL-MOVES-BE) [skip ci] ([f1da37c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f1da37cb64407718a21b236b59dd7e57c96027c6))
* a draft of a reply from before an own answer is old, as one from before a changed note (CHECKIN-ASKS-BE) ([7c214d8](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7c214d8110c908d095bac345935de7659c8cae94))
* a fault of the sign-in service answers 503 and is not a wrong password (COACH-COUNT-BE) [skip ci] ([420b5f3](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/420b5f39259057e32196836b97797509af169dc1))
* a gap counts only once there was time for it, and the finance one only for users of the finance app (FIRST-NIGHT-ALERT-BE) ([f783383](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f7833835d57ff4237aaacf77b72616af18c8447e))
* a health record that a coach prompt names can be sent again [skip ci] ([3ba9abe](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/3ba9abe06bb829bb47635c7a28b9dcf44814c494))
* a held number stays held when two people save in the same moment (HELD-NUMBER-2-BE) [skip ci] ([9de86c6](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/9de86c6126557a28b9a1cadbd459787d6a46a39f))
* a later day keeps the one more it had of an exercise, a weight stands only beside work it was given for, and an exercise taken out of its superset leaves it on every day (PLAN-DAYS-LATER-BE, fix round 2) ([d880416](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d880416a787d3da9498c2237a4ecb5880b9ec8e1))
* a later day's own weight gives way only to a lighter one (PLAN-DAYS-LATER-BE, fix round 3) [skip ci] ([ed97fee](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/ed97feef1d20ba708f33376b6f675de41b61f726))
* a long row of brackets in a message is read in one pass (PACKAGE-WORDS-BE) ([6572b3b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6572b3b9bfed10e74abb23a2f6d4f8f17f7d6027))
* a message without a name keeps its capital beside an emoji, a dash and a colon (PACKAGE-WORDS-BE) [skip ci] ([fa0006d](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/fa0006d5ce7b9c9026b7e4c21dec108be2c5c570))
* a program is not sent to a client who is on it already, and the count says who will get it (COACH-COUNT-BE) [skip ci] ([a3dcc55](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a3dcc555b80faccbf3ec1c8db1acb7b94cd4015a))
* a sign split over the note and the own answers of a day is read as one text (CHECKIN-ASKS-BE) ([1ec9ccc](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1ec9ccc50b066643795abbb389a77a5182201ac0))
* a swap back gives a later day its own first weight, a second added exercise goes where it stands here, a day that reads the same stays (PLAN-DAYS-UNDO-BE) [skip ci] ([003ad40](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/003ad4045c5bc7343b852a8f2ac4a9b9d9288942))
* a swapped exercise stays as often as the changed day has it, a swap brings its unit and weight, and one taken off and added again is moved (PLAN-DAYS-LATER-BE, fix round 1) ([c370672](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c3706722a02a820d8ac4b7c06e387bf186a0409f))
* a window that cannot be read is a 400, and the tests hold the sign-in guard and the transaction [skip ci] ([3a3b3b0](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/3a3b3b08ef8cfc15adfe78e9ea30c3cb7f28a3dc))
* active today counts from the coach's own midnight (EMAIL-NAME-BE) ([eb5e066](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/eb5e0665a9e9f14c519c1d12accfdab348a3d9e7))
* ALREADY-UNTIL-BE - has it already says from when until when, no client holds up the others, and an archived plan goes to nobody ([dbba04a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/dbba04a2e8dc6e03bd60df0e2554bc04abe6fd67))
* ALREADY-UNTIL-BE - has it already says until when ([a0a84b7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a0a84b71f247d967186d1e2096bb0e06a5868360))
* an archived client is not counted as a client of today; the safety alert still arrives (COACH-COUNT-BE) [skip ci] ([3568c08](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/3568c0834feba070792d28f5b2bedd3ec0638a54))
* CHAT-PHOTO-BE-2 - a copy is claimed before it is made, an error page of storage is 503, a clean-up changes no answer [skip ci] ([deafcdd](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/deafcdd38b31228ae18d4271a74c79feb435425f))
* CHAT-PHOTO-BE-3 - a photo sent twice or in the moment of a block ends as the person expects [skip ci] ([64c51ff](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/64c51ffa8d05149398ef6ef5c0d394e6fa4e85a1))
* CHAT-PHOTO-ERASE-BE - a deletion takes the chat photos on both sides, the download lists them, the privacy page names them [skip ci] ([695b2ce](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/695b2ce33cadea44fac476f05bc394f68fbe8a41))
* COACH-COUNT-BE - a client who bought the package again gets the program, an ended purchase counts for nothing [skip ci] ([94c9f88](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/94c9f8881a059ac381955d4ad027f4502c404b28))
* COACH-COUNT-BE - the invite page has the business name for every code of the coach [skip ci] ([e08623e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e08623efdfb10f825edaa10d272d3c69f3387b59))
* COACH-ZONE-BE - a coach's calendar runs on the coach's own clock [skip ci] ([4011709](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/40117091050bce7c043d20313ccdba7e1ca1057c))
* COMMUNITY-ALERT-BE - the check of a text asks for the alert service by its token, so that no circle of files keeps the app from starting [skip ci] ([16ad24c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/16ad24c534607e0e49acfd8e0ece95fc7f1b6f04))
* COPY-WEEK-BE - a save on the way and a copy or an undo no longer wait for each other ([2849b36](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2849b36f13a7de92981e4c2759fc9487dedb9e85))
* COPY-WEEK-BE - the copy of a whole program stays as it was, and the note's own check sees the row of a copied day ([8901e1c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8901e1c9aa99ca8fb450917dcb562db503b82baa))
* DISPUTE-MENDS-BE - a try that lost the row keeps nothing, and the page opens true for an unread payment ([50b7e5f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/50b7e5f41da0d20c66998bbf432afc9968dc8f18))
* DISPUTE-MENDS-BE - the email about a won dispute never asks for a payment twice [skip ci] ([5526071](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/5526071dc83f802e22727acc29df6fde34303357))
* every email and every pay page says TGP Fitness (EMAIL-NAME-BE) ([066e388](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/066e388321610e0e997854f1b4e6d4eaee36e17f))
* HEALTH-RESEND-BE - a health record that a coach prompt names can be sent again ([6d9fea1](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6d9fea1d0cb7922b2f39a3854357fb72d382d43a))
* HELD-NUMBER-BE - Roman reads whether the number that counts is held, and the row at the end of the sign-up lies over a low number that got in [skip ci] ([de22942](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/de22942c890f7d839bb58b0456c23fddc854c99d))
* JOIN-LINK-FREE-BE - a client locked out after a failed payment can block the coach ([b778b73](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b778b73646392adf4ff9b5c1ae730878f98439d1))
* JOIN-LINK-FREE-BE - one read for the ordinary coach, the package held longest, and an ended plan is not called active ([199295a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/199295a43c210a43ea0a17d3fbfde4d9c4b2d9c7))
* JOIN-LINK-FREE-BE - the free Getting started package steps back once the coach sells ([f7bc313](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f7bc3134310388dfb813470b7476c429a01b2094))
* LOCK-HOLDS-BE - a client who holds a live plan reads that plan on the coach's link ([08e6f56](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/08e6f5699709f7fa31f3809d5a689b3baef6b058))
* LOCK-HOLDS-BE - a payment lock ends by paying ([84ac69c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/84ac69cdd1541c1cef4424159fceab5445a8175b))
* LOCK-HOLDS-BE - a renewal that waits on the coach's Stripe account is no open payment of the client ([f0b1772](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f0b177283bf9731219cd7a1fe1217fc51281ee92))
* LOCK-HOLDS-BE - Google, Apple and the role step say that a client is in already ([e51acd7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e51acd730115bc09b3d499b7a3712efc372100b9))
* LOCK-HOLDS-BE - no free package is added beside a plan whose payment is open ([4e016fe](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4e016fe1f0aa47ecb256e922a65c5f9b35165c5c))
* LONG-ANSWER-BE - a coach gets the program at the size the form opens on, and a program cut off is said [skip ci] ([2a8ab2f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2a8ab2f18f91569f92df6987ce43d800e4f4c58f))
* LONG-ANSWER-BE - more than 56 training days are refused before the call, with the same sentence [skip ci] ([57314e4](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/57314e4269c656ed482e045a04708e686de8a92b))
* LONG-ANSWER-BE round 1 - no second call once the wait ran out, one log line, 30 seconds for the calendar of a long program [skip ci] ([0d79e34](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/0d79e34423075f798575c270cd5c26c379bc3b2d))
* moving an answer to another day reads no whole check-in row (CHECKIN-KEPT-BE) ([4b22827](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4b22827e6acd2fba42615414d2b5f43bf7c81be7))
* only what the body burns in a whole day passes as the held number, whatever the training is called (HELD-BURN-BE) ([41d9852](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/41d9852ba8b34e0e8421ff2a90d06e20531be090))
* PACKAGE-DAYS-BE round 1 - the picked day is the coach's day, and a client with no zone yet still gets the hour where they are [skip ci] ([e30bf7d](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e30bf7d7ce85fd53ab3e12a34dcaff49c498a786))
* Roman knows where things are in the app and calls it TGP Fitness (ROMAN-MAP-BE) [skip ci] ([2a1c700](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2a1c700f68fa6364f5e757ca91cf948341322eff))
* ROMAN-DAY-BE - a day is named whole up to thirteen, because the cut costs more than it saves below that ([da6f054](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/da6f054d829b8db5106028dca087e607d535e33d))
* ROMAN-DAY-BE - a row says so many reps or so many seconds, in short ([2deafd4](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2deafd4280208c0334b10448853fb8f1d70c303a))
* ROMAN-DAY-BE - in a full block a day of more than eleven goes back to eight before any older part, today too ([dea1e69](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/dea1e69a71ff1b355e95d7cc7d3261d60e4828e0))
* ROMAN-DAY-BE - Roman knows every exercise of the day, and says so when it sees only a part; a workout left out is not today's ([7f9b343](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7f9b3430d7b3c708d6c3759bdcfd81fa4a64c936))
* ROMAN-WHICH-DAY-BE - Roman, the Copilot and the proposals name the day a workout is planned for ([844bc8e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/844bc8e0f49792b149603e80e3f0e80706c32bcd))
* **roman:** advice to eat less is read in one way only, so no answer is slow ([e06f70e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e06f70eef039865f2cf499f0cfcf75d6eb6ac081))
* **roman:** the held number is no order to burn, and hangs on nothing named before ([a20063b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a20063bd242a230ea3f58adf5874ca51760cf701))
* **roman:** training is never told as burning a number held at maintenance ([c49000c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c49000ce89f801a706528ed6941ac2e5f5cb0439))
* SAVES-TRUE-BE - the coach changes the bio clients read, small food amounts are kept, a joined invite is not revoked ([6b1ad12](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6b1ad12f2920c14b2aa00a84050716ac86198067))
* SAVES-TRUE-BE - the draft of the consultation always holds the bio of the card ([720037f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/720037f224b07a341b1b01838b4aeb19403824d6))
* **scheduling:** the press takes every row that the look lists, also when March 14 is its first date (SESSIONS-REPEAT-BE) [skip ci] ([a2edfcf](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a2edfcfe4a2b7280d0ca4226689efc753d67cd03))
* SIGNUP-KEEPS-COACH-BE - the end of the sign-up keeps the number a coach has set ([a273d85](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a273d85a0c0ba69976fc25c1e83ac3d09388c0bb))
* soreness nobody was asked about is never told as a fact ([62bdf2c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/62bdf2c314dd262b79f695595be4663953c645ca))
* SWAP-ONE-UNDO-BE - a new exercise is stored where the coach put it ([7d35325](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7d35325437eee224d23e38bef8793f485e4a67f0))
* SWAP-ONE-UNDO-BE - a new exercise is stored where the coach put it ([a816bce](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a816bcea5adc91e363a0c885f60cf08e96edfa88))
* SWAP-ONE-UNDO-BE - a workout is read for a new day once its last save is through ([48927ff](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/48927ff0f4368824f261650e5611aa194c58d6be))
* the audit row names the first day asked for; two cases more (PLAN-DAYS-UNDO-BE) [skip ci] ([39b4aff](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/39b4affa4bb9f91cab1ba9425bec1a02dd13a0e1))
* the business name saved on Business profile is the one clients read (COACH-COUNT-BE) [skip ci] ([c6ff0ed](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c6ff0edd9d09f2f3e289958bb53065f659b94af6))
* the count is written only where it changes, as before (PLAN-DAYS-LATER-BE, fix round 2) ([d3b56be](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d3b56beb080e3f36d6914b0106e7ac116ed49eda))
* the emails for a failed plan payment and an unfinished checkout say what is true (MONEY-EMAILS-BE) ([a8c9bcd](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a8c9bcd0650e708542a57c6434084d74cfaa0068))
* the list of drafts that wait stays as it was (CHECKIN-SAFE-BE) ([15f5311](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/15f5311bc0cc870dbd45028d081e06f2ebf49946))
* the note of a number kept at the floor says so in plain words (GOAL-MOVES-BE) [skip ci] ([a68a8f6](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a68a8f6220533b0293fc7207f8f7c281342189c8))
* the push of a changed workout opens that very workout, and a day that reads the same is not told (PLAN-DAYS-LATER-BE) [skip ci] ([54aa6f9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/54aa6f9a5616823e5c96c8c9ed2a144a5d1fb047))
* the refusal of a low number stays where it stood, only asked behind the lock (HELD-NUMBER-2-BE) [skip ci] ([ff757fb](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/ff757fb813fc39a6f3bbc1b8e45ffc0bf8247d2f))
* the refusal says what to write, no waiting block after messages alone, a name is cut by whole characters (PACKAGE-WORDS-BE fix round 1) [skip ci] ([550646d](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/550646dadc9b90c20e570adca2d5ba7a205b5563))
* the same list of weights in pounds removes and adds nothing ([0c78832](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/0c7883223fc131d56a5639831b1b28fb1528195d))
* the shopping list names the size of a can, and adds equal sizes only (RECIPE-LINES-BE) [skip ci] ([f0d58a7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f0d58a771f9b39bab6f6d861d149687be3cf5e0d))
* the table takes no library recipe the allergen filter cannot judge (FIX-1425 round 1) [skip ci] ([b19a37c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b19a37ca9a565a7d27e1f3f59e9f4657712cdb1b))
* the week's and the month's read are written so that the register of member content reads can follow them ([51cc4cd](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/51cc4cd67d0c6ed5a2d90158f571bd2a0cf4e33f))
* the where of a record sent again names its keys, so the scan of member content can follow it [skip ci] ([61c4624](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/61c4624cc1696e56185f65277a8dc8481723a3dc))
* words that need the coach are seen in a client's own answers too (CHECKIN-SAFE-BE) ([35d0aa1](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/35d0aa1665b70afd6cfec1765b01c56330baddd8))
* WORKOUT-GONE-BE - a workout that was taken out answers one way, and no Save ends in a 500 [skip ci] ([233c1fd](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/233c1fdc0985d4e01fd1146a5ba50aed418545ba))
* WORKOUT-GONE-BE - a workout that was taken out must not take a coach's work with it ([8cded60](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8cded604026d5d8ca12a561b8b5e030449d1f111))


### Reverts

* the added exercise on later days comes last, on the next head of the base (PLAN-DAYS-UNDO-BE) [skip ci] ([6b3944b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6b3944b0621d009bcd7ca2b10606a74b7581eb24))


### Documentation

* [alm] PAID-PAGE-2-BE - the money page ends right in four rare cases ([3f0a73f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/3f0a73fa3d3a8f6dbf30532511b0fb756bde6002))
* a second alert of a payment made twice has its own refund, and one payment always stays (PAID-PAGE-2-BE) ([2c623cf](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2c623cf7efcbb1008b6c8f1ebe2f8f1e641c21f8))
* how to give one of two payments back, and what comes when the other one fails too (PAID-NO-ACCOUNT-BE) [skip ci] ([84f2d4f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/84f2d4f464049707a85798137f2f8f6c1853c488))
* paid twice or more often, one payment stays and every other one goes back (PAID-PAGE-2-BE) ([7b6571a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7b6571a9b1edb4f215cd3fced5aadedf339f3780))
* the money page ends right when the buyer pays again, the other alert is read first, a plan lost its dispute, or nobody answers (PAID-PAGE-2-BE) ([313cbe8](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/313cbe841466406ac0b2c5ac127464233ebd9daf))
* the page asks for the status of the row before the choice, and says for each status what to do (PAID-NO-ACCOUNT-BE) [skip ci] ([fb07782](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/fb07782d8472e12870a434a12567057cf4b279e5))
* what sign-in answers when the sign-in service fails (COACH-COUNT-BE) ([6b5d3b6](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6b5d3b610bfbf0525b7fa8586ed3dccaa9f9ca84))


### Refactors

* ALREADY-UNTIL-BE - the two sets of a read by the key they stand under, and a test that holds the whole log line ([b4d9b85](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b4d9b85f04259cea0cef99c6def489dc741623b3))
* one check for an amount that goes on, not two (RECIPE-LINES-BE) ([1598889](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1598889f3de7e84e83c7ee58a6970b8a933024ea))
* the month's route stands before the week's, so that it joins the open work on sessions that repeat ([2434977](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/24349776f7f6027c510eb77db4fa15fe2b02f264))
* the read of the client's words stands beside the answer, without a guard no caller needs (COACH-SEES-NOTE-BE) ([c85b9a2](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c85b9a2412910ece0b304b857aa1c5769dac61c6))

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
