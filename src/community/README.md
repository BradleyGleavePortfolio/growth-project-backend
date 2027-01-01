# Community module

Coach-run community spaces: workspace (the "Hall"), cohorts, posts and
comments, cohort messages, DMs, challenges and challenge comments, voice notes,
reactions, events and search. Every route sits behind `JwtAuthGuard ->
RolesGuard -> CommunityFeatureFlagGuard` (`FEATURE_COMMUNITY_API`); write
routes additionally carry the community write kill switches.

## The community's name (COMMUNITY-NAME-BE)

Set-up names every community "Community" (`DEFAULT_WORKSPACE_NAME`); its coach
names it after that. Nothing is renamed by itself.

- `PATCH /community/workspaces/:workspaceId` `{ name }` — the community's own
  coach only: a client, a team member, another coach and the platform owner get
  `403 community.workspace.not_coach`, an unknown id the 404 of GET, an archived
  community `409 community.workspace.archived`. The name is trimmed, inner
  spaces are made one, then 2 to 60 characters, at least one of them visible,
  without a line break or half a picture character
  (`400 "Use 2 to 60 characters."`) and the content filter below (422). Any
  other key is refused: there is no coach switch for member DMs (owner 203-D80).
  The slug stays, so no link breaks. The answer is the coach's own GET, with
  `crisis_flag: true` beside it where the crisis check below marks the name.
  Limit: `COMMUNITY_POSTS_PER_MIN`.
- `GET /community/workspaces/:workspaceId` — owners and members (anybody else
  403). `named` is false while the name is the one from set-up. `coach`
  `{ id, first_name, photo_url }` is null for a caller in a block with the coach,
  either way; its `first_name` is null when the coach has no real name saved
  (none, or an email address), and a page then keeps "Community".
  `suggested_name` is on the coach's own answer alone: the business name
  (`coach_profile.business_name`) when it would pass as a name, else null.

## Challenges, as the new pages read them (CHALLENGE-LIST-BE)

The phone version in the store reads the challenge answers strictly: one key it
does not know and the page fails. So the keys below go out only on a request
with the header `x-client-challenge-view: 2`
(`challenges/community-challenge-view.ts`); without it the answers are the ones
before. A later key of a challenge answer goes behind the same header.

- `GET /community/workspaces/:workspaceId/challenges` — each challenge gains
  `my_participation` (the `participation` of one challenge, or null when the
  caller has not joined), `created_by { first_name, is_coach }` (`first_name`
  null when none is saved) and `space { id, name }` (null for a challenge of the
  whole community). The number of reads is the same for any number of challenges.
- `GET /community/challenges/:challengeId` — `challenge` gains `created_by`,
  `space` and `sharing_count`.
- `GET /community/challenges/:challengeId/leaderboard` — the answer gains
  `sharing_count`, also when `available` is false, and each row `name` and
  `avatar_url`, by the rule of the space's chat (`fullNamesFor`: a first name; in
  a space open to all of the coach's clients that coach reads full names and is
  read by the full name; null when no name is saved).
- `sharing_count` is how many people share their progress, of those the caller
  may see: nobody in a block with the caller, and only who takes part now. It is
  the length of the board. A person who does not share is told this number and
  never a row or a name.
- Who takes part now is one rule, `challenges/community-challenge-people.ts`,
  with and without the header: whoever may enter the challenge's space and has
  not left it. Off the board and not counted are people who left the space, whom
  the coach took out of it, whose package for it ended, who are banned, who have
  another coach now (but in a public space), and closed accounts. An archived
  space keeps the people it had at the archive (in a package space: who still
  had a package then). Whoever joined can always stop sharing
  (`PUT .../leaderboard-opt-in` with `opted_in: false`), also when the space is
  closed to them.
- `GET /me/leaderboard` (`src/leaderboard/README.md`) takes the same header.

## How a challenge begins and ends (CHALLENGE-LIFE-BE)

A challenge opens at `starts_at` (at once without one) and is over at `ends_at`,
or when the coach ends it: `POST /community/challenges/:challengeId/end`, for the
community's coach and the platform owner, as change and archive. A second tap
answers the same. It then reads
`status: "completed"` and stays on the list with everyone's result.
`challenges/community-challenges.scheduler.ts` writes the end down once a minute;
the clock counts before that (`challenges/community-challenge-life.ts`). With
`FEATURE_COMMUNITY_CHALLENGES` off nothing changes state.

Refusals a phone tells apart by `code`:

- 409 `community.challenge.ended` — joining or changing one that is over; a log
  more than 24 hours after the end (until then a session saved without signal
  still lands). Who had joined still gets their own row from `join`.
- 409 `community.challenge.not_started` — a log, or the end, before the first day.
- 409 `community.challenge.unit_fixed` — another `unit` or `metric_key`, or none
  (`null`), once somebody has joined. The goal, the title and the days stay free
  to change.
- 400 `community.challenge.invalid_window` — also a last day moved into the past.

A log never lowers a total. The person's own correction does, while the
challenge runs (after the end 409 `community.challenge.ended`):
`PUT /community/challenges/:challengeId/progress` with `correct: true` beside
`progress_value`. Below the goal the finish goes too, and the board follows. A
challenge says `can_correct_total` under the header `x-client-challenge-view: 2`;
a phone sends `correct` only then, because an older server refuses the key.

A goal lowered to a total somebody has finishes them at once, with the one
message for reaching it.

With the header `x-client-challenge-view: 2` the community's coach, and nobody
else, also reads:

- `joined_count`, `finished_count` and `can_join_count` on each challenge. All
  three leave out the coach and a co-coach and count who takes part now or may
  (`challenges/community-challenge-people.ts`), the same people as the board.
  Nothing says who has not joined or fell short.
- the board of a challenge without sharing: `available: true`,
  `opted_in: false`, only people who said yes.

A client who left this community's coach and came back is asked again: their yes
to a board counts from the day the coach took them on (`User.coach_joined_at`).
For who has another coach now, a yes stays as it was, and in a public space it
always does: there changing coach is not leaving.

With and without the header: `rank` is the place on the whole board and runs on
from page to page. Equal totals stand in the order in which they were reached:
`last_logged_at` moves when the total goes up (it is kept with two decimals), so
saving the same or a lower number again moves nobody.

`GET /community/cohorts` and `GET /community/cohorts/:cohortId` say, without a
header, when a space runs (`starts_at`, `ends_at`, null when not set) and how
loud it is for the caller now: `notify_mode` is `all`, `mute_low` or `mute_all`,
the `effective_mode` of `GET /community/cohorts/:cohortId/notifications`.

## The events list (EVENTS-PAGE-BE)

`GET /community/workspaces/:workspaceId/events?limit&before&cohort_id&state`:
the events still to come and those that began less than two hours ago, the
earliest first, then the past ones, the newest first (by `starts_at` alone,
whatever `ends_at` says). `next_before` is the place the next page begins at,
null on the last page; send it back unread as `before`. It keeps the moment that
parted the two on the first page, so an event that begins while somebody scrolls
comes once. A page can be shorter than `limit`, or empty,
because of a block or a client who left: only `next_before: null` is the end. A
`before` this list never gave is `400 community.event.invalid_before`.

## Safety (Apple App Review 1.2, user-generated content)

Apple requires, for apps with UGC: a filter for objectionable material before
it is posted, a way to report content with timely action, a way to block
abusive users, and published contact information. This section is the map of
where each lives. Code: `src/community/safety/` and
`src/community/moderation/`.

### 1. Content filter (pre-publication)

- `safety/community-content-filter.ts` — deterministic, dependency-free word
  list (slurs, sexually explicit terms, threats, self-harm encouragement).
  Normalises case, accents, common character substitutions (`0->o`, `@->a`,
  ...), repeated letters and separators between single letters, and matches on
  word boundaries so ordinary words containing a term are not blocked. Terms
  are stored ROT13-encoded so the source does not carry slurs in plain text.
- `CommunitySafetyService.screenText(...)` runs BEFORE the write on: post
  create + edit (title and body), post comments, cohort messages (send +
  edit), challenge comments, wins, the community's name. It is the word list and Roman's crisis
  check together, so no surface can have one without the other (#200-S1 op 1).
  A direct message has the word list alone: no crisis check, field or alert.
  A text the crisis check marks emergency or self_harm, in any field, gives
  the poster's own write answer (or its 422) `crisis_flag: true`, and a
  client's text sends one critical `community_text_safety` alert to each person
  who leads that place and to the client's own coach (`alertLeaders`, owner
  #DYN-E66): once per send or edit, never for a resend or an edit of a text that
  matched before, at most once in 24 hours for each reader and writer
  (`CoachAlertsService.oncePerDay`), and not when the photo check told somebody
  about the same send. Who leads a place: the community's owner, and the active
  coach or assistant members whose account is a coach's, of that space, or of
  every space that is not public for the Hall and a win
  (`space-safety-alerts.ts`, for the photo's alert too). Never the writer,
  nobody in a block with them but their own coach, and nobody at TGP. The alert
  names the place only: no word of the text and not which danger.
  The field is never in a row, list, realtime event or push to anyone else.
  COMMUNITY_CRISIS_CHECK_ENABLED: unset = on, only `false` turns it off.
- Rejection: HTTP **422** `{ error: 'content_rejected', code:
'community.content.rejected', message }`. Nothing is written. The app shows
  the message and keeps the draft.
- Also on member wins (`POST /community/wins`, title and description) and on the
  title of a message.
- Also on the names a coach gives (COMMUNITY-GUARDS-BE): a space's name and
  description, a challenge's title, description, unit and metric key, on
  create and on edit (the community's name: above). A coach's own text alerts
  nobody.
- The text is matched as a person sees it: a form that Unicode equates with a
  letter (full width, circled, bold; NFKC) counts as that letter, and
  characters without a width count as nothing. Ordinary words of a kitchen, a
  gym and a body must pass: `test/community/safety/ordinary-words.ts`; a new
  term is held against it.
- An event's title, description and recap and a lesson's title and body, which
  only a coach writes, are not part of this yet: neither checked nor cleaned.
- Each of the texts above is stored without the characters without a width
  inside its words (`withoutHiddenInWords`, in the DTO, before the length is
  checked); all else stays as typed. They stay where they mean
  something: in an emoji made of several, and beside the letters of any script
  but Latin, Greek and Cyrillic (Arabic, Persian and the Indian scripts need
  them). The places of a message's mentions move with the text.
- Limits: a word list is not a classifier. Misses are handled by Report ->
  queue -> hide/warn/ban below. **Voice notes cannot be content-filtered**:
  they are audio and TGP does not transcribe them, so no automated check runs
  on what is said. Their safety controls are report (every voice note has
  Report in the app), the moderation queue (the coach and the TGP team listen
  to the reported note through a short-lived link and Hide / Warn / Ban /
  Dismiss it, within the same 24-hour commitment), two-way block, and author
  delete. Voice notes are offered in community spaces only: a DM voice note
  is refused with `400 community.voice.dm_not_supported` (DM threads are keyed
  by the member pair, so a DM voice note could never reach its recipient).

### 2. Report -> review -> action

- `POST /community/moderation/reports` `{ target_type, target_id, reason,
notes? }` — `target_type` is `post | comment | message | voice_note | win`;
  any member who can see the target (DM rows: only the two participants;
  voice notes: members of the note's cohort or space; wins: the author's
  teammates in the same coach's circle); reasons are the codes in `COMMUNITY_REPORT_REASONS`
  (harassment, hate, sexual, violence, self_harm, spam, misinformation, other).
  Throttled (`COMMUNITY_REPORTS_PER_5MIN`).
- `GET /community/moderation/flagged` — coach/owner review queue across every
  workspace the coach owns (platform owner: all), open items only, oldest
  first, enriched with content, author and cohort, plus `respond_by`
  (`created_at` + 24 hours, the published commitment) and `overdue`. Voice
  notes carry `media: { kind: 'voice_note', url, duration_ms, mime_type }`
  with a 15-minute signed playback link and `content` "Voice note, m:ss".
  Removed targets show "Removed" with `removed: true` and no media.
- `GET /community/workspaces/:id/moderation/items` — per-workspace queue
  (existing).
- `PATCH /community/moderation/items/:id` `{ action, notes? }` — coach of that
  workspace or platform owner only:
  - `hide` — soft-deletes the target; it disappears for everyone (posts and
    messages: `deleted_at`; voice notes: `soft_deleted_at`, and no playback
    link is signed again; wins: `hidden_at`).
  - `warn` — records the action and sends the author a community notification;
    access is kept.
  - `ban` — removes the author's access to the workspace (every membership ->
    `removed`, so the access service no longer admits them to the Hall,
    cohorts, DMs, voice or challenges) AND hides the target. The workspace
    coach and platform owners can never be banned
    (`403 community.moderation.cannot_ban_coach` with a message); the check
    runs before any write. Members whose membership role is coach or
    assistant are members, not the space owner, and can be banned by the
    workspace coach. A win author with no membership row gets a `removed`
    membership in the default cohort, so the first-touch bootstrap cannot
    admit them and their wins leave the feed.
  - `dismiss` — closes the item with no enforcement.
- Moderation and block routes deliberately do NOT carry the write kill
  switches: members must be able to report and block during a content freeze.

### 3. Blocking

- Reuses the existing `UserBlock` table (one block list per user, the same
  list coach-client messaging already honours).
- `GET /community/blocks`, `POST /community/blocks { user_id }` (idempotent),
  `DELETE /community/blocks/:userId`. `user_id` is a user id, or the caller's
  own key of a row of `GET /me/leaderboard` (`src/leaderboard/README.md`); the
  answer names the one that was sent, and any other key is a 404 like an unknown
  id.
- A block made from the board is listed under the name the board showed, with the
  key of the row as its `user_id` (`blockedId` in `GET /users/blocks`); the
  `DELETE` route of each list takes back what the list gave. One row for a pair:
  a block by a user id stays as it is when the same person is blocked from the
  board, and the other way round it is listed by the user id from then on. All
  of it is in `src/messaging/user-block.ts`; what a block does never asks how it
  was made.
- A block is **two-way** (owner-approved copy: "If you block someone, they can
  no longer see your posts or message you, and they are not told"). The
  blocker no longer sees anything the blocked user authored, and the blocked
  user no longer sees anything the blocker authored, on every member-facing
  read surface: Hall posts, post comments and replies, cohort messages (list
  and by id), DMs, challenge comments and leaderboard rows, voice notes (list
  and by id), the cohort roster, the leaderboard, wins, search, the
  Today card (pinned post, event, challenge), reaction counts, and
  coach-authored lessons, events and challenges (a coach can block a member,
  and coach messaging blocks share the `UserBlock` row in either direction).
  Single reads by id answer 404 with the same body as "does not exist".
- Interactions that target the other side are refused the same way (404):
  comment on their post, react to their content, RSVP to their event, join or
  comment on their challenge. DMs are closed in **both** directions on
  open/read/send and the thread disappears from both DM lists. The blocker
  gets `403 community.dm.blocked_by_you` ("You blocked this member. To message
  them again, unblock them in Community safety."); the blocked person gets the
  same `404 community.dm.not_found` body as a member who is not there, so the
  block is not disclosed. No community push can cross a block (reply
  pushes need a visible post; event reminders skip blocked recipients).
- Coach/owner moderation surfaces stay complete so reports can be actioned:
  moderation queue, flagged list, coach inbox, AI triage, the coach roster
  view. Unblocking restores both directions at once (one row).
- Realtime pings carry ids only (never bodies); the app always refetches
  content through the filtered REST routes above.
- DM rows are addressable only by their two participants on the reaction and
  report routes (a third member gets 404).
- Guard rails: no self-block; only users who share a community workspace can
  be blocked (others get 404, so the endpoint does not reveal accounts); a
  current client cannot block their own coach in the coach's community, and
  nor can a member who is not a student
  (`403 community.block.workspace_coach`) — they report the coach to the
  platform contact instead. A former client can block their old coach (owner
  203-D51; a student whose coach is no longer that coach, the relation of
  `app.community_dm_former_client`), and the block closes the DM thread they
  kept with that coach both ways. Every refusal carries a stable `code` and a human
  `message` with the next step (`community.block.self`,
  `community.block.not_found`, `community.block.workspace_coach`,
  `community.dm.blocked_by_you`).
- Client privacy: other members see first names (roster, posts, comments,
  block list, wins, a challenge's leaderboard). In a space open to all of the
  coach's clients (`visibility: 'clients'`), and in that coach's Hall posts and
  wins, the coach reads full names and is read by the full name; a client reads
  another client's first name, or the full name of one who said yes for this
  coach (`fullNamesFor`: the one rule). The answer is `full_name_choice` on
  `GET /community/me`, set by `PUT /community/me/full-name { show, mark }`
  (`full-name-choice.ts`): off for everybody, ended by every change of coach
  (20270502015850) and then asked again. `mark` comes with the question and says
  which coach it was about; 404 `community.full_name.nothing_to_choose` with
  another coach by then, where no space is open to all of the coach's clients or
  no full name is stored. Names are read, not copied, so what was written earlier
  follows the answer. The workout leaderboard has names of its own
  (`src/leaderboard/README.md`).
  A message's words hold "@" and the first name where they name a person, also
  when the sender picked a full name (`inFirstNames`); each reader is given them
  with the name they may see (`inReadersNames`); `mentions[].name` is
  the name as this reader may see it now.
  Emails, membership status and join dates stay on coach/owner surfaces.
- List pagination cursors are computed from the unfiltered page, so a page may
  hold fewer rows than `limit` when blocked authors are dropped.
- `GET /community/cohorts/:cohortId/messages` and `GET /community/messages/:id`
  answer, on each message, `reactions` (`[{ emoji, count, reacted_by_me }]`,
  the shape a reaction tap answers), `reply_count` and `last_reply_at` (null
  without replies). Both numbers follow the count rule
  (`src/common/count-rule.ts`, `messages/community-message-extras.ts`): nothing
  by a person in a block with the reader either way, banned from the community
  or gone from it adds to a number or a time, so the page and the tap agree. A
  deleted or removed message reads `[]`, `0` and `null`, a deleted or removed
  reply is not counted, and a reply has no replies of its own. The answers of a
  send, an edit and a delete do not carry the three keys, nor does a public
  space's row read by the poster's own coach from outside that space.
- The coach pins one message on top of a space:
  `PUT /community/cohorts/:cohortId/pin { message_id }` (a live first message of
  that space, never a reply; it replaces the pin of before) and
  `DELETE .../pin`; both answer `{ pinned }`. `POST .../messages` takes
  `title` (one line, 2 to 160 characters) and `pin: true`, written with the
  message or not at all. A title and a pin are the space's coach's alone: 403
  `community.message.coach_only`. Each message answers its `title` (null when
  none), and the first page of `GET .../messages` (no `before`) and
  `GET /community/cohorts/:cohortId` answer `pinned`:
  `{ message_id, title, excerpt, kind, pinned_at }`, or null when nothing is
  pinned or the reader may not see its author (a block, a ban, a departure).
  Behind a public space's link (`GET /public/spaces/:token` and the page
  `/s/:token`) the pinned post stands first, however old it is, when it is a
  text post of the coach; the others follow, newest first, 20 in all. A
  message that is deleted or removed takes its pin with it in the same
  transaction, whoever hides it (`community_pin_follows_message`, migration
  20270502015300). A pin rings nobody.
- `GET /community/me/threads?workspace_id&before&limit` lists the threads a
  person is in, the newest reply first: they wrote its first message and it has
  a reply, or answered in it, or follow it; never one they left. That rule is
  Activity's (`threads/community-thread-rule.ts`, both start from it). Each row
  holds the first message (author, kind, title, excerpt), `reply_count`,
  `last_reply_at`, `last_reply_author`, `new_count` (0 to 99), `first_new_id`
  and `muted`; `new_threads` says how many threads have something new, without
  muted ones and those in a space on Mute all. Names, blocks, bans and
  departures as in Activity and the chat.
- `GET /community/messages/:id/replies?after&limit` is one thread: `root` and
  `replies`, oldest first, each the row the chat shows (`chatRows`). A reply's
  id opens its thread. `root` is null when the first message is deleted, removed
  or by someone the reader may not see; with no reply left either it is 404.
- `POST /community/messages/:id/replies/read { message_id }` moves the person's
  line in the thread (`community_thread_reads`, migration 20270502015400), never
  back; Activity counts those replies as read too. A reply is new when it is
  later than that line, and with no line yet when it is later than the person's
  line in the space; so the first line in a thread goes on to the newest reply
  the line in the space covers, before the first unread one that was sent to the
  thread alone. Joining a space again, also by a link after the coach's removal,
  moves the lines of its threads to that moment, as it moves the space's.
- "Also send to Everyone": a reply (text, photo, voice note) takes
  `also_to_space`, only with `parent_message_id` (400). False keeps it in its
  thread (`community_messages.in_space`): the row says `also_to_space: false`,
  `GET .../messages?view=channel` leaves it out while the thread's first message
  shows (once that is deleted, removed or hidden from the reader, the reply
  stands there, or no page would lead to it), the space's unread number does not
  count it, reading the space does not read it, and it rings the person
  replied to and the people it names, not the space. Left out, a reply is what it
  was: in the chat, in every number. Without `view` the page holds every reply.
- The quote on a reply (`parent`) holds the `title` of the message it answers.

### 4. Published contact

- `GET /community/safety` — `contact_email` (the repo's one `SUPPORT_EMAIL`
  constant from `src/public-pages/trust-pages.html.ts`, OR-109-1; no env
  override),
  community guidelines (`COMMUNITY_GUIDELINES`), the report reasons and the
  response commitment (`COMMUNITY_RESPONSE_COMMITMENT`). The app's community
  safety screen renders this.
- The guidelines and the commitment are owner-approved copy (2026-10-01 09:07
  PDT); change them only with a new owner approval. Served text:

  Community guidelines:
  1. Be respectful. No harassment, bullying, hate speech or threats.
  2. No sexual or explicit content.
  3. No spam, advertising or scams.
  4. Share training experience, not medical advice. This is a personal-training community.
  5. Keep private things private. Do not share anyone else's personal or health information.
  6. Report anything that breaks these rules. Reports go to your coach and to the team.
  7. This space is not for emergencies. If you are in danger, call 911. If you are struggling emotionally, call or text 988.

  Response commitment: Reports are reviewed within 24 hours, every day, by your coach and The Growth Project team. Content that breaks these guidelines is removed, and people who break them repeatedly lose access. If you block someone, they can no longer see your posts or message you, and they are not told.

### 5. Member wins (More > Community)

`GET /community/feed`, `POST /community/wins`, `DELETE /community/wins/:id`
(`community-wins.policy.ts`). A win is shown to the author's teammates only
inside a moderated space: the coach's circle, when the coach runs a community
workspace (whose queue receives reports on the win). With no coach or no
workspace, a member sees only their own wins; there is no cross-tenant public
feed (`visibility: 'public'` is stored as `circle`). Content filter before the
write; Report (`target_type: 'win'`), Block (two-way) and author delete in the
app; Hide sets `hidden_at`; members removed from the workspace cannot post
(`403 community.win.removed_member`) and their wins leave the feed. Other
members appear by first name, the coach and a client who said yes by full name
(`fullNamesFor`).

### 6. Fix round 2 (#610: Sol BLOCK, AUD-OPUS-2)

- **Voice storage keys (A-610-1).** `POST .../voice-notes/upload-url` mints
  `<author>/<ms>-<nonce>-<mac>.<ext>` (`voice/voice-storage-key.ts`, HMAC over
  owner + time + nonce + ext; secret `VOICE_KEY_SIGNING_SECRET`, else derived
  from the service-role key). `create()` accepts only a key minted for the
  caller within 24h, checked after the same normalization the storage SDK and
  fetch apply, then confirms the uploaded object (`info()`: present, audio,
  within limits; stored size wins). Every signing call re-checks the key and
  binds it to the author's folder. Codes: `community.voice.storage_key_rejected`,
  `upload_missing`, `upload_mismatch`, `already_posted`, `storage_unavailable`.
- **Durable bans (B-610-2).** `community_workspace_bans` (`community-ban.ts`):
  checked by every access path, the `/me` bootstrap and the wins feed/post.
  Only an explicit re-add by the coach lifts it.
- **Safety wherever wins are (B-610-1).** Safety, report and review routes are
  `@CommunityAlwaysReachable` (wins do not depend on FEATURE_COMMUNITY_API),
  and block accepts a teammate from the wins circle with zero memberships.
- **Member notices (B-610-4).** Hide / Warn / Ban store a member-readable
  notice in the resolution transaction (`safety/community-moderation-notices.ts`,
  `GET /community/safety/notices`, `POST /community/safety/notices/:id/read`);
  push is a best-effort extra. The act response carries
  `member_notice: { stored, push: 'attempted' | 'not_sent' }`.
- **Erasure (B-610-3, B-610-5).** The author can always delete their own
  voice note (even after a ban); author delete, Hide and Ban erase the
  recording object; account deletion soft-deletes every voice note + search
  row and removes the `voice-notes/<uid>/` folder.
- **Wins RLS (A-610-2).** `20270211000000` migrates `public` wins to `circle`,
  drops the world-readable arm, respects `hidden_at`, tenancy, bans and blocks
  (`app.community_win_teammate_visible`), and a trigger stops non-moderators
  writing `hidden_at` / `user_id` / `coach_id` / `visibility`. Live proof:
  `test/community/rls/community-wins-rls.live.spec.ts` (CI job
  `community-live-tests`).

### Operational requirement (not code)

Reports land in the coach queue and are reviewed within 24 hours, every day
(the published commitment above). The moderation queue (Coach > Community >
Reports) is checked at least once every 24 hours, weekends included, from
partner go-live; content that breaks the guidelines is removed and repeat
offenders are removed from the community; a "Self-harm or suicide" report gets
same-day contact pointing the member to 911 or 988; if the moderator will be
unreachable for more than 24 hours, new community posts are paused or a backup
moderator is named first. This is an operator responsibility; nothing in this
module enforces a timer.

### Who the coach of a community is

The person whose id the community carries (`community_workspaces.coach_id`)
AND whose role may coach today: `COACH_ROLES` (coach, owner), read from the
database at every request. One answer for every route:
`CommunityAccessService.isWorkspaceCoach`; the same condition stands in the
queries that list spaces or people (`community-space-access.ts`, activity,
mentions, the DM thread kept with a former client) and beside the few places
that hold both rows already (`mayCoach`). A person without such a role is
answered as somebody from outside, with the codes that route already has. The
community, its spaces and all that was written stay, clients go on reading and
writing there, and when the role is given back everything is as before. Who
wrote a row, and who is reported, is the id alone (`byId`): a thread the coach
began keeps taking replies. The platform owner and team members have rules of
their own (`user.role === 'owner'`, a membership row), which do not change.

### Tests

- `test/community/safety/community-content-filter.spec.ts` — filter terms,
  normalisation and false-positive guards.
- `test/community/safety/community-safety-flow.spec.ts` — end-to-end against
  an in-memory Prisma: filter on every write surface, report -> flagged queue,
  hide / warn / ban, coach cannot be banned (and nothing is written), only the
  owning coach can act, block on every read surface and DMs both ways, block
  guard rails and refusal messages, DM report participants only, safety info,
  route metadata + feature-flag guard.
- `test/community/safety/community-block-two-way.spec.ts` — two-way block on
  every surface (both directions, bystanders unaffected, unblock restores),
  first-name privacy, reactions, Today, and a regression guard that
  enumerates every community GET route from Nest metadata and fails when one
  is neither block-filtered nor exempt with a written reason.
- `test/community/challenges/community-challenge-view.live.spec.ts` — the
  challenge answers with and without `x-client-challenge-view: 2`, the places
  over the pages, `sharing_count`, and the dates and notify mode of the spaces,
  on a real database (CI job `community-live-tests`).
- `test/community/challenges/community-challenges-life.live.spec.ts` — the end,
  the minute job, the late log, what may still change, the coach's three numbers
  and board, and a yes that ends when a client leaves the coach, on the same
  database.
- `test/community/safety/community-safety-copy.spec.ts` — pins the
  owner-approved guidelines, the 24-hour commitment, the report reasons and
  the default safety contact byte for byte.
