import type { Role } from '@prisma/client';
import type { PrismaService } from '../prisma.service';
import { FULL_NAME_VISIBILITY } from './member-display-name';

/** COMMUNITY-GUARDS-BE: a community's coach is the person whose id it carries (coach_id) AND whose role may coach
 * today, CoachGuard's two. Asked of whoever acts or reads now; who wrote a row, or is reported, is the id alone. */
export const COACH_ROLES: Role[] = ['coach', 'owner'];
export const mayCoach = (role: Role): boolean => COACH_ROLES.includes(role);

/** C6-BVIS: keys (spaceAccessKey) of the [space, person] pairs app.community_can_access passes, one
 * round trip. `listed` also counts a row that is not removed (rosters: a pending invitation). COMMUNITY-GUARDS-BE:
 * that function takes a community's coach by the id alone, so the second condition asks for the role (mayCoach). */
export async function spacesOpenTo(
  prisma: PrismaService,
  pairs: ReadonlyArray<readonly [string, string]>,
  listed = false,
): Promise<Set<string>> {
  if (pairs.length === 0) return new Set();
  const rows = await prisma.$queryRaw<{ k: string }[]>`
    SELECT t."c"::text || ':' || t."u" AS "k"
    FROM unnest(${pairs.map((p) => p[0])}::uuid[], ${pairs.map((p) => p[1])}::text[]) AS t("c", "u")
    WHERE app.community_can_access(t."c", t."u", ${listed}::boolean)
      AND NOT EXISTS (SELECT 1 FROM "community_cohorts" c JOIN "community_workspaces" w ON w."id" = c."workspace_id"
                      JOIN "User" u ON u."id" = w."coach_id"
                      WHERE c."id" = t."c" AND u."id" = t."u" AND u."role" NOT IN ('coach', 'owner'))`;
  return new Set(rows.map((r) => r.k));
}

/** True when the person may read and write in the space. */
export async function canEnterSpace(
  prisma: PrismaService,
  spaceId: string,
  personId: string,
): Promise<boolean> {
  return (await spacesOpenTo(prisma, [[spaceId, personId]])).size > 0;
}

export const spaceAccessKey = (spaceId: string, personId: string): string =>
  `${spaceId}:${personId}`;

/** The one rule for a full name (the owner, 12-30: a client's only when they agreed to show it). In a space open to
 * all of the coach's clients, with the viewer let in by the rule and the person on its roster, the coach reads
 * everybody's full name and everybody reads the coach's. Another client reads a first name, or the full name of a
 * person who said yes for this coach (full-name-choice.ts), their own included: what they read of themselves is what
 * others see. A [space, person] of a space (its roster, posts, comments and chat) asks that space; null asks the
 * coach-wide surfaces (the Hall, wins, the leaderboard): any such space.
 * At most three round trips one after the other; one when the workspace has no such space. */
export async function fullNamesFor(
  prisma: PrismaService,
  viewerId: string,
  workspaceId: string | null,
  named: ReadonlyArray<readonly [string | null, string]>,
): Promise<(space: string | null, person: string) => boolean> {
  const spaces =
    workspaceId && named.length > 0
      ? await prisma.communityCohort.findMany({
          where: { workspace_id: workspaceId, visibility: FULL_NAME_VISIBILITY },
          select: { id: true, workspace: { select: { coach_id: true } } },
        })
      : [];
  const coachId = spaces[0]?.workspace.coach_id;
  const [mine, agreed] = await Promise.all([
    spacesOpenTo(
      prisma,
      spaces.map((c) => [c.id, viewerId] as const),
    ),
    coachId && viewerId !== coachId
      ? prisma.user.findMany({
          where: {
            id: { in: [...new Set(named.map(([, person]) => person))] },
            full_name_shown: true,
            full_name_coach_id: coachId,
          },
          select: { id: true },
        })
      : [],
  ]);
  const yes = new Set(agreed.map((u) => u.id));
  const mayRead = (person: string) => viewerId === coachId || person === coachId || yes.has(person);
  const shared = spaces.map((c) => c.id).filter((c) => mine.has(spaceAccessKey(c, viewerId)));
  const within = (space: string | null) => (space ? shared.filter((c) => c === space) : shared);
  const pairs = named
    .filter(([, person]) => mayRead(person))
    .flatMap(([space, person]) => within(space).map((c) => [c, person] as const));
  const listed = await spacesOpenTo(prisma, pairs, true);
  return (space: string | null, person: string) =>
    within(space).some((c) => listed.has(spaceAccessKey(c, person)));
}

/** The rows whose [space, person] passes the rule, in their order. */
export async function rowsWithSpaceAccess<T>(
  prisma: PrismaService,
  rows: T[],
  pair: (row: T) => readonly [string, string],
  listed = false,
): Promise<T[]> {
  const open = await spacesOpenTo(prisma, rows.map(pair), listed);
  return rows.filter((r) => open.has(spaceAccessKey(...pair(r))));
}

/** C10RT: everyone the rule lets read a row of the workspace now: of the space, or with no space of
 * the Hall (the coach, or a space that is not public opens). Only the coach, the coach's clients and
 * people with a row in the workspace can pass, so they are the only candidates. One round trip.
 * C6-BVIS: `listed` (a space's roster) also counts a pending invitation, as app.community_can_access. */
export async function readersNow(
  prisma: PrismaService,
  workspaceId: string,
  spaceId: string | null,
  listed = false,
): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    WITH w AS (SELECT "id", "coach_id" FROM "community_workspaces" WHERE "id" = ${workspaceId}::uuid),
    p AS (SELECT w."coach_id" AS "id" FROM w
          UNION SELECT u."id" FROM "User" u JOIN w ON u."coach_id" = w."coach_id"
          UNION SELECT m."user_id" FROM "community_memberships" m JOIN w ON m."workspace_id" = w."id")
    SELECT p."id" FROM p, w
    WHERE CASE WHEN ${spaceId}::uuid IS NULL THEN p."id" = w."coach_id" OR app.community_workspace_open(w."id", p."id")
               ELSE app.community_can_access(${spaceId}::uuid, p."id", ${listed}::boolean) END
      AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u."id" = p."id" AND u."id" = w."coach_id"
                      AND u."role" NOT IN ('coach', 'owner'))`;
  return rows.map((r) => r.id);
}

/** FR-1168 (LO-1168 B1, owner R7) and FR-1168R2 B1: the people of a space now, the one rule for every list of them
 *  (member_count, the member list GET .../members): the access rule (readersNow; `listed` also counts a pending
 *  invitation) without those who left it. They still read the space ("Spaces you left") but are not its members:
 *  the count drops by one when someone leaves and comes back when they join again. */
export async function membersNow(
  prisma: PrismaService,
  cohort: { id: string; workspace_id: string },
  listed = false,
): Promise<string[]> {
  const ids = await readersNow(prisma, cohort.workspace_id, cohort.id, listed);
  if (ids.length === 0) return ids;
  const left = await prisma.communitySpaceRead.findMany({
    where: { cohort_id: cohort.id, user_id: { in: ids }, left_at: { not: null } },
    select: { user_id: true },
  });
  const gone = new Set(left.map((r) => r.user_id));
  return ids.filter((id) => !gone.has(id));
}

/** C6-WINS-MOVE: where a row was written, for app.community_author_stays: its workspace and its space
 * (null: the Hall, a DM). */
export type RowPlace = readonly [workspaceId: string, spaceId: string | null];
/** The place of a post, message or voice note row. */
export const placeOf = (row: { workspace_id: string; cohort_id: string | null }): RowPlace => [
  row.workspace_id,
  row.cohort_id,
];

/** C6-WINS-MOVE (owner: history follows the client): a client who moves to another coach, or to none,
 * leaves the former coach's community, so what they wrote in its Hall and in its spaces that are not public
 * no longer reads there. The row policies ask the same function. #168-4: a member banned from the community
 * (community_workspace_bans, the moderation Ban) has left it too, so nothing they wrote there reads for anyone
 * else; unban restores it (app.community_author_unbanned, 20270502008900, so this also runs under row
 * security). The viewer keeps their own rows. One round trip. */
export async function rowsByAuthorsWhoStay<T>(
  prisma: PrismaService,
  viewerId: string,
  rows: T[],
  author: (row: T) => string | null | undefined,
  place: (row: T) => RowPlace,
): Promise<T[]> {
  const ask = rows
    .map((r, i) => [i, place(r), author(r)] as const)
    .filter(([, , a]) => a && a !== viewerId);
  if (ask.length === 0) return rows;
  const kept = await prisma.$queryRaw<{ n: number }[]>`
    SELECT (t."n" - 1)::int AS "n"
    FROM unnest(${ask.map(([, p]) => p[0])}::uuid[], ${ask.map(([, p]) => p[1] ?? '')}::text[],
                ${ask.map(([, , a]) => a as string)}::text[]) WITH ORDINALITY AS t("w", "s", "a", "n")
    WHERE app.community_author_stays(t."w", NULLIF(t."s", '')::uuid, t."a")
      AND app.community_author_unbanned(t."w", t."a")`;
  const gone = new Set(ask.map(([i]) => i));
  for (const k of kept) gone.delete(ask[k.n][0]);
  return gone.size === 0 ? rows : rows.filter((_, i) => !gone.has(i));
}

/** C6-MOVED-PRIVILEGED-READS: the same rule for a list bounded by a limit, which must leave rows out in the
 * query itself (a filter after the limit would drop rows from the page). The [space, author] pairs of these
 * spaces' posts and chat whose author app.community_author_stays no longer keeps, or (#168-4) whose author is
 * banned from that community, or who is in a block with `viewerId` either way. One round trip. */
export async function authorsWhoLeft(
  prisma: PrismaService,
  spaceIds: string[],
  viewerId = '',
): Promise<Array<[string, string]>> {
  if (spaceIds.length === 0) return [];
  const rows = await prisma.$queryRaw<{ s: string; a: string }[]>`
    WITH t AS MATERIALIZED (
      SELECT "workspace_id" AS "w", "cohort_id" AS "s", "sender_id" AS "a" FROM "community_messages"
        WHERE "cohort_id" = ANY(${spaceIds}::uuid[]) AND "deleted_at" IS NULL
      UNION SELECT "workspace_id", "cohort_id", "author_id" FROM "community_posts"
        WHERE "cohort_id" = ANY(${spaceIds}::uuid[]) AND "deleted_at" IS NULL)
    SELECT t."s"::text AS "s", t."a" FROM t WHERE NOT app.community_author_stays(t."w", t."s", t."a")
      OR NOT app.community_author_unbanned(t."w", t."a")
      OR app.users_in_block(${viewerId}, t."a")`;
  return rows.map((r) => [r.s, r.a]);
}
