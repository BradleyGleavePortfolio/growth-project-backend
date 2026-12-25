import type { PrismaService } from '../prisma.service';

const uniq = (xs: string[]): string[] => [...new Set(xs)];

/**
 * LS-B1 and LS-C1 (b#1271, OPERATOR RULING 7420874394): a public space takes anyone signed in by its link, so the
 * coach views of a space (its roster, the coach inbox and its AI triage, the review queue) would hand the coach a
 * stranger's email and full name. Of [space, person] pairs (no space: the Hall, a direct message, a win), the ones
 * where the person is in that space only by its link: they joined it by link (community_space_invite_joins) and are
 * none of the space coach's own (the coach, a client of his, his team: an active co-coach row in his community or a
 * team row in this space, the people he could add by hand) nor a client of the viewer (rule D, the poster's own
 * coach). The coach views show those people as members see them: a first name and no email (memberName(name, false),
 * #C6-MEMBER-NAMES). Everyone else reads as before. No read without a pair in a space; one when nobody joined by link.
 */
export async function onlyByLink(
  prisma: PrismaService,
  viewerId: string | null,
  pairs: ReadonlyArray<readonly [string | null, string]>,
): Promise<(space: string | null, person: string) => boolean> {
  const asked = pairs.filter((p): p is readonly [string, string] => p[0] !== null);
  if (asked.length === 0) return () => false;
  const joins = await prisma.communitySpaceInviteJoin.findMany({
    where: {
      cohort_id: { in: uniq(asked.map(([s]) => s)) },
      user_id: { in: uniq(asked.map(([, p]) => p)) },
    },
    select: { cohort_id: true, user_id: true },
  });
  if (joins.length === 0) return () => false;
  const people = uniq(joins.map((j) => j.user_id));
  const spaces = await prisma.communityCohort.findMany({
    where: { id: { in: uniq(joins.map((j) => j.cohort_id)) } },
    select: { id: true, workspace_id: true, workspace: { select: { coach_id: true } } },
  });
  const [users, team] = await Promise.all([
    prisma.user.findMany({ where: { id: { in: people } }, select: { id: true, coach_id: true } }),
    prisma.communityMembership.findMany({
      where: {
        user_id: { in: people },
        role: { not: 'student' },
        OR: [
          { cohort_id: { in: spaces.map((c) => c.id) } },
          { workspace_id: { in: uniq(spaces.map((c) => c.workspace_id)) }, status: 'active' },
        ],
      },
      select: { user_id: true, cohort_id: true, workspace_id: true, status: true },
    }),
  ]);
  const coachOf = new Map(users.map((u) => [u.id, u.coach_id]));
  const own = (space: (typeof spaces)[number], person: string): boolean => {
    const coach = space.workspace.coach_id;
    const theirs = coachOf.get(person) ?? null;
    return (
      person === coach ||
      theirs === coach ||
      (viewerId !== null && theirs === viewerId) ||
      team.some(
        (m) =>
          m.user_id === person &&
          (m.cohort_id === space.id ||
            (m.workspace_id === space.workspace_id && m.status === 'active')),
      )
    );
  };
  const strangers = new Set(
    joins.flatMap((j) => {
      const space = spaces.find((c) => c.id === j.cohort_id);
      return space && !own(space, j.user_id) ? [`${j.cohort_id}:${j.user_id}`] : [];
    }),
  );
  return (space, person) => space !== null && strangers.has(`${space}:${person}`);
}
