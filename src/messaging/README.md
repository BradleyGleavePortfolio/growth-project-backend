# messaging

Coach ↔ client one-on-one messaging. Persistent thread storage in
Postgres, realtime ping over Supabase Realtime, paginated reads, and
read markers.

## Purpose

- Persist every coach ↔ client message in `CoachMessage` so the
  thread survives across devices and logouts.
- Serve the thread paginated newest-first to both sides over REST.
- Push a realtime "new message" ping to the recipient so the mobile
  app can refetch without polling.
- Track per-message `read_at` so each side can badge unread counts
  without a separate read-state table.
- Enforce coach → client tenancy on every read and write — a coach
  cannot reach into another coach's threads.

## Key files

| File                             | What it owns                                                                                       |
| -------------------------------- | -------------------------------------------------------------------------------------------------- |
| `coach-messaging.controller.ts`  | Coach surface: `/coach/clients/:client_id/messages*`, `/coach/messages/unread-count`               |
| `client-messaging.controller.ts` | Client surface: `/messages*` — no client-id path param, the coach is resolved from `User.coach_id` |
| `messaging.service.ts`           | Thread reads/writes, read markers, unread counts, tenancy assertions                               |
| `chat-photos.ts`                 | Every rule of a photo in the chat: link, checks, card, view, erasure (see Photos in the chat)      |
| `unanswered.ts`                  | The one rule for "this client waits for an answer", and Done (see Needs an answer)                 |
| `messaging.dto.ts`               | `CreateMessageDto`, `ListThreadQueryDto`                                                           |
| `messaging.module.ts`            | Wires controllers + service; pulls in `SupabaseService` for realtime                               |

## Endpoints

### Coach

| Method | Path                                                | Behavior                                       |
| ------ | --------------------------------------------------- | ---------------------------------------------- |
| `GET`  | `/coach/clients/:client_id/messages?before=&limit=` | Paginated thread, newest-first                 |
| `POST` | `/coach/clients/:client_id/messages`                | Send a message (30/min)                        |
| `POST` | `/coach/clients/:client_id/messages/read`           | Mark all client → coach messages read          |
| `POST` | `/coach/clients/:client_id/messages/done`           | Done: no answer needed (see Needs an answer)   |
| `GET`  | `/coach/messages/unread-count`                      | `{ total, by_client }` over the coach's roster |
| `GET`  | `/coach/messages/inbox`                             | The one inbox; items also have `unanswered`    |

`GET /coach/messages/unread-count` in full, over the coach's own clients:

```json
{
  "total": 3,
  "by_client": { "<client id>": 2 },
  "oldest_unread_at_by_client": { "<client id>": "2026-12-22T17:03:00.000Z" },
  "closed_client_ids": ["<client id in a block either way>"],
  "unanswered_by_client": {
    "<client id>": {
      "count": 2,
      "since": "2026-12-22T17:03:00.000Z",
      "last_at": "2026-12-22T18:10:00.000Z",
      "last_message_id": "<message id>"
    }
  }
}
```

The first four are unread numbers (the Messages badge). `unanswered_by_client`
is the Needs you list and the Home count.

### Client

| Method | Path                       | Behavior                              |
| ------ | -------------------------- | ------------------------------------- |
| `GET`  | `/messages?before=&limit=` | Thread with the assigned coach        |
| `POST` | `/messages`                | Send a message (30/min)               |
| `POST` | `/messages/read`           | Mark all coach → client messages read |
| `GET`  | `/messages/unread-count`   | `{ total }`                           |

## Needs an answer

One rule, `unansweredByClient` in `unanswered.ts`, for `unanswered_by_client`,
the inbox's `unanswered`, Done and the Coach Brief's "waiting for a reply". A
client waits when they wrote, in the thread with their coach of today, a
message that is not deleted and is

- newer than the last message a person on the coach's side sent (head coach,
  sub-coach, an approved Roman draft; text, voice or card). A welcome, a
  package's message, a broadcast copy, a deleted message, an edit and a nudge
  answer nobody. The Home's Replies ring counts answers the same way; and
- newer than the last Done.

Read or unread makes no difference. An offer of times (TIME-OFFER, below) is an
answer, and the client's tap on one of them writes no message, so it opens no
question.

`count` is how many of the client's messages wait, `since` the oldest of them,
`last_at` and `last_message_id` the newest. A client who does not wait has no
key (`null` in the inbox). A client in a block with the reader either way is
left out. So is an archived client, here as in the Coach Brief; back from the
archive with an open question, they wait again. Nothing reads the text:
"thanks" waits until an answer or Done.

`POST /coach/clients/:client_id/messages/done` with
`{ "up_to_message_id": "<last_message_id the coach saw>" }` answers 201
`{ "unanswered": null }`, or the object when the client wrote again in the
meantime. An id that is not a live message of the client in this thread is 404
`messaging.message_not_found`; another coach's client is 404. Done is kept in
`CoachThreadState.done_up_to` on the row of the thread's coach, so it holds for
the whole team, and only moves forward. It marks nothing read, sends no push
and no ping, and no client route shows any of this. All of it works without
`FEATURE_MESSAGING_CORE_V2`, but for the inbox, which has that gate.

## Pagination

`?before=<ISO timestamp>` is a strict `<` on `created_at`. Paging is
"hand the oldest timestamp you have seen back to the server". A
composite index on `(coach_id, client_id, created_at)` makes this a
single seek per page. `limit` is clamped to 1..100, default 50.

## Realtime

Sends fire `SupabaseService.pingChat({ coachId, clientId }, 'new-message')`
after the DB write: one ping to the private topic `messages:user:<User.id>` of
each of the two people in the chat, and nobody else (MSGRT, policy
`messages_realtime_own_topic_receive`, migration 20270502003700). The ping
carries no body — just a refresh signal. The mobile client refetches via the
authenticated REST endpoint when the ping arrives. The ping is
fire-and-forget so a Realtime hiccup never delays the API response.

## Tenancy and security rules

- `assertClientOfCoach(coachId, clientId)` runs before every coach
  read/write. A foreign client returns 404 — never a "this exists but
  isn't yours" leak.
- `requireClientCoachId(clientId)` runs before every client write;
  unassigned clients get 409 `NO_COACH_ASSIGNED`. The exception is
  `/messages/unread-count`, which returns `{ total: 0 }` so the mobile
  app's polling does not spam logs.
- `markRead*` only updates rows where `read_at IS NULL`, so repeated
  calls are idempotent and the original read timestamp survives.
- OWNER can read any thread by passing the
  `assertClientOfCoach(..., { ownerBypass: true })` path; the OWNER
  surface is mounted in the v1 BFF (see `../v1/README.md`).
- The 30/min throttle on POSTs is enforced globally via
  `ThrottlerGuard`. A coach who hits the ceiling gets 429 with the
  same retry-after handling as the rest of the API.

## DTOs

| DTO                         | Constraints                         |
| --------------------------- | ----------------------------------- |
| `CreateMessageDto.body`     | non-empty string, `MaxLength(4000)` |
| `ListThreadQueryDto.before` | optional ISO date string            |
| `ListThreadQueryDto.limit`  | optional int 1..100                 |

The global validation pipe runs in `whitelist + forbidNonWhitelisted`
mode, so unknown fields fail closed.

## Environment variables

| Var                                         | Purpose                            |
| ------------------------------------------- | ---------------------------------- |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` | Used by `SupabaseService.pingChat` |

No messaging-specific env vars beyond Supabase.

## Failure modes

- Foreign client id (coach side) → 404 `Client not found`.
- Client with no `coach_id` (client side) → 409 `NO_COACH_ASSIGNED` on
  reads/writes; `{ total: 0 }` on unread-count.
- Realtime broadcast error → swallowed (logged), the REST response
  still returns the persisted message. The receiving client picks up
  the new message on its next focus poll.

## PTM signals

Every send fires fire-and-forget signals into `PtmService` (see
[`src/ptm/README.md`](../ptm/README.md)). Signals are scored by `userId`
on the **client** side of the thread — never the coach.

| Signal                        | Path                                        | `value`             |
| ----------------------------- | ------------------------------------------- | ------------------- |
| `message_sent`                | `sendAsClient`                              | `body.length`       |
| `message_received`            | `sendAsCoach`                               | `body.length`       |
| `coach_note_received`         | `sendAsCoach`, alongside `message_received` | `1`                 |
| `message_sent` (voice)        | `sendAsClient` (voice payload)              | `duration_sec * 10` |
| `message_received` (voice)    | `sendAsCoach` (voice payload)               | `duration_sec * 10` |
| `coach_note_received` (voice) | `sendAsCoach` (voice payload)               | `1`                 |

Bodies are NEVER passed to PTM — only the length. PTM doctrine forbids
PII in `metadata`, and the `body` would qualify. Voice signals carry
`metadata: { voice: true, duration_sec }` so the recompute service can
distinguish text vs. voice contributions without reading the audio
itself.

## Voice notes

Phase 6C adds optional voice attachments to coach <-> client messages.
A message can be text-only (existing behavior), voice-only, or both;
the `body` column was loosened to nullable, but at least one of
`body` or `voice_url` MUST be present (server enforces).

### Validation rules (server-side, never trusted from client)

| Rule           | Default       | Env override                  | Hard cap          |
| -------------- | ------------- | ----------------------------- | ----------------- |
| Max duration   | 300 s         | `VOICE_NOTE_MAX_DURATION_SEC` | clamp `[10, 600]` |
| Max size       | 5 MB          | `VOICE_NOTE_MAX_SIZE_MB`      | clamp `[1, 25]`   |
| Content type   | —             | (allowlist below)             | —                 |
| Storage bucket | `voice-notes` | `SUPABASE_VOICE_BUCKET`       | —                 |

Allowed `content_type` values: `audio/mp4`, `audio/m4a`, `audio/aac`,
`audio/webm`, `audio/ogg`. Anything else returns `400 VOICE_CONTENT_TYPE_REJECTED`.

### Signed-upload flow

1. Client `POST /messages/voice-upload` (or
   `POST /coach/clients/:client_id/messages/voice-upload`) with
   `{ duration_sec, size_bytes, content_type }`. Server validates
   against the same limits enforced at message-send time, then issues
   a Supabase Storage signed-upload URL scoped to the caller's user id.
2. Client uploads the audio to `upload_url` (PUT). The URL is good for
   `expires_at` (default 10 min).
3. Client `POST /messages` (or coach-side equivalent) with
   `{ voice: { url: <public_url>, duration_sec, size_bytes, content_type } }`.
   Server re-validates and persists the message + voice columns.

If the Supabase JS SDK in the deployment does not expose
`createSignedUploadUrl()`, the upload endpoint returns
`501 VOICE_STORAGE_UNAVAILABLE` so the operator knows to upgrade the
SDK; the rest of the messaging surface stays functional.

### Error codes

| Code                          | When                                       |
| ----------------------------- | ------------------------------------------ |
| `MESSAGE_EMPTY`               | Both `body` and `voice` absent / empty.    |
| `VOICE_CONTENT_TYPE_REJECTED` | `content_type` not in allowlist.           |
| `VOICE_DURATION_OUT_OF_RANGE` | `duration_sec` ≤ 0 or > configured max.    |
| `VOICE_SIZE_OUT_OF_RANGE`     | `size_bytes` ≤ 0 or > configured max.      |
| `VOICE_STORAGE_UNAVAILABLE`   | Signed-URL issuance failed (SDK / config). |

## Tests

| File                             | Covers                                                 |
| -------------------------------- | ------------------------------------------------------ |
| `test/messaging.service.spec.ts` | Tenancy, pagination, send, read markers, unread counts |
| `test/messaging.dto.spec.ts`     | DTO validation matrix                                  |

Who waits for an answer, Done and the brief, on Postgres:
`test/rls/unanswered-rls.spec.ts`.

## Operational notes

- The mobile client polls `/messages/unread-count` aggressively (every
  screen focus). The endpoint is single-query and indexed — keep it
  cheap.
- The composite index `(coach_id, client_id, created_at)` was added in
  `prisma/migrations/20260424120000_add_coach_messages`. If a future
  feature pages on a different field, add a covering index rather than
  relaxing the order.
- Edits, deletes and pins are A3-MSG-CORE v2 surfaces behind
  `FEATURE_MESSAGING_CORE_V2` (see below). With the flag OFF, `read_at` is the
  only mutation after insert, exactly as before.

## A3-MSG-CORE v2: one inbox, read state and message actions

`FEATURE_MESSAGING_CORE_V2` (default OFF; ENV_RULES, launch manifest, and
`GET /me/feature-flags` key `messaging_core_v2`). OFF: every route below
answers 503 `messaging.feature_disabled`, and the thread read/send/read routes
are byte-identical to the legacy behaviour.

| Coach                                                         | Client                                      | Behaviour                                                                                                                                                           |
| ------------------------------------------------------------- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /coach/messages/inbox?cursor=&limit=&filter=all\|unread` | `GET /messages/inbox`                       | The one inbox. Pinned first, then newest activity. Unread = the badge computation. `blocked_by_me` hides preview + unread. Coachless client: empty list.            |
| `PATCH /coach/clients/:client_id/messages/:id`                | `PATCH /messages/:id`                       | Author edit, body only, 48 h window, conditional on not deleted, sets `edited_at`.                                                                                  |
| `DELETE /coach/clients/:client_id/messages/:id`               | `DELETE /messages/:id`                      | Author delete for everyone, 48 h window, idempotent. Tombstone: content erased, unpinned, voice object queued for durable erasure (community voice erasure ledger). |
| `POST\|DELETE /coach/clients/:client_id/messages/:id/pin`     | `POST\|DELETE /messages/:id/pin`            | Thread-shared pins, max 10 per thread (advisory-locked cap).                                                                                                        |
| `GET /coach/clients/:client_id/messages/pins`                 | `GET /messages/pins`                        | Pins bar.                                                                                                                                                           |
| `PUT /coach/clients/:client_id/messages/mute`                 | `PUT /messages/mute`                        | `{ duration: 1h\|8h\|1d\|7d\|forever\|off }`. Private to the caller; suppresses push for that thread (realtime ping still sent).                                    |
| `PUT /coach/clients/:client_id/messages/inbox-pin`            | `PUT /messages/inbox-pin`                   | `{ pinned }`, max 5 per user.                                                                                                                                       |
| `POST .../messages/read { up_to_message_id? }`                | `POST /messages/read { up_to_message_id? }` | Read up to a message; live read receipt ping.                                                                                                                       |

Send additions: `client_message_id` (UUID; or the `Idempotency-Key` header)
makes sends idempotent for the mobile offline queue (always on: a replay
returns the original row with no side effects; UNIQUE (sender_id,
client_message_id)). `reply_to_id` (v2) quotes a live message of the same
thread; thread reads then carry `reply_to { id, sender_id, kind, preview }`
and `deleted`.

Realtime: non-message changes ping both people's private topics with the
distinct event `thread-updated` and an empty payload `{}`, so edits and read
receipts never trigger the new-message path; the app refetches over the
authenticated routes.

Errors: every failure carries `{ code, error, message }` with a stable
`messaging.*` code (see `messaging-errors.ts`). Blocking parity: edit and pin
are refused when either side blocked the other (head coach or acting
sub-coach versus the client), as send is; delete is always allowed.
Audit: edit, delete, pin, unpin write AuditLog rows with lengths and ids only.

RLS: `CoachThreadState` is ENABLE + FORCE, self-only plus owner staff, proven
live by `test/messaging/rls/coach-thread-state-rls.live.spec.ts`
(community-live-tests job).

## SHARE-BE: a client's share card

`POST /messages` (client only) also takes `card: { type: 'share', snapshot }`
and nothing else (no `body`, no `voice`). `snapshot` is a closed schema
(`share-card.ts`): `kind` (`weigh_in_run` | `recent_best`), `value` (one
number: days in the run, or the weight in lb; 0 < value <= 10000), `words`
(the card's own words, 1-60 characters, one line), `to` and optional `from`
(real `YYYY-MM-DD` days, `from <= to`), under a 512-byte cap. Anything else
answers 400 `{ error: 'SHARE_CARD_INVALID' }`. The card is stored in
`coach_message_cards` (`card_type 'share'`, `ref_id` NULL) in the same insert
as the message, only in the thread with the client's current coach
(coachless: 409 `NO_COACH_ASSIGNED`). The coach send DTO has no `card`, so a
coach cannot send one. Thread reads return `card` on every row; a share card
reads whatever `FEATURE_COACH_BROADCASTS` says, coach cards only while it is
on. In both inboxes a message that is only a card keeps `kind: 'text'` with
an empty preview and adds `card_type: 'share'`, so the phone's closed `kind`
list still parses; the coach brief shows no preview for it, never the voice
label. Deleting the message deletes its card.

## TIME-OFFER: a coach offers open times

`src/scheduling/time-offer.ts` holds all of it. The carrier is a normal coach
message whose text (made by the server, in the client's time zone) says
everything, and beside it one `coach_message_cards` row: `card_type
'time_offer'`, `ref_id` = the session type. An app that does not know the card
shows the text; so do the inbox, a quoted reply and the pins.

`POST /coach/clients/:client_id/time-offers` with `{ session_type_id, starts:
[1-3 ISO starts], client_message_id }` (the key may also come as
`Idempotency-Key`; without one 400 `messaging.idempotency_key_invalid`). The
order of the checks: the caller may write to this client (404), no block (403
`BLOCKED`), the key (a used key answers its first message, before anything
below), the client can book with the caller (403 `COACH_NOT_BOOKABLE`: only the
head coach and the newest delegation with a live seat), the session type is the
caller's and active, one to three different starts (400 `INVALID_TIME`), every
start is open now by the check a booking runs, no second welcome call. A start
that is not open refuses all of them with the code of that booking and
`start_at`: `SLOT_TAKEN` and `SLOT_UNAVAILABLE` are 409, `SESSION_IN_PAST` and
`BEYOND_BOOKING_HORIZON` 400. The calendar is always the sender's own, also for a
second coach in the chat of the head coach.

The answer and both thread reads carry the view as `card.snapshot`, never the
stored form (a damaged card reads as `card: null`):

```json
{
  "coach_id": "...",
  "session_type_id": "...",
  "title": "Video check-in",
  "duration_minutes": 30,
  "coach_timezone": "America/Los_Angeles",
  "cancel_notice_hours": 24,
  "times": [{ "start_at": "...", "end_at": "...", "state": "open" }],
  "booked": null
}
```

- `state`: `past`, `open` (a booking of this start would be accepted now) or
  `gone`. `cancel_notice_hours` is null when no time is open.
- `booked`: `{ session_id, start_at, end_at, status }` of the session as it
  stands now (`canceled` when there is none any more); its times are not open.
- Reads for a page, whatever the number of cards: one for the booked sessions;
  for offers with a start ahead five per coach and session type (six for a
  welcome kind), and two when that coach is not the head coach. None without a
  card of this type.

`POST /scheduling/sessions` takes `offer_message_id`. The offer is read again
under the calendar lock; it stands in for the coach's yes, so the session is
`scheduled` at once. The same tap again answers the same session. An offer that
cannot be used is always 409 `OFFER_UNAVAILABLE`. All rules of a normal booking
stay. The card is marked in the booking's own transaction.

An offer cannot be edited (`messaging.not_editable`). Deleting the message (48 h)
takes it back, and so does a block, either way, with the coach who offered or
with the head coach of the chat. `GET /scheduling/coach/booking-options` answers
`can_offer_times: true`.

## Photos in the chat

CHAT-PHOTO-BE (#203-D117 op 1). A coach, a team member and a client send each
other one to three photos, with or without words. All rules are in
`chat-photos.ts`; there is no flag, no migration and no bucket of its own.

**What is stored.** One `CoachMessage` with one `CoachMessageCard`: `card_type`
`photo`, `ref_id` null, `snapshot` `{ photos: [{ key, width, height, size_bytes }],
words }`. `body` is what the person wrote; without words it is "Photo",
"2 photos" or "3 photos" and `words` is false, so the inbox, a quote, a pin and
the brief show a true line. The files are in the private bucket
`community-images`, in the sender's folder: `<name>.jpg` (the upload, erased when
its link dies, sent or not) and `<name>.sent.jpg` (the copy people see).

**Upload.** One link per photo: `POST /messages/photos/upload-url` (client) or
`POST /coach/clients/:client_id/messages/photos/upload-url` (coach side), body
`{ "mime": "image/jpeg", "size_bytes": 812345 }`, answer
`{ upload_url, key, expires_at }`. Only for who may write in this chat, not
across a block, 30 a minute, free as words are. A key is good for 10 minutes,
for this person and this kind of photo (key kind `chat1`): never for a meal, a
space or another person. It is not bound to one chat, so a coach may send it to
another client of theirs.

**Send.** The two send routes take `photos: [{ key, width, height }]` (one to
three) beside `body` and `reply_to_id`; `client_message_id` is needed. A message
key that was used before answers its first message, before any photo is looked
at. A refused send saves nothing and sends no part of itself.

| Status | `code`                                | What happened                                                |
| ------ | ------------------------------------- | ------------------------------------------------------------ |
| 400    | `messaging.idempotency_key_invalid`   | photos without a `client_message_id`                         |
| 400    | `messaging.photo.not_alone`           | a voice note or a card beside photos                         |
| 422    | `messaging.photo.key_invalid`         | not made here for this person, too old, or twice in one send |
| 422    | `messaging.photo.key_used`            | this upload was sent or deleted, or its send failed          |
| 422    | `messaging.photo.missing`             | nothing was uploaded to the link                             |
| 422    | `messaging.photo.too_large`           | over 10 MB; the file is erased                               |
| 422    | `messaging.photo.not_jpeg`            | not a JPEG; the file is erased                               |
| 422    | `messaging.photo.has_location`        | the file says where it was taken; it is erased               |
| 503    | `messaging.photo.storage_unavailable` | storage did not answer                                       |

After `key_invalid`, `key_used`, `missing` or 503 the phone uploads anew and
sends with the same `client_message_id`: if the first try was saved after all,
its message is the answer. `key_used` is also the answer when an earlier try
with these uploads failed at storage.

**The same send twice.** A second try that comes while the first still copies or
saves waits for it: 201 with the first message once that stands, `key_used` if
the first try fails, and the refusal of the first if the chat closed meanwhile.
Another message with these uploads hears `key_used`. A try that waits longer
than 15 seconds hears 503.

**While the photos are copied.** The transaction that writes the message asks
again whose client this is, whether both accounts are there and whether there is
a block, before the copies and after them. After a block, a move or a deletion
nothing is saved and nobody is told: 403 `BLOCKED`, 404, or for a client without
a coach 409 `NO_COACH_ASSIGNED`. Words and voice notes are asked once, before
their one insert, and again only when the database refuses it because a row it
points to is gone: a reply that waited for the deletion of the client's account
hears 404 or 409.

**No photo lost, no copy left.** Before a copy is made, its erasure is written
to `community_voice_erasures`, due in an hour; a row that is there already is
`key_used`, so a copy has one maker. The transaction that writes the message
closes the row (`completed_at`, `last_error` "kept: its message was saved"): the
file stays. A send that fails, or a server that stops half way, leaves the row
open, and the 10-minute job erases the copy.

**What a person sees.** `card.snapshot` is
`{ photos: [{ url, width, height }], expires_at, words }` on both thread reads
and on the answer of the send. A `url` works for 15 minutes; it is null when
storage did not sign it. The key is in no answer and no log line. A damaged card
is null and the words stay. The links of a page are one storage call. No
automatic check looks at what is in a photo.

**Edit and delete.** Words can be edited; a photo without words cannot
(`messaging.not_editable`). Delete for everyone records both files of each photo
in `community_voice_erasures` with the delete and erases them right after; what
storage refuses, the 10-minute job tries again, and the delete is answered as
done all the same.

**Never back to half of it.** The upload links and the send came in two changes
(#1394, then CHAT-PHOTO-BE-2). Once a photo was sent, the server is not put back
to a state between the two: that server reads a stored card as it is, keys
included.

**A reported photo.** A report names the message (`MessageReport.message_id`). To
find its files, the TGP team reads the row of `coach_message_cards` with that
`message_id`: each `snapshot.photos[].key` is the path of a file in the bucket
`community-images`. As for words, a report stores no copy: the sender can delete
the message within 48 hours, and then the files are gone.
