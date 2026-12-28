import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type {
  CommunityChallenge,
  CommunityChallengeParticipation,
  CommunityChallengeStatus,
  CommunityMessage,
  User,
} from '@prisma/client';
import { CommunityAccessService } from '../community-access.service';
import { placeOf } from '../community-space-access';
import { savedNameOrNull } from '../member-display-name';
import { CommunityRealtimeService } from '../realtime/community-realtime.service';
import { CommunityNotificationsService } from '../notifications/community-notifications.service';
import { COMMUNITY_BROADCAST_EVENTS } from '../community-events';
import { NotificationKind } from '../../notifications/notification-kind';
import { CommunityModerationService } from '../moderation/community-moderation.service';
import type { CommunityModerationItemResponse } from '../dto/community-moderation.dto';
import {
  CHALLENGE_COMMENT_CONTEXT_TYPE,
  CommunityChallengesRepository,
} from './community-challenges.repository';
import { IDEMPOTENCY_KEY_REUSED, keyedSendId } from '../messages/message-idempotency';
import {
  ChallengeCommentListResponse,
  ChallengeCommentListResponseSchema,
  ChallengeCommentResponse,
  ChallengeCommentResponseSchema,
  ChallengeCommentSchema,
  ChallengeCommentView,
  ChallengeListResponse,
  ChallengeListResponseSchema,
  ChallengeResponse,
  ChallengeResponseSchema,
  ChallengeView,
  LeaderboardResponse,
  LeaderboardResponseSchema,
  LeaderboardRowView,
  ParticipationResponse,
  ParticipationResponseSchema,
  ParticipationView,
} from './community-challenges.dto';
import { assertRuns, assertTakesLog, hasStarted, refused } from './community-challenge-life';
import {
  ChallengeListView,
  ChallengeListViewSchema,
  ChallengePageView,
  ChallengeViewSchema,
  LeaderboardView,
  LeaderboardViewSchema,
  TakenOutResponse,
  TakenOutResponseSchema,
} from './community-challenge-view';
import { CommunitySafetyService, crisisField } from '../safety/community-safety.service';
import { z } from 'zod';
import { RemovedKeys, removedByOf, type Removed } from '../posts/community-post-removal';

/** FR-1165R3: a comment as sent; a coach's removal is a placeholder (no words). The DTO file belongs to another lane. */
const CommentRowSchema = ChallengeCommentSchema.extend({
  body: z.string().nullable(),
  ...RemovedKeys,
}).strict();
const CommentRowListSchema = ChallengeCommentListResponseSchema.extend({
  comments: z.array(CommentRowSchema),
}).strict();

const NOT_FOUND = {
  error: 'not_found',
  code: 'community.challenge.not_found',
} as const;

type ChallengeListQuery = { cohort_id?: string; status?: string; limit?: number; cursor?: string };

const VALID_STATUSES: readonly CommunityChallengeStatus[] = [
  'draft',
  'active',
  'completed',
  'archived',
];

/**
 * Community challenges: coach-authored, participation-focused, opt-in ranking.
 *
 * BEHAVIORAL-GAMIFICATION DOCTRINE (DESIGN_INTELLIGENCE Part III). Three active
 * mechanics, ≤4 (S-curve §3.3):
 *   1. Challenge participation/completion (the core behavior).
 *   2. Progress vs the participant's OWN target — a competence signal in real
 *      metric units, not badge theater (§3.7). Progress is monotonic (never
 *      decremented), so there is no streak to break and no shame state (§3.4).
 *   3. Opt-in, cohort-LOCAL leaderboard (Strava local-winnable model §3.2),
 *      OFF by default and shown to a participant only after they personally
 *      opt in. There is no global ranking and no public-failure surface.
 *
 * TENANCY (v1-2 doctrine): the app runs as service_role (BYPASSRLS), so a
 * non-member read resolves to 404 (never leaking existence) and an unauthorised
 * write resolves to 403. Cohort-scoped challenges are visible only to that
 * cohort's active members.
 *
 * NO SCHEMA CHANGE (R69): the CommunityChallenge / CommunityChallengeParticipation
 * models are used exactly as they exist on main. Comments and the per-participant
 * leaderboard opt-in reuse the CommunityMessage model via distinct discriminators
 * (see the repository). Comment moderation reuses the public moderation service
 * by import — challenge comments are CommunityMessage rows, so the existing
 * `report(user, 'comment', id)` path resolves them with no moderation change.
 */
@Injectable()
export class CommunityChallengesService {
  constructor(
    private readonly access: CommunityAccessService,
    private readonly repo: CommunityChallengesRepository,
    private readonly moderation: CommunityModerationService,
    private readonly realtime: CommunityRealtimeService,
    private readonly communityPush: CommunityNotificationsService,
    private readonly safety: CommunitySafetyService,
  ) {}

  // ── Views ───────────────────────────────────────────────────────────────────

  private toNumber(d: Prisma.Decimal | null): number | null {
    return d === null ? null : d.toNumber();
  }

  private challengeView(c: CommunityChallenge): ChallengeView {
    return {
      id: c.id,
      workspace_id: c.workspace_id,
      cohort_id: c.cohort_id,
      created_by_user_id: c.created_by_id,
      title: c.title,
      description: c.description,
      status: c.status,
      starts_at: c.starts_at?.toISOString() ?? null,
      ends_at: c.ends_at?.toISOString() ?? null,
      metric_key: c.metric_key,
      target_value: this.toNumber(c.target_value),
      unit: c.unit,
      leaderboard_enabled: c.leaderboard_enabled,
      created_at: c.created_at.toISOString(),
      updated_at: c.updated_at.toISOString(),
      archived: c.archived_at !== null,
    };
  }

  /**
   * CHALLENGE-LIST-BE: a challenge with who set it and its space, for a page of challenges the caller may read. Three
   * reads for the whole page: the names of the people, the names of the spaces, who coaches the communities.
   */
  private async cardsOf(page: CommunityChallenge[]) {
    const [people, spaces, coaches] = await Promise.all([
      this.repo.namesByUserId(page.map((c) => c.created_by_id)),
      this.repo.spaceNames(page.flatMap((c) => c.cohort_id ?? [])),
      this.repo.coachesOf({ id: { in: page.map((c) => c.workspace_id) } }),
    ]);
    return (c: CommunityChallenge) => ({
      ...this.challengeView(c),
      created_by: {
        first_name: savedNameOrNull(people.get(c.created_by_id), false),
        is_coach: c.created_by_id === coaches.get(c.workspace_id),
      },
      space: c.cohort_id ? { id: c.cohort_id, name: spaces.get(c.cohort_id) ?? '' } : null,
    });
  }

  private participationView(
    p: CommunityChallengeParticipation,
    target: number | null,
    optedIn: boolean,
  ): ParticipationView {
    const progress = p.progress_value.toNumber();
    // Fraction is capped at 1 — overshooting the goal stays a positive 100%
    // (closure), never an "over budget" framing.
    const fraction = target === null || target <= 0 ? null : Math.min(progress / target, 1);
    return {
      challenge_id: p.challenge_id,
      user_id: p.user_id,
      progress_value: progress,
      target_value: target,
      progress_fraction: fraction,
      completed: p.completed_at !== null,
      completed_at: p.completed_at?.toISOString() ?? null,
      last_logged_at: p.last_logged_at?.toISOString() ?? null,
      leaderboard_opted_in: optedIn,
    };
  }

  private commentView(m: CommunityMessage): ChallengeCommentView {
    return {
      id: m.id,
      challenge_id: m.plan_context_id ?? '',
      author_user_id: m.sender_id,
      body: m.body ?? '',
      created_at: m.created_at.toISOString(),
    };
  }

  /** FR-1165R3: a coach-removed comment's placeholder: who removed it and when, no words. */
  private commentRow(m: CommunityMessage, removed: Removed | undefined) {
    return removed ? { ...this.commentView(m), body: null, ...removed } : this.commentView(m);
  }

  // ── Authorization helpers ─────────────────────────────────────────────────

  /** Coach (workspace owner) or platform owner. */
  private async assertCoach(workspaceId: string, user: User): Promise<void> {
    if (user.role === 'owner') return;
    if (await this.access.isWorkspaceCoach(workspaceId, user.id)) return;
    throw new ForbiddenException({
      error: 'forbidden',
      code: 'community.challenge.not_coach',
    });
  }

  /** CHALLENGE-LIFE-BE: the caller's own yes to the board of a challenge, as it stands now. */
  private async shares(user: User, challenge: CommunityChallenge): Promise<boolean> {
    return (await this.repo.findOptIn(challenge.id, user.id)) !== null;
  }

  /**
   * Resolve a challenge the caller may READ, or throw 404. A challenge scoped to
   * a cohort is readable only by that cohort's active members (plus coach/owner);
   * a workspace-wide challenge by any workspace member. Cross-tenant access
   * resolves to 404 so challenge existence never leaks.
   *
   * CHALLENGE-STAY-BE: with `mine` (its page, the board, a log, sharing) also by who joined it and has another coach
   * now (joinedElsewhere, what their list has too); its comments stay the community's. Who the coach took out finds
   * nothing, except that `join` tells them why.
   */
  private async readableChallenge(
    user: User,
    challengeId: string,
    how: 'community' | 'mine' | 'join' = 'community',
  ): Promise<CommunityChallenge> {
    const challenge = await this.repo.findChallengeById(challengeId);
    if (!challenge || challenge.archived_at) {
      throw new NotFoundException(NOT_FOUND);
    }
    const stays = async () =>
      how !== 'community' && (await this.repo.joinedElsewhere(user.id)).includes(challengeId);
    if (!(await this.entersPlaceOf(challenge, user)) && !(await stays())) {
      throw new NotFoundException(NOT_FOUND);
    }
    // Two-way block: a challenge created by someone in a block relation with
    // the caller reads as "does not exist" (read, join, progress, leaderboard,
    // comments and reports all resolve through here).
    await this.safety.assertVisibleTo(
      user.id,
      challenge.created_by_id,
      NOT_FOUND,
      placeOf(challenge),
    );
    const mine = await this.repo.findParticipation(challengeId, user.id);
    if (mine?.removed_at && !(await this.runs(challenge, user))) {
      throw how === 'join' ? refused('taken_out') : new NotFoundException(NOT_FOUND);
    }
    return challenge;
  }

  /** The space of the challenge, or its community for one of the whole community, is open to the caller now. */
  private async entersPlaceOf(challenge: CommunityChallenge, user: User): Promise<boolean> {
    if (!challenge.cohort_id) return this.access.canAccessWorkspace(challenge.workspace_id, user);
    const cohort = await this.access.findCohort(challenge.cohort_id);
    return cohort !== null && (await this.access.canAccessCohort(cohort, user));
  }

  /** CHALLENGE-STAY-BE: who may take somebody out of a challenge: the coach of its community, or the platform owner, as
   *  for a space (CommunityCohortMembersService.remove). */
  private async runs(challenge: CommunityChallenge, user: User): Promise<boolean> {
    return (
      user.role === 'owner' || (await this.access.isWorkspaceCoach(challenge.workspace_id, user.id))
    );
  }

  // ── Coach CRUD ──────────────────────────────────────────────────────────────

  async create(
    user: User,
    workspaceId: string,
    input: {
      title: string;
      description?: string;
      cohort_id?: string;
      starts_at?: string;
      ends_at?: string;
      metric_key?: string;
      target_value?: number;
      unit?: string;
      leaderboard_enabled?: boolean;
    },
  ): Promise<ChallengeResponse> {
    const workspace = await this.access.findWorkspace(workspaceId);
    // Non-members can't learn the workspace exists (404); members who aren't the
    // coach get an explicit 403.
    if (!workspace || !(await this.access.canAccessWorkspace(workspaceId, user))) {
      throw new NotFoundException(NOT_FOUND);
    }
    await this.assertCoach(workspaceId, user);

    let cohortId: string | null = null;
    if (input.cohort_id) {
      const cohort = await this.access.findCohort(input.cohort_id);
      if (!cohort || cohort.workspace_id !== workspaceId) {
        throw new NotFoundException(NOT_FOUND);
      }
      cohortId = cohort.id;
    }

    const startsAt = this.parseDate(input.starts_at);
    const endsAt = this.parseDate(input.ends_at);
    if (startsAt && endsAt && endsAt.getTime() <= startsAt.getTime()) {
      throw new BadRequestException({
        error: 'bad_request',
        code: 'community.challenge.invalid_window',
      });
    }

    // COMMUNITY-GUARDS-BE: the word check every member text passes (422). A coach's own text alerts nobody.
    const words = [input.title, input.description, input.metric_key, input.unit];
    this.safety.screenText(user.id, [workspaceId, cohortId], words);
    const created = await this.repo.createChallenge({
      workspaceId,
      cohortId,
      createdById: user.id,
      title: input.title,
      description: input.description ?? null,
      startsAt,
      endsAt,
      metricKey: input.metric_key ?? null,
      targetValue: input.target_value ?? null,
      unit: input.unit ?? null,
      // Even if the coach enables the leaderboard, each participant must still
      // opt in personally before appearing — this flag only unlocks that choice.
      leaderboardEnabled: input.leaderboard_enabled ?? false,
    });
    return ChallengeResponseSchema.parse({
      challenge: this.challengeView(created),
      participation: null,
    });
  }

  async edit(
    user: User,
    challengeId: string,
    input: {
      title?: string;
      description?: string;
      starts_at?: string;
      ends_at?: string;
      metric_key?: string;
      target_value?: number;
      unit?: string;
      leaderboard_enabled?: boolean;
    },
  ): Promise<ChallengeResponse> {
    const challenge = await this.readableChallenge(user, challengeId);
    await this.assertCoach(challenge.workspace_id, user);

    // CHALLENGE-LIFE-BE: what is over stays as it ended, and a change does not end it: that is POST .../end.
    const now = new Date();
    assertRuns(challenge, now);

    const startsAt =
      input.starts_at !== undefined ? this.parseDate(input.starts_at) : challenge.starts_at;
    const endsAt = input.ends_at !== undefined ? this.parseDate(input.ends_at) : challenge.ends_at;
    if (endsAt && (endsAt <= now || (startsAt && endsAt <= startsAt))) {
      throw new BadRequestException({
        error: 'bad_request',
        code: 'community.challenge.invalid_window',
      });
    }

    const words = [input.title, input.description, input.metric_key, input.unit];
    this.safety.screenText(user.id, placeOf(challenge), words);
    const data: Prisma.CommunityChallengeUpdateInput = {
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.starts_at !== undefined ? { starts_at: startsAt } : {}),
      ...(input.ends_at !== undefined ? { ends_at: endsAt } : {}),
      ...(input.metric_key !== undefined ? { metric_key: input.metric_key } : {}),
      ...(input.target_value !== undefined
        ? { target_value: new Prisma.Decimal(input.target_value) }
        : {}),
      ...(input.unit !== undefined ? { unit: input.unit } : {}),
      ...(input.leaderboard_enabled !== undefined
        ? { leaderboard_enabled: input.leaderboard_enabled }
        : {}),
    };
    // What people count stays once somebody has joined, else 7 sessions turn into 7 steps.
    const counts = { metric_key: challenge.metric_key, unit: challenge.unit };
    const countsOther =
      (input.metric_key ?? counts.metric_key) !== counts.metric_key ||
      (input.unit ?? counts.unit) !== counts.unit;
    const updated = await this.repo.updateRunning(challengeId, data, countsOther);
    if (!updated) {
      // Somebody has joined, or the end came first.
      assertRuns(await this.readableChallenge(user, challengeId), now);
      throw refused('unit_fixed');
    }
    // A goal lowered to a total somebody already has: they are there now, not at their next log.
    if (input.target_value !== undefined) {
      for (const id of await this.repo.finishReached(challengeId, now))
        this.celebrate(id, challengeId);
    }
    return ChallengeResponseSchema.parse({
      challenge: this.challengeView(updated),
      participation: null,
    });
  }

  /** CHALLENGE-STAY-BE: the coach takes a person out of a challenge, or lets them back in. They are off the board and
   *  the numbers at once and it no longer opens for them; what they logged stays, so that it is all there again when
   *  they are back. Nobody is told. Anybody but the coach finds nothing here, as for a challenge that does not exist. */
  async setTakenOut(
    user: User,
    challengeId: string,
    userId: string,
    out: boolean,
  ): Promise<TakenOutResponse> {
    const challenge = await this.readableChallenge(user, challengeId);
    if (!(await this.runs(challenge, user))) throw new NotFoundException(NOT_FOUND);
    await this.repo.setTakenOut(challengeId, userId, out ? user.id : null);
    const row = await this.repo.findParticipation(challengeId, userId);
    if (!row) throw new NotFoundException(NOT_FOUND);
    return TakenOutResponseSchema.parse({
      participant: { user_id: userId, removed_at: row.removed_at?.toISOString() ?? null },
    });
  }

  /** The people the coach took out of a challenge, with the name as on the board: for the coach alone. */
  private async takenOutOf(challenge: CommunityChallenge) {
    const out = await this.repo.takenOut(challenge.id);
    const people = await this.repo.peopleById(out.map((p) => p.user_id));
    return out.map((p) => ({
      user_id: p.user_id,
      name: savedNameOrNull(people.get(p.user_id)?.name, true),
      avatar_url: people.get(p.user_id)?.profile?.avatar_url ?? null,
      removed_at: p.removed_at?.toISOString() ?? null,
    }));
  }

  /** CHALLENGE-LIFE-BE: the coach ends a challenge that has begun. It stays readable, with everyone's result; a second
   *  tap answers the same. One that has not begun is taken away with archive. */
  async end(user: User, challengeId: string): Promise<ChallengeResponse> {
    const challenge = await this.readableChallenge(user, challengeId);
    await this.assertCoach(challenge.workspace_id, user);
    const now = new Date();
    if (challenge.status !== 'completed' && !hasStarted(challenge, now)) {
      throw refused('not_started');
    }
    const ended = await this.repo.endChallenge(challengeId, now);
    if (!ended || ended.archived_at) throw new NotFoundException(NOT_FOUND);
    return ChallengeResponseSchema.parse({
      challenge: this.challengeView(ended),
      participation: null,
    });
  }

  async archive(user: User, challengeId: string): Promise<ChallengeResponse> {
    const challenge = await this.readableChallenge(user, challengeId);
    await this.assertCoach(challenge.workspace_id, user);
    // Idempotent: archiving an already-archived challenge would have 404'd in
    // readableChallenge, so here it is always a live → archived transition.
    const archived = await this.repo.archiveChallenge(challengeId);
    return ChallengeResponseSchema.parse({
      challenge: this.challengeView(archived),
      participation: null,
    });
  }

  // ── Reads ─────────────────────────────────────────────────────────────────

  async list(
    user: User,
    workspaceId: string,
    query: ChallengeListQuery,
    withView = false, // CHALLENGE-LIST-BE: the phone asked for the new keys (CHALLENGE_VIEW_HEADER)
  ): Promise<ChallengeListResponse | ChallengeListView> {
    const workspace = await this.access.findWorkspace(workspaceId);
    if (!workspace || !(await this.access.canAccessWorkspace(workspaceId, user))) {
      throw new NotFoundException(NOT_FOUND);
    }
    const coaches = await this.access.isWorkspaceCoach(workspaceId, user.id);
    const isCoach = user.role === 'owner' || coaches;

    // A member sees workspace-wide challenges plus those of cohorts they are an
    // active member of; a coach/owner sees the whole workspace. We resolve the
    // member's accessible cohort and filter to that, or to workspace-wide rows.
    let cohortFilter: string | null = null;
    if (query.cohort_id) {
      const cohort = await this.access.findCohort(query.cohort_id);
      if (!cohort || cohort.workspace_id !== workspaceId) {
        throw new NotFoundException(NOT_FOUND);
      }
      if (!(await this.access.canAccessCohort(cohort, user))) {
        throw new NotFoundException(NOT_FOUND);
      }
      cohortFilter = cohort.id;
    }

    // READ-visibility is pushed INTO the repository query (B-PAG-1 R3) so the
    // page, its cursor anchor, and the overflow row that becomes next_cursor all
    // share one predicate. A coach/owner sees the whole workspace
    // (visibleCohortIds: null); a member sees workspace-wide rows plus exactly
    // the cohorts they actively belong to. This replaces the prior
    // paginate-then-post-filter, which could hand a member a next_cursor (or
    // accept a submitted cursor) pointing at a hidden cohort challenge.
    const visibleCohortIds = isCoach
      ? null
      : await this.access.listAccessibleCohortIds(workspaceId, user.id);

    // CHALLENGE-STAY-BE: a client's own list, in the new view, also has what they joined and still take part in elsewhere:
    // the challenge of the coach they had, or of a public space.
    const own = withView && !cohortFilter && user.coach_id === workspace.coach_id;
    return await this.pageOf(
      user,
      {
        workspaceId,
        cohortId: cohortFilter,
        visibleCohortIds,
        joinedElsewhere: own ? await this.repo.joinedElsewhere(user.id) : [],
      },
      query,
      withView,
      coaches,
    );
  }

  /** CHALLENGE-STAY-BE: a client's challenges wherever they are in one: the list of their coach's community as above, and
   *  for who has no coach (or none with a community) the ones they joined and still take part in. */
  async listMine(user: User, query: ChallengeListQuery): Promise<ChallengeListResponse> {
    const coach_id = user.coach_id ?? '';
    const [home] = (await this.repo.coachesOf({ coach_id, archived_at: null })).keys();
    if (home && (await this.access.canAccessWorkspace(home, user))) {
      return this.list(user, home, query, true);
    }
    const joinedElsewhere = await this.repo.joinedElsewhere(user.id);
    const place = { workspaceId: null, cohortId: null, visibleCohortIds: [], joinedElsewhere };
    return await this.pageOf(user, place, query, true, false);
  }

  private async pageOf(
    user: User,
    place: {
      workspaceId: string | null;
      cohortId: string | null;
      visibleCohortIds: string[] | null;
      joinedElsewhere: string[];
    },
    query: ChallengeListQuery,
    withView: boolean,
    coaches: boolean,
  ): Promise<ChallengeListResponse | ChallengeListView> {
    const page = await this.repo.listChallenges({
      ...place,
      status: this.parseStatus(query.status),
      readerId: place.visibleCohortIds === null ? null : user.id,
      limit: query.limit,
      cursor: query.cursor,
    });

    // Two-way block: drop challenges created by anyone in a block relation with
    // the caller (cursor stays on the unfiltered page, as on every list).
    // ALL-ON-FIX-BE (C6-WINS-MOVE, owner rule 1): and by a client who left, as on posts.
    const visibleChallenges = await this.safety.filterBlocked(
      user.id,
      page.items,
      (c) => c.created_by_id,
      placeOf,
    );
    if (!withView) {
      return ChallengeListResponseSchema.parse({
        challenges: visibleChallenges.map((c) => this.challengeView(c)),
        next_cursor: page.nextCursor,
      });
    }
    const ids = visibleChallenges.map((c) => c.id);
    const [card, mine, shared, crowds] = await Promise.all([
      this.cardsOf(visibleChallenges),
      this.repo.participationsOf(user.id, ids),
      this.repo.optInsOf([...new Set(visibleChallenges.map((c) => c.workspace_id))], user.id, ids),
      coaches ? this.repo.crowds(ids) : null,
    ]);
    return ChallengeListViewSchema.parse({
      challenges: visibleChallenges.map((c) => ({
        ...card(c),
        my_participation: this.mineOf(c, mine.get(c.id) ?? null, shared.has(c.id)),
        ...crowds?.get(c.id), // CHALLENGE-LIFE-BE: the community's coach alone
      })),
      next_cursor: page.nextCursor,
    });
  }

  async getOne(
    user: User,
    challengeId: string,
    withView = false, // CHALLENGE_VIEW_HEADER
  ): Promise<ChallengeResponse | ChallengePageView> {
    const challenge = await this.readableChallenge(user, challengeId, 'mine');
    const participation = await this.repo.findParticipation(challengeId, user.id);
    const optedIn = participation !== null && (await this.shares(user, challenge));
    const mine = this.mineOf(challenge, participation, optedIn);
    if (!withView) {
      return ChallengeResponseSchema.parse({
        challenge: this.challengeView(challenge),
        participation: mine,
      });
    }
    const coaches = await this.access.isWorkspaceCoach(challenge.workspace_id, user.id);
    const [card, sharing, crowds] = await Promise.all([
      this.cardsOf([challenge]),
      this.repo.sharers(user.id, challenge),
      coaches ? this.repo.crowds([challengeId]) : null,
    ]);
    return ChallengeViewSchema.parse({
      challenge: {
        ...card(challenge),
        sharing_count: sharing.count,
        ...crowds?.get(challengeId), // CHALLENGE-LIFE-BE: the community's coach alone
      },
      participation: mine,
    });
  }

  /** The caller's own participation in a challenge as the answers carry it; null when not joined. */
  private mineOf(
    c: CommunityChallenge,
    p: CommunityChallengeParticipation | null,
    optedIn: boolean,
  ): ParticipationView | null {
    return p && this.participationView(p, this.toNumber(c.target_value), optedIn);
  }

  // ── Participation ───────────────────────────────────────────────────────────

  async join(user: User, challengeId: string): Promise<ParticipationResponse> {
    const challenge = await this.readableChallenge(user, challengeId, 'join');
    const existing = await this.repo.findParticipation(challengeId, user.id);
    // Idempotent join: a second join returns the current participation rather
    // than erroring, so the "Join" tap is always safe to repeat, also after
    // the end. Nobody new joins then (CHALLENGE-LIFE-BE).
    if (!existing) assertRuns(challenge, new Date());
    const participation =
      existing ??
      (await this.repo.createParticipation({
        workspaceId: challenge.workspace_id,
        challengeId,
        userId: user.id,
      }));
    return ParticipationResponseSchema.parse({
      participation: this.participationView(
        participation,
        this.toNumber(challenge.target_value),
        await this.shares(user, challenge),
      ),
    });
  }

  async updateProgress(
    user: User,
    challengeId: string,
    progressValue: number,
  ): Promise<ParticipationResponse> {
    const challenge = await this.readableChallenge(user, challengeId, 'mine');
    const existing = await this.repo.findParticipation(challengeId, user.id);
    if (!existing) {
      throw new ForbiddenException({
        error: 'forbidden',
        code: 'community.challenge.not_joined',
      });
    }
    const now = new Date();
    assertTakesLog(challenge, now);

    // Monotonic progress + idempotent completion claim (Finding 2): the
    // repository applies GREATEST(progress_value, incoming) and then, as a
    // SEPARATE conditional write, claims the completion transition only when
    // this call is the one that flipped completed_at from null. Racing writers
    // can no longer lose the higher value, regress the bar (design §3.4, no
    // shame state), or double-fire completion — completionTransitioned is true
    // for at most one of the concurrent target-reaching writers.
    const logged = await this.repo.applyProgressAtomically({
      challengeId,
      userId: user.id,
      incoming: new Prisma.Decimal(progressValue),
      target: challenge.target_value,
      now,
    });
    if (!logged) throw new NotFoundException(NOT_FOUND); // CHALLENGE-STAY-BE: taken out in the same moment
    const { participation: updated, completionTransitioned } = logged;

    const target = this.toNumber(challenge.target_value);
    const next = updated.progress_value.toNumber();
    const percent = target !== null && target > 0 ? Math.min(next / target, 1) : 0;

    // Best-effort realtime ping (IDs + percent only, no PII) to the participant
    // alone (the leaderboard is opt-in); their devices refetch their row via REST.
    void this.realtime.broadcastCommunityEvent(
      { people: [user.id] },
      COMMUNITY_BROADCAST_EVENTS.challengeProgressChanged,
      { challengeId, userId: user.id, percent },
      { distinctId: user.id, channelKind: 'challenge' },
    );

    // Celebrate the participant's OWN completion as a positive milestone — a
    // self-directed closure event, never a comparison against others. Emitted
    // ONLY when the atomic statement actually flipped completed_at from null,
    // so concurrent target-reaching writes yield exactly one milestone push.
    //
    // Delivery semantics are deliberately AT-MOST-ONCE, not exactly-once. The
    // completion claim (repository: conditional UPDATE that flips completed_at)
    // and this push are separate, non-transactional steps: completed_at is
    // already committed before we get here, and the push is fire-and-forget
    // (void). If the process dies after the claim commits but before this call
    // is dispatched, the milestone is simply not delivered and is never
    // retried, because this slice intentionally carries no durable notification
    // outbox. That loss is accepted here: the milestone is a non-critical,
    // self-directed celebration with no downstream state or money attached, the
    // participant still sees completion via their own REST row, and adding an
    // outbox would be scope creep for a best-effort signal (matches the
    // campaign's documented best-effort reminder convention). A future durable
    // path would persist a notification-intent row inside the completion claim
    // transaction and drain it idempotently keyed by
    // (kind, recipientId, targetType, targetId). See the PR "Declared
    // deviations" entry for the full rationale.
    if (completionTransitioned) this.celebrate(user.id, challengeId);

    const optedIn = await this.shares(user, challenge);
    return ParticipationResponseSchema.parse({
      participation: this.participationView(updated, target, optedIn),
    });
  }

  /** The one message for reaching the goal, to that person alone. */
  private celebrate(userId: string, challengeId: string): void {
    void this.communityPush.sendCommunityPush({
      recipientId: userId,
      kind: NotificationKind.COMMUNITY_CHALLENGE_MILESTONE,
      targetType: 'challenge',
      targetId: challengeId,
      deepLink: `tgp://community/challenges/${challengeId}`,
    });
  }

  // ── Leaderboard (strictly opt-in) ───────────────────────────────────────────

  async setLeaderboardOptIn(
    user: User,
    challengeId: string,
    optedIn: boolean,
  ): Promise<ParticipationResponse> {
    const participation = await this.repo.findParticipation(challengeId, user.id);
    // CHALLENGE-LIST-BE: whoever joined can always stop sharing, also when the space is closed to them now.
    const challenge =
      participation && !optedIn
        ? await this.repo.findChallengeById(challengeId)
        : await this.readableChallenge(user, challengeId, 'mine');
    if (!challenge) throw new NotFoundException(NOT_FOUND);
    if (!participation) {
      throw new ForbiddenException({
        error: 'forbidden',
        code: 'community.challenge.not_joined',
      });
    }
    if (optedIn) {
      await this.repo.setOptIn({
        workspaceId: challenge.workspace_id,
        cohortId: challenge.cohort_id,
        challengeId,
        userId: user.id,
      });
    } else {
      await this.repo.clearOptIn(challengeId, user.id);
    }
    return ParticipationResponseSchema.parse({
      participation: this.participationView(
        participation,
        this.toNumber(challenge.target_value),
        optedIn,
      ),
    });
  }

  /**
   * Leaderboard read. Returns `available: false` and NO rows unless BOTH the
   * coach has enabled the leaderboard AND the caller has personally opted in.
   * The board lists only other opted-in participants (consent on both sides),
   * is cohort-local (winnable), and exposes opaque user ids + rank — never a
   * "you are losing" framing and never a row for a non-consenting participant.
   * CHALLENGE-LIST-BE: with the header a row also names its person, by the rule
   * of the space's chat, and every answer says how many share (a number only).
   */
  async getLeaderboard(
    user: User,
    challengeId: string,
    query: { limit?: number; cursor?: string } = {},
    withView = false, // CHALLENGE_VIEW_HEADER
  ): Promise<LeaderboardResponse | LeaderboardView> {
    const challenge = await this.readableChallenge(user, challengeId, 'mine');
    const selfOptedIn = await this.shares(user, challenge);
    // CHALLENGE-LIFE-BE: with the header the community's coach reads the board of those who said yes without standing
    // on it. Everybody else shares to see it.
    const coaches =
      withView && (await this.access.isWorkspaceCoach(challenge.workspace_id, user.id));
    const takenOut = coaches ? { taken_out: await this.takenOutOf(challenge) } : {};

    if (!challenge.leaderboard_enabled || !(selfOptedIn || coaches)) {
      const closed = {
        available: false,
        opted_in: selfOptedIn,
        rows: [],
        // An unavailable board exposes no rows, so it can never hand back a
        // cursor an opted-out caller could replay.
        next_cursor: null,
      };
      if (!withView) return LeaderboardResponseSchema.parse(closed);
      const { count } = await this.repo.sharers(user.id, challenge);
      return LeaderboardViewSchema.parse({ ...closed, ...takenOut, sharing_count: count });
    }

    // Consent is pushed INTO the repository query as a bounded DB-side relation
    // predicate (B-PAG-1 R4): the page, its cursor anchor, and the overflow row
    // that becomes next_cursor are all restricted to opted-in participants via
    // an EXISTS over each participant's own opt-in sentinel, so a non-consenting
    // participation can never be returned NOR become a public cursor token. This
    // replaces both the prior paginate-then-post-filter AND the prior unbounded
    // pre-load of the full opt-in id set — only the bounded limit+1 page is read.
    const page = await this.repo.listParticipationsByProgress({
      challengeId,
      consent: { workspaceId: challenge.workspace_id },
      limit: query.limit,
      cursor: query.cursor,
    });
    // Two-way block: drop participants in a block relation with the caller
    // (cursor stays on the unfiltered page, as on every other list).
    const unblocked = await this.safety.filterBlocked(user.id, page.items, (p) => p.user_id);
    // CHALLENGE-LIST-BE: and only who takes part now, the caller included (takesPart): nobody banned from the community
    // (#168-4) or gone from the space (FX-1141), and CHALLENGE-STAY-BE: also who joined and has another coach now.
    const part = await this.repo.takingPart(
      challenge,
      unblocked.map((p) => p.user_id),
    );
    const visibleItems = unblocked.filter((p) => part.has(p.user_id));
    // CHALLENGE-LIST-BE: a rank is the place on the whole board the caller sees, so a later page goes on where the
    // last one ended: the place of its first row, then one by one. (No place: that row left the board just now.)
    const { count, place } = await this.repo.sharers(
      user.id,
      challenge,
      visibleItems[0]?.id ?? null,
    );
    const rows: LeaderboardRowView[] = visibleItems.map((p, i) => ({
      user_id: p.user_id,
      rank: (place ?? 1) + i,
      progress_value: p.progress_value.toNumber(),
      is_self: p.user_id === user.id,
    }));
    const answer = { available: true, opted_in: selfOptedIn, rows, next_cursor: page.nextCursor };
    if (!withView) return LeaderboardResponseSchema.parse(answer);

    const space = challenge.cohort_id;
    const [people, full] = await Promise.all([
      this.repo.peopleById(rows.map((r) => r.user_id)),
      this.access.fullNamesFor(
        user.id,
        challenge.workspace_id,
        rows.map((r) => [space, r.user_id] as const),
      ),
    ]);
    return LeaderboardViewSchema.parse({
      ...answer,
      ...takenOut,
      sharing_count: count,
      rows: rows.map((r) => ({
        ...r,
        name: savedNameOrNull(people.get(r.user_id)?.name, full(space, r.user_id)),
        avatar_url: people.get(r.user_id)?.profile?.avatar_url ?? null,
      })),
    });
  }

  // ── Comments + moderation hook ──────────────────────────────────────────────

  async addComment(
    user: User,
    challengeId: string,
    body: string,
    idempotencyKey?: string | null,
  ): Promise<ChallengeCommentResponse & { crisis_flag?: true }> {
    const challenge = await this.readableChallenge(user, challengeId);
    const screen = this.safety.screenText(user.id, placeOf(challenge), [body]);
    // SEND-ONCE-SERVER: a resend with the same Idempotency-Key (same author, same challenge) answers with the first
    // comment; another body under the key is a 409.
    const keyedId = idempotencyKey
      ? keyedSendId('challenge-comment', user.id, challengeId, idempotencyKey)
      : null;
    const sentBefore = keyedId ? await this.repo.findCommentById(keyedId) : null;
    const params = {
      workspaceId: challenge.workspace_id,
      cohortId: challenge.cohort_id,
      senderId: user.id,
      challengeId,
      body,
    };
    const { row, replayed } = sentBefore
      ? { row: sentBefore, replayed: true }
      : keyedId
        ? await this.repo.createKeyedComment(keyedId, params)
        : { row: await this.repo.createComment(params), replayed: false };
    const same =
      row.sender_id === user.id &&
      row.plan_context_type === CHALLENGE_COMMENT_CONTEXT_TYPE &&
      row.plan_context_id === challengeId &&
      row.body === body;
    if (replayed && !same) throw new ConflictException(IDEMPOTENCY_KEY_REUSED);
    if (!replayed) this.safety.alertOfText(screen);
    const answer = ChallengeCommentResponseSchema.parse({
      comment: this.commentView(row),
    });
    return { ...answer, ...crisisField(screen) };
  }

  async listComments(
    user: User,
    challengeId: string,
    query: { limit?: number; cursor?: string } = {},
    withRemoved = false, // FR-1165R3: the phone asked for placeholders (REMOVED_ROWS_HEADER)
  ): Promise<ChallengeCommentListResponse | z.infer<typeof CommentRowListSchema>> {
    const challenge = await this.readableChallenge(user, challengeId);
    const page = await this.repo.listComments({
      challengeId,
      limit: query.limit,
      cursor: query.cursor,
      withRemoved,
    });
    // #168-4: and comments by an author banned from this community.
    // FX-1141 (Sol B3): placed in the challenge's own space (null = community-wide).
    const visible = await this.safety.filterBlocked(
      user.id,
      page.items,
      (m) => m.sender_id,
      () => [challenge.workspace_id, challenge.cohort_id],
    );
    if (!withRemoved) {
      return ChallengeCommentListResponseSchema.parse({
        comments: visible.map((m) => this.commentView(m)),
        next_cursor: page.nextCursor,
      });
    }
    const removed = await removedByOf(
      this.access,
      (ids) => this.repo.namesByUserId(ids),
      user.id,
      visible,
    );
    return CommentRowListSchema.parse({
      comments: visible.map((m) => this.commentRow(m, removed(m))),
      next_cursor: page.nextCursor,
    });
  }

  /**
   * Report a challenge comment. The comment is a CommunityMessage row, so this
   * delegates to the public moderation service's existing comment path (no
   * moderation internals are modified).
   *
   * Sub-surface binding (Finding 5): readableChallenge confirms the caller may
   * see the challenge, then we BIND the commentId to THIS challenge before
   * delegating — the row must be a non-deleted challenge comment
   * (plan_context_type === CHALLENGE_COMMENT_CONTEXT_TYPE) whose
   * plan_context_id is exactly challengeId and whose workspace/cohort match the
   * challenge. Any mismatch returns the SAME 404, so the report endpoint can
   * never be steered at an unrelated message while appearing challenge-scoped.
   */
  async reportComment(
    user: User,
    challengeId: string,
    commentId: string,
    reason: string,
    notes: string | undefined,
  ): Promise<CommunityModerationItemResponse> {
    const challenge = await this.readableChallenge(user, challengeId);
    const comment = await this.repo.findCommentById(commentId);
    if (
      !comment ||
      comment.deleted_at !== null ||
      comment.plan_context_type !== CHALLENGE_COMMENT_CONTEXT_TYPE ||
      comment.plan_context_id !== challengeId ||
      comment.workspace_id !== challenge.workspace_id ||
      comment.cohort_id !== challenge.cohort_id
    ) {
      throw new NotFoundException(NOT_FOUND);
    }
    return this.moderation.report(user, 'comment', commentId, reason, notes);
  }

  // ── Parsing helpers ──────────────────────────────────────────────────────────

  private parseDate(value: string | undefined): Date | null {
    if (!value) return null;
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  private parseStatus(value: string | undefined): CommunityChallengeStatus | null {
    if (!value) return null;
    return VALID_STATUSES.includes(value as CommunityChallengeStatus)
      ? (value as CommunityChallengeStatus)
      : null;
  }
}
