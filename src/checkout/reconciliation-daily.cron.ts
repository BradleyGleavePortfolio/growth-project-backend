/**
 * MONEY-DAILY (owner, agent 199): the money check runs every day over every
 * purchase and tells the owner "clean" or "needs review".
 *
 * Once a day (11:00 UTC: 03:00 PST / 04:00 PDT, so the push lands before
 * 06:00 Pacific) one machine takes the "reconciliation-daily" CronLease row
 * until the next UTC midnight (dayLeaseUntil) and never hands it back early:
 * one run, one inbox row and one push per UTC day, however many machines tick
 * or how late a second one starts (LS-1225 B1, LO-1225 C3). It then calls ReconciliationService.runSweep in batches of BATCH with
 * staleBefore = the run's start. Every purchase checked in the run gets a
 * snapshot newer than that time, so the next batch holds only purchases not
 * yet reached. The run stops on:
 *   - a short batch (fewer than BATCH): every purchase was reached;
 *   - a batch that adds no new purchase id: every purchase left keeps
 *     failing (a check that throws writes no snapshot, so it would come back
 *     forever); the alert says the check stopped early;
 *   - the time budget (RUN_BUDGET_MS), also asked inside a batch before each
 *     purchase and each page of Stripe invoices (FIX-1225R4); the alert says
 *     the check stopped early.
 * PACE_MS between batches keeps the Stripe reads (sequential, one purchase at
 * a time inside runSweep) far below Stripe's read limit.
 *
 * When the run ends the owner-role account gets one inbox row and one push,
 * counts only: no names, no amounts, no purchase ids. No deep link: the app
 * has no money-check screen yet (the admin route is POST /v1/admin/payments/
 * reconciliation/run-sweeper).
 *
 * MONEY-NOTICE-BE (owner #203-E117, 203-D1 op 1): the day counts as finished
 * only when the run reached every purchase (nothing stopped it), read at least
 * one (ok or drift) or had none to read, and its result reached the owner:
 * the inbox row was written, whether or not a phone got the push, or his own
 * in-app setting skipped the row and the push was queued. Then the run writes
 * the day and its finish time to its lease row's cursor (dailyRecord), which
 * the status route (money-check-status.service.ts) reads. A run that is not
 * counted writes nothing and logs MONEY_DAILY_NOT_COUNTED with the reason.
 *
 * MONEY-EMAIL-BE (owner #203-E125): every run that took the lease also emails
 * the same words, counts only, through EmailService to the one address in the
 * server setting OWNER_ALERT_EMAIL (set by the owner; never in code), whether
 * or not an owner-role account exists. Once a day: the lease, plus the
 * EmailSendLog key money-check-daily:<day>, also sent as the provider's key.
 * The result also reached the owner (rule c) when the provider accepted that
 * email (status 'sent'); 'logged', 'skipped', 'failed' and a throw do not.
 * Unset or not one address: no email, MONEY_DAILY_NO_EMAIL; not accepted:
 * MONEY_DAILY_EMAIL_FAILED. No line holds the address.
 *
 * Off switch: RECONCILIATION_DAILY_ENABLED. Unset = on; only "false" turns the
 * daily run off (the admin "run the money check" button is not affected).
 * No new table: the lease and the finished-day record are one CronLease row,
 * the alert is a Notification row.
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import { ReconciliationService } from '../connect/fees/reconciliation.service';
import { EmailService } from '../email/email.service';
import { parseEmailSender } from '../email/email-sender';
import { EmailTemplateKey } from '../email/email.types';
import { NotificationsService, pushTapData } from '../notifications/notifications.service';
import { NotificationKind } from '../notifications/notification-kind';
import { MONEY_CHECK_ROW_TYPE } from '../notifications/current-coach-inbox';
import { CronLeaseService } from './cron-lease.service';

export const DAILY_JOB_NAME = 'reconciliation-daily';

/** A counted day: the run start's UTC day and when the run finished. */
export interface DailyRecord {
  day: string;
  finishedAt: Date;
}

const DAILY_RECORD = /^(\d{4}-\d{2}-\d{2})\|(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/;

/** The record on the DAILY_JOB_NAME lease row's cursor: `YYYY-MM-DD|<finish time, ISO UTC>`. */
export function dailyRecord(r: DailyRecord): string {
  return `${r.day}|${r.finishedAt.toISOString()}`;
}

/**
 * Strict: exactly dailyRecord's shape, a real calendar day and a real instant
 * (each must read back unchanged), or null. Never throws.
 */
export function parseDailyRecord(raw: string | null | undefined): DailyRecord | null {
  const m = typeof raw === 'string' ? DAILY_RECORD.exec(raw) : null;
  if (!m) return null;
  const day = new Date(`${m[1]}T00:00:00.000Z`);
  const finishedAt = new Date(m[2]);
  if (Number.isNaN(day.getTime()) || day.toISOString().slice(0, 10) !== m[1]) return null;
  if (Number.isNaN(finishedAt.getTime()) || finishedAt.toISOString() !== m[2]) return null;
  return { day: m[1], finishedAt };
}

/** 11:00 UTC = 03:00 PST / 04:00 PDT. */
export const DAILY_CRON = '0 11 * * *';
export const BATCH = 50;
export const RUN_BUDGET_MS = 45 * 60_000;
/** The shortest lease: longer than the budget, so a slow run never loses its lease mid-run. */
export const LEASE_TTL_MS = 60 * 60_000;

/**
 * The day's lease runs to the next UTC midnight (never shorter than
 * LEASE_TTL_MS). It is not released when the run ends: a second machine, or
 * a retry, later the same UTC day finds it held and does nothing.
 */
export function dayLeaseUntil(now: Date): Date {
  const nextMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return new Date(Math.max(nextMidnight, now.getTime() + LEASE_TTL_MS));
}
export const PACE_MS = 1_000;

export const DAILY_LOG_CODES = {
  disabled: 'MONEY_DAILY_DISABLED',
  lockHeld: 'MONEY_DAILY_SKIPPED_LOCK_HELD',
  lockError: 'MONEY_DAILY_LOCK_ERROR',
  failed: 'MONEY_DAILY_FAILED',
  stoppedEarly: 'MONEY_DAILY_STOPPED_EARLY',
  noOwner: 'MONEY_DAILY_NO_OWNER',
  alertFailed: 'MONEY_DAILY_ALERT_FAILED',
  /** No phone to send to (no-token, invalid-token); the inbox row still counts. */
  noDevice: 'MONEY_DAILY_NO_DEVICE',
  /** The push could not be queued; the inbox row still counts. */
  pushFailed: 'MONEY_DAILY_PUSH_FAILED',
  /** MONEY-EMAIL-BE: no email, OWNER_ALERT_EMAIL is unset or not one address (reason=unset|invalid). */
  noEmail: 'MONEY_DAILY_NO_EMAIL',
  /** MONEY-EMAIL-BE: the email was not accepted (status=failed|logged|skipped, or thrown). */
  emailFailed: 'MONEY_DAILY_EMAIL_FAILED',
  done: 'MONEY_DAILY_DONE',
  counted: 'MONEY_DAILY_COUNTED',
  notCounted: 'MONEY_DAILY_NOT_COUNTED',
} as const;

export interface DailyTally {
  checked: number;
  ok: number;
  drift: number;
  unknown: number;
  failed: number;
  /** Why the run ended before reaching every purchase, if it did. */
  stopped: 'time_limit' | 'no_progress' | 'error' | null;
}

export type DailyRunResult =
  | { ran: false; reason: 'disabled' | 'lock_held' | 'lock_error' }
  | {
      ran: true;
      verdict: 'clean' | 'needs_review';
      tally: DailyTally;
      batches: number;
      /** The result reached the owner (rule c of notCountedReason): the inbox row, the in-app-off push, or the accepted email. */
      alerted: boolean;
      /** The day was counted and its record written. */
      counted: boolean;
    };

/** Why a run that ran is not counted as a finished day. */
export type NotCountedReason = 'stopped' | 'nothing_read' | 'notice';

/**
 * MONEY-NOTICE-BE: null when the day counts, else the first rule it fails:
 * (a) the run reached every purchase; (b) it read at least one (ok or drift),
 * or there was none to read: with Stripe down every purchase is unknown or
 * failed and the run still reaches the end; (c) the result reached the owner
 * (`reachedOwner`: alertOwner's answer, or the email the provider accepted).
 */
export function notCountedReason(t: DailyTally, reachedOwner: boolean): NotCountedReason | null {
  if (t.stopped !== null) return 'stopped';
  if (t.checked > 0 && t.ok + t.drift === 0) return 'nothing_read';
  if (!reachedOwner) return 'notice';
  return null;
}

/** RECONCILIATION_DAILY_ENABLED: unset = on; only "false" turns the daily run off. */
export function reconciliationDailyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.RECONCILIATION_DAILY_ENABLED !== 'false';
}

/** OWNER_ALERT_EMAIL (MONEY-EMAIL-BE): the one address the daily result is emailed to; null when unset or not one address. */
export function ownerAlertEmail(env: NodeJS.ProcessEnv = process.env): string | null {
  return parseEmailSender(env.OWNER_ALERT_EMAIL)?.value ?? null;
}

/** Clean only when every purchase was reached and every one matched. */
export function dailyVerdict(t: DailyTally): 'clean' | 'needs_review' {
  return t.drift === 0 && t.unknown === 0 && t.failed === 0 && t.stopped === null
    ? 'clean'
    : 'needs_review';
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The alert words: counts only, nothing that names a person, an amount or a purchase. */
export function dailyAlertCopy(t: DailyTally): { title: string; body: string } {
  const verdict = dailyVerdict(t);
  const checked = `Checked ${plural(t.checked, 'purchase', 'purchases')} against Stripe.`;
  if (verdict === 'clean') {
    return {
      title: 'Money check: clean',
      body: t.checked === 0 ? 'No purchases to check today.' : `${checked} Every one matches.`,
    };
  }
  const parts: string[] = [];
  if (t.drift > 0) parts.push(`${plural(t.drift, "doesn't match", "don't match")}`);
  if (t.unknown > 0) parts.push(`${t.unknown} could not be confirmed yet`);
  if (t.failed > 0) parts.push(`${t.failed} could not be checked`);
  const sentences = [checked];
  if (parts.length > 0)
    sentences.push(`${parts.join(', ')}.`.replace(/^./, (c) => c.toUpperCase()));
  if (t.stopped === 'time_limit')
    sentences.push('The check hit its time limit before it reached every purchase.');
  if (t.stopped === 'no_progress' || t.stopped === 'error')
    sentences.push('The check stopped early before it reached every purchase.');
  return { title: 'Money check: needs review', body: sentences.join(' ') };
}

@Injectable()
export class ReconciliationDailyCron {
  private readonly logger = new Logger(ReconciliationDailyCron.name);
  private readonly holder = `${process.env.FLY_MACHINE_ID ?? hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

  constructor(
    private readonly lease: CronLeaseService,
    private readonly reconciliation: ReconciliationService,
    private readonly notifications: NotificationsService,
    private readonly prisma: PrismaService,
    // MONEY-EMAIL-BE: Nest injects it (EmailModule is global); a construction without it sends no email.
    @Optional() private readonly email?: EmailService,
  ) {}

  @Cron(DAILY_CRON, { name: DAILY_JOB_NAME, timeZone: 'UTC' })
  async tick(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    await this.runOnce();
  }

  /** One guarded run. Never throws. `pause` and `clock` are seams for tests. */
  async runOnce(
    now: Date = new Date(),
    holder: string = this.holder,
    pause: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    clock: () => number = () => Date.now(),
  ): Promise<DailyRunResult> {
    const began = clock();
    if (!reconciliationDailyEnabled()) {
      this.logger.warn(
        `${DAILY_LOG_CODES.disabled} RECONCILIATION_DAILY_ENABLED=false; the daily money check is off. The admin "run the money check" button still works.`,
      );
      return { ran: false, reason: 'disabled' };
    }
    let acquired = false;
    try {
      const ttlMs = dayLeaseUntil(now).getTime() - now.getTime();
      acquired = (await this.lease.tryAcquire(DAILY_JOB_NAME, holder, ttlMs, now)).acquired;
    } catch (err) {
      this.logger.error(
        `${DAILY_LOG_CODES.lockError} alert=true could not read the money-check lease; today's run is skipped: ${(err as Error)?.name ?? 'error'}`,
      );
      return { ran: false, reason: 'lock_error' };
    }
    if (!acquired) {
      this.logger.debug(
        `${DAILY_LOG_CODES.lockHeld} the money check already ran or is running today (UTC)`,
      );
      return { ran: false, reason: 'lock_held' };
    }
    // No release: the lease is the day's one-run record and ends at the next UTC midnight.
    const { tally, batches } = await this.sweepAll(now, pause, clock);
    const verdict = dailyVerdict(tally);
    if (tally.stopped) {
      this.logger.warn(
        `${DAILY_LOG_CODES.stoppedEarly} reason=${tally.stopped} checked=${tally.checked}`,
      );
    }
    const notified = await this.alertOwner(tally, now);
    // MONEY-EMAIL-BE: the email goes on every run that took the lease, whatever alertOwner did.
    const emailed = await this.emailOwner(tally, now);
    // Rule (c): the inbox row or the in-app-off push, or the email the provider accepted.
    const alerted = notified || emailed;
    const day = now.toISOString().slice(0, 10);
    // The finish time on the run's own clock seam: its start plus the time it took.
    const notCounted =
      notCountedReason(tally, alerted) ??
      (await this.recordDay(holder, {
        day,
        finishedAt: new Date(now.getTime() + (clock() - began)),
      }));
    // DONE, then the line that says whether the day was counted and, if not, why.
    this.logger.log(
      `${DAILY_LOG_CODES.done} verdict=${verdict} checked=${tally.checked} ok=${tally.ok} drift=${tally.drift} unknown=${tally.unknown} failed=${tally.failed} batches=${batches}`,
    );
    if (notCounted) {
      this.logger.error(
        `${DAILY_LOG_CODES.notCounted} alert=true reason=${notCounted}; the money-check status stays on the last counted day`,
      );
    } else {
      this.logger.log(`${DAILY_LOG_CODES.counted} day=${day}`);
    }
    return { ran: true, verdict, tally, batches, alerted, counted: notCounted === null };
  }

  /** Writes the counted day on this run's lease row. Never throws; null when written, else why not. */
  private async recordDay(holder: string, record: DailyRecord): Promise<string | null> {
    try {
      const written = await this.lease.writeCursor(DAILY_JOB_NAME, holder, dailyRecord(record));
      return written ? null : 'write_failed (the lease row has another holder)';
    } catch (err) {
      return `write_failed (${(err as Error)?.name ?? 'error'})`;
    }
  }

  /** Batches of BATCH until a short batch, a batch with no new id, the time budget, or an error. */
  private async sweepAll(
    runStart: Date,
    pause: (ms: number) => Promise<void>,
    clock: () => number,
  ): Promise<{ tally: DailyTally; batches: number }> {
    const deadline = clock() + RUN_BUDGET_MS;
    // Last outcome per purchase: a purchase that fails in two batches counts once.
    const seen = new Map<string, 'ok' | 'drift' | 'unknown' | 'failed'>();
    let stopped: DailyTally['stopped'] = null;
    let batches = 0;
    for (;;) {
      if (batches > 0) {
        if (clock() >= deadline) {
          stopped = 'time_limit';
          break;
        }
        await pause(PACE_MS);
      }
      let batch;
      try {
        // FIX-1225R4: the budget is also asked inside the batch, before each
        // purchase and each page of Stripe invoices (no endless paging).
        batch = await this.reconciliation.runSweep(BATCH, {
          staleBefore: runStart,
          outOfTime: () => clock() >= deadline,
        });
      } catch (err) {
        this.logger.error(
          `${DAILY_LOG_CODES.failed} alert=true a money-check batch failed; the alert reports what was checked: ${(err as Error)?.name ?? 'error'}`,
        );
        stopped = 'error';
        break;
      }
      batches += 1;
      let added = 0;
      for (const o of batch.outcomes) {
        if (!seen.has(o.purchase_id)) added += 1;
        seen.set(o.purchase_id, o.status);
      }
      if (batch.timedOut) {
        stopped = 'time_limit';
        break;
      }
      if (batch.scanned < BATCH) break;
      if (added === 0) {
        stopped = 'no_progress';
        break;
      }
    }
    const tally: DailyTally = {
      checked: seen.size,
      ok: 0,
      drift: 0,
      unknown: 0,
      failed: 0,
      stopped,
    };
    for (const status of seen.values()) tally[status] += 1;
    return { tally, batches };
  }

  /**
   * One inbox row and one push to the owner-role account. Never throws. True
   * only when the result reached him: the inbox row was written (whatever the
   * push did), or his in-app setting skipped the row and the push was queued.
   */
  private async alertOwner(tally: DailyTally, now: Date): Promise<boolean> {
    try {
      const owner = await this.prisma.user.findFirst({
        where: { role: 'owner', deleted_at: null, deletion_scheduled_at: null },
        orderBy: { created_at: 'asc' },
        select: { id: true },
      });
      if (!owner) {
        this.logger.error(
          `${DAILY_LOG_CODES.noOwner} alert=true no owner account; no inbox row or push was sent`,
        );
        return false;
      }
      const { title, body } = dailyAlertCopy(tally);
      const day = now.toISOString().slice(0, 10);
      const verdict = dailyVerdict(tally);
      // payload.title: the phone's inbox shows it as the row title (without it a coach_alert row reads "Update").
      const payload = {
        type: MONEY_CHECK_ROW_TYPE,
        title,
        verdict,
        checked: tally.checked,
        drift: tally.drift,
        unknown: tally.unknown,
        failed: tally.failed,
        day,
      };
      // null: his in-app setting for coach alerts is off, so no row (createNotification's gate).
      const row = await this.notifications.createNotification({
        user_id: owner.id,
        kind: NotificationKind.COACH_ALERT,
        body,
        payload,
        channel: 'inapp',
        // LS-1225 B3 / LO-1225 C2: the inbox keeps the whole body, the same words as the push.
        sender_words: true,
      });
      const push = await this.notifications.pushToUser(
        owner.id,
        title,
        body,
        // MONEY-TAP-BE: the tap opens the owner's Notifications list, where this day's money row is.
        {
          type: MONEY_CHECK_ROW_TYPE,
          verdict,
          ...pushTapData(NotificationKind.COACH_ALERT, undefined, undefined),
        },
        undefined,
        // Money: passes Mute all (README note 1); one push per day, a rerun never posts twice.
        // QUIET-ZERO: TGP's own daily check (11:00 UTC), so not in the owner's night.
        {
          kind: NotificationKind.COACH_ALERT,
          passesMuteAll: true,
          dedupeKey: `money_daily:${day}`,
          daytime: true,
        },
      );
      const inbox = Boolean(row);
      if (!push.delivered) {
        const gap = push.code === 'no-token' || push.code === 'invalid-token';
        this.logger.warn(
          `${gap ? DAILY_LOG_CODES.noDevice : DAILY_LOG_CODES.pushFailed} push=${push.code} inbox=${inbox ? 'written' : 'skipped'}; the money-check push was not queued`,
        );
      }
      return inbox || push.delivered;
    } catch (err) {
      this.logger.error(
        `${DAILY_LOG_CODES.alertFailed} alert=true the money-check inbox row and push could not be sent: ${(err as Error)?.name ?? 'error'}`,
      );
      return false;
    }
  }

  /**
   * MONEY-EMAIL-BE: one email, counts only (dailyAlertCopy's words), to
   * OWNER_ALERT_EMAIL. Never throws. True only when the provider accepted it
   * (status 'sent'). One per UTC day: the day's EmailSendLog key, also the
   * provider's key. Its lines name the code, the reason or status and a
   * server-owned error, never the address.
   */
  private async emailOwner(tally: DailyTally, now: Date): Promise<boolean> {
    if (!this.email) return false;
    const address = ownerAlertEmail();
    if (!address) {
      const code = DAILY_LOG_CODES.noEmail;
      const reason = process.env.OWNER_ALERT_EMAIL === undefined ? 'unset' : 'invalid';
      this.logger.warn(
        `${code} reason=${reason}; no money-check email was sent: OWNER_ALERT_EMAIL is not set to one address`,
      );
      return false;
    }
    const code = DAILY_LOG_CODES.emailFailed;
    const { title, body } = dailyAlertCopy(tally);
    const day = now.toISOString().slice(0, 10);
    const key = `money-check-daily:${day}`;
    try {
      const result = await this.email.send({
        to: address,
        template: EmailTemplateKey.MONEY_CHECK_DAILY,
        data: { subject: title, title, body, day },
        idempotencyKey: key,
        providerIdempotencyKey: key,
      });
      if (result.status === 'sent') return true;
      this.logger.warn(
        `${code} status=${result.status} error=${result.error ?? 'none'}; the money-check email was not accepted`,
      );
    } catch (err) {
      this.logger.warn(
        `${code} status=thrown error=${(err as Error)?.name ?? 'error'}; the money-check email was not accepted`,
      );
    }
    return false;
  }
}
