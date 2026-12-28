import type { Prisma } from '@prisma/client';

// A weigh-in has a day and no hour, so several of one day tie on `date`: the
// time it was logged decides, then the id. Every reader of the order takes one
// of these two (raw SQL spells it out).
export const WEIGH_INS_NEWEST_FIRST: Prisma.WeightLogOrderByWithRelationInput[] = [
  { date: 'desc' },
  { logged_at: 'desc' },
  { id: 'desc' },
];
export const WEIGH_INS_OLDEST_FIRST: Prisma.WeightLogOrderByWithRelationInput[] = [
  { date: 'asc' },
  { logged_at: 'asc' },
  { id: 'asc' },
];

/** One weigh-in for each client and day, the newest of it. Takes them client by client, newest first. */
export function newestOfEachDay<W extends { user_id: string; date: Date }>(rows: W[]): W[] {
  return rows.filter(
    (row, i) =>
      row.user_id !== rows[i - 1]?.user_id || row.date.getTime() !== rows[i - 1].date.getTime(),
  );
}
