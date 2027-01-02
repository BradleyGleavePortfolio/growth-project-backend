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

## [0.1.1](https://github.com/BradleyGleavePortfolio/growth-project-backend/compare/v0.1.0...v0.1.1) (2027-01-02)


### Features

* [alm] a built meal can be turned off as the usual (USUAL-SWITCH) [skip ci] ([203c467](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/203c467f507adb5d43e7ea22d71894cb7466cec6))
* [alm] ANDROID-INVITE-BE - an invited Samsung gets three clear steps to the app ([934f18f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/934f18fba13449767b0aad8239ace17fa44d3bc1))
* [alm] BOWL-SERVER - a meal put together from a restaurant menu is one line in the day, to change and to log again (2 of 2) ([807082d](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/807082dd15129bb114748fc06eb2112fb987a6a2))
* [alm] BOWL-SERVER - put a Chipotle, Subway or Chick-fil-A meal together step by step (1 of 2: the menus) ([8b69988](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8b699885ddb6e4d190109789d60aeab853676700))
* [alm] BOWL-SERVER - save, change and repeat a meal built from a chain menu [skip ci] ([b9c2beb](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b9c2beb5c30668a4d200470c8d58e22e19376db4))
* [alm] BOWL-SERVER - the menus of Chipotle, Subway and Chick-fil-A with their own rules, GET /foods/chains and GET /foods/chains/:key [skip ci] ([a27faa7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a27faa7cf0d84da6cfc4a227f7341e8aec4c91ce))
* [alm] CHALLENGE-LIFE-BE - a challenge begins, ends and is over, and its coach reads it ([4b03138](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4b03138a448f7f40c8535417790c91956a78881b))
* [alm] CHALLENGE-LIST-BE - my progress, who set it and how many share, in the challenge answers ([df8dad4](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/df8dad4f2c77154ae37e5ed765bc66d974de4840))
* [alm] FIRST-NAMES-BE - other clients see a client's first name, the coach the full name ([804c70b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/804c70b594267a460aba45279f9db2b5bfd14b44))
* [alm] FLAG-PUSH-BE - a coach's phone tells them at once about a client who needs extra care ([c6a604d](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c6a604d2b0f62d2aef9774887af322b6baa47854))
* [alm] FLAG-PUSH-BE - a coach's phone tells them at once about a client who needs extra care ([dc361ee](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/dc361ee94c7877dd279c4ef704a9ab32c1c5a305))
* [alm] FOOD-BRAND-ALONE-BE - "old bay" and "frenchs mustard" start with the brand's own food ([731024e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/731024e953e0f82c7f8dffd3e3a57951b6707f31))
* [alm] FOOD-BRAND-ALONE-BE - the brand's own food first also beside a brand without an s, and only at the start of what is typed [skip ci] ([53ae5e1](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/53ae5e1bc062354bc6c93370ea8d4fb003b5d642))
* [alm] FOOD-JOINED-BE - a misspelled food is found also while a service refuses, restaurants answer with their own menu, and the first food has no number the others contradict ([200ab35](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/200ab35691b147c0b9aa599193037fdcf255415f))
* [alm] FOOD-PLAIN-WORDS-BE - a plain everyday word starts with the plain food as people eat it [skip ci] ([573d2a8](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/573d2a8756dd4c38fe2e25b78c733876b675f44f))
* [alm] FOOD-PLAIN-WORDS-BE - a plain word like "rice", "steak" or "2 eggs" starts with the plain food, in the amount that is meant ([3e876fa](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/3e876faf34cea6ca389cb0d1737290226d944013))
* [alm] FOOD-PORTION-WORDS-BE - "medium banana", "nuggets 6 piece" and McDonald's find the food that was typed ([1bf3c8d](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1bf3c8d46c348e6947c3c1544f934c1afa815e5f))
* [alm] FOOD-PORTION-WORDS-BE - McDonald's dishes, "10 mcnuggets" and "nuggets 6 piece" find the food that was typed ([395f45b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/395f45b447c65f9cdb3229e902fc48032bd2b3ae))
* [alm] FOOD-RANK-BE - an answer kept in the old order is not served [skip ci] ([5398f2b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/5398f2b5b919b6131cb14c2412e600be9ec48971))
* [alm] FOOD-RANK-BE - the right food first: a Coke with its calories, the store's own brand, the plain product ([c7d5feb](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c7d5feba09b78a9487e5f39b596203194f22bb1c))
* [alm] FOOD-RANK-BE r1 (1) - a food that has 0 kcal for real keeps its place [skip ci] ([12d2174](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/12d2174fb6c11495835ce911d5852b1179c85abf))
* [alm] FOOD-RANK-BE r1 (1) - a row with no typed word in its name is another food [skip ci] ([c18673c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c18673c101a2a46076dc0f55cfbe39e856e09aa3))
* [alm] FOOD-RANK-BE r1 (2) - half, gallon, ounce, ultra, filtered, purified, spring describe [skip ci] ([67594f8](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/67594f8fc74a9e6346c51b0a9f65d5ffaddd6e3a))
* [alm] FOOD-RANK-BE r1 (3) - mini counts [skip ci] ([e79a5cb](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e79a5cb4510a25acfbeb21d8857266eb791d6167))
* [alm] FOOD-RANK-BE r1 (4) - the food behind a first part that is only the brand [skip ci] ([51608be](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/51608be48ffc591122b3e2c9d9d8e10826ce667f))
* [alm] FOOD-RANK-BE r1 (6) - of two rows of one name and brand, the middle of the name [skip ci] ([50c218f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/50c218f546316678979ba441454a92f2d1cf7e7f))
* [alm] FOOD-RANK-BE r1 (7) - a portion that is the whole pack is none [skip ci] ([0cd8a64](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/0cd8a64117958aa7abb4e8a3cbecd78d18fc30d5))
* [alm] FOOD-RANK-BE r1 (8) - cokes and 2 cokes find Coke [skip ci] ([1e20a86](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1e20a862001e4d281842cb204c438156ec5882f4))
* [alm] FOOD-SECOND-TRY-BE - a misspelled food is found also while a service refuses, and the first food has no number the others contradict ([327c811](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/327c811beea5713082d205c1e810077eeac29f10))
* [alm] FOOD-SPEED-BE - a word that may be a mistake is answered at once when a row holds it as typed ([2e5fd8a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2e5fd8a757b4986e73c69a394c739538d06c405b))
* [alm] FOOD-SPEED-BE - an answer after four seconds at the latest, whatever Open Food Facts does ([7611f6a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7611f6a2c1186a5328891261f0bc0f0b4157cfc1))
* [alm] FOOD-SPEED-BE - an early answer only when its first food is the typed one, and no request more than before [skip ci] ([8b7d744](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8b7d744d217da03ac3859446051051766ae6370a))
* [alm] FOOD-SPEED-BE - the typed food is shown within a second, also when Open Food Facts is slow ([4fe68cb](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4fe68cb1b5ca69529a30a088504f5ec9318b413f))
* [alm] FOOD-SPEED-BE - without a row that holds every typed word the search waits on, six seconds at the latest ([6c47dd8](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6c47dd8d09a345fb6b871a1ea727aaf40e11f8ac))
* [alm] FOOD-SPEED-BE and FOOD-FAST - a search our own foods can answer goes out at once, and no outside service is waited for ([f5c38e1](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f5c38e13d0d6bd32436ad99753836a11a799875c))
* [alm] FOOD-WORDS-SMALL-BE - "1/2 lb ground beef", "steak 8oz" and "two eggs" find the food with that amount, and one cheesecake is a slice ([af58fda](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/af58fda4ff89a69f7289efa6f28441303acefe22))
* [alm] FOOD-WORDS-SMALL-BE - "2% milk 1 cup", "1 1/2 bananas", "1 whole avocado", and protein grams are no amount [skip ci] ([35a6251](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/35a62513b30602902abbbcb8f117e4c5e8790a55))
* [alm] FOOD-WORDS-SMALL-BE - pounds and kilos, an amount behind the word or in words, a slice of cake [skip ci] ([b4854b7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b4854b711d24e8bc17100dc2120164a9376610ab))
* [alm] FREE-WORKOUT - a logged run holds its time and its distance, and an older phone does not lose them ([475f569](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/475f569c650e69b02a5c85d6afe07771a2d47be4))
* [alm] FREE-WORKOUT - a run holds its time and its distance, a set its seconds, a workout the time it began ([80020ed](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/80020eddc45cabb4adb758b44ad987245d9a5a98))
* [alm] FREE-WORKOUT - a workout holds the seconds of each set and the time it began ([197f624](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/197f624597029a91ed349e879e8b2c34adb9aec7))
* [alm] LAST-MENDS-8 - a wrong challenge total can be corrected (server) ([bf0a57e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/bf0a57e6dc092a64745c5bca6650348096556709))
* [alm] LEADERBOARD-PRIVATE-BE - the board's answers carry the chosen name, and sharing starts off with a new coach ([370daa5](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/370daa5ec17e3c2d0664d9953b3cbe550602ae35))
* [alm] LIST-LOAD-2-BE - a load of the food list takes the list of a look on main, and never waits without a word ([53bf099](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/53bf099600537e1c6a1ad5854a52e97ccb7e83a8))
* [alm] LIST-LOAD-BE - the owner fills the list of packaged foods with a button, and can take it out again ([36e1048](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/36e1048a7069e2c1d264d23ff854cb39c896d47a))
* [alm] LIST-LOAD-BE (1) - names that only say there is no brand leave the food list [skip ci] ([33902b4](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/33902b447c976a224ab442d756f1058cadc1e0ed))
* [alm] LIST-LOAD-BE (2) - the live server can look at the food list, load it or take it out [skip ci] ([c99c576](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c99c5768c1e41a506733dbeb757123c319764d93))
* [alm] LIST-LOAD-BE (3) - the button on GitHub that builds the list and works on the live server ([41325b1](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/41325b1a7e304144dbbcc040e467214c9f87a3ba))
* [alm] MSG-TIME-BE - a package message comes so many minutes after the purchase, and the first message rings ([f68dceb](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f68dceb841d6a2305affac84b634e5a6047b87d7))
* [alm] NAMES-OPT-IN-BE - a client can show the full name to the coach's other clients, and take it back ([cf43568](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/cf435686905fe83ef0d5f79f7ab0b5004072aa7c))
* [alm] NEW-CLIENTS - the roster says who is stuck in the first seven days ([4d691c2](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4d691c2656c02ff083a6e1a89bc293b5e48d6415))
* [alm] PROTEIN-SEARCH - "fairlife 30g protein" finds the bottle, and a shake shows what one bottle holds ([1888ebe](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1888ebeefd7d2a8cb70e4863c6759b1e1e5a218b))
* [alm] QUICK-ADD - a food can be logged without its carbs and fat (server) ([d1fb2f9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d1fb2f912d9767691dc8d989c63579bf934dd8c8))
* [alm] RECIPES-500-1-BE - 79 more dishes of the free VA books [skip ci] ([1309363](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1309363017b4fd82eb614f2a25d0ac35b0a6be1b))
* [alm] RECIPES-500-1-BE - eleven dishes another author may have written are out, six of our own come in: 185 [skip ci] ([4b8645b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4b8645b092a31e4b0b56a81fd31f63f25689ae0b))
* [alm] RECIPES-500-2-BE - 72 more dishes from the free books and pages, and the words the second check needs [skip ci] ([7ca2180](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7ca21804cbcb5561642f6b919b48bfdecdc5e462))
* [alm] RECIPES-500-3-BE - 30 dishes of our own that people type and the library did not have, 287 in all [skip ci] ([3bf86d2](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/3bf86d2aafc1ca3e6a237ab3101a77cbecccf4a3))
* [alm] RECIPES-MORE-2-BE - breakfast burrito, chicken noodle soup, egg salad, wings, nuggets, pulled pork and cookies [skip ci] ([11275be](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/11275bea3193acb70aee1196d9eb700c611afe64))
* [alm] RECIPES-MORE-3-BE - fried rice, shepherd's pie, shrimp fajitas, tuna salad, salmon packets, kabobs, tortilla soup [skip ci] ([8fe69cb](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8fe69cba9a413ad58d4216390c215390f0b67fae))
* [alm] RECIPES-MORE-BE - pizza, burger, omelette and 13 more dishes people type [skip ci] ([ab62efd](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/ab62efda62fb2690a5ebb773f4865f7a0e91b894))
* [alm] RECIPES-MORE-BE - pizza, burger, omelette and more: the dishes people type first ([3c8aa4b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/3c8aa4b8bf09d50c37c7fc4f9228c7cd1ff28a81))
* [alm] RECIPES-MORE-BE - the owner loads the recipes with a button on GitHub, and a recipe taken out stays in bookmarks and plans ([cd8c779](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/cd8c7792ec2664dcecb096a6bfa1f6f9dd35f555))
* [alm] REFUND-WORDS-BE - the page after a join code gets the coach's own words on a plan ([827e26f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/827e26f24e9aa26cccfd1333982f102d8a96dcb7))
* [alm] REFUND-WORDS-BE - the page after a join code gets the coach's own words on a plan ([7543cc7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7543cc7fb8303581726bbb689ecae77932f878f4))
* [alm] REFUND-WORDS-BE - the web terms say where a plan's refund rule stands ([0f4c736](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/0f4c736aac82a4983152bf663a6c858ca46b3c6f))
* [alm] ROMAN-COUNTS-BE - Roman reads sets asked for, sets done and exercises skipped ([a2b2fae](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a2b2fae9c99e4f3898fcb1b0818367b9458546c3))
* [alm] ROMAN-EMERGENCY-2-BE - more emergencies in everyday words get 911 or 988 at once, and no dose stands beside the help ([bf37427](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/bf37427814cd270df0b833c0fee2c42f5fa84e3b))
* [alm] ROMAN-EMERGENCY-WORDS-BE - a question about a dose names the prescriber, everyday words of an emergency get the 911 or 988 reply in Roman's chat ([87f81a2](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/87f81a28bb27226614fd908911983823675abd17))
* [alm] ROMAN-SYMPTOMS-BE - days of vomiting and other red flags get the medical reply without a medicine named ([bbbe475](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/bbbe475308073603e33886d951e18dfdf4d496f4))
* [alm] ROMAN-SYMPTOMS-BE - days of vomiting and other red flags get the medical reply without a medicine's name [skip ci] ([2d56785](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2d56785cec1b45ead63a5f49c627fecf7fb503c1))
* [alm] SEARCH-2 - "a glass of milk", "tuna 1 can" and "a dozen eggs" find the plain food with that amount ([a3be12c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a3be12c3d2f05e9328ff99b930fc96e484cfbda3))
* [alm] SERVER-SMALL-2 - American dates from Roman, who wrote is not quiet, an ended unpaid plan is told (server) ([bc6dd0a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/bc6dd0a0eb18dab8de765dfd0a472edf48372051))
* [alm] SHOP-V1-BE-1 - one shopping list: food of the planned week, chosen recipes and what the client typed ([edaa79b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/edaa79b5f8d3a9bd1b19c7df8c7154c4ba2954a2))
* [alm] SPACE-ROW-RULES-2-BE - rows of a space carry that space's community, and a space is archived once ([65112df](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/65112df88db12526d3dc75bda44b53f088867713))
* [alm] SPACE-ROW-RULES-BE - the database checks that a message's space and community belong together ([f4d79f9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f4d79f90e7434d4ad3d14ef41ca8d74f0487cbdc))
* [alm] START-SELF-BE - a client who joins without paying starts with the coach's own set, once ([7141235](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/71412357c4e97107f90585932d921a32a8d19485))
* [alm] START-SELF-BE - a coach's welcome package for everyone who joins without paying, one program after the sign-up questions, and what each client was given on the coach's list [skip ci] ([c9552a7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c9552a7106f8d5b7dafe30a0c245937e46a406b1))
* [alm] START-SELF-BE - the coach's list names what each client was given and what is to come ([7c6cef7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7c6cef7378a38d71c3d67d34e4dd427377918bd0))
* [alm] UNPAID-ALERT-BE - once a day the coach is told of a plan that stayed unpaid ([8cf6fb9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8cf6fb988e4e9b6d4c719deb1e96f30b822bf64f))
* [alm] USUAL-SWITCH - a client can turn the usual meal at a restaurant off (server) ([b3a0b5e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b3a0b5e5dc6e84158c3bb6242e65cdff5cdfc1ce))
* [alm] WATCH-PROMPTS-OFF-BE - coach prompts from wearable data are declared off until wearable connections are settled ([de9e462](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/de9e4620c6467af714218afc8b8263dbbda926dd))
* [alm] WATCH-PROMPTS-OFF-BE - coach prompts from wearable data are off until wearable connections are settled ([63d9c82](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/63d9c827463d61405758364472cea14f03cf45b1))
* [cabo] CALL-PAGE-BE - a coach reads one page before the weekly call, with private notes on the client ([867e50d](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/867e50d467798a280ed1d94f25090f108e210929))
* a block stays silent everywhere, also in the data export (LEADERBOARD-PRIVATE-BE) ([81559db](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/81559db833861ffe513711ea77ca7b2d5b83398c))
* a client can show the full name to the coach's other clients, and take it back ([ea225a6](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/ea225a635c385efee5423c7beb0b9555f3e370d0))
* a client's full name is no longer shown to the coach's other clients ([bc91c24](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/bc91c2413d8ec24e2ee6008b986a22efa1b4016d))
* a coach reads one page before the call, with private notes on the client (CALL-PAGE-BE) [skip ci] ([1803abd](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1803abdc3ea891dad0e80edf9e3655e77c732bd1))
* a message goes out so many minutes after the purchase, and the first address of a phone rings for what came before it [skip ci] ([f691b65](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f691b65d570f0b4b072193dc7f1b99e1d455e087))
* a person can correct their own challenge total while it runs ([3915d7b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/3915d7b8c89a466573e1cdfa8bca6e7518fd46aa))
* a search that names Chick-fil-A, Subway or Chipotle finds the food on the chain's own menu [skip ci] ([e18e5ff](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e18e5ffa0c2d54675b82d137cb157cd417059d11))
* a yes in a public space does not end, and no unit counts as another unit (CHALLENGE-LIFE-BE) ([7688035](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7688035a3208d416f123a102f7c63cf5e6016f56))
* dates the American way, when a client last wrote, an ended unpaid plan is told, every moved day is marked [skip ci] ([3b23c43](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/3b23c43e091cb25d9044c205051ac323583e42c2))
* everyday words on the 911 and 988 lists, chest pain that is denied, and one fixed answer to dose questions ([bc830a7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/bc830a773e62b0c6892851ca185241582944f873))
* **food:** "fairlife 30g protein" finds the bottle with 30 g of protein [skip ci] ([d56d58b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d56d58ba2202a9ca9ee30d63dfbc9db2bb1ecbb6))
* **food:** [alm] a glass, a can and a dozen are read in front of a food [skip ci] ([ae84397](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/ae843972f5161068298bc6d34cdbea417531468b))
* **food:** a food can be logged with its name, calories and protein; carbs and fat that are not known stay not known [skip ci] ([711ef2c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/711ef2ceab40cf3e6ccf68c28621ca19a848adb4))
* **food:** one row for one product, with a name and a serving that read well [skip ci] ([cbc2377](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/cbc2377ef0e3a72bbbb797a6da36a9e51cdaff15))
* NEW-CLIENTS, a roster row tells the coach the day, the four marks and where a new client is stuck [skip ci] ([64f6351](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/64f6351fe1b8348be7da7141f143cd1a97b624e7))
* **recipes:** all three parts in one merge, 96 recipes become 287 [RECIPES-500-3-BE] ([6fb29ea](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6fb29ea8abbeeb3a7257e8a6bcef62296192165f))
* **recipes:** seven everyday dishes of our own [RECIPES-MORE-3-BE] ([5960fd6](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/5960fd6bf3ff7f6f315a9fc1e4d6fc88f917cbb0))
* **roman:** a swelling of an allergy and pressure with heartburn get the 911 reply [skip ci] ([6c96bfd](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6c96bfd61a88660b4b3bfe1e17ee8085589a1b05))
* **roman:** one rule of points for 911, two parts for 988, only the dose leaves an answer [skip ci] ([f1b3253](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f1b3253381d4f7e140c1f43a3ad29b00985fe2bb))
* rows of a space carry that space's community, for the other tables that name both (SPACE-ROW-RULES-2-BE) [skip ci] ([8f45955](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8f4595533b785f1719a2f60fbc2bafa2fa557809))
* SHOP-SERVER, a recipe chosen again adds what no longer stands open, and bought food stays bought when the coach changes its amount [skip ci] ([5314673](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/531467362e31acbc068a75034f3d4e7929404722))
* SHOP-V1-BE-1, one read gives a client the one shopping list [skip ci] ([c995b8b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c995b8bcc7171345ff6821bc9592194ea2eabe30))


### Bug Fixes

* "subway italian bmt 12" finds the footlong and "chick fil a's nuggets" the nuggets [skip ci] ([d2db173](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d2db173d3f08b0c092c91a53f5d9f1f8d2bdcb3c))
* "without cheese" is one word on a restaurant's menu, chipotle as a flavour is no restaurant, and a broken menu file never stops the server ([5166b44](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/5166b4430d3f4ade874e71ea6d1caf51a8f1ef0f))
* [alm] a failed read of a coach's earlier notes is logged, not swallowed ([8f4da31](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8f4da314de26a479e53a673cf34c7ab497c16802))
* [alm] a known release tool, and the log names stage and reason ([727a8d2](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/727a8d29dd6a6e8c8759c54c30fb3ab9028e2274))
* [alm] a known release tool, and the log names stage and reason ([5649e72](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/5649e72046b322cfe2e7dd1e9f02f02026c7a171))
* [alm] a release says where it breaks and does not stop on Sentry ([62c0630](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/62c06304f2ae58495185c28e41f771bb096eca71))
* [alm] BOWL-SERVER - one save at a time for a client, and built meals stay out of the search on purpose [skip ci] ([cca7f2c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/cca7f2c52be601c150b1745d0891a6a634ad397d))
* [alm] FOOD-BRAND-ALONE-BE - "a&w cream soda" does not start with a row of the brand without calories ([af36b4b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/af36b4bfdfdea22d43068887416bbf27dbc0b75d))
* [alm] FOOD-BRAND-ALONE-BE - a food called just what is typed gives way only to one of the brand that says no more ([97e7fe9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/97e7fe96f6d7abb9bee7fdf18da9b7cdd4a6063d))
* [alm] FOOD-FAST part 2 - "kind bar 40g" is 184 calories, "protein powder 45g" 174, and a slice of turkey 17 ([b250835](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b250835277212142dcf8b1e8535e6423d470438c))
* [alm] FOOD-JOINED-BE - menus answer whole dishes only, half typed words stay, no second wait with the food at hand ([2c82d92](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2c82d92eef4003192be0ab6bcc0834db5c57b556))
* [alm] FOOD-JOINED-BE - the log names the line of a menu file that cannot be read, no exception text ([bd9bfb7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/bd9bfb76bf4efc49de76d2a51f679c02a2dbbb5d))
* [alm] FOOD-PLAIN-WORDS-BE - a number that names the kind counts nothing, one pizza is a whole one, meat and pasta by weight are raw and dry ([8fcef84](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8fcef846fa2a62fd7c52d8173303a32487c1380d))
* [alm] FOOD-PORTION-WORDS-BE - a client's own food with a size or a count in its name comes first again ([576558c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/576558c79a37495d1e8d42d263b30c8014f5ea69))
* [alm] FOOD-PORTION-WORDS-BE - McDonald's fries and McNuggets in USDA's other sizes; a typed size is left as it is typed ([5ae7d5a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/5ae7d5a0797afef6a213a7895c3cb4e0de2cc42c))
* [alm] FOOD-SPEED-BE - an early answer only when a row at hand holds every typed word [skip ci] ([4a2ac56](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4a2ac56b3cafb799cad52368f2ef37c009f5f917))
* [alm] FOOD-WORDS-SMALL-BE - two amounts and no food come to an end, "trail mix 30g" is 30 g, a pound cake, a slice of pie ([a832044](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a832044254cfcc64f2e61b9e973f6ded62a0195f))
* [alm] FREE-WORKOUT - laps of one name keep each their own time when an older phone corrects one ([d7c3a6b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d7c3a6b750648484a8e902aa0bfefeea0905154c))
* [alm] HEALTH-EMPTY-BE - with no health data to read Roman is not asked ([bbe0698](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/bbe0698e512cc558709bf4d9fd839bea36876add))
* [alm] HEALTH-EMPTY-BE - without a sample Roman is not asked, and the answer is the one for too little data ([bbf975e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/bbf975e438aabfe9cb4bc03257186d4da6224964))
* [alm] LIST-LOAD-2-BE - the branch main is asked for by its full name ([d689490](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d6894901f2eaadfae2d9cbcdc0f84b0d998a25bb))
* [alm] LIST-LOAD-GENTLE-BE - a load only with the new button, and the page says whether a stopped load has ended ([2a9c15f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2a9c15fdf705b008aaeb2f377684e52fb6b7a620))
* [alm] LIST-LOAD-GENTLE-BE - a take-back always ends a load that runs, and only a load that began may still run ([2e0ec81](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2e0ec81824b3fd2bba491b960f9e3fba8d8907d4))
* [alm] LIST-LOAD-GENTLE-BE - the big food list goes in small parts and stops by itself when the database is slow ([9c5ffaa](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/9c5ffaab128c81831137df0546a20461776307f4))
* [alm] LIST-LOAD-GENTLE-BE - the big food list goes in small parts, rests, and stops by itself when the database is slow ([9cdeb3a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/9cdeb3a8f1f658394d41113d50382637fcfb30ed))
* [alm] NAMES-SMALL-BE - the answer about the full name ends with a change of coach, and says which question it is to ([f3cef50](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f3cef50282ffec9464acf21091e5f5228fa66e59))
* [alm] ODD-NUMBER-BE - only a number the public typed in gives way, and never to a 0 [skip ci] ([5c184a7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/5c184a733229b2ed07662d021981e55d7dca8f6c))
* [alm] OPEN-TIMES-WHOLE-BE - an appointment length must be a whole number of minutes, as the sentence already says ([2329265](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/23292656c0d32668a983b91df4a7c41dcc8eb977))
* [alm] PROMPT-CLIENT-CHECK-BE - the wearable prompts ask for the present coach on every route, the subscribers of a package follow the rule of the other money routes ([4fbebbf](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4fbebbfd33c317bcf83fdeac72d1319429bf83e7))
* [alm] PUBLIC-WORDS-BE - the public pages say what is true today ([e63d487](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e63d487d8b8c7dc8fdb7e38e9005d1ca877529c5))
* [alm] RECIPE-CHILL-BE - Curried Chicken Salad chills for 30 minutes and says so ([d9ac62b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d9ac62b782c1ce1dc023ad1fd2335514ba9a252c))
* [alm] RECIPES-500-1-BE - 37 dishes print the longest time their steps name, and a test holds it [skip ci] ([295f050](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/295f0500cd7a9d1c9528efaf77b3c052fb43c3cc))
* [alm] RECIPES-500-1-BE - five more dishes print their minutes at the stove whole [skip ci] ([66f5650](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/66f5650d7c56f932aa11764f8a211450b72d18ee))
* [alm] RECIPES-500-3-BE - chocolate chips hold dairy, hot food in a blender lets the steam out, juice of three lemons, vegan dressing ([5f33941](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/5f339412ebc10fa3f9dc5e483cfcd4a14a8263d3))
* [alm] RECIPES-500-3-BE - vegan chocolate in three vegan dishes, frozen edamame and corn are cooked, paprika of the drumsticks as its page ([445e08b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/445e08b5e8fa40c233c16746d810584fcde8cf48))
* [alm] RECIPES-MORE-3-BE - pulled pork and both cookies print the minutes in the oven or cooker whole ([be15a09](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/be15a09a8d3efff183c210481966b413f161915f))
* [alm] RECIPES-MORE-3-BE - seven dishes print the time their steps take [skip ci] ([7c5bd20](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7c5bd20fdcd93c57b659215f357297ff00ebc5f6))
* [alm] RECIPES-MORE-3-BE - two descriptions in plainer words [skip ci] ([c2d6dbb](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c2d6dbb8a199bf39f819f7777bc861ea24ff5685))
* [alm] RECIPES-NINE-OUT-BE - counts of raw foods and one plain word follow the nine that left ([9eda2f3](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/9eda2f31bb3b09317f2a6aaab82102c134236866))
* [alm] RECIPES-NINE-OUT-BE - nine recipes leave the library before the first load [skip ci] ([4e63c32](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4e63c32472f763c965ca0573025780e42c135d33))
* [alm] RECIPES-NINE-OUT-BE - the test on a real database knows that no dish holds shellfish now ([2ac0c3d](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2ac0c3d49ed605ccd98d2198045dc3655656de6c))
* [alm] RECIPES-NINE-OUT-BE - three more recipes leave, and a test holds the twelve by book and page ([274960e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/274960eff4a700a0fc68d0f9e18a934d7207de0e))
* [alm] RECIPES-PASTA-SOY-BE - dry pasta may hold soy, lentils gluten, ground flaxseed tree nuts and soy ([fd54a95](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/fd54a957c5da4efb387779e81d803e00968af77c))
* [alm] RECIPES-SMALL-BE - eggs may be in bought bread, no meat with dairy for kosher, one cup of cheese, dry pasta [skip ci] ([b4ee3ba](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b4ee3ba7732687b09e77a2fec802dc989d93d9a7))
* [alm] RECIPES-SMALL-BE - one line of flour in words both checks know [skip ci] ([514ddf5](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/514ddf55d65af110297e0cf3db7e42a0a1c54ca5))
* [alm] RECIPES-WARNINGS-TIMES-BE - warnings that store brands print, and minutes that hold every step of the first 96 ([5292454](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/529245483daec4b6543de27f1665e8f78e9d47cc))
* [alm] ROMAN-EMERGENCY-WORDS-BE - only the words that send the client to the prescriber are left out, not the sentence ([39b842c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/39b842c0b75d96ee1cada77a761a817ce5a50188))
* [alm] ROMAN-EMERGENCY-WORDS-BE - something that presses on the chest and a squeezing around the heart are emergencies [skip ci] ([4613771](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4613771fb7b424310932e1c8c48e17e78413368d))
* [alm] ROMAN-SYMPTOMS-BE - a pain that has hurt for days is there now, whatever its tense ([c5560e7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c5560e76897e915e403b2cd5b060d71dd2467400))
* [alm] ROMAN-SYMPTOMS-BE - a stomach that hurt so bad is read as now ([ea971bd](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/ea971bdb811928479b1ca7d80a75fec47f0e4633))
* [alm] ROMAN-SYMPTOMS-BE - an everyday word far from the symptom no longer holds the reply back [skip ci] ([fe8fb60](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/fe8fb60de929ec732a16323238294b8b837b1144))
* [alm] ROMAN-SYMPTOMS-BE - eight more ways people say it, from a fresh list of sentences ([9734d3c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/9734d3cf69c7c0cbcd9990462966ad95f6ca6b33))
* [alm] ROMAN-SYMPTOMS-BE - fine since a faint only when it is not denied, the page reflowed ([c2a3172](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c2a3172390b57cbce1509e584d0a16d10d87aafe))
* [alm] ROMAN-SYMPTOMS-BE - only when plainly ill now, doubt goes to the model, which has the approved words in its rules; every pattern reads a long message in a few milliseconds ([ab35adc](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/ab35adc1cc5a3d9e6496dc4c563dee3c89aa75d7))
* [alm] ROMAN-SYMPTOMS-BE - the medical words never cut the answer to an eating disorder, and the rules for the model say so; a stomach upset told as past and nearly fainting in training go to the model ([41b508a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/41b508a9d9f67202201fc5134ca13346055a554e))
* [alm] ROMAN-SYMPTOMS-BE - whose illness, now or over, eating disorder first; a check-in keeps its draft unless plainly ill today; Call 911 and Message your coach under the reply ([3789bc5](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/3789bc54c30e9acfba751705ddfcf13eb0499688))
* [alm] ROMAN-SYMPTOMS-BE - words of an eating disorder always keep main's answer, without exceptions ([27f6f46](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/27f6f46245b27860eadbea93d4f31aa7fdd76928))
* [alm] SERVER-NIGHT - who joins in an American evening starts on the day they pick, and has the meal plan at once ([c90524b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c90524bdad4c430f325dcf37fc403bc53bdf6697))
* [alm] SERVER-NIGHT - who joins in the evening starts on the day they pick, and has the meal plan at once ([6905c62](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6905c62cf6db4c0cd626655291fa4b5518531db8))
* [alm] SESSIONS-AFTER-ERASE-BE - a deleted account leaves no booked session in the coach calendar ([649baf4](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/649baf4b62badee30982fc7105110d31ac475f0c))
* [alm] START-SELF-BE - a yes among the health questions: the gentle program comes alone, the welcome package's training starts when it is over ([b4142ef](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b4142ef458292cae1690514300bc2762ce7e4026))
* [alm] the release builds the image on GitHub's machine when Fly's fails ([b44116f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b44116fc6d437e8c46d29149ba99f085cbfa2965))
* [alm] the release builds the image on GitHub's machine when Fly's fails ([89bb5a3](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/89bb5a3a131e45a3492c61506dda24ea2dc2bc73))
* [cabo] CHECKOUT-LINK-BE - both ways back into a checkout answer alike and send the link by email ([d5ace1d](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d5ace1d9e905f9db0e7c29143eefcfb85f21d534))
* [cabo] CHECKOUT-LINK-BE - both ways back into a checkout answer alike and send the link by email ([4519997](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/45199971795eb9692613ab170e8d7eced37d4f0e))
* [cabo] SMALL-ANSWERS-BE - a block is for a person one meets here, and three routes give the right answer ([bab222b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/bab222b6b8945b88a1c4392017695103d813ca5d))
* [cabo] SMALL-ANSWERS-BE - a block is for a person one meets here, and three routes give the right answer ([a7bb379](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a7bb3790ceb0f6f06ebb91b9af1f255e0c6842be))
* a deleted account's sessions ahead are canceled and the coach's time is free ([63a85e5](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/63a85e575e4de465547a79d0711d9aea74ddd335))
* a message that waits for the first address shares one push with the next one of the same night [skip ci] ([1210eda](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/1210eda46c1052420ec3336865bb6ddd311c70df))
* a message without an author rings nobody ([6917021](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/691702192038032ac29539b71542fac68c8b2d26))
* a space is archived once, whoever taps second closes nothing (SPACE-ROW-RULES-2-BE) [skip ci] ([9154c70](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/9154c7000469cfce914f18180012dc026c3126f3))
* an ended plan whose old bill was paid after all is not told as unpaid ([8e54f81](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8e54f81f948df5126197d04d36ecc961d7495dc4))
* **community:** the wearable prompts ask for the present coach on every route ([0d0ff46](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/0d0ff469ced866fe58adc9972f6ce44077f6dcb8))
* **deps:** [alm] AUDIT-FIX - js-yaml 4.3.3 and ws 8.23.4 for the notices of January 1 ([28d30bd](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/28d30bdbc99580a9167f0f0b8e9905ad259b5a87))
* **deps:** js-yaml 3.15.3 under the coverage config loader (AUDIT-FIX) [skip ci] ([c1bf5df](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c1bf5df5f6f4e33774e2cd57568fa11cab537bea))
* **deps:** js-yaml 4.3.3 and ws 8.23.4 for the notices of January 1 (AUDIT-FIX) ([ca9aafa](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/ca9aafa4f99afe75b598f444fdddcdba21a9f098))
* **food:** "30gprotein" is 30 g of protein, and a wrong letter in bar, whey or shake beside protein is read as that word ([9296d0d](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/9296d0dc65abed85fe79e0ab8c09313f3c1f9c06))
* **food:** "kind bar 40g" is 184 calories, "protein powder 45g" 174, and a slice of turkey 17 ([ef7e72e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/ef7e72e495b102bd6a2e400e1a63ee25dacab548))
* **food:** [alm] a glass of wine with its ounces stays as typed ([54bcdbc](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/54bcdbcee0ac47c0de2cb7593c86f20cdffb5fc4))
* **food:** [alm] a package that is named "bowl of" or "bottle of" keeps its place, and a can of ginger ale is twelve ounces ([4e61f85](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4e61f85fcd9ec7ded756048f2d05355f266600ed))
* **food:** [alm] one glass is one, a couple slices are two, a bowl keeps its weight, half a rotisserie chicken is half a bird [skip ci] ([c292cde](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c292cde5ce14febe940d1261950b41bbe9216de2))
* **food:** a bottle of a rare size stands behind the one most rows have [skip ci] ([5139b7e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/5139b7e281c5c0b099f60b2b90957bc86ec74e8c))
* **food:** a brand typed without its space is found, and bare grams beside a brand get the second round too [skip ci] ([4014b39](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4014b39fd79a66ad7415d838d0b9c3e50826d49d))
* **food:** a known brand has no empty page when Open Food Facts refuses [skip ci] ([08df826](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/08df8267e437601a2384eb721e5082ec31bee030))
* **food:** a long text reads the brand list no more often than one of eight words ([c52e291](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c52e291787e9187826c38253f87055e2c8a6670e))
* **food:** a misspelled word waits for the one answer of USDA that says it is one [skip ci] ([06a6b4a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/06a6b4a51363af438a53402afdfb421580a60b55))
* **food:** a name that is no protein food keeps its own first row [skip ci] ([74801fe](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/74801fed51aaa0b14fe1d8679f499e4c684f643a))
* **food:** a real word or brand beside typed protein is never read as a slip of bar, whey or shake ([906311a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/906311aa7eb3a39b9aee46cbf385da0222f45010))
* **food:** a search our own brand list can answer waits for no outside service [skip ci] ([429ecdf](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/429ecdf1bd775d3bd3b9b46ae91ca6c9c6e54e40))
* **food:** a second round for a brand our catalog hardly knows, and chips are no cookie with chips in it [skip ci] ([e45a2a7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/e45a2a7aba408657e4bab1b0f579e92e8c137d1f))
* **food:** a weight behind an everyday food stays one, and a known brand with a wrong letter is found [skip ci] ([6c2fa8e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6c2fa8eaa9f1f2105e38a86bba416b263e7f19c5))
* **food:** a word typed right beside a brand of two words is no other brand, and that brand keeps its page ([40e3e6b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/40e3e6b8e26b6c4952ccfa491e02da16f26d7e3f))
* **food:** in an early answer another company's food does not go before ours of the typed brand ([6153ce4](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6153ce4aa28b61182edadd4b3fdac4a7cf75bcde))
* **food:** no search builds a regular expression from a typed word, and a name that rule C-6 bars leaves the list of brands ([f7668c8](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f7668c884a14765da4b6ef3a058d86be167435a9))
* **food:** one wrong word does not empty the page of a protein food [skip ci] ([0c04a9a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/0c04a9a0c3127aeb63bf9f0a93b5ea3fce30d0d4))
* **food:** the brand list is read for a plant milk as a beverage too ([d39b97c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/d39b97c11837c9521362c70dd61c75661e2db07d))
* **food:** the brand list's rows stand in for a late service in an early answer only [skip ci] ([6c3e9c2](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/6c3e9c2a614c56d59fb914ada9242202fb66f226))
* **food:** the grams of protein of a bar or a shake do not open as its weight ([77654e9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/77654e9735fbffe9e2cba4ac4fd24008a77cda1e))
* **food:** the grams of protein of a protein drink or a smoothie do not open as its weight either ([bdc6392](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/bdc63921b62a3e8acdc8bbd352eb26cfe894cc0b))
* **food:** while USDA refuses, a brand with a wrong letter is still found in our own list ([cb7accc](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/cb7acccd529c794cac7cb7175a88f87ce325874d))
* older notes end when the note they were asked after is gone (CALL-PAGE-BE) ([691288f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/691288fc79d56a01cc24f00c0e8423e5fb99fd12))
* **packages:** the subscribers of a package follow the rule of the other money routes ([7c9c2e8](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7c9c2e823f928cb93008c7bdfb6ae73008ba2216))
* plan-day-edits says whether a coach touched a day ([8dea76b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8dea76bb1897638ab5d827b0c819baafab0fef83))
* PUBLIC-WORDS-BE - the public pages promise only what is true today [skip ci] ([df85e3f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/df85e3f3277f23797c949b37a5d6d76d530246b1))
* RECIPES-MORE-BE - a bought bun may hold tree nuts, as the bread does [skip ci] ([76e48d7](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/76e48d7e1536c6d36fd0d3f2b7c6d056d94592e1))
* **recipes:** Curried Chicken Salad chills for 30 minutes and says so [RECIPE-CHILL-BE] ([244910a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/244910a322d035503cdedc434aaf9b6b0dd5e841))
* **recipes:** dry pasta may hold soy, lentils gluten, ground flaxseed tree nuts and soy [RECIPES-PASTA-SOY-BE] ([54eb94a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/54eb94a72d3d4d44ef82bddd676f47ba8d90e169))
* **recipes:** eggs may be in bought bread, no meat with dairy for kosher, and small mends [RECIPES-SMALL-BE] ([8ef8c08](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/8ef8c080d503bd0cd78e7b468fce26b0ae07361d))
* **recipes:** twelve recipes leave the library, another author may have written them [RECIPES-NINE-OUT-BE] ([c499764](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/c4997641b98a65a01b2efdbf05a2db435f1bf946))
* **recipes:** warnings that store brands print, and minutes that hold every step of the first 96 [RECIPES-WARNINGS-TIMES-BE] ([0fda05f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/0fda05fe22bff1e4ed2230ddebfefe80d624f7c6))
* Roman is told the day it is in the person's own time zone, or writes no weekday ([a4d0dff](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a4d0dfff34973026849ba4963a635737a6ffff30))
* ROMAN-EMERGENCY-WORDS-BE an answer that declines a dose and sends to help keeps its words ([7050ae9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7050ae9c3232f6df20e6d528bedb22c0c2c0933f))
* ROMAN-EMERGENCY-WORDS-BE an answer that declines a dose and tells one becomes the reply alone ([7a3437a](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7a3437ac3d5a8ca009a52ca4f970844c547980a0))
* ROMAN-EMERGENCY-WORDS-BE an answer that sends to help is never cut to the dose sentence ([7b48041](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7b48041e6366672b3befd1459ab2b15cb36f1d62))
* ROMAN-EMERGENCY-WORDS-BE help beside the dose sentence stays in more words, a friendly closing line frees no dose ([3bb2e92](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/3bb2e92bb29d6a5080fa3c1011eb6de0649aa757))
* ROMAN-EMERGENCY-WORDS-BE living like this is no sentence of giving up ([715206b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/715206b549d8160a1e1add4bf769badc84d7a515))
* ROMAN-EMERGENCY-WORDS-BE narrower dose rule, everyday words in Roman's own chat only ([b925a5b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/b925a5b40b98e6e771c5833fd9011b4bce398c71))
* ROMAN-EMERGENCY-WORDS-BE no word list decides over an answer that declines in the model's own words ([81f8650](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/81f8650f4dc4bce5c1604820020538675e0f8ef0))
* **roman:** main decides first and alone what a message gets, more words only add ([2e4da90](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/2e4da9057f3ae886889235d0d27a104315ea8db6))
* **roman:** main's check of an answer gets the earlier messages in main's order [skip ci] ([289989b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/289989be2a89c55277b69042ccd5f82c53ae8277))
* **roman:** main's check of an answer runs first and unchanged, the new one only holds back more ([cc60526](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/cc60526a13b9c4e1e85f3a613b7a5b8eba7ffb5e))
* **roman:** main's rule for "kill myself" also reads "kill my self" ([aeff264](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/aeff264462addcc2ecdb4649f2208a72a73e97a5))
* **roman:** the new 911 and 988 reading only adds, a normal month gets no alarm, a told dose never stays [skip ci] ([fd55832](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/fd55832295c5cb3cb5b872c7bd2a6b17025a9ec7))
* **roman:** vomited blood, swelling alone and a faint stay with the red flags, a sign only asked about counts nothing [skip ci] ([66bb7e9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/66bb7e9bdab6aeb48abae574427fb700b1517421))
* SHOP-SERVER, the read's meals are written whole: nothing here writes a meal slot ([f9478af](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f9478af39626f06b5d2a15151d93d49f491d45af))
* the answer about the full name ends with every change of coach, and says which question it is to ([565f783](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/565f783e9031c4fb03789a92c1f8af1602fe50d5))
* the ended plan is not its own later purchase; the old test of a move knows the mark of the others [skip ci] ([17da05f](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/17da05f5651000bd23df081042820dfd171ebcfa))
* the push at the first address names who wrote the message and the coach, and stands in both registers ([33ced6b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/33ced6b3728ff41c0f5ab2e193c0213b050fc861))


### Documentation

* [alm] LIST-LOAD-BE - the build takes five minutes, measured on GitHub ([7ada551](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/7ada55146b9bd817a5dbedc39b4fb58b011507a4))
* [alm] RECIPES-500-2-BE - the sources of part two, and room for 500 recipes in a list (not finished) [skip ci] ([39e2b0d](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/39e2b0dc457f6d179ccc0e3306caf22fa11cc63d))
* [alm] RECIPES-MORE-2-BE - a comment without a count that grows old [skip ci] ([0a2f2cf](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/0a2f2cf8eac03afe0dddbfb9bf16931766ecc85c))
* [alm] RECIPES-PASTA-SOY-BE - what a look says now ([740157c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/740157c4fd1b930a5aa7a5fe40504d3dc9d1ec20))
* [alm] RECIPES-SMALL-BE - what a look says where the first 92 are loaded ([66a2cc9](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/66a2cc9b3b4c92e7418739a1faa7adb6cbb2ade3))
* [alm] ROMAN-EMERGENCY-WORDS-BE - ten questions to ask Roman once after a release ([2760817](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/27608178d544e8fcec16fa6d15ef7352b40a179f))
* [alm] START-SELF-BE - the new route is free for every coach ([110df9b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/110df9be8d45373e7abe4d7307346f7f46dff032))
* how to change a number of a restaurant menu ([f15720c](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/f15720c1d65381c2d340bef6b9b0762b8a5f84ad))
* RECIPES-MORE-BE - how a recipe without a book stands in the files ([ce5e4e5](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/ce5e4e5fbac5e311aa75489b4356ff95780bc272))
* **roman:** how the 911 and 988 replies are read now, with the numbers of one fresh set ([9f4cb1d](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/9f4cb1df38a63bc5e878b8e09093dc9368f3cc14))
* **roman:** which order of the earlier messages each check of an answer gets ([9e3db9d](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/9e3db9d0e35e7eafef103a2317a199ca8e13117c))
* SHOP-V1-BE-1, the guide in the format of the repo [skip ci] ([ec4fc74](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/ec4fc740c8f5e71f5027d8018950cc1bec13c9b7))
* the privacy page says what a yes to the full name shows, and where ([38e24ad](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/38e24ad61094214f6b0c01256159e96cf9377f57))
* the two privacy pages say who sees a name, and what whoever referred you sees ([a086c4e](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/a086c4e896510a677ae145d093671695a96c1b4d))
* what happens to a push of somebody without an address ([4c33988](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/4c3398895c93c7e7b7ffbac78336f3cfcf3f22b1))


### Refactors

* [alm] FOOD-WORDS-SMALL-BE - one reading of a whole one and a part, a number without a unit counts no other food [skip ci] ([cceda63](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/cceda6366ea7178057edaa21f18d0e207087ae28))
* **food:** one constant is imported on a line of its own, so that this branch merges clean with main ([90dfc3b](https://github.com/BradleyGleavePortfolio/growth-project-backend/commit/90dfc3b371f3b7e236789e8bdc49c4cada1e4044))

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
