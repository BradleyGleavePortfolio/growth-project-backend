import { resolveRecipientTimeZone } from '../notifications/recipient-timezone';
import type { PrismaService } from '../prisma.service';
import { clientWeek } from './client-week';

const DAY_MS = 86_400_000;

/**
 * FAST-FOOD-BE (#DYN-E125): the fasts of the client's own timer that stand beside the meals of the timeline, newest
 * first, a hundred a page as the meals. `day` is the client's own day (their phone's zone, else their coach's, as the
 * week) the fast ended on; for the one that runs (`end_time` null) their today. `firstDay` is the meals' first day.
 * `client_time_zone` is the zone of `day`, sent without a fast too: the times of the meals are read on it.
 * Only four keys of a fast leave: the client's note is not read. No gate of its own: the caller's food log gate decides.
 * One fast runs at a time, so they never overlap and the newest start is the newest end too.
 */
export async function clientFasts(
  prisma: PrismaService,
  who: { clientId: string; coachId: string },
  now: Date,
  firstDay: Date,
  cursor?: string,
) {
  const rows = await prisma.fastingWindow.findMany({
    where: {
      user_id: who.clientId,
      // `end_time` is a moment: a day more is read, then the client's own days decide.
      OR: [{ end_time: null }, { end_time: { gte: new Date(firstDay.getTime() - DAY_MS) } }],
    },
    select: { id: true, start_time: true, end_time: true },
    orderBy: [{ start_time: 'desc' }, { id: 'desc' }],
    take: 100,
    ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
  });
  const client_time_zone =
    (await resolveRecipientTimeZone(prisma, who.clientId)) ??
    (await resolveRecipientTimeZone(prisma, who.coachId)) ??
    'America/Los_Angeles';
  const { dayOf } = clientWeek(now, client_time_zone);
  const first = firstDay.toISOString().slice(0, 10);
  const fasts = rows
    .map((fast) => ({ ...fast, day: dayOf(fast.end_time ?? now) }))
    .filter((fast) => fast.day >= first);
  return { fasts, client_time_zone };
}
