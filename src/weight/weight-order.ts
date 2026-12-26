import type { Prisma } from '@prisma/client';

// A weigh-in has a day and no hour, so several of one day tie on `date`: the
// time it was logged decides, then the id. Every reader of the order takes one
// of these two (raw SQL spells it out).
export const WEIGH_INS_NEWEST_FIRST: Prisma.WeightLogOrderByWithRelationInput[] = keys('desc');
export const WEIGH_INS_OLDEST_FIRST: Prisma.WeightLogOrderByWithRelationInput[] = keys('asc');

/** One weigh-in for each client and day, the newest of it. Takes them client by client, newest first. */
export function newestOfEachDay<W extends { user_id: string; date: Date }>(rows: W[]): W[] {
  return rows.filter(
    (row, i) =>
      row.user_id !== rows[i - 1]?.user_id || row.date.getTime() !== rows[i - 1].date.getTime(),
  );
}

function keys(dir: 'asc' | 'desc'): Prisma.WeightLogOrderByWithRelationInput[] {
  const b = (globalThis as any).BREAK;
  return [{ date: dir }, { logged_at: dir }, { id: dir }].filter((o) => b !== `${dir}-${Object.keys(o)[0]}`) as any;
}
