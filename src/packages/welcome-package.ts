import { Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { clientWeek } from '../coach/client-week';
import { resolveRecipientTimeZone } from '../notifications/recipient-timezone';
import type { PrismaService } from '../prisma.service';
import { inForceWhere, planDay } from '../real-meal-plans/meal-plan-notice';
import { openFromToday, plannedDay, plannedMoment } from '../workout/planned-day';

const DAY_MS = 86_400_000;
const logger = new Logger('WelcomePackage');

/** START-SELF: why a piece of the welcome package was left out, as the coach's list reads it back. */
export const RUNS_ALREADY = 'the client already had one running';

type Left = { status: 'skipped'; failure_reason: string };

/**
 * START-SELF: the welcome package is given by itself, so it replaces nothing and doubles nothing: its training stays
 * out while the client has a workout ahead (of an earlier coach, or given by hand), its meal plan while one is in
 * force. Messages, videos and files are given. Every other purchase gets all its pieces, as before, and reads nothing.
 * WELCOME-AFTER: the training is left out for a moment only: see trainAfterRunning.
 */
export async function runsAlready(
  tx: Prisma.TransactionClient,
  purchase: { client_user_id: string; grant_metadata?: Prisma.JsonValue },
): Promise<(assetType: string) => Left | undefined> {
  const given = purchase.grant_metadata as { welcome?: unknown } | null | undefined;
  if (given?.welcome !== true) return () => undefined;
  const client_id = purchase.client_user_id;
  const own = await ownDays(tx, client_id);
  const only = { select: { id: true } } as const;
  const training = await tx.clientWorkoutAssignment.findFirst({
    where: openFromToday(client_id, own.today, own.todayFrom),
    ...only,
  });
  const food = await tx.dailyMealPlanAssignment.findFirst({
    where: inForceWhere(client_id, planDay(), []),
    ...only,
  });
  const left: Left = { status: 'skipped', failure_reason: RUNS_ALREADY };
  return (type) =>
    (training && type.startsWith('workout')) || (food && type === 'meal_plan') ? left : undefined;
}

/** The client's own days, on the clock their planned days are read on. */
export const ownDays = async (db: Prisma.TransactionClient, clientId: string, now = new Date()) =>
  clientWeek(now, (await resolveRecipientTimeZone(db, clientId)) ?? 'America/Los_Angeles');
type OwnDays = Awaited<ReturnType<typeof ownDays>>;

/** `n` days after the day. */
export const plusDays = (day: string, n: number) =>
  new Date(Date.parse(day) + n * DAY_MS).toISOString().slice(0, 10);

/** What a coach does to planned workouts: the new day of each, null for one that goes. */
export type PlannedChanges = ReadonlyMap<string, string | null>;

/**
 * WELCOME-AFTER: the first day after all training the client has ahead, each program to the end of its last week, as
 * the gentle one is followed after its weeks. Null: nothing is ahead. With `changes`, as it will be after them.
 */
export async function trainingOver(
  db: Prisma.TransactionClient,
  clientId: string,
  { today, todayFrom, dayOf }: OwnDays,
  changes: PlannedChanges = new Map(),
): Promise<string | null> {
  const ahead = await db.clientWorkoutAssignment.findMany({
    where: openFromToday(clientId, today, todayFrom),
    select: { id: true, scheduled_for: true, workout_plan: { select: { day_index: true } } },
  });
  const ends = ahead.flatMap((d) => {
    const change = changes.get(d.id);
    if (change === null) return [];
    return plusDays(
      change ?? plannedDay(d.scheduled_for, dayOf),
      7 - (d.workout_plan.day_index ?? 6),
    );
  });
  return ends.sort().reverse()[0] ?? null;
}

/** WELCOME-AFTER: the day a piece of training starts that waits for what ran at the joining; in the client's row only. */
export const startOf = (payload: unknown): string | undefined =>
  (payload as { start?: string } | null)?.start;

/** When a piece starts that is given before its day; undefined: now, as every other piece. */
export async function startsAt(
  db: Prisma.TransactionClient,
  piece: { cadence_payload: unknown },
  clientId: string,
): Promise<Date | undefined> {
  const start = startOf(piece.cadence_payload);
  if (!start) return undefined;
  const { today, dayOf } = await ownDays(db, clientId);
  return start > today ? plannedMoment(start, dayOf) : undefined;
}

interface LeftOut {
  id: string;
  client_id: string;
  cadence_kind: string;
  cadence_payload: Prisma.JsonObject;
  fire_at: Date | null;
}

/**
 * WELCOME-AFTER (owner #CABO-E88, point 6): the training the welcome package left out starts when what ran is over, or
 * today when nothing runs any more; whoever joined before this was built is among them. The next tick of the
 * dispatcher gives what was due at the joining: it stands in the calendar at once, on its later days. What the
 * package gives later waits as many days more (the gaps stay), but for a date of the coach's that is later anyway. It
 * stays left out for a client who has left the coach, and where the coach has given training since.
 */
export async function trainAfterRunning(prisma: PrismaService, now = new Date()): Promise<void> {
  const left = await prisma.$queryRaw<LeftOut[]>`
    SELECT d."id", u."id" AS "client_id", d."cadence_kind", d."cadence_payload", d."fire_at"
    FROM "ScheduledDrop" d
    JOIN "ClientPurchase" p ON p."id" = d."client_purchase_id" AND p."entitlement_active"
    JOIN "User" u ON u."id" = p."client_user_id" AND u."coach_id" = p."coach_user_id" AND u."deleted_at" IS NULL
    WHERE d."status" = 'skipped' AND d."failure_reason" = ${RUNS_ALREADY} AND d."asset_type" LIKE 'workout%'
      AND NOT EXISTS (
        SELECT 1 FROM "ClientWorkoutAssignment" a JOIN "WorkoutPlan" w ON w."id" = a."workout_plan_id"
        WHERE a."client_id" = u."id" AND w."coach_id" = p."coach_user_id"
          AND a."scheduled_for" > d."created_at" - interval '1 day')`;
  for (const clientId of new Set(left.map((d) => d.client_id))) {
    const pieces = left.filter((d) => d.client_id === clientId);
    await placeBehind(prisma, clientId, pieces, now).catch((err: unknown) =>
      logger.warn(
        `training after what runs: client=${clientId} ${err instanceof Error ? err.name : ''}`,
      ),
    );
  }
}

async function placeBehind(
  prisma: PrismaService,
  clientId: string,
  pieces: LeftOut[],
  now: Date,
): Promise<void> {
  const own = await ownDays(prisma, clientId, now);
  const from = (await trainingOver(prisma, clientId, own)) ?? own.today;
  // The day of each that goes along; none for what waits for a finished workout, or for that later date.
  const day = ({ cadence_kind, fire_at }: LeftOut) => {
    const on = fire_at && own.dayOf(fire_at);
    return on && !(cadence_kind === 'fixed_calendar' && on >= from) ? on : null;
  };
  const first = pieces.flatMap((d) => day(d) ?? []).sort()[0] ?? from;
  const later = Math.max(0, Date.parse(from) - Date.parse(first));
  // All of them or none: once one is given, this coach has given training.
  await prisma.$transaction(
    pieces.map((piece) => {
      const { id, cadence_payload, fire_at } = piece;
      const on = day(piece);
      const waits = on && fire_at && fire_at > now ? new Date(+fire_at + later) : fire_at;
      const start = on ? { start: plusDays(on, later / DAY_MS) } : {};
      return prisma.scheduledDrop.updateMany({
        where: { id, status: 'skipped' },
        data: {
          ...{ status: 'pending', failure_reason: null, fire_at: waits },
          cadence_payload: { ...cadence_payload, ...start },
        },
      });
    }),
  );
}
