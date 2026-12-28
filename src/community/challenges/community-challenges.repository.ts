import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type {
  CommunityChallenge,
  CommunityChallengeParticipation,
  CommunityChallengeStatus,
  CommunityMessage,
} from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { takesPart } from './community-challenge-people';
import { keyedWrite } from '../messages/message-idempotency';

/**
 * A single page of a cursor-paginated read (D-040). `items` is at most `limit`
 * rows; `nextCursor` is the id of the last item when a further page exists
 * (the repository fetched `limit + 1` rows and saw the overflow row), else
 * null. The service maps this directly onto the `{ items, next_cursor }` API
 * contract — `next_cursor` is therefore always an id the caller can replay as
 * `cursor` to fetch the following page.
 */
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

/** CHALLENGE-LIFE-BE: a challenge in three numbers, for its coach (crowds). */
export interface ChallengeCrowd {
  joined_count: number;
  finished_count: number;
  can_join_count: number;
  taken_out_count: number; // CHALLENGE-STAY-BE: beside the three
}

/** Not the coach of the community and no co-coach of it: `row` has its "workspace_id", "coach_id" and "user_id". */
const student = (row: Prisma.Sql) => Prisma.sql`${row}."user_id" <> ${row}."coach_id"
  AND NOT EXISTS (SELECT 1 FROM "community_memberships" m WHERE m."workspace_id" = ${row}."workspace_id"
    AND m."user_id" = ${row}."user_id" AND m."role" <> 'student' AND m."status" = 'active')`;

/** The place of a challenge as SQL values, for takesPart. */
const placeSql = (c: Pick<CommunityChallenge, 'workspace_id' | 'cohort_id'>) =>
  [Prisma.sql`${c.workspace_id}::uuid`, Prisma.sql`${c.cohort_id}::uuid`] as const;

/**
 * Clamp a repository limit defensively. The DTO already enforces 1..50, but the
 * repository is the last line before the database, so an internal caller that
 * bypasses the DTO still cannot trigger an unbounded or absurd `take`. A
 * missing limit falls back to the shared default page size.
 */
function clampLimit(limit: number | undefined): number {
  const n = limit ?? PAGE_DEFAULT_LIMIT;
  if (!Number.isFinite(n)) return PAGE_DEFAULT_LIMIT;
  return Math.max(1, Math.min(PAGE_MAX_LIMIT, Math.trunc(n)));
}

const PAGE_DEFAULT_LIMIT = 20;
const PAGE_MAX_LIMIT = 50;

/**
 * Data access for community challenges.
 *
 * Tenant scoping follows the v1-2 doctrine (community.repository.ts): the app
 * connects as the Supabase service_role (BYPASSRLS), so isolation is enforced
 * HERE in explicit query filters, never assumed from Postgres RLS. Every method
 * takes an already-authorised workspace / cohort / challenge id resolved by the
 * service layer.
 *
 * No schema is introduced (R69). The CommunityChallenge and
 * CommunityChallengeParticipation models already exist on main. Two challenge
 * sub-surfaces have no dedicated model, so each REUSES the existing
 * CommunityMessage model with a distinct plan_context_type discriminator:
 *   - challenge encouragement comments → CHALLENGE_COMMENT_CONTEXT_TYPE
 *   - per-participant leaderboard opt-in flag → CHALLENGE_OPTIN_CONTEXT_TYPE
 * Both are scope='cohort' rows carrying a non-null plan_context_type, so the
 * cohort chat feed (which lists only plan_context_type=null rows — see
 * community-messages.repository.ts) never surfaces them.
 *
 * community_messages has a COMPOSITE primary key [id, created_at] (range
 * partitioning), so single-row reads use findFirst({ where: { id } }) and
 * mutations resolve the partition key first, then write by the composite unique.
 */
@Injectable()
export class CommunityChallengesRepository {
  constructor(private readonly prisma: PrismaService) {}

  // ── Challenge definitions ──────────────────────────────────────────────────

  async createChallenge(params: {
    workspaceId: string;
    cohortId: string | null;
    createdById: string;
    title: string;
    description: string | null;
    startsAt: Date | null;
    endsAt: Date | null;
    metricKey: string | null;
    targetValue: number | null;
    unit: string | null;
    leaderboardEnabled: boolean;
  }): Promise<CommunityChallenge> {
    return this.prisma.communityChallenge.create({
      data: {
        workspace_id: params.workspaceId,
        cohort_id: params.cohortId,
        created_by_id: params.createdById,
        title: params.title,
        description: params.description,
        status: 'active',
        starts_at: params.startsAt,
        ends_at: params.endsAt,
        metric_key: params.metricKey,
        target_value: params.targetValue === null ? null : new Prisma.Decimal(params.targetValue),
        unit: params.unit,
        leaderboard_enabled: params.leaderboardEnabled,
      },
    });
  }

  async findChallengeById(challengeId: string): Promise<CommunityChallenge | null> {
    return this.prisma.communityChallenge.findUnique({
      where: { id: challengeId },
    });
  }

  /**
   * Cursor-paginated challenge list (D-040). Fetches `limit + 1` rows so the
   * presence of an overflow row reveals whether a further page exists without a
   * second COUNT query; the overflow row is dropped and its predecessor's id
   * becomes `nextCursor`. `cursor` (when present) is the id of the last item of
   * the previous page; `skip: 1` excludes that anchor row from this page.
   *
   * The caller's READ-visibility predicate is pushed INTO this query (B-PAG-1
   * R3): a non-coach passes `visibleCohortIds`, so the page and its cursor
   * anchor are restricted to workspace-wide rows (cohort_id = null) plus the
   * cohorts they actively belong to; a coach passes `null` for workspace-wide
   * visibility. Because the page, the overflow row that yields `nextCursor`, and
   * the cursor anchor all share this one predicate, a hidden cohort challenge
   * can never be returned, become a public cursor token, or be replayed as a
   * submitted cursor — such a cursor simply does not resolve in scope and the
   * read degrades to the first visible page (Failure #5 IDOR).
   *
   * The cursor is resolved INSIDE that same visibility filter via a scoped
   * findFirst before it reaches Prisma. A stale, deleted, or foreign cursor (one
   * that does not resolve within this scope) yields no cursor clause, so the
   * read degrades to the first page rather than keying off a row the caller may
   * not see. Ordering carries a deterministic `id` tiebreak so equal-`created_at`
   * rows page in a stable, repeatable order.
   */
  async listChallenges(params: {
    // null → no community of their own: only `joinedElsewhere`.
    workspaceId: string | null;
    cohortId: string | null;
    status: CommunityChallengeStatus | null;
    // null → coach/owner workspace-wide visibility; a list → non-coach who sees
    // workspace-wide rows plus exactly these actively-joined cohorts.
    visibleCohortIds: string[] | null;
    // CHALLENGE-STAY-BE: whose list it is, without the challenges they were taken out of; none for the coach's own.
    readerId?: string | null;
    joinedElsewhere?: string[]; // and these, of other communities (joinedElsewhere)
    limit?: number;
    cursor?: string;
  }): Promise<Page<CommunityChallenge>> {
    const limit = clampLimit(params.limit);
    const here: Prisma.CommunityChallengeWhereInput = {
      ...(params.workspaceId !== null ? { workspace_id: params.workspaceId } : {}),
      ...(params.cohortId !== null ? { cohort_id: params.cohortId } : {}),
      ...(params.visibleCohortIds !== null
        ? {
            OR: [{ cohort_id: null }, { cohort_id: { in: params.visibleCohortIds } }],
          }
        : {}),
      ...(params.readerId
        ? { participants: { none: { user_id: params.readerId, removed_at: { not: null } } } }
        : {}),
    };
    const elsewhere = { id: { in: params.joinedElsewhere ?? [] } };
    const filter: Prisma.CommunityChallengeWhereInput = {
      archived_at: null,
      ...(params.status !== null ? { status: params.status } : {}),
      ...(params.workspaceId === null
        ? elsewhere
        : params.joinedElsewhere?.length
          ? { OR: [here, elsewhere] }
          : here),
    };

    let cursorClause: { cursor: { id: string }; skip: 1 } | null = null;
    if (params.cursor) {
      const anchor = await this.prisma.communityChallenge.findFirst({
        where: { ...filter, id: params.cursor },
        select: { id: true },
      });
      if (anchor) {
        cursorClause = { cursor: { id: anchor.id }, skip: 1 };
      }
    }

    const rows = await this.prisma.communityChallenge.findMany({
      where: filter,
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(cursorClause ?? {}),
    });
    return this.paginate(rows, limit);
  }

  /**
   * Slice a `limit + 1` fetch down to one page and derive the cursor. When the
   * extra row is present a further page exists, so the overflow row is dropped
   * and the last KEPT row's id is the cursor; otherwise this is the final page
   * and the cursor is null. Shared by every id-keyed paginated read here.
   */
  private paginate<T extends { id: string }>(rows: T[], limit: number): Page<T> {
    if (rows.length > limit) {
      const items = rows.slice(0, limit);
      return { items, nextCursor: items[items.length - 1].id };
    }
    return { items: rows, nextCursor: null };
  }

  /** CHALLENGE-LIFE-BE: changes a challenge that still runs; with `ifNobodyJoined`, only while nobody has joined it.
   *  The write itself asks, so the end or a first join in the same moment wins: null, nothing written. */
  async updateRunning(
    challengeId: string,
    data: Prisma.CommunityChallengeUpdateManyMutationInput,
    ifNobodyJoined: boolean,
  ): Promise<CommunityChallenge | null> {
    const { count } = await this.prisma.communityChallenge.updateMany({
      where: {
        id: challengeId,
        archived_at: null,
        status: { not: 'completed' },
        ...(ifNobodyJoined ? { participants: { none: {} } } : {}),
      },
      data,
    });
    return count === 0 ? null : this.findChallengeById(challengeId);
  }

  /** CHALLENGE-LIFE-BE: the coach ends a running challenge now. One that is over keeps its end. */
  async endChallenge(challengeId: string, now: Date): Promise<CommunityChallenge | null> {
    await this.prisma.$executeRaw`
      UPDATE "community_challenges"
      SET "status" = 'completed', "ends_at" = LEAST("ends_at", ${now}), "updated_at" = ${now}
      WHERE "id" = ${challengeId}::uuid AND "status" = 'active' AND "archived_at" IS NULL`;
    return this.findChallengeById(challengeId);
  }

  /** CHALLENGE-LIFE-BE: closes the challenges whose last day has passed, at most `limit`, and answers their ids. The
   *  statement locks what it closes and skips what another server holds, so each one is closed once. */
  async closeDue(now: Date, limit: number): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      UPDATE "community_challenges" SET "status" = 'completed', "updated_at" = ${now}
      WHERE "id" IN (SELECT "id" FROM "community_challenges"
                     WHERE "status" = 'active' AND "archived_at" IS NULL AND "ends_at" <= ${now}
                     ORDER BY "ends_at" LIMIT ${limit} FOR UPDATE SKIP LOCKED)
      RETURNING "id"`;
    return rows.map((r) => r.id);
  }

  /**
   * CHALLENGE-LIFE-BE, for the coach of the community: per challenge how many people joined, how many of those reached
   * the goal, and how many may join (who may enter the space, or the community of a challenge without one). All three
   * count the same people, so the first two never pass the third: nobody who left or is banned, and not the coach or a
   * co-coach, joined or not. CHALLENGE-STAY-BE: `stayed` joined and has another coach now, they are in all three; who was
   * taken out is in none. One read for a whole page; numbers only, never who.
   */
  async crowds(challengeIds: string[]): Promise<Map<string, ChallengeCrowd>> {
    const rows = await this.prisma.$queryRaw<(ChallengeCrowd & { id: string })[]>`
      WITH c AS (SELECT c."id", c."workspace_id", c."cohort_id", w."coach_id" FROM "community_challenges" c
                 JOIN "community_workspaces" w ON w."id" = c."workspace_id"
                 WHERE c."id" = ANY(${challengeIds}::uuid[])),
      place AS (SELECT DISTINCT "workspace_id", "cohort_id", "coach_id" FROM c),
      p AS MATERIALIZED (SELECT place.*, u."id" AS "user_id" FROM place JOIN "User" u ON u."coach_id" = place."coach_id"
            UNION SELECT place.*, m."user_id" FROM place
              JOIN "community_memberships" m ON m."workspace_id" = place."workspace_id"),
      who AS (SELECT * FROM p WHERE ${student(Prisma.sql`p`)}
        AND ${takesPart(Prisma.sql`p."workspace_id"`, Prisma.sql`p."cohort_id"`, Prisma.sql`p."user_id"`, false)}),
      stayed AS (SELECT c.*, j."user_id" FROM c
        JOIN "community_challenge_participations" j ON j."challenge_id" = c."id"
        JOIN "User" u ON u."id" = j."user_id" AND u."coach_id" IS DISTINCT FROM c."coach_id"),
      crowd AS (SELECT c."id", who."user_id" FROM c
          JOIN who ON who."workspace_id" = c."workspace_id" AND who."cohort_id" IS NOT DISTINCT FROM c."cohort_id"
        UNION SELECT stayed."id", stayed."user_id" FROM stayed WHERE ${student(Prisma.sql`stayed`)}
          AND ${takesPart(Prisma.sql`stayed."workspace_id"`, Prisma.sql`stayed."cohort_id"`, Prisma.sql`stayed."user_id"`, true)})
      SELECT c."id"::text AS "id",
        count(crowd."user_id") FILTER (WHERE j."removed_at" IS NULL)::int AS "can_join_count",
        count(j."id") FILTER (WHERE j."removed_at" IS NULL)::int AS "joined_count",
        count(j."completed_at") FILTER (WHERE j."removed_at" IS NULL)::int AS "finished_count",
        (SELECT count(*) FROM "community_challenge_participations" t
          WHERE t."challenge_id" = c."id" AND t."removed_at" IS NOT NULL)::int AS "taken_out_count"
      FROM c LEFT JOIN crowd ON crowd."id" = c."id"
      LEFT JOIN "community_challenge_participations" j ON j."challenge_id" = c."id" AND j."user_id" = crowd."user_id"
      GROUP BY c."id"`;
    return new Map(rows.map(({ id, ...crowd }) => [id, crowd]));
  }

  async archiveChallenge(challengeId: string): Promise<CommunityChallenge> {
    return this.prisma.communityChallenge.update({
      where: { id: challengeId },
      data: { status: 'archived', archived_at: new Date() },
    });
  }

  // ── Participation ───────────────────────────────────────────────────────────

  async findParticipation(
    challengeId: string,
    userId: string,
  ): Promise<CommunityChallengeParticipation | null> {
    return this.prisma.communityChallengeParticipation.findUnique({
      where: { challenge_id_user_id: { challenge_id: challengeId, user_id: userId } },
    });
  }

  /** CHALLENGE-LIST-BE: one person's own participations in a page of challenges, by challenge. One read. */
  async participationsOf(
    userId: string,
    challengeIds: string[],
  ): Promise<Map<string, CommunityChallengeParticipation>> {
    const rows = await this.prisma.communityChallengeParticipation.findMany({
      where: { user_id: userId, challenge_id: { in: challengeIds } },
    });
    return new Map(rows.map((p) => [p.challenge_id, p]));
  }

  /** The person's row in the challenge, new or (two taps at the same moment) the one the other tap just made. */
  async createParticipation(params: {
    workspaceId: string;
    challengeId: string;
    userId: string;
  }): Promise<CommunityChallengeParticipation> {
    const mine = { challenge_id: params.challengeId, user_id: params.userId };
    await this.prisma.communityChallengeParticipation.createMany({
      data: [{ workspace_id: params.workspaceId, ...mine }],
      skipDuplicates: true,
    });
    return this.prisma.communityChallengeParticipation.findUniqueOrThrow({
      where: { challenge_id_user_id: mine },
    });
  }

  /** CHALLENGE-LIFE-BE: finishes everyone whose total has reached the goal as it stands now, for a goal the coach
   *  lowered; not who may no longer enter. Answers whom: each has one finish, here or at a log. */
  async finishReached(challengeId: string, now: Date): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ user_id: string }[]>`
      UPDATE "community_challenge_participations" AS p SET "completed_at" = ${now}, "updated_at" = ${now}
      FROM "community_challenges" c
      WHERE c."id" = ${challengeId}::uuid AND p."challenge_id" = c."id" AND p."completed_at" IS NULL
        AND c."target_value" > 0 AND p."progress_value" >= c."target_value" AND p."removed_at" IS NULL
        AND ${takesPart(Prisma.sql`c."workspace_id"`, Prisma.sql`c."cohort_id"`, Prisma.sql`p."user_id"`, true)}
      RETURNING p."user_id"`;
    return rows.map((r) => r.user_id);
  }

  async updateParticipation(
    challengeId: string,
    userId: string,
    data: Prisma.CommunityChallengeParticipationUpdateInput,
  ): Promise<CommunityChallengeParticipation> {
    return this.prisma.communityChallengeParticipation.update({
      where: { challenge_id_user_id: { challenge_id: challengeId, user_id: userId } },
      data,
    });
  }

  /**
   * Apply a progress log so concurrent writers cannot lose the higher value or
   * double-fire completion (Finding 2).
   *
   * Done in two writes against the same row:
   *   1. Progress write — progress_value = GREATEST(progress_value, :incoming),
   *      monotonic; a lower log never regresses the bar (design §3.4, no shame
   *      state). last_logged_at moves only when the total does (or on the first
   *      log), so it says when the total was reached: a tie on the board goes by
   *      it, and saving the same or a lower number again moves nobody. This write
   *      is always idempotent-safe and carries no completion side effect.
   *   2. Completion claim — a SEPARATE conditional statement
   *      `UPDATE ... SET completed_at = :now WHERE id = :id AND completed_at IS
   *      NULL AND progress_value >= target RETURNING id`. Exactly one statement
   *      can match `completed_at IS NULL`: the loser waits on the row lock, then
   *      re-evaluates its WHERE against the already-completed row, matches zero
   *      rows, and returns no row. `completion_transitioned` is therefore
   *      derived from the row version THIS call wrote — true iff the claim
   *      returned a row. The caller emits the milestone push / telemetry solely
   *      on that flag, so racing target-reaching writers produce exactly one
   *      emission.
   *
   * CHALLENGE-STAY-BE: null, and nothing written, for somebody the coach has taken out.
   *
   * `target` is null (or <= 0) for an open-ended challenge; the completion claim
   * is skipped entirely in that case and completion stays null.
   */
  async applyProgressAtomically(params: {
    challengeId: string;
    userId: string;
    incoming: Prisma.Decimal;
    target: Prisma.Decimal | null;
    now: Date;
  }): Promise<{
    participation: CommunityChallengeParticipation;
    completionTransitioned: boolean;
  } | null> {
    const hasTarget = params.target !== null && params.target.greaterThan(0);
    const targetSql = hasTarget ? (params.target as Prisma.Decimal).toString() : null;

    // Write 1 — monotonic progress. GREATEST keeps the higher of the stored and
    // incoming value so concurrent writers never regress the bar; this write
    // never touches completed_at and so has no completion side effect.
    // user_id is TEXT, as User.id is: a ::uuid cast on it makes Postgres refuse the statement.
    const progressRows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        workspace_id: string;
        challenge_id: string;
        user_id: string;
        progress_value: Prisma.Decimal;
        completed_at: Date | null;
        last_logged_at: Date | null;
        created_at: Date;
        updated_at: Date;
      }>
    >`
      UPDATE community_challenge_participations AS p
      SET
        progress_value = GREATEST(p.progress_value, ${params.incoming}),
        last_logged_at = CASE
          WHEN p.last_logged_at IS NULL OR p.progress_value < ${params.incoming}::numeric(12, 2) THEN ${params.now}
          ELSE p.last_logged_at END,
        updated_at = ${params.now}
      WHERE p.challenge_id = ${params.challengeId}::uuid
        AND p.user_id = ${params.userId}
        AND p.removed_at IS NULL
      RETURNING
        p.id,
        p.workspace_id,
        p.challenge_id,
        p.user_id,
        p.progress_value,
        p.completed_at,
        p.last_logged_at,
        p.created_at,
        p.updated_at
    `;
    const progressRow = progressRows[0];
    if (!progressRow) return null; // CHALLENGE-STAY-BE: the coach took them out just now

    // Write 2 — completion claim. A SEPARATE conditional statement that only the
    // single transitioning writer can match: `completed_at IS NULL` plus the
    // now-persisted progress reaching a positive target. A concurrent loser
    // waits on the row lock, re-evaluates against the already-completed row,
    // matches zero rows, and RETURNS NOTHING. The transition flag is therefore
    // derived from the row version THIS call actually wrote — true iff the claim
    // returned a row — never from an unlocked pre-update snapshot.
    let completionRow: { completed_at: Date | null } | undefined;
    if (targetSql !== null) {
      const claimedRows = await this.prisma.$queryRaw<
        Array<{ id: string; completed_at: Date | null }>
      >`
        UPDATE community_challenge_participations AS p
        SET completed_at = ${params.now}
        WHERE p.challenge_id = ${params.challengeId}::uuid
          AND p.user_id = ${params.userId}
          AND p.completed_at IS NULL
          AND p.progress_value >= ${targetSql}::numeric
        RETURNING p.id, p.completed_at
      `;
      completionRow = claimedRows[0];
    }
    const completionTransitioned = completionRow !== undefined;

    return {
      participation: {
        ...progressRow,
        // Reflect the timestamp this call claimed; otherwise keep whatever the
        // progress write read (already-set for a prior completion, or null).
        completed_at: completionTransitioned
          ? (completionRow as { completed_at: Date | null }).completed_at
          : progressRow.completed_at,
      } as CommunityChallengeParticipation,
      completionTransitioned,
    };
  }

  /**
   * Leaderboard ordering: highest progress first, then who reached that total
   * first. Cursor-paginated (D-040): fetches `limit + 1` rows ordered by
   * (progress_value desc, last_logged_at asc) with a stable `id` tiebreak so
   * the cursor is deterministic across equal-progress rows. `cursor` is the id
   * of the previous page's last participation; `skip: 1` drops that anchor.
   * `nextCursor` is the last kept participation id when an overflow row exists.
   *
   * The CONSENT predicate is pushed INTO this query as a BOUNDED, DB-side
   * relation filter (B-PAG-1 R4): the public leaderboard surface passes
   * `consent: { workspaceId }`, which adds an `EXISTS`-style `some` filter over
   * the participant's own opt-in sentinel rows in `community_messages`
   * (workspace_id + plan_context_type discriminator + plan_context_id +
   * deleted_at: null; the sender match to the participation's user is intrinsic
   * to traversing the participant's `community_messages_sent` relation, whose
   * foreign key IS sender_id). The page, the overflow row that yields
   * `nextCursor`, and the cursor anchor therefore all resolve only for
   * participants who personally opted in — with NO unbounded pre-load of the
   * opt-in set and only the bounded `limit + 1` page actually materialised. A
   * non-consenting participation can never be returned, become a public cursor
   * token, or be replayed as a submitted cursor: it does not resolve in scope
   * and the read degrades to the first opted-in page (Failure #5 IDOR / #21 /
   * #23). An internal caller that wants the unfiltered set (e.g. a coach
   * roster) passes `consent: null`.
   *
   * The cursor is resolved INSIDE the same challenge + consent scope via a
   * scoped findFirst before it reaches Prisma, reusing the SAME `filter` object
   * as the page query so the predicate is byte-identical between page and
   * anchor. A stale or foreign cursor (a participation id from a different
   * challenge, a non-opted-in row, or one that no longer exists) does not
   * resolve within this scope, so it yields no cursor clause and the read
   * degrades to the first page rather than keying off an out-of-scope row.
   */
  async listParticipationsByProgress(params: {
    challengeId: string;
    // null → every participation in the challenge (internal/unfiltered);
    // { workspaceId } → only participants who hold an opt-in sentinel in this
    // workspace (the consented public leaderboard set), enforced DB-side.
    consent: { workspaceId: string } | null;
    limit?: number;
    cursor?: string;
  }): Promise<Page<CommunityChallengeParticipation>> {
    const limit = clampLimit(params.limit);
    const filter: Prisma.CommunityChallengeParticipationWhereInput = {
      challenge_id: params.challengeId,
      removed_at: null, // CHALLENGE-STAY-BE: nobody the coach took out
      ...(params.consent !== null
        ? {
            user: {
              community_messages_sent: {
                some: {
                  workspace_id: params.consent.workspaceId,
                  plan_context_type: CHALLENGE_OPTIN_CONTEXT_TYPE,
                  plan_context_id: params.challengeId,
                  deleted_at: null,
                },
              },
            },
          }
        : {}),
    };

    let cursorClause: { cursor: { id: string }; skip: 1 } | null = null;
    if (params.cursor) {
      const anchor = await this.prisma.communityChallengeParticipation.findFirst({
        where: { ...filter, id: params.cursor },
        select: { id: true },
      });
      if (anchor) {
        cursorClause = { cursor: { id: anchor.id }, skip: 1 };
      }
    }

    const rows = await this.prisma.communityChallengeParticipation.findMany({
      where: filter,
      orderBy: [{ progress_value: 'desc' }, { last_logged_at: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      ...(cursorClause ?? {}),
    });
    return this.paginate(rows, limit);
  }

  /**
   * CHALLENGE-LIST-BE: how many people share their progress on a challenge, of those `viewerId` may see, and the
   * place of one row among them (`rowId`, a participation; null when it is not one of them). The same people as the
   * board (listParticipationsByProgress with the consent, then filterBlocked and takingPart) and the same order, so the
   * number is the board's length and a page can go on where the last one ended. One read; no words and no person come
   * back.
   */
  async sharers(
    viewerId: string,
    challenge: Pick<CommunityChallenge, 'id' | 'workspace_id' | 'cohort_id'>,
    rowId: string | null = null,
  ): Promise<{ count: number; place: number | null }> {
    const rows = await this.prisma.$queryRaw<{ count: number; place: number | null }[]>`
      WITH s AS (
        SELECT p."id", row_number() OVER (
          ORDER BY p."progress_value" DESC, p."last_logged_at" ASC, p."id" ASC) AS "place"
        FROM "community_challenge_participations" p
        WHERE p."challenge_id" = ${challenge.id}::uuid AND p."removed_at" IS NULL
          AND EXISTS (SELECT 1 FROM "community_messages" m
            WHERE m."workspace_id" = ${challenge.workspace_id}::uuid
              AND m."plan_context_type" = ${CHALLENGE_OPTIN_CONTEXT_TYPE}
              AND m."plan_context_id" = p."challenge_id"
              AND m."sender_id" = p."user_id" AND m."deleted_at" IS NULL)
          AND ${takesPart(...placeSql(challenge), Prisma.sql`p."user_id"`, true)}
          AND NOT app.users_in_block(${viewerId}, p."user_id"))
      SELECT count(*)::int AS "count",
        (min("place") FILTER (WHERE "id" = ${rowId}::uuid))::int AS "place" FROM s`;
    return rows[0];
  }

  /** CHALLENGE-LIST-BE: of these people, who all joined the challenge, the ones who take part in it now (takesPart).
   *  One read. */
  async takingPart(
    challenge: Pick<CommunityChallenge, 'workspace_id' | 'cohort_id'>,
    userIds: string[],
  ): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT t."id" FROM unnest(${userIds}::text[]) AS t("id")
      WHERE ${takesPart(...placeSql(challenge), Prisma.sql`t."id"`, true)}`;
    return new Set(rows.map((r) => r.id));
  }

  /** CHALLENGE-STAY-BE: the challenges a person joined and still takes part in, in communities of another coach than
   *  their own (or of any, for who has none now). An archived space closes its challenges for them as for everybody.
   *  One read. */
  async joinedElsewhere(userId: string): Promise<string[]> {
    const rows = await this.prisma.$queryRaw<{ id: string }[]>`
      SELECT c."id"::text AS "id" FROM "community_challenge_participations" p
      JOIN "community_challenges" c ON c."id" = p."challenge_id" AND c."archived_at" IS NULL
      JOIN "community_workspaces" w ON w."id" = c."workspace_id" AND w."coach_id" <> p."user_id"
      JOIN "User" u ON u."id" = p."user_id" AND u."coach_id" IS DISTINCT FROM w."coach_id"
      LEFT JOIN "community_cohorts" s ON s."id" = c."cohort_id"
      WHERE p."user_id" = ${userId} AND p."removed_at" IS NULL AND s."archived_at" IS NULL
        AND ${takesPart(Prisma.sql`c."workspace_id"`, Prisma.sql`c."cohort_id"`, Prisma.sql`p."user_id"`, true)}`;
    return rows.map((r) => r.id);
  }

  /** CHALLENGE-STAY-BE: takes a person out of a challenge (`by` the coach), or lets them back in (null). What they
   *  logged and their yes stay as they are. A second time changes nothing. */
  async setTakenOut(challengeId: string, userId: string, by: string | null): Promise<void> {
    await this.prisma.communityChallengeParticipation.updateMany({
      where: { challenge_id: challengeId, user_id: userId, removed_at: by ? null : { not: null } },
      data: { removed_at: by ? new Date() : null, removed_by_id: by },
    });
  }

  /** CHALLENGE-STAY-BE: the people the coach took out of a challenge, the last one first. */
  async takenOut(challengeId: string): Promise<CommunityChallengeParticipation[]> {
    return this.prisma.communityChallengeParticipation.findMany({
      where: { challenge_id: challengeId, removed_at: { not: null } },
      orderBy: [{ removed_at: 'desc' }, { id: 'asc' }],
      take: PAGE_MAX_LIMIT,
    });
  }

  // ── Leaderboard opt-in (CommunityMessage sentinel) ──────────────────────────

  /** CHALLENGE-LIST-BE: of these challenges, the ones the person shares their own progress on. One read. */
  async optInsOf(
    workspaceIds: string[],
    userId: string,
    challengeIds: string[],
  ): Promise<Set<string | null>> {
    const rows = await this.prisma.communityMessage.findMany({
      where: {
        workspace_id: { in: workspaceIds },
        plan_context_type: CHALLENGE_OPTIN_CONTEXT_TYPE,
        plan_context_id: { in: challengeIds },
        sender_id: userId,
        deleted_at: null,
      },
      select: { plan_context_id: true },
    });
    return new Set(rows.map((r) => r.plan_context_id));
  }

  async findOptIn(
    challengeId: string,
    userId: string,
    db: Pick<Prisma.TransactionClient, 'communityMessage'> = this.prisma,
  ): Promise<CommunityMessage | null> {
    return db.communityMessage.findFirst({
      where: {
        plan_context_type: CHALLENGE_OPTIN_CONTEXT_TYPE,
        plan_context_id: challengeId,
        sender_id: userId,
        deleted_at: null,
      },
    });
  }

  /** One yes per person and challenge, also when Share is tapped twice at once: one after the other (keyedWrite). */
  async setOptIn(params: {
    workspaceId: string;
    cohortId: string | null;
    challengeId: string;
    userId: string;
  }): Promise<void> {
    await this.prisma.$transaction((tx) =>
      keyedWrite(
        tx,
        `${CHALLENGE_OPTIN_CONTEXT_TYPE}:${params.challengeId}:${params.userId}`,
        () => this.findOptIn(params.challengeId, params.userId, tx),
        () =>
          tx.communityMessage.create({
            data: {
              workspace_id: params.workspaceId,
              cohort_id: params.cohortId,
              scope: 'cohort',
              kind: 'system',
              sender_id: params.userId,
              visibility: 'active',
              plan_context_type: CHALLENGE_OPTIN_CONTEXT_TYPE,
              plan_context_id: params.challengeId,
            },
          }),
      ),
    );
  }

  async clearOptIn(challengeId: string, userId: string): Promise<void> {
    const rows = await this.prisma.communityMessage.findMany({
      where: {
        plan_context_type: CHALLENGE_OPTIN_CONTEXT_TYPE,
        plan_context_id: challengeId,
        sender_id: userId,
        deleted_at: null,
      },
      select: { id: true, created_at: true },
    });
    for (const row of rows) {
      await this.prisma.communityMessage.update({
        where: { id_created_at: { id: row.id, created_at: row.created_at } },
        data: { deleted_at: new Date(), visibility: 'hidden' },
      });
    }
  }

  // ── Comments (CommunityMessage with challenge discriminator) ────────────────

  async createComment(params: NewChallengeComment): Promise<CommunityMessage> {
    return this.prisma.communityMessage.create({ data: challengeCommentData(params) });
  }

  /** SEND-ONCE-SERVER: a challenge comment under an Idempotency-Key, by the space chat's rule (keyedWrite): the
   *  first row with the keyed id (`replayed`), else a new one with it. */
  async createKeyedComment(
    id: string,
    params: NewChallengeComment,
  ): Promise<{ row: CommunityMessage; replayed: boolean }> {
    return this.prisma.$transaction((tx) =>
      keyedWrite(
        tx,
        id,
        () => tx.communityMessage.findFirst({ where: { id } }),
        () => tx.communityMessage.create({ data: { ...challengeCommentData(params), id } }),
      ),
    );
  }

  /**
   * Cursor-paginated challenge comments (D-040). community_messages has a
   * COMPOSITE primary key [id, created_at] (range partitioning), so Prisma's
   * `cursor` cannot key on the bare id: it needs the `id_created_at` compound
   * selector. The public cursor token is just the comment id, so when a cursor
   * is supplied we first resolve that row's created_at INSIDE the same comment
   * scope (the challenge's non-deleted comment discriminator) and use it to
   * build the compound cursor. A cursor that no longer resolves within that
   * scope — a deleted comment, a foreign id, or a community_message with a
   * different plan_context_type/plan_context_id — yields the FIRST page rather
   * than throwing, so a stale client cursor degrades gracefully instead of
   * erroring. Fetches `limit + 1` to derive nextCursor the same way as the
   * other reads.
   */
  async listComments(params: {
    challengeId: string;
    limit?: number;
    cursor?: string;
    withRemoved?: boolean; // FR-1165R3: and a coach's removals, for their placeholders
  }): Promise<Page<CommunityMessage>> {
    const limit = clampLimit(params.limit);
    const shown = params.withRemoved
      ? { OR: [{ deleted_at: null }, { removed_by_user_id: { not: null } }] }
      : { deleted_at: null };

    let cursorClause: {
      cursor: Prisma.CommunityMessageWhereUniqueInput;
      skip: number;
    } | null = null;
    if (params.cursor) {
      const anchor = await this.prisma.communityMessage.findFirst({
        where: {
          id: params.cursor,
          plan_context_type: CHALLENGE_COMMENT_CONTEXT_TYPE,
          plan_context_id: params.challengeId,
          ...shown,
        },
        select: { id: true, created_at: true },
      });
      if (anchor) {
        cursorClause = {
          cursor: {
            id_created_at: { id: anchor.id, created_at: anchor.created_at },
          },
          skip: 1,
        };
      }
    }

    const rows = await this.prisma.communityMessage.findMany({
      where: {
        plan_context_type: CHALLENGE_COMMENT_CONTEXT_TYPE,
        plan_context_id: params.challengeId,
        ...shown,
      },
      orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      ...(cursorClause ?? {}),
    });
    return this.paginate(rows, limit);
  }

  /**
   * Resolve a single CommunityMessage row by id (any discriminator) so the
   * service can bind a reported commentId to its challenge before delegating to
   * moderation (Finding 5). community_messages has a composite PK [id,
   * created_at], so this uses findFirst({ where: { id } }).
   */
  async findCommentById(commentId: string): Promise<CommunityMessage | null> {
    return this.prisma.communityMessage.findFirst({
      where: { id: commentId },
    });
  }

  /** CHALLENGE-STAY-BE: these communities and who coaches each, by id, the oldest first. One read. */
  async coachesOf(where: Prisma.CommunityWorkspaceWhereInput): Promise<Map<string, string>> {
    const rows = await this.prisma.communityWorkspace.findMany({
      where,
      orderBy: { created_at: 'asc' },
      select: { id: true, coach_id: true },
    });
    return new Map(rows.map((w) => [w.id, w.coach_id]));
  }

  /** CHALLENGE-LIST-BE: the names of these spaces, by id. One read. */
  async spaceNames(ids: string[]): Promise<Map<string, string>> {
    const rows = await this.prisma.communityCohort.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((c) => [c.id, c.name]));
  }

  /** CHALLENGE-LIST-BE: stored name and photo, by id, for the rows of a board. One read. */
  async peopleById(ids: string[]) {
    const rows = await this.prisma.user.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, profile: { select: { avatar_url: true } } },
    });
    return new Map(rows.map((u) => [u.id, u]));
  }

  /** FR-1165R3: stored names, keyed by id, for "Removed by Coach {name}". */
  async namesByUserId(ids: string[]): Promise<Map<string, string | null>> {
    const rows = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(ids)] } },
      select: { id: true, name: true },
    });
    return new Map(rows.map((u) => [u.id, u.name]));
  }
}

/**
 * Discriminator written to community_messages.plan_context_type so a challenge
 * encouragement comment is distinguishable from a cohort chat message and a
 * post comment. plan_context_id holds the parent challenge id. Reusing the
 * existing CommunityMessage model avoids a schema change (R69) while storing the
 * full comment body in the 4000-char `body` column (no truncation).
 */
export const CHALLENGE_COMMENT_CONTEXT_TYPE = 'community_challenge_comment';

/**
 * Discriminator for the per-participant leaderboard opt-in sentinel. Presence of
 * a non-deleted row (sender_id = participant, plan_context_id = challenge) means
 * the participant has personally consented to appear on the leaderboard. Opt-out
 * soft-deletes the row. Stored on CommunityMessage because the existing
 * participation model has no opt-in column and R69 forbids adding one.
 */
export const CHALLENGE_OPTIN_CONTEXT_TYPE = 'community_challenge_optin';

type NewChallengeComment = {
  workspaceId: string;
  cohortId: string | null;
  senderId: string;
  challengeId: string;
  body: string;
};

function challengeCommentData(params: NewChallengeComment) {
  return {
    workspace_id: params.workspaceId,
    cohort_id: params.cohortId,
    scope: 'cohort',
    kind: 'text',
    sender_id: params.senderId,
    body: params.body,
    visibility: 'active',
    plan_context_type: CHALLENGE_COMMENT_CONTEXT_TYPE,
    plan_context_id: params.challengeId,
  } as const;
}
