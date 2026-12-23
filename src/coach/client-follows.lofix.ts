import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma, SessionStatus } from '@prisma/client';
import { AuditAction, AuditService } from '../audit/audit.service';
import { resolveRecipientTimeZone } from '../notifications/recipient-timezone';
import { PrismaService } from '../prisma.service';
import { inForceWhere, planDay } from '../real-meal-plans/meal-plan-notice';
import { parseCursorId, parseCursorTime } from '../scheduling/scheduling.service';
import { CLIENT_MOVED_END_REASON } from '../scheduling/scheduling.types';
import { PROGRAM_MAX_WEEKS } from '../workout-builder/program-library.dto';
import { plannedDay } from '../workout/planned-day';
import { clientWeek } from './client-week';
import { CoachService } from './coach.service';

const DAY_MS = 86_400_000;
/** The programs, and the meal plans, shown at most. */
const MOST = 3;
const PAGE = 20;
const PAGE_MAX = 50;

/** Who set a plan or held a session, as the caller sees it. An earlier coach is never named. */
export type SetBy = 'you' | 'team' | 'earlier';
type Client = { id: string; coach_id: string | null };
/** The signed-in coach (or owner), as the controller hands them over. */
type Caller = { id: string; role?: string; ip?: string | null; userAgent?: string | null };

/** Both are answered as `scheduled`: the session stands, or took place and nobody marked it. */
const STANDING: SessionStatus[] = ['scheduled', 'pending_provider'];
const shown = (status: SessionStatus) => (STANDING.includes(status) ? 'scheduled' : status);

/**
 * The client's past sessions, for both reads: held, missed or cancelled. A request, a refusal and a lapsed request were
 * never sessions; one the client's move cancelled is not shown (owner HIST-2b). The null branch is needed: in SQL a
 * missing reason is neither equal to a value nor different from it.
 */
const pastWhere = (clientId: string, now: Date): Prisma.CoachingSessionWhereInput => ({
  client_id: clientId,
  status: { in: ['completed', 'no_show', 'canceled', ...STANDING] },
  OR: [{ end_reason: null }, { end_reason: { not: CLIENT_MOVED_END_REASON } }],
  AND: [
    { OR: [{ end_at: { lte: now } }, { status: { in: ['completed', 'no_show'] } }] },
    { OR: [{ status: { not: 'canceled' } }, { request_expires_at: null }] },
  ],
});
const byStart = (order: 'asc' | 'desc') => [{ start_at: order }, { id: order }];

const dayNumber = (day: string) => Date.parse(day) / DAY_MS;

/** The value most of the list holds; at a tie the smaller. */
function most<T extends string | number>(values: T[]): T {
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort(([a, m], [b, n]) => n - m || (a < b ? -1 : 1))[0][0];
}

/**
 * CLIENT-FOLLOWS-BE (K1 Style C, "What Jordan follows" and "Past sessions"): what a client follows now, and the
 * client's past sessions with their recaps, for the client's file in the coach's app. The gates are getClientWeek's:
 * the client must be the caller's now, else 404 before anything else is read. Sessions have no sharing switch.
 */
@Injectable()
export class ClientFollowsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly coaches: CoachService,
  ) {}

  /** GET /coach/clients/:id/follows. */
  async getFollows(caller: Caller, clientId: string, now: Date = new Date()) {
    const client = await this.open(caller, clientId, 'follows');
    const [zone, shared] = await Promise.all([
      resolveRecipientTimeZone(this.prisma, clientId),
      this.coaches.loadFitnessConsents(caller.id, clientId, caller.role),
    ]);
    const { today, dayOf } = clientWeek(
      now,
      zone ?? (await resolveRecipientTimeZone(this.prisma, caller.id)) ?? 'America/Los_Angeles',
    );
    // A colleague's next session is not sent: a coach's calendar is the coach's own.
    const mine = { client_id: clientId, coach_id: caller.id, status: { in: STANDING } };
    const [programs, meals, last, next] = await Promise.all([
      shared.workouts ? this.programsInForce(clientId, today, dayOf) : [],
      shared.food ? this.mealPlansInForce(clientId, today) : [],
      this.prisma.coachingSession.findFirst({
        where: pastWhere(clientId, now),
        orderBy: byStart('desc'),
        select: { start_at: true, status: true, coach_id: true },
      }),
      this.prisma.coachingSession.findFirst({
        where: { ...mine, end_at: { gt: now } },
        orderBy: byStart('asc'),
        select: { id: true, start_at: true, title: true, status: true },
      }),
    ]);
    const setBy = await this.setBy(caller, client, [
      ...programs.map((p) => p.by),
      ...meals.map((m) => m.assigned_by_coach_id),
      ...(last ? [last.coach_id] : []),
    ]);
    return {
      today,
      programs: programs.map(({ by, ...p }) => ({ ...p, set_by: setBy(by) })),
      meal_plans: meals.map(({ assigned_by_coach_id: by, daily_meal_plan: plan }) => ({
        id: plan.id,
        name: plan.name,
        meals: plan._count.slots,
        set_by: setBy(by),
        // Only then can the coach's app open it (RealMealPlansService.getPlan).
        mine: plan.coach_id === caller.id && !plan.archived_at,
      })),
      last_session: last && {
        start_at: last.start_at,
        status: shown(last.status),
        with: setBy(last.coach_id) ?? 'earlier',
      },
      next_session: next && { ...next, status: shown(next.status) },
    };
  }

  /** GET /coach/clients/:id/sessions/past: newest first, in the keyset pages of listSessionsForActor. */
  async getPastSessions(
    caller: Caller,
    clientId: string,
    page: { before?: string; before_id?: string; limit?: string } = {},
    now: Date = new Date(),
  ) {
    const client = await this.open(caller, clientId, 'past_sessions');
    const before = parseCursorTime(page.before, 'before');
    const beforeId = parseCursorId(page.before_id, 'before_id', before);
    const size = Number.parseInt(page.limit ?? '', 10);
    const take = Number.isNaN(size) ? PAGE : Math.min(Math.max(size, 1), PAGE_MAX);
    const where = pastWhere(clientId, now);
    const older: Prisma.CoachingSessionWhereInput[] = before ? [{ start_at: { lt: before } }] : [];
    if (before && beforeId) older.push({ start_at: before, id: { lt: beforeId } });
    const [rows, totals] = await Promise.all([
      this.prisma.coachingSession.findMany({
        where: before ? { AND: [where, { OR: older }] } : where,
        orderBy: byStart('desc'),
        take: take + 1,
        // By name: never the coach's notes, a link, a reason or the title (a coach's free text).
        select: {
          id: true,
          start_at: true,
          end_at: true,
          status: true,
          coach_id: true,
          client_recap_md: true,
        },
      }),
      before ? null : this.totals(caller, where),
    ]);
    const list = rows.slice(0, take);
    const coachIds = list.map((s) => s.coach_id);
    const setBy = await this.setBy(caller, client, coachIds);
    return {
      sessions: list.map(({ coach_id, client_recap_md, status, ...s }) => ({
        ...s,
        status: shown(status),
        with: setBy(coach_id) ?? 'earlier',
        recap: client_recap_md,
      })),
      more: rows.length > take,
      totals,
    };
  }

  private async totals(caller: Caller, where: Prisma.CoachingSessionWhereInput) {
    const sessions = this.prisma.coachingSession;
    const [all, with_you] = await Promise.all([
      sessions.aggregate({ where, _count: { _all: true }, _min: { start_at: true } }),
      sessions.count({ where: { ...where, coach_id: caller.id } }),
    ]);
    return { count: all._count._all, first_at: all._min.start_at, with_you };
  }

  /** The rule of getClientWeek: the caller's client now, else 404; then the view is logged. */
  private async open(caller: Caller, clientId: string, view: string): Promise<Client> {
    const scope = await this.coaches.scopeClientsBy(caller.id, caller.role);
    const client = await this.prisma.user.findFirst({
      where: { AND: [{ id: clientId, role: 'student', deleted_at: null }, scope] },
      select: { id: true, coach_id: true },
    });
    if (!client) throw new NotFoundException('Client not found');
    void this.audit.write({
      action: AuditAction.COACH_VIEWED_CLIENT_DATA,
      actorId: caller.id,
      actorRole: caller.role ?? 'coach',
      targetUserId: clientId,
      targetType: 'user',
      targetId: clientId,
      tenantCoachId: caller.id,
      ip: caller.ip ?? null,
      userAgent: caller.userAgent ?? null,
      metadata: { view },
    });
    return client;
  }

  /**
   * The client's copies that run today, newest start first. A sign-up copy has no client_id, so they are found through
   * the client's assignments. The first day is the one most of them agree on, so a moved day shifts nothing; the week
   * counts from it, so it is right on a rest day too.
   */
  private async programsInForce(clientId: string, today: string, dayOf: (at: Date) => string) {
    const reach = (PROGRAM_MAX_WEEKS * 7 + 1) * DAY_MS;
    const [from, to] = [-reach, reach].map((ms) => new Date(Date.parse(today) + ms));
    const rows = await this.prisma.clientWorkoutAssignment.findMany({
      where: {
        client_id: clientId,
        scheduled_for: { gt: from, lt: to },
        workout_plan: { program: { is_template: false, archived_at: null } },
      },
      select: {
        scheduled_for: true,
        assigned_by_coach_id: true,
        workout_plan: {
          select: {
            week_index: true,
            day_index: true,
            program: { select: { id: true, name: true, weeks: true } },
          },
        },
      },
    });
    type Program = NonNullable<(typeof rows)[number]['workout_plan']['program']>;
    const copies = new Map<string, { program: Program; first: number[]; by: string[] }>();
    for (const { scheduled_for, assigned_by_coach_id, workout_plan: day } of rows) {
      if (!day.program) continue;
      const copy = copies.get(day.program.id) ?? { program: day.program, first: [], by: [] };
      const planned = dayNumber(plannedDay(scheduled_for, dayOf));
      copy.first.push(planned - (day.week_index ?? 0) * 7 - (day.day_index ?? 0));
      copy.by.push(assigned_by_coach_id);
      copies.set(day.program.id, copy);
    }
    return [...copies.values()]
      .map(({ program, first, by }) => {
        const since = dayNumber(today) - most(first);
        return { ...program, week: Math.floor(since / 7) + 1, by: most(by), since };
      })
      .filter((p) => p.since >= 0 && p.week <= p.weeks)
      .sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : 1))
      .slice(0, MOST)
      .map(({ since: _since, ...program }) => program);
  }

  /** The plans GET /me/meal-plan/today shows the client on that day, newest start first, one row a plan. */
  private async mealPlansInForce(clientId: string, today: string) {
    const plan = { id: true, name: true, coach_id: true, archived_at: true };
    return this.prisma.dailyMealPlanAssignment.findMany({
      where: inForceWhere(clientId, planDay(today)),
      orderBy: [{ starts_on: 'desc' }, { id: 'asc' }],
      distinct: ['daily_meal_plan_id'],
      take: MOST,
      select: {
        assigned_by_coach_id: true,
        daily_meal_plan: { select: { ...plan, _count: { select: { slots: true } } } },
      },
    });
  }

  /**
   * Who a coach id is to the caller, in two reads for all rows: the caller; the client's team (the head coach now, a
   * live seat under that head, or this client given by that head to a coach who never had a seat: the membership rule
   * of SubCoachScopeService); any other coach, one who left the team too; null when no coach did it.
   */
  private async setBy(caller: Caller, client: Client, ids: string[]) {
    const others = [...new Set(ids)].filter((id) => id !== caller.id);
    const head_coach_id = client.coach_id;
    const find = async (where: Prisma.UserWhereInput) => {
      if (others.length === 0) return new Set<string>();
      const found = await this.prisma.user.findMany({
        where: { AND: [{ id: { in: others } }, where] },
        select: { id: true },
      });
      return new Set(found.map((u) => u.id));
    };
    const [team, coaches] = await Promise.all([
      head_coach_id
        ? find({
            OR: [
              { id: head_coach_id },
              { sub_coach_assignments_as_sub: { some: { head_coach_id, archived_at: null } } },
              {
                sub_coach_assignments_as_sub: { none: { head_coach_id } },
                sub_coach_overlay_as_sub: {
                  some: { head_coach_id, client_id: client.id, unassigned_at: null },
                },
              },
            ],
          })
        : new Set<string>(),
      find({ role: 'coach' }),
    ]);
    return (id: string): SetBy | null =>
      id === caller.id ? 'you' : team.has(id) ? 'team' : coaches.has(id) ? 'earlier' : null;
  }
}
