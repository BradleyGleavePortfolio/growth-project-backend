import { createHash } from 'node:crypto';
import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import type { CoachAlert, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { CoachAlertEmitter } from '../notifications/emitters/coach-alert.emitter';
import {
  COMMUNITY_SAFETY_TYPES,
  type CommunitySafetyType,
  placeCopyOf,
  spaceAlertCopies,
  withSpaceCopies,
} from '../community/space-safety-alerts';

// Phase 6B — Proactive Red Flag Alerts.
//
// Surface:
//   * createAlert      — called by PTM recompute (and future signal
//                        observers) to write a fresh alert row, with
//                        24h dedup so a flapping signal does not produce
//                        a notification storm.
//   * listForCoach     — paginated read for the coach inbox.
//   * acknowledge      — idempotent ack for a single alert. The coach
//                        owning the alert is the only caller permitted;
//                        a foreign coach gets NotFoundException.
//
// Push-notification delivery (AUDIT-09-125): CoachAlertEmitter writes the
// coach's inbox row and queues one device push through
// NotificationsService.sendPush, so the push honours "Mute all", the
// coach_alert switch and quiet hours, shows the fixed lock-screen copy (the
// alert text names the client and stays inside the app) and opens the
// notification center. The emitter is @Optional() so tests that construct
// CoachAlertsService(prisma) directly keep working (no push is sent).
//
// Emitters wired in this PR:
//   * risk_red_transition  — PTM recompute (src/ptm/ptm-recompute.service.ts)
//   * consecutive_misses   — CheckInsService.maybeFireConsecutiveMissesAlert
//   * streak_dropped       — CheckInsService.maybeFireStreakDroppedAlert
//   * finance_eod_gap      — federation inbound endpoint (Agent 1A dependency;
//                            see GitHub issue #144)
//
// Doctrine:
//   * Coach can only read/ack their own alerts.
//   * createAlert is fire-and-forget at the call site (the PTM
//     recompute hook wraps it in try/catch).
//   * payload is a small JSON blob with engine context; never PII.

export type CoachAlertType =
  | 'risk_red_transition'
  | 'consecutive_misses'
  | 'streak_dropped'
  | 'finance_eod_gap'
  | 'bloodwork_review'
  // The Roman safety alerts (owner 22a, 57, ROMAN-CRISIS-ALERT): Roman's
  // urgent medical safety reply, its eating-disorder safety reply, and its
  // emergency or self-harm (crisis) reply. The row holds no name and no
  // message text; payload.roman_message_id points at the client's message,
  // except on the crisis alert, which points at nothing they wrote.
  | 'roman_urgent_reply'
  | 'roman_eating_disorder_reply'
  | 'roman_crisis_reply'
  // FR-1152 (#172-5 op 2) and #DYN-E66: a space chat photo or caption the
  // photo check refused for self-harm intent or instructions, and a client's
  // community text that matched the crisis check. The row holds no photo, no
  // text and no category; a leader's copy holds only its place
  // (space-safety-alerts.ts).
  | CommunitySafetyType;

/** Roman's safety alerts: the open one stands in the client's file. */
export const ROMAN_SAFETY_ALERT_TYPES: readonly string[] = [
  'roman_urgent_reply',
  'roman_eating_disorder_reply',
  'roman_crisis_reply',
];

/** Every safety alert type: Roman's and the community's. */
export const SAFETY_ALERT_TYPES: readonly string[] = [
  ...ROMAN_SAFETY_ALERT_TYPES,
  ...COMMUNITY_SAFETY_TYPES,
];

/**
 * Owner 4 (137-8): a client's alerts are for their current coach only. Once
 * the client moves, the coach they left loses every one at once, of every
 * type: no list, read or dismiss. The one current-coach rule, used by the
 * routes here and by the Command Center; the inbox row follows it too
 * (NotificationsService.inboxWhere). FR-1152R3 B1 (owner rule D): the one
 * other way in is a leader's copy of a community safety alert, read by them
 * alone while they lead that place (spaceAlertCopies).
 */
export function currentCoachAlerts(coachId: string): Prisma.CoachAlertWhereInput {
  return { client: { coach_id: coachId } };
}

/**
 * A fixed alert id for an alert that may exist at most once per `key` (the
 * eating-disorder alert: once per Roman conversation). A second create with
 * the same id fails on the primary key, so a race cannot make two. UUID-shaped
 * (version 5 layout) because the dismiss route parses a UUID.
 */
export function onceAlertId(alertType: CoachAlertType, key: string): string {
  const h = createHash('sha256').update(`${alertType}:${key}`).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export type CoachAlertSeverity = 'info' | 'warning' | 'critical';

const DEDUP_WINDOW_HOURS = 24;
const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_BATCH_LIMIT = 50;
const MAX_BATCH_LIMIT = 200;

export interface CreateAlertInput {
  coachId: string;
  clientId: string;
  alertType: CoachAlertType;
  severity?: CoachAlertSeverity;
  message: string;
  payload?: Record<string, unknown>;
  /** onceAlertId(...): a repeat create throws the unique violation (P2002). */
  id?: string;
}

export interface ListAlertsOptions {
  coachId: string;
  acknowledged?: boolean;
  limit?: number;
  before?: Date;
}

@Injectable()
export class CoachAlertsService {
  private readonly logger = new Logger(CoachAlertsService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly alertEmitter?: CoachAlertEmitter,
  ) {}

  /**
   * Idempotent within DEDUP_WINDOW_HOURS for the same
   * (coach_id, client_id, alert_type) tuple. Returns the existing row
   * when a recent unacknowledged alert is found, otherwise inserts a
   * fresh row. The caller is expected to swallow exceptions — alert
   * creation must never bubble into a user-facing 5xx.
   *
   * Dedup pattern: identical to the risk_red_transition path. The 24h window
   * applies to every alert type except the safety alerts: each urgent or
   * crisis reply and each refused photo is its own event, so an earlier
   * unacknowledged one never hides it, and the eating-disorder alert is once
   * per conversation (`id`). A community text has a rule of its own (oncePerDay).
   */
  async createAlert(input: CreateAlertInput): Promise<CoachAlert> {
    if (input.alertType === 'community_text_safety') return process.env.MUT === 'no-limit' ? this.store(input) : this.oncePerDay(input);
    if (!SAFETY_ALERT_TYPES.includes(input.alertType)) {
      const since = new Date(Date.now() - DEDUP_WINDOW_HOURS * HOUR_MS);
      const existing = await this.prisma.coachAlert.findFirst({
        where: {
          coach_id: input.coachId,
          client_id: input.clientId,
          alert_type: input.alertType,
          acknowledged_at: null,
          created_at: { gte: since },
        },
        orderBy: { created_at: 'desc' },
      });
      if (existing) return existing;
    }
    return this.store(input);
  }

  /**
   * #DYN-E69: a person is told at most once in 24 hours about the same writer's
   * community texts, dismissed or not, from the last alert they got. The new
   * row's id is made from that last one, so of two texts at the same moment
   * only one can be stored: the other meets the primary key and tells nobody.
   */
  private async oncePerDay(input: CreateAlertInput): Promise<CoachAlert> {
    const { coachId, clientId, alertType } = input;
    const last = await this.prisma.coachAlert.findFirst({
      where: { ...(process.env.MUT === 'limit-all-readers' ? {} : { coach_id: coachId }), ...(process.env.MUT === 'limit-all-writers' ? {} : { client_id: clientId }), alert_type: alertType },
      orderBy: { created_at: 'desc' },
    });
    const since = Date.now() - DEDUP_WINDOW_HOURS * HOUR_MS;
    if (last && last.created_at.getTime() >= since) return last;
    const id = onceAlertId(alertType, `${coachId}:${clientId}:${last?.id ?? 'first'}`);
    try {
      return await this.store(process.env.MUT === 'no-lock' ? input : { ...input, id });
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code !== 'P2002') throw err;
      const told = await this.prisma.coachAlert.findFirst({ where: { id } });
      if (!told) throw err;
      return told;
    }
  }

  private async store(input: CreateAlertInput): Promise<CoachAlert> {
    const created = await this.prisma.coachAlert.create({
      data: {
        ...(input.id ? { id: input.id } : {}),
        coach_id: input.coachId,
        client_id: input.clientId,
        alert_type: input.alertType,
        severity: input.severity ?? 'warning',
        message: input.message,
        payload: (input.payload ?? null) as unknown as Prisma.InputJsonValue,
      },
    });
    await this.tryPush(created);
    return created;
  }

  async listForCoach(opts: ListAlertsOptions): Promise<CoachAlert[]> {
    const limit = clamp(opts.limit ?? DEFAULT_BATCH_LIMIT, 1, MAX_BATCH_LIMIT);
    const where: Prisma.CoachAlertWhereInput = withSpaceCopies(
      { coach_id: opts.coachId, ...currentCoachAlerts(opts.coachId) },
      await spaceAlertCopies(this.prisma, opts.coachId),
    );
    if (typeof opts.acknowledged === 'boolean') {
      where.acknowledged_at = opts.acknowledged ? { not: null } : null;
    }
    if (opts.before instanceof Date) {
      where.created_at = { lt: opts.before };
    }
    return this.prisma.coachAlert.findMany({
      where,
      orderBy: { created_at: 'desc' },
      take: limit,
    });
  }

  /**
   * Idempotent ack. A repeated call against an already-acked alert
   * returns the same row without writing again. Foreign coach calls
   * resolve into NotFoundException so we never leak alert existence.
   *
   * Race-safe: the transition is a single conditional updateMany with
   * `acknowledged_at: null` in the WHERE clause, so two concurrent
   * dismisses cannot both write distinct timestamps. If `count === 0`,
   * either the row doesn't belong to this coach or it was already
   * acknowledged; we re-read to disambiguate.
   */
  async acknowledge(alertId: string, coachId: string): Promise<CoachAlert> {
    return this.acknowledgeWhere(
      alertId,
      withSpaceCopies(
        { coach_id: coachId, ...currentCoachAlerts(coachId) },
        await spaceAlertCopies(this.prisma, coachId),
      ),
    );
  }

  /**
   * P1b (CC+SC): scoped ack for sub-coaches. CoachAlert rows are owned by
   * the HEAD coach (coach_id = head coach id), so a sub-coach dismissing an
   * alert for one of their assigned clients cannot be authorized by their
   * OWN id (the legacy `acknowledge(alertId, subCoachId)` path matched no
   * rows and 404'd). The caller (CommandCenterService) resolves the
   * SubCoachScope and passes the owner coach_id plus the set of client_ids
   * the sub-coach is assigned to; we authorize on
   * (coach_id = ownerCoachId AND client_id IN allowedClientIds). A head
   * coach passes its own id as ownerCoachId and its full roster as the
   * allowed set, so this is equivalent to the legacy ownership check for
   * head coaches — behaviour unchanged. An alert outside the allowed client
   * set still resolves to NotFoundException (no existence leak, no IDOR).
   */
  async acknowledgeForScope(
    alertId: string,
    // AQSUB: a team sub-coach passes `{ in: [head, sub-coach] }`.
    ownerCoachId: string | { in: string[] },
    allowedClientIds: string[],
    // B-R1F: a further caller rule (Roman safety alerts: current coach only).
    extra: Prisma.CoachAlertWhereInput = {},
    // FR-1152R3 B1: the caller's copies as a leader (spaceAlertCopies), also allowed.
    spaceCopies: Prisma.CoachAlertWhereInput[] = [],
  ): Promise<CoachAlert> {
    return this.acknowledgeWhere(
      alertId,
      withSpaceCopies(
        { coach_id: ownerCoachId, client_id: { in: allowedClientIds }, ...extra },
        spaceCopies,
      ),
    );
  }

  // Shared idempotent + race-safe ack core. `ownership` is the WHERE
  // fragment that decides which alerts the caller may touch; callers above
  // build it from either a raw coach_id (head/owner) or an
  // (owner coach_id + client_id IN allowed) scope (sub-coach). Foreign
  // alerts fall through to NotFoundException so we never leak existence.
  private async acknowledgeWhere(
    alertId: string,
    ownership: Prisma.CoachAlertWhereInput,
  ): Promise<CoachAlert> {
    const result = await this.prisma.coachAlert.updateMany({
      where: { ...ownership, id: alertId, acknowledged_at: null },
      data: { acknowledged_at: new Date() },
    });
    if (result.count === 0) {
      const existing = await this.prisma.coachAlert.findFirst({
        where: { ...ownership, id: alertId },
      });
      if (!existing) throw new NotFoundException('Alert not found');
      return existing;
    }
    const updated = await this.prisma.coachAlert.findFirst({
      where: { ...ownership, id: alertId },
    });
    if (!updated) throw new NotFoundException('Alert not found');
    return updated;
  }

  /**
   * OWNER-only aggregator. Optional coach filter and `since` lower bound. Never
   * a safety alert, Roman's or the community's: those go to a client's own
   * coach and a community's leaders, and to nobody at TGP (#DYN-E66).
   */
  async listAllForOwner(
    opts: {
      coachId?: string;
      since?: Date;
      limit?: number;
    } = {},
  ): Promise<CoachAlert[]> {
    const limit = clamp(opts.limit ?? DEFAULT_BATCH_LIMIT, 1, MAX_BATCH_LIMIT);
    const where: Prisma.CoachAlertWhereInput = {
      alert_type: { notIn: [...SAFETY_ALERT_TYPES].slice(process.env.MUT === 'safety-in-admin' ? 1 : 0) },
    };
    if (opts.coachId) where.coach_id = opts.coachId;
    if (opts.since instanceof Date) where.created_at = { gte: opts.since };
    return this.prisma.coachAlert.findMany({
      where,
      orderBy: { created_at: 'desc' },
      take: limit,
    });
  }

  // ── push delivery ──────────────────────────────────────────────────────
  // AUDIT-09-125: through CoachAlertEmitter (inbox row + quiet push via
  // sendPush). The old direct Expo send put the alert text (client name,
  // risk percentage) on the lock screen with the raw alert type as the body,
  // ignored "Mute all" and quiet hours, and wrote no inbox row for the tap to
  // open. The alert row is already stored; delivery never throws here.
  private async tryPush(alert: CoachAlert): Promise<void> {
    if (!this.alertEmitter) {
      // Test context — emitter not wired; alert still written to DB.
      return;
    }
    try {
      const delivery = await this.alertEmitter.emit({
        coachId: alert.coach_id,
        alertId: alert.id,
        alertType: alert.alert_type,
        message: alert.message,
        severity: alert.severity,
        clientUserId: alert.client_id,
        place: placeCopyOf(alert),
      });
      if (delivery.push !== 'sent') {
        // C-611-17: alert.message names the client; log the alert id.
        this.logger.log(
          `push not queued alert=${alert.id} type=${alert.alert_type} push=${delivery.push}`,
        );
      }
    } catch {
      // Push failure must never crash the alert-write path.
      this.logger.warn(`tryPush threw for alert=${alert.id} — alert still saved`);
    }
  }
}

function clamp(n: number, lo: number, hi: number): number {
  if (n < lo) return lo;
  if (n > hi) return hi;
  return n;
}
