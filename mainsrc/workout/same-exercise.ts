import type { Prisma, PrismaClient } from '@prisma/client';
import { listRowOf } from '../ai/gateway/workout-builder/training-safety.constants';
import { type ListExercise, findSeedByName } from '../exercise-library/seed-catalog';

/** The row of our list a name and an id are: by the id, else the name, else an id written as words ("push-up"). */
export function rowOf(
  id: string | null | undefined,
  name: string | undefined,
): ListExercise | null {
  return listRowOf({ id: id ?? '', name: name ?? '' }) ?? findSeedByName(id ?? '');
}

/**
 * The rows a saved set counts for on the exercise page: its name's, and its id's when that is another (see
 * setsOfSameExercise). None when our list holds neither.
 */
export function rowsOfSaved(name: string, id: string | null): ReadonlySet<string> {
  const rows = [findSeedByName(name), rowOf(id, undefined)];
  return new Set(rows.flatMap((row) => (row ? [row.id] : [])));
}

/**
 * EXERCISE-HISTORY-BE: which of this person's sets are the exercise asked for, whatever name or id they were saved
 * with. It reads the person's own saved names and ids once; an exercise our list does not hold has none of these and
 * costs no read. Both lists hold values this person saved, so the read that uses them must keep to the same person.
 */
export async function setsOfSameExercise(
  prisma: Pick<PrismaClient, 'exerciseSet'>,
  userId: string,
  asked: { exercise_id?: string; name?: string },
): Promise<Prisma.ExerciseSetWhereInput[]> {
  const row = rowOf(asked.exercise_id, asked.name);
  if (!row) return [];
  const saved = await prisma.exerciseSet.groupBy({
    by: ['exercise_name', 'exercise_external_id'],
    where: { workout: { user_id: userId } },
  });
  const names = new Set<string>();
  const ids = new Set<string>();
  for (const { exercise_name: name, exercise_external_id: id } of saved) {
    if (findSeedByName(name)?.id === row.id) names.add(name);
    if (id && rowOf(id, undefined)?.id === row.id) ids.add(id);
  }
  return [{ exercise_name: { in: [...names] } }, { exercise_external_id: { in: [...ids] } }];
}
