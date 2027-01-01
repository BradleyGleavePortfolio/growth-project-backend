import type { Prisma } from '@prisma/client';
import { inForceWhere, planDay } from '../real-meal-plans/meal-plan-notice';

/** START-SELF: why a piece of the welcome package was left out, as the coach's list reads it back. */
export const RUNS_ALREADY = 'the client already had one running';

type Left = { status: 'skipped'; failure_reason: string };

/**
 * START-SELF: the welcome package is given by itself, so it replaces nothing and doubles nothing: its training stays
 * out while the client has a workout ahead (of an earlier coach, or given by hand), its meal plan while one is in
 * force. Messages, videos and files are given. Every other purchase gets all its pieces, as before, and reads nothing.
 */
export async function runsAlready(
  tx: Prisma.TransactionClient,
  purchase: { client_user_id: string; grant_metadata?: Prisma.JsonValue },
): Promise<(assetType: string) => Left | undefined> {
  const given = purchase.grant_metadata as { welcome?: unknown } | null | undefined;
  if (given?.welcome !== true) return () => undefined;
  const client_id = purchase.client_user_id;
  const today = planDay();
  const open = { completed_at: null, skipped_at: null, scheduled_for: { gte: today } };
  const only = { select: { id: true } } as const;
  const training = await tx.clientWorkoutAssignment.findFirst({
    where: { client_id, ...open },
    ...only,
  });
  const food = await tx.dailyMealPlanAssignment.findFirst({
    where: inForceWhere(client_id, today, []),
    ...only,
  });
  const left: Left = { status: 'skipped', failure_reason: RUNS_ALREADY };
  return (type) =>
    (training && type.startsWith('workout')) || (food && type === 'meal_plan') ? left : undefined;
}
