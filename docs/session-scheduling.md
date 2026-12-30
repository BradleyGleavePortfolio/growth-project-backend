# Session scheduling / calendar foundation

This doc covers the foundation for client ↔ coach 1:1 session
scheduling: data model, provider abstraction, permission rules, audit
events, and the follow-up work needed to ship a real Google Calendar /
Google Meet / Zoom integration.

The doctrine: TGP is a private coaching concierge. The only people who
can request a session with a coach are clients already linked to that
coach via `User.coach_id`. Coaches approve every booking unless they
have explicitly marked a SessionType as `auto_approve`. There is no
public booking page and no marketplace flow in this PR.

## What's in this PR

- New tables — `SessionType`, `CoachAvailability`, `CoachingSession`,
  `SessionParticipant`, `CalendarConnection`.
- New enums — `SessionStatus`, `VideoProvider`, `CalendarProvider`,
  `SessionParticipantRole`.
- A `SchedulingProviderRegistry` that resolves a provider enum value to
  the live adapter. Real adapters are scaffolded; the registry returns
  the stub unless the corresponding `*_ENABLED` env flag is `"true"`.
- A `SchedulingService` that owns every state transition, audit-log
  write, and provider call.
- A `SchedulingController` mounted at `/scheduling/*`.
- A `SchedulingWebhookController` mounted at `/scheduling/webhooks/*`.
  The Google / Zoom handlers are signature-unverified stubs that 200
  any payload. **Wire signature verification before adding any state
  mutation.**
- Two job seams (`SessionReminderJob`, `CalendarSyncJob`) — type-only
  scaffolds that callers can wire into `@nestjs/schedule` later.

## What's NOT in this PR

- Real Google Calendar / Meet / Zoom calls. The adapters log and return
  stub-shaped values.
- OAuth token storage. `CalendarConnection.credentials_secret_ref` is a
  pointer to a secret-store entry; this PR never reads from it.
- Reminder dispatch. The seam exists; the wire-up to `NotificationsModule`
  lands separately.
- One-off availability exceptions. Today, a coach blocks a single day
  by declining individual conflicting requests.
- AI brief generation. The AI gateway lands in #140; once merged, the
  pre-session brief endpoint will request a draft via the gateway with
  human approval before any client-facing surface.

## State machine

```
requested ──approve──▶ scheduled ──complete──▶ completed
   │   │                  │     ─no_show──▶ no_show
   │   │                  └──cancel───────▶ canceled
   │   └─cancel──▶ canceled
   └─decline──▶ declined
```

`SchedulingService.assertTransition` enforces the table; anything
outside it returns 400. `pending_provider` is a transient state used
when a real adapter call is in flight.

## Permission rules

Implemented in `src/scheduling/scheduling.permissions.ts`:

| Action                   | Client (own coach) | Lead coach | Other coach | Owner |
| ------------------------ | :----------------: | :--------: | :---------: | :---: |
| Request a session        |         ✓          |     ✗      |      ✗      |   ✓   |
| View a session           |         ✓          |     ✓      |      ✗      |   ✓   |
| Dates to book a client   |         ✗          |    self    |      ✗      |   ✗   |
| Book a client            |         ✗          |    self    |      ✗      |   ✗   |
| Approve / decline        |         ✗          |     ✓      |      ✗      |   ✓   |
| Reschedule               |         ✓          |     ✓      |      ✗      |   ✓   |
| Cancel                   |         ✓          |     ✓      |      ✗      |   ✓   |
| Complete / no-show       |         ✗          |     ✓      |      ✗      |   ✓   |
| Edit availability        |         ✗          |    self    |      ✗      |   ✓   |
| Attach manual video link |         ✗          |     ✓      |      ✗      |   ✓   |

Sub-coaches are modelled today as a coach whose `User.coach_id` points
at the lead coach. They get the standard "coach" rules above for
sessions where they are the lead — full hierarchy (a sub-coach acting
on the lead coach's behalf) is a follow-up.

## Sessions that repeat

A row that repeats is real sessions, one per date, and nothing else: no
rule is stored. `CoachingSession.series_id` ties them together. It is the
id of the first session and stands on every one of the row, the first one
too. Null means that the session stands alone.

- A move keeps it. A moved session no longer stands on its weekday, and
  two rows of one client can have the same kind, weekday and hour: the
  mark is the only way to know what belongs together.
- It never leaves the server. Both sides read `repeats` in every session
  view, true when the mark is set.
- At the row layer it is not in the column list that a signed-in person
  may read (`20270413000000_moved_client_session_rows`).
- `POST /scheduling/sessions/:id/cancel` with `following: true` (coach
  accounts only) cancels this session and every session of the same mark,
  coach and client that starts later and still holds time; others that have
  started stay. All or none, in one transaction under the coach's lock.
  The client gets one notice that says how many were cancelled, and each
  session its audit row. A session that stands alone: 400.

## Before a coach books a client

`GET /scheduling/coach/bookings/dates?client_id&session_type_id&start_at&count`
(coach accounts only, the own calendar) answers what stands on each date of
one session or of a row, before anything is booked. It writes nothing.

- The dates are 7 days apart on the coach's wall clock: 9:00 stays 9:00 when
  the clocks change (`src/scheduling/session-series.ts`).
- `state` is the first that is true: `taken`, `time_off`, `outside_hours`,
  `open`. Breaks, the daily maximum and the coach's own notice and booking
  window are for clients and are not in it.
- `skipped` is decided here alone. A taken date is always left out; a day off
  is left out when it is not the first date. The list goes on until `count`
  dates are not left out, and ends 365 days from now.
- The client must be bookable with this coach and in no block, by the rule of
  a client's own booking: else 403 `COACH_NOT_BOOKABLE`, one sentence for
  every reason. A welcome call does not repeat.
- `client_time_zone` is the zone the client supplied, or null.

## A coach books a client

`POST /scheduling/coach/bookings { id, client_id, session_type_id, starts }`
books exactly these starts (1 to 52) and answers 201 with `count`,
`last_start_at` and the first `session`. `count` and `last_start_at` are of the
sessions that hold time or took place, not of cancelled ones: when the same id
comes again after three of eight were cancelled, `count` is 5. Coach accounts
only.

- All or none, in one transaction under the coach's lock. A start that is
  taken: 409 `SLOT_TAKEN`, and `starts` names the taken ones.
- The caller makes `id`, a UUID. It is the id of the first session and the
  `series_id` of a row. The same id again gives the first answer again: nothing
  is written and nobody is told twice, also when the list differs.
- Each start is a whole number of weeks after the first at the same minute on
  the coach's wall clock, from 5 minutes to 365 days from now. Weekly hours,
  breaks, days off and the daily maximum do not bind a coach.
- The sessions are confirmed at once, with the link of their kind. Calendar
  entries follow after the answer. The client gets one notice for all of them,
  the coach none; one audit row, `session.booked_by_coach`.

## Moving a session

`POST /scheduling/sessions/:id/reschedule` takes an optional
`expected_start_at`, the start on the caller's screen. When the session no
longer stands there, the answer is 409 `SESSION_MOVED` and nothing moves.
A coach moves up to 365 days ahead; a client keeps the coach's own notice
and booking window.

## The clock a calendar runs on

Opening hours, days off and the days of a daily maximum are on the coach's
wall clock. `coach-calendar-zone.ts` says which one that is, for every reader:
the zone in `CoachProfile.timezone`, else the one the coach's phone or settings
gave (`NotificationPreferences`, only with `timezone_updated_at`), else
`America/Los_Angeles`.

- It stays. The first zone that a coach's phone or settings give is written to
  the profile in the same save, and no later one moves it: a week in Honolulu
  keeps the hours of home. If the person gave one earlier, that one is written.
- The coach changes it with `time_zone` in `GET` and
  `PATCH /scheduling/coach/booking-options`. What is no zone is a 400
  `INVALID_BOOKING_OPTIONS`.
- A change moves the opening hours with their wall clock. No session, no row of
  sessions and no offered time moves: those are points in time.

## The open times a client is offered

`GET /scheduling/coaches/:coachId/open-slots` counts the times from the
start of each free piece: the start of the hours, the end of a break or of
time off, or the end of a session with its gap. The minute of asking only
takes away what is over; it never moves a time. Nothing is rounded.

- Hours that touch or overlap are one piece.
- A time belongs to the range it starts in: at or after `from`, before `to`.
- A piece that runs over the coach's midnight is counted anew there. A
  session may still run over midnight.

A booking does not have to be one of these times, only an open one.

## The coach's own calendar

`GET /scheduling/coach/calendar?from=<ISO>&to=<ISO>` gives a coach the
own calendar for up to 8 days (the week in which the clocks go back is
169 hours long). Coach accounts only; the coach is always the caller.
`from` and `to` are full ISO times with an offset, anything else is a
400 `INVALID_TIME`. It never cuts the list: more than 1,000 sessions
are a 400 too.

- `sessions`: every session that overlaps the range, as `SessionView`,
  by start and then id: requested (while it waits), scheduled,
  pending_provider, completed, no_show. A session with a client who
  moved to another coach is left out.
- `stretches`: what the rest of the range is. Sessions and stretches
  cover it without a gap. Where two could be said of a minute, the
  first of this table wins.
- `full_days`: the days, in the coach's zone, that hold the daily
  maximum. It counts as a booking does, the sessions that hold time.
- `timezone`, `min_notice_minutes`, `booking_window_days`: the coach's
  zone and rules. Notice and window are not worked into the stretches.

| Kind            | Means                                                                                       |
| --------------- | ------------------------------------------------------------------------------------------- |
| `time_off`      | A day off or a blocked piece, with the coach's `note`. An extra on a day off opens it again |
| `break`         | Inside the hours, free only because the coach keeps time before and after sessions          |
| `open`          | Inside the hours, and at least one active appointment type can be booked over this minute   |
| `not_bookable`  | Free, but no type fits or the day is full; or held by a session that is left out            |
| `outside_hours` | All the rest. The hours of an archived type do not count                                    |

The stretches come from `computeCalendar` in `slot-computer.service.ts`,
which stands on the same free pieces as the booking check. Nothing is
cached: a time that was just booked must not read as open.

`GET /scheduling/coach/calendar/month?from=<ISO>&to=<ISO>` gives the same
coach up to 42 days and one hour, the largest grid of a month, in one small
answer. `sessions` are exactly the sessions the weeks of those days give,
each with nine fields: id, client_id, client_name, start_at, end_at, status,
name, meeting_link_status, repeats. `days_off` are the whole days off as
`{ date, note }`, in the coach's zone: a block of some hours is none, and
neither is a day off that an extra opens again. No open times, breaks or
full days. More than 2,000 sessions are a 400.

## Audit events

Every state transition writes an `AuditLog` row through `AuditService`.
The action constants live on `AuditAction` and group under `session.*`:

- `session.requested`, `session.approved`, `session.declined`
- `session.rescheduled`, `session.canceled`
- `session.completed`, `session.no_show`
- `session.video_link_attached`
- `session.provider.calendar_created`, `session.provider.video_created`,
  `session.provider.canceled`
- `coach.availability_updated`
- `coach.session_type_created`, `coach.session_type_updated`

Writes are best-effort (`AuditService.write` swallows errors); audit
infrastructure failures must not 500 a user-facing endpoint.

## Provider feature flags

| Env var                   | Default | Effect                                                |
| ------------------------- | :-----: | ----------------------------------------------------- |
| `GOOGLE_CALENDAR_ENABLED` |  unset  | `google_calendar` provider falls back to stub adapter |
| `GOOGLE_MEET_ENABLED`     |  unset  | `google_meet` video provider falls back to stub       |
| `ZOOM_ENABLED`            |  unset  | `zoom` video provider falls back to stub              |

Read once at registry construction. Flip → redeploy. Setting any flag
without also providing the corresponding OAuth credentials is safe —
the placeholder adapters log and return stub-shaped IDs; they never
make a network call. Real callouts only land in a follow-up PR.

## Follow-up checklist (handoff)

Before this scaffolding can serve real bookings:

1. **Google Calendar adapter** — implement `events.insert` /
   `events.delete` against `googleapis`, signing requests with the
   coach's OAuth credentials resolved from
   `CalendarConnection.credentials_secret_ref`. Use `idempotencyKey`
   as the request-id header so retries are safe.
2. **Google Meet** — populate `conferenceData` on the calendar event
   instead of a separate API; the Meet adapter delegates to the
   calendar provisioning result.
3. **Zoom adapter** — implement `POST /users/{coachAccount}/meetings`
   against the Server-to-Server OAuth flow. Persist `id` and
   `join_url` on the session.
4. **OAuth flows** — connect/disconnect endpoints for the coach to
   authorise their Google or Zoom account. The `CalendarConnection`
   row stores only metadata; the actual token goes to Fly secrets /
   AWS SM under the `credentials_secret_ref` pointer.
5. **Webhook signature verification** — `SchedulingWebhookController`
   currently 200s any payload. Verify Google's `X-Goog-Channel-Token`
   and Zoom's request signature before mutating any row.
6. **Reminder dispatcher** — wire `SessionReminderJob.findDueReminders`
   into `NotificationsModule` and register a `@Cron` handler.
7. **Calendar-sync job** — implement two-way sync so a coach editing
   the underlying Google event reflects back into the
   `CoachingSession` row (`CalendarSyncJob.listSyncCandidates` is the
   starting point).
8. **Pre-session brief** — once #140 lands, expose a draft endpoint
   that asks the AI gateway for a brief; require human approval before
   surfacing to the client.
9. **Availability exceptions** — model one-off blackouts /
   single-day overrides on top of `CoachAvailability`.
