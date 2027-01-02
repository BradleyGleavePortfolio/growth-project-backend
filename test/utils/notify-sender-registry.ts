import {
  NotificationKind,
  type NotificationKindValue,
} from '../../src/notifications/notification-kind';
import {
  CLIENT_FLAGGED_ALERT,
  SAFETY_ALERT_PUSH_BODY,
  type PushContext,
} from '../../src/notifications/push/lock-screen-copy';
import {
  MUTE_ALL_PASS,
  RENEWAL_OFFER,
  type MuteAllPass,
  type RenewalOffer,
} from '../../src/notifications/push/push-preferences';
import type { DaytimeContext } from '../../src/notifications/push/push-quiet-hours';
import type { SendVia } from './notify-sender-scan';

/**
 * KT-4 sender registry (TRAPTEST-NOTIFY-BE). One row for every function in src/ that sends a device push or
 * writes an in-app notice, with the rules it follows. src/notifications/__tests__/sender-registry.spec.ts
 * reads src/ and fails when a send site is missing here, when a row here has no send site any more, and when a
 * sender does not do what its row says. Read that spec's header before you edit this file.
 *
 * The five rules (KT-4):
 * - Mute all (`NotificationPreferences.muted`, owner #171-3): stops every device push except money kinds
 *   (MONEY_NOTIFICATION_KINDS) and a push whose context passes (MUTE_ALL_PASS, or a safety alert key of
 *   SAFETY_ALERT_PUSH_BODY, owner #168-18). It never stops an in-app row. A renewal offer (RENEWAL_OFFER,
 *   STORE-B2) is not a money pass: Mute all stops it, and it is sent only after the person's yes in the app.
 * - Quiet hours (QUIET-ZERO): nobody has any unless they picked them; then a push waits to their end in the
 *   recipient's zone unless it is urgent (quietHoursFor in push-quiet-hours.ts). With nothing picked a push at
 *   11 pm goes at once, except a reminder TGP itself makes up (`ownReminder`): it keeps to 08:00-21:00.
 * - Thread and space mute: a muted or left thread or space hears nothing from there.
 * - Block and ban: nothing crosses a block either way between the person who acted and the recipient, and a
 *   banned member causes no push.
 * - Recipient: who may get it.
 */

/** What a sender does with one rule. `n/a`: the rule has nothing to act on for this sender. */
export type Does = 'stops' | 'passes' | 'held' | 'n/a';
export interface Rule {
  does: Does;
  why: string;
  /** Set when today's code misses this rule: the KNOWN_GAPS row. */
  gap?: KnownGapId;
}

/** A push the sender queues through NotificationsService.sendPush; the funnel table in the spec sends it. */
export interface FunnelPush {
  kind: NotificationKindValue;
  /** FR-1186R2 (LO-1186R2 B2): the same type sendPush takes, so a renewal offer (RENEWAL_OFFER) can be declared. */
  context?: (PushContext & MuteAllPass & RenewalOffer & DaytimeContext) | null;
  urgent?: boolean;
  /**
   * FR-1186R2 (LO-1186R2 B2, LS-1186R2 B2): `needed` when the push goes only to a person who said yes in the
   * app (a renewal offer: plan_renewal_offers_opt_in_at). The funnel table sends it with that yes, and once
   * without it (nothing may be queued). Without this field the push needs no yes (the table checks that too).
   */
  consent?: 'needed';
  /** Mute all on: `stops` (nothing queued) or `passes` (queued). */
  muteAll: 'stops' | 'passes';
  /** Inside quiet hours the person picked: `held` (waits to their end) or `passes` (due now). */
  quietHours: 'held' | 'passes';
  /** QUIET-ZERO: TGP's own clock sends it: at 11 pm with nothing picked it waits to 08:00; any other push goes at once. */
  ownReminder?: true;
  note: string;
}

/** The senders the spec runs through their real code (see DRIVERS in the spec). */
export type DriverName =
  | 'broadcast'
  | 'churnIntervention'
  | 'scoutImport'
  | 'communityPush'
  | 'spacePush'
  | 'dunningClientPush'
  | 'heldMessage';

export interface SenderRow {
  file: string;
  fn: string;
  /** The kinds of send site the scan finds in this function (each must be found at least once). */
  via: SendVia[];
  kinds: string[];
  /** What reaches the person: `push` (device push), `inapp` (inbox row), `push row` (inbox row on the push channel). */
  sends: string;
  muteAll: Rule;
  quietHours: Rule;
  /** As FunnelPush.ownReminder, for a sender that queues through pushToUser. */
  ownReminder?: true;
  mute: Rule;
  blockBan: Rule;
  recipient: string;
  /** Pushes queued through sendPush, sent by the spec's funnel table. */
  funnel?: FunnelPush[];
  /**
   * FR-1186R2 (LS-1186R2 B1): the one sendPush kind expression this sender may pass that the scan cannot read
   * as a value (it picks the kind at run time), and why. Any other kind the scan cannot read is red.
   */
  dynamicKind?: { code: string; why: string };
  /** A driver in the spec that runs this sender's real code. */
  driver?: DriverName;
  /** Where else the behavior is driven (an existing spec), or why it is not driven here. */
  covered: string;
}

/** The funnel itself: the only places allowed to touch the push transport or write a Notification row raw. */
export interface FunnelSite {
  file: string;
  fn: string;
  via: SendVia;
  what: string;
}

export type KnownGapId =
  // FR-1192R3 (b#1192, every push through the one outbox): KG-QH-CHURN, KG-QH-SCOUT, KG-QH-COMMUNITY,
  // KG-QH-DUNNING-CLIENT, KG-QH-PAYOUT, KG-QH-TRIAL, KG-QH-WORKOUT-REMINDER and KG-HELD-BLOCK-MESSAGE are fixed
  // there and deleted here (KT-4 items 4 and 7).
  'KG-AI-SEND-PUSH';

/** An outcome the spec measures: a push sent now, a push held to 08:00 local (the end of the picked hours too), or nothing. */
export type Outcome = 'sent' | 'held' | 'none';

export interface KnownGap {
  where: string;
  rule: string;
  why: string;
  audit: string;
  /** What today's code does in the spec's case for that rule (a driven gap); undefined when not driven. */
  today?: Outcome;
  /**
   * FR-1186 (LS-1186 C1): for a gap no driver runs, the code that causes it. The spec goes red when that code
   * is gone (the gap may be fixed: check it, then delete the gap). `has` / `lacks`: send sites the scan must or
   * must not find in file:fn. `textLacks`: the file must not say this. FR-1186R2 (LO-1186R2 C2): a pushToUser
   * quiet-hours gap also lacks QuietHoursPolicy and quietHoursFor, so a fix that keeps pushToUser but adds the
   * quiet-hours check in the sender turns it red too.
   */
  tripwire?: { file: string; fn?: string; has?: SendVia; lacks?: SendVia; textLacks?: RegExp };
}

/** This PR; the AUDIT link for the gaps this registry found. */
export const THIS_PR = 'https://github.com/BradleyGleavePortfolio/growth-project-backend/pull/1186';
/**
 * FR-1192R3: pushToUser (and sendCommunityPush, which calls it) queues through PushDeliveryService.enqueue since
 * b#1192, so a push inside picked quiet hours waits for their end like every funnel push.
 */
const QH_OUTBOX: Rule = {
  does: 'held',
  why: 'held to the end of the hours the person picked by the one push outbox (b#1192): pushToUser queues it, quietHoursFor sets not_before',
};

export const KNOWN_GAPS: Record<KnownGapId, KnownGap> = {
  'KG-AI-SEND-PUSH': {
    where:
      'src/ai/gateway/materialisers/send-notification.materialiser.ts:SendNotificationMaterializer.materialize',
    rule: 'delivery funnel: a push-channel notice queues no device push',
    why: 'an approved AI draft send_notification on the push channel writes the Notification row with Prisma and never calls sendPush (LO-1180R4B C)',
    audit:
      'failing test on btest/LO-1180R4B-ai-send-notification-push @ 3cd02633, run https://github.com/BradleyGleavePortfolio/growth-project-backend/actions/runs/40929701633',
    tripwire: {
      file: 'src/ai/gateway/materialisers/send-notification.materialiser.ts',
      fn: 'SendNotificationMaterializer.materialize',
      has: 'notificationRow',
      lacks: 'sendPush',
    },
  },
};

const SAFETY_KEY = Object.keys(SAFETY_ALERT_PUSH_BODY)[0];

// Rules that repeat. Plain words; the row's own text says anything particular to it.
const MUTE_CORE: Rule = {
  does: 'stops',
  why: 'the funnel stops the push at enqueue and again at send time (pushAllowedByPreferences); the inbox row stays (owner #171-3)',
};
const MUTE_MONEY: Rule = {
  does: 'passes',
  why: 'money kind (MONEY_NOTIFICATION_KINDS, owner #171-3)',
};
const MUTE_ROW: Rule = {
  does: 'n/a',
  why: 'in-app row only; Mute all never stops a row (owner #171-3)',
};
const MUTE_NO_PUSH: Rule = {
  does: 'n/a',
  why: 'a row on the push channel shows in the inbox; no device push is sent, and Mute all never stops a row (owner #171-3)',
};
const QH_CORE: Rule = {
  does: 'held',
  why: 'held to the end of the hours the person picked, in their zone (quietHoursFor)',
};
const QH_ROW: Rule = { does: 'n/a', why: 'an inbox row makes no sound' };
const NO_MUTE: Rule = { does: 'n/a', why: 'not sent from a thread or a space' };
const NO_ACTOR: Rule = {
  does: 'n/a',
  why: 'no person acted on the recipient (a system or money event)',
};
const OWN_COACH: Rule = {
  does: 'n/a',
  why: 'coach and own client on a paid relationship; a block hides messaging only (owner 10-22), and this is not a message',
};

const ROW_NOT_DRIVEN =
  'in-app row only: the spec writes every kind through createNotification with Mute all on (row kept)';

export const FUNNEL_SITES: FunnelSite[] = [
  {
    file: 'src/notifications/notifications.service.ts',
    fn: '<module>',
    via: 'transport',
    what: 'imports the Expo SDK for the token check in pushToUser',
  },
  {
    file: 'src/notifications/notifications.service.ts',
    fn: 'NotificationsService.createNotification',
    via: 'notificationRow',
    what: 'the in-app gate: <prefix>_<channel> switches, the push-channel throttle, the push twin',
  },
  {
    file: 'src/notifications/notifications.service.ts',
    fn: 'NotificationsService.sendPush',
    via: 'transport',
    what: 'the funnel push: pushAllowedByPreferences, lock-screen copy, the zone, then PushDeliveryService.enqueue',
  },
  {
    file: 'src/notifications/notifications.service.ts',
    fn: 'NotificationsService.pushToUser',
    via: 'transport',
    what: 'checks the token, then queues through PushDeliveryService.enqueue (b#1192); the outbox worker applies quiet hours and the send-time checks (each caller is a row below)',
  },
  {
    file: 'src/notifications/push/expo-push-client.ts',
    fn: '<module>',
    via: 'transport',
    what: 'the outbox worker transport (Expo SDK)',
  },
  {
    file: 'src/notifications/push/push-delivery.service.ts',
    fn: '<module>',
    via: 'transport',
    what: 'the outbox worker (types from the Expo SDK)',
  },
  {
    file: 'src/notifications/push/push-delivery.service.ts',
    fn: 'PushDeliveryService.enqueue',
    via: 'transport',
    what: 'writes the PushOutbox row: quietHoursFor sets not_before; the send step checks Mute all again',
  },
];

/**
 * FR-1186R3: the gate fails closed. A file that imports a sender class (an emitter, CommunityNotificationsService,
 * NotificationsService) by any import form, and in which the scan reads no send of it, is red (an `unread` hit),
 * unless it is listed here with why: it only holds or hands on the class and never sends through it. Keep this
 * short; an entry the scan no longer needs is red too (sender-registry.spec.ts).
 */
export interface ImportWithoutSend {
  file: string;
  /** The class it imports (or, for an import of a whole emitter module, the module's file name). */
  name: string;
  why: string;
}

export const IMPORTS_WITHOUT_SEND: ImportWithoutSend[] = [
  {
    file: 'src/onboarding/onboarding.service.ts',
    name: 'NotificationsService',
    why: 'FLAG-PUSH-BE: hands it to pushFlaggedClientAlert (src/onboarding/flagged-join-alert.ts, registered), which pushes',
  },
  {
    file: 'src/invite-codes/invite-codes.service.ts',
    name: 'NotificationsService',
    why: 'FLAG-PUSH-BE: hands it to pushFlaggedClientAlert (src/onboarding/flagged-join-alert.ts, registered), which pushes',
  },
  {
    file: 'src/coach/command-center/churn-intervention.service.ts',
    name: 'NotificationsService',
    why: 'NUDGE-REACH-BE: hands it to sendCoachNudge (src/nudges/coach-nudge-send.ts, registered), which writes the inbox row and pushes',
  },
  {
    file: 'src/nudges/nudges.service.ts',
    name: 'NotificationsService',
    why: 'NUDGE-REACH-BE: hands it to sendCoachNudge (src/nudges/coach-nudge-send.ts, registered), which writes the inbox row and pushes',
  },
  {
    file: 'src/ai/gateway/materialisers/assign-meal-plan.materialiser.ts',
    name: 'NotificationsService',
    why: 'MEAL-PLAN-NOTICE-BE: hands it to tellMealPlanChange (src/real-meal-plans/meal-plan-notice.ts, registered), which writes the inbox row and pushes',
  },
  {
    file: 'src/real-meal-plans/real-meal-plans.service.ts',
    name: 'NotificationsService',
    why: 'MEAL-PLAN-NOTICE-BE: hands it to tellMealPlanChange (src/real-meal-plans/meal-plan-notice.ts, registered), which writes the inbox row and pushes',
  },
  {
    file: 'src/workout-builder/plan-days.service.ts',
    name: 'NotificationsService',
    why: 'PLAN-DAYS-TELL-BE: hands it to tellWorkoutChange (src/workout-builder/workout-change-notice.ts, registered), which writes the inbox row and pushes',
  },
  {
    file: 'src/scheduling/scheduling.service.ts',
    name: 'BookingEmitter',
    why: 'hands its optional BookingEmitter to the SchedulingSessionLifecycleService and the SchedulingCoachBookingService it builds; the sends are in those (registered)',
  },
  {
    file: 'src/notifications/notifications.controller.ts',
    name: 'NotificationsService',
    why: 'the inbox and preference routes: list, read, unread count, preferences, time zone; it sends nothing',
  },
  {
    file: 'src/notifications/digest-unsubscribe.controller.ts',
    name: 'NotificationsService',
    why: 'the digest unsubscribe link: updatePreferences only; it sends nothing',
  },
  {
    file: 'src/users/users.service.ts',
    name: 'NotificationsService',
    why: 'MSG-TIME-BE: tells ringWaitingMessage (src/notifications/notifications.service.ts, registered) that a first push address is there; that pushes',
  },
];

const BOOKING_KINDS = [
  'booking_requested',
  'booking_confirmed',
  'booking_declined',
  'booking_cancelled',
  'booking_rescheduled',
  'booking_reminder_24h',
  'booking_reminder_1h',
  'booking_link_needed',
  'booking_link_ready',
  'booking_request_expired',
];
const BOOKING_LATER = { scheduledAt: '2026-06-06T19:00:00.000Z', timeZone: 'America/New_York' };
const BOOKING_FUNNEL: FunnelPush[] = [
  {
    kind: NotificationKind.BOOKING_CONFIRMED,
    context: BOOKING_LATER,
    muteAll: 'stops',
    quietHours: 'held',
    note: 'a session days away waits to the end of picked hours',
  },
  {
    kind: NotificationKind.BOOKING_REMINDER_1H,
    context: BOOKING_LATER,
    muteAll: 'stops',
    quietHours: 'passes',
    note: 'the 1 h reminder is urgent by kind',
  },
];
const bookingRow = (file: string, fn: string, recipient: string): SenderRow => ({
  file,
  fn,
  via: ['emitter'],
  kinds: BOOKING_KINDS,
  sends: 'inapp + push (BookingEmitter)',
  muteAll: MUTE_CORE,
  quietHours: {
    does: 'held',
    why: 'held to the end of picked hours, except booking_reminder_1h and a booking whose session starts before that end + 2 h (quietHoursFor)',
  },
  mute: NO_MUTE,
  blockBan: OWN_COACH,
  recipient,
  funnel: BOOKING_FUNNEL,
  covered:
    'funnel table here; test/booking-emitter.spec.ts and test/scheduling-lifecycle-integrity.spec.ts drive the emitter',
});

const COMMUNITY_VIA_RELAY = (
  fn: string,
  file: string,
  kind: string,
  recipient: string,
  blockBan: Rule,
): SenderRow => ({
  file,
  fn,
  via: ['communityPush'],
  kinds: [kind],
  sends: 'push row + push (sendCommunityPush, FEATURE_COMMUNITY_PUSH)',
  muteAll: {
    does: 'stops',
    why: 'sendCommunityPush reads channelGate and skips the push when muted; the row stays',
  },
  quietHours: QH_OUTBOX,
  mute: NO_MUTE,
  blockBan,
  recipient,
  driver: 'communityPush',
  covered:
    'communityPush driver here (the shared sendCommunityPush); test/community/notifications/community-push-mute.spec.ts',
});

export const SENDERS: SenderRow[] = [
  // ── AI drafts (approved by the coach) ─────────────────────────────────────────────────────────
  {
    file: 'src/ai/gateway/materialisers/assign-workout.materialiser.ts',
    fn: 'AssignWorkoutMaterializer.materialize',
    via: ['createNotification'],
    kinds: ['workout_assigned'],
    sends: 'push row (no device push; workout_reminder_push gates the row)',
    muteAll: MUTE_NO_PUSH,
    quietHours: QH_ROW,
    mute: NO_MUTE,
    blockBan: OWN_COACH,
    recipient: 'the client on the coach roster the approved draft names',
    covered: ROW_NOT_DRIVEN,
  },
  {
    file: 'src/ai/gateway/materialisers/send-notification.materialiser.ts',
    fn: 'SendNotificationMaterializer.materialize',
    via: ['notificationRow'],
    kinds: ['free text from the draft (for example coach_nudge)'],
    sends: 'push row (channel push unless the draft says inapp); no device push',
    muteAll: {
      does: 'n/a',
      why: 'no gate runs; Mute all never stops a row (owner #171-3)',
      gap: 'KG-AI-SEND-PUSH',
    },
    quietHours: { does: 'n/a', why: 'no device push is queued', gap: 'KG-AI-SEND-PUSH' },
    mute: NO_MUTE,
    blockBan: OWN_COACH,
    recipient: 'a client on the coach roster',
    covered:
      'not driven here: LO-1180R4B C (btest/LO-1180R4B-ai-send-notification-push) holds the failing test',
  },
  // ── Requests a client sends to the coach ──────────────────────────────────────────────────────
  {
    file: 'src/copilot/copilot.service.ts',
    fn: 'CopilotService.send',
    via: ['sendPush'],
    kinds: ['coach_request_waiting'],
    sends:
      'push (one per Send that changed the row; none while another request the same client sent in the last 10 minutes waits; asked again when it goes out)',
    muteAll: MUTE_CORE,
    quietHours: QH_CORE,
    mute: NO_MUTE,
    blockBan: OWN_COACH,
    recipient:
      "the client's coach at the moment of Send; when the push goes out, a coach with no waiting request of a client they have now gets nothing",
    funnel: [
      {
        kind: NotificationKind.COACH_REQUEST_WAITING,
        muteAll: 'stops',
        quietHours: 'held',
        note: 'not money',
      },
    ],
    covered: 'funnel table here; test/copilot/coach-request-push.spec.ts drives the sender',
  },
  // ── Billing, checkout and money ───────────────────────────────────────────────────────────────
  ...['BillingService.applyTransferFailed', 'BillingService.applyPayoutFailed'].map(
    (fn): SenderRow => ({
      file: 'src/billing/billing.service.ts',
      fn,
      via: ['createNotification'],
      kinds: ['coach_alert'],
      sends: 'inapp',
      muteAll: MUTE_ROW,
      quietHours: QH_ROW,
      mute: NO_MUTE,
      blockBan: NO_ACTOR,
      recipient: 'the coach whose Stripe transfer or payout failed',
      covered: ROW_NOT_DRIVEN,
    }),
  ),
  {
    file: 'src/checkout/dunning-v2/dunning-v2.dispatcher.ts',
    fn: 'DunningV2Dispatcher.notifyCoachAllChannels',
    via: ['emitter'],
    kinds: ['coach_alert'],
    sends: 'inapp + push (CoachAlertEmitter, MUTE_ALL_PASS)',
    muteAll: {
      does: 'passes',
      why: 'the Day 7 payment alert carries MUTE_ALL_PASS (README note 1)',
    },
    quietHours: QH_CORE,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient: 'the coach of the client whose payment failed (Day 7)',
    funnel: [
      {
        kind: NotificationKind.COACH_ALERT,
        context: MUTE_ALL_PASS,
        muteAll: 'passes',
        quietHours: 'held',
        ownReminder: true,
        note: 'coach_alert with MUTE_ALL_PASS',
      },
    ],
    covered:
      'funnel table here; test/dunning-kind-fix-notification-kinds.spec.ts (Day 7 coach alert with Mute all on)',
  },
  {
    file: 'src/checkout/dunning-v2/dunning-v2.dispatcher.ts',
    fn: 'DunningV2Dispatcher.sendBlocker',
    via: ['createNotification'],
    kinds: ['dunning_blocker'],
    sends: 'inapp',
    muteAll: MUTE_ROW,
    quietHours: QH_ROW,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient: 'the client whose payment failed',
    covered: ROW_NOT_DRIVEN,
  },
  {
    file: 'src/checkout/dunning-v2/dunning-v2.dispatcher.ts',
    fn: 'DunningV2Dispatcher.sendClientPush',
    via: ['pushToUser'],
    kinds: ['dunning_payment', 'dunning_dispute (pushToUser data kinds)'],
    sends: 'push (pushToUser)',
    muteAll: { does: 'passes', why: 'money notice; pushToUser reads no preference (owner #171-3)' },
    quietHours: QH_OUTBOX,
    ownReminder: true,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient: 'the client whose payment failed',
    driver: 'dunningClientPush',
    covered:
      'dunningClientPush driver here; test/dunning-kind-fix-notification-kinds.spec.ts (Mute all on)',
  },
  {
    file: 'src/checkout/dunning-v2/coach-account-hold.service.ts',
    fn: 'CoachAccountHoldService.deliverNotice',
    via: ['emitter'],
    kinds: ['coach_alert'],
    sends: 'inapp + push (CoachAlertEmitter, MUTE_ALL_PASS)',
    muteAll: {
      does: 'passes',
      why: 'the hold notice (PF-W8) carries MUTE_ALL_PASS (money: true; README note 1)',
    },
    quietHours: QH_CORE,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient: "the coach whose Stripe account can't take a client's renewal (PF-W8)",
    funnel: [
      {
        kind: NotificationKind.COACH_ALERT,
        context: MUTE_ALL_PASS,
        muteAll: 'passes',
        quietHours: 'held',
        ownReminder: true,
        note: 'coach_alert with MUTE_ALL_PASS',
      },
    ],
    covered:
      'funnel table here; test/pf7-coach-account-hold.spec.ts (PF-W8 emits with money: true)',
  },
  {
    file: 'src/checkout/payout-notice.service.ts',
    fn: 'PayoutNoticeService.deliverInApp',
    via: ['createNotification'],
    kinds: ['coach_alert'],
    sends: 'inapp',
    muteAll: MUTE_ROW,
    quietHours: QH_ROW,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient: 'the coach a refund or dispute takes money from',
    covered: ROW_NOT_DRIVEN,
  },
  {
    file: 'src/checkout/payout-notice.service.ts',
    fn: 'PayoutNoticeService.deliverPush',
    via: ['createNotification', 'pushToUser'],
    kinds: ['coach_alert'],
    sends: 'push twin row + push (pushToUser)',
    muteAll: { does: 'passes', why: 'channelGate with MUTE_ALL_PASS (README note 1)' },
    quietHours: QH_OUTBOX,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient: 'the coach a refund or dispute takes money from',
    covered:
      'not driven here (settlement world); test/dunning-kind-fix-notification-kinds.spec.ts drives it with Mute all on',
  },
  {
    file: 'src/checkout/reconciliation-daily.cron.ts',
    fn: 'ReconciliationDailyCron.alertOwner',
    via: ['createNotification', 'pushToUser'],
    kinds: ['coach_alert'],
    sends: 'inapp + push (pushToUser)',
    muteAll: {
      does: 'passes',
      why: 'money: pushToUser route with passesMuteAll (README note 1); Mute all never stops a row',
    },
    quietHours: QH_OUTBOX,
    ownReminder: true,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient: 'the owner account (daily money check, counts only)',
    covered:
      'not driven here (reconciliation world); test/money-daily-reconciliation.spec.ts drives it',
  },
  {
    file: 'src/checkout/unpaid-choice/unpaid-alert.service.ts',
    fn: 'UnpaidAlertService.tell',
    via: ['createNotification', 'pushToUser'],
    kinds: ['coach_alert'],
    sends: 'inapp + push (pushToUser)',
    muteAll: {
      does: 'passes',
      why: 'money, as the Day 7 alert: pushToUser route with passesMuteAll (README note 1)',
    },
    quietHours: QH_OUTBOX,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient: 'the coach who has clients with an unpaid plan to choose about (once a day)',
    covered: 'not driven here (dunning world); test/rls/unpaid-alert-rls.spec.ts drives it',
  },
  {
    file: 'src/checkout/plan-renewal/plan-renewal.service.ts',
    fn: 'PlanRenewalService.advance',
    via: ['sendPush'],
    kinds: ['plan_renewal'],
    sends: 'push (no inbox row)',
    muteAll: {
      does: 'passes',
      why: 'Day 0 (the plan ended) is a money kind and passes Mute all (MONEY_NOTIFICATION_KINDS, owner #171-3); Day 1 and Day 7 are renewal offers (RENEWAL_OFFER, STORE-B2, App Store 4.5.4): Mute all stops them, and they go only to a client who said yes in the app (plan_renewal_offers_opt_in_at)',
    },
    quietHours: QH_CORE,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient:
      'the client whose plan ended; Day 1 and Day 7 only after their yes in the app (renewalOffersConsented)',
    funnel: [
      {
        kind: NotificationKind.PLAN_RENEWAL,
        muteAll: 'passes',
        quietHours: 'held',
        ownReminder: true,
        note: 'Day 0: the plan ended (money kind; needs no yes)',
      },
      {
        kind: NotificationKind.PLAN_RENEWAL,
        context: RENEWAL_OFFER,
        consent: 'needed',
        muteAll: 'stops',
        quietHours: 'held',
        ownReminder: true,
        note: 'Day 1 and Day 7: a renewal offer (STORE-B2): needs the yes, and Mute all stops it',
      },
    ],
    covered:
      'funnel table here (Day 0, and the offer with the yes, without it, and with the yes and Mute all on); test/plan-renewal.spec.ts',
  },
  {
    file: 'src/checkout/plan-renewal/switch-tell.ts',
    fn: 'tellFormerCoachTx',
    via: ['notificationRow'],
    kinds: ['coach_client_moved'],
    sends: 'inapp (Prisma row, no push)',
    muteAll: {
      does: 'n/a',
      why: 'in-app row only; Mute all never stops a row (owner #171-3; b#1132 Sol B1 made it stop reading muted)',
    },
    quietHours: QH_ROW,
    mute: NO_MUTE,
    blockBan: {
      does: 'n/a',
      why: 'tells the coach a client left; the client acted on their own plan',
    },
    recipient: "the coach the client left for TGP's house coach",
    covered: 'test/switch-tell.spec.ts',
  },
  ...(
    [
      [
        'RefundDisputeHandlerService.emitRefundCoachAlert',
        'coach_alert',
        'the coach whose client was refunded',
      ],
      [
        'RefundDisputeHandlerService.revokeFullyRefunded',
        'dunning_blocker',
        'the client whose purchase was fully refunded',
      ],
      [
        'RefundDisputeHandlerService.upsertDispute',
        'coach_alert',
        'the coach whose client opened a dispute',
      ],
    ] as const
  ).map(
    ([fn, kind, recipient]): SenderRow => ({
      file: 'src/checkout/refund-dispute-handler.service.ts',
      fn,
      via: ['createNotification'],
      kinds: [kind],
      sends: 'inapp',
      muteAll: MUTE_ROW,
      quietHours: QH_ROW,
      mute: NO_MUTE,
      blockBan: NO_ACTOR,
      recipient,
      covered: ROW_NOT_DRIVEN,
    }),
  ),
  ...(
    [
      'GuestCheckoutService.handleChargeRefunded',
      'GuestCheckoutService.handleDisputeOpened',
      'GuestCheckoutService.holdForRefund',
    ] as const
  ).map(
    (fn): SenderRow => ({
      file: 'src/storefront/guest-checkout.service.ts',
      fn,
      via: ['createNotification'],
      kinds: ['coach_alert'],
      sends: 'inapp',
      muteAll: MUTE_ROW,
      quietHours: QH_ROW,
      mute: NO_MUTE,
      blockBan: NO_ACTOR,
      recipient: 'the coach who sold the guest checkout',
      covered: ROW_NOT_DRIVEN,
    }),
  ),
  // ── Broadcasts and messaging ──────────────────────────────────────────────────────────────────
  {
    file: 'src/broadcasts/broadcast-dispatcher.service.ts',
    fn: 'BroadcastDispatcherService.deliverOne',
    via: ['emitter'],
    kinds: ['message_received'],
    sends: 'inapp + push (MessageReceivedEmitter)',
    muteAll: MUTE_CORE,
    quietHours: {
      does: 'held',
      why: 'the copy is in the chat at the picked time, at any hour; only its push waits, to the end of the hours the client picked (quietHoursFor)',
    },
    mute: {
      does: 'stops',
      why: 'a client who muted the coach thread (BroadcastThreadMuteProbe) gets the message, no row and no push',
    },
    blockBan: {
      does: 'stops',
      why: "a block either way between the client and the author or the coach settles 'skipped_blocked': no message, no row, no push",
    },
    recipient: "a client in the broadcast's segment of that coach",
    funnel: [
      {
        kind: NotificationKind.MESSAGE_RECEIVED,
        muteAll: 'stops',
        quietHours: 'held',
        note: 'not urgent',
      },
    ],
    driver: 'broadcast',
    covered:
      'broadcast driver here; test/broadcasts/dispatcher-delivery.spec.ts, test/mute-all-ordinary-senders.spec.ts',
  },
  {
    file: 'src/messaging/messaging.service.ts',
    fn: 'MessagingService.notifyNewMessage',
    via: ['emitter'],
    kinds: ['message_received'],
    sends: 'inapp + push (MessageReceivedEmitter)',
    muteAll: MUTE_CORE,
    quietHours: QH_CORE,
    mute: {
      does: 'stops',
      why: 'with messaging core v2 on, a recipient who muted the thread is told nothing (isThreadMutedFor)',
    },
    blockBan: {
      does: 'stops',
      why: 'the send path refuses a blocked pair either way (isEitherSideBlocked) before the message and the notice; a push held for quiet hours is checked again when it goes (b#1192: the emitter passes senderId, heldPushDropReason reads the block both ways)',
    },
    recipient:
      "the other side of the coach and client thread (a client's reply tells their assigned coach)",
    funnel: [
      {
        kind: NotificationKind.MESSAGE_RECEIVED,
        muteAll: 'stops',
        quietHours: 'held',
        note: 'not urgent',
      },
    ],
    driver: 'heldMessage',
    covered:
      'funnel table here; heldMessage driver here (a push held at 23:30, then a block, then the real outbox worker at 08:00 sends nothing); test/messaging/messaging-core-v2.spec.ts drives the thread mute and the send-path block',
  },
  {
    file: 'src/notifications/notifications.service.ts',
    fn: 'NotificationsService.ringWaitingMessage',
    via: ['sendPush'],
    kinds: ['message_received'],
    sends:
      'push (MSG-TIME-BE: one, when the first push address of a client arrives and a message of their coach was dropped for want of it; its inbox row is there already)',
    muteAll: MUTE_CORE,
    quietHours: QH_CORE,
    mute: {
      does: 'stops',
      why: 'coachThread is passed: with messaging core v2 on, the worker drops it for a chat its reader muted (heldPushDropReason)',
    },
    blockBan: {
      does: 'stops',
      why: 'the author and the coach are passed (otherUserId, alsoUserId): the worker drops it for a block either way with one of them (heldPushDropReason)',
    },
    recipient: 'the client whose first push address it is, about the chat with their current coach',
    funnel: [
      {
        kind: NotificationKind.MESSAGE_RECEIVED,
        muteAll: 'stops',
        quietHours: 'held',
        note: 'not urgent',
      },
    ],
    covered:
      'funnel table here; test/rls/message-minutes-rls.spec.ts drives it live with each rule in turn',
  },
  // ── Coach tools ───────────────────────────────────────────────────────────────────────────────
  {
    file: 'src/coach/brief/coach-brief.scheduler.ts',
    fn: 'CoachBriefScheduler.maybeDispatch',
    via: ['pushToUser'],
    kinds: ['coach brief (pushToUser data has no kind)'],
    sends: 'push (pushToUser)',
    muteAll: { does: 'stops', why: 'reads muted itself and sends nothing' },
    quietHours: {
      does: 'held',
      why: 'it goes at the time the coach picked (08:00 by default); hours the coach picked hold the push (quietHoursFor)',
    },
    mute: NO_MUTE,
    blockBan: { does: 'n/a', why: 'the coach is told about their own day' },
    recipient: 'the coach, once a day',
    covered: 'test/coach-brief.service.spec.ts',
  },
  {
    file: 'src/coach/coach-alerts.service.ts',
    fn: 'CoachAlertsService.tryPush',
    via: ['emitter'],
    kinds: ['coach_alert'],
    sends: 'push (CoachAlertEmitter)',
    muteAll: {
      does: 'passes',
      why: 'a safety alert (context.safetyAlert, owner #168-18); any other coach alert is muted',
    },
    quietHours: {
      does: 'passes',
      why: "urgent when the alert's severity is critical; a warning waits to the end of picked hours",
    },
    mute: NO_MUTE,
    blockBan: { does: 'n/a', why: 'a safety alert about a client must reach their coach' },
    recipient: "the client's coach",
    funnel: [
      {
        kind: NotificationKind.COACH_ALERT,
        context: { safetyAlert: SAFETY_KEY },
        urgent: true,
        muteAll: 'passes',
        quietHours: 'passes',
        note: 'critical safety alert',
      },
      {
        kind: NotificationKind.COACH_ALERT,
        context: { safetyAlert: SAFETY_KEY },
        muteAll: 'passes',
        quietHours: 'held',
        note: 'warning safety alert',
      },
      {
        kind: NotificationKind.COACH_ALERT,
        muteAll: 'stops',
        quietHours: 'held',
        ownReminder: true,
        note: 'any other coach alert',
      },
    ],
    covered:
      'funnel table here; test/dunning-kind-fix-notification-kinds.spec.ts (every safety key with Mute all on)',
  },
  {
    // NUDGE-REACH-BE: the one coach-nudge sender; both nudge routes call it
    // (ChurnInterventionService.sendIntervention and NudgesService.createForClient).
    file: 'src/nudges/coach-nudge-send.ts',
    fn: 'sendCoachNudge',
    via: ['notificationRow', 'pushToUser'],
    kinds: ['coach_nudge'],
    sends:
      'coach nudge + its inbox row written in the send transaction (full text, b#1171) + push (pushToUser, lock screen reads as a new message); the churn send and POST /coach/clients/:id/nudges',
    muteAll: {
      does: 'stops',
      why: 'muteAllStopsNudgePush reads muted; the nudge and its inbox row stay (owner #171-3)',
    },
    quietHours: QH_OUTBOX,
    mute: NO_MUTE,
    blockBan: {
      does: 'stops',
      why: 'assertPairOpen: a block either way is 403 before the nudge, the row and the push (FX-1141); a later block hides the row (inbox-block-rule.ts)',
    },
    recipient:
      "the coach's own client (the intervention names them; POST /coach/clients/:id/nudges checks coach_id first, 404 otherwise)",
    driver: 'churnIntervention',
    covered:
      'churnIntervention driver here; test/mute-all-ordinary-senders.spec.ts; test/nudge-reach-contract.spec.ts (POST /coach/clients/:id/nudges)',
  },
  {
    file: 'src/scout/scout.service.ts',
    fn: 'ScoutService.notifyComplete',
    via: ['pushToUser'],
    kinds: ['import.complete (pushToUser data kind)'],
    sends: 'push (pushToUser)',
    muteAll: { does: 'stops', why: "muteAllStops(prefs, 'import.complete', 'push')" },
    quietHours: QH_OUTBOX,
    mute: NO_MUTE,
    blockBan: { does: 'n/a', why: 'the coach is told about their own import' },
    recipient: 'the coach who ran the import',
    driver: 'scoutImport',
    covered: 'scoutImport driver here; test/mute-all-ordinary-senders.spec.ts',
  },
  {
    // FR-1192R3: b#1192 moved pushToCoach off the Expo transport onto pushToUser, so it is a sender now.
    file: 'src/notifications/notifications.service.ts',
    fn: 'NotificationsService.pushToCoach',
    via: ['pushToUser'],
    kinds: ['coach_alert'],
    sends: 'push (pushToUser)',
    muteAll: {
      does: 'stops',
      why: 'route kind coach_alert, no Mute all pass: the outbox worker reads the switch and Mute all when it sends',
    },
    quietHours: QH_OUTBOX,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient: 'the coach the caller names (no caller on main, LO-1192R2 N1)',
    covered:
      'not driven here (no caller); src/notifications/notifications-category.spec.ts drives its tap data',
  },
  // ── Community ─────────────────────────────────────────────────────────────────────────────────
  COMMUNITY_VIA_RELAY(
    'CommunityChallengesService.celebrate',
    'src/community/challenges/community-challenges.service.ts',
    'community_challenge_milestone',
    'the participant who reached the goal, by a log or by a goal the coach lowered',
    { does: 'n/a', why: "the participant's own progress" },
  ),
  COMMUNITY_VIA_RELAY(
    'CommunityDmsService.send',
    'src/community/dms/community-dms.service.ts',
    'community_dm_received',
    'the DM recipient',
    {
      does: 'stops',
      why: 'assertDmReadable refuses a blocked pair or a member who may not read the DM before the message is written',
    },
  ),
  COMMUNITY_VIA_RELAY(
    'CommunityEventsService.pushStartingSoon',
    'src/community/events/community-events.service.ts',
    'community_event_starting_soon',
    "each member who RSVP'd",
    {
      does: 'stops',
      why: "hiddenFromViewer(event creator) skips anyone in a block with the event's creator",
    },
  ),
  COMMUNITY_VIA_RELAY(
    'CommunityMessagesService.pushCohortMessage',
    'src/community/messages/community-messages.service.ts',
    'community_message_received',
    'each other active, unbanned member of the cohort (only while the space push is off)',
    {
      does: 'stops',
      why: "hiddenFromViewer(sender) skips both sides of a block; listCohortPushRecipients leaves out banned members; notify level 'quiet' is skipped",
    },
  ),
  COMMUNITY_VIA_RELAY(
    'CommunityModerationService.act',
    'src/community/moderation/community-moderation.service.ts',
    'community_moderation_action_against_me',
    'the member a moderator acted on',
    { does: 'n/a', why: 'the member must hear what a moderator did to them' },
  ),
  COMMUNITY_VIA_RELAY(
    'CommunityPostsService.addComment',
    'src/community/posts/community-posts.service.ts',
    'community_post_replied',
    'the post author, when they may still read the space (readersOf)',
    {
      does: 'stops',
      why: 'visiblePost 404s a commenter in a block with the author before the comment is written',
    },
  ),
  {
    file: 'src/community/notifications/community-notifications.service.ts',
    fn: 'CommunityNotificationsService.sendCommunityPush',
    via: ['createNotification', 'pushToUser'],
    kinds: [
      'community_dm_received',
      'community_post_replied',
      'community_event_starting_soon',
      'community_challenge_milestone',
      'community_moderation_action_against_me',
      'community_message_received',
    ],
    sends: 'push row + push (pushToUser), behind FEATURE_COMMUNITY_PUSH',
    muteAll: {
      does: 'stops',
      why: "channelGate(recipient, kind, 'push') === 'muted' skips the push; the row stays",
    },
    quietHours: QH_OUTBOX,
    mute: {
      does: 'n/a',
      why: 'the callers pick recipients (the cohort caller skips notify level quiet)',
    },
    blockBan: { does: 'n/a', why: 'the callers check blocks and bans (rows above)' },
    recipient: 'the recipient its caller names',
    driver: 'communityPush',
    covered: 'communityPush driver here; test/community/notifications/community-push-mute.spec.ts',
  },
  {
    file: 'src/community/safety/community-moderation-notices.ts',
    fn: 'writeNotice',
    via: ['notificationRow'],
    kinds: ['community_moderation_notice'],
    sends: 'inapp (Prisma row, no push)',
    muteAll: MUTE_ROW,
    quietHours: QH_ROW,
    mute: NO_MUTE,
    blockBan: { does: 'n/a', why: 'the member must hear what a moderator did to them' },
    recipient: 'the member a moderator hid, warned or banned',
    covered: ROW_NOT_DRIVEN,
  },
  {
    file: 'src/community/space-push/community-space-push.service.ts',
    fn: 'CommunitySpacePushService.messageStored',
    via: ['sendPush'],
    kinds: ['community_message_received'],
    sends: 'push (no inbox row), behind FEATURE_COMMUNITY_SPACE_PUSH',
    muteAll: MUTE_CORE,
    quietHours: {
      does: 'held',
      why: 'held to the end of picked hours, a High alert too (not urgent)',
    },
    mute: {
      does: 'stops',
      why: 'a left space, a space set to off, and a muted or left thread hear nothing (a muted thread still hears a High alert); planned again at send time',
    },
    blockBan: {
      does: 'stops',
      why: 'a block either way with the sender, and a banned sender or reader, stop it at enqueue and again at send time (space-push-still-due.ts)',
    },
    recipient: 'everyone who may read the space now, minus the sender',
    funnel: [
      {
        kind: NotificationKind.COMMUNITY_MESSAGE_RECEIVED,
        muteAll: 'stops',
        quietHours: 'held',
        note: 'space chat push',
      },
    ],
    driver: 'spacePush',
    covered:
      'spacePush driver here (send-time rules); test/community/notifications/space-push*.spec.ts (planning)',
  },
  // ── Engagement, nudges, digests ───────────────────────────────────────────────────────────────
  {
    file: 'src/engagement/workout-reminder.service.ts',
    fn: 'WorkoutReminderService.processClient',
    via: ['createNotification', 'pushToUser'],
    kinds: ['workout_reminder'],
    sends: 'inapp + push (pushToUser)',
    muteAll: { does: 'stops', why: 'pushAllowedByPreferences before pushToUser; the row stays' },
    quietHours: {
      does: 'held',
      why: 'it goes at 07:00, the client\'s own answer "morning" (owner, 10-30), with nothing picked; hours the client picked hold it (quietHoursFor)',
    },
    mute: NO_MUTE,
    blockBan: { does: 'n/a', why: "the client's own plan" },
    recipient: 'a client who finished onboarding, on a plan day, inside their slot window',
    covered:
      'not driven here (plan-day world); test/engagement/workout-reminder.service.spec.ts drives Mute all',
  },
  {
    file: 'src/notifications/digest.service.ts',
    fn: 'DigestService._sendCoachDigest',
    via: ['createNotification'],
    kinds: ['coach_digest'],
    sends: 'email-channel inbox row after the email',
    muteAll: { does: 'n/a', why: 'the digest email reads digest_email; the row is a record' },
    quietHours: QH_ROW,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient: 'the coach',
    covered: ROW_NOT_DRIVEN,
  },
  {
    file: 'src/notifications/nudges/nudge-engine.service.ts',
    fn: 'NudgeEngineService.deliver',
    via: ['createNotification', 'pushToUser'],
    kinds: [
      'nudge_missed_checkin',
      'nudge_streak_broken',
      'nudge_onboarding_abandoned',
      'nudge_inactive',
    ],
    sends: 'inapp + push (pushToUser) + email',
    muteAll: { does: 'stops', why: 'muteAllStops before the push and the email; the row stays' },
    quietHours: {
      does: 'held',
      why: 'the engine keeps to 08:00-21:00 (its own schedule, QuietHoursPolicy); hours the person picked hold the push (quietHoursFor)',
    },
    ownReminder: true,
    mute: NO_MUTE,
    blockBan: { does: 'n/a', why: "the user's own activity" },
    recipient: 'the user a detector picks (README note 3)',
    covered: 'test/nudge-v1-engine.spec.ts',
  },
  {
    file: 'src/notifications/coach-first-payment.service.ts',
    fn: 'CoachFirstPaymentService.claimAndNotify',
    via: ['emitter'],
    kinds: ['first_payment'],
    sends:
      'inapp + hidden push twin row + a device push through sendPush (FirstPaymentEmitter, b#1169)',
    muteAll: MUTE_MONEY,
    quietHours: QH_CORE,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient:
      "the coach, once, on their first client's first payment (the CoachFirstPaymentNotification ledger)",
    funnel: [
      {
        kind: NotificationKind.FIRST_PAYMENT,
        muteAll: 'passes',
        quietHours: 'held',
        note: 'money kind',
      },
    ],
    covered:
      'funnel table here; test/first-payment-push.spec.ts, test/first-payment-notice-savepoint.spec.ts',
  },
  // ── Emitters (the shared writers; the rows above name their callers) ──────────────────────────
  {
    file: 'src/notifications/emitters/booking.emitter.ts',
    fn: 'BookingEmitter.deliver',
    via: ['createNotification', 'sendPush'],
    kinds: BOOKING_KINDS,
    sends: 'inapp + push',
    muteAll: MUTE_CORE,
    quietHours: {
      does: 'held',
      why: 'held to the end of picked hours, except booking_reminder_1h and a session before that end + 2 h',
    },
    mute: NO_MUTE,
    blockBan: OWN_COACH,
    recipient: 'the coach and the client of the session (its callers below)',
    funnel: BOOKING_FUNNEL,
    dynamicKind: {
      code: 'args.kind',
      why: 'each BookingEmitter.emit* method passes its own booking kind; BOOKING_FUNNEL has an entry for each',
    },
    covered: 'funnel table here; test/booking-emitter.spec.ts',
  },
  ...(
    [
      [
        'build-week-day-unlocked',
        'BuildWeekDayUnlockedEmitter.emit',
        NotificationKind.BUILD_WEEK_DAY_UNLOCKED,
      ],
      ['checkin-submitted', 'CheckinSubmittedEmitter.emit', NotificationKind.CHECKIN_SUBMITTED],
      ['milestone-reached', 'MilestoneReachedEmitter.emit', NotificationKind.MILESTONE_REACHED],
      ['missed-checkin', 'MissedCheckinEmitter.emit', NotificationKind.MISSED_CHECKIN],
      ['weight-trend-alert', 'WeightTrendAlertEmitter.emit', NotificationKind.WEIGHT_TREND_ALERT],
    ] as const
  ).map(
    ([name, fn, kind]): SenderRow => ({
      file: `src/notifications/emitters/${name}.emitter.ts`,
      fn,
      via: ['createNotification', 'sendPush'],
      kinds: [kind],
      sends: 'inapp + push',
      muteAll: MUTE_CORE,
      quietHours: QH_CORE,
      mute: NO_MUTE,
      blockBan: { does: 'n/a', why: 'no caller on main' },
      recipient: 'no caller on main (README)',
      funnel: [
        {
          kind,
          muteAll: 'stops',
          quietHours: 'held',
          ...(kind === NotificationKind.MISSED_CHECKIN ||
          kind === NotificationKind.WEIGHT_TREND_ALERT
            ? { ownReminder: true as const }
            : {}),
          note: 'no caller on main',
        },
      ],
      covered: 'funnel table here',
    }),
  ),
  {
    file: 'src/notifications/emitters/coach-alert.emitter.ts',
    fn: 'CoachAlertEmitter.emit',
    via: ['createNotification', 'sendPush'],
    kinds: ['coach_alert'],
    sends: 'inapp + push',
    muteAll: {
      does: 'stops',
      why: 'stops unless the context passes: a safety alert key or MUTE_ALL_PASS',
    },
    quietHours: {
      does: 'held',
      why: 'held to the end of picked hours unless the safety alert is critical (urgent)',
    },
    mute: NO_MUTE,
    blockBan: { does: 'n/a', why: 'its callers above' },
    recipient: 'the coach its caller names',
    funnel: [
      {
        kind: NotificationKind.COACH_ALERT,
        context: { safetyAlert: SAFETY_KEY },
        urgent: true,
        muteAll: 'passes',
        quietHours: 'passes',
        note: 'critical safety alert',
      },
      {
        kind: NotificationKind.COACH_ALERT,
        context: { ...MUTE_ALL_PASS, daytime: true },
        muteAll: 'passes',
        quietHours: 'held',
        ownReminder: true,
        note: 'MUTE_ALL_PASS',
      },
      {
        kind: NotificationKind.COACH_ALERT,
        context: { daytime: true },
        muteAll: 'stops',
        quietHours: 'held',
        ownReminder: true,
        note: 'ordinary alert',
      },
    ],
    covered: 'funnel table here; test/dunning-kind-fix-notification-kinds.spec.ts',
  },
  {
    file: 'src/notifications/emitters/first-payment.emitter.ts',
    fn: 'FirstPaymentEmitter.emit',
    via: ['createNotification', 'sendPush'],
    kinds: ['first_payment'],
    sends:
      'inapp + hidden push twin row + a device push (sendPush, one per coach by its dedupe key)',
    muteAll: MUTE_MONEY,
    quietHours: QH_CORE,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient: 'the coach',
    funnel: [
      {
        kind: NotificationKind.FIRST_PAYMENT,
        muteAll: 'passes',
        quietHours: 'held',
        note: 'money kind',
      },
    ],
    covered:
      'funnel table here; test/first-payment-push.spec.ts, test/dunning-kind-fix-notification-kinds.spec.ts',
  },
  {
    file: 'src/notifications/emitters/message-received.emitter.ts',
    fn: 'MessageReceivedEmitter.emit',
    via: ['createNotification', 'sendPush'],
    kinds: ['message_received'],
    sends: 'inapp + push',
    muteAll: MUTE_CORE,
    quietHours: QH_CORE,
    mute: { does: 'n/a', why: 'its callers (MessagingService checks the thread mute)' },
    blockBan: { does: 'n/a', why: 'its callers (broadcast and messaging check blocks)' },
    recipient: 'the user its caller names',
    funnel: [
      {
        kind: NotificationKind.MESSAGE_RECEIVED,
        muteAll: 'stops',
        quietHours: 'held',
        note: 'not urgent',
      },
    ],
    covered: 'funnel table here; broadcast driver here',
  },
  // ── Onboarding safety alerts (owner #168-18) ──────────────────────────────────────────────────
  {
    file: 'src/onboarding/flagged-join-alert.ts',
    fn: 'alertCoachOfFlaggedJoinTx',
    via: ['notificationRow'],
    kinds: ['coach_alert'],
    sends: 'inapp (Prisma row); its phone notice is pushFlaggedClientAlert, after the commit',
    muteAll: {
      does: 'passes',
      why: 'safety alert: the in-app row; Mute all never stops a row (owner #168-18, #171-3)',
    },
    quietHours: QH_ROW,
    mute: NO_MUTE,
    blockBan: { does: 'n/a', why: 'a safety alert about a client must reach their coach' },
    recipient: 'the coach of a client flagged at join',
    covered: ROW_NOT_DRIVEN,
  },
  {
    file: 'src/onboarding/flagged-join-alert.ts',
    fn: 'pushFlaggedClientAlert',
    via: ['sendPush'],
    kinds: ['coach_alert'],
    sends: 'push (the phone notice of the two rows above and below; once per client and coach)',
    muteAll: {
      does: 'passes',
      why: 'a safety alert (context.safetyAlert client_flagged, owner #168-18)',
    },
    quietHours: { does: 'passes', why: 'always urgent, like a critical safety alert' },
    mute: NO_MUTE,
    blockBan: { does: 'n/a', why: 'a safety alert about a client must reach their coach' },
    recipient: 'the coach who got the note',
    funnel: [
      {
        kind: NotificationKind.COACH_ALERT,
        context: { safetyAlert: CLIENT_FLAGGED_ALERT },
        urgent: true,
        muteAll: 'passes',
        quietHours: 'passes',
        note: 'a client flagged for extra care',
      },
    ],
    covered: 'funnel table here; test/flagged-client-push.spec.ts',
  },
  {
    file: 'src/onboarding/onboarding.service.ts',
    fn: 'OnboardingService.completeOnce',
    via: ['notificationRow'],
    kinds: ['coach_alert'],
    sends: 'inapp (Prisma row); its phone notice is pushFlaggedClientAlert, after the commit',
    muteAll: {
      does: 'passes',
      why: 'safety alert: the in-app row; Mute all never stops a row (owner #168-18, #171-3)',
    },
    quietHours: QH_ROW,
    mute: NO_MUTE,
    blockBan: { does: 'n/a', why: 'a safety alert about a client must reach their coach' },
    recipient: 'the coach of a client whose onboarding answers need extra care',
    covered: ROW_NOT_DRIVEN,
  },
  // ── Packages and trials ───────────────────────────────────────────────────────────────────────
  {
    file: 'src/packages/drip-dispatcher.cron.ts',
    fn: 'DripDispatcherCron.dispatchBuyerAlert',
    via: ['createNotification', 'sendPush'],
    kinds: ['drip_released'],
    sends: 'inapp + push + push twin row',
    muteAll: MUTE_CORE,
    quietHours: QH_CORE,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient: 'the buyer of the package',
    funnel: [
      {
        kind: NotificationKind.DRIP_RELEASED,
        muteAll: 'stops',
        quietHours: 'held',
        note: 'a piece at a picked hour (not money)',
      },
      {
        kind: NotificationKind.DRIP_RELEASED,
        context: { daytime: true },
        muteAll: 'stops',
        quietHours: 'held',
        ownReminder: true,
        note: 'a piece that opens on a day, at no picked hour',
      },
    ],
    covered: 'funnel table here',
  },
  {
    file: 'src/packages/drip-dispatcher.cron.ts',
    fn: 'DripDispatcherCron.fireCoachAlert',
    via: ['createNotification'],
    kinds: ['coach_alert'],
    sends: 'inapp',
    muteAll: MUTE_ROW,
    quietHours: QH_ROW,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient: 'the coach who sold the package',
    covered: ROW_NOT_DRIVEN,
  },
  {
    file: 'src/packages/package-push.service.ts',
    fn: 'PackagePushService.dispatchInlineAlerts',
    via: ['createNotification', 'sendPush'],
    kinds: ['drip_released'],
    sends: 'inapp + push',
    muteAll: MUTE_CORE,
    quietHours: QH_CORE,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient: 'the buyer of the package',
    funnel: [
      {
        kind: NotificationKind.DRIP_RELEASED,
        muteAll: 'stops',
        quietHours: 'held',
        note: 'not money',
      },
    ],
    covered: 'funnel table here',
  },
  {
    file: 'src/packages/purchase-fanout.service.ts',
    fn: 'PurchaseFanoutService.flushCoachNewPurchaseAlert',
    via: ['createNotification', 'sendPush'],
    kinds: ['coach_new_purchase'],
    sends: 'inapp + push + push twin row',
    muteAll: MUTE_MONEY,
    quietHours: QH_CORE,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient: 'the coach who made the sale',
    funnel: [
      {
        kind: NotificationKind.COACH_NEW_PURCHASE,
        muteAll: 'passes',
        quietHours: 'held',
        note: 'money kind',
      },
    ],
    covered: 'funnel table here',
  },
  {
    file: 'src/packages/trials/trial-notice.service.ts',
    fn: 'TrialNoticeService.deliverPush',
    via: ['pushToUser'],
    kinds: ['trial_ending'],
    sends: 'push (pushToUser)',
    muteAll: { does: 'passes', why: 'money: pushAllowedByPreferences with MUTE_ALL_PASS' },
    quietHours: QH_OUTBOX,
    ownReminder: true,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient: 'the client whose trial ends',
    covered:
      'not driven here (trial world); test/b-trials-3-fix-round.spec.ts drives it with Mute all on',
  },
  {
    file: 'src/packages/trials/trial-notice.service.ts',
    fn: 'TrialNoticeService.recordNotice',
    via: ['createNotification'],
    kinds: ['trial_ending'],
    sends: 'inapp',
    muteAll: MUTE_ROW,
    quietHours: QH_ROW,
    mute: NO_MUTE,
    blockBan: NO_ACTOR,
    recipient: 'the client whose trial ends',
    covered: ROW_NOT_DRIVEN,
  },
  // ── Scheduling (BookingEmitter callers) ───────────────────────────────────────────────────────
  bookingRow(
    'src/scheduling/jobs/reminder.job.ts',
    'SessionReminderJob.runOneHourReminderSweep',
    'the coach and the client of a session in an hour',
  ),
  bookingRow(
    'src/scheduling/jobs/reminder.job.ts',
    'SessionReminderJob.runTwentyFourHourReminderSweep',
    'the coach and the client of a session tomorrow',
  ),
  bookingRow(
    'src/scheduling/jobs/request-expiry.job.ts',
    'BookingRequestExpiryJob.deliver',
    'the client whose request expired',
  ),
  ...(
    [
      ['approveSession', 'the client whose request the coach approved'],
      ['attachManualVideoLink', 'the client of the session'],
      ['cancelFollowing', 'the client of the sessions, once for all of them'],
      ['cancelSession', 'the other side of the session'],
      ['declineSession', 'the client whose request the coach declined'],
      ['promptForMissingLink', 'the coach of a session with no video link'],
      ['requestSession', 'the coach (a request) and the client (a coach booking)'],
      ['rescheduleSession', 'the other side of the session'],
    ] as const
  ).map(([fn, recipient]) =>
    bookingRow(
      'src/scheduling/scheduling-session-lifecycle.service.ts',
      `SchedulingSessionLifecycleService.${fn}`,
      recipient,
    ),
  ),
  bookingRow(
    'src/scheduling/scheduling-coach-booking.service.ts',
    'SchedulingCoachBookingService.book',
    'the client of the sessions a coach booked, once for all of them',
  ),
  // ── Meal plans ────────────────────────────────────────────────────────────────────────────────
  {
    file: 'src/real-meal-plans/meal-plan-notice.ts',
    fn: 'tellMealPlanChange',
    via: ['createNotification', 'sendPush'],
    kinds: ['meal_plan_updated', 'meal_plan_assigned'],
    sends:
      'inapp + push (at most one per client and link in 10 minutes; on tgp://plan, one per client and kind)',
    muteAll: MUTE_CORE,
    quietHours: QH_CORE,
    mute: NO_MUTE,
    blockBan: OWN_COACH,
    recipient:
      "the coach's own clients (role student, coach_id the coach) whose plan the write changed for today, or who got a new assignment; callers: RealMealPlansService updatePlan, updateTemplate, archivePlan, endAssignment, assignPlan and AssignMealPlanMaterializer.materialize",
    funnel: [
      {
        kind: NotificationKind.MEAL_PLAN_UPDATED,
        muteAll: 'stops',
        quietHours: 'held',
        note: 'not money',
      },
      {
        kind: NotificationKind.MEAL_PLAN_ASSIGNED,
        muteAll: 'stops',
        quietHours: 'held',
        note: 'not money',
      },
    ],
    dynamicKind: {
      code: 'change.kind',
      why: 'each caller passes meal_plan_updated (a change) or meal_plan_assigned (a new assignment); a funnel entry for each',
    },
    covered: 'funnel table here; test/meal-plan-notice-be.spec.ts drives every caller',
  },
  // ── Workout builder ───────────────────────────────────────────────────────────────────────────
  {
    file: 'src/workout-builder/workout-change-notice.ts',
    fn: 'tellWorkoutChange',
    via: ['createNotification', 'sendPush'],
    kinds: ['workout_updated'],
    sends:
      'inapp + push (at most one per workout in 10 minutes, none while a push for it waits; asked again when it goes out)',
    muteAll: MUTE_CORE,
    quietHours: QH_CORE,
    mute: NO_MUTE,
    blockBan: OWN_COACH,
    recipient:
      'the client whose next open workout their coach changed; caller: PlanDaysService.saveDay, only for a save that wrote',
    funnel: [
      {
        kind: NotificationKind.WORKOUT_UPDATED,
        muteAll: 'stops',
        quietHours: 'held',
        note: 'not money',
      },
    ],
    covered: 'funnel table here; test/plan-days-tell-be.spec.ts drives the caller',
  },
  ...(
    [
      [
        'src/workout-builder/program-library.service.ts',
        'ProgramLibraryService.pushProgramAssigned',
      ],
      [
        'src/workout-builder/workout-builder.service.ts',
        'WorkoutBuilderService.emitAssignmentPush',
      ],
    ] as const
  ).map(
    ([file, fn]): SenderRow => ({
      file,
      fn,
      via: ['createNotification', 'sendPush'],
      kinds: ['workout_assigned'],
      sends: 'push row + push (workout_reminder_push gates both)',
      muteAll: MUTE_CORE,
      quietHours: QH_CORE,
      mute: NO_MUTE,
      blockBan: OWN_COACH,
      recipient: "the coach's own client the workout or program is assigned to",
      funnel: [
        {
          kind: NotificationKind.WORKOUT_ASSIGNED,
          muteAll: 'stops',
          quietHours: 'held',
          note: 'not money',
        },
      ],
      covered: 'funnel table here',
    }),
  ),
];
