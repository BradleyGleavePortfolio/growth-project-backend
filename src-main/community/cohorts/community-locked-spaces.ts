import type { PrismaService } from '../../prisma.service';
import { coachingCoachFor } from '../../packages/coach-selling';
import { listedParent } from './community-space-layout';

/**
 * LOCKED-SECTIONS-BE (owner 203-D74 "let them see it with a clear "locked for you" entail"; PICK #ALM-P4 "locked for
 * you - style 3 chosen"): a member's GET /community/cohorts also names, in `locked`, the live spaces and sections of
 * her coach's community that she cannot open. A stub carries its id, name, kind, place in the tree and why it is
 * locked, never anything else of the row (CONTRACT 7422710243 on growth-project-backend#1282). Who may enter a space
 * does not change: the rules below only read app.community_can_access and app.community_workspace_open.
 */

/** Why she cannot open it: the live packages she could buy that open it, or the coach picks who joins. */
export type LockReason =
  | { kind: 'package'; packages: Array<{ id: string; name: string }> }
  | { kind: 'chosen' };

/** A stub: exactly these six keys. */
export interface LockedSpace {
  id: string;
  name: string;
  kind: string;
  parent_id: string | null;
  sort_order: number;
  lock_reason: LockReason;
}

/** One live (not archived) row of her current coach's live community, with what the existing rules say of it for
 *  her: `open` app.community_can_access, `member` app.community_workspace_open (the rule opens her a space of that
 *  community that is not public), `mine` her own membership row's status there, `left` she left it. */
export interface LockedSpaceFact {
  id: string;
  name: string;
  kind: string;
  visibility: string;
  status: string;
  parent_id: string | null;
  sort_order: number;
  coach_id: string;
  member: boolean;
  open: boolean;
  mine: string | null;
  left: boolean;
}

/** A package linked to one of those spaces, as stored. */
export interface LinkedPackage {
  cohort_id: string;
  id: string;
  name: string;
  coach_id: string;
  is_active: boolean;
  archived_at: Date | null;
  published_at: Date | null;
}

/** Her own row the coach removed her by, or muted her in: that space stays hidden, as today. */
const HIDDEN_ROWS = new Set(['removed', 'muted']);

/** The stubs among `facts`, in their order (CONTRACT rules 1 to 8). `packages` come oldest first; `selling` says her
 *  coach can sell to her now (the rule of her packages list); `listed` holds the ids of `cohorts` in the same answer. */
export function lockedStubs(input: {
  facts: readonly LockedSpaceFact[];
  packages: readonly LinkedPackage[];
  selling: boolean;
  listed: ReadonlySet<string>;
}): LockedSpace[] {
  const { facts, packages, selling, listed } = input;
  const reasonOf = (f: LockedSpaceFact): LockReason | null => {
    if (!f.member || f.status !== 'active' || f.open) return null; // rules 2, 1, 3
    if ((f.mine !== null && HIDDEN_ROWS.has(f.mine)) || f.left) return null; // rules 5, 6
    if (f.visibility === 'members') return { kind: 'chosen' }; // rule 4
    if (f.visibility !== 'package') return null; // rule 4: public and clients are never stubs
    const live = packages.filter(
      (p) =>
        selling &&
        p.cohort_id === f.id &&
        p.coach_id === f.coach_id &&
        p.is_active &&
        p.archived_at === null &&
        p.published_at !== null,
    ); // rule 7
    return live.length > 0
      ? { kind: 'package', packages: live.map((p) => ({ id: p.id, name: p.name })) }
      : null;
  };
  const reasons = new Map<string, LockReason>();
  for (const f of facts) {
    const reason = reasonOf(f);
    if (reason) reasons.set(f.id, reason);
  }
  // Rule 8: a stub never sits inside a stub. A row with a locked section anywhere above it is not sent.
  const parentOf = new Map(facts.map((f) => [f.id, f.parent_id]));
  const insideLocked = (f: LockedSpaceFact): boolean => {
    const seen = new Set([f.id]);
    for (let up = f.parent_id; up !== null && !seen.has(up); up = parentOf.get(up) ?? null) {
      if (reasons.has(up)) return true;
      seen.add(up);
    }
    return false;
  };
  return facts.flatMap((f) => {
    const lock_reason = reasons.get(f.id);
    if (!lock_reason || insideLocked(f)) return [];
    return [
      {
        id: f.id,
        name: f.name,
        kind: f.kind,
        parent_id: listedParent(listed, f.parent_id),
        sort_order: f.sort_order,
        lock_reason,
      },
    ];
  });
}

/** Every live row of her current coach's live community with the rules' answers for her, in list order (sort_order,
 *  then oldest). One round trip; none when she has no coach. */
export function lockedSpaceFacts(
  prisma: PrismaService,
  userId: string,
): Promise<LockedSpaceFact[]> {
  return prisma.$queryRaw<LockedSpaceFact[]>`
    WITH ws AS MATERIALIZED (
      SELECT w."id", w."coach_id", app.community_workspace_open(w."id", ${userId}) AS "member"
      FROM "community_workspaces" w JOIN "User" u ON u."id" = ${userId} AND u."coach_id" = w."coach_id"
      WHERE w."archived_at" IS NULL)
    SELECT c."id"::text AS "id", c."name", c."kind"::text AS "kind", c."visibility"::text AS "visibility",
      c."status"::text AS "status", c."parent_id"::text AS "parent_id", c."sort_order", ws."coach_id", ws."member",
      app.community_can_access(c."id", ${userId}) AS "open",
      (SELECT m."status"::text FROM "community_memberships" m
        WHERE m."cohort_id" = c."id" AND m."user_id" = ${userId}) AS "mine",
      EXISTS (SELECT 1 FROM "community_space_reads" r
        WHERE r."cohort_id" = c."id" AND r."user_id" = ${userId} AND r."left_at" IS NOT NULL) AS "left"
    FROM "community_cohorts" c JOIN ws ON ws."id" = c."workspace_id"
    WHERE c."archived_at" IS NULL
    ORDER BY c."workspace_id", c."sort_order", c."created_at", c."id"`;
}

/** GET /community/cohorts for a client: the stubs of `locked` (listed: the ids of `cohorts` in the same answer). */
export async function lockedSpaces(
  prisma: PrismaService,
  userId: string,
  listed: ReadonlySet<string>,
): Promise<LockedSpace[]> {
  const facts = await lockedSpaceFacts(prisma, userId);
  const asked = facts.filter((f) => f.visibility === 'package').map((f) => f.id);
  const links =
    asked.length === 0
      ? []
      : await prisma.communityCohortPackage.findMany({
          where: { cohort_id: { in: asked } },
          select: {
            cohort_id: true,
            package: {
              select: {
                id: true,
                name: true,
                coach_id: true,
                is_active: true,
                archived_at: true,
                published_at: true,
              },
            },
          },
          orderBy: [{ package: { created_at: 'asc' } }, { package_id: 'asc' }],
        });
  const selling =
    links.length > 0 &&
    (await prisma.user.count({
      where: { id: facts[0].coach_id, AND: [coachingCoachFor(userId)] },
    })) > 0;
  return lockedStubs({
    facts,
    packages: links.map((l) => ({ cohort_id: l.cohort_id, ...l.package })),
    selling,
    listed,
  });
}
