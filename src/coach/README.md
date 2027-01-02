# coach

Coach-facing endpoints for the mobile coach view: dashboard, client
list, archive/unarchive, per-client timeline / summary, guidelines, the
rule-based alert feed, and the Phase 1E PTM risk board scoped to this
coach's own roster.

## Purpose

- Give a coach a single round-trip view of their roster and per-client
  history (90-day timeline, today's macros, weight trend).
- Enforce coach → student tenancy on every read and write so a coach
  can only act on clients linked to them via `User.coach_id`.
- Let an OWNER widen the scope to the platform-wide view without
  changing the controller surface.
- Generate the rule-based alert feed (consecutive weight increases,
  missed workouts) the dashboard renders.
- Expose the coach-scoped PTM risk board so the mobile risk board screen
  can show each coach their own clients sorted by churn risk — without
  surfacing the raw model score (Phase 1E doctrine).

## Key files

| File                  | What it owns                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `coach.controller.ts` | `/coach/*` HTTP surface; class-level `@UseGuards(JwtAuthGuard, CoachGuard)`                                         |
| `coach.service.ts`    | Roster filtering, timeline aggregation, alert rules, guidelines persistence                                         |
| `not-done.ts`         | What the coach asked for on a planned day and the client did not do, or swapped (a plain function)                  |
| `coach.module.ts`     | Wires the controller and service; imports `AuthModule`, `NotificationsModule`, and `AdminModule` (via `forwardRef`) |

## Endpoints

| Method | Path                                          | Role gate                                                | Request params                                 | Response shape                                                                                                                                                                                                                                                                        |
| ------ | --------------------------------------------- | -------------------------------------------------------- | ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/coach/dashboard`                            | coach / owner                                            | —                                              | Dashboard summary                                                                                                                                                                                                                                                                     |
| `GET`  | `/coach/clients?status=active\|archived\|all` | coach / owner                                            | `status`                                       | Roster with profile blob, `activity` and, for a client in the first seven days with the coach, `first_week` (`first-week.ts`), else null                                                                                                                                              |
| `POST` | `/coach/clients/:id/archive`                  | coach / owner                                            | `:id`                                          | The client as `{ id, name, archived_at }`                                                                                                                                                                                                                                             |
| `POST` | `/coach/clients/:id/unarchive`                | coach / owner                                            | `:id`                                          | The client as `{ id, name, archived_at }`                                                                                                                                                                                                                                             |
| `GET`  | `/coach/clients/risk-board`                   | **coach / owner**                                        | `?bucket=green\|amber\|red&cursor=ISO&limit=N` | `{ data: CoachRiskBoardRow[], next_cursor: string\|null, generated_at: string }`                                                                                                                                                                                                      |
| `GET`  | `/coach/clients/:id/timeline?days=N`          | coach / owner                                            | `:id`, `days`                                  | 90-day event stream; `client` is `{ id, name, archived_at }`                                                                                                                                                                                                                          |
| `GET`  | `/coach/clients/:id/summary?date=YYYY-MM-DD`  | coach / owner                                            | `:id`, `date`                                  | One-day macro tally + 30-day weight                                                                                                                                                                                                                                                   |
| `GET`  | `/coach/clients/:id/week`                     | coach / owner                                            | `:id`                                          | This week's workout assignments, Monday to Sunday in the client's time zone: `{ week_start, today, shared, assignments: [{ id, day, scheduled_for, completed_at, skipped_at }] }`; 404 unless the client is the caller's now; `shared: false` and no rows when Workouts is not shared |
| `GET`  | `/coach/clients/:id/follows`                  | coach / owner                                            | `:id`                                          | What the client follows now: `{ today, programs, meal_plans, last_session, next_session }`; `set_by` and `with` say `you`, `team` or `earlier`, never who; 404 as the week; each list is empty while its sharing switch is off; `next_session` is the caller's own only               |
| `GET`  | `/coach/clients/:id/sessions/past`            | coach / owner                                            | `:id`, `before`, `before_id`, `limit`          | The client's past sessions, newest first, 20 a page (50 at most): `{ sessions: [{ id, start_at, end_at, status, with, recap }], more, totals }`; `totals` on the first page only; 404 as the week                                                                                     |
| `GET`  | `/coach/my-guidelines`                        | client (student; open to every client, #LEARN-LOCK op 1) | —                                              | The signed-in client's guideline from their current coach: `{ description, created_at, updated_at }`, or an empty body when there is none (`client-guidelines.controller.ts`)                                                                                                         |
| `GET`  | `/coach/guidelines/:client_id`                | coach / owner                                            | `:client_id`                                   | Guideline coach has set on a client                                                                                                                                                                                                                                                   |
| `POST` | `/coach/guidelines/:client_id`                | coach / owner                                            | `:client_id`, body                             | Upsert guideline                                                                                                                                                                                                                                                                      |
| `GET`  | `/coach/alerts`                               | coach / owner                                            | `?acknowledged=true\|false&limit=&before=`     | Alert inbox                                                                                                                                                                                                                                                                           |

### The page before the call (CALL-PAGE)

`GET /coach/clients/:id/call-page` gives a coach everything to read before the weekly call in one answer: the next
session, the coach's own notes, macro targets and averages, movements, weight and the last check-in. `GET`, `PUT` and
`DELETE /coach/clients/:id/notes(/:noteId)` read, write and remove the notes (2,000 letters at most). All of them: 404
unless the client is the caller's now.

- **Notes are private to their writer.** Another coach, the client, a sub-coach, the platform's owner and Roman never
  read one; after a move the old coach reads none and the new coach is not told that there were any. They are in
  nobody's download and in no log (`test/coach-client-notes-stay-private.spec.ts`).
- **The phone makes the id of a note**, so a note that is sent twice is one note.
- **Seven days** means the seven days before today in the client's own days; `period` names the first and the last.
- **Movements** are exercises: `planned` counts those with at least one set asked for, on every planned day of the
  seven, whoever planned it; `done` those with every set done, in the exercise itself or in the one that stood in for
  it, on whatever day; `partly` those with some. A day closed for want of payment does not count unless it was done. A
  finished day that cannot be held against its plan is in `days_not_known` and nowhere else.
- **Macros** are the average of the days with food on them, against the target in force today.
- A part the client does not share is null, and `shares` says so. `call_page: true` in the week answer tells the phone
  that this server has the page.

### The first 30 days (THIRTY-DAYS)

On a package with `first_days` switched on (`PATCH /v1/coach/packages/:id`; off by itself) the first 30 days of a client
are counted, for the client and for their coach. It counts and gives no verdict: what follows from it, a refund
included, is the coach's decision. `first_days_scan` also asks for the numbers of two body scans.

- `GET /first-days`, `PUT` and `DELETE /first-days/scans/:which` (`first`, `second`) for the client;
  `GET /coach/first-days` and `GET /coach/clients/:id/first-days` for the coach whose client it is now (else 404).
- **Day 1** is the day the package began, in the client's own days. Bought again, it keeps its first day 1; a second
  package with the switch has days of its own. A purchase refunded in full has none.
- **A day counts when it is over.** Today counts only for a workout that is done. `due` are the workouts whose day is
  over or that are done, `planned` all of the 30 days. Food is the average of the days with food on them.
- **Each week has its own `goal`**, the one in force on its last day. A goal the client set alone has no history.
- `second_from` is day 30: the second scan is refused before it. Scans follow Weigh-ins in what the client shares.
- `shares` is what the coach sees, on the client's own page too: that page holds every number and says what of it stays
  with the client. `foods_without_number` counts foods typed in without carbs or fat, which an average leaves out.
- The client's page and the coach's list end 30 days after day 30; the coach's page of one client stays.

### `/coach/clients/risk-board` — detail

**Route ordering note:** This static route (`/coach/clients/risk-board`)
is declared before the parameterised `:id` routes so NestJS resolves it
correctly and does not treat `risk-board` as a client id.

**Response row shape** (`CoachRiskBoardRow`):

```ts
{
  user_id: string;
  name: string;
  email: string;
  risk_score: null; // always null — Phase 1E doctrine
  success_score: null; // always null — Phase 1E doctrine
  bucket: 'green' | 'amber' | 'red';
  computed_at: Date;
  factors_count: number;
  last_signal_at: string | null;
  outcome_label: string | null;
}
```

`risk_score` and `success_score` are always `null` on this path. The
server computes the bucket from the raw score internally and only exposes
the bucket label. The mobile coach screen renders via `RiskDot` using the
bucket; the numeric percentage column is hidden for non-owner roles.

**Pagination:** cursor-based on `computed_at`. Pass the `next_cursor`
value from the previous page as `?cursor=` on the next request.

## Models touched

| Model            | Fields read                                                        | Fields written                                   |
| ---------------- | ------------------------------------------------------------------ | ------------------------------------------------ |
| `User`           | `id`, `coach_id`, `role`, `name`, `email`, `deleted_at`            | none                                             |
| `PtmPrediction`  | `user_id`, `risk_score`, `success_score`, `computed_at`, `factors` | none                                             |
| `ClientSignal`   | `user_id`, `recorded_at` (latest only)                             | none                                             |
| `ClientOutcome`  | `outcome_type`                                                     | none                                             |
| `WeightLog`      | `user_id`, `logged_at`, `weight_kg`                                | none                                             |
| `WorkoutSession` | `user_id`, `created_at`                                            | none                                             |
| `CoachGuideline` | `coach_id`, `client_id`, `guidelines`                              | upserted by `postGuidelines`                     |
| `CoachAlert`     | `coach_id`, `client_id`, `alert_type`, `acknowledged_at`           | see [Red Flag Alerts](#red-flag-alerts-phase-6b) |

## Role-gating doctrine

`JwtAuthGuard` + `CoachGuard` are class-level on `CoachController`.

```
CoachGuard.canActivate:
  user.role === 'coach'  → allowed
  user.role === 'owner'  → allowed (platform-wide bypass)
  anything else          → ForbiddenException (403)
```

This means a `student` token hitting any `/coach/*` route receives a 403
before any handler logic runs. The error body is the NestJS default
`{ statusCode: 403, message: 'Forbidden resource' }` — no internal reason
or data shape is disclosed.

For the risk board specifically, the `coachId` passed to
`AdminPtmService.getRiskBoardForCoach` is always `req.user.id` — it is
never sourced from query params or the request body. A coach cannot
read another coach's roster by changing a URL parameter.

## Tenancy rules

Every roster scope flows through `byCoach(callerId, callerRole)`:

- `callerRole === 'owner'` → empty Prisma filter; the OWNER reads
  every roster.
- otherwise → `{ coach_id: callerId }`.

Per-client lookups (`archiveClient`, `getClientTimeline`,
`getClientSummary`) re-run the same filter via `findFirst` so a coach
asking about a foreign client gets `Client not found` rather than a
cross-tenant read. `archiveClient` and `unarchiveClient` re-throw as
`NotFoundException` from the controller for a stable 404 shape.

`postGuidelines` upserts on the composite `(coach_id, client_id)` key
(`CoachGuideline_coach_client_key`) so a coach has exactly one
guideline row per client. `getGuidelines(coachId, clientId)` is the
coach read. The client's own read is `getClientGuidelines(clientId)`
(GET /coach/my-guidelines): only the row for (current coach, this
client), returned as the text and its dates under the names the app's
Coach guidelines screen reads.

## Asked for and not done

Each workout of the client summary (`recent_workouts`) and of the Timeline (`workouts`, and the same row under
`events[].ref`) carries two keys, both worked out when read (`not-done.ts`), nothing is stored:

- `not_done`: `[{ plan_order, exercise_external_id, asked_sets, done_sets }]`, the coach's exercises with fewer sets
  done than asked, in the plan's order; 0 done sets is "skipped". One whose sets were all taken out in Edit workout
  still stands in `exercises` with 0 sets, and is here once.
- `swapped`: `[{ plan_order, exercise_external_id, done_exercise_external_id }]`, the coach's exercise and the one the
  client did in its place (`null` when our exercise list does not hold it). Swapped away and back to the coach's own
  is no swap; its sets count.

`[]` is nothing to tell; `null`, always both, is not known: no planned day or two of them, a day without a frozen copy,
another version of the day, or exercises on no plan of which the save at Finish does not tell by name. Also when one
that was swapped in has other sets now than in the save (Edit workout), and when a coach's exercise with sets missing
was done under its own name as one on no plan (two swapped for each other, or added again and done there). The day is
compared as it was frozen, with the set counts the coach approved, against every workout that names it, so two workouts
of one day say the same. Of the save (`completion_payload`, the phone's word) only `plan_order`, `instead_of`,
`exerciseName` (looked up in our list and compared, never handed on) and `sets[].status` are read, up to 200 exercises
and 200 sets of each; a longer or broken one counts as none. One read of the days and one of the client's other workouts
that name them for the whole answer, none when no workout names a day.

Roman's facts for the coach (`ClientContextWorkoutAssignment`, `src/ai/context`) carry the same comparison of each day
in three numbers, `sets_assigned`, `sets_done` and `exercises_skipped`, all `null` when it is not known or when no
workout names the day; never an exercise by name. Two reads: the newest ten up to the client's own today (for a look at
14 or 30 days, two for each of its days), and the next ten ahead. `workout-days.ts` there says which of them each text for
the coach gets, and the one line in which both texts say the client's own day. In the draft of a program the numbers may
stand only in the coach's notes, as the client reads the summary, the names and the notes of the exercises.

## Alerts

`getAlerts` runs two rules per client:

- `weight_increasing` — the client's last 3 or 4 days with a weigh-in (of the
  last 30 days) go strictly up. A day counts once, by its newest weigh-in.
- `missed_workouts` — no `WorkoutSession` in the last 5 days.

Both queries are batched (`groupBy`, `findMany` with `_count`) so the
endpoint is one round-trip per rule, not one per client.

## Environment variables

| Variable                             | Default        | Meaning                                                                                                                           |
| ------------------------------------ | -------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `PTM_RISK_BOARD_PAGE_SIZE`           | `50`           | Override the default page size for risk board endpoints (both `/admin/ptm/risk-board` and `/coach/clients/risk-board`). Max: 100. |
| `COACH_EFFECTIVENESS_ENABLED`        | `true`         | Set to `false` to skip the nightly effectiveness recompute.                                                                       |
| `COACH_EFFECTIVENESS_CRON`           | `0 5 * * *`    | Override the cron expression.                                                                                                     |
| `COACH_ALERT_RED_TRANSITION_ENABLED` | `true`         | Set to `false` to silence the PTM red-transition emitter.                                                                         |
| `COACH_ALERT_BATCH_LIMIT`            | `50` (cap 200) | Per-request cap on `/coach/alerts`.                                                                                               |
| `COACH_ONBOARDING_AUTO_START`        | `true`         | Disable auto-start of the wizard on coach promotion.                                                                              |

## Tests

| File                                         | Covers                                                                                                                                                                                                 |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `test/coach-ptm-risk-board.spec.ts`          | Role guard (coach ✓, owner ✓, student 403, unauth 403); happy path (rows are redacted, risk_score/success_score null); empty roster; cross-coach isolation; bucket filter forwarded; cursor pagination |
| `test/coach.service.spec.ts`                 | Tenancy, archive/unarchive, alert rule output                                                                                                                                                          |
| `test/coach-timeline.spec.ts`                | 90-day timeline composition + ordering                                                                                                                                                                 |
| `test/skipped-seen.spec.ts`                  | `not_done` and `swapped` on both routes; the same with the real services in `test/rls/skipped-seen-rls.spec.ts`                                                                                        |
| `test/coach-client-row-redaction.spec.ts`    | Timeline, archive and unarchive send the client as `{ id, name, archived_at }` only: no push token, deletion token or auth id                                                                          |
| `test/coach-sub-coach-client-lookup.spec.ts` | A sub-coach's archive, unarchive, timeline and summary lookups match only an assigned client: the client id and the caller scope are combined with `AND` (B-878-SOL-I-131-1)                           |
| `test/v1-coach.service.spec.ts`              | The BFF analogue under `src/v1/`                                                                                                                                                                       |
| `test/coach-alerts-push-delivery.spec.ts`    | Push delivery via `NotificationsService.pushToCoach`; fallback when no token; dedup suppression                                                                                                        |
| `test/coach-alerts-emitters.spec.ts`         | `consecutive_misses` + `streak_dropped` emitter behaviour; dedup; payload shapes                                                                                                                       |

## Failure modes

- Foreign client id → `Client not found` 404 from the controller.
- An OWNER hitting these routes always succeeds and reads platform-wide
  rosters; if that becomes unwanted, narrow `byCoach` to require
  explicit `coach_id` even for OWNER.
- Empty roster → all aggregate routes short-circuit to zeros; no
  per-client query runs. Risk board returns `{ data: [] }`.
- No PTM predictions for a client → that client does not appear in the
  risk board (no prediction row means no bucket).

## Security and tenancy rules

- `JwtAuthGuard` + `CoachGuard` are class-level. `CoachGuard` is
  widened so OWNER passes through every route.
- `coach_id` filtering is the only scope enforcement on reads; there
  is no separate ACL.
- Archived clients (`archived_at IS NOT NULL`) drop out of the default
  roster but remain readable through `/coach/clients?status=archived`.
  Nothing new is given to them: the routes that give a program, a meal
  plan or a workout answer as for a client of another coach. What they
  have, or have bought, stays and is delivered.
- The mobile-side `archiveClient` analytics event fires only after the
  database mutation succeeds.
- Archive and unarchive are immutably audited as
  `coach.client_archived` / `coach.client_unarchived` with
  `tenant_coach_id` set to the _client's_ coach (not the actor) so an
  OWNER acting cross-tenant still produces a tenant-scoped row.
  Re-archiving an already-archived client is a no-op and writes no
  audit row, to keep double-tap noise out of the log.

## Coach Effectiveness Score (Phase 6A)

`CoachEffectivenessService` computes a per-coach scalar in `[0, 100]`
nightly. The service is OWNER-only at the consumer layer — coaches do
not see their own score (avoids gaming).

### Algorithm (basis `v2`)

| Component    | Weight | What it measures                                                                                                                                       |
| ------------ | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `completion` | 0.40   | `completed_90day` outcomes / clients enrolled in trailing 120 days                                                                                     |
| `retention`  | 0.33   | Clients still active 60+ days after assignment / clients assigned in trailing 90 days who have crossed the 60-day horizon                              |
| `engagement` | 0.27   | Capped per-client messages-per-week over the trailing 28 days. Cap (default 5 msg/wk per client) prevents a single noisy thread from gaming the score. |

`score = (sum of weighted contributions) * 100`, clamped to `[0, 100]`.

A client's own score or health data never counts here (the health page's
promise). Rows with basis `v1` counted a fourth part, `risk_delta`; they are
not rewritten.

### Schedule

`CoachEffectivenessScheduler` fires at `0 5 * * *` UTC by default.
Override with `COACH_EFFECTIVENESS_CRON`. Disable with
`COACH_EFFECTIVENESS_ENABLED=false`.

## Red Flag Alerts (Phase 6B)

`CoachAlertsService` writes proactive `CoachAlert` rows when a client
crosses a behavioral threshold.

### Alert types

| `alert_type`             | Severity   | Triggered by                                                         |
| ------------------------ | ---------- | -------------------------------------------------------------------- |
| `risk_red_transition`    | `critical` | `PtmRecomputeService` — bucket flips `green/amber → red`             |
| `consecutive_misses`     | `warning`  | `CheckInsService` — client has ≥ 3 consecutive missed check-in days  |
| `streak_dropped`         | `info`     | `CheckInsService` — prior streak ≥ 7, new streak = 0                 |
| `community_photo_safety` | `critical` | the safety check stopped a photo of the client in a space chat       |
| `community_text_safety`  | `critical` | something the client wrote in the community set off the safety check |

The two `community_*_safety` types are the only safety alerts (`SAFETY_ALERT_TYPES`). They reach the client's own coach and the
leaders of that community, never the owner's lists. A safety reply of Roman (911, 988, urgent, eating disorder) tells nobody: no
row, no push, no audit entry (owner #DYN-E75, 2026-12-26). The rule `CoachAlert_alert_type_check` on the table refuses the three
types such a reply once wrote, and `open_safety_alert` in the client summary is always null.

### Endpoints

| Method | Path                            | Who           | Behavior                  |
| ------ | ------------------------------- | ------------- | ------------------------- |
| `GET`  | `/coach/alerts`                 | coach / owner | Paginated own-coach inbox |
| `POST` | `/coach/alerts/:id/acknowledge` | coach         | Idempotent ack            |

## Coach Onboarding Wizard (Phase 6D)

A 6-step guided flow that runs once per coach the first time they log
in after promotion.

| Method | Path                         | Who   | Behavior                |
| ------ | ---------------------------- | ----- | ----------------------- |
| `GET`  | `/coach/onboarding`          | coach | Current wizard progress |
| `POST` | `/coach/onboarding/start`    | coach | Idempotent start        |
| `POST` | `/coach/onboarding/steps/:n` | coach | Advance to step `n`     |
| `POST` | `/coach/onboarding/complete` | coach | Terminal call           |

## Coach consultation K0-K8 (COACH-CONSULT-BE-134)

The only onboarding a new coach sees (prototype 77-85, decision 134-1), in
`consultation/`. The draft lives on `CoachOnboardingProgress.consultation_draft`;
complete writes `User.name` + the `CoachProfile` card columns and sets
`consultation_completed_at` and `completed_at` (the app gate) in one
transaction. No Stripe, package or subscription check (B02).

| Method  | Path                           | Who           | Behavior                                                                |
| ------- | ------------------------------ | ------------- | ----------------------------------------------------------------------- |
| `GET`   | `/coach/consultation`          | coach / owner | Draft or prefill, resume step, `/join` link                             |
| `PUT`   | `/coach/consultation`          | coach / owner | Save a partial draft; 409 once complete                                 |
| `POST`  | `/coach/consultation/complete` | coach / owner | Validate (name 1-80, clients today), write the card, finish; idempotent |
| `GET`   | `/coach/card`                  | coach / owner | `{ bio }`, the bio clients read (`CoachProfile.bio`)                    |
| `PATCH` | `/coach/card`                  | coach / owner | Change it, before and after the consultation is finished                |

`PATCH /coach/card` takes `{ bio: string | null }`: at most 280 characters, trimmed, an empty text is null. While the
consultation is open its draft takes the same words, so finishing it puts no older bio back. A coach without a
`CoachProfile` row gets 404 `coach_profile_missing`.

## Module dependency note (Phase 1E)

`CoachModule` imports `AdminModule` via `forwardRef()` to resolve
`AdminPtmService`. `AdminModule` already imports `CoachModule` (for
`CoachOnboardingService` and `CoachAlertsService`). The `forwardRef`
on both sides breaks the circular reference without changing the runtime
graph.

## Follow-ups / known limits

- **Owner via coach endpoint**: An owner calling `GET /coach/clients/risk-board`
  sees only clients with `coach_id = owner_id` (i.e. directly assigned to
  them). If the owner wants the full platform view they use
  `GET /admin/ptm/risk-board`. This is intentional — the two surfaces
  have different scopes and different redaction rules.
- **Deleted clients**: `deleted_at IS NOT NULL` users are filtered from the
  risk board roster. Hard-deleted users' PTM predictions may linger until
  the next prediction recompute cleans orphans.
