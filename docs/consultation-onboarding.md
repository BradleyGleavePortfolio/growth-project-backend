# Consultation onboarding (C05 / C07 backend)

Personal training only. Nothing here is medical advice or a medical
assessment; the readiness screening (P1-P7) only routes a client to the
supported starting plan and flags their coach.

Module: `src/onboarding/`. All routes are under the global `/api` prefix and
require a JWT.

## Client endpoints (`@Roles('student')`)

### `PUT /api/me/onboarding/consultation`

Request:

```json
{ "version": "consult-v1", "answers": { "<screen key>": "<value>", "...": "..." } }
```

**Consent first (privacy ruling 2026-09-30).** The consent box (P0) is the
first question, right after the welcome screen. Until a current-version
consent is on file for the user, the only accepted request is P0 on its own:

```json
{
  "version": "consult-v1",
  "answers": {
    "P0": {
      "agreed": true,
      "copy_version": "consult-consent-v3",
      "agreed_at": "ISO",
      "text_sha256": "79ceeb6b8316ee9e3f583fe678e2463584c6dda4c93b5c95746dfe5c52ef31c9"
    }
  }
}
```

Any other request (answers without P0, or answers bundled with the first P0)
is rejected with `409 { code: "consent_missing" }` before anything is
written, so those answers are never stored. `P0: null` (withdrawal) is `400
invalid_answers`.

**The server stores what was shown.** A P0 counts as consent only when BOTH
hold: `copy_version` is an accepted version (default `consult-consent-v3` and
`consult-consent-v4`, the versions the server knows; v4 is the same screen with
paragraph 4 = the ledger's `client-ai-v5` paragraph; `consult-consent-v5` / `v6`
are v3 / v4 without the partner sentence, and `consult-consent-v5-coach-free` /
`v6-coach-free` are those for a client with no coach, owner 62), AND `text_sha256` is the sha256 (UTF-8,
lowercase hex) of that version's exact screen text. The text lives in
`src/onboarding/consult-consent-copy.ts`: title, paragraphs 1-3, box 1 label,
paragraph 4, box 2 label and footer joined with `"\n\n"`, byte-identical to
mobile #310 `consentCopyText()` (pinned there as `CONSENT_COPY_SHA256`). Its
paragraph 4 + `"\n\n"` + box 2 label is byte-identical to the AI consent
ledger's `client-ai-v4` copy (sha256 `fbf82140...34f4`); both digests are
pinned and recomputed from the text in `test/onboarding-consent-copy.spec.ts`.
Any other version (including `consult-consent-v2`, which no live client ever
recorded), a missing `text_sha256`, or a different digest is
`409 consent_missing` and nothing is written. `CONSULT_CONSENT_COPY_VERSIONS`
(comma-separated) may only choose among versions the server knows the text
of; unknown names are ignored (logged once) and a list with no known name
falls back to the default. `consent_recorded` on `GET /me/onboarding` and the
completion gate use the same rule: the server stamp must name an accepted
version AND the stored P0 must still prove that version's text.

**D2 consent (operator ruling D2, 2026-10-01).** The
P0 screen shows two boxes. P0 here is **box 1 only** (required): the training
waiver plus collection and use of the client's information by The Growth
Project and their coach for coaching. The server stamps `disclaimer_version`
(the `copy_version` that was shown, default `consult-consent-v3`) and
`disclaimer_accepted_at` on the intake; that stamp is the box-1 record and the
only consent `POST /me/onboarding/complete` requires (`consent_missing` when it
is absent or not current). **Box 2** (optional: Roman and the coach's AI
drafts, processed by Anthropic) is recorded by the AI consent ledger
(`POST /me/ai-consent/roman`, the R2a PR split from #601). It is never part of
P0 (P0 accepts only `agreed`, `copy_version`/`version`, `agreed_at`,
`text_sha256` and, since RENEWAL-BOX below, `plan_renewal_offers`; any other key is
`400 invalid_answers`), never stored on the
intake, and never required by any endpoint in this module. This module has no
dependency on #601 or R2a.

**One box (STORE-E4, owner #184-E5 / #184-E6 op 1).** `consult-consent-v19`
(coached) and `consult-consent-v18-coach-free` are the one-box screen:
paragraphs 1-3 of `v11` / `v12-coach-free`, then one required box (the owner's
PERM-W1 words; with no coach, the same words without " and my coach") and the
PERM-W2 footer. There is no paragraph 4 and no box 2: Roman's AI is asked the
first time the client opens Roman (the "Before Roman answers" sheet, recorded by
the AI consent ledger as before). Screen text = title, paragraphs 1-3, box label
and footer joined with `"\n\n"`; pinned sha256 `0959f38d...75ccea` (v19) and
`9350dfbe...149e99` (v18-coach-free), equal to the mobile pins
(`test/onboarding-consent-one-box.spec.ts`). The box includes "TGP Fitness may
send me plan renewal offers", so the save that first stamps one of these two
versions also sets `NotificationPreferences.plan_renewal_offers_opt_in_at` to
the same time, in the same transaction, creating the preferences row if there
is none (`CONSULT_CONSENT_PLAN_OFFER_VERSIONS`). A resume of the same proven
agreement keeps its stamp and writes nothing, so a later "off" in Settings stays
off. Older versions stay accepted and never write it; people who already agreed
are not asked again and their offers stay off. Deploy note: the backend ships
before a phone build that sends v19 / v18-coach-free; if production ever sets
`CONSULT_CONSENT_COPY_VERSIONS`, both names must be added to it first (it is not
in `.github/fly-env-desired-state.json`, i.e. unset, which accepts every known
version).

**Two boxes (RENEWAL-BOX, owner #ALM-E168: "make a small second box to tick
right under the first").** `consult-consent-v20` (coached) and
`consult-consent-v19-coach-free` are `v19` / `v18-coach-free` with the offers
sentence taken out of the first box and put in its own box right under it:
"Optional: TGP Fitness may send me plan renewal offers, which I can turn off in
Settings." The box starts empty and is never needed to continue. Screen text =
title, paragraphs 1-3, first box, second box and footer joined with `"\n\n"`;
pinned sha256 `1e6b18f6...03a439` (v20) and `afb85fc3...0e4935`
(v19-coach-free), equal to the mobile pins
(`test/renewal-offers-box.spec.ts`). Agreeing to one of them is no yes to the
offers. The choice is sent on the same P0:

```json
{
  "P0": {
    "agreed": true,
    "copy_version": "consult-consent-v20",
    "agreed_at": "ISO",
    "text_sha256": "1e6b18f6e480f59692eea6ff0e55e0d402ad6b62d734f8c66e99775f3d03a439",
    "plan_renewal_offers": true
  }
}
```

`plan_renewal_offers` is `true` or `false`; missing counts as `false`. Any other
value, or the field on a version without that box (`v19` and older), is
`400 invalid_answers` and nothing is stored. The agreement and the yes are one
transaction, so one save keeps both or neither, and the same save sent again
changes nothing. What a save does to
`NotificationPreferences.plan_renewal_offers_opt_in_at`:

| the save says                                                       | effect                           |
| ------------------------------------------------------------------- | -------------------------------- |
| ticked, on a new agreement or where the stored P0 was not ticked    | set to the time of the save      |
| not ticked, where the stored P0 was ticked (the client unticked it) | cleared                          |
| not ticked, otherwise                                               | unchanged (a Settings yes stays) |
| the same choice as the stored P0                                    | unchanged (a Settings no stays)  |

An empty box is not a no: it starts empty, so it cannot take away a yes the
client gave in Settings. The proof of a yes is the append-only revision the save
writes: `disclaimer_version`, `disclaimer_accepted_at` and the P0 with its
`text_sha256` (which covers the second box's words) and `plan_renewal_offers`.
`GET /me/onboarding` returns that P0 in `answers`. `v19` / `v18-coach-free` from
an older app still record the yes by themselves. The same deploy order applies:
the backend first, then the phone build that sends the new versions.

`answers` is a patch keyed by screen id. The mobile app sends the full answer
set at every chapter end; `null` clears a key. Answers that no longer apply
are dropped server-side (`T3_areas`/`T3_note` when `T3` is not yes, `S3b`
when `S3` is not home, `Pn_note` when `Pn` is not yes).

Value shapes (match the mobile save payload, PR mobile #310):

| Key   | Value                                                                                                                                                               |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G1    | `fat_loss` \| `muscle_gain` \| `maintenance` \| `performance`                                                                                                       |
| G2    | string[] up to 3 of `energy, strength, confidence, family, event, longevity, other`; `G2_other` text <= 140                                                         |
| B1    | `female` \| `male` \| `prefer_not_to_say`                                                                                                                           |
| B2    | `'YYYY-MM-DD'`, age 16-100                                                                                                                                          |
| B3    | `{ height_cm: 90-250, weight_lbs: 60-1000, unit?: 'imperial' \| 'metric' }` (`weight_kg` accepted instead of `weight_lbs`)                                          |
| B4    | goal weight in lb (number) or `null`                                                                                                                                |
| L1    | `sedentary` \| `light` \| `moderate` \| `active` \| `very_active`                                                                                                   |
| L2    | `lt_6` \| `6_7` \| `7_8` \| `gt_8`                                                                                                                                  |
| T1    | `beginner` \| `intermediate` \| `advanced`                                                                                                                          |
| T2    | string[] of `weights, classes, running, sports, yoga_pilates, home, swim_cycle, none` (`none` exclusive)                                                            |
| T3    | `yes` \| `no`; when yes `T3_areas` string[] (>= 1) of `lower_back, upper_back_neck, shoulder, elbow_wrist, hip, knee, ankle_foot, other`, optional `T3_note` <= 280 |
| T4    | `20_30` \| `30_45` \| `45_60` \| `60_plus`                                                                                                                          |
| S1    | `'2'..'5'` (`'2'` = 1-2, `'5'` = 5 or more)                                                                                                                         |
| S2    | `morning` \| `midday` \| `evening` \| `varies`                                                                                                                      |
| S3    | `gym` \| `home_some` \| `none` \| `mix` (`home`, `both` accepted)                                                                                                   |
| S3b   | string[] of `dumbbells, kettlebells, resistance_bands, barbell, pull_up_bar, cardio_machine, other` (required, non-empty, when `S3 = home_some`)                    |
| N1    | `none` \| `vegetarian` \| `vegan` \| `pescatarian` \| `keto` \| `paleo` \| `other`                                                                                  |
| N2    | string[] (>= 1) of `nothing, dairy, gluten, nuts, shellfish, eggs, soy, pork, halal, kosher, other` (`nothing` exclusive); `N2_other` <= 140                        |
| N3    | `'2'..'5'`                                                                                                                                                          |
| N4    | `never` \| `some` \| `regular`                                                                                                                                      |
| N5    | string[] up to 3 of `time, cravings, eating_out, late_nights, not_sure, other`                                                                                      |
| P0    | `{ agreed: true, copy_version, text_sha256, agreed_at?: ISO, plan_renewal_offers?: boolean }` (server stamps its own time; again only when `copy_version` changes)  |
| P1-P7 | `yes` \| `no`; `Pn_note` <= 280 when yes                                                                                                                            |
| C1    | `'YYYY-MM-DD'` within the next 14 days                                                                                                                              |

Required for completion: G1, B1, B2, B3, L1, T1, T3 (+T3_areas), S1, S3
(+S3b), N1, N2, P0, P1-P7, C1.

Response `200`:

```json
{ "saved_at": "ISO", "completed_chapters": ["goals", "body", "..."], "revision": 3 }
```

Errors: `400 { code: "unsupported_version" }`, `400 { code: "invalid_answers", errors: [{ key, message }] }` (messages never echo values), `409 { code: "consent_missing" }`.

**No answers in logs or analytics.** The onboarding module logs only ids and
error class names, sends no analytics events, and `answers`,
`consultation_answers`, `completion_result` and `screening` are in the
structured-log redaction list (`src/observability/log-redaction.ts`).
Unknown keys (including `__proto__`/`constructor`) are rejected and never
written.

Every save appends an immutable `ClientOnboardingIntakeRevision`
(`cause: "save"`); completion appends one more (`cause: "complete"`). Nothing
is overwritten. Answers are mapped onto the existing `UserProfile` columns
(never the screening answers) and the profile targets are recomputed with the
single calculator (`src/macros/macro-calculator.ts`).

**Concurrency (fix round B607-1).** Each save reads the head revision,
merges the patch onto it and commits with a compare-and-swap on
`current_revision` in one transaction that also appends the immutable
revision and syncs the profile. A save that loses a race re-reads and
re-merges (bounded, `SAVE_MAX_ATTEMPTS = 5`), so concurrent chapter saves
from two devices never lose answers; two simultaneous first saves resolve
through the unique `client_id` the same way (never a 500). After the bounded
retries the response is `409 { code: "save_conflict" }` (retry). While a
completion attempt holds a live claim, saves return
`409 { code: "completion_in_progress" }` (retry shortly) so the answers being
assigned from cannot change underneath it.

### `GET /api/me/onboarding`

```json
{
  "version": "consult-v1",
  "answers": {},
  "completed_chapters": [],
  "missing_required": ["B2"],
  "consent_recorded": true,
  "saved_at": "ISO | null",
  "completed": false,
  "completed_at": "ISO | null",
  "result": null,
  "consultation_available": true
}
```

`result` is the frozen completion payload once completed.
`consultation_available` is true when `POST /complete` can finish for this
client, or once the consultation is completed. Since CONSULT-ALL-BE-133 (owner
decision 28) that is every student once a program set resolves: the attached
coach's own active set, else the house set (below), coachless clients
included. False only while no set resolves (no house set seeded yet) or the
client's coach account is no longer live; the app then runs the standard
onboarding instead of the consultation (S-REVENUE-124 B-REV-1).

### Program set resolution and the house set (CONSULT-ALL-BE-133)

| client                     | set used                        | clone owner / tenant (`owner_user_id` / `coach_id`) | spaces | coach alert | `coach` in the result |
| -------------------------- | ------------------------------- | --------------------------------------------------- | ------ | ----------- | --------------------- |
| coach with an active set   | the coach's own set (unchanged) | coach / INT-607-1 tenant                            | joined | the coach   | the coach             |
| coach without a usable set | the house set                   | coach / INT-607-1 tenant                            | none   | the coach   | the coach             |
| no coach (coachless)       | the house set                   | the client / the client                             | none   | none        | `null`                |

The house set is the newest active `ClinicProgramSet` with `is_house = true`
whose owner is a live coach or owner account (seeded with `--house`, below).
A coachless clone, its assignments (`assigned_by_coach_id`) and its
`MacroTarget` (`coach_id`) carry the client's own id: every coach program read
is keyed on the coach's tenant (a coach or owner id), so no coach, the house
account included, can list it. A house completion joins no community space
(the house set's spaces belong to the house account) and a coachless one runs
no coach-scoped completion hook; `screening_flagged_at` is still recorded.

### `POST /api/me/onboarding/complete`

No body. Idempotent: once completed, every call returns the same stored
payload (with `macro_display_mode` re-evaluated against the current time) and
assigns nothing new. Concurrent calls are serialised with a claim on the
intake row that carries a fencing token and the exact revision being
completed (fix round B607-2). Every effect, including the program clone, its
assignments and their snapshots, is written in ONE fenced transaction (fix
round A607-2-R1) that first locks the coach and client `User` rows `FOR
SHARE` and re-checks that the client is still attached to that live coach
(fix round A607-3), then completes the intake row conditionally on (token,
revision). A worker whose 120 s lease expired, whose answers were edited
meanwhile, or whose client changed coach rolls back without writing anything
(no clone, no assignment, no target, no space, no coach alert, no hook); the
assignment push is sent only after the commit. When the attachment changed,
the completion is re-run once against the current coach (and then answers
`not_attached` or `clinic_not_configured` as usual if that coach is not set
up). A coachless completion locks the client row only and requires it to be
still coachless; a client attached meanwhile is re-run under that coach, and a
client detached meanwhile is re-run as coachless.

`200`:

```json
{
  "macros": {
    "calories": 1789,
    "protein_g": 150,
    "carbs_g": 185,
    "fat_g": 50,
    "method": "mifflin_st_jeor",
    "floor_applied": false
  },
  "program": {
    "id": "<client clone id>",
    "key": "considered-strength",
    "name": "Considered Strength",
    "days_per_week": 3,
    "weeks": 4,
    "start_date": "YYYY-MM-DD",
    "why": ["...", "...", "..."]
  },
  "spaces": [
    { "id": "<all-members cohort id>", "name": "All members" },
    { "id": "<program cohort id>", "name": "Considered Strength" }
  ],
  "coach": { "id": "<coach id>", "display_name": "..." },
  "macro_display_mode": "simple | full",
  "simple_until": "ISO | null"
}
```

`409 { code, message, missing? }` machine codes:

| code                      | when                                                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `not_attached`            | the client's coach account is deleted or is not a coach (a client with no coach completes with the house set)      |
| `consultation_incomplete` | required answers missing; `missing: string[]` lists keys (also used when macro inputs are implausible)             |
| `consent_missing`         | no current P0 acknowledgement (accepted `copy_version` with that version's `text_sha256`)                          |
| `clinic_not_configured`   | no set resolves (no own set and no house set), or the set's master/space rows are missing or not the set owner's   |
| `completion_in_progress`  | another completion for this client is running, or the answers changed since this attempt read them (retry shortly) |

Effects, in order:

1. Macros from the single calculator; one `MacroTarget` row under the coach.
   None when the newest live target is one the client's coach has set
   (`coachSetTarget`) and it is not under the calorie floor or, for a health
   "yes" or under 18, under maintenance: that number stays, and
   `result.macros` carries it.
2. Program: pure rule table (`program-rules.ts`) picks one of the three
   masters; the master is materialised into a client clone owned by the
   coach (frequency variant plans, home-dumbbell overrides, extra-care
   overlay) and fanned out to the client inside the fenced completion
   transaction (`WorkoutBuilderService.writeProgramAssignmentsInTx`, the same
   row and snapshot writer `assignProgramToClient` uses), under the verified
   coach's id. The selection is always recomputed from the answers being
   completed (fix round A607-2: nothing from an earlier attempt is replayed).
   The clone's tenant (`WorkoutProgram.coach_id` / `WorkoutPlan.coach_id`) is
   the coach's head only when the coach is an explicit member of that head's
   team (main's #597 rule, fix round INT-607-1); otherwise the coach itself,
   so a bare `coach_id` never puts a client's plans in another coach's lists.
   A failed or fenced-off attempt leaves no clone and no assignment, so a
   safety answer added meanwhile can never complete against an older,
   higher-intensity program; as defence in depth every other not-started
   onboarding clone for the client is unassigned and archived.
3. Spaces: memberships in the coach's partner-wide cohort and the program's
   cohort, `joined_at` = completion time (kept on re-join) so the coach can
   split members by signup date.
4. Coach flag: when any P1-P7 is yes, an injury is reported, or the rule
   requires review, an in-app `coach_alert` notification is created (no
   screening details in the body, linked to `ClientConsultation` with
   `{ clientId }` so a tap opens the answers) and `screening_flagged_at` is set.
5. `UserProfile.onboardingCompleted = true`; intake `completed_at` and the
   frozen `completion_result` are written.
6. Completion hooks: providers registered under
   `ONBOARDING_COMPLETION_HOOKS` (`src/onboarding/onboarding-completion-hooks.ts`)
   run inside the same fenced transaction with the transaction client and
   `{ client_id, coach_id, completed_at, first_session_date,
preferred_training_time }`. The welcome-message scheduler should insert its
   durable job row here, so it is written exactly once and rolls back with a
   fenced-off attempt.

Macro display (owner ruling item 8): when `N4 = never`,
`macro_display_mode = 'simple'` (calories and protein only) until
`simple_until` = completion + 7 days, then `'full'`. Carbs and fat are still
computed and stored. The same two fields are on `GET /api/me/macros/current`.

## Coach endpoints

### `GET /api/coach/clients/:clientId/consultation[?revision=N]`

Readers (CURRENT tenancy only, evaluated from live rows on every request,
fix rounds A607-1 and INT-607-1): the client's current coach
(`User.coach_id`); the head coach of that coach; or a sub-coach on the
client's current head's team who holds an open `SubCoachAssignment` for the
client issued by that head.

"Head of" and "on the team of" use main's explicit membership rule (#597,
C13 Opus A1; `SubCoachScopeService.getHeadCoachIdForSubCoach`, SQL twin
`app.sub_coach_membership_head`): a coach is on head H's team only when
`role = 'coach'`, `coach_id = H` and an active `TeamSubCoachAssignment(H,
coach)` or an open `SubCoachAssignment(H, coach)` exists. A bare `coach_id`
is not membership: old guest checkouts stamped `coach_id` onto coach buyers,
and such a phantom "head" reads nothing of the buyer coach's clients. The
client's current head is the membership head of the client's coach, or the
client's coach itself when it is not a team member. A head coach reads only
when it is not itself a member of another team.

The client must be a live student and the reader and the client's coach live
coach-type users. A transfer, a sub-coach moved to another team, an archived
team seat or a revoked assignment loses access immediately. Code entry never
moves a client to another coach (409 `already_attached_to_different_coach`).
Anyone else, including the client, gets `404`. `@Roles` lists every Role
enum value (coach, student, owner, sub_coach) so no signed-in role is
stopped with a `403`; the service decides and every refusal is `404`. The
identical predicate is the SQL helper `app.can_read_client_consultation`
used by the RLS policies.

```json
{
  "version": "consult-v1",
  "revision": 3,
  "revision_cause": "save | complete",
  "submitted_at": "ISO | null",
  "saved_at": "ISO",
  "chapters": [
    {
      "key": "body",
      "title": "Body basics",
      "answers": [
        {
          "screen": "B3",
          "question": "Your height and weight.",
          "answer_label": "5 ft 6 in (168 cm), 172 lb"
        }
      ]
    }
  ],
  "screening": {
    "any_yes": true,
    "items": [{ "key": "P2", "question": "...", "answer": "yes", "note": "..." }]
  },
  "consent": { "version": "consult-consent-v3", "agreed_at": "ISO" },
  "client_name": "string | null"
}
```

`client_name` is the client's display name (null when blank), read after the
access check above, so only a reader with live access gets it. Alert rows
store no name; the coach's answers screen takes its heading from here.

Question and option labels come from `consultation-definitions.ts`, generated
from the mobile definitions so the coach sees the client's wording.

### `GET /api/coach/clients/:clientId/consultation/revisions`

`[{ revision, cause, created_at, screening_any_yes }]`, newest first. Same
access rule.

## Engagement read model (for the welcome-message and reminder jobs)

`OnboardingService.getEngagementInputs(clientId)` returns
`{ client_id, coach_id, onboarding_completed_at, first_session_date, preferred_training_time }`
or `null` before completion. The same data is in columns on
`ClientOnboardingIntake` (`completed_at`, `first_session_date` (C1, DATE),
`preferred_training_time` (S2)), indexed on `completed_at`.

## Data model and RLS

Migration `20270212000000_clinic_onboarding_intake` (additive):

- `ClientOnboardingIntake` (one per client; head pointer + completion state).
  RLS: SELECT client self, the consultation coach audience
  (`app.can_read_client_consultation`, same rule as the API), platform
  owner; INSERT/UPDATE client self; no public DELETE; anon denied. Completion
  claim columns: `completion_claim_token` (fencing token),
  `completion_claim_revision`.
- `ClientOnboardingIntakeRevision` (append-only). RLS: SELECT as above;
  INSERT client self; no UPDATE/DELETE policy.
- `ClinicProgramSet` (seeded config). RLS: SELECT the owning coach; no public
  writes.

Roman reads intake data only inside the client's own request context, which
the "client self" policy covers.

Live proof (fix round B607-3): `test/rls/onboarding-intake-rls.spec.ts` runs in
the required `rls-live-tests` CI job against Postgres 15 with this migration
applied verbatim. It runs as the non-bypass `authenticated`/`anon` roles with
the production GUCs and asserts, for every reader x client pair and after each
tenancy change, that `OnboardingService.canCoachRead` equals what RLS lets the
reader SELECT from both tables; that `app.sub_coach_membership_head` equals
main's `SubCoachScopeService.getHeadCoachIdForSubCoach` for every fixture user
in every state; the phantom chain (INT-607-1: a phantom head and its real
sub-coach read nothing of a buyer coach's clients until an explicit
membership row exists); plus self-only INSERT, coach read-only, no
re-owning, immutable revisions, no public `ClinicProgramSet` writes and anon
denial. The platform owner is the one documented difference (RLS admits it via
`app.is_owner()`; the coach API does not).

## Seeding the programs

`scripts/seed-clinic-programs.ts` reads `seed/clinic-programs.v1.json`
(v1 was owner-approved under decision 133-2, the plain words of v2 on
2027-01-02; `production_seed_authorized: true`). It validates the fixture
(three 4-week programs, slugs in the manifest, selection rules identical to
the code rule table), checks every slug exists in `ExerciseCatalogItem`, and
writes the masters, one community workspace with an "All members" cohort plus
one cohort per program, and the `ClinicProgramSet`. Idempotent per
(coach, fixture_version); a changed fixture under the same version is
refused. Production is refused unless the fixture is owner-approved and
`CLINIC_PROGRAMS_SEED_APPROVED=<fixture_version>:<sha256>` is set.

`clinic-programs.v2` (the file keeps its name) is v1 in plain words: exercises,
sets, counts, rests and days are the same, held by
`test/seed-program-words.spec.ts`. Every note keeps its start, for example
`REPS. RPE 3. WORK.`: the server reads the unit, the extra-care row and the
effort from it, and the app turns it into "Effort 3 of 10."

```bash
CLINIC_OWNER_COACH_EMAIL=owner@example.com npx ts-node scripts/seed-clinic-programs.ts --dry-run
CLINIC_OWNER_COACH_EMAIL=owner@example.com npx ts-node scripts/seed-clinic-programs.ts
```

`--house` (CONSULT-ALL-BE-133) marks the set as the house set and clears the
flag on any other set; on an already seeded set it only marks it. The
production guard applies unchanged.

Production (HOUSE-SEED-134): the image carries a compiled copy of this script
and `scripts/seed-exercise-catalog.ts` at `dist/house-seed/` (built by
`tsconfig.house-seed.json` in the Dockerfile build stage) plus the fixture at
`dist/house-seed/seed/`. The operator workflow `.github/workflows/house-seed.yml`
(workflow_dispatch from main, `environment: production-secrets`, approved by the owner on each run) runs it inside a
running machine over `flyctl ssh console` with the app's own env, so it needs
no new secret. Inputs: `mode` (`dry-run` | `apply`), `coach_id` (the house
account's User id, never an email) and `exercise_catalog` (`skip` | `upsert`,
apply only; upsert first while the production catalog lacks the fixture's
slugs). It computes `CLINIC_PROGRAMS_SEED_APPROVED` from main's committed
fixture at run time and stops before the seed if the copy in the running image
differs (deploy main first). Output: the script's JSON (ids only).

The words of a set that is already in the database (PROGRAM-WORDS-LIVE): neither a
deploy nor the merge of new words changes them, and the seed would make a second
set. `scripts/swap-program-words.ts` swaps them in place: each text that is, letter
for letter, one of the old ones in `seed/clinic-programs.words.json` gets the new
one, in the sets seeded from the v1 file, their masters with every stored version
of a day, and the clients' copies. The set is then marked as
`clinic-programs.v2`, so the seed says `already_seeded`. Not changed: a note a
coach wrote or changed, a day that is started, done or has a logged set, a day a
coach changed by hand, and a day with a suggestion of Roman that can still be
answered or taken back. It counts by default; `--apply` writes in one transaction,
`--undo` is the other way round, also for clients who got their plan in between.
In production only `.github/workflows/house-words.yml` runs it, with the guard and
the approval of the House Seed, and the owner approves each run: `mode` is
`dry-run`, `apply`, `undo-dry-run` or `undo`. Take a fresh backup the day before
an `apply`. A client who finishes the consultation in the very second of the run
can still get old words: a second `apply` changes what is left. Proof:
`test/rls/program-words-swap-rls.spec.ts`.
