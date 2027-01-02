/**
 * The registry for member-content-access.spec.ts (KT-2 in KNOWN_TRAPS.md): every runtime function under src/
 * that reads a member-content table (MEMBER_CONTENT_MODELS in member-content-scan.ts), what it returns, and how
 * it applies the four rules:
 *   block     a block either way between the reader and the author (owner: blocked chats disappear from both
 *             lists: no row, no name, no unread, 0 in badges; unblock restores)
 *   ban       a ban from the community (community_workspace_bans; the whole community, owner ruling)
 *   removed   content a coach removed or hid, or its author deleted
 *   departed  an author no longer in this coach's community (moved to another coach, removed from it)
 *
 * Each rule says how it is applied, or starts with "n/a:" (the rule cannot reach this read, and why) or with
 * "GAP:" (a KNOWN GAP: the read misses the rule today; fixing it is a runtime change and is not done here).
 * Every GAP row names a behavior case (member-content-access.spec.ts) that runs the real reader and shows the
 * leak; when the runtime is fixed that case turns red with "KNOWN GAP fixed", so a stale GAP cannot stay.
 *
 * One row per function: Class.method, or the top-level function or const, as member-content-scan.ts names it; a
 * function that reads several models lists them all. A write that returns rows (create, update or upsert with a
 * select) is a write, not a read; the function is listed only when it also reads. A row whose models hold '*'
 * (ANY_MODEL) is a read the scan cannot tie to one table (a runtime key or table name); its content says which.
 * `callers` (LO-1185 B3, LS-1185R2 B1, LO-1185R2 B2 and C1): a reader whose rules live in its callers lists every
 * function that calls it: every repository reader (member-content-scan.ts passesRowsOn), a repository method that
 * wraps one (createKeyedCohortMessage, createVoiceNote, ...), and any other reader that hands its rows on
 * (MessagingService.listThread). A row with callers makes the scan treat its reader so (ScanOptions.passThrough);
 * a new caller is an unregistered read until it is checked and listed here.
 * Test-only file: nothing here changes runtime code.
 */

export type ReadKind =
  | 'shown' // returns member content or a trace of it (a row, a name, a count, a preview) to a person
  | 'ai' // feeds an AI prompt or AI memory
  | 'push' // decides or builds a push or a notice
  | 'check' // a lookup for a write, a permission or a job; returns no other member's words to anyone
  | 'own' // the member's own rows (export, erasure, their own item)
  | 'metric' // an aggregate number for admin or coach analytics, no words and no per-message trace
  | 'rule'; // a rule reader itself

export interface RegisteredReader {
  /** Repo-relative file. */
  file: string;
  /** Class.method, a top-level function or const, as member-content-scan.ts names it. */
  reader: string;
  models: string[];
  kind: ReadKind;
  content: string;
  block: string;
  ban: string;
  removed: string;
  departed: string;
  /** For a GAP: where it was found (an AUDIT link, or "this spec"). */
  found?: string;
  /** The behavior check in member-content-access.spec.ts that runs this reader, if any. */
  behavior?: string;
  /** Where else the rules of this reader are exercised today. */
  covered?: string;
  /** For a reader whose rules live in its callers: every function that calls it (Class.method), each checked. */
  callers?: string[];
}

const NA_CHECK = 'n/a: a lookup, not a read shown to anyone; the caller applies the rules';
const NA_OWN = "n/a: the member's own rows";
const NA_METRIC = 'n/a: an aggregate number (no words, no per-message trace)';
const NA_1TO1_BAN = 'n/a: a community ban does not reach the coaching one-to-one chat';
const WORDS_CLEARED =
  'MessageActionsService.delete clears body and voice_url, so no read returns the words';
const CURRENT_COACH = "coach_id: the thread of the client's current coach";
const PLACE = 'filterBlocked with the space as place';
const PLACE_BAN = `${PLACE} (app.community_author_unbanned)`;
const PLACE_GONE = `${PLACE} (app.community_author_stays)`;
const LEFT = 'authorsWhoLeft (community-space-access.ts)';
const BLOCK_1TO1 = 'inBlockWith (messaging/block-pair.ts): a chat in a block either way is closed';

const r = (
  file: string,
  reader: string,
  models: string[],
  kind: ReadKind,
  content: string,
  rules: { block: string; ban: string; removed: string; departed: string },
  extra: Pick<RegisteredReader, 'found' | 'behavior' | 'covered' | 'callers'> = {},
): RegisteredReader => ({ file: `src/${file}`, reader, models, kind, content, ...rules, ...extra });

const allNa = (why: string) => ({ block: why, ban: why, removed: why, departed: why });
const LS_B4 =
  'https://github.com/BradleyGleavePortfolio/growth-project-backend/pull/1185#issuecomment-6511964451 (LS-1185 B4)';
// MAIN-1185: main's count rule (src/common/count-rule.ts, COUNT-DELETED-BE and LS-1197 B1) repaired the GAP rows below
// that named DELETED_COUNTS ('GAP: a deleted message ... still', dropped with its last use), the coaching-chat block GAPs and the reaction ban and departure GAPs. Each row now says
// how the rule is applied; the behavior case of member-content-access.spec.ts asserts it holds in memory, and
// COUNT_LIVE runs the same readers live on the replayed migrations.
const COUNT_LIVE =
  'test/rls/count-deleted-be-rls.spec.ts (live: 2, then 1 under the rule, then 2 when undone)';
const MESSAGE_EXTRAS =
  'test/community/messages/community-message-extras.spec.ts, and live in test/rls/community-message-extras-rls.spec.ts';
const THREADS = 'test/rls/community-threads-rls.spec.ts (each rule in turn; SQL needs Postgres)';
const AUTHOR_LIVE =
  'test/ls-1197-blocked-senders.spec.ts (the author of each message, not only the thread client)';
const COUNTED_DELETED =
  'countedMessagesFor (common/count-rule.ts): deleted_at null on every message read, so a deleted message';

const ROWS: RegisteredReader[] = [
  // ── Account deletion, export, admin and analytics ────────────────────────────────────────────────
  r(
    'account-deletion/account-deletion.service.ts',
    'AccountDeletionService.finalizeUserDeletion',
    ['CommunityVoiceNote', 'CoachMessage'],
    'own',
    'the leaving member own voice notes, and the files of the photos others sent into their own coaching chat, to erase them; nothing is shown to anyone',
    allNa(NA_OWN),
  ),
  r(
    'account-deletion/account-deletion.storage.ts',
    'AccountDeletionStorageService.collect',
    ['CommunityVoiceNote', 'CoachMessage', 'CommunityMessage'],
    'own',
    'storage keys of the leaving member own rows, to erase them',
    allNa(NA_OWN),
  ),
  r(
    'account-deletion/others-notifications.ts',
    'eraseOldMessageNotices',
    ['CoachMessage'],
    'check',
    'erasure (ACCOUNT-DATA-BE): chat, sender id and time of the messages in chats the leaving member wrote in or coached, to tell whose old message notice to delete; no words are read and only a row count comes back',
    {
      block:
        'n/a: nothing is shown to anyone; a notice about the leaving member goes whether or not they are in a block',
      ban: NA_1TO1_BAN,
      removed:
        'n/a: a removed message counts on purpose: its notice still holds the name of its sender',
      departed:
        'n/a: a client who moved away counts on purpose: their old notices still hold the name',
    },
  ),
  r(
    'data-export/data-export.service.ts',
    'DataExportService._streamCoachMessages',
    ['CoachMessage'],
    'own',
    "the member's export of their own coaching chat",
    allNa(NA_OWN),
  ),
  r(
    'data-export/data-export.service.ts',
    'DataExportService._buildArchive',
    ['CommunityWin', 'CommunityPost', 'CommunityMessage', 'CommunityResponse'],
    'own',
    "the member's export: own wins, posts, messages and reactions, named to _streamAll",
    allNa(NA_OWN),
  ),
  r(
    'data-export/data-export.service.ts',
    'DataExportService._streamAll',
    ['*'],
    'own',
    "generic export reader: this.prisma[model].findMany with the member's own filter from _buildArchive",
    allNa(NA_OWN),
  ),
  r(
    'account-deletion/account-deletion.manifest.ts',
    'purgeOptionalUserTables',
    ['*'],
    'own',
    "erasure: DELETE or UPDATE of the leaving member's rows in a manifest table (Prisma.raw name)",
    allNa(NA_OWN),
  ),
  r(
    'account-deletion/account-deletion.manifest.ts',
    'executeErasureManifest',
    ['*'],
    'own',
    "erasure: child rows of the leaving member's parent rows (Prisma.raw names)",
    allNa(NA_OWN),
  ),
  r(
    'ai/ai-guardrails.service.ts',
    'AIGuardrailsService.validate',
    ['*'],
    'check',
    'tx[c.key]: tx is the macro targets of an AI reply here, not a database client',
    allNa('n/a: not a database read (tx is the macro-targets object)'),
  ),
  r(
    'users/account.service.ts',
    'AccountService.assembleExport',
    ['CommunityWin', 'CoachMessage'],
    'own',
    "the member's export of their own wins and chat",
    allNa(NA_OWN),
  ),
  r(
    'admin/admin.service.ts',
    'AdminService.getCoachDetail',
    ['CoachMessage'],
    'metric',
    'platform admin: message count for a coach',
    allNa(NA_METRIC),
  ),
  r(
    'admin/federation/federation.service.ts',
    'FederationService.unifiedClient',
    ['CoachMessage'],
    'metric',
    'platform admin: message count for a client',
    allNa(NA_METRIC),
  ),
  r(
    'admin/metrics.service.ts',
    'MetricsService.getOverview',
    ['CoachMessage'],
    'metric',
    'platform admin: message totals',
    allNa(NA_METRIC),
  ),
  r(
    'admin/reports/transformation-scorecard.service.ts',
    'TransformationScorecardService.messagesByUser',
    ['CoachMessage'],
    'metric',
    'admin report: messages per user',
    allNa(NA_METRIC),
  ),
  r(
    'coach/coach-effectiveness.service.ts',
    'CoachEffectivenessService.engagementComponent',
    ['CoachMessage'],
    'metric',
    'coach score: reply engagement',
    allNa(NA_METRIC),
  ),
  r(
    'sub-coach/sub-coach-analytics.service.ts',
    'SubCoachAnalyticsService.getEngagementScore',
    ['CoachMessage'],
    'metric',
    'sub-coach engagement score',
    allNa(NA_METRIC),
  ),
  r(
    'sub-coaches/sub-coach-analytics.service.ts',
    'SubCoachAnalyticsService.computeEngagement',
    ['CoachMessage'],
    'metric',
    'sub-coach engagement score',
    allNa(NA_METRIC),
  ),
  r(
    'coach/coach.service.ts',
    'CoachService.getDashboardSummary',
    ['Message'],
    'metric',
    'legacy Message unread count (nothing in src writes Message)',
    allNa('n/a: legacy table that no runtime code writes'),
  ),
  r(
    'checkout/plan-renewal/churned-clients.service.ts',
    'ChurnedClientsService.list',
    ['CoachMessage'],
    'metric',
    "plan-ended list: the coach side's last reach-out time",
    allNa("n/a: the coach side's own messages (a time, no words)"),
  ),
  r(
    'coach/first-week.ts',
    'firstWeekFacts',
    ['CoachMessage'],
    'metric',
    "roster, a client's first seven days: the day the coach's side last wrote by hand",
    allNa("n/a: the coach side's own messages (a day, no words)"),
  ),
  r(
    'coach/coach.service.ts',
    'CoachService.withRosterActivity',
    ['CoachMessage'],
    'shown',
    'Clients list: when each client last wrote to their coach (a time, no words)',
    {
      block:
        'countedMessagesFor(the signed-in coach): a message whose author is in a block with them either way gives no time',
      ban: NA_1TO1_BAN,
      removed:
        'countedMessagesFor: deleted_at null before the newest is chosen, so a deleted message gives no time',
      departed:
        "the list holds only this coach's clients (scopeClientsBy), and the time is taken only from the thread with the coach the client has now (coach_id of the message = coach_id of the client)",
    },
    {
      behavior: 'Clients list last message',
      covered:
        'test/coach-roster-activity.spec.ts (a later message to an earlier coach is not told)',
    },
  ),
  r(
    'v1/v1-coach.service.ts',
    'V1CoachService.listClients',
    ['CoachMessage'],
    'metric',
    "roster: the coach's own last reply time",
    allNa("n/a: the coach's own messages (a time, no words)"),
  ),
  // FR-1185R3 (LO-1185R3 B1 class: a relation filter is a read): the delivered broadcasts whose chat message was read.
  r(
    'broadcasts/broadcasts.service.ts',
    'BroadcastsService.statsFor',
    ['CoachMessage'],
    'metric',
    "broadcast stats: how many of the coach's own broadcast messages were read (a count per broadcast, `message: { read_at }` filter)",
    allNa("n/a: the coach's own broadcast messages (a read count, no words)"),
  ),
  r(
    'broadcasts/broadcasts.service.ts',
    'BroadcastsService.runStatsFor',
    ['CoachMessage'],
    'metric',
    "broadcast run stats: how many of the coach's own broadcast messages were read (a count per run, `message: { read_at }` filter)",
    allNa("n/a: the coach's own broadcast messages (a read count, no words)"),
  ),

  // ── Coaching one-to-one chat ─────────────────────────────────────────────────────────────────────
  r(
    'check-ins/check-ins.service.ts',
    'CheckInsService.packageAsks',
    ['CoachMessage'],
    'shown',
    "CHECKIN-KEPT-BE: the check-ins the coach's packages asked the client for: id, time and card, no words of the chat",
    {
      block:
        'notInBlockWith on the coach and authorReadableBy on the sender: in a block either way it is neither given nor answered',
      ban: NA_1TO1_BAN,
      removed: 'deleted_at null',
      departed: CURRENT_COACH,
    },
    { covered: 'test/rls/check-in-kept-rls.spec.ts' },
  ),
  r(
    'messaging/messaging.service.ts',
    'MessagingService.listThread',
    ['CoachMessage'],
    'shown',
    'the one-to-one thread page (and reply quotes)',
    {
      block:
        'readableThread (from listThreadForCoach/listThreadForClient): hiddenIdsFor; the other party in a block either way empties the page, a sub-coach in a block loses their rows inside the page query (FR-1205); tellClosed + serializeMessage(hiddenIdsFor)',
      ban: NA_1TO1_BAN,
      removed: WORDS_CLEARED,
      departed: 'assertClientOfCoach / requireClientCoachId: the current coach only',
    },
    { covered: 'test/messaging/messaging-block-closes-thread.spec.ts' },
  ),
  r(
    'messaging/messaging.service.ts',
    'MessagingService.unreadCountForClient',
    ['CoachMessage'],
    'shown',
    'client unread badge',
    {
      block: 'hiddenIdsFor: senders in a block either way count 0',
      ban: NA_1TO1_BAN,
      removed: 'deleted_at null',
      departed: CURRENT_COACH,
    },
  ),
  r(
    'messaging/messaging.service.ts',
    'MessagingService.unreadCountForCoach',
    ['CoachMessage'],
    'shown',
    'coach unread badge, per client',
    {
      block: 'blockSets: a closed chat counts 0 (closed_client_ids)',
      ban: NA_1TO1_BAN,
      removed: 'deleted_at null',
      departed: 'the coach roster',
    },
  ),
  // NEEDS-ANSWER-BE: the one rule of Needs you, the coach inbox, Done and the Coach Brief; no words are read.
  r(
    'messaging/unanswered.ts',
    'unansweredByClient',
    ['CoachMessage'],
    'shown',
    'who waits for an answer: how many messages, since when, the newest id',
    {
      block:
        'countedClients (common/count-rule.ts): a client in a block either way with the reader is left out; an answer by an author in a block with the reader answers nobody',
      ban: NA_1TO1_BAN,
      removed: 'deleted_at null on the messages that wait and on the answers',
      departed: "the reader's client set, and only the thread with User.coach_id of today",
    },
    { covered: 'test/rls/unanswered-rls.spec.ts' },
  ),
  r(
    'messaging/unanswered.ts',
    'UnansweredService.done',
    ['CoachMessage'],
    'check',
    'Done: the time of the client message the coach saw, saved on the thread',
    allNa(NA_CHECK),
  ),
  r(
    'messaging/messaging.service.ts',
    'MessagingService.insertThreadMessage',
    ['CoachMessage'],
    'check',
    'send path: idempotency lookup',
    allNa(NA_CHECK),
  ),
  r(
    'messaging/messaging.service.ts',
    'MessagingService.persistCoachMessage',
    ['CoachMessage'],
    'check',
    'send path: idempotency lookup',
    allNa(NA_CHECK),
  ),
  r(
    'messaging/messaging.service.ts',
    'MessagingService.earlierSend',
    ['CoachMessage'],
    'check',
    "send path: idempotency lookup; the sender's own earlier message in this chat, or 409",
    allNa(NA_CHECK),
    {
      covered:
        'test/messaging/time-offer.spec.ts (an offer: a block is asked before the key is looked up)',
    },
  ),
  r(
    'scheduling/time-offer.ts',
    'takeOffer',
    ['CoachMessage'],
    'check',
    "the client's booking of an offered time: the offer is read again under the lock; it returns no words, and every offer that does not hold is one answer, OFFER_UNAVAILABLE",
    {
      block:
        'notInBlockWith on sender and on coach: a block either way with the coach who offered, or with the head coach of the chat, takes the offer back',
      ban: NA_1TO1_BAN,
      removed:
        'deleted_at null; delete for everyone also removes the card, and marking it then fails',
      departed:
        'SchedulingSessionLifecycleService.requestSession: assertCanBrowseCoach, the current coach or the open delegation only',
    },
    {
      covered:
        'test/scheduling-time-offer-booking.spec.ts; test/scheduling-booking-concurrency.live.spec.ts (live)',
    },
  ),
  r(
    'messaging/messaging.service.ts',
    'MessagingService.readCutoff',
    ['CoachMessage'],
    'check',
    'mark-read cutoff',
    allNa(NA_CHECK),
  ),
  // FR-1185R5B (main d0982a09, b#1205 ACTUAL-AUTHOR-READS-BE): two block lookups on a saved AI text's chat source.
  r(
    'ai/coach/coach-ai.service.ts',
    'CoachAIService.quotesBlockedAuthor',
    ['CoachMessage'],
    'check',
    "an insight's quoted chat message: the authors of its thread up to the draft's time (sender_id only), handed to inBlockWith",
    allNa(
      `${NA_CHECK}: it selects sender_id only (no words); an author in a block either way with the reader returns the insight without content (test/ls-1205-stored-insight-author.spec.ts)`,
    ),
  ),
  r(
    'ai/gateway/ai-approval.service.ts',
    'AiApprovalService.blockedSourceDrafts',
    ['CoachMessage'],
    'check',
    "a saved draft's quoted chat message (provenance coach_messages): id and sender_id only, handed to inBlockWith",
    allNa(
      `${NA_CHECK}: it selects id and sender_id only (no words); a source in a block either way with the reader, or gone, withholds the draft (test/ls-1205-gateway-draft-author.spec.ts)`,
    ),
  ),
  r(
    'messaging/messaging-inbox.service.ts',
    'MessagingInboxService.inboxForCoach',
    ['CoachMessage'],
    'shown',
    'coach chat list: rows, previews, unread',
    {
      block: 'blockSets: a closed chat has no row, no preview, unread 0',
      ban: NA_1TO1_BAN,
      removed: 'deleted_at null',
      departed: 'the coach roster',
    },
    { covered: 'test/messaging/messaging-block-closes-thread.spec.ts' },
  ),
  r(
    'messaging/messaging-inbox.service.ts',
    'MessagingInboxService.inboxForClient',
    ['CoachMessage'],
    'shown',
    'client chat list: rows, previews, unread',
    {
      block: 'blockSets: senders in a block either way are left out',
      ban: NA_1TO1_BAN,
      removed: 'deleted_at null',
      departed: CURRENT_COACH,
    },
  ),
  r(
    'messaging/message-actions.service.ts',
    'MessageActionsService.listPins',
    ['CoachMessage'],
    'shown',
    'pinned messages of a thread',
    {
      block: 'hiddenIdsFor: a closed chat shows none',
      ban: NA_1TO1_BAN,
      removed: 'deleted_at null',
      departed: 'loadThread: the caller thread only',
    },
  ),
  r(
    'messaging/message-actions.service.ts',
    'MessageActionsService.loadInThread',
    ['CoachMessage'],
    'check',
    'edit, pin, delete target',
    allNa(NA_CHECK),
  ),
  r(
    'messaging/message-actions.service.ts',
    'MessageActionsService.pin',
    ['CoachMessage'],
    'check',
    'pin limit count',
    allNa(NA_CHECK),
  ),
  r(
    'messaging/block-pair.ts',
    'sharesChat',
    ['CoachMessage'],
    'check',
    'whether a message stands between two people, before one blocks the other; no message is returned',
    allNa(NA_CHECK),
  ),
  r(
    'messages-safety/messages-safety.service.ts',
    'MessagesSafetyService.reportMessage',
    ['CoachMessage', 'MessageReport'],
    'check',
    'report a message the reporter sees',
    allNa(NA_CHECK),
  ),
  r(
    'engagement/coach-welcome.service.ts',
    'CoachWelcomeService.deliver',
    ['CoachMessage'],
    'check',
    'welcome message idempotency',
    allNa(NA_CHECK),
  ),
  r(
    'v1/v1-coach.service.ts',
    'V1CoachService.listThreads',
    ['CoachMessage'],
    'shown',
    'v1 coach chat list: rows, previews, unread',
    {
      block: `${BLOCK_1TO1}: no row`,
      ban: NA_1TO1_BAN,
      removed: 'deleted_at null',
      departed: CURRENT_COACH,
    },
  ),
  r(
    'v1/v1-coach.service.ts',
    'V1CoachService.getThread',
    ['CoachMessage'],
    'shown',
    'v1 coach thread page and draft',
    {
      block: `${BLOCK_1TO1}: opens empty, no draft`,
      ban: NA_1TO1_BAN,
      removed: WORDS_CLEARED,
      departed: CURRENT_COACH,
    },
  ),
  r(
    'coach/command-center/command-center.service.ts',
    'CommandCenterService.getInbox',
    ['CoachMessage'],
    'shown',
    'Command Center inbox rows and previews',
    {
      block: `${BLOCK_1TO1}: the roster drops the client`,
      ban: NA_1TO1_BAN,
      removed: `${COUNTED_DELETED} adds nothing to unread_count or total_unread and makes no thread row (the newest message left is the preview)`,
      departed: 'the coach roster',
    },
    {
      covered: `test/command-center.service.spec.ts; ${COUNT_LIVE}; ${AUTHOR_LIVE}`,
      found: `${LS_B4} (GAP until main's COUNT-DELETED-BE)`,
      behavior: 'Command Center inbox unread',
    },
  ),
  r(
    'coach/command-center/command-center.service.ts',
    'CommandCenterService.getOverview',
    ['CoachMessage'],
    'shown',
    'Command Center unread tile and alerts',
    {
      block: `${BLOCK_1TO1}: counts 0`,
      ban: NA_1TO1_BAN,
      removed: `${COUNTED_DELETED} adds nothing to the unread tile`,
      departed: 'the coach roster',
    },
    {
      found: `${LS_B4} (GAP until main's COUNT-DELETED-BE)`,
      behavior: 'Command Center unread tile',
      covered: `${COUNT_LIVE}; the same response carries home.replies.received from contactRings (src/coach/command-center/coach-home-day.ts), whose own row now applies the block too (LO-1185R2 N2)`,
    },
  ),
  r(
    'coach/command-center/coach-home-day.ts',
    'contactRings',
    ['CoachMessage'],
    'shown',
    'Home Replies ring: messages received today',
    {
      block:
        'countedMessagesFor(coachId) on received and sent (an author in a block either way adds nothing), on the roster loadHomeDay ran through countedClients',
      ban: NA_1TO1_BAN,
      removed: 'deleted_at null (countedMessagesFor)',
      departed: 'the coach roster',
    },
    {
      found:
        "https://github.com/BradleyGleavePortfolio/growth-project-backend/pull/1141#issuecomment-6357443870 (C3; GAP until main's COUNT-DELETED-BE)",
      behavior: 'Home Replies ring',
      covered: `${COUNT_LIVE} (through loadHomeDay); test/coach-home-day.spec.ts`,
    },
  ),
  r(
    'coach/home/coach-home.service.ts',
    'CoachHomeService.countReview',
    ['CoachMessage'],
    'shown',
    'Home conversations to review today (a count)',
    {
      block:
        'countedThreadsOf (common/count-rule.ts): client and author notInBlockWith the coach, so a client in a block either way is not a conversation to review',
      ban: NA_1TO1_BAN,
      removed:
        'countedThreadsOf: deleted_at null, so a deleted message adds no conversation to review',
      departed: 'client.coach_id = this coach (countedThreadsOf)',
    },
    {
      found: `https://github.com/BradleyGleavePortfolio/growth-project-backend/pull/1141#issuecomment-6372223746 (counts, carried C3); ${LS_B4} (GAPs until main's COUNT-DELETED-BE)`,
      behavior: 'Home conversations to review',
      covered: COUNT_LIVE,
    },
  ),
  r(
    'notifications/notifications.service.ts',
    'NotificationsService.ringWaitingMessage',
    ['CoachMessage'],
    'push',
    'the one push for a message that came before the first push address of a client (MSG-TIME-BE): who wrote the newest unread one; no words are read, the lock screen line is fixed',
    {
      block:
        'the author and the coach go with the push (otherUserId, alsoUserId): heldPushDropReason drops it for a block either way with one of them',
      ban: NA_1TO1_BAN,
      removed: 'deleted_at null',
      departed: CURRENT_COACH,
    },
    { covered: 'test/rls/message-minutes-rls.spec.ts (live, each rule in turn)' },
  ),
  r(
    'notifications/digest.service.ts',
    'DigestService._buildCoachDigestData',
    ['CoachMessage'],
    'push',
    'coach digest email: unread messages count',
    {
      block:
        'countedThreadsOf (common/count-rule.ts): client and author notInBlockWith the coach, so a chat in a block either way adds nothing to the unread count',
      ban: NA_1TO1_BAN,
      removed:
        'countedThreadsOf: deleted_at null, so a deleted message adds nothing to the digest unread number',
      departed: 'client.coach_id = this coach (countedThreadsOf)',
    },
    {
      found: `this spec (static read of the query); ${LS_B4} (GAPs until main's COUNT-DELETED-BE)`,
      behavior: 'coach digest unread',
      covered: COUNT_LIVE,
    },
  ),
  r(
    'coach/brief/coach-brief.service.ts',
    'CoachBriefService.aggregateSoloContext',
    ['CoachMessage'],
    'ai',
    'Coach Brief: the clients who wait for an answer (messaging/unanswered.ts) and AI context',
    {
      block: `${BLOCK_1TO1}: no brief row, no words`,
      ban: NA_1TO1_BAN,
      removed: `${COUNTED_DELETED} is no waiting message and does not reach the brief or its AI context`,
      departed: 'the coach roster',
    },
    {
      covered: `test/coach-brief-moved-client.spec.ts; ${COUNT_LIVE}; ${AUTHOR_LIVE}`,
      found: `${LS_B4} (review asked; FR-1185; GAP until main's COUNT-DELETED-BE)`,
      behavior: 'Coach Brief unread threads',
    },
  ),
  r(
    'coach/brief/coach-brief.service.ts',
    'CoachBriefService.ownThreadPreviews',
    ['CoachMessage'],
    'shown',
    'stored brief: previews of unread messages',
    {
      block: `${BLOCK_1TO1}: a stored row is dropped`,
      ban: NA_1TO1_BAN,
      removed:
        'countedMessagesFor (common/count-rule.ts): deleted_at null in the lookup, so a stored "(voice message)" row drops once that message is deleted',
      departed: "n/a: owner 4b, a moved client's old thread stays with this coach",
    },
    {
      found: `${LS_B4} (review asked; FR-1185; GAP until main's COUNT-DELETED-BE)`,
      behavior: 'stored brief previews',
      covered: `${COUNT_LIVE}; ${AUTHOR_LIVE}`,
    },
  ),
  // MAIN-1185 (b#1185 main merge): main's PF-7-BE added HELD_SQL, `ds."last_failure_reason" IS NOT DISTINCT FROM ${...}`.
  // `IS NOT DISTINCT FROM` is SQL's NULL-safe compare, not a table; the scan's `FROM ${}` rule fails closed on it.
  r(
    'coach/brief/coach-brief.service.ts',
    'HELD_SQL',
    ['*'],
    'check',
    "a SQL predicate on dunning state (ds.last_failure_reason against COACH_ACCOUNT_HOLD_REASON), used in the brief's renewals count; it names no table",
    allNa(
      'n/a: not a table read (IS NOT DISTINCT FROM is a NULL-safe compare; the predicate reads dunning state, no member content)',
    ),
  ),
  r(
    'ai/client-ai-context.service.ts',
    'ClientAIContextService.buildFresh',
    ['CoachMessage', 'CommunityWin'],
    'ai',
    'client AI context: recent chat, own wins',
    {
      block: 'notInBlockWith: no chat in a block either way',
      ban: "n/a: the client's own wins and one-to-one chat",
      removed: WORDS_CLEARED,
      departed: CURRENT_COACH,
    },
  ),
  r(
    'ai/context/client-context.service.ts',
    'ClientContextService.build',
    ['CoachMessage'],
    'ai',
    'client AI context: recent chat',
    {
      block: 'notInBlockWith: no chat in a block either way',
      ban: NA_1TO1_BAN,
      removed: WORDS_CLEARED,
      departed: CURRENT_COACH,
    },
  ),
  r(
    'ai/gateway/private-context.service.ts',
    'PrivateContextService.loadClientContext',
    ['CoachMessage'],
    'ai',
    'AI gateway private context: last coach message',
    {
      block: 'notInBlockWith on the coach',
      ban: NA_1TO1_BAN,
      removed: WORDS_CLEARED,
      departed: "the subject's current coach",
    },
  ),
  r(
    'roman/context/roman-client-context.service.ts',
    'RomanClientContextService.build',
    ['CoachMessage', 'CommunityPost'],
    'ai',
    'Roman context: recent chat, own posts',
    {
      block: 'notInBlockWith on coach and sender',
      ban: "n/a: the client's own posts and one-to-one chat",
      removed: 'deleted_at null',
      departed: CURRENT_COACH,
    },
  ),
  r(
    'roman/memory/roman-timeline.reader.ts',
    'RomanTimelineReader.messages',
    ['CoachMessage'],
    'ai',
    'Roman memory timeline: chat',
    {
      block: 'notInBlockWith on coach and sender',
      ban: NA_1TO1_BAN,
      removed: 'deleted_at null',
      departed: CURRENT_COACH,
    },
  ),
  r(
    'roman/playbook/playbook-sources.ts',
    'PlaybookSourceCollector.collect',
    ['CoachMessage'],
    'ai',
    'Roman playbook: coach replies as examples',
    {
      block: 'notInBlockWith on the client',
      ban: NA_1TO1_BAN,
      removed: 'deleted_at null',
      departed: 'team coaches only',
    },
  ),
  r(
    'roman/tools/roman-extra-history.ts',
    'RomanExtraHistory.posts',
    ['CommunityPost'],
    'ai',
    "Roman tool: the caller's own posts",
    allNa(NA_OWN),
  ),

  // ── Community rule readers ────────────────────────────────────────────────────────────────────────
  r(
    'community/community-space-access.ts',
    'authorsWhoLeft',
    ['CommunityMessage', 'CommunityPost'],
    'rule',
    'the [space, author] pairs a reader must not see',
    allNa('n/a: this is the rule reader (block, ban, departure)'),
  ),
  r(
    'community/community-access.service.ts',
    'CommunityAccessService.findPost',
    ['CommunityPost'],
    'check',
    'post lookup for access checks',
    allNa(NA_CHECK),
  ),
  // MAIN-1185 (b#1185 main merge): main's PF-3-BE (b#1192, FR-1192) added the push's community lookup.
  r(
    'community/notifications/community-notifications.service.ts',
    'CommunityNotificationsService.workspaceOf',
    ['CommunityPost', 'CommunityMessage'],
    'check',
    'push: the community a pushed post or message lives in (workspace_id only), handed to the one send path',
    allNa(
      `${NA_CHECK}: it selects workspace_id only (no words, no author); the send path (NotificationsService.pushToUser, community scope) stops a push held across a block or a ban of either person, test/ls-1192-held-community-ban.spec.ts`,
    ),
  ),

  // ── Community space chat, replies, photos ────────────────────────────────────────────────────────
  r(
    'community/messages/community-messages.repository.ts',
    'CommunityMessagesRepository.listCohortMessages',
    ['CommunityMessage'],
    'shown',
    'space chat page',
    {
      block: `CommunityMessagesService.list: ${PLACE}`,
      ban: PLACE_BAN,
      removed: 'deleted_at null; a coach removal is a placeholder without words',
      departed: PLACE_GONE,
    },
    { behavior: 'space chat list' },
  ),
  r(
    'community/messages/community-messages.repository.ts',
    'CommunityMessagesRepository.findById',
    ['CommunityMessage'],
    'shown',
    'one space message (GET by id) and parent checks',
    {
      block: 'CommunityMessagesService.getOne: assertVisibleTo with the space',
      ban: 'assertVisibleTo (app.community_author_unbanned)',
      removed: 'getOne: a removed row answers 404 or a placeholder',
      departed: 'assertVisibleTo (app.community_author_stays)',
    },
    { behavior: 'space message by id' },
  ),
  r(
    'community/messages/community-messages.repository.ts',
    'CommunityMessagesRepository.listComments',
    ['CommunityMessage'],
    'shown',
    'post comments and challenge comments',
    {
      block: `CommunityPostsService.listComments / CommunityChallengesService.listComments: ${PLACE}`,
      ban: PLACE_BAN,
      removed: 'deleted_at null; a coach removal is a placeholder without words',
      departed: PLACE_GONE,
    },
    { behavior: 'post comments' },
  ),
  r(
    'community/messages/community-messages.repository.ts',
    'CommunityMessagesRepository.chatExtras',
    ['CommunityMessage'],
    'shown',
    'reply quotes and reply counts of a chat page',
    {
      block: `CommunityMessagesService.chatOf: ${PLACE}`,
      ban: PLACE_BAN,
      removed: 'deleted_at null',
      departed: PLACE_GONE,
    },
  ),
  // CHAT-REACTIONS-READ-BE: the reactions and the replies under each message of a page (messageExtras counts both).
  r(
    'community/messages/community-messages.repository.ts',
    'CommunityMessagesRepository.reactionsFor',
    ['CommunityResponse'],
    'shown',
    'reaction counts of the space messages on a page, and which are the reader\u2019s own',
    {
      block:
        'messageExtras: countedReactions (common/count-rule.ts), filterBlocked with the space as place, for each person once',
      ban: 'countedReactions: a reaction by a member banned from the community adds nothing',
      removed:
        'messageExtras asks only for live messages, so a deleted or removed one reads []; an unreact deletes the row',
      departed: 'countedReactions: a reaction by a member who moved to another coach adds nothing',
    },
    { covered: MESSAGE_EXTRAS },
  ),
  r(
    'community/messages/community-messages.repository.ts',
    'CommunityMessagesRepository.repliesTo',
    ['CommunityMessage'],
    'shown',
    'reply counts and the time of the last reply of the first messages on a page (no words, no name)',
    {
      block:
        'messageExtras: countedReactions (common/count-rule.ts), filterBlocked with the space as place, for each person once',
      ban: 'countedReactions: a reply by a member banned from the community adds no number and no time',
      removed:
        'deleted_at null, so a deleted or removed reply adds nothing; asked only for live first messages',
      departed:
        'countedReactions: a reply by a member who moved to another coach adds no number and no time',
    },
    { covered: MESSAGE_EXTRAS },
  ),
  // CHAT-PIN-BE: the message on top of a space, on the first page of its messages and on the space.
  r(
    'community/messages/community-space-pin.service.ts',
    'pinOf',
    ['CommunityMessage'],
    'shown',
    "the pinned message's title, a 120 character excerpt and its kind",
    {
      block: `CommunityMessagesService.list and CommunityService.getCohort: ${PLACE}`,
      ban: PLACE_BAN,
      removed:
        'deleted_at null: a deleted or removed message is no pin (and its pin row goes with it, 20270502015300)',
      departed: PLACE_GONE,
    },
    {
      covered:
        'test/community/messages/community-space-pin.spec.ts and test/rls/community-space-pins-rls.spec.ts (each rule in turn)',
    },
  ),
  r(
    'community/messages/community-space-pin.service.ts',
    'writePin',
    ['CommunityMessage'],
    'check',
    "the pin's own statement: is the message still a live first message of the space",
    allNa(NA_CHECK),
  ),
  r(
    'community/messages/community-space-pin.service.ts',
    'CommunitySpacePinService.pin',
    ['CommunityMessage'],
    'check',
    'whose message the coach pins (assertVisibleTo, then the write)',
    allNa(NA_CHECK),
  ),
  // COMMUNITY-MENTIONS-BE: whom each message on a page names, as the reader may see them now.
  r(
    'community/messages/community-message-mentions.ts',
    'mentionsFor',
    ['CommunityMessageMention'],
    'shown',
    'the people a message names (id, the name the chat shows and where its words name them) on every space message read and answer',
    {
      block:
        'SQL: app.users_in_block between the reader and the person named; the message itself by its read path',
      ban: 'SQL: app.community_can_access of the person named, now (a ban closes it)',
      removed:
        'live rows only: a deleted or coach-removed message answers no mentions (CommunityMessagesService.view)',
      departed:
        'SQL: app.community_can_access of the person named, now (moved away or removed), and not left the space (community_space_reads.left_at)',
    },
    { covered: 'test/rls/community-mentions-rls.spec.ts (SQL needs Postgres)' },
  ),
  r(
    'community/messages/community-messages.repository.ts',
    'CommunityMessagesRepository.imagesFor',
    ['CommunityMessageImage'],
    'shown',
    'photos of messages already on the page',
    {
      block: 'only for rows the list or getOne already filtered',
      ban: 'same',
      removed: 'imagesOf: only live (not deleted) image messages',
      departed: 'same',
    },
  ),
  r(
    'community/messages/community-messages.repository.ts',
    'CommunityMessagesRepository.voiceNotesFor',
    ['CommunityVoiceNote', 'CommunityVoiceNoteListen'],
    'shown',
    'voice rows and own listens of messages on the page',
    {
      block: 'only for rows the list already filtered',
      ban: 'same',
      removed: 'soft_deleted_at null',
      departed: 'same',
    },
  ),
  r(
    'community/messages/community-messages.repository.ts',
    'CommunityMessagesRepository.keyed',
    ['CommunityMessage'],
    'check',
    'send replay by idempotency key (own row)',
    allNa(NA_CHECK),
  ),
  r(
    'community/messages/community-messages.repository.ts',
    'CommunityMessagesRepository.removeByCoach',
    ['CommunityMessage'],
    'check',
    'coach removal write',
    allNa(NA_CHECK),
  ),
  r(
    'community/messages/community-messages.repository.ts',
    'CommunityMessagesRepository.softDeleteImage',
    ['CommunityMessageImage', 'CommunityMessage'],
    'check',
    'photo removal write (the message through removeByCoach)',
    allNa(NA_CHECK),
  ),
  // LO-1185R2 B2: repository methods that wrap a repository reader pass its rows on, so they list their callers too.
  r(
    'community/messages/community-messages.repository.ts',
    'CommunityMessagesRepository.createKeyedCohortMessage',
    ['CommunityMessage'],
    'check',
    'send under an Idempotency-Key: a replay returns the sender\u2019s own row (keyed)',
    allNa(NA_CHECK),
  ),
  r(
    'community/messages/community-messages.repository.ts',
    'CommunityMessagesRepository.createKeyedImageMessage',
    ['CommunityMessage'],
    'check',
    'photo send under an Idempotency-Key: a replay returns the sender\u2019s own row (keyed)',
    allNa(NA_CHECK),
  ),
  r(
    'community/messages/community-messages.repository.ts',
    'CommunityMessagesRepository.createKeyedComment',
    ['CommunityMessage'],
    'check',
    'post comment send under an Idempotency-Key: a replay returns the sender\u2019s own row (keyed; SEND-ONCE-SERVER)',
    allNa(NA_CHECK),
  ),
  r(
    'community/community.repository.ts',
    'CommunityRepository.countUnreadCohortMessages',
    ['CommunityMessage'],
    'shown',
    'community unread badge (getMe)',
    { block: LEFT, ban: LEFT, removed: 'deleted_at null', departed: LEFT },
  ),
  r(
    'community/community.repository.ts',
    'CommunityRepository.findTodayContent',
    ['CommunityPost'],
    'shown',
    'Today: the pinned post card',
    {
      block: 'CommunityService.getToday: hiddenFromViewer',
      ban: 'n/a: no runtime path pins a post (nothing in src sets pinned_at to a date), so the card is empty',
      removed: 'deleted_at null, visibility active',
      departed:
        'n/a: no runtime path pins a post (nothing in src sets pinned_at to a date), so the card is empty',
    },
  ),
  // COACH-SPACE-SETTINGS-BE: GET /community/me first_run (the coach's welcome card): a yes or no from his own rows.
  r(
    'community/community.repository.ts',
    'CommunityRepository.coachFirstRun',
    ['CommunityMessage', 'CommunityPost'],
    'own',
    "the coach's own first run (GET /community/me first_run, coach only): has he written any space message or post in his community; a yes or no, no words",
    {
      block:
        "n/a: it reads only the coach's own rows (sender_id or author_id is the caller) and returns a yes or no; no other person's content",
      ban: "n/a: only the coach's own rows, in the community he coaches",
      removed:
        'on purpose not filtered: a message or post he wrote and then deleted still ends his first run; only a yes or no is returned',
      departed:
        "n/a: only the coach's own rows; CommunityService.getMe asks it for the coach scope only",
    },
    {
      covered:
        'test/community/space-settings/coach-space-settings.spec.ts (first_run cases); test/rls/community-space-settings-rls.spec.ts (first_run on real rows)',
    },
  ),
  r(
    'community/space-reads/community-space-reads.service.ts',
    'spaceRows',
    ['CommunityMessage'],
    'shown',
    'per-space unread counts and last activity',
    {
      block: 'SQL: NOT EXISTS UserBlock either way',
      ban: 'SQL: app.community_author_unbanned',
      removed: 'SQL: deleted_at IS NULL',
      departed: 'SQL: app.community_author_stays',
    },
    { covered: 'test/rls/community-space-reads-rls.spec.ts (SQL needs Postgres)' },
  ),
  r(
    'community/space-reads/community-space-reads.service.ts',
    'CommunitySpaceReadsService.markRead',
    ['CommunityMessage'],
    'check',
    'mark a space read up to a message',
    allNa(NA_CHECK),
  ),
  r(
    'community/leave-mute/community-leave-mute.service.ts',
    'CommunityLeaveMuteService.threadRoot',
    ['CommunityMessage'],
    'check',
    'thread follow and mute target (assertVisibleTo with the space)',
    allNa(NA_CHECK),
  ),
  r(
    'community/leave-mute/community-leave-mute.service.ts',
    'CommunityLeaveMuteService.join',
    ['CommunityMessage'],
    'check',
    'join a thread',
    allNa(NA_CHECK),
  ),
  r(
    'community/leave-mute/community-leave-mute.service.ts',
    'CommunityLeaveMuteService.followAgain',
    ['CommunityMessage'],
    'check',
    'follow a thread again',
    allNa(NA_CHECK),
  ),
  // COMMUNITY-ACTIVITY-BE: the Activity feed's rows (replies in the person's threads, the coach's Announcements
  // posts) and its badge.
  r(
    'community/activity/community-activity.service.ts',
    'activityCtes',
    ['CommunityMessage', 'CommunityMessageMention'],
    'shown',
    'Activity rows (a one-line excerpt, the author, the space and the time) and the unread badge',
    {
      block:
        'SQL: app.users_in_block either way on the author and on the thread first message; then filterBlocked on the page (CommunityActivityService.list)',
      ban: 'SQL: app.community_author_unbanned on the author and the thread first message; the reader by app.community_can_access',
      removed: 'SQL: deleted_at IS NULL on the row and on the thread first message',
      departed: 'SQL: app.community_author_stays on the author and the thread first message',
    },
    { covered: 'test/rls/community-activity-rls.spec.ts (SQL needs Postgres)' },
  ),
  // THREADS-BE: the threads a person is in (Activity and the list of threads start from it), the list, and the page.
  r(
    'community/threads/community-thread-rule.ts',
    'myThreadsCte',
    ['CommunityMessage'],
    'shown',
    'the first message of each thread the person is in, for Activity and the list of threads',
    {
      block: 'SQL: app.users_in_block either way on the first message (authorShown)',
      ban: 'SQL: app.community_author_unbanned on the first message (authorShown)',
      removed: 'SQL: deleted_at IS NULL on the first message',
      departed: 'SQL: app.community_author_stays on the first message (authorShown)',
    },
    { covered: THREADS },
  ),
  r(
    'community/threads/community-threads.service.ts',
    'threadRows',
    ['CommunityMessage'],
    'shown',
    "a thread's first words, its author, how many replies it has, who wrote the last and when, and how many are new",
    {
      block:
        'SQL: authorShown on each reply author, once for each space; then filterBlocked on the page for both authors',
      ban: 'SQL: authorShown (app.community_author_unbanned); the reader by app.community_can_access (activitySpaces)',
      removed: 'SQL: deleted_at IS NULL on the replies and on the first message',
      departed: 'SQL: authorShown (app.community_author_stays)',
    },
    { covered: THREADS },
  ),
  r(
    'community/messages/community-messages.repository.ts',
    'CommunityMessagesRepository.channelIds',
    ['CommunityMessage'],
    'shown',
    'which rows a page of view=channel holds: ids only; listCohortMessages reads the rows by them',
    {
      block: `CommunityMessagesService.list: ${PLACE}`,
      ban: PLACE_BAN,
      removed:
        "deleted_at null, or a coach's removal of a message that stood in the space (its placeholder, as in the chat)",
      departed: PLACE_GONE,
    },
    { covered: THREADS },
  ),
  r(
    'community/messages/community-messages.repository.ts',
    'CommunityMessagesRepository.listReplies',
    ['CommunityMessage'],
    'shown',
    'the replies of one thread, in the rows of the chat',
    {
      block: `CommunityThreadsService.page: ${PLACE}`,
      ban: PLACE_BAN,
      removed:
        "deleted_at null, or a coach's removal, which the row shows as a placeholder without words, as in the chat",
      departed: PLACE_GONE,
    },
    { covered: THREADS },
  ),
  r(
    'community/threads/community-threads.service.ts',
    'CommunityThreadsService.markRead',
    ['CommunityMessage'],
    'check',
    "the time of the message a person read a thread up to (assertVisibleTo first); the answer is the person's own line",
    allNa(NA_CHECK),
  ),
  r(
    'community/ack/ack.repository.ts',
    'AckRepository.findById',
    ['CommunityMessage'],
    'check',
    'coach acknowledge target (AckService.authorize: assertVisibleTo with the space)',
    allNa(NA_CHECK),
  ),
  r(
    'community/ack/ack.repository.ts',
    'AckRepository.findSenderRole',
    ['CommunityMessage'],
    'check',
    'acknowledge: the sender role',
    allNa(NA_CHECK),
  ),
  r(
    'community/ack/ack.repository.ts',
    'AckRepository.stampAck',
    ['CommunityMessage'],
    'check',
    'acknowledge write',
    allNa(NA_CHECK),
  ),

  // ── Community posts, reactions, wins ─────────────────────────────────────────────────────────────
  r(
    'community/posts/community-posts.repository.ts',
    'CommunityPostsRepository.listByWorkspace',
    ['CommunityPost'],
    'shown',
    'Hall and space posts',
    {
      block: `CommunityPostsService.list: ${PLACE}`,
      ban: PLACE_BAN,
      removed: 'visibility active, deleted_at null; a coach removal is a placeholder',
      departed: PLACE_GONE,
    },
    { covered: 'test/community/safety/community-block-two-way.spec.ts' },
  ),
  r(
    'community/posts/community-posts.repository.ts',
    'CommunityPostsRepository.findById',
    ['CommunityPost'],
    'shown',
    'one post (GET by id) and comment targets',
    {
      block: 'findReadable / visiblePost: assertVisibleTo with the space',
      ban: 'assertVisibleTo (app.community_author_unbanned)',
      removed: 'deleted_at null',
      departed: 'assertVisibleTo (app.community_author_stays)',
    },
    { covered: 'test/community/safety/community-block-two-way.spec.ts' },
  ),
  r(
    'community/posts/community-posts.repository.ts',
    'CommunityPostsRepository.createKeyed',
    ['CommunityPost'],
    'check',
    'post send under an Idempotency-Key: a replay returns the sender\u2019s own row (keyed; SEND-ONCE-SERVER)',
    allNa(NA_CHECK),
  ),
  r(
    'community/posts/community-posts.repository.ts',
    'CommunityPostsRepository.removeByCoach',
    ['CommunityPost'],
    'check',
    'coach removal write',
    allNa(NA_CHECK),
  ),
  r(
    'community/reactions/community-reactions.repository.ts',
    'CommunityReactionsRepository.listForTargets',
    ['CommunityResponse'],
    'shown',
    'reaction counts on posts and comments',
    {
      block:
        'CommunityPostsService.viewExtras: countedReactions (common/count-rule.ts), filterBlocked with the item\u2019s place',
      ban: 'countedReactions: filterBlocked with the item\u2019s (community, space) place, so a reaction by a member banned from the community adds nothing',
      removed: 'n/a: an unreact deletes the row',
      departed:
        'countedReactions: filterBlocked with the item\u2019s place, so a reaction by a member who moved to another coach adds nothing',
    },
    {
      found:
        "https://github.com/BradleyGleavePortfolio/growth-project-backend/pull/1141#issuecomment-6357475780 (reactions noted as non-word, N); this spec (ban and departure GAPs until main's COUNT-DELETED-BE)",
      behavior: 'post reaction counts',
      covered: COUNT_LIVE,
    },
  ),
  r(
    'community/reactions/community-reactions.repository.ts',
    'CommunityReactionsRepository.listForTarget',
    ['CommunityResponse'],
    'shown',
    'reaction summary of one item (after react, unreact, GET)',
    {
      block:
        'CommunityReactionsService.visibleReactions: countedReactions (common/count-rule.ts), filterBlocked with the target\u2019s place',
      ban: 'countedReactions: filterBlocked with ResolvedTarget.place, so a banned member reaction adds nothing',
      removed: 'n/a: an unreact deletes the row',
      departed:
        'countedReactions: filterBlocked with ResolvedTarget.place, so a departed member reaction adds nothing; on a DM row its two people count while the DM is open (203-D12: resolveTarget asked assertDmOpen), filterBlocked with no place',
    },
    {
      found:
        "https://github.com/BradleyGleavePortfolio/growth-project-backend/pull/1141#issuecomment-6357475780 (reactions noted as non-word, N); this spec (ban and departure GAPs until main's COUNT-DELETED-BE)",
      behavior: 'one item reaction summary',
      covered: COUNT_LIVE,
    },
  ),
  r(
    'community/community.service.ts',
    'CommunityService.getFeed',
    ['CommunityWin'],
    'shown',
    'wins feed',
    {
      block: 'filterBlocked',
      ban: 'removedFromWorkspace (banned or removed members)',
      removed: 'hidden_at null',
      departed: 'coach_id: the current coach community',
    },
    { covered: 'test/community/safety/community-voice-wins-safety.spec.ts' },
  ),
  r(
    'community/community.service.ts',
    'CommunityService.deleteWin',
    ['CommunityWin'],
    'own',
    'delete a win (author or coach)',
    allNa(NA_CHECK),
  ),

  // ── Community direct messages ────────────────────────────────────────────────────────────────────
  r(
    'community/dms/community-dms.repository.ts',
    'CommunityDmsRepository.listThreadsForUser',
    ['CommunityMessage'],
    'shown',
    'DM thread list',
    {
      block: `CommunityDmsService.listThreads: filterBlocked with the community as place`,
      ban: 'same (app.community_author_unbanned)',
      removed: 'deleted_at null',
      departed:
        'same (app.community_author_stays), except the workspace coach’s thread with a former client who keeps it (203-D12, app.community_dm_former_client, which holds the ban and the stay itself: filterBlocked with no place, block only); before the page cut the coach’s list keeps only their current clients (clientsAmong) and those former clients (formerClientsIn), and such a former client’s list only the coach',
    },
    { behavior: 'DM thread list' },
  ),
  r(
    'community/dms/community-dms.repository.ts',
    'CommunityDmsRepository.listThread',
    ['CommunityMessage'],
    'shown',
    'one DM thread page',
    {
      block: 'assertDmOpen: assertDmAllowed (403 blocked_by_you / blocked_by_them)',
      ban: 'assertDmOpen: membershipInWorkspace (community_can_access) for both people, or for the client when the other is the workspace coach (isCoachWithClient), or the former client’s own ban (formerClientsIn: app.community_dm_former_client)',
      removed: 'deleted_at null',
      departed:
        'assertDmOpen: membershipInWorkspace for both people, or for the client of the workspace coach (isCoachWithClient: clientOf), or (203-D12) the workspace coach and a former client still in the community who already holds a thread with them (formerClientsIn: app.community_dm_former_client)',
    },
    { behavior: 'DM thread page' },
  ),
  r(
    'community/dms/community-dms.repository.ts',
    'CommunityDmsRepository.findById',
    ['CommunityMessage'],
    'check',
    'DM row lookup (callers run assertDmOpen)',
    allNa(NA_CHECK),
  ),
  r(
    'community/dms/community-dms.repository.ts',
    'CommunityDmsRepository.createKeyedDm',
    ['CommunityMessage'],
    'check',
    'DM send under an Idempotency-Key: a replay returns the sender\u2019s own row (keyed; SEND-ONCE-SERVER)',
    allNa(NA_CHECK),
  ),

  // ── Community voice notes ────────────────────────────────────────────────────────────────────────
  r(
    'community/voice/community-voice.repository.ts',
    'CommunityVoiceRepository.list',
    ['CommunityVoiceNote'],
    'shown',
    'voice notes of a space',
    {
      block: `CommunityVoiceService.list: ${PLACE}`,
      ban: PLACE_BAN,
      removed: 'soft_deleted_at null; a coach removal is a placeholder',
      departed: PLACE_GONE,
    },
    { covered: 'test/community/safety/community-block-two-way.spec.ts' },
  ),
  r(
    'community/voice/community-voice.repository.ts',
    'CommunityVoiceRepository.findById',
    ['CommunityVoiceNote'],
    'shown',
    'one voice note and its signed playback',
    {
      block: 'CommunityVoiceService.readableNote: assertVisibleTo with the space',
      ban: 'assertVisibleTo (app.community_author_unbanned)',
      removed: 'soft_deleted_at null',
      departed: 'assertVisibleTo (app.community_author_stays)',
    },
    { covered: 'test/community/safety/community-voice-wins-safety.spec.ts' },
  ),
  r(
    'community/voice/community-voice.repository.ts',
    'CommunityVoiceRepository.viewExtras',
    ['CommunityVoiceNoteListen', 'CommunityMessage'],
    'shown',
    "the viewer's own listens and parent ids of notes on the page",
    allNa('n/a: only for notes the list already filtered; the listens are the viewer\u2019s own'),
  ),
  r(
    'community/voice/community-voice.repository.ts',
    'CommunityVoiceRepository.findAllByAuthor',
    ['CommunityVoiceNote'],
    'own',
    "the author's own notes, for erasure",
    allNa(NA_OWN),
  ),
  r(
    'community/voice/community-voice.repository.ts',
    'CommunityVoiceRepository.findByStorageKey',
    ['CommunityVoiceNote'],
    'check',
    'storage callback lookup',
    allNa(NA_CHECK),
  ),
  r(
    'community/voice/community-voice.repository.ts',
    'CommunityVoiceRepository.createVoiceNote',
    ['CommunityVoiceNote'],
    'check',
    'voice note create: a racing create\u2019s row (findByStorageKey) comes back as a replay of the author\u2019s own note',
    allNa(NA_CHECK),
  ),
  r(
    'community/voice/community-voice.repository.ts',
    'CommunityVoiceRepository.findChatMessage',
    ['CommunityMessage'],
    'check',
    'the chat row of a voice note',
    allNa(NA_CHECK),
  ),

  // ── Community challenges ─────────────────────────────────────────────────────────────────────────
  r(
    'community/challenges/community-challenges.repository.ts',
    'CommunityChallengesRepository.listComments',
    ['CommunityMessage'],
    'shown',
    'challenge comments',
    {
      block: `CommunityChallengesService.listComments: filterBlocked with [workspace, space]`,
      ban: 'same (app.community_author_unbanned)',
      removed: 'deleted_at null; a coach removal is a placeholder',
      departed: 'same (app.community_author_stays)',
    },
  ),
  // LO-1185R3 B1: CommunityMessage is read by the consent filter (`user.community_messages_sent.some`: the participant's
  // own live opt-in sentinel in this community); it returns no message, and the people listed get the rules below.
  r(
    'community/challenges/community-challenges.repository.ts',
    'CommunityChallengesRepository.listParticipationsByProgress',
    ['CommunityChallengeParticipation', 'CommunityMessage'],
    'shown',
    "challenge leaderboard rows; CommunityMessage only as the EXISTS over each participant's own opt-in sentinel (consent, deleted_at null), no words returned",
    {
      block: 'CommunityChallengesService.getLeaderboard: filterBlocked with [workspace, space]',
      ban: 'same (app.community_author_unbanned)',
      removed: 'deleted_at null (the participation and the opt-in sentinel)',
      departed: 'same (app.community_author_stays), then CommunityChallengesRepository.takingPart',
    },
    {
      covered:
        'test/community/challenges/community-challenges.service.spec.ts; src/community/challenges/__tests__/pagination.repository.spec.ts',
    },
  ),
  // CHALLENGE-LIST-BE: the board above as a number and one place in it, by the same four rules, in one statement.
  r(
    'community/challenges/community-challenges.repository.ts',
    'CommunityChallengesRepository.sharers',
    ['CommunityChallengeParticipation', 'CommunityMessage'],
    'shown',
    'how many people share their progress on a challenge, and the place of one row; no person and no words',
    {
      block: 'SQL: app.users_in_block, either way',
      ban: 'SQL: takesPart (app.community_author_unbanned)',
      removed: "SQL: deleted_at IS NULL on each participant's own opt-in sentinel",
      departed:
        'SQL: takesPart (app.community_author_stays, and who left the space, was taken out of it or closed the account)',
    },
    { covered: 'test/community/challenges/community-challenge-view.live.spec.ts (Postgres)' },
  ),
  // CHALLENGE-LIFE-BE.
  r(
    'community/challenges/community-challenges.repository.ts',
    'CommunityChallengesRepository.crowds',
    ['CommunityChallengeParticipation'],
    'shown',
    "three numbers for the community's own coach: who joined, who finished, who may join; no person and no words",
    {
      block: NA_METRIC,
      ban: 'SQL: takesPart (app.community_author_unbanned)',
      removed: 'n/a: a participation has no removal',
      departed:
        'SQL: takesPart (who left the space or the coach, was taken out of it or closed the account)',
    },
    { covered: 'test/community/challenges/community-challenges-life.live.spec.ts (Postgres)' },
  ),
  r(
    'community/challenges/community-challenges.repository.ts',
    'CommunityChallengesRepository.lapsedYes',
    ['CommunityChallengeParticipation', 'CommunityMessage'],
    'check',
    'whose yes to a board is older than the day its coach took them back on: the board leaves them out',
    allNa(NA_CHECK),
  ),
  r(
    'community/challenges/community-challenges.repository.ts',
    'CommunityChallengesRepository.updateRunning',
    ['CommunityChallengeParticipation'],
    'check',
    'a change of what is counted: whether anybody has joined',
    allNa(NA_CHECK),
  ),
  r(
    'community/challenges/community-challenges.repository.ts',
    'CommunityChallengesRepository.createParticipation',
    ['CommunityChallengeParticipation'],
    'own',
    "the caller's own participation, just made",
    allNa(NA_OWN),
  ),
  r(
    'community/challenges/community-challenges.repository.ts',
    'CommunityChallengesRepository.participationsOf',
    ['CommunityChallengeParticipation'],
    'own',
    "the caller's own participations in a page of challenges",
    allNa(NA_OWN),
  ),
  r(
    'community/challenges/community-challenges.repository.ts',
    'CommunityChallengesRepository.optInsOf',
    ['CommunityMessage'],
    'own',
    "the caller's own opt-in rows in a page of challenges",
    allNa(NA_OWN),
  ),
  r(
    'community/challenges/community-challenges.repository.ts',
    'CommunityChallengesRepository.findCommentById',
    ['CommunityMessage'],
    'check',
    'report a challenge comment',
    allNa(NA_CHECK),
  ),
  r(
    'community/challenges/community-challenges.repository.ts',
    'CommunityChallengesRepository.createKeyedComment',
    ['CommunityMessage'],
    'check',
    'challenge comment send under an Idempotency-Key: a replay returns the sender\u2019s own row (keyed; SEND-ONCE-SERVER)',
    allNa(NA_CHECK),
  ),
  r(
    'community/challenges/community-challenges.repository.ts',
    'CommunityChallengesRepository.findParticipation',
    ['CommunityChallengeParticipation'],
    'own',
    "the caller's own participation",
    allNa(NA_OWN),
  ),
  r(
    'community/challenges/community-challenges.repository.ts',
    'CommunityChallengesRepository.findOptIn',
    ['CommunityMessage'],
    'check',
    'challenge opt-in row',
    allNa(NA_CHECK),
  ),
  r(
    'community/challenges/community-challenges.repository.ts',
    'CommunityChallengesRepository.setOptIn',
    ['CommunityMessage'],
    'check',
    'challenge opt-in write: skips when the member\u2019s own opt-in row exists (findOptIn)',
    allNa(NA_CHECK),
  ),
  r(
    'community/challenges/community-challenges.repository.ts',
    'CommunityChallengesRepository.clearOptIn',
    ['CommunityMessage'],
    'check',
    'challenge opt-in write',
    allNa(NA_CHECK),
  ),

  // ── Community search ─────────────────────────────────────────────────────────────────────────────
  r(
    'community/search/community-search.repository.ts',
    'CommunitySearchRepository.search',
    ['CommunitySearchEntry'],
    'shown',
    'search hits, including voice transcripts',
    {
      block: `CommunitySearchService.search: ${PLACE}`,
      ban: 'SQL: app.community_author_unbanned',
      removed: 'SQL: softDeletedAt IS NULL',
      departed: 'SQL: app.community_author_stays',
    },
    {
      covered:
        'src/community/search/__tests__/community-search.service.spec.ts; test/rls/ban-block-rule-rls.spec.ts (SQL needs Postgres)',
    },
  ),
  r(
    'community/search/community-search.repository.ts',
    'CommunitySearchRepository.upsertEntry',
    ['CommunitySearchEntry'],
    'check',
    'index write',
    allNa(NA_CHECK),
  ),
  // COMMUNITY-SEARCH-BE: the Search page's MESSAGES group (GET .../search?view=groups), a live query on space chat.
  r(
    'community/search/community-search.repository.ts',
    'spaceMessagesSql',
    ['CommunityMessage'],
    'shown',
    'Search page MESSAGES (view=groups): the matching words of space chat messages, with the author, the space and the time',
    {
      block:
        "SQL: NOT app.users_in_block(viewer, sender), either way (the viewer's own messages stay: a block needs two people)",
      ban: "SQL: app.community_author_unbanned, unless it is the viewer's own message",
      removed:
        "SQL: deleted_at IS NULL (a coach removal and the author's delete set it; a removal also clears the body); plan_context_type IS NULL (no post comment)",
      departed:
        "SQL: app.community_author_stays, unless it is the viewer's own message; the spaces are CommunitySearchRepository.readableSpaces (app.community_can_access, less spaces the viewer left)",
    },
    {
      covered:
        'test/rls/community-search-groups-rls.spec.ts (live: each rule opened and closed again); src/community/search/__tests__/community-search-groups.spec.ts',
    },
  ),
  r(
    'community/search/community-search.controller.ts',
    'findReindexSource',
    ['CommunityPost', 'CommunityVoiceNote'],
    'check',
    'reindex job: the stored target',
    allNa(NA_CHECK),
  ),

  // ── Public space link preview (COMMUNITY-PUBLIC-PREVIEW-BE, Style 1) ─────────────────────────────────────
  r(
    'community/public-spaces/community-public-preview.service.ts',
    'CommunityPublicPreviewService.find',
    ['CommunityMessage'],
    'shown',
    "a public space's link preview (GET /api/public/spaces/:token, GET /s/:token): the community coach's own top-level text posts, the latest 20, to anyone with the link, exactly as the coach typed them (#ALM-E80)",
    {
      block:
        "n/a: no sign-in; every caller, signed in or not, gets what a signed-out stranger gets, and the only author read is the community's coach (a client cannot block their own coach); CommunityPublicPreviewController.get is EXEMPT in community-block-two-way.spec.ts",
      ban: "n/a: the only author read is the community's coach (sender_id = the workspace's coach_id), who cannot be banned from his own community",
      removed:
        "deleted_at null and visibility 'active' (the author's delete and a coach removal both hide it)",
      departed:
        "n/a: the only author read is the community's coach, in his own public, active space (takesLink)",
    },
    {
      covered:
        "test/rls/community-public-preview-rls.spec.ts (live: only the coach's posts; no member's name, id, photo or words in the JSON or the page outside the coach's own text)",
    },
  ),
  r(
    'community/public-spaces/community-public-preview.service.ts',
    'CommunityPublicPreviewService.pinned',
    ['CommunityMessage'],
    'shown',
    'the post on top of the space, first on the same preview (PIN-PUBLIC-BE), by the same condition as the other posts (coachPosts); a pin on anything else is not read and not told',
    {
      block: "n/a: as in find, the only author read is the community's coach",
      ban: "n/a: as in find, the only author read is the community's coach",
      removed: "deleted_at null and visibility 'active'; the pin goes with its message too",
      departed: "n/a: as in find, the only author read is the community's coach",
    },
    {
      covered:
        "test/rls/community-space-pins-rls.spec.ts (live: deleted, hidden, a member's message, a photo)",
    },
  ),
  r(
    'community/public-spaces/community-public-preview.service.ts',
    'CommunityPublicPreviewService.counts',
    ['CommunityMessage', 'CommunityResponse'],
    'shown',
    "the preview's reply count and reaction counts by kind under each coach post: numbers only, never who and never words",
    {
      block:
        'n/a: the same numbers for every caller, signed in or not (no viewer is read), and they name no one; a signed-in viewer in a block with a replier sees the number a stranger sees',
      ban: 'SQL: app.community_author_unbanned on each reply and each reaction',
      removed:
        "replies: deleted_at null and visibility 'active'; reactions: an unreact deletes the row",
      departed: 'SQL: app.community_author_stays on each reply and each reaction',
    },
    {
      covered:
        'test/rls/community-public-preview-rls.spec.ts (live: a deleted reply and a banned member add nothing)',
    },
  ),

  // ── Community coach inbox and AI triage ──────────────────────────────────────────────────────────
  r(
    'community/inbox/community-coach-inbox.repository.ts',
    'CommunityCoachInboxRepository.unansweredMessages',
    ['CommunityMessage'],
    'shown',
    'coach community inbox and AI triage input: unanswered messages',
    {
      block: `${LEFT} with the coach as viewer`,
      ban: LEFT,
      removed: 'deleted_at null',
      departed: LEFT,
    },
    { covered: 'test/community/inbox/community-coach-inbox.repository.spec.ts' },
  ),
  r(
    'community/inbox/community-coach-inbox.repository.ts',
    'CommunityCoachInboxRepository.unansweredPosts',
    ['CommunityPost', 'CommunityMessage'],
    'shown',
    'coach community inbox and AI triage input: unanswered posts',
    {
      block: `${LEFT} with the coach as viewer`,
      ban: LEFT,
      removed: 'deleted_at null',
      departed: LEFT,
    },
    { covered: 'test/community/inbox/community-coach-inbox.repository.spec.ts' },
  ),

  // ── Community moderation ─────────────────────────────────────────────────────────────────────────
  r(
    'community/moderation/community-moderation.repository.ts',
    'CommunityModerationRepository.listForWorkspace',
    ['CommunityModerationAction'],
    'shown',
    "the community coach's and team's report queue",
    allNa(
      'n/a: the moderators\u2019 own queue (owner #168-18: safety reports keep reaching the coach; #174-3)',
    ),
  ),
  r(
    'community/moderation/community-moderation.repository.ts',
    'CommunityModerationRepository.listForRuleDReader',
    ['CommunityModerationAction', 'CommunityMessage', 'CommunityPost', 'CommunityVoiceNote'],
    'shown',
    "rule D readers' report queue (space owner, team, poster's own coach)",
    {
      block: 'SQL: NOT EXISTS UserBlock either way',
      ban: 'SQL: community_workspace_bans and app.community_author_unbanned',
      removed: 'listFlagged: a removed target shows no words',
      departed: 'SQL: rule D reach',
    },
    { covered: 'test/rls/community-rule-d-readers-rls.spec.ts' },
  ),
  r(
    'community/moderation/community-moderation.repository.ts',
    'CommunityModerationRepository.findById',
    ['CommunityModerationAction'],
    'check',
    'act on a report',
    allNa(NA_CHECK),
  ),
  r(
    'community/moderation/community-moderation.repository.ts',
    'CommunityModerationRepository.resolveIfUnchanged',
    ['CommunityModerationAction'],
    'check',
    'resolve write',
    allNa(NA_CHECK),
  ),
  r(
    'community/moderation/community-moderation.service.ts',
    'CommunityModerationService.listFlagged',
    [
      'CommunityModerationAction',
      'CommunityPost',
      'CommunityMessage',
      'CommunityVoiceNote',
      'CommunityMessageImage',
      'CommunityWin',
    ],
    'shown',
    'report queue enrichment: the reported words and media',
    {
      block: 'the queue rows come from listForWorkspace or listForRuleDReader',
      ban: 'same',
      removed: 'deleted_at / soft_deleted_at: a removed target shows no words',
      departed: 'same',
    },
  ),
  r(
    'community/moderation/community-moderation.service.ts',
    'CommunityModerationService.contentOwnerId',
    ['CommunityVoiceNote', 'CommunityWin'],
    'check',
    'the author of a reported item',
    allNa(NA_CHECK),
  ),
  r(
    'community/moderation/community-moderation.service.ts',
    'CommunityModerationService.hideTarget',
    ['CommunityMessageImage', 'CommunityVoiceNote'],
    'check',
    'hide write',
    allNa(NA_CHECK),
  ),
  r(
    'community/moderation/community-moderation.service.ts',
    'CommunityModerationService.resolveVoiceNoteTarget',
    ['CommunityVoiceNote'],
    'check',
    'report target lookup',
    allNa(NA_CHECK),
  ),
  r(
    'community/moderation/community-moderation.service.ts',
    'CommunityModerationService.resolveWinTarget',
    ['CommunityWin'],
    'check',
    'report target lookup',
    allNa(NA_CHECK),
  ),

  // ── Community space pushes ───────────────────────────────────────────────────────────────────────
  r(
    'community/space-push/community-space-push.service.ts',
    'CommunitySpacePushService.messageStored',
    ['CommunityMessage', 'CommunityMessageMention'],
    'push',
    'space push planning (the body is a fixed safe string; a mention names the sender as the person named sees them)',
    {
      block: 'readers(): no reader in a block either way',
      ban: 'rowsByAuthorsWhoStay and community_can_access',
      removed: 'deleted_at null',
      departed: 'rowsByAuthorsWhoStay',
    },
  ),
  r(
    'community/space-push/community-space-push.service.ts',
    'CommunitySpacePushService.allowance',
    ['CommunityMessage'],
    'push',
    "space push cap: the reader's pushes today",
    allNa('n/a: a count of pushes to this reader, no words'),
  ),
  r(
    'community/space-push/community-space-push.service.ts',
    'CommunitySpacePushService.threadOf',
    ['CommunityMessage'],
    'check',
    'the thread root of a push',
    allNa(NA_CHECK),
  ),
  r(
    'community/space-push/space-push-still-due.ts',
    'spacePushDropReason',
    ['CommunityMessage', 'CommunityMessageMention'],
    'push',
    'a waiting push, re-planned at sending',
    {
      block: "'blocked': either way",
      ban: "'no-access' and 'sender-left' (rowsByAuthorsWhoStay)",
      removed: "'message-gone'",
      departed: "'sender-left' (rowsByAuthorsWhoStay)",
    },
  ),
];

/**
 * LO-1185 B3: every function that calls a repository reader (member-content-scan.ts reports each call as a
 * `caller` read site). Each was checked for FR-1185: it applies the rules the row names (assertVisibleTo,
 * filterBlocked with the place, authoriseDm / assertDmOpen, the repository SQL itself), or it is a lookup for a
 * write, a moderator path, or the member's own row. A caller missing here is an unregistered read.
 */
const CALLERS: Record<string, string[]> = {
  'AckRepository.findById': ['AckService.authorize'],
  'AckRepository.findSenderRole': ['AckService.authorize'],
  'AckRepository.stampAck': ['AckService.applyTransition'],
  'CommunityChallengesRepository.clearOptIn': ['CommunityChallengesService.setLeaderboardOptIn'],
  'CommunityChallengesRepository.createKeyedComment': ['CommunityChallengesService.addComment'],
  'CommunityChallengesRepository.createParticipation': ['CommunityChallengesService.join'],
  'CommunityChallengesRepository.crowds': [
    'CommunityChallengesService.getOne',
    'CommunityChallengesService.list',
  ],
  'CommunityChallengesRepository.findCommentById': [
    'CommunityChallengesService.addComment',
    'CommunityChallengesService.reportComment',
  ],
  'CommunityChallengesRepository.findOptIn': ['CommunityChallengesService.shares'],
  'CommunityChallengesRepository.findParticipation': [
    'CommunityChallengesService.getOne',
    'CommunityChallengesService.join',
    'CommunityChallengesService.setLeaderboardOptIn',
    'CommunityChallengesService.updateProgress',
  ],
  'CommunityChallengesRepository.lapsedYes': ['CommunityChallengesService.getLeaderboard'],
  'CommunityChallengesRepository.listComments': ['CommunityChallengesService.listComments'],
  'CommunityChallengesRepository.listParticipationsByProgress': [
    'CommunityChallengesService.getLeaderboard',
  ],
  'CommunityChallengesRepository.optInsOf': ['CommunityChallengesService.list'],
  'CommunityChallengesRepository.participationsOf': ['CommunityChallengesService.list'],
  'CommunityChallengesRepository.setOptIn': ['CommunityChallengesService.setLeaderboardOptIn'],
  'CommunityChallengesRepository.sharers': [
    'CommunityChallengesService.getLeaderboard',
    'CommunityChallengesService.getOne',
  ],
  'CommunityChallengesRepository.updateRunning': ['CommunityChallengesService.edit'],
  'CommunityCoachInboxRepository.unansweredMessages': [
    'AiTriageService.fetchCandidates',
    'CommunityCoachInboxService.list',
  ],
  'CommunityCoachInboxRepository.unansweredPosts': [
    'AiTriageService.fetchCandidates',
    'CommunityCoachInboxService.list',
  ],
  'CommunityDmsRepository.createKeyedDm': ['CommunityDmsService.send'],
  'CommunityDmsRepository.findById': ['CommunityDmsService.send'],
  'CommunityDmsRepository.listThread': ['CommunityDmsService.listThread'],
  'CommunityDmsRepository.listThreadsForUser': ['CommunityDmsService.listThreads'],
  'CommunityMessagesRepository.chatExtras': ['CommunityMessagesService.chatOf'],
  'CommunityMessagesRepository.createKeyedCohortMessage': ['CommunityMessagesService.send'],
  'CommunityMessagesRepository.createKeyedComment': ['CommunityPostsService.addComment'],
  'CommunityMessagesRepository.createKeyedImageMessage': ['CommunityMessagesService.createImage'],
  'CommunityMessagesRepository.findById': [
    'CommunityMessagesService.edit',
    'CommunityMessagesService.getOne',
    'CommunityMessagesService.liveParent',
    'CommunityMessagesService.remove',
    'CommunityMessagesService.send',
    'CommunityModerationService.contentOwnerId',
    'CommunityModerationService.hideTarget',
    'CommunityModerationService.resolveReportTarget',
    'CommunityPostsService.addComment',
    'CommunityReactionsService.resolveTarget',
    'CommunityThreadsService.markRead',
    'CommunityThreadsService.threadOf',
  ],
  'CommunityMessagesRepository.imagesFor': [
    'CommunityMessagesService.imagesOf',
    'CommunityMessagesService.replay',
  ],
  'CommunityMessagesRepository.channelIds': ['CommunityMessagesRepository.listCohortMessages'],
  'CommunityMessagesRepository.listCohortMessages': ['CommunityMessagesService.list'],
  'CommunityMessagesRepository.listReplies': ['CommunityThreadsService.page'],
  'CommunityMessagesRepository.listComments': ['CommunityPostsService.listComments'],
  'CommunityMessagesRepository.reactionsFor': ['messageExtras'],
  'CommunityMessagesRepository.removeByCoach': [
    'CommunityMessagesService.remove',
    'CommunityModerationService.hideTarget',
  ],
  'CommunityMessagesRepository.repliesTo': [
    'CommunityThreadsService.countReplies',
    'messageExtras',
  ],
  'CommunityMessagesRepository.softDeleteImage': ['CommunityMessagesService.removeImage'],
  'CommunityMessagesRepository.voiceNotesFor': ['CommunityMessagesService.voiceOf'],
  'CommunityModerationRepository.findById': [
    'CommunityModerationService.act',
    'CommunityModerationService.resolveGuarded',
  ],
  'CommunityModerationRepository.listForRuleDReader': [
    'CommunityModerationService.listFlagged',
    'CommunityModerationService.listQueue',
  ],
  'CommunityModerationRepository.listForWorkspace': ['CommunityModerationService.listQueue'],
  'CommunityModerationRepository.resolveIfUnchanged': ['CommunityModerationService.resolveGuarded'],
  'CommunityPostsRepository.createKeyed': ['CommunityPostsService.create'],
  'CommunityPostsRepository.findById': [
    'CommunityModerationService.contentOwnerId',
    'CommunityModerationService.hideTarget',
    'CommunityModerationService.resolveReportTarget',
    'CommunityPostsService.create',
    'CommunityPostsService.findReadable',
    'CommunityReactionsService.resolveTarget',
  ],
  'CommunityPostsRepository.listByWorkspace': ['CommunityPostsService.list'],
  'CommunityPostsRepository.removeByCoach': [
    'CommunityModerationService.hideTarget',
    'CommunityPostsService.remove',
  ],
  'CommunityReactionsRepository.listForTarget': ['CommunityReactionsService.visibleReactions'],
  'CommunityReactionsRepository.listForTargets': ['CommunityPostsService.viewExtras'],
  'CommunityRepository.coachFirstRun': ['CommunityService.getMe'],
  'CommunityRepository.findTodayContent': ['CommunityService.getToday'],
  'CommunitySearchRepository.search': ['CommunitySearchService.search'],
  'CommunitySearchRepository.upsertEntry': ['SearchIndexerService.index'],
  'CommunityVoiceRepository.findById': [
    'CommunityVoiceService.delete',
    'CommunityVoiceService.readableNote',
  ],
  'CommunityVoiceRepository.findByStorageKey': ['CommunityVoiceService.create'],
  'CommunityVoiceRepository.createVoiceNote': ['CommunityVoiceService.create'],
  'CommunityVoiceRepository.findChatMessage': [
    'CommunityVoiceService.liveParent',
    'CommunityVoiceService.replay',
  ],
  'CommunityVoiceRepository.list': ['CommunityVoiceService.list'],
  'CommunityVoiceRepository.viewExtras': ['CommunityVoiceService.noteViews'],
  // LO-1185R2 C1: private; its rules live in the two methods that return its rows.
  'MessagingService.listThread': ['MessagingService.readableThread'],
};

for (const reader of Object.keys(CALLERS)) {
  if (!ROWS.some((row) => row.reader === reader))
    throw new Error(`member-content-readers: callers for ${reader}, which has no row`);
}

export const MEMBER_CONTENT_READERS: RegisteredReader[] = ROWS.map((row) =>
  CALLERS[row.reader] ? { ...row, callers: CALLERS[row.reader] } : row,
);

export const readerKey = (file: string, reader: string): string => `${file} :: ${reader}`;
