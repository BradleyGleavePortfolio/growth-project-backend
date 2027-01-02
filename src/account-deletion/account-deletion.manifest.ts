import { Prisma } from '@prisma/client';
import { PHOTO_CARD_TYPE } from '../messaging/chat-photos';
import { SHIPPED_STATUSES } from '../packages/drop-status';

/**
 * Account-deletion erasure manifest (A-608-1).
 *
 * The User row is TOMBSTONED (never deleted) so foreign keys from other
 * people's records stay valid, which means no `onDelete: Cascade` on User
 * ever fires. Every column in prisma/schema.prisma that can hold a user id,
 * or a copy of the user's email, therefore needs an explicit decision. This
 * manifest is that decision list, executed in order inside the finalization
 * transaction. test/account-deletion/erasure-manifest-coverage.spec.ts parses
 * the schema and fails when a User relation or a user-id-like column has no
 * entry here, so a new table cannot silently escape deletion.
 *
 * Operations:
 *   delete  remove the rows (the data is about, or only useful to, the user)
 *   update  irreversibly overwrite content and/or detach the user (the row is
 *           kept only because a surviving person depends on it: a reply
 *           thread, a client's frozen plan, a de-identified payment ledger)
 *   retain  keep the row unchanged; `reason` says why. The only id left is the
 *           tombstone id, which resolves to "Deleted user" with no contact data
 *
 * Retention policy (operator default, 2026-10-01): everything personal is
 * deleted or scrubbed when deletion finalizes. Retained: de-identified local
 * mirrors of Stripe payment/tax records (amounts, dates, Stripe ids; Stripe
 * holds the legal record), coach-authored programme content that a surviving
 * client was assigned (frozen, policy 2), insert-only import-integrity ledgers
 * (digests only), and one non-identifying deletion audit row (random subject
 * id, timestamp, outcome).
 *
 * Field paths may be dotted ("envelope.client_id") to filter through a
 * relation. `match: 'email'` matches the user's pre-deletion email (copies
 * captured before signup or by a coach). `uuid: true` marks a @db.Uuid column
 * that cannot be filtered with a non-uuid id.
 */

export const NOW = '__erasure_now__';
export const TOMBSTONE_EMAIL = '__erasure_tombstone_email__';

type ScrubValue = string | number | boolean | null | typeof Prisma.DbNull | typeof Prisma.JsonNull;

export type ErasureOp =
  | { op: 'delete' }
  | { op: 'update'; data: Record<string, ScrubValue> }
  | { op: 'retain'; reason: string };

export interface ErasureEntry {
  model: Prisma.ModelName;
  field: string;
  action: ErasureOp;
  where?: Record<string, unknown>;
  match?: 'id' | 'email';
  uuid?: boolean;
  /** COACH-GONE-DELIVERY: columns naming an asset a kept purchase owes; those rows are not deleted.
   *  `id`, or a nullable reference (matched null-safe). */
  owed?: ReadonlyArray<string>;
}

const del: ErasureOp = { op: 'delete' };
const detach = (field: string): ErasureOp => ({ op: 'update', data: { [field]: null } });
const retain = (reason: string): ErasureOp => ({ op: 'retain', reason });
const FINANCE =
  'de-identified local mirror of a Stripe payment/tax record (amounts, dates, Stripe ids only); Stripe holds the legal record';
const FROZEN_PLAN =
  'coach-authored programme content assigned to a surviving client; kept frozen for the client (policy 2), holds no coach contact data';
const SCOUT_LEDGER =
  'insert-only import-integrity ledger (DB trigger refuses DELETE); holds digests and the coach tombstone id only';

/**
 * COACH-GONE-DELIVERY: a purchase that outlives its deleted coach. Paid and held, and not a plan
 * that would renew (that one is canceled at finalization, as before); a plan set to end at period
 * end (from his deletion request) runs out. Its client still gets what is due; nobody else does
 * (what any purchase of his delivered stays, kept or not). KEPT_PURCHASE_SQL is the same rule on alias p.
 */
export const KEPT_PURCHASE: Prisma.ClientPurchaseWhereInput = {
  entitlement_active: true,
  status: { not: 'canceled' },
  NOT: { billing_type: 'recurring', cancel_at_period_end: false },
};
const KEPT_PURCHASE_SQL = Prisma.sql`(p."entitlement_active" AND p."status" <> 'canceled'
  AND NOT (p."billing_type" = 'recurring' AND NOT p."cancel_at_period_end"))`;

/**
 * A lesson a client keeps when its coach is deleted: someone completed it, or someone is enrolled
 * in its course. The exact complement of the two Lesson delete entries below, which run first, so
 * when the coach media entries run every lesson left with the coach's id matches this.
 */
const KEPT_LESSON = {
  OR: [{ completions: { some: {} } }, { module: { course: { enrolments: { some: {} } } } }],
};

export const ERASURE_MANIFEST: ReadonlyArray<ErasureEntry> = [
  // ── Coach/client relationship (policy 2: clients are detached, not deleted)
  { model: 'User', field: 'coach_id', action: detach('coach_id') },

  // ── Coach-client messaging. Order matters: scrub what the user wrote, then
  // remove whole threads where the user was the client, then detach a coach.
  // CHAT-PHOTO-ERASE-BE: a photo card holds the keys of its sender's files, so it goes first, while
  // the message still names the sender. The files go by the image_folder erasure.
  {
    model: 'CoachMessageCard',
    field: 'message.sender_id',
    where: { card_type: PHOTO_CARD_TYPE },
    action: del,
  },
  {
    model: 'CoachMessage',
    field: 'sender_id',
    action: {
      op: 'update',
      data: {
        body: null,
        voice_url: null,
        voice_duration_sec: null,
        voice_size_bytes: null,
        voice_content_type: null,
        sender_id: null,
      },
    },
  },
  { model: 'CoachMessage', field: 'client_id', action: del },
  // #622 AI consent ledger (B-608-9). Append-only for UPDATE (trigger); the
  // service_role policy allows this DELETE. No policy or trigger is changed.
  { model: 'AiProcessingConsentEvent', field: 'user_id', action: del },
  { model: 'CoachMessage', field: 'coach_id', action: detach('coach_id') },
  // A3-MSG-CORE (#660): who tombstoned or pinned a message in a surviving
  // thread. The tombstone and the pin stay; the actor id is detached.
  { model: 'CoachMessage', field: 'deleted_by_id', action: detach('deleted_by_id') },
  { model: 'CoachMessage', field: 'pinned_by_id', action: detach('pinned_by_id') },
  // A3-MSG-CORE (#660): per-user thread preferences (mute, inbox pin). The
  // user's own rows go, and so do other people's rows for a thread with the
  // deleted user (the thread is removed or detached above).
  { model: 'CoachThreadState', field: 'user_id', action: del },
  { model: 'CoachThreadState', field: 'coach_id', action: del },
  { model: 'CoachThreadState', field: 'client_id', action: del },
  // A4 broadcasts (#659). Copies already sent are ordinary CoachMessage rows
  // (handled above; their cards cascade with the message). A broadcast the
  // user owns as tenant or wrote as author is deleted with its runs and
  // deliveries, so a removed author never keeps sending (A-659-7). Deliveries
  // addressed to the user, their saved replies and client tags go too.
  { model: 'CoachBroadcast', field: 'author_user_id', action: del },
  { model: 'CoachBroadcast', field: 'coach_id', action: del },
  { model: 'CoachBroadcastDelivery', field: 'recipient_id', action: del },
  { model: 'CoachSavedReply', field: 'owner_user_id', action: del },
  { model: 'CoachClientTag', field: 'coach_id', action: del },
  { model: 'CoachClientTag', field: 'client_id', action: del },
  { model: 'Message', field: 'sender_id', action: del },
  { model: 'Message', field: 'recipient_id', action: del },
  { model: 'MessageDraft', field: 'coach_id', action: del },
  { model: 'MessageDraft', field: 'client_id', action: del },
  { model: 'ConversationReview', field: 'coach_id', action: del },
  { model: 'ConversationReview', field: 'client_id', action: del },
  { model: 'MessageReport', field: 'reporter_id', action: del },
  { model: 'MessageReport', field: 'reviewed_by_admin_id', action: detach('reviewed_by_admin_id') },
  { model: 'MessageReport', field: 'coach_id', action: detach('coach_id') },
  { model: 'MessageReport', field: 'client_id', action: detach('client_id') },
  { model: 'UserBlock', field: 'blocker_id', action: del },
  { model: 'UserBlock', field: 'blocked_id', action: del },

  // ── Profile, preferences, logs (the client's own data)
  { model: 'UserProfile', field: 'user_id', action: del },
  { model: 'UserPreferences', field: 'user_id', action: del },
  { model: 'NotificationPreferences', field: 'user_id', action: del },
  // MEAL-PHOTO-BE: their meal photo rows (they also cascade with the entry; the objects go by the
  // image_folder erasure, every meal photo key being under their `<uid>/` folder in community-images).
  { model: 'FoodEntryPhoto', field: 'user_id', action: del },
  { model: 'LoggedFoodEntry', field: 'user_id', action: del },
  // UX-FOOD-PRIV-124: the user's custom foods are private to them, so they go
  // with the account; left in place (or detached) they would be served as
  // shared catalog rows. Only the creator can log one, and
  // LoggedFoodEntry.food_item_id is ON DELETE RESTRICT, so any entry pointing
  // at one goes first.
  { model: 'LoggedFoodEntry', field: 'food_item.created_by_user_id', action: del },
  // FOODSAVED: favourites and saved meals (items cascade with their meal). The
  // data export carries the same rows (food_favorites, saved_meals, saved_meal_items).
  { model: 'FoodFavorite', field: 'user_id', action: del },
  { model: 'SavedMeal', field: 'user_id', action: del },
  // What a meal built from a restaurant's menu is made of; its food goes with the next step.
  { model: 'BuiltMeal', field: 'user_id', action: del },
  { model: 'FoodItem', field: 'created_by_user_id', action: del },
  // ExerciseSet and HabitLog hold ON DELETE RESTRICT FKs to their parents
  // (baseline migration), so the children go first (A-608-3).
  // test/account-deletion/manifest-fk-order.spec.ts derives every FK from
  // prisma/migrations and fails when a parent is deleted before such a child.
  { model: 'ExerciseSet', field: 'workout.user_id', action: del },
  { model: 'WorkoutSession', field: 'user_id', action: del },
  // TRAIN-BE2: a coach's workout comments go with the coach; a client's go with their workouts (FK cascade).
  { model: 'WorkoutComment', field: 'coach_id', action: del },
  { model: 'FastingWindow', field: 'user_id', action: del },
  { model: 'WeightLog', field: 'user_id', action: del },
  { model: 'WaterLog', field: 'user_id', action: del },
  { model: 'CheckIn', field: 'user_id', action: del },
  { model: 'CheckIn', field: 'coach_id', action: detach('coach_id') },
  { model: 'HabitLog', field: 'habit.user_id', action: del },
  { model: 'Habit', field: 'user_id', action: del },
  // HB1: habits a deleted coach set stay with their client, as the client's own.
  { model: 'Habit', field: 'assigned_by_coach_id', action: detach('assigned_by_coach_id') },
  { model: 'LessonCompletion', field: 'user_id', action: del },
  { model: 'LessonProgress', field: 'user_id', action: del },
  { model: 'CourseEnrolment', field: 'user_id', action: del },
  { model: 'SavedRecipe', field: 'user_id', action: del },
  { model: 'ListItem', field: 'user_id', action: del },
  { model: 'ShoppingPlanMark', field: 'user_id', action: del },
  { model: 'BuildWeekEnrollment', field: 'user_id', action: del },
  { model: 'CommunityWin', field: 'user_id', action: del },
  { model: 'CommunityWin', field: 'coach_id', action: detach('coach_id') },
  { model: 'RecentAuthNonce', field: 'user_id', action: del },
  { model: 'WorkoutBuilderIdempotencyKey', field: 'user_id', action: del },
  { model: 'MarketplaceMutationIdempotency', field: 'user_id', action: del },
  { model: 'SubCoachMutationIdempotency', field: 'actor_id', action: del },

  // ── Routines / recipes / lessons authored by the user
  { model: 'RoutineExercise', field: 'routine.creator_id', action: del },
  { model: 'WorkoutRoutine', field: 'creator_id', action: del },
  // Recipes the user created all go. #630 hides a deleted creator's recipes
  // from everyone (recipe-access.ts visibleRecipesWhere), so a bookmark of
  // one points at a recipe nobody can open; keeping the recipe for it would
  // only retain the content. SavedRecipe.recipe_id is ON DELETE RESTRICT, so
  // every bookmark of the user's recipes (their own or anyone else's) goes
  // first (test/account-deletion/recipe-erasure.spec.ts).
  { model: 'SavedRecipe', field: 'recipe.created_by_id', action: del },
  { model: 'Recipe', field: 'created_by_id', action: del },
  // Lessons other people completed stay (frozen content); the rest are removed,
  // except a course lesson while anyone is enrolled in its course (PRIVACY-SWEEP:
  // the client keeps every week and lesson row and their progress, policy 2).
  {
    model: 'Lesson',
    field: 'coach_id',
    action: del,
    where: { completions: { none: {} }, module_id: null },
  },
  {
    model: 'Lesson',
    field: 'coach_id',
    action: del,
    where: { completions: { none: {} }, module: { course: { enrolments: { none: {} } } } },
  },
  { model: 'Lesson', field: 'coach_id', action: retain(FROZEN_PLAN) },
  // LEARN-BE1: a course week or course goes once nothing hangs off it; one a
  // client is enrolled in stays (frozen content).
  { model: 'CourseModule', field: 'coach_id', action: del, where: { lessons: { none: {} } } },
  { model: 'CourseModule', field: 'coach_id', action: retain(FROZEN_PLAN) },
  {
    model: 'Course',
    field: 'coach_id',
    action: del,
    where: { modules: { none: {} }, enrolments: { none: {} } },
  },
  { model: 'Course', field: 'coach_id', action: retain(FROZEN_PLAN) },

  // ── Workout and meal programming
  // Roman approve-to-adjust (#655): a proposal carries the client's recovery
  // signals, so it goes with the client and with the proposing or deciding
  // coach; the change it applied stays in the client's assignment snapshot.
  // Events cascade from their proposal. The append-only trigger refuses
  // UPDATE, so an actor's events are deleted, never detached.
  { model: 'WorkoutAdjustmentProposal', field: 'client_id', action: del },
  { model: 'WorkoutAdjustmentProposal', field: 'coach_id', action: del },
  { model: 'WorkoutAdjustmentProposal', field: 'decided_by_id', action: del },
  { model: 'WorkoutAdjustmentEvent', field: 'actor_id', action: del },
  // Roman v1.1 coach twin (R11-P1). Source rows are ids only; a client's
  // rows go with the client (the builder sees the drift and rebuilds without
  // them), and a coach's playbooks go with the coach, sources first.
  { model: 'CoachPlaybookSource', field: 'client_id', action: del },
  { model: 'CoachPlaybookSource', field: 'coach_id', action: del },
  { model: 'CoachPlaybook', field: 'coach_id', action: del },
  { model: 'ClientWorkoutAssignment', field: 'client_id', action: del },
  { model: 'ClientWorkoutAssignment', field: 'assigned_by_coach_id', action: retain(FROZEN_PLAN) },
  // PLAN-DAYS: a coach's changes of one client's day, with that coach's id and notes. Kept with the day like the
  // exercises and the note that stand (the id is the tombstone's); the row goes with the client's assignment.
  {
    model: 'ClientWorkoutAssignmentSnapshot',
    field: 'coach_edits_json',
    action: retain(FROZEN_PLAN),
  },
  // S-MWB Programs (#640, B-640-3): the client's own program copies (bulk
  // assign, package delivery, consultation clones). Masters are coach content
  // (is_template = true, client_id null) and never match. The copy's plans,
  // exercises, revisions, delivery snapshots and remaining assignments cascade
  // from the program row.
  { model: 'WorkoutProgram', field: 'client_id', action: del, where: { is_template: false } },
  {
    model: 'WorkoutPlan',
    field: 'coach_id',
    action: del,
    where: { assignments: { none: {} } },
    owed: ['id', 'program_id'],
  },
  { model: 'WorkoutPlan', field: 'coach_id', action: retain(FROZEN_PLAN) },
  { model: 'WorkoutProgram', field: 'coach_id', action: retain(FROZEN_PLAN) },
  { model: 'WorkoutProgram', field: 'owner_user_id', action: retain(FROZEN_PLAN) },
  { model: 'WorkoutPlanRevision', field: 'author_id', action: retain(FROZEN_PLAN) },
  { model: 'WorkoutProgramRevision', field: 'author_id', action: retain(FROZEN_PLAN) },
  { model: 'MealPlan', field: 'client_id', action: del },
  { model: 'MealPlan', field: 'coach_id', action: detach('coach_id') },
  { model: 'DailyMealPlanAssignment', field: 'client_id', action: del },
  { model: 'DailyMealPlanAssignment', field: 'assigned_by_coach_id', action: retain(FROZEN_PLAN) },
  {
    model: 'DailyMealPlan',
    field: 'coach_id',
    action: del,
    where: { assignments: { none: {} } },
    owed: ['id'],
  },
  { model: 'DailyMealPlan', field: 'coach_id', action: retain(FROZEN_PLAN) },
  { model: 'MealTemplate', field: 'coach_id', action: retain(FROZEN_PLAN) },
  { model: 'MacroTarget', field: 'client_id', action: del },
  { model: 'MacroTarget', field: 'coach_id', action: retain(FROZEN_PLAN) },
  { model: 'CoachGuideline', field: 'coach_id', action: del },
  { model: 'CoachGuideline', field: 'client_id', action: del },
  // CALL-PAGE: a coach's private notes go with the coach who wrote them and with the client they are about.
  { model: 'CoachClientNote', field: 'coach_id', action: del },
  { model: 'CoachClientNote', field: 'client_id', action: del },
  // THIRTY-DAYS: the scan numbers go with the client; the purchase they hang on is kept de-identified.
  { model: 'FirstDaysScan', field: 'client_id', action: del },
  { model: 'CoachNudge', field: 'coach_id', action: del },
  { model: 'CoachNudge', field: 'client_id', action: del },

  // ── Health / wearables. Coach prompts derived from samples go first: their
  // source rows hold a RESTRICT FK to WearableSample (sources of other
  // people's prompts that cite this person's samples: RESTRICT_CHILD_PRE_STEPS).
  { model: 'CommunityWearablePrompt', field: 'clientId', action: del },
  { model: 'CommunityWearablePrompt', field: 'coachId', action: del },
  { model: 'WearableInsightCache', field: 'user_id', action: del },
  { model: 'WearableSample', field: 'user_id', action: del },
  { model: 'WearableUserMetricPreference', field: 'user_id', action: del },
  { model: 'WearableConnection', field: 'user_id', action: del },
  { model: 'HolisticInsightCache', field: 'user_id', action: del },
  { model: 'BloodworkPanel', field: 'client_id', action: del },
  { model: 'BloodworkPanel', field: 'coach_id', action: detach('coach_id') },
  { model: 'BloodworkPanel', field: 'reviewed_by_id', action: detach('reviewed_by_id') },

  // ── Consultation funnel (AiRoadmap cascades from the submission)
  { model: 'DiagnosticSubmission', field: 'user_id', action: del },
  { model: 'DiagnosticSubmission', field: 'email', action: del, match: 'email' },

  // ── Roman, AI drafts, AI audit
  // Roman v1.1 memory (R11-M1): notes, summaries and job state are about the
  // client only, so they go with the client, before the chat rows they may
  // cite (a note's source_message_id is ON DELETE SET NULL either way).
  { model: 'RomanClientNote', field: 'client_id', action: del },
  { model: 'RomanClientSummary', field: 'client_id', action: del },
  { model: 'RomanMemoryState', field: 'client_id', action: del },
  { model: 'RomanUsageDaily', field: 'client_id', action: del },
  // ROMAN-HOLD-BE: the client's reports on Roman's replies go with them, before the messages they
  // name (the row also cascades with its message).
  { model: 'RomanMessageReport', field: 'reporter_id', action: del },
  { model: 'RomanMessage', field: 'user_id', action: del },
  { model: 'RomanSession', field: 'user_id', action: del },
  { model: 'UserAIQuota', field: 'user_id', action: del },
  { model: 'AIDraft', field: 'coachId', action: del },
  { model: 'AIDraft', field: 'clientId', action: del },
  {
    model: 'AICallLog',
    field: 'coachId',
    action: { op: 'update', data: { coachId: null, errorMessage: null } },
  },
  {
    model: 'AICallLog',
    field: 'clientId',
    action: { op: 'update', data: { clientId: null, errorMessage: null } },
  },
  { model: 'AiRequestAudit', field: 'subject_user_id', action: del },
  {
    model: 'AiRequestAudit',
    field: 'requester_id',
    action: {
      op: 'update',
      data: { requester_id: null, ip: null, user_agent: null, metadata: Prisma.DbNull },
    },
  },
  { model: 'AiRequestAudit', field: 'tenant_coach_id', action: detach('tenant_coach_id') },
  { model: 'AiActionDraft', field: 'subject_user_id', action: del },
  { model: 'AiActionDraft', field: 'requester_id', action: del },
  { model: 'AiActionDraft', field: 'tenant_coach_id', action: del },
  { model: 'AiActionDraft', field: 'decided_by_id', action: detach('decided_by_id') },

  // ── PTM / coaching signals
  { model: 'ClientSignal', field: 'user_id', action: del },
  { model: 'ClientOutcome', field: 'user_id', action: del },
  { model: 'ClientOutcome', field: 'labelled_by_id', action: detach('labelled_by_id') },
  { model: 'PtmPrediction', field: 'user_id', action: del },
  { model: 'CoachEffectivenessScore', field: 'coach_id', action: del },
  { model: 'CoachAlert', field: 'coach_id', action: del },
  { model: 'CoachAlert', field: 'client_id', action: del },
  { model: 'ChurnIntervention', field: 'coach_id', action: del },
  { model: 'ChurnIntervention', field: 'client_id', action: del },
  { model: 'ActivityEvent', field: 'actor_id', action: del },
  { model: 'ActivityEvent', field: 'coach_id', action: del },
  { model: 'ActivityEvent', field: 'client_id', action: del },
  { model: 'ClientCoachConsent', field: 'client_id', action: del },
  { model: 'ClientCoachConsent', field: 'coach_id', action: del },

  // ── Notifications, scheduled email/push (policy 3)
  { model: 'Notification', field: 'user_id', action: del },
  { model: 'NotificationDigestLog', field: 'user_id', action: del },
  { model: 'NotificationDeliveryLog', field: 'user_id', action: del },
  // B-NOTIF-5: queued and sent device pushes (lock-screen copy, the push
  // token used, receipts). Erased with the account; nothing is retained.
  { model: 'PushOutbox', field: 'user_id', action: del },
  { model: 'NudgeLog', field: 'user_id', action: del },
  { model: 'PaymentReminder', field: 'recipient_user_id', action: del },
  // RENEWAL-BE: plan-renewal sequence state (pop-up acks, the push claims); erased with either person.
  { model: 'PlanRenewal', field: 'client_user_id', action: del },
  { model: 'PlanRenewal', field: 'coach_user_id', action: del },
  { model: 'EmailSendLog', field: 'recipient_email', action: del, match: 'email' },

  // ── Coach workspace, briefs, landing pages, CRM, calendar credentials
  { model: 'CoachProfile', field: 'user_id', action: del },
  { model: 'CoachProfile', field: 'created_by_owner_id', action: detach('created_by_owner_id') },
  { model: 'CoachOnboardingProgress', field: 'coach_id', action: del },
  { model: 'CoachBrief', field: 'coach_id', action: del },
  { model: 'CoachDailyLog', field: 'coach_id', action: del },
  { model: 'CoachBriefPreferences', field: 'coach_id', action: del },
  { model: 'CoachBriefPushLedger', field: 'coach_id', action: del },
  { model: 'CoachLandingLead', field: 'converted_user_id', action: del },
  { model: 'CoachLandingLead', field: 'email', action: del, match: 'email' },
  { model: 'CoachLandingLead', field: 'coach_id', action: del },
  { model: 'CoachLandingPage', field: 'coach_id', action: del },
  { model: 'CoachCrmIntegration', field: 'coach_id', action: del },
  { model: 'CalendarConnection', field: 'user_id', action: del },
  { model: 'SessionType', field: 'coach_id', action: del },
  { model: 'CoachAvailability', field: 'coach_id', action: del },
  { model: 'CoachAvailabilityOverride', field: 'coach_id', action: del },
  { model: 'SessionParticipant', field: 'user_id', action: del },
  {
    model: 'CoachingSession',
    field: 'client_id',
    action: {
      op: 'update',
      data: {
        client_id: null,
        title: 'Session',
        coach_notes_md: null,
        client_recap_md: null,
        video_url: null,
        video_meeting_id: null,
      },
    },
  },
  {
    model: 'CoachingSession',
    field: 'coach_id',
    action: {
      op: 'update',
      data: { coach_notes_md: null, video_url: null, video_meeting_id: null },
    },
  },
  { model: 'CoachAIBudget', field: 'coach_user_id', action: retain(FINANCE) },
  { model: 'CoachLtvPeak', field: 'coach_id', action: del },
  { model: 'ExtensionPairCode', field: 'coach_id', action: del },
  // A2 signup ledger (#658 C-658-2): both sides are deleted with the person.
  { model: 'InviteRedemption', field: 'coach_id', action: del },
  { model: 'InviteRedemption', field: 'client_user_id', action: del },
  { model: 'InviteCode', field: 'coach_id', action: del },
  { model: 'InviteCode', field: 'invited_by_user_id', action: detach('invited_by_user_id') },
  { model: 'InviteCode', field: 'accepted_by_user_id', action: detach('accepted_by_user_id') },
  {
    model: 'InviteCode',
    field: 'intended_email',
    action: detach('intended_email'),
    match: 'email',
  },
  // A1-COACHLESS (#657): the redemption ledger and the Roman card state are the
  // user's own rows (FK cascade); a ledger row naming an erased coach replays
  // that coach's card, so it goes too. The featured-coach singleton stays and
  // only loses the erased person (FK SET NULL for the coach).
  { model: 'CoachCodeRedemption', field: 'user_id', action: del },
  { model: 'CoachCodeRedemption', field: 'coach_id', action: del },
  { model: 'CoachlessPromptState', field: 'user_id', action: del },
  { model: 'FeaturedCoachConfig', field: 'coach_user_id', action: detach('coach_user_id') },
  {
    model: 'FeaturedCoachConfig',
    field: 'updated_by_user_id',
    action: detach('updated_by_user_id'),
  },

  // ── Teams and sub-coaches (B-608-6)
  { model: 'TeamSubCoachAssignment', field: 'head_coach_id', action: del },
  { model: 'TeamSubCoachAssignment', field: 'sub_coach_id', action: del },
  { model: 'SubCoachAssignment', field: 'head_coach_id', action: del },
  { model: 'SubCoachAssignment', field: 'sub_coach_id', action: del },
  { model: 'SubCoachAssignment', field: 'client_id', action: del },
  { model: 'SubCoachAssignment', field: 'assigned_by_id', action: detach('assigned_by_id') },
  { model: 'SubCoachInvite', field: 'head_coach_id', action: del },
  { model: 'SubCoachInvite', field: 'email', action: del, match: 'email' },
  { model: 'SubCoachInvite', field: 'accepted_by_user_id', action: detach('accepted_by_user_id') },
  { model: 'SubCoachInvite', field: 'revoked_by_user_id', action: detach('revoked_by_user_id') },
  { model: 'TeamAuditEvent', field: 'head_coach_id', action: del },
  { model: 'TeamAuditEvent', field: 'target_client_id', action: detach('target_client_id') },
  {
    model: 'TeamAuditEvent',
    field: 'actor_user_id',
    action: {
      op: 'update',
      data: { summary: 'Team change by a deleted user', metadata: Prisma.DbNull },
    },
  },
  { model: 'TeamProfile', field: 'head_coach_id', action: del },

  // ── Talent marketplace
  { model: 'CoachOffer', field: 'head_coach_id', action: del },
  { model: 'CoachOffer', field: 'applicant_user_id', action: del },
  { model: 'Application', field: 'applicant_user_id', action: del },
  { model: 'Application', field: 'hirer_id', action: del },
  { model: 'JobListing', field: 'hirer_id', action: del },
  { model: 'Applicant', field: 'user_id', action: del },
  { model: 'MarketplaceConnectEvent', field: 'coach_user_id', action: retain(FINANCE) },

  // ── Contracts. The client's own envelopes go (audit events first, then the
  // purchase pointer); envelopes a surviving client signed with a deleted
  // coach are the client's record and stay.
  { model: 'ContractAuditEvent', field: 'envelope.client_id', action: del },
  {
    model: 'ClientPurchase',
    field: 'client_user_id',
    action: { op: 'update', data: { contract_envelope_id: null } },
  },
  { model: 'ContractEnvelope', field: 'client_id', action: del },
  {
    model: 'ContractEnvelope',
    field: 'coach_id',
    action: retain('signed agreement held for the surviving client'),
  },
  {
    model: 'ContractAuditEvent',
    field: 'actor_id',
    action: { op: 'update', data: { actor_id: null, ip: null, user_agent: null } },
  },
  {
    model: 'ContractTemplate',
    field: 'coach_id',
    action: retain('referenced by retained client envelopes and packages'),
  },

  // ── Billing (B-608-5). Stripe subscriptions are canceled before this runs
  // (AccountDeletionBillingService); here entitlements and drips stop.
  {
    model: 'ScheduledDrop',
    field: 'client_purchase.client_user_id',
    action: {
      op: 'update',
      data: { status: 'canceled', failure_reason: 'account deleted', locked_at: null },
    },
    where: { status: { in: ['pending', 'due', 'dispatching'] } },
  },
  {
    model: 'ClientPurchase',
    field: 'client_user_id',
    action: {
      op: 'update',
      data: {
        entitlement_active: false,
        status: 'canceled',
        canceled_at: NOW,
        cancel_at_period_end: false,
        stripe_client_secret: null,
        stripe_ephemeral_key: null,
        last_error: null,
      },
    },
    where: { status: { not: 'canceled' } },
  },
  { model: 'ClientPurchase', field: 'client_user_id', action: retain(FINANCE) },
  { model: 'ClientPurchase', field: 'coach_user_id', action: retain(FINANCE) },
  // UNPAID-CHOICE-BE: a coach's choice about a client goes with the account of either.
  { model: 'UnpaidPlanChoice', field: 'client_id', action: del },
  { model: 'UnpaidPlanChoice', field: 'coach_id', action: del },
  { model: 'UnpaidPlanChoice', field: 'chosen_by', action: del },
  // UNPAID-ALERT-BE: when the coach was last told.
  { model: 'UnpaidChoiceAlert', field: 'coach_id', action: del },
  // B-TRIALS (#656) — free-trial bookkeeping. Ids, dates and trial lengths
  // only; useful only while the person exists (a tombstoned id never buys a
  // second trial). No FK to ClientPurchase (purchase_id is a plain id), so
  // these deletes are order-free. The notice's email_status column is a
  // delivery state, not an address, and goes with the row.
  { model: 'PackageTrialNotice', field: 'client_user_id', action: del },
  { model: 'PackageTrialUsage', field: 'client_user_id', action: del },
  { model: 'PackageTrialUsage', field: 'coach_user_id', action: del },
  {
    model: 'GuestCheckout',
    field: 'created_user_id',
    action: {
      op: 'update',
      data: {
        guest_email: TOMBSTONE_EMAIL,
        guest_name: 'Deleted user',
        guest_phone: null,
        created_user_id: null,
        scrubbed_at: NOW,
      },
    },
  },
  {
    model: 'GuestCheckout',
    field: 'guest_email',
    match: 'email',
    action: {
      op: 'update',
      data: {
        guest_email: TOMBSTONE_EMAIL,
        guest_name: 'Deleted user',
        guest_phone: null,
        scrubbed_at: NOW,
      },
    },
  },
  { model: 'ConnectCustomer', field: 'client_user_id', action: del },
  { model: 'CoachSubscription', field: 'coach_id', action: del },
  { model: 'PaymentFailure', field: 'coach_id', action: del },
  { model: 'PayoutMethod', field: 'coach_id', action: del },
  { model: 'PayoutSnapshot', field: 'coach_user_id', action: del },
  { model: 'FeePolicy', field: 'coach_id', action: del },
  { model: 'CoachFirstPaymentNotification', field: 'coachId', action: del },
  { model: 'CoachFirstPaymentNotification', field: 'clientId', action: del },
  {
    model: 'CoachPackage',
    field: 'coach_id',
    action: {
      op: 'update',
      data: { is_active: false, is_sellable: false, share_link_enabled: false, archived_at: NOW },
    },
  },
  {
    model: 'CoachPackage',
    field: 'coach_id',
    action: retain('referenced by retained purchase ledgers'),
  },
  { model: 'Invoice', field: 'coach_id', action: retain(FINANCE) },
  { model: 'ConnectAccount', field: 'coach_user_id', action: retain(FINANCE) },
  { model: 'SplitLedgerEntry', field: 'payee_user_id', action: retain(FINANCE) },
  { model: 'ConnectTransfer', field: 'destination_user_id', action: retain(FINANCE) },
  // S-FEE (#627, C-627-2): per-charge settlement, held-balance recovery and
  // payout-adjustment records. Amounts, Stripe ids and system-generated
  // amount notices only; they reconcile the retained ledger and transfers.
  { model: 'ChargeSettlement', field: 'coach_user_id', action: retain(FINANCE) },
  { model: 'ChargeSettlement', field: 'head_coach_user_id', action: retain(FINANCE) },
  { model: 'PayeeRecovery', field: 'payee_user_id', action: retain(FINANCE) },
  {
    model: 'PayoutAdjustmentNotice',
    field: 'payee_user_id',
    action: retain(
      'payout adjustment record (amounts, Stripe ids, system-generated amount notice; no contact data) backing the retained ledger and recovery rows',
    ),
  },
  { model: 'ChargeRefund', field: 'initiated_by_user_id', action: detach('initiated_by_user_id') },
  { model: 'PartialRefundDecision', field: 'decided_by_coach_user_id', action: retain(FINANCE) },
  { model: 'CoachCreditPackPurchase', field: 'coach_user_id', action: retain(FINANCE) },

  // ── Coach media (bytes removed by AccountDeletionStorageService after the manifest)
  { model: 'ClientAssetGrant', field: 'client_id', action: del },
  // LEARN-FROZEN-MEDIA: the video or file of a lesson a client keeps stays with it, bytes too
  // (AccountDeletionStorageService.withoutRetainedMedia); the rest of the coach's media goes.
  // Grants on the coach's media are settled after this loop (executeErasureManifest).
  {
    model: 'CoachMediaAsset',
    field: 'coach_id',
    action: del,
    where: { lessons: { none: KEPT_LESSON } },
    owed: ['id'],
  },
  { model: 'CoachMediaAsset', field: 'coach_id', action: retain(FROZEN_PLAN) },

  // ── Community
  {
    model: 'CommunityPost',
    field: 'author_id',
    action: {
      op: 'update',
      data: {
        title: null,
        body: null,
        media_asset_id: null,
        visibility: 'removed',
        deleted_at: NOW,
      },
    },
  },
  {
    model: 'CommunityMessage',
    field: 'sender_id',
    action: {
      op: 'update',
      data: {
        title: null,
        body: null,
        voice_url: null,
        voice_duration_ms: null,
        voice_mime_type: null,
        voice_size_bytes: null,
        plan_context_payload: Prisma.DbNull,
        visibility: 'removed',
        deleted_at: NOW,
      },
    },
  },
  {
    // Direct messages TO the deleted user: the conversation partner is gone,
    // so the DM thread is removed for both sides.
    model: 'CommunityMessage',
    field: 'recipient_user_id',
    action: {
      op: 'update',
      data: {
        title: null,
        body: null,
        voice_url: null,
        voice_duration_ms: null,
        voice_mime_type: null,
        voice_size_bytes: null,
        plan_context_payload: Prisma.DbNull,
        visibility: 'removed',
        deleted_at: NOW,
      },
    },
  },
  // VOICE-BE: this person's heard markers and voice consent row.
  { model: 'CommunityVoiceNoteListen', field: 'user_id', action: del },
  { model: 'CommunityVoiceConsent', field: 'user_id', action: del },
  { model: 'CommunityVoiceNote', field: 'author_id', action: del },
  // REMOVED-BY-BE (#174-4): who removed someone else's voice note, space
  // message or post. The removal stays; the remover's id is detached, so the row then
  // drops like a removal made before 20270502009400.
  {
    model: 'CommunityVoiceNote',
    field: 'removed_by_user_id',
    action: detach('removed_by_user_id'),
  },
  { model: 'CommunityMessage', field: 'removed_by_user_id', action: detach('removed_by_user_id') },
  { model: 'CommunityPost', field: 'removed_by_user_id', action: detach('removed_by_user_id') },
  // SC-BE3: their space chat photo rows (the objects go by the image_folder erasure).
  { model: 'CommunityMessageImage', field: 'author_id', action: del },
  { model: 'CommunityResponse', field: 'user_id', action: del },
  { model: 'CommunityEventRsvp', field: 'user_id', action: del },
  { model: 'CommunityChallengeParticipation', field: 'user_id', action: del },
  { model: 'CommunityMembership', field: 'user_id', action: del },
  // SC-BE2: the person's read line and notification setting per space.
  { model: 'CommunitySpaceRead', field: 'user_id', action: del },
  // LEAVE-MUTE-BE: the person's muted and left threads.
  { model: 'CommunityThreadPref', field: 'user_id', action: del },
  // THREADS-BE: how far the person read each thread.
  { model: 'CommunityThreadRead', field: 'user_id', action: del },
  // COMMUNITY-ACTIVITY-BE: the person's Activity read markers.
  { model: 'CommunityActivityRead', field: 'user_id', action: del },
  // COMMUNITY-MENTIONS-BE: the mention rows naming the person, and those of their own messages.
  { model: 'CommunityMessageMention', field: 'user_id', action: del },
  { model: 'CommunityMessageMention', field: 'author_id', action: del },
  // CHAT-PIN-BE: the pins a coach set (a pinned message of the person takes its pin along: a trigger).
  { model: 'CommunitySpacePin', field: 'pinned_by_id', action: del },
  // FR-1168: the person's own departure rows (the "{name} left" lines).
  { model: 'CommunitySpaceDeparture', field: 'user_id', action: del },
  // COMMUNITY-PUBLIC-SPACES-BE: the person's joined-by-link rows (the coach's "{n} joined" count).
  { model: 'CommunitySpaceInviteJoin', field: 'user_id', action: del },
  { model: 'CommunitySearchEntry', field: 'authorId', action: del, uuid: true },
  { model: 'CommunityModerationAction', field: 'reported_by_id', action: detach('reported_by_id') },
  { model: 'CommunityModerationAction', field: 'actor_id', action: detach('actor_id') },
  // Workspace bans (#610). A ban ON the deleted user goes with the account
  // (its FK cascade never fires on a tombstone). A ban the user imposed or
  // lifted on someone else stays in force; only the moderator's id is dropped.
  { model: 'CommunityWorkspaceBan', field: 'user_id', action: del },
  { model: 'CommunityWorkspaceBan', field: 'banned_by_id', action: detach('banned_by_id') },
  { model: 'CommunityWorkspaceBan', field: 'lifted_by_id', action: detach('lifted_by_id') },
  // Media rows go with their bytes (storage service, C-608-1); the post is scrubbed.
  { model: 'CommunityClassroomMediaAsset', field: 'post.coach_id', action: del },
  {
    model: 'CommunityClassroomPost',
    field: 'coach_id',
    action: {
      op: 'update',
      data: {
        title: 'Removed',
        body_markdown: '',
        status: 'archived',
        pinned: false,
        soft_deleted_at: NOW,
      },
    },
  },
  {
    model: 'CommunityEvent',
    field: 'created_by_id',
    action: {
      op: 'update',
      data: {
        title: 'Removed',
        description: null,
        live_url: null,
        replay_media_asset_id: null,
        canceled_at: NOW,
      },
    },
  },
  {
    model: 'CommunityChallenge',
    field: 'created_by_id',
    action: {
      op: 'update',
      data: { title: 'Removed', description: null, status: 'archived', archived_at: NOW },
    },
  },
  {
    // A deleted coach's community is archived, not deleted: members' own
    // posts are their data (policy 2). Name/description are the coach's.
    model: 'CommunityWorkspace',
    field: 'coach_id',
    action: {
      op: 'update',
      data: { name: 'Archived community', description: null, archived_at: NOW },
    },
  },

  // ── Coach import tooling (third-party roster data the coach imported)
  { model: 'ImportNativeProvenance', field: 'coach_id', action: del },
  { model: 'ScoutIngestEntity', field: 'coach_id', action: del },
  { model: 'ScoutReconstructedEntity', field: 'coach_id', action: del },
  { model: 'ScoutReconstructionLedger', field: 'coach_id', action: del },
  { model: 'ScoutProgressSnapshot', field: 'coach_id', action: del },
  { model: 'ScoutImportCompletion', field: 'coach_id', action: del },
  { model: 'Person', field: 'coach_id', action: del },
  { model: 'ScoutImport', field: 'coach_id', action: retain(SCOUT_LEDGER) },
  { model: 'ScoutRunDeclaration', field: 'coach_id', action: retain(SCOUT_LEDGER) },
  { model: 'ScoutRunObservation', field: 'coach_id', action: retain(SCOUT_LEDGER) },
  { model: 'ScoutRunSettledBasis', field: 'coach_id', action: retain(SCOUT_LEDGER) },
  { model: 'ImportIntent', field: 'coach_id', action: retain(SCOUT_LEDGER) },

  // ── Data export tracking (archive files removed by the storage service)
  { model: 'DataExportRequest', field: 'user_id', action: del },

  // ── Security audit trail: keep the event, remove who it was about
  {
    model: 'AuditLog',
    field: 'actor_id',
    action: {
      op: 'update',
      data: {
        actor_id: null,
        actor_email_snapshot: null,
        ip: null,
        user_agent: null,
        metadata: Prisma.DbNull,
      },
    },
  },
  {
    model: 'AuditLog',
    field: 'target_user_id',
    action: {
      op: 'update',
      data: {
        target_user_id: null,
        target_id: null,
        actor_email_snapshot: null,
        ip: null,
        user_agent: null,
        metadata: Prisma.DbNull,
      },
    },
  },
  // Rows that name the user only through the free-form target_id (written
  // without target_user_id) (C-608-3).
  {
    model: 'AuditLog',
    field: 'target_id',
    action: {
      op: 'update',
      data: {
        target_id: null,
        actor_email_snapshot: null,
        ip: null,
        user_agent: null,
        metadata: Prisma.DbNull,
      },
    },
  },
  {
    model: 'AuditLog',
    field: 'actor_email_snapshot',
    match: 'email',
    action: detach('actor_email_snapshot'),
  },
  { model: 'AuditLog', field: 'tenant_coach_id', action: detach('tenant_coach_id') },
  { model: 'SecretRotationLog', field: 'rotated_by_user_id', action: detach('rotated_by_user_id') },
];

/**
 * Tables added by open PRs (consultation intake #607) or by earlier names
 * (`AiProcessingConsent`, the #601 name of the AI consent table). They are
 * not in the Prisma schema, so they are purged with raw SQL only when the
 * table exists. Identifiers are fixed constants (never input). The #622
 * ledger `AiProcessingConsentEvent` is now in the schema and is deleted by
 * ERASURE_MANIFEST (B-608-9).
 */
export const OPTIONAL_USER_TABLES: ReadonlyArray<{
  table: string;
  column: string;
  /** Default delete. `detach` sets the column to NULL (another person's row). */
  op?: 'detach';
}> = [
  { table: 'ClientOnboardingIntakeRevision', column: 'client_id' },
  { table: 'ClientOnboardingIntake', column: 'client_id' },
  // The consultation program set a coach seeded (#607, stacked under #609).
  { table: 'ClinicProgramSet', column: 'coach_id' },
  { table: 'AiProcessingConsent', column: 'user_id' },
  // Backend #609 (client engagement, migration 20270213000000), not merged
  // when #608 was written. Its FKs to User are ON DELETE CASCADE, which never
  // fires because the User row is tombstoned, so they are erased here. Each
  // step runs only when the table exists, so #608 works with or without #609.
  // Welcome-message jobs hold the client's rendered first name.
  { table: 'CoachWelcomeMessageJob', column: 'client_id' },
  { table: 'CoachWelcomeMessageJob', column: 'coach_id' },
  { table: 'CoachWelcomeMessageSetting', column: 'coach_id' },
  // An owner who last edited some coach's setting: keep the coach's row.
  { table: 'CoachWelcomeMessageSetting', column: 'updated_by', op: 'detach' },
  { table: 'WorkoutReminderDelivery', column: 'client_id' },
];

/**
 * Delete the user's rows from each OPTIONAL_USER_TABLES table that exists,
 * inside the caller's erasure transaction.
 */
export async function purgeOptionalUserTables(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<ErasureStepResult[]> {
  const results: ErasureStepResult[] = [];
  for (const { table, column, op } of OPTIONAL_USER_TABLES) {
    const present = await tx.$queryRaw<Array<{ present: boolean }>>`
      SELECT to_regclass(${`public."${table}"`}) IS NOT NULL AS present
    `;
    if (!present[0]?.present) continue;
    if (op === 'detach') {
      const count = await tx.$executeRaw`
        UPDATE ${Prisma.raw(`"${table}"`)} SET ${Prisma.raw(`"${column}"`)} = NULL
         WHERE ${Prisma.raw(`"${column}"`)} = ${userId}
      `;
      results.push({ model: table, field: column, op: 'update', count });
    } else {
      const count = await tx.$executeRaw`
        DELETE FROM ${Prisma.raw(`"${table}"`)} WHERE ${Prisma.raw(`"${column}"`)} = ${userId}
      `;
      results.push({ model: table, field: column, op: 'delete', count });
    }
  }
  return results;
}

/**
 * RESTRICT children that are not Prisma relations, so the manifest cannot
 * reach them through a dotted path (A-608-3). Each runs before the manifest:
 * DELETE FROM child WHERE childColumn IN (SELECT id FROM parent WHERE
 * parentUserColumn = userId). Identifiers are fixed constants (never input).
 * test/account-deletion/manifest-fk-order.spec.ts reads this list.
 */
export const RESTRICT_CHILD_PRE_STEPS: ReadonlyArray<{
  childTable: string;
  childColumn: string;
  parentTable: string;
  parentUserColumn: string;
}> = [
  // A prompt source pins the sample that drove a coach prompt (RESTRICT, so
  // the sample cannot vanish under the audit trail). The person's samples go,
  // so the sources pointing at them go first, whoever's prompt they are in.
  {
    childTable: 'community_wearable_prompt_sources',
    childColumn: 'sampleId',
    parentTable: 'WearableSample',
    parentUserColumn: 'user_id',
  },
];

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface ErasureDelegate {
  deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>;
  updateMany(args: {
    where: Record<string, unknown>;
    data: Record<string, unknown>;
  }): Promise<{ count: number }>;
}

function isErasureDelegate(value: unknown): value is ErasureDelegate {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'deleteMany') === 'function' &&
    typeof Reflect.get(value, 'updateMany') === 'function'
  );
}

export function delegateKey(model: string): string {
  return model.charAt(0).toLowerCase() + model.slice(1);
}

function delegateFor(tx: Prisma.TransactionClient, model: string): ErasureDelegate {
  const candidate: unknown = Reflect.get(tx, delegateKey(model));
  if (!isErasureDelegate(candidate)) {
    throw new Error(`erasure manifest: no Prisma delegate for model ${model}`);
  }
  return candidate;
}

/** Build `{ a: { b: value } }` from the dotted path "a.b". */
export function whereForPath(path: string, value: string): Record<string, unknown> {
  const parts = path.split('.');
  let where: Record<string, unknown> = { [parts[parts.length - 1]]: value };
  for (let i = parts.length - 2; i >= 0; i -= 1) where = { [parts[i]]: where };
  return where;
}

export interface ErasureContext {
  userId: string;
  email: string;
  tombstoneEmail: string;
  now: Date;
}

export interface ErasureStepResult {
  model: string;
  field: string;
  op: 'delete' | 'update';
  count: number;
}

function resolveData(
  data: Record<string, ScrubValue>,
  ctx: ErasureContext,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === NOW) out[key] = ctx.now;
    else if (value === TOMBSTONE_EMAIL) out[key] = ctx.tombstoneEmail;
    else out[key] = value;
  }
  return out;
}

/**
 * Execute the manifest inside the finalization transaction. Any failure
 * throws, so the whole finalization rolls back and is retried (B-608-1).
 */
export async function executeErasureManifest(
  tx: Prisma.TransactionClient,
  ctx: ErasureContext,
  manifest: ReadonlyArray<ErasureEntry> = ERASURE_MANIFEST,
): Promise<ErasureStepResult[]> {
  const results: ErasureStepResult[] = [];
  // Grants on a deleted coach's media (ClientAssetGrant.media_asset_id has no
  // FK, so it cannot be filtered through a relation). The ids are read before
  // the manifest deletes the CoachMediaAsset rows; the grants go after it.
  const ownedAssets = await tx.coachMediaAsset.findMany({
    where: { coach_id: ctx.userId },
    select: { id: true },
  });

  // COACH-GONE-DELIVERY: the coach's sales that do not outlive him end as before, with their due
  // drops. A kept purchase's drops still fire for its client, except the coach's auto messages
  // (what he wrote goes, policy 1); the content they name stays. What any purchase of his already
  // delivered stays with its client too (a monthly plan that ran out in the grace included): both
  // shipped statuses, 'fired' (checkout fan-out, coach push) and 'delivered' (drip dispatcher).
  const owed = (
    await tx.$queryRaw<Array<{ client_id?: string; asset_id?: string }>>`
      SELECT p."client_user_id" AS "client_id", d."asset_id"
        FROM "ScheduledDrop" d JOIN "ClientPurchase" p ON p."id" = d."client_purchase_id"
       WHERE p."coach_user_id" = ${ctx.userId}
         AND (d."status" IN (${Prisma.join([...SHIPPED_STATUSES])}) OR ${KEPT_PURCHASE_SQL})
         AND d."asset_type" <> 'auto_message' AND d."status" NOT IN ('canceled', 'failed', 'skipped')`
  ).filter((r) => r.client_id && r.asset_id);
  const owedIds = [...new Set(owed.map((r) => r.asset_id as string))];
  // Null-safe NOT: a null reference (a standalone workout's program_id) would make
  // NOT (false OR NULL) unknown and keep a row nothing is owed for; `id` is never null.
  const owedKey = (c: string) => (c === 'id' ? { in: owedIds } : { in: owedIds, not: null });
  const coachDrops = await tx.$executeRaw`
    UPDATE "ScheduledDrop" d
       SET "status" = 'canceled', "failure_reason" = 'account deleted', "locked_at" = NULL
      FROM "ClientPurchase" p
     WHERE p."id" = d."client_purchase_id" AND p."coach_user_id" = ${ctx.userId}
       AND d."status" IN ('pending', 'due', 'dispatching')
       AND (d."asset_type" = 'auto_message' OR NOT ${KEPT_PURCHASE_SQL})`;
  results.push({
    model: 'ScheduledDrop',
    field: 'client_purchase.coach_user_id',
    op: 'update',
    count: coachDrops,
  });
  const coachSales = await tx.$executeRaw`
    UPDATE "ClientPurchase" p
       SET "entitlement_active" = false, "status" = 'canceled', "canceled_at" = ${ctx.now},
           "cancel_at_period_end" = false, "stripe_client_secret" = NULL, "stripe_ephemeral_key" = NULL
     WHERE p."coach_user_id" = ${ctx.userId} AND p."status" <> 'canceled' AND NOT ${KEPT_PURCHASE_SQL}`;
  results.push({
    model: 'ClientPurchase',
    field: 'coach_user_id',
    op: 'update',
    count: coachSales,
  });

  for (const step of RESTRICT_CHILD_PRE_STEPS) {
    const count = await tx.$executeRaw`
      DELETE FROM ${Prisma.raw(`"${step.childTable}"`)}
       WHERE ${Prisma.raw(`"${step.childColumn}"`)} IN (
         SELECT "id" FROM ${Prisma.raw(`"${step.parentTable}"`)}
          WHERE ${Prisma.raw(`"${step.parentUserColumn}"`)} = ${ctx.userId}
       )
    `;
    results.push({ model: step.childTable, field: step.childColumn, op: 'delete', count });
  }

  for (const entry of manifest) {
    const action = entry.action;
    if (action.op === 'retain') continue;
    if (entry.uuid && !UUID_RE.test(ctx.userId)) continue;
    const matchValue = entry.match === 'email' ? ctx.email : ctx.userId;
    if (!matchValue) continue;
    const keep = entry.owed && owedIds.length > 0;
    const where = {
      ...whereForPath(entry.field, matchValue),
      ...(entry.where ?? {}),
      ...(keep ? { NOT: { OR: entry.owed?.map((c) => ({ [c]: owedKey(c) })) } } : {}),
    };
    const delegate = delegateFor(tx, entry.model);
    const res =
      action.op === 'delete'
        ? await delegate.deleteMany({ where })
        : await delegate.updateMany({ where, data: resolveData(action.data, ctx) });
    results.push({ model: entry.model, field: entry.field, op: action.op, count: res.count });
  }

  // LEARN-FROZEN-MEDIA: a grant on the coach's media stays only where its
  // client keeps a lesson that still plays it (completed it, or is enrolled in
  // its course), or (COACH-GONE-DELIVERY) a purchase of that client delivered
  // it or a kept one still names it. No lesson plays a deleted media row any
  // more, so every grant on it goes, as does every other client's grant on a kept one.
  if (ownedAssets.length > 0) {
    const ids = ownedAssets.map((a) => a.id);
    const paid = owed.map((r) => `${r.client_id}:${r.asset_id}`);
    const count = await tx.$executeRaw`
      DELETE FROM "ClientAssetGrant" g
       WHERE g."media_asset_id" = ANY(${ids}::text[])
         AND NOT (g."client_id" || ':' || g."media_asset_id") = ANY(${paid}::text[])
         AND NOT EXISTS (
           SELECT 1 FROM "Lesson" l
            WHERE l."media_asset_id" = g."media_asset_id"
              AND (EXISTS (SELECT 1 FROM "LessonCompletion" c
                            WHERE c."lesson_id" = l."id" AND c."user_id" = g."client_id")
                OR EXISTS (SELECT 1 FROM "CourseModule" m
                             JOIN "CourseEnrolment" e ON e."course_id" = m."course_id"
                            WHERE m."id" = l."module_id" AND e."user_id" = g."client_id")))
    `;
    results.push({ model: 'ClientAssetGrant', field: 'media_asset_id', op: 'delete', count });
  }

  // Coach briefs are AI summaries that embed client data. Briefs of any coach
  // that reference the deleted client's id lose their generated content.
  const briefs = await tx.$executeRaw`
    UPDATE "CoachBrief"
       SET "narrative" = NULL, "brief_context" = NULL, "action_items" = NULL
     WHERE "brief_context"::text LIKE ${`%${ctx.userId}%`}
        OR "action_items"::text LIKE ${`%${ctx.userId}%`}
  `;
  results.push({ model: 'CoachBrief', field: 'brief_context', op: 'update', count: briefs });

  results.push(...(await purgeOptionalUserTables(tx, ctx.userId)));
  return results;
}
