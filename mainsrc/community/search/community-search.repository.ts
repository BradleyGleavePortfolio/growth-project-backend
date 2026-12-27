import { Injectable } from '@nestjs/common';
import { type CommunityCohort, CommunitySearchKind, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { membersNow, rowsWithSpaceAccess } from '../community-space-access';
import { leftSpaces } from '../leave-mute/community-leave-mute.service';
import { onlyByLink } from '../link-joiners';
import { SEARCH_QUERY_TIMEOUT_MS } from './community-search.dto';

/** COMMUNITY-SEARCH-BE: a space the viewer may read now (view=groups). */
export type SearchSpace = Pick<
  CommunityCohort,
  'id' | 'workspace_id' | 'name' | 'kind' | 'visibility'
>;

/** COMMUNITY-SEARCH-BE: a space chat message that matched; `at` is created_at to the microsecond (the cursor). */
export interface SpaceMessageHit {
  id: string;
  created_at: Date;
  at: string;
  space_id: string;
  sender_id: string;
  kind: string;
  parent_message_id: string | null;
  fragment: string;
}

/** COMMUNITY-SEARCH-BE: a message's words up to this length come back whole, longer ones as a fragment. */
export const SEARCH_WHOLE_TEXT_MAX = 280;

/**
 * COMMUNITY-SEARCH-BE: the live query behind view=groups' messages, one statement with the rule in it (a filter
 * after the LIMIT would cut a page short): space chat rows only (no DM, no post comment, nothing deleted) of the
 * spaces the caller passes, whose author stays in the community (app.community_author_stays), is not banned from
 * it (app.community_author_unbanned) and is in no block with the viewer (app.users_in_block); the viewer keeps
 * their own. The match expression and the three predicates are the partial index's (20270502011870), so the
 * index answers it. ts_headline marks each matched word between chr(1) and chr(2) (taken out of the words first).
 */
export function spaceMessagesSql(p: {
  workspaceId: string;
  viewerId: string;
  spaceIds: string[];
  term: string;
  limit: number;
  cursor?: { at: string; id: string };
}): Prisma.Sql {
  const after = p.cursor
    ? Prisma.sql`AND (m."created_at", m."id") < (${p.cursor.at}::timestamptz, ${p.cursor.id}::uuid)`
    : Prisma.empty;
  return Prisma.sql`
    SELECT m."id"::text AS "id", m."created_at", m."created_at"::text AS "at", m."cohort_id"::text AS "space_id",
      m."sender_id", m."kind"::text AS "kind", m."parent_message_id"::text AS "parent_message_id",
      ts_headline('english', translate(m."body", chr(1) || chr(2), ''), q."t",
        'StartSel=' || chr(1) || ', StopSel=' || chr(2) || CASE WHEN char_length(m."body") <= ${SEARCH_WHOLE_TEXT_MAX}
          THEN ', HighlightAll=true' ELSE ', MaxWords=30, MinWords=15' END) AS "fragment"
    FROM "community_messages" m, websearch_to_tsquery('english', ${p.term}) AS q("t")
    WHERE m."workspace_id" = ${p.workspaceId}::uuid
      AND m."cohort_id" = ANY(${p.spaceIds}::uuid[])
      AND m."scope" = 'cohort' AND m."deleted_at" IS NULL AND m."plan_context_type" IS NULL
      AND to_tsvector('english', COALESCE(m."body", '')) @@ q."t"
      AND (m."sender_id" = ${p.viewerId} OR (app.community_author_stays(m."workspace_id", m."cohort_id", m."sender_id")
        AND app.community_author_unbanned(m."workspace_id", m."sender_id")))
      AND NOT app.users_in_block(${p.viewerId}, m."sender_id")
      ${after}
    ORDER BY m."created_at" DESC, m."id" DESC
    LIMIT ${p.limit}`;
}

/**
 * v3-4 community-search repository — the ONLY place that talks to the
 * community_search_entries table. Two responsibilities:
 *
 *   1. WRITE (indexer): idempotent upsert of one search row per target, keyed
 *      by the @@unique([workspaceId, kind, targetId]) constraint. Re-indexing
 *      the same target is a no-op-equivalent UPDATE (brief test 7).
 *   2. READ (search): a full-text query over the tsvector GIN index, scoped
 *      DB-side to the caller's visible cohorts + role (brief test 1 RLS), with
 *      `softDeletedAt IS NULL` on EVERY path (brief test 2). The query is
 *      timeout-bounded via a statement_timeout wrapped transaction (brief).
 *
 * The app connects as service_role (BYPASSRLS) — tenancy is enforced HERE in
 * the SQL predicates; the migration's RLS policies are defence-in-depth.
 */
@Injectable()
export class CommunitySearchRepository {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Idempotent index write. The unique key makes a re-index an UPDATE of the
   * excerpt / roles / cohort / soft-delete state, never a duplicate row.
   */
  async upsertEntry(input: {
    workspaceId: string;
    cohortId: string | null;
    kind: CommunitySearchKind;
    targetId: string;
    authorId: string | null;
    excerpt: string;
    visibleToRoles: string[];
    softDeletedAt: Date | null;
  }): Promise<{ id: string; created: boolean }> {
    // Detect create-vs-update so the indexer can fire the right telemetry and
    // tests can assert idempotency without a second DB round-trip.
    const existing = await this.prisma.communitySearchEntry.findUnique({
      where: {
        workspaceId_kind_targetId: {
          workspaceId: input.workspaceId,
          kind: input.kind,
          targetId: input.targetId,
        },
      },
      select: { id: true },
    });

    const row = await this.prisma.communitySearchEntry.upsert({
      where: {
        workspaceId_kind_targetId: {
          workspaceId: input.workspaceId,
          kind: input.kind,
          targetId: input.targetId,
        },
      },
      create: {
        workspaceId: input.workspaceId,
        cohortId: input.cohortId,
        kind: input.kind,
        targetId: input.targetId,
        authorId: input.authorId,
        excerpt: input.excerpt,
        visibleToRoles: input.visibleToRoles,
        softDeletedAt: input.softDeletedAt,
      },
      update: {
        cohortId: input.cohortId,
        authorId: input.authorId,
        excerpt: input.excerpt,
        visibleToRoles: input.visibleToRoles,
        softDeletedAt: input.softDeletedAt,
      },
      select: { id: true },
    });

    return { id: row.id, created: existing === null };
  }

  /** Mark a target's search row soft-deleted (search must not return it). */
  async softDeleteEntry(
    workspaceId: string,
    kind: CommunitySearchKind,
    targetId: string,
    at: Date,
  ): Promise<void> {
    await this.prisma.communitySearchEntry.updateMany({
      where: { workspaceId, kind, targetId },
      data: { softDeletedAt: at },
    });
  }

  /**
   * Full-text search. ALL of: workspace scope, role allowlist (`role = ANY
   * visible_to_roles`), cohort visibility (row.cohort_id IS NULL = workspace
   * hall, visible to any workspace member; else the cohort must be in
   * `accessibleCohortIds`), soft-delete filter, optional kind filter, and a
   * keyset cursor are pushed DB-side. C6-MOVED-SEARCH: so is the moved-client
   * rule (app.community_author_stays, as the row policies): a client who moved
   * away is not found in this Hall or its spaces that are not public, and a
   * page is never cut short by it. The match uses websearch_to_tsquery so a
   * user term can never inject tsquery operators.
   *
   * Ranking: ts_rank desc, then createdAt desc, then id desc (stable cursor).
   */
  async search(params: {
    workspaceId: string;
    role: string;
    isCoach: boolean;
    accessibleCohortIds: string[];
    term: string;
    kind?: CommunitySearchKind;
    cohortId?: string;
    limit: number;
    cursor?: { rank: number; createdAt: Date; id: string };
  }): Promise<
    Array<{
      id: string;
      kind: CommunitySearchKind;
      target_id: string;
      cohort_id: string | null;
      author_id: string | null;
      excerpt: string;
      created_at: Date;
      rank: number;
    }>
  > {
    const { workspaceId, role, isCoach, accessibleCohortIds, term, kind, cohortId, limit } = params;

    // A coach who owns the workspace sees every cohort; a member sees the hall
    // (cohort_id IS NULL) plus only their accessible cohorts.
    const cohortVisibility = isCoach
      ? Prisma.sql`TRUE`
      : Prisma.sql`(
          "cohortId" IS NULL
          OR "cohortId" = ANY(${accessibleCohortIds}::uuid[])
        )`;

    const kindFilter = kind
      ? Prisma.sql`AND "kind" = ${kind}::"CommunitySearchKind"`
      : Prisma.empty;

    const cohortFilter = cohortId ? Prisma.sql`AND "cohortId" = ${cohortId}::uuid` : Prisma.empty;

    // Keyset cursor: (rank, createdAt, id) strictly after the previous page.
    const cursorFilter = params.cursor
      ? Prisma.sql`AND (
          ts_rank(search_tsv, websearch_to_tsquery('english', ${term})),
          "createdAt",
          "id"
        ) < (
          ${params.cursor.rank}::real,
          ${params.cursor.createdAt}::timestamptz,
          ${params.cursor.id}
        )`
      : Prisma.empty;

    const rows = await this.prisma.$transaction(
      async (tx) => {
        // Bound the statement so a pathological query cannot exceed the budget
        // (brief: AbortSignal.timeout(5000) equivalent, enforced server-side).
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${SEARCH_QUERY_TIMEOUT_MS}`);
        return tx.$queryRaw<
          Array<{
            id: string;
            kind: CommunitySearchKind;
            target_id: string;
            cohort_id: string | null;
            author_id: string | null;
            excerpt: string;
            created_at: Date;
            rank: number;
          }>
        >(Prisma.sql`
          SELECT
            "id",
            "kind",
            "targetId"  AS target_id,
            "cohortId"  AS cohort_id,
            "authorId"  AS author_id,
            "excerpt",
            "createdAt" AS created_at,
            ts_rank(search_tsv, websearch_to_tsquery('english', ${term})) AS rank
          FROM "community_search_entries"
          WHERE "workspaceId" = ${workspaceId}::uuid
            AND "softDeletedAt" IS NULL
            AND ${role} = ANY("visibleToRoles")
            AND ${cohortVisibility}
            AND app.community_author_stays("workspaceId", "cohortId", "authorId"::text)
            AND app.community_author_unbanned("workspaceId", "authorId"::text) -- #168-4: a banned author's words, out of the page
            AND search_tsv @@ websearch_to_tsquery('english', ${term})
            ${kindFilter}
            ${cohortFilter}
            ${cursorFilter}
          ORDER BY rank DESC, "createdAt" DESC, "id" DESC
          LIMIT ${limit}
        `);
      },
      { timeout: SEARCH_QUERY_TIMEOUT_MS + 1_000 },
    );

    return rows;
  }

  // ── COMMUNITY-SEARCH-BE: view=groups ─────────────────────────────────────

  /**
   * The spaces of the workspace the viewer may read now, in list order: `everySpace` (the workspace's coach, the
   * platform owner) every space that is not archived, as GET /community/cohorts lists them; anyone else the
   * spaces app.community_can_access opens. Less the spaces the viewer left (closes b#1168's left-spaces gap for
   * these kinds) and sections (they take no messages and open no chat).
   */
  async readableSpaces(
    workspaceId: string,
    viewerId: string,
    everySpace: boolean,
  ): Promise<SearchSpace[]> {
    const spaces = await this.prisma.communityCohort.findMany({
      where: { workspace_id: workspaceId, archived_at: null, kind: { not: 'section' } },
      select: { id: true, workspace_id: true, name: true, kind: true, visibility: true },
      orderBy: [{ sort_order: 'asc' }, { created_at: 'asc' }, { id: 'asc' }],
    });
    const open = everySpace
      ? spaces
      : await rowsWithSpaceAccess(this.prisma, spaces, (c) => [c.id, viewerId] as const);
    const left = await leftSpaces(
      this.prisma,
      viewerId,
      open.map((c) => c.id),
    );
    return open.filter((c) => !left.has(c.id));
  }

  /** A space's member count, as GET /community/cohorts counts it (membersNow). */
  async memberCount(space: SearchSpace): Promise<number> {
    return (await membersNow(this.prisma, space)).length;
  }

  /** The people of each space now (membersNow listed: the member list's rule), and their stored names. */
  async peopleOf(
    spaces: SearchSpace[],
  ): Promise<{ lists: string[][]; names: Map<string, string | null> }> {
    const lists = await Promise.all(spaces.map((c) => membersNow(this.prisma, c, true)));
    const ids = [...new Set(lists.flat())];
    const users = ids.length
      ? await this.prisma.user.findMany({
          where: { id: { in: ids } },
          select: { id: true, name: true },
        })
      : [];
    return { lists, names: new Map(users.map((u) => [u.id, u.name])) };
  }

  /** b#1271 (LO B1 = LS B1): of [space, person] pairs, who is there only by its link (onlyByLink, the roster's rule). */
  onlyByLink(viewerId: string, pairs: ReadonlyArray<readonly [string, string]>) {
    return onlyByLink(this.prisma, viewerId, pairs);
  }

  /** Stored names of these people. */
  async namesOf(ids: string[]): Promise<Map<string, string | null>> {
    if (ids.length === 0) return new Map();
    const users = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });
    return new Map(users.map((u) => [u.id, u.name]));
  }

  /** The matched space chat messages (spaceMessagesSql), newest first, inside the search's time budget. */
  async spaceMessages(params: Parameters<typeof spaceMessagesSql>[0]): Promise<SpaceMessageHit[]> {
    if (params.spaceIds.length === 0) return [];
    return this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${SEARCH_QUERY_TIMEOUT_MS}`);
        return tx.$queryRaw<SpaceMessageHit[]>(spaceMessagesSql(params));
      },
      { timeout: SEARCH_QUERY_TIMEOUT_MS + 1_000 },
    );
  }
}
