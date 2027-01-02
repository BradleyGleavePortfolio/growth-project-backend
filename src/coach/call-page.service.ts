import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { AuditAction, AuditService } from '../audit/audit.service';
import { closedPieces, openWorkoutsWhere } from '../checkout/dunning-v2/unpaid-plan-pieces';
import { foodsWithoutNumber } from '../food/food-not-known';
import { resolveDisplayedTargets } from '../macros/macro-calculator';
import { resolveRecipientTimeZone } from '../notifications/recipient-timezone';
import { PrismaService } from '../prisma.service';
import { WEIGH_INS_NEWEST_FIRST, WEIGH_INS_OLDEST_FIRST } from '../weight/weight-order';
import { dayMore, plannedWithin } from '../workout/planned-day';
import type { ClientNoteDto } from './call-page.dto';
import { clientWeek } from './client-week';
import { CoachService } from './coach.service';
import { dayMovements, LOGGED_WORKOUT, PLANNED_DAY, workoutsOfDay } from './not-done';

const DAY_MS = 86_400_000;
const WEEK = 7;
/** The notes that stand on the page itself; the others open with "All notes". */
const ON_PAGE = 3;
const PAGE = 50;

type Caller = { id: string; role?: string };
const day = (at: Date) => at.toISOString().slice(0, 10);
const plus = (from: string, days: number) => new Date(Date.parse(from) + days * DAY_MS);

const NOTE = { id: true, body: true, agreed: true, written_at: true } as const;
const NEWEST: Prisma.CoachClientNoteOrderByWithRelationInput[] = [
  { written_at: 'desc' },
  { id: 'desc' },
];

/**
 * CALL-PAGE: everything a coach wants to have read before the weekly call, in one answer, and the coach's private
 * notes. A note is read and written by its writer alone, and only while the client is theirs: the roster gate comes
 * first, every query names both, and the new coach of a client never learns that an earlier one wrote any. Its text is
 * never logged, sent, or handed to a model.
 */
@Injectable()
export class CallPageService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly coaches: CoachService,
  ) {}

  /** GET /coach/clients/:id/call-page. Every number is of the seven days before today, in the client's own days. */
  async getPage(caller: Caller, clientId: string, now: Date = new Date()) {
    const client = await this.open(caller, clientId);
    void this.audit.write({
      action: AuditAction.COACH_VIEWED_CLIENT_DATA,
      actorId: caller.id,
      actorRole: caller.role ?? 'coach',
      targetUserId: clientId,
      targetType: 'user',
      targetId: clientId,
      tenantCoachId: caller.id,
      metadata: { view: 'call_page' },
    });
    const [zone, shares] = await Promise.all([
      resolveRecipientTimeZone(this.prisma, clientId),
      this.coaches.loadFitnessConsents(caller.id, clientId, caller.role),
    ]);
    const { today, dayOf } = clientWeek(
      now,
      zone ?? (await resolveRecipientTimeZone(this.prisma, caller.id)) ?? 'America/Los_Angeles',
    );
    const [from, to] = [day(plus(today, -WEEK)), day(plus(today, -1))];
    const mine = { coach_id: caller.id, client_id: clientId };
    const [session, latest, agreed, total, target, food, movements, weight, checkIn] =
      await Promise.all([
        this.prisma.coachingSession.findFirst({
          where: {
            ...mine,
            status: { in: ['scheduled', 'pending_provider'] },
            end_at: { gt: now },
          },
          orderBy: [{ start_at: 'asc' }, { id: 'asc' }],
          select: { id: true, title: true, start_at: true, end_at: true },
        }),
        this.prisma.coachClientNote.findMany({
          where: { ...mine, agreed: false },
          orderBy: NEWEST,
          take: ON_PAGE,
          select: NOTE,
        }),
        this.prisma.coachClientNote.findFirst({
          where: { ...mine, agreed: true },
          orderBy: NEWEST,
          select: NOTE,
        }),
        this.prisma.coachClientNote.count({ where: mine }),
        this.prisma.macroTarget.findFirst({
          where: { client_id: clientId, archived_at: null, effective_from: { lte: now } },
          orderBy: { effective_from: 'desc' },
        }),
        shares.food ? this.food(clientId, from, to) : null,
        shares.workouts ? this.movements(clientId, from, to, dayOf) : null,
        shares.bodyMetrics ? this.weight(clientId) : null,
        shares.habitsProgress ? this.checkIn(clientId) : null,
      ]);
    // As the client's file: the coach's target, else the client's own, which follows Weigh-ins.
    const {
      source,
      fiber_g: _fiber,
      ...targets
    } = resolveDisplayedTargets(target, shares.bodyMetrics ? client.profile : null);
    return {
      client: { id: client.id, name: client.name },
      today,
      period: { from, to },
      shares: {
        workouts: shares.workouts,
        food: shares.food,
        weight: shares.bodyMetrics,
        check_ins: shares.habitsProgress,
      },
      next_session: session,
      notes: { latest, agreed, total },
      targets: source === 'unset' ? null : targets,
      food,
      movements,
      weight,
      check_in: checkIn,
    };
  }

  /** GET /coach/clients/:id/notes, newest first; `after` is the last note of the page before. */
  async listNotes(caller: Caller, clientId: string, after?: string) {
    await this.open(caller, clientId);
    const mine = { coach_id: caller.id, client_id: clientId };
    const last = after
      ? await this.prisma.coachClientNote.findFirst({ where: { ...mine, id: after }, select: NOTE })
      : null;
    if (after && !last) return { notes: [], more: false };
    const rows = await this.prisma.coachClientNote.findMany({
      where: {
        ...mine,
        ...(last && {
          OR: [
            { written_at: { lt: last.written_at } },
            { written_at: last.written_at, id: { lt: last.id } },
          ],
        }),
      },
      orderBy: NEWEST,
      take: PAGE + 1,
      select: NOTE,
    });
    return { notes: rows.slice(0, PAGE), more: rows.length > PAGE };
  }

  async saveNote(
    caller: Caller,
    clientId: string,
    id: string,
    dto: ClientNoteDto,
    now: Date = new Date(),
  ) {
    await this.open(caller, clientId);
    const mine = { id, coach_id: caller.id, client_id: clientId };
    const change = () =>
      this.prisma.coachClientNote.updateMany({
        where: mine,
        data: { body: dto.body, ...(dto.agreed !== undefined && { agreed: dto.agreed }) },
      });
    if ((await change()).count === 0) {
      const written = dto.written_at ? new Date(dto.written_at) : now;
      const { count } = await this.prisma.coachClientNote.createMany({
        data: {
          ...mine,
          body: dto.body,
          agreed: dto.agreed ?? false,
          written_at: written > now ? now : written,
        },
        skipDuplicates: true,
      });
      // The same note arrived a moment ago; or the id is a note of somebody else, which is not told.
      if (count === 0 && (await change()).count === 0)
        throw new NotFoundException('Note not found');
    }
    return this.prisma.coachClientNote.findFirstOrThrow({ where: mine, select: NOTE });
  }

  /** A note that is gone already was deleted, too: the phone may send it twice. */
  async deleteNote(caller: Caller, clientId: string, id: string) {
    await this.open(caller, clientId);
    await this.prisma.coachClientNote.deleteMany({
      where: { id, coach_id: caller.id, client_id: clientId },
    });
    return { id, deleted: true };
  }

  /** The rule of getClientWeek: the caller's client now, else 404. The platform's owner, too, opens only their own. */
  private async open(caller: Caller, clientId: string) {
    const scope = await this.coaches.scopeClientsBy(caller.id);
    const client = await this.prisma.user.findFirst({
      where: { AND: [{ id: clientId, role: 'student', deleted_at: null }, scope] },
      select: {
        id: true,
        name: true,
        profile: {
          select: {
            macro_target_calories: true,
            macro_target_protein_g: true,
            macro_target_carbs_g: true,
            macro_target_fat_g: true,
          },
        },
      },
    });
    if (!client) throw new NotFoundException('Client not found');
    return client;
  }

  /** The average of the days with food on them; a day without any is not a day of nothing eaten. */
  private async food(clientId: string, from: string, to: string) {
    const entries = await this.prisma.loggedFoodEntry.findMany({
      where: { user_id: clientId, date: { gte: new Date(from), lte: new Date(to) } },
      select: {
        date: true,
        quantity_multiplier: true,
        food_item: { select: { calories: true, protein_g: true, carbs_g: true, fat_g: true } },
      },
    });
    const logged_days = new Set(entries.map((e) => day(e.date))).size;
    const average = (key: 'calories' | 'protein_g' | 'carbs_g' | 'fat_g') =>
      Math.round(
        entries.reduce(
          (sum, e) => sum + (e.food_item[key] ?? 0) * (e.quantity_multiplier || 1),
          0,
        ) / logged_days,
      );
    return {
      logged_days,
      average: logged_days
        ? {
            calories: average('calories'),
            protein_g: average('protein_g'),
            carbs_g: average('carbs_g'),
            fat_g: average('fat_g'),
          }
        : null,
      ...foodsWithoutNumber(entries),
    };
  }

  /**
   * The exercises planned for these days and those done (dayMovements), on whatever day they were done. A workout of a
   * plan that is closed for want of payment counts only when it was done; one that cannot be compared with its plan is
   * counted in `days_not_known` and nowhere else.
   */
  private async movements(clientId: string, from: string, to: string, dayOf: (at: Date) => string) {
    const open = openWorkoutsWhere(await closedPieces(this.prisma, clientId));
    const days = plannedWithin(
      await this.prisma.clientWorkoutAssignment.findMany({
        where: {
          ...open,
          client_id: clientId,
          scheduled_for: dayMore(new Date(from), plus(to, 1)),
        },
        select: { ...PLANNED_DAY, scheduled_for: true, completed_at: true },
        orderBy: [{ scheduled_for: 'asc' }, { id: 'asc' }],
      }),
      dayOf,
      from,
      to,
    );
    const ids = days.map((d) => d.id);
    const naming = workoutsOfDay(
      ids.length
        ? await this.prisma.workoutSession.findMany({
            where: { user_id: clientId, exercises: { some: { plan_assignment_id: { in: ids } } } },
            select: LOGGED_WORKOUT,
          })
        : [],
    );
    const counts = { planned: 0, done: 0, partly: 0, days_not_known: 0 };
    for (const one of days) {
      const of = dayMovements(one, naming(one.id), one.completed_at !== null);
      if (!of) counts.days_not_known += 1;
      counts.planned += of?.planned ?? 0;
      counts.done += of?.done ?? 0;
      counts.partly += of?.partly ?? 0;
    }
    return counts;
  }

  /** The newest weigh-in, and the one to hold it against: a week or more older, else the oldest there is. */
  private async weight(clientId: string) {
    const select = { date: true, weight_lbs: true } as const;
    const latest = await this.prisma.weightLog.findFirst({
      where: { user_id: clientId },
      orderBy: WEIGH_INS_NEWEST_FIRST,
      select,
    });
    if (!latest) return null;
    const week = new Date(latest.date.getTime() - WEEK * DAY_MS);
    const before =
      (await this.prisma.weightLog.findFirst({
        where: { user_id: clientId, date: { lte: week } },
        orderBy: WEIGH_INS_NEWEST_FIRST,
        select,
      })) ??
      (await this.prisma.weightLog.findFirst({
        where: { user_id: clientId, date: { lt: latest.date } },
        orderBy: WEIGH_INS_OLDEST_FIRST,
        select,
      }));
    const told = (w: { date: Date; weight_lbs: number }) => ({ ...w, date: day(w.date) });
    return { latest: told(latest), before: before && told(before) };
  }

  private async checkIn(clientId: string) {
    const last = await this.prisma.checkIn.findFirst({
      where: { user_id: clientId },
      orderBy: { date: 'desc' },
      select: {
        date: true,
        mood: true,
        energy: true,
        sleep_hours: true,
        notes: true,
        // The answers to the coach's own questions, as the timeline hands them to the same coach.
        answers: true,
      },
    });
    return last && { ...last, date: day(last.date) };
  }
}
