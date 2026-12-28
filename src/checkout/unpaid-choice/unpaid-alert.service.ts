import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type { Prisma } from '@prisma/client';
import { zonedParts } from '../../broadcasts/tz';
import { realNameOrEmpty } from '../../common/person-name';
import { firstNameOf } from '../../engagement/welcome-template';
import { UNPAID_PLANS_ROW_TYPE } from '../../notifications/current-coach-inbox';
import { usableTimeZone } from '../../notifications/local-time';
import { NotificationKind } from '../../notifications/notification-kind';
import { NotificationsService } from '../../notifications/notifications.service';
import { PrismaService } from '../../prisma.service';
import {
  COACH_ZONE_SELECT,
  DEFAULT_COACH_TIMEZONE,
  knownCoachZone,
} from '../../scheduling/coach-calendar-zone';
import { isDunningV2Enabled } from '../dunning-v2/dunning-v2.feature';
import { dunningErrorCode } from '../dunning-v2/dunning-v2.safe-error';
import { UnpaidChoiceService } from './unpaid-choice.service';

/** The page on the coach's phone. */
const SCREEN = { actionScreen: 'UnpaidChoices' };
const NEXT = 'Choose what happens next.';
/** On the coach's clock: from 9:00 AM to 8:59 PM. */
const [FIRST_HOUR, LAST_HOUR] = [9, 20];
const MINUTE = 60_000;
const APART = 12 * 60 * MINUTE;
export const COACHES_A_RUN = 500;

const ASKED = { coach: { select: COACH_ZONE_SELECT } } satisfies Prisma.UnpaidChoiceAlertInclude;
type Asked = Prisma.UnpaidChoiceAlertGetPayload<{ include: typeof ASKED }>;
interface Due {
  row: Asked;
  today: Date;
}

/**
 * UNPAID-ALERT-BE (owner #203-E232): while clients wait for the coach's choice, the coach is told once a day, one alert
 * whether one waits or ten. Only the choice or the payment ends it; to read it ends nothing. It is one row in the bell,
 * made new each day, and one push, both past Mute all like the alert of day 7. Only a coach whose phone has asked for
 * the list is told: an older build has no page the alert could open.
 */
@Injectable()
export class UnpaidAlertService {
  private readonly logger = new Logger(UnpaidAlertService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly choices: UnpaidChoiceService,
    private readonly notifications: NotificationsService,
  ) {}

  /** At 20 past: after the day 10 sweep (7 past). A run that is still going is never joined by a second one here. */
  @Cron('20 * * * *', { name: 'unpaid-plan-alert', timeZone: 'UTC', waitForCompletion: true })
  async handleCron(): Promise<void> {
    await this.quietly('the run stopped', async () => {
      const out = await this.run();
      if (out.told + out.failed > 0)
        this.logger.log(JSON.stringify({ event: 'unpaid_alert.run_completed', ...out }));
    });
  }

  async run(now = new Date(), limit = COACHES_A_RUN): Promise<{ told: number; failed: number }> {
    const out = { told: 0, failed: 0 };
    if (!isDunningV2Enabled()) return out;
    // The minute, so that 8:20 PM and 9:20 AM lie thirteen hours apart and not a moment less.
    const at = new Date(Math.floor(now.getTime() / MINUTE) * MINUTE);
    const waiting = await this.choices.waiting();
    const coach_id = { in: [...waiting.keys()] };
    await this.end({ coach_id: { notIn: coach_id.in }, last_alerted_at: { lt: at } });
    const rows = await this.prisma.unpaidChoiceAlert.findMany({
      where: { coach_id },
      include: ASKED,
    });
    // The row names a client who was answered or paid while others wait: it is read, the next alert is a new one.
    const named = await this.prisma.notification.findMany({
      where: { id: { in: rows.flatMap((r) => r.notification_id ?? []) } },
      select: { user_id: true, payload: true },
    });
    const over = named.filter(({ user_id, payload }) => {
      const id = (payload as { client_id?: string } | null)?.client_id;
      return id && !waiting.get(user_id)?.includes(id);
    });
    if (over.length)
      await this.end({ coach_id: { in: over.map((n) => n.user_id) }, last_alerted_at: { lt: at } });
    const due = [...waiting.keys()].flatMap((id): Due[] => {
      const row = rows.find((r) => r.coach_id === id);
      const today = row && this.dayToTell(row, at);
      return today ? [{ row, today }] : [];
    });
    for (const coach of due.slice(0, limit)) {
      try {
        if (await this.tell(coach, at)) out.told += 1;
      } catch (err) {
        out.failed += 1;
        this.logger.warn(`unpaid alert: a coach was not told: ${dunningErrorCode(err)}`);
      }
    }
    return out;
  }

  /** The coach's phone has the page: noted the first time it asks for the list, and never written again. */
  async asked(coach_id: string): Promise<void> {
    const data = [{ coach_id, asked_at: new Date() }];
    await this.quietly('who asked was not noted', () =>
      this.prisma.unpaidChoiceAlert.createMany({ data, skipDuplicates: true }),
    );
  }

  /** After a choice: with nobody `left` the alert is over at once, not only at the next run. */
  async chosen(coach_id: string, left: number): Promise<void> {
    if (left === 0) await this.quietly('not marked as read', () => this.end({ coach_id }));
  }

  /** Nobody waits any more: the row in the bell is read, and a later alert is a new row. */
  private async end(of: Prisma.UnpaidChoiceAlertWhereInput): Promise<void> {
    const rows = await this.prisma.unpaidChoiceAlert.findMany({
      where: { ...of, notification_id: { not: null } },
    });
    const ids = { in: rows.flatMap((r) => r.notification_id ?? []) };
    if (ids.in.length === 0) return;
    await this.prisma.$transaction([
      this.prisma.notification.updateMany({
        where: { id: ids, read_at: null },
        data: { read_at: new Date() },
      }),
      this.prisma.unpaidChoiceAlert.updateMany({
        where: { notification_id: ids },
        data: { notification_id: null },
      }),
      // Its push may still wait for a retry or for room.
      this.prisma.pushOutbox.updateMany({
        where: {
          user_id: { in: rows.map((r) => r.coach_id) },
          status: 'pending',
          dedupe_key: { startsWith: 'unpaid_choice:' },
        },
        data: { status: 'dropped', result_code: 'obsolete' },
      }),
    ]);
  }

  /**
   * The day on the coach's clock when the coach is to be told now, else null. The clock is the one the phone gave, else
   * the profile's, else Los Angeles, and it may change on a journey: a date is never used twice, nor two in 12 hours.
   */
  private dayToTell({ coach, last_alerted_on, last_alerted_at }: Asked, at: Date): Date | null {
    const phone = coach.notification_prefs;
    const zone =
      usableTimeZone(phone?.timezone_updated_at ? phone.timezone : null) ??
      usableTimeZone(knownCoachZone(coach)) ??
      DEFAULT_COACH_TIMEZONE;
    const { year, month, day, hour } = zonedParts(at, zone);
    const today = new Date(Date.UTC(year, month - 1, day));
    if (hour < FIRST_HOUR || hour > LAST_HOUR) return null;
    if (!last_alerted_on || !last_alerted_at) return today;
    const apart = at.getTime() - last_alerted_at.getTime();
    return last_alerted_on < today && apart >= APART ? today : null;
  }

  /**
   * The day is claimed by one write on the row as it was read, together with the row in the bell; of two machines one
   * wins. The push goes after that and is not tried again: what fails there stands in the bell.
   */
  private async tell({ row, today }: Due, at: Date): Promise<boolean> {
    const { coach_id, last_alerted_at } = row;
    // Asked again: the choice or the money may have come since the run began.
    const clients = (await this.choices.waiting(coach_id)).get(coach_id) ?? [];
    if (clients.length === 0) return false;
    const [client_id, ...more] = clients;
    const kind = NotificationKind.COACH_ALERT;
    const payload = more.length
      ? { title: `${clients.length} unpaid plans`, type: UNPAID_PLANS_ROW_TYPE, ...SCREEN }
      : { title: `${await this.nameOf(client_id)}'s plan is unpaid`, client_id, ...SCREEN };
    const claimed = await this.prisma.$transaction(async (tx) => {
      const [mine] = await tx.unpaidChoiceAlert.updateManyAndReturn({
        where: { coach_id, last_alerted_at },
        data: { last_alerted_on: today, last_alerted_at: at },
      });
      if (!mine) return false;
      const replaces = mine.notification_id;
      const inBell = await this.notifications.createNotification(
        { user_id: coach_id, kind, body: NEXT, payload, replaces },
        tx,
      );
      if (inBell)
        await tx.unpaidChoiceAlert.update({
          where: { coach_id },
          data: { notification_id: inBell.id },
        });
      return true;
    });
    if (!claimed) return false;
    const dedupeKey = `unpaid_choice:${coach_id}:${today.toISOString().slice(0, 10)}`;
    const title = more.length ? 'Unpaid plans' : 'Unpaid plan';
    await this.notifications.pushToUser(coach_id, title, NEXT, { kind, ...SCREEN }, undefined, {
      kind,
      passesMuteAll: true,
      dedupeKey,
    });
    return true;
  }

  private async nameOf(id: string): Promise<string> {
    const who = { where: { id }, select: { name: true, email: true } };
    const { name, email } = await this.prisma.user.findUniqueOrThrow(who);
    return firstNameOf(realNameOrEmpty(name, email)) ?? 'This client';
  }

  /** Never throws: neither the coach's own request nor the timer waits for what fails here. */
  private async quietly(what: string, work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (err) {
      this.logger.warn(`unpaid alert: ${what}: ${dunningErrorCode(err)}`);
    }
  }
}
