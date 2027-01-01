/**
 * NEW-CLIENTS: the first seven days of a client with this coach, sent as `first_week` on a GET /coach/clients row (null
 * on every other row): the day, four marks (signed up, plan given, first workout, first meal) and where the client is
 * stuck. The day and the rule are the server's, in the coach's time zone; the phone only draws them.
 *
 *   sign_up   the questions are not finished, from day 2
 *   plan      no workout and no meal plan given, from day 2
 *   workout   nothing logged although a planned day has gone by, from day 3
 *   meal      no food logged, from day 3
 *
 * Only the first of them is sent. A client with a yes among the health questions who has logged no workout waits for the
 * physician: never `stuck`, and no reason is sent. Roman's chat is not read here.
 *
 * Queries: none when nobody on the page is new; else 5, each for all the new clients at once, and the coach's zone.
 */
import type { Prisma } from '@prisma/client';
import type { PrismaService } from '../prisma.service';
import { countedMessagesFor } from '../common/count-rule';
import { resolveRecipientTimeZone } from '../notifications/recipient-timezone';
import { clientWeek } from './client-week';

export const FIRST_WEEK_DAYS = 7;
const DAY_MS = 86_400_000;

export type StuckAt = 'sign_up' | 'plan' | 'workout' | 'meal';

export interface FirstWeek {
  /** 1 on the day the client joined this coach, 7 on the last day this is sent. */
  day: number;
  signed_up: boolean;
  plan: boolean;
  /** Null: the client does not share this kind of log with the caller. */
  workout: boolean | null;
  meal: boolean | null;
  stuck: StuckAt | null;
  /** The day (YYYY-MM-DD) the coach's side last wrote to them by hand, or null. */
  messaged_on: string | null;
}

interface Facts extends Pick<FirstWeek, 'day' | 'signed_up' | 'plan' | 'messaged_on'> {
  /** A planned workout day is over. */
  dayGoneBy: boolean;
  /** A yes among the health questions. */
  yes: boolean;
}

/** What this reads of a roster row; all of it is on the User row getClients loads. */
export interface FirstWeekRow {
  id: string;
  coach_id?: string | null;
  created_at?: Date;
  coach_joined_at?: Date | null;
  archived_at?: Date | null;
  deletion_scheduled_at?: Date | null;
  profile?: unknown;
}

/** The facts of each new client on the page, by client id. */
export async function firstWeekFacts(
  prisma: PrismaService,
  coachId: string,
  rows: readonly FirstWeekRow[],
  now: Date = new Date(),
): Promise<Map<string, Facts>> {
  const joinedAt = (r: FirstWeekRow) => r.coach_joined_at ?? r.created_at ?? null;
  const recent = rows.filter((r) => {
    const at = joinedAt(r);
    return (
      at &&
      !r.archived_at &&
      !r.deletion_scheduled_at &&
      now.getTime() - at.getTime() <= FIRST_WEEK_DAYS * DAY_MS
    );
  });
  if (recent.length === 0) return new Map();

  const zone = (await resolveRecipientTimeZone(prisma, coachId)) ?? 'America/Los_Angeles';
  const { dayOf, today } = clientWeek(now, zone);
  const asDate = (day: string) => new Date(`${day}T00:00:00Z`);
  const fresh = recent.flatMap((r) => {
    const at = joinedAt(r) ?? now;
    const day = Math.round((asDate(today).getTime() - asDate(dayOf(at)).getTime()) / DAY_MS) + 1;
    return day >= 1 && day <= FIRST_WEEK_DAYS ? [{ row: r, at, day }] : [];
  });
  if (fresh.length === 0) return new Map();

  const ids = fresh.map((f) => f.row.id);
  const coachIds = [...new Set(fresh.flatMap((f) => f.row.coach_id ?? []))];
  const client_id = { in: ids };
  const count = { by: ['client_id'], _count: { _all: true } } satisfies Prisma.MealPlanGroupByArgs;
  const [intakes, planned, mealPlans, olderMealPlans, messages] = await Promise.all([
    prisma.clientOnboardingIntake.findMany({
      where: { client_id },
      select: { client_id: true, completed_at: true, screening_any_yes: true },
    }),
    // Days from the join on: what an earlier coach planned before it is no plan of this one.
    prisma.clientWorkoutAssignment.groupBy({
      by: ['client_id'],
      where: {
        skipped_at: null,
        OR: fresh.map((f) => ({
          client_id: f.row.id,
          scheduled_for: { gte: asDate(dayOf(f.at)) },
        })),
      },
      _min: { scheduled_for: true },
    }),
    prisma.dailyMealPlanAssignment.groupBy({ ...count, where: { client_id } }),
    prisma.mealPlan.groupBy({ ...count, where: { client_id, archived_at: null } }),
    // By hand: no broadcast copy, no welcome and no package message (as the coach Home's Replies reads it).
    prisma.coachMessage.groupBy({
      by: ['client_id'],
      where: {
        coach_id: { in: coachIds },
        client_id,
        sender_id: { notIn: ids },
        ...countedMessagesFor(coachId),
        broadcast_delivery: { is: null },
        automated_by: null,
        created_at: { gte: new Date(Math.min(...fresh.map((f) => f.at.getTime()))) },
      },
      _max: { created_at: true },
    }),
  ]);

  const intakeOf = new Map(intakes.map((i) => [i.client_id, i]));
  const firstDay = new Map(planned.map((p) => [p.client_id, p._min.scheduled_for]));
  const fed = new Set([...mealPlans, ...olderMealPlans].map((m) => m.client_id));
  const wroteAt = new Map(messages.map((m) => [m.client_id, m._max.created_at]));
  return new Map(
    fresh.map(({ row, at, day }) => {
      const intake = intakeOf.get(row.id);
      const first = firstDay.get(row.id);
      const wrote = wroteAt.get(row.id);
      const profile = row.profile as { onboardingCompleted?: boolean | null } | null | undefined;
      return [
        row.id,
        {
          day,
          signed_up: !!intake?.completed_at || profile?.onboardingCompleted === true,
          plan: !!first || fed.has(row.id),
          messaged_on: wrote && wrote >= at ? dayOf(wrote) : null,
          dayGoneBy: !!first && first < asDate(today),
          yes: intake?.screening_any_yes === true,
        },
      ];
    }),
  );
}

/** The row's `first_week`, from the facts and what the roster already knows of the logs. */
export function firstWeekOf(
  facts: Facts | undefined,
  workout: boolean | null,
  meal: boolean | null,
): FirstWeek | null {
  if (!facts) return null;
  const { day, signed_up, plan, messaged_on } = facts;
  return { day, signed_up, plan, workout, meal, stuck: stuckAt(facts, workout, meal), messaged_on };
}

function stuckAt(f: Facts, workout: boolean | null, meal: boolean | null): StuckAt | null {
  if (f.day < 2) return null;
  if (!f.signed_up) return 'sign_up';
  if (f.yes && workout !== true) return null;
  if (!f.plan) return 'plan';
  if (f.day < 3) return null;
  if (workout === false && f.dayGoneBy) return 'workout';
  return meal === false ? 'meal' : null;
}
