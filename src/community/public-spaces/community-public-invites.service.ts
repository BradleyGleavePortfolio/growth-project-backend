import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { CommunityCohort, User } from '@prisma/client';
import { randomBytes, randomUUID } from 'crypto';
import { PrismaService } from '../../prisma.service';
import { CommunityAccessService } from '../community-access.service';
import { isBannedFromWorkspace } from '../community-ban';
import { CommunityLeaveMuteService } from '../leave-mute/community-leave-mute.service';

/**
 * COMMUNITY-PUBLIC-SPACES-BE (203-D62, #203-E124): a public space takes people in by link.
 *
 * One live link per public space (community_space_invites, keyed by the space). The coach mints it, or reads it
 * back, and can reset it: reset replaces the token in place, so the old token has no row and answers like a token
 * that never existed. Anyone signed in as a client (16 or older: JwtAuthGuard's AGEGATE16), with or without a coach
 * (owner #C6S2-PUBLIC-WHO op 1; #C6S2-COACHLESS-PUBLIC retracted), joins with it: an active membership row is what
 * app.community_can_access reads for a public space, and nothing else opens. A person with no coach therefore reaches
 * only the public spaces they joined; the Hall and direct messages still need a space that is not public, so the
 * 10-09 Community lock stays for the rest.
 *
 * "A space takes people by link" is one rule (takesLink, and the same four columns in the join's SQL and in the
 * trigger of 20270502012400): public, active, not archived, not a section heading. A space that stops meeting it
 * loses its link in the statement that changed it (the trigger), so an old link never comes back.
 */
export const INVITE_TOKEN_REGEX = /^[A-Za-z0-9_-]{22}$/;

/** 22 base64url characters from 16 random bytes (128 bits). */
export function mintInviteToken(): string {
  return randomBytes(16).toString('base64url');
}

export type InviteLinkView = {
  invite: { cohort_id: string; token: string; created_at: string; joined_count: number };
};
export type JoinView = {
  cohort_id: string;
  workspace_id: string;
  joined_now: boolean;
  joined_at: string;
};

const COHORT_NOT_FOUND = { error: 'not_found', code: 'community.cohort.not_found' } as const;
const NOT_COACH = { error: 'forbidden', code: 'community.cohort.not_coach' } as const;
const ARCHIVED = { error: 'conflict', code: 'community.cohort.archived' } as const;
const NOT_PUBLIC = { error: 'conflict', code: 'community.space.not_public' } as const;
/** Every token that opens nothing (unknown, malformed, reset, or of a space that no longer takes people by link). */
export const INVITE_NOT_FOUND = {
  error: 'not_found',
  code: 'community.space.invite_not_found',
} as const;
const JOIN_BANNED = { error: 'forbidden', code: 'community.space.join_banned' } as const;
const LINK_UNAVAILABLE = {
  error: 'unavailable',
  code: 'community.space.invite_unavailable',
} as const;
const MINT_TRIES = 5;

type SpaceState = Pick<CommunityCohort, 'visibility' | 'status' | 'archived_at' | 'kind'>;
type InviteRow = { cohort_id: string; token: string; created_at: Date };

/** The one rule: a space takes people in by link while it is public, active, not archived and not a section. */
export function takesLink(space: SpaceState): boolean {
  return (
    space.visibility === 'public' &&
    space.status === 'active' &&
    space.archived_at === null &&
    space.kind !== 'section'
  );
}

const isTokenTaken = (e: unknown): boolean => {
  const err = e as { code?: string; meta?: { code?: string; message?: string }; message?: string };
  const pg = err?.code === 'P2010' ? err.meta?.code : err?.code;
  return (
    (pg === '23505' || pg === 'P2002') &&
    /token/.test(`${err?.meta?.message ?? ''} ${err?.message ?? ''}`)
  );
};

@Injectable()
export class CommunityPublicInvitesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CommunityAccessService,
    private readonly leaveMute: CommunityLeaveMuteService,
  ) {}

  /** POST .../invite-link: the space's live link, minted on the first call. */
  async link(user: User, cohortId: string): Promise<InviteLinkView> {
    const space = await this.managed(user, cohortId);
    const live = await this.prisma.communitySpaceInvite.findUnique({
      where: { cohort_id: space.id },
    });
    return this.view(live ?? (await this.mint(space.id, false)));
  }

  /** POST .../invite-link/reset: a new token; the old link stops at once. */
  async reset(user: User, cohortId: string): Promise<InviteLinkView> {
    const space = await this.managed(user, cohortId);
    return this.view(await this.mint(space.id, true));
  }

  /**
   * POST /community/spaces/:token/join. One transaction: the link and its space are locked FOR SHARE (a reset or a
   * change of the space waits for it), the ban is checked, and the person's row in the space is made active as a
   * client: a new row, or a removed or invited one (never back as team). A join row records that this link brought
   * them in. Then the leave-mute "join again" puts the read line at now and ends a leave. An active member who taps
   * the link again changes nothing.
   * LO B1 (b#1271): a client account only (CONTRACT route 3). RolesGuard lets a coach through every route that
   * allows student and the owner through every route, so the join refuses any other role itself, with the role
   * gate's own 403 answer, before it reads the link or writes anything.
   * COMMUNITY-GUARDS-BE: a community that carries the person's own id opens to them as its coach or not at all
   * (community-space-access.ts), so for them its link is one that opens nothing.
   */
  async join(user: User, token: string): Promise<JoinView> {
    if (user.role !== 'student') throw new ForbiddenException('Insufficient role');
    if (!INVITE_TOKEN_REGEX.test(token)) throw new NotFoundException(INVITE_NOT_FOUND);
    const result = await this.prisma.$transaction(async (tx) => {
      const [space] = await tx.$queryRaw<{ id: string; workspace_id: string }[]>`
        SELECT c."id"::text AS "id", c."workspace_id"::text AS "workspace_id"
        FROM "community_space_invites" i
        JOIN "community_cohorts" c ON c."id" = i."cohort_id"
        JOIN "community_workspaces" w ON w."id" = c."workspace_id"
        WHERE i."token" = ${token}
          AND c."visibility" = 'public' AND c."status" = 'active' AND c."archived_at" IS NULL AND c."kind" <> 'section'
          AND w."archived_at" IS NULL AND w."coach_id" <> ${user.id}
        FOR SHARE OF i, c`;
      if (!space) throw new NotFoundException(INVITE_NOT_FOUND);
      if (await isBannedFromWorkspace(tx, space.workspace_id, user.id))
        throw new ForbiddenException(JOIN_BANNED);
      const [made] = await tx.$queryRaw<{ joined_at: Date }[]>`
        INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "joined_at", "updated_at")
        VALUES (${randomUUID()}::uuid, ${space.workspace_id}::uuid, ${space.id}::uuid, ${user.id}, 'student', 'active', now(), now())
        ON CONFLICT ("cohort_id", "user_id") DO UPDATE
          SET "role" = 'student', "status" = 'active', "joined_at" = now(), "removed_at" = NULL, "updated_at" = now()
          WHERE "community_memberships"."status" <> 'active'
        RETURNING "joined_at"`;
      if (made) {
        await tx.$executeRaw`INSERT INTO "community_space_invite_joins" ("cohort_id", "user_id") VALUES (${space.id}::uuid, ${user.id})`;
        return { space, joinedAt: made.joined_at, joinedNow: true };
      }
      const row = await tx.communityMembership.findUniqueOrThrow({
        where: { cohort_id_user_id: { cohort_id: space.id, user_id: user.id } },
        select: { joined_at: true, created_at: true },
      });
      const read = await tx.communitySpaceRead.findUnique({
        where: { user_id_cohort_id: { user_id: user.id, cohort_id: space.id } },
        select: { left_at: true },
      });
      return { space, joinedAt: row.joined_at ?? row.created_at, joinedNow: !!read?.left_at };
    });
    if (result.joinedNow) await this.leaveMute.join(user, result.space.id);
    return {
      cohort_id: result.space.id,
      workspace_id: result.space.workspace_id,
      joined_now: result.joinedNow,
      joined_at: result.joinedAt.toISOString(),
    };
  }

  /**
   * The space a coach route acts on: SPACE-404-CLASS (#168-16) first (a caller who cannot read the space gets the
   * same 404 as no space; one who reads it but does not coach it 403), then the space must take people by link.
   */
  private async managed(user: User, cohortId: string): Promise<CommunityCohort> {
    const space = await this.access.findCohort(cohortId);
    if (!space) throw new NotFoundException(COHORT_NOT_FOUND);
    if (
      user.role !== 'owner' &&
      !(await this.access.isWorkspaceCoach(space.workspace_id, user.id))
    ) {
      if (!(await this.access.canAccessCohort(space, user)))
        throw new NotFoundException(COHORT_NOT_FOUND);
      throw new ForbiddenException(NOT_COACH);
    }
    if (space.archived_at) throw new ConflictException(ARCHIVED);
    if (!takesLink(space)) throw new ConflictException(NOT_PUBLIC);
    return space;
  }

  /**
   * Writes a link in one statement that locks the space FOR SHARE and re-reads the rule, so a space that stops
   * taking people by link at the same moment never keeps one. `replace` (reset) swaps the token in place;
   * otherwise a link another call just made stands. A token another space holds (64^22) is drawn again.
   */
  private async mint(cohortId: string, replace: boolean): Promise<InviteRow> {
    for (let i = 0; i < MINT_TRIES; i += 1) {
      const token = mintInviteToken();
      try {
        const rows = replace
          ? await this.prisma.$queryRaw<InviteRow[]>`
              WITH s AS (
                SELECT c."id" FROM "community_cohorts" c
                WHERE c."id" = ${cohortId}::uuid AND c."visibility" = 'public' AND c."status" = 'active'
                  AND c."archived_at" IS NULL AND c."kind" <> 'section'
                FOR SHARE)
              INSERT INTO "community_space_invites" ("cohort_id", "token") SELECT s."id", ${token} FROM s
              ON CONFLICT ("cohort_id") DO UPDATE SET "token" = EXCLUDED."token", "created_at" = now()
              RETURNING "cohort_id"::text AS "cohort_id", "token", "created_at"`
          : await this.prisma.$queryRaw<InviteRow[]>`
              WITH s AS (
                SELECT c."id" FROM "community_cohorts" c
                WHERE c."id" = ${cohortId}::uuid AND c."visibility" = 'public' AND c."status" = 'active'
                  AND c."archived_at" IS NULL AND c."kind" <> 'section'
                FOR SHARE)
              INSERT INTO "community_space_invites" ("cohort_id", "token") SELECT s."id", ${token} FROM s
              ON CONFLICT ("cohort_id") DO NOTHING
              RETURNING "cohort_id"::text AS "cohort_id", "token", "created_at"`;
        if (rows[0]) return rows[0];
        const live = await this.prisma.communitySpaceInvite.findUnique({
          where: { cohort_id: cohortId },
        });
        if (live) return live;
        throw new ConflictException(NOT_PUBLIC); // the space stopped taking people by link meanwhile
      } catch (e) {
        if (!isTokenTaken(e)) throw e;
      }
    }
    throw new ServiceUnavailableException(LINK_UNAVAILABLE);
  }

  /** The link and how many people joined through it (distinct people since it was made). */
  private async view(row: InviteRow): Promise<InviteLinkView> {
    const [count] = await this.prisma.$queryRaw<{ n: number }[]>`
      SELECT count(DISTINCT "user_id")::int AS "n" FROM "community_space_invite_joins"
      WHERE "cohort_id" = ${row.cohort_id}::uuid AND "joined_at" >= ${row.created_at}`;
    return {
      invite: {
        cohort_id: row.cohort_id,
        token: row.token,
        created_at: row.created_at.toISOString(),
        joined_count: count?.n ?? 0,
      },
    };
  }
}
