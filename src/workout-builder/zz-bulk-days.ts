import type { Prisma } from '@prisma/client';
export const zz = (tx: Prisma.TransactionClient, data: Prisma.ClientWorkoutAssignmentCreateManyInput[]) =>
  tx.clientWorkoutAssignment.createMany({ data });
