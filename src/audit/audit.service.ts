import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';

// Kill switch: set AUDIT_LOGGING_ENABLED=off to disable all audit writes
// without removing the call sites. Defaults to "on" (safe default — you
// should only disable this in short-lived debugging windows, not long-term).
// Audit reads via list() are unaffected — they still return the existing rows.
function auditLoggingEnabled(): boolean {
  const val = (process.env.AUDIT_LOGGING_ENABLED ?? 'on').toLowerCase();
  return val !== 'off' && val !== 'false' && val !== '0';
}

// Canonical audit-action strings. Free-form strings keep adding new actions
// cheap, but exporting the names here gives call sites and tests a single
// source of truth.
//
// Naming convention: <domain>.<event_past_tense>
// e.g. auth.login, user.role_changed, bloodwork.panel_viewed
//
// Do NOT add actions here for high-frequency non-sensitive events
// (e.g. weight logs, check-in submissions) — audit is for sensitive
// and compliance-relevant events only.
export const AuditAction = {
  // --- User / account ---
  USER_ROLE_CHANGED: 'user.role_changed',
  USER_ACCOUNT_DELETION_SCHEDULED: 'user.account_deletion_scheduled',
  USER_ACCOUNT_DELETION_CANCELED: 'user.account_deletion_canceled',
  USER_ACCOUNT_DELETED: 'user.account_deleted',
  USER_DATA_EXPORT_REQUESTED: 'user.data_export_requested',
  USER_DATA_EXPORT_FULFILLED: 'user.data_export_fulfilled',
  USER_DATA_EXPORT_FAILED: 'user.data_export_failed',

  // --- Authentication events ---
  // Captured so operators can detect brute-force, credential-stuffing, and
  // account takeover attempts by scanning the audit log per IP/actor.
  AUTH_LOGIN: 'auth.login',
  AUTH_LOGIN_FAILED: 'auth.login_failed',
  AUTH_APPLE_SIGNIN: 'auth.apple_signin',
  // Password changes log the actor and a redacted timestamp only — the
  // old/new password values are NEVER included in metadata.
  AUTH_PASSWORD_CHANGE: 'auth.password_change',
  // Biometric unlock is a privilege escalation: the device credentials
  // stand in for the user's password on subsequent opens. Log when
  // the user enables this setting so the trail is queryable if an enrolled
  // device is later reported compromised.
  AUTH_BIOMETRIC_UNLOCK_SETUP: 'auth.biometric_unlock_setup',

  // --- Coach actions ---
  COACH_PROFILE_CREATED: 'coach.profile_created',
  COACH_CLIENT_ARCHIVED: 'coach.client_archived',
  COACH_CLIENT_UNARCHIVED: 'coach.client_unarchived',
  // A coach changed one planned day of one client: the exercises, the note, or both.
  COACH_PLAN_DAY_CHANGED: 'coach.plan_day_changed',
  // Fire when a coach's roster assignment changes (add / remove client).
  COACH_ASSIGNED_CLIENT_CHANGE: 'coach.assigned_client_change',
  // Fire when a coach opens a client's timeline or summary view.
  // High-signal for privacy audits — who has looked at whose data.
  COACH_VIEWED_CLIENT_DATA: 'coach.viewed_client_data',
  // Fire when a coach takes planned workouts off a client's plan. The metadata
  // (ids, times and numbers, no words) is what brings a day back when the client finishes it
  // after all: workout-builder/planned-workout-removal.ts reads it.
  COACH_PLANNED_WORKOUTS_REMOVED: 'coach.planned_workouts_removed',

  // --- Admin PTM (Predictive Tracking Model) ---
  PTM_OUTCOME_LABELLED: 'ptm.outcome_labelled',
  // Viewing the risk board exposes churn risk scores for all enrolled
  // clients — gate this behind sampling if it becomes high-frequency.
  // See admin-ptm.service.ts for the sample-rate guard.
  PTM_RISK_BOARD_VIEW: 'ptm.risk_board_view',

  // --- Notification preferences ---
  // Any change to a user's notification preferences is logged so
  // support can audit whether a user opted out before a critical alert
  // was missed.
  NOTIFICATION_PREF_CHANGE: 'notification.pref_change',

  // --- Entitlement grants (partner C01) — $0 ClientPurchase rows created
  // by InviteGrantService (invite-code package bindings, free packages).
  ENTITLEMENT_GRANTED: 'entitlement.granted',
  ENTITLEMENT_GRANT_REVOKED: 'entitlement.grant_revoked',
  // UNPAID-CHOICE-BE: a coach removed or kept a client whose plan stayed unpaid. Ids and the choice only.
  UNPAID_PLAN_CHOSEN: 'unpaid_plan.chosen',
  /** C01 — a bound code was redeemed but the grant could not be made (attach still succeeded). */
  ENTITLEMENT_GRANT_SKIPPED: 'entitlement.grant_skipped',
  INVITE_CODE_BINDING_SET: 'invite_code.binding_set',

  // --- Billing ---
  BILLING_SUBSCRIPTION_UPDATED: 'billing.subscription_updated',
  BILLING_SUBSCRIPTION_CANCELED: 'billing.subscription_canceled',
  BILLING_INVOICE_PAID: 'billing.invoice_paid',
  BILLING_INVOICE_PAYMENT_FAILED: 'billing.invoice_payment_failed',
  // Concierge scheduling — every state transition on a CoachingSession
  // emits one of these. See docs/rfcs/142-concierge-scheduling.md.
  SESSION_REQUESTED: 'session.requested',
  // SESSIONS-REPEAT-BE: one row for a press, whatever the number of sessions.
  SESSION_BOOKED_BY_COACH: 'session.booked_by_coach',
  SESSION_APPROVED: 'session.approved',
  SESSION_DECLINED: 'session.declined',
  SESSION_RESCHEDULED: 'session.rescheduled',
  SESSION_CANCELED: 'session.canceled',
  SESSION_COMPLETED: 'session.completed',
  SESSION_NO_SHOW: 'session.no_show',
  // S-SCHED-5: a request reached its clear time without an answer (system actor).
  SESSION_EXPIRED: 'session.expired',
  SESSION_VIDEO_LINK_ATTACHED: 'session.video_link_attached',
  // CLIENT-FOLLOWS-BE: the coach saved or removed a session's recap (never the words).
  SESSION_RECAP_SAVED: 'session.recap_saved',
  SESSION_PROVIDER_CALENDAR_CREATED: 'session.provider.calendar_created',
  SESSION_PROVIDER_VIDEO_CREATED: 'session.provider.video_created',
  SESSION_PROVIDER_CANCELED: 'session.provider.canceled',
  SESSION_TYPE_CREATED: 'coach.session_type_created',
  SESSION_TYPE_UPDATED: 'coach.session_type_updated',
  COACH_AVAILABILITY_UPDATED: 'coach.availability_updated',
  COACH_AVAILABILITY_OVERRIDE_SET: 'coach.availability_override_set',
  CALENDAR_CONNECTED: 'calendar.connected',
  CALENDAR_DISCONNECTED: 'calendar.disconnected',
  // Concierge scheduling — Google Calendar adapter. One row per
  // outbound Calendar API mutation; reads do not write audit rows.
  CALENDAR_EVENT_CREATED: 'calendar.event_created',
  CALENDAR_EVENT_UPDATED: 'calendar.event_updated',
  CALENDAR_EVENT_DELETED: 'calendar.event_deleted',
  CALENDAR_WATCH_STARTED: 'calendar.watch_started',
  CALENDAR_WATCH_STOPPED: 'calendar.watch_stopped',

  // --- Bloodwork (wired in PR #103 — feat-bloodwork-rails) ---
  // Only the panel ID (not result values) appears in metadata — raw
  // lab values are redacted from the audit log to limit PII surface.
  BLOODWORK_VIEW: 'bloodwork.view',
  BLOODWORK_DISCLAIMER_ACKED: 'bloodwork.disclaimer_acked',
  BLOODWORK_ENTRY_CREATED: 'bloodwork.entry_created',
  BLOODWORK_ENTRY_UPDATED: 'bloodwork.entry_updated',

  // --- Leaderboard (wired in PR #148 — feat/phase-7c-peer-leaderboard) ---
  // Logs when a user opts in or out of the public leaderboard.
  LEADERBOARD_OPTIN_CHANGED: 'leaderboard.optin_changed',

  // --- Settings / consent (future surface) ---
  CONSENT_GRANTED: 'consent.granted',
  CONSENT_REVOKED: 'consent.revoked',

  // --- Messaging (OWNER-surface) ---
  // Owners can send and read messages on any coach's thread for support
  // / dispute investigations. Logged so the trail is queryable per OWNER.
  // metadata: { message_id, message_kind: 'text' | 'voice' }
  MESSAGE_SENT_BY_OWNER: 'messaging.sent_by_owner',
  // Logged when an OWNER opens a coach<->client thread.
  MESSAGE_THREAD_VIEWED_BY_OWNER: 'messaging.thread_viewed_by_owner',
  // Generic "message sent" action — written by both coach and client send
  // paths so unusual-volume / spam patterns are visible without joining
  // analytics. No message body in metadata, just length + voice flag.
  MESSAGE_SENT: 'messaging.sent',

  // --- Sub-coach assignment (Phase 11) ---
  SUB_COACH_CLIENT_ASSIGNED: 'sub_coach.client_assigned',
  SUB_COACH_CLIENT_REASSIGNED: 'sub_coach.client_reassigned',
  SUB_COACH_CLIENT_UNASSIGNED: 'sub_coach.client_unassigned',

  // --- Team / revenue-sharing (SOC2-material financial mutations) ---
  // Fired when a head coach enables or disables a sub-coach's revenue split.
  // previous_split_bps and new_split_bps are integer basis-points
  // (0 or 500 under current policy — i.e., 0% or 5%). Emitter is
  // team.service.ts setRevenueSharing; metadata also carries team_id,
  // actor_user_id, actor_role, and the subject sub-coach user_id.
  // Record is append-only; no PII in metadata.
  TEAM_REVENUE_SHARING_UPDATED: 'team.revenue_sharing.updated',

  // --- Roman safety route (#651, operator ruling OR-115-1) ---
  // A fixed safety template answered a client's turn (no model call). The
  // action name is deliberately neutral; the closed reason code
  // (metadata.route_reason: 'call_911' | 'call_988') is restricted-read:
  // list() never returns this action's metadata, and the account-deletion
  // manifest nulls AuditLog.metadata for the actor.
  ROMAN_SAFETY_ROUTE: 'roman.safety_route',
} as const;

export type AuditActionValue = (typeof AuditAction)[keyof typeof AuditAction];

/**
 * Actions whose metadata is restricted-read: the owner audit list returns the
 * row (who, when, which session) but never the metadata field.
 */
export const RESTRICTED_METADATA_ACTIONS: ReadonlySet<string> = new Set([
  AuditAction.ROMAN_SAFETY_ROUTE,
]);

export interface AuditWriteInput {
  action: AuditActionValue | string;
  actorId?: string | null;
  actorRole?: string | null;
  actorEmail?: string | null;
  targetUserId?: string | null;
  targetType?: string | null;
  targetId?: string | null;
  tenantCoachId?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  // IMPORTANT: never pass plaintext passwords, full lab result values,
  // payment card details, or any PII that is not essential for incident
  // investigation. Use IDs to reference records; the record itself can be
  // looked up if needed. This contract is enforced by code review (there
  // is no runtime enforcement — it would cost too much at write-path latency).
  metadata?: Record<string, unknown> | null;
}

// AuditService is the single entry point for writing immutable audit-log
// entries. It deliberately swallows write errors and logs them — a failed
// audit write must never surface as a 500 to the user, but we still want
// the failure visible in app logs (and Sentry, via the global Logger
// transport) so operators can investigate.
//
// APPEND-ONLY CONTRACT:
//   - No update* or delete* methods exist on this service.
//   - The Prisma model has no @updatedAt field.
//   - Rows are never mutated after insert; PII scrub sets FK columns
//     to NULL (ON DELETE SET NULL) but preserves the row + actor_email_snapshot.
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private prisma: PrismaService) {}

  // Single place that maps AuditWriteInput onto the AuditLog columns, so
  // `write` (best-effort) and `writeTx` (transactional, throwing) can never
  // drift apart.
  static buildRow(input: AuditWriteInput): Prisma.AuditLogUncheckedCreateInput {
    return {
      action: input.action,
      actor_id: input.actorId ?? null,
      actor_role: input.actorRole ?? null,
      actor_email_snapshot: input.actorEmail ?? null,
      target_user_id: input.targetUserId ?? null,
      target_type: input.targetType ?? null,
      target_id: input.targetId ?? null,
      tenant_coach_id: input.tenantCoachId ?? null,
      ip: input.ip ?? null,
      user_agent: input.userAgent ?? null,
      metadata: input.metadata != null ? (input.metadata as Prisma.InputJsonValue) : Prisma.DbNull,
    };
  }

  /**
   * Transactional, THROWING variant for elevations that must not exist
   * without their audit row (partner C13: signup-time coach provisioning).
   * Runs on the caller's `tx` so a failed audit insert rolls the whole
   * transaction back instead of being logged and forgotten. Deliberately
   * ignores the AUDIT_LOGGING_ENABLED kill switch — that switch exists for
   * short debugging windows on best-effort writes, not for privilege
   * changes on a public signup path.
   */
  async writeTx(tx: Prisma.TransactionClient, input: AuditWriteInput): Promise<void> {
    await tx.auditLog.create({ data: AuditService.buildRow(input) });
  }

  async write(input: AuditWriteInput): Promise<void> {
    // Kill switch: AUDIT_LOGGING_ENABLED=off disables all writes without
    // requiring call-site changes. Safe default is "on".
    if (!auditLoggingEnabled()) return;

    try {
      await this.prisma.auditLog.create({ data: AuditService.buildRow(input) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`Audit write failed for action=${input.action}: ${msg}`);
    }
  }

  // Owner-only listing used by the admin surface. Filters are intentionally
  // narrow — owners can scope by action prefix, target user, or tenant.
  // Pagination via `before` cursor (created_at) keeps the index seek tight.
  async list(params: {
    action?: string;
    targetUserId?: string;
    tenantCoachId?: string;
    before?: Date;
    limit?: number;
  }) {
    const limit = Math.min(Math.max(params.limit ?? 50, 1), 200);
    const where: Prisma.AuditLogWhereInput = {};
    if (params.action) where.action = params.action;
    if (params.targetUserId) where.target_user_id = params.targetUserId;
    if (params.tenantCoachId) where.tenant_coach_id = params.tenantCoachId;
    if (params.before) where.created_at = { lt: params.before };
    const rows = await this.prisma.auditLog.findMany({
      where,
      orderBy: { created_at: 'desc' },
      take: limit,
    });
    // OR-115-1: restricted-read metadata never leaves through the owner list.
    return rows.map((row) =>
      RESTRICTED_METADATA_ACTIONS.has(row.action) ? { ...row, metadata: null } : row,
    );
  }
}
