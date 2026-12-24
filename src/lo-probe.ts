import type { Prisma } from '@prisma/client';
export const giveMany = (tx: Prisma.TransactionClient, ids: string[], workout_plan_id: string, coach: string) =>
  tx.clientWorkoutAssignment.createMany({
    data: ids.map((client_id) => ({ client_id, workout_plan_id, assigned_by_coach_id: coach, scheduled_for: new Date() })),
  });
