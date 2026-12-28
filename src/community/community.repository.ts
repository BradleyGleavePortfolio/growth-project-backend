import { Injectable } from '@nestjs/common';
import type { CommunityCohort } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { authorsWhoLeft, canEnterSpace, rowsWithSpaceAccess } from './community-space-access';

/** Name of a coach's auto-created community (B-E2E-1); the seed script reuses it. */
export const DEFAULT_WORKSPACE_NAME = 'Community';

/**
 * C6-B1 (owner ruling C6-HALL-POSTS op 1): the two spaces every coach starts
 * with, open to all the coach's clients. Announcements takes the coach's
 * messages only (members reply in threads); Everyone is open chat. Both renamable.
 * COACH-SPACE-SETTINGS-BE: both are stored default spaces (is_default_space, "Every client starts here");
 * 20270502011876 backfilled the communities made before it.
 */
export const DEFAULT_SPACES = [
  {
    name: 'Announcements',
    kind: 'announcement',
    posting_policy: 'coach',
    sort_order: 0,
    is_default_space: true,
  },
  { name: 'Everyone', kind: 'chat', posting_policy: 'all', sort_order: 1, is_default_space: true },
] as const;

/**
 * Data-access layer for the Community v1-2 foundation endpoints.
 *
 * Tenant scoping is enforced HERE, in application-layer query filters, not by
 * Postgres RLS. The app's Prisma connection uses the Supabase service_role
 * (BYPASSRLS), so RLS policies — which protect direct/Supabase-client access —
 * do not constrain these queries. Every method therefore filters by the
 * caller's membership or workspace ownership explicitly. The controller maps an
 * empty/null result to 403 so existence is never leaked to a non-member.
 *
 * "Default cohort" is derived, not stored: the schema has no is_default column
 * (see ADR-aligned schema), so the default is the oldest active cohort of a
 * workspace that is not a section (tie-broken by the lower sort_order).
 * COMMUNITY-LAYERS-BE: it was the lowest sort_order first, which the coach's
 * layout save now rewrites; a layout save never changes the default.
 */
const DEFAULT_SPACE = {
  where: { status: 'active', archived_at: null, kind: { not: 'section' } },
  orderBy: [{ created_at: 'asc' }, { sort_order: 'asc' }],
} as const;
/** COACH-LIST-PACKAGE-IDS-BE: a space's package links, the relation findCohortById loads (C6-BVIS). */
const SPACE_PACKAGES = { packages: { select: { package_id: true } } } as const;
@Injectable()
export class CommunityRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** The caller's oldest active row in a non-public space the rule opens (C6-BVIS), or null. */
  async findActiveMembershipForUser(userId: string) {
    const rows = await this.prisma.communityMembership.findMany({
      where: { user_id: userId, status: 'active', cohort: { visibility: { not: 'public' } } },
      orderBy: { joined_at: 'asc' },
    });
    return (
      (await rowsWithSpaceAccess(this.prisma, rows, (m) => [m.cohort_id, userId] as const))[0] ??
      null
    );
  }

  /** The workspace a coach owns, or null. */
  async findWorkspaceOwnedByCoach(coachId: string) {
    return this.prisma.communityWorkspace.findFirst({
      where: { coach_id: coachId, archived_at: null },
      orderBy: { created_at: 'asc' },
    });
  }

  /**
   * B-E2E-1: the coach's community, created on first open when the coach has
   * none, with the DEFAULT_SPACES (C6-B1). Both writes are idempotent on unique
   * keys (workspace slug, space workspace_id + name), so two first opens at once
   * land on the same rows. The spaces are written only on the call that finds no
   * open community, so a renamed default never comes back. An archived
   * community stays archived.
   */
  async ensureWorkspaceForCoach(coachId: string) {
    const existing = await this.findWorkspaceOwnedByCoach(coachId);
    if (existing) return existing;
    const slug = `coach-${coachId}`;
    const workspace = await this.prisma.communityWorkspace.upsert({
      where: { slug },
      create: { coach_id: coachId, name: DEFAULT_WORKSPACE_NAME, slug },
      update: {},
    });
    if (workspace.coach_id !== coachId || workspace.archived_at) return null;
    await this.prisma.communityCohort.createMany({
      data: DEFAULT_SPACES.map((s) => ({
        ...s,
        workspace_id: workspace.id,
        visibility: 'clients' as const,
      })),
      skipDuplicates: true,
    });
    return workspace;
  }

  /**
   * The derived default cohort for a coach's workspace (DEFAULT_SPACE): the
   * oldest active cohort that is not a section. Returns null when the coach has
   * no workspace or no such cohort.
   */
  async findDefaultCohortForCoach(coachId: string) {
    const workspace = await this.findWorkspaceOwnedByCoach(coachId);
    if (!workspace) return null;
    return this.prisma.communityCohort.findFirst({
      where: { workspace_id: workspace.id, ...DEFAULT_SPACE.where },
      orderBy: [...DEFAULT_SPACE.orderBy],
    });
  }

  /**
   * Idempotently create the student's membership in their coach's default
   * cohort. Keyed on the (cohort_id, user_id) unique constraint so concurrent
   * first-touch calls collapse to a single row.
   */
  async bootstrapStudentMembership(params: {
    workspaceId: string;
    cohortId: string;
    userId: string;
  }) {
    return this.prisma.communityMembership.upsert({
      where: {
        cohort_id_user_id: {
          cohort_id: params.cohortId,
          user_id: params.userId,
        },
      },
      create: {
        workspace_id: params.workspaceId,
        cohort_id: params.cohortId,
        user_id: params.userId,
        role: 'student',
        status: 'active',
        joined_at: new Date(),
      },
      update: {},
    });
  }

  /** Is the cohort the derived default for its workspace? */
  async isDefaultCohort(cohort: { id: string; workspace_id: string }): Promise<boolean> {
    const def = await this.prisma.communityCohort.findFirst({
      where: { workspace_id: cohort.workspace_id, ...DEFAULT_SPACE.where },
      orderBy: [...DEFAULT_SPACE.orderBy],
      select: { id: true },
    });
    return def?.id === cohort.id;
  }

  /**
   * CHALLENGE-LIST-BE: isDefaultCohort and the member count (membersNow) for a whole list of spaces, in two reads
   * however many spaces there are. The people of a space are the ones membersNow finds: whom app.community_can_access
   * lets in now (the coach, the coach's clients and people with a row in the community are the only candidates), without
   * those who left it and without a coach whose role was taken away. MATERIALIZED: else Postgres asks the access rule
   * for each candidate before it drops the repeats, ten times too often in a big community.
   * test/community/challenges/community-challenge-view.live.spec.ts holds the two together.
   */
  async spaceFacts(
    cohorts: ReadonlyArray<{ id: string; workspace_id: string }>,
  ): Promise<(cohortId: string) => { is_default: boolean; member_count: number }> {
    if (cohorts.length === 0) return () => ({ is_default: false, member_count: 0 });
    const [communities, counts] = await Promise.all([
      this.prisma.communityWorkspace.findMany({
        where: { id: { in: [...new Set(cohorts.map((c) => c.workspace_id))] } },
        select: {
          cohorts: {
            where: DEFAULT_SPACE.where,
            orderBy: [...DEFAULT_SPACE.orderBy],
            take: 1,
            select: { id: true },
          },
        },
      }),
      this.prisma.$queryRaw<{ c: string; n: number }[]>`
        WITH s AS (SELECT c."id", c."workspace_id", w."coach_id" FROM "community_cohorts" c
                   JOIN "community_workspaces" w ON w."id" = c."workspace_id"
                   WHERE c."id" = ANY(${cohorts.map((c) => c.id)}::uuid[])),
        p AS MATERIALIZED (SELECT s."id" AS "c", s."coach_id" AS "u" FROM s
              UNION SELECT s."id", u."id" FROM s JOIN "User" u ON u."coach_id" = s."coach_id"
              UNION SELECT s."id", m."user_id" FROM s
                JOIN "community_memberships" m ON m."workspace_id" = s."workspace_id")
        SELECT p."c"::text AS "c", count(*)::int AS "n" FROM p
        WHERE app.community_can_access(p."c", p."u", false)
          AND NOT EXISTS (SELECT 1 FROM s JOIN "User" u ON u."id" = s."coach_id"
            WHERE s."id" = p."c" AND u."id" = p."u" AND u."role" NOT IN ('coach', 'owner'))
          AND NOT EXISTS (SELECT 1 FROM "community_space_reads" r
            WHERE r."cohort_id" = p."c" AND r."user_id" = p."u" AND r."left_at" IS NOT NULL)
          AND NOT EXISTS (SELECT 1 FROM s JOIN "User" u ON u."id" = s."coach_id"
            WHERE s."id" = p."c" AND u."id" = p."u" AND u."role" NOT IN ('coach', 'owner'))
        GROUP BY p."c"`,
    ]);
    const defaults = new Set(communities.flatMap((w) => w.cohorts.map((c) => c.id)));
    const members = new Map(counts.map((r) => [r.c, r.n]));
    return (id) => ({ is_default: defaults.has(id), member_count: members.get(id) ?? 0 });
  }

  async findWorkspaceById(workspaceId: string) {
    return this.prisma.communityWorkspace.findUnique({
      where: { id: workspaceId },
    });
  }

  /** COMMUNITY-NAME-BE: a community's coach, with the business name they may take over as its name. */
  async findWorkspaceCoach(coachId: string) {
    return this.prisma.user.findUnique({
      where: { id: coachId },
      select: {
        id: true,
        name: true,
        profile: { select: { avatar_url: true } },
        coach_profile: { select: { business_name: true } },
      },
    });
  }

  /** COMMUNITY-NAME-BE: the name alone; the slug stays, so no link breaks. False: archived, nothing written. */
  async renameWorkspace(workspaceId: string, name: string): Promise<boolean> {
    const { count } = await this.prisma.communityWorkspace.updateMany({
      where: { id: workspaceId, archived_at: null },
      data: { name },
    });
    return count > 0;
  }

  /** True when the rule lets the caller into a space of the workspace that is not public. */
  async userHasMembershipInWorkspace(workspaceId: string, userId: string): Promise<boolean> {
    const spaces = await this.prisma.communityCohort.findMany({
      where: { workspace_id: workspaceId, visibility: { not: 'public' } },
      select: { id: true },
    });
    return (
      (await rowsWithSpaceAccess(this.prisma, spaces, (c) => [c.id, userId] as const)).length > 0
    );
  }

  /**
   * Cohorts the caller can see:
   *  - students: the spaces of their rows and their coach's community the rule opens;
   *  - coaches:  all cohorts in workspaces they own;
   *  - owners:   every cohort.
   * Scope is always server-derived from the caller's role/identity.
   * COACH-LIST-PACKAGE-IDS-BE: the owner's and the coach's rows carry their package links (one query for the
   * whole list, as findCohortById); a student's rows load none.
   */
  async findCohortsForUser(params: {
    userId: string;
    role: 'student' | 'coach' | 'owner';
  }): Promise<Array<CommunityCohort & { packages?: { package_id: string }[] }>> {
    if (params.role === 'owner') {
      return this.prisma.communityCohort.findMany({
        where: { archived_at: null },
        orderBy: [{ workspace_id: 'asc' }, { sort_order: 'asc' }, { created_at: 'asc' }],
        include: SPACE_PACKAGES,
      });
    }
    if (params.role === 'coach') {
      return this.prisma.communityCohort.findMany({
        where: {
          archived_at: null,
          workspace: { coach_id: params.userId, archived_at: null },
        },
        orderBy: [{ workspace_id: 'asc' }, { sort_order: 'asc' }, { created_at: 'asc' }],
        include: SPACE_PACKAGES,
      });
    }
    const me = await this.prisma.user.findUnique({
      where: { id: params.userId },
      select: { coach_id: true },
    });
    const candidates = await this.prisma.communityCohort.findMany({
      where: {
        archived_at: null,
        OR: [
          { memberships: { some: { user_id: params.userId, status: 'active' } } },
          ...(me?.coach_id ? [{ workspace: { coach_id: me.coach_id } }] : []),
        ],
      },
      orderBy: [{ workspace_id: 'asc' }, { sort_order: 'asc' }, { created_at: 'asc' }],
    });
    return rowsWithSpaceAccess(this.prisma, candidates, (c) => [c.id, params.userId] as const);
  }

  async findCohortById(cohortId: string) {
    return this.prisma.communityCohort.findUnique({
      where: { id: cohortId },
      include: { packages: { select: { package_id: true } } }, // C6-BVIS: what opens a package space
    });
  }

  /** True when the rule lets the caller into the cohort. */
  async canEnterCohort(cohortId: string, userId: string): Promise<boolean> {
    return canEnterSpace(this.prisma, cohortId, userId);
  }

  /** The caller's membership in a specific cohort (any status), or null. */
  async findMembershipInCohort(cohortId: string, userId: string) {
    return this.prisma.communityMembership.findUnique({
      where: { cohort_id_user_id: { cohort_id: cohortId, user_id: userId } },
    });
  }

  /**
   * Bounded "Today" content for a workspace, fetched concurrently (no N+1):
   * nearest upcoming event, the pinned posts newest pin first, active challenge
   * with the nearest ends_at; workspace-wide or in a space the rule opens to the
   * caller. LS-1197 B2: every pin comes back, not only the newest, so getToday
   * can apply the author rule (block, ban, departure) and keep the next pin
   * that passes; pins are few (a coach pins each by hand).
   */
  async findTodayContent(workspaceId: string, userId: string, now: Date) {
    const spaces = await this.prisma.communityCohort.findMany({
      where: { workspace_id: workspaceId },
      select: { id: true },
    });
    const open = await rowsWithSpaceAccess(this.prisma, spaces, (c) => [c.id, userId] as const);
    const inSpace = { OR: [{ cohort_id: null }, { cohort_id: { in: open.map((c) => c.id) } }] };
    const [event, pinnedPosts, challenge] = await Promise.all([
      this.prisma.communityEvent.findFirst({
        where: {
          ...inSpace,
          workspace_id: workspaceId,
          // Until its start: the minute job moves an event on to `tomorrow` 24 hours before it.
          state: { in: ['scheduled', 'tomorrow'] },
          starts_at: { gte: now },
          canceled_at: null,
        },
        orderBy: { starts_at: 'asc' },
      }),
      this.prisma.communityPost.findMany({
        where: {
          ...inSpace,
          workspace_id: workspaceId,
          pinned_at: { not: null },
          visibility: 'active',
          deleted_at: null,
        },
        orderBy: [{ pinned_at: 'desc' }, { id: 'asc' }],
        select: { id: true, title: true, author_id: true, workspace_id: true, cohort_id: true },
      }),
      this.prisma.communityChallenge.findFirst({
        where: {
          ...inSpace,
          workspace_id: workspaceId,
          status: 'active',
          archived_at: null,
          ends_at: { not: null },
        },
        orderBy: { ends_at: 'asc' },
      }),
    ]);
    return { event, pinnedPosts, challenge };
  }

  /**
   * Count cohort messages newer than the caller's last-read marker, excluding
   * messages the caller sent. Bounded to the caller's active cohorts.
   */
  async countUnreadCohortMessages(params: {
    userId: string;
    cohortIds: string[];
    since: Date | null;
  }): Promise<number> {
    if (params.cohortIds.length === 0) return 0;
    // #168-4: the badge matches the list: no row by an author banned from that
    // community, in a block with the reader either way, or who left it.
    const hidden = await authorsWhoLeft(this.prisma, params.cohortIds, params.userId);
    return this.prisma.communityMessage.count({
      where: {
        ...(hidden.length > 0
          ? { NOT: hidden.map(([s, a]) => ({ cohort_id: s, sender_id: a })) }
          : {}),
        scope: 'cohort',
        cohort_id: { in: params.cohortIds },
        sender_id: { not: params.userId },
        deleted_at: null,
        // Cross-surface containment: only plain cohort chat messages
        // (plan_context_type === null) count toward unread. Sub-surface rows
        // — post comments and v3-1 challenge comments / opt-in sentinels — carry
        // a non-null discriminator and must never inflate the unread badge.
        plan_context_type: null,
        ...(params.since ? { created_at: { gt: params.since } } : {}),
      },
    });
  }

  /** Active cohort ids the caller belongs to. */
  async findActiveCohortIdsForUser(userId: string): Promise<string[]> {
    const rows = await this.prisma.communityMembership.findMany({
      where: { user_id: userId, status: 'active' },
      select: { cohort_id: true },
    });
    const open = await rowsWithSpaceAccess(
      this.prisma,
      rows,
      (r) => [r.cohort_id, userId] as const,
    );
    return open.map((r) => r.cohort_id);
  }

  /**
   * COACH-SPACE-SETTINGS-BE: the welcome card's first-run flag (S2_d1_first) for the community's coach: true while
   * the spaces not deleted are exactly the two default spaces and he has written nothing in the community (no space
   * message of any kind, a deleted one included, and no post). Read only when the space count already allows it.
   */
  async coachFirstRun(workspaceId: string, coachId: string): Promise<boolean> {
    const spaces = await this.prisma.communityCohort.findMany({
      where: { workspace_id: workspaceId, archived_at: null },
      select: { is_default_space: true },
    });
    if (spaces.length !== DEFAULT_SPACES.length || !spaces.every((s) => s.is_default_space))
      return false;
    const [message, post] = await Promise.all([
      this.prisma.communityMessage.findFirst({
        where: { workspace_id: workspaceId, sender_id: coachId, scope: 'cohort' },
        select: { id: true },
      }),
      this.prisma.communityPost.findFirst({
        where: { workspace_id: workspaceId, author_id: coachId },
        select: { id: true },
      }),
    ]);
    return !message && !post;
  }
}
