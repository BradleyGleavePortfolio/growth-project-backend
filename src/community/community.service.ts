import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { CommunityMembership, CommunityWorkspace, User } from '@prisma/client';
import { realNameOrEmpty } from '../common/person-name';
import { PrismaService } from '../prisma.service';
import { CommunityRepository, DEFAULT_WORKSPACE_NAME } from './community.repository';
import { CommunitySafetyService, crisisField } from './safety/community-safety.service';
import { CommunityAccessService } from './community-access.service';
import { formerClientArm } from './dms/community-dms.service';
import { CommunityDmsRepository } from './dms/community-dms.repository';
import { type FullNameChoice, fullNameChoice, setFullNameChoice } from './full-name-choice';
import { memberName } from './member-display-name';
import { fullNamesFor, mayCoach, membersNow, placeOf } from './community-space-access';
import { isBannedFromWorkspace } from './community-ban';
import { communityTabUnread, spaceUnreadCounts } from './space-reads/community-space-reads.service';
// FR-1168 (LO-1168 B1, owner R7): member_count leaves out the people who left the space (membersNow).
import { leftSpaces } from './leave-mute/community-leave-mute.service';
import { pinAuthor, pinOf, pinPlace, pinView } from './messages/community-space-pin.service';
import {
  CommunityCohortListWithLeftSchema,
  type CommunityCohortListWithLeft,
} from './leave-mute/community-leave-mute.dto';
import {
  WIN_NOT_FOUND,
  WIN_POSTING_REMOVED,
  removedFromWorkspace,
  winModerationWorkspaceId,
} from './community-wins.policy';
import { resolveCommunityFlag } from './community-feature-flag.guard';
import { listedParent } from './cohorts/community-space-layout';
import { lockedSpaces } from './cohorts/community-locked-spaces';
import {
  CommunityMeResponse,
  CommunityMeResponseSchema,
  CommunityNotifyLevel,
} from './dto/community-me.dto';
import { CommunityTodayResponse, CommunityTodayResponseSchema } from './dto/community-today.dto';
import {
  CommunityWorkspaceResponse,
  CommunityWorkspaceResponseSchema,
  suggestedWorkspaceName,
} from './dto/community-workspace.dto';
import {
  CommunityCohortResponse,
  CommunityCohortResponseSchema,
  spacePurpose,
} from './dto/community-cohort.dto';

const FORBIDDEN_WORKSPACE = {
  error: 'forbidden',
  code: 'community.workspace.no_access',
} as const;
const WORKSPACE_NOT_FOUND = { error: 'not_found', code: 'community.workspace.not_found' } as const;
const NOT_WORKSPACE_COACH = { error: 'forbidden', code: 'community.workspace.not_coach' } as const;
const WORKSPACE_ARCHIVED = { error: 'conflict', code: 'community.workspace.archived' } as const;
// SPACE-404-CLASS (#168-16): a space the caller cannot read answers exactly
// like a space that does not exist, so the API never confirms it exists.
const COHORT_NOT_FOUND = {
  error: 'not_found',
  code: 'community.cohort.not_found',
} as const;

/** DM-FORMER-COACH-BE: a coach the caller has left, with his community (null when he has none). */
type FormerCoach = { coachId: string; workspace: CommunityWorkspace | null };

/** DM-FORMER-COACH-BE: a coach the caller has left: neither herself nor her current coach. */
const hasLeft = (user: Pick<User, 'id' | 'coach_id'>, coachId: string) =>
  coachId !== user.id && coachId !== user.coach_id;

/**
 * Community v1-2 foundation service.
 *
 * Two intentional, gap-G19-tracked zeros live in getMe(): dm_messages and
 * mentions are always 0 in v1-2 because the per-DM read-marker table
 * (community_dm_state) and the message-mention feature both land in v1-3.
 * See the TODO(v1-3) annotations at their use sites.
 *
 * The platform "owner" role is User.role === 'owner'. Community membership rows
 * use the schema enum coach|assistant|student (no owner); the API surfaces the
 * caller's *effective* role: owner > coach > student.
 */
@Injectable()
export class CommunityService {
  constructor(
    private prisma: PrismaService,
    private readonly repo: CommunityRepository,
    private readonly safety: CommunitySafetyService,
    @Optional()
    private readonly access: CommunityAccessService = new CommunityAccessService(prisma),
  ) {}

  // ── Effective-role + tri-state helpers ────────────────────────────────────

  /**
   * Caller's effective role in the API's vocabulary (gap G14): the schema's
   * `student` becomes the UI-facing `client`; `coach` and `owner` pass through.
   */
  effectiveRole(user: Pick<User, 'role'>): 'client' | 'coach' | 'owner' {
    if (user.role === 'owner') return 'owner';
    if (user.role === 'coach') return 'coach';
    return 'client';
  }

  /** Internal scoping role used to branch repository queries. */
  private scopingRole(user: Pick<User, 'role'>): 'student' | 'coach' | 'owner' {
    if (user.role === 'owner') return 'owner';
    if (user.role === 'coach') return 'coach';
    return 'student';
  }

  /**
   * G3 — dm_enabled tri-state contract. A membership's dm_enabled is nullable:
   * null means "inherit the workspace default", an explicit boolean overrides.
   * The workspace default is on (owner 203-D11; 20270502011600).
   */
  resolveDmEnabled(
    membership: Pick<CommunityMembership, 'dm_enabled'> | null,
    workspace: Pick<CommunityWorkspace, 'dm_enabled_default'> | null,
  ): boolean {
    if (membership && membership.dm_enabled !== null) {
      return membership.dm_enabled;
    }
    return workspace?.dm_enabled_default ?? false;
  }

  /** Map the free-form notify_level column onto the response enum. */
  normalizeNotifyLevel(value: string | null | undefined): CommunityNotifyLevel {
    return value === 'live' || value === 'quiet' || value === 'digest' ? value : 'digest';
  }

  private flagState(userId: string): 'enabled' | 'disabled' {
    return resolveCommunityFlag(userId);
  }

  // ── GET /community/me ──────────────────────────────────────────────────────

  async getMe(user: User): Promise<CommunityMeResponse> {
    const flag = this.flagState(user.id);
    const role = this.effectiveRole(user);
    const scope = this.scopingRole(user);

    const flags = {
      community_api: flag === 'enabled',
      community_dm: process.env.FEATURE_COMMUNITY_DM === 'true',
      community_realtime: process.env.FEATURE_COMMUNITY_REALTIME === 'true',
      community_push: process.env.FEATURE_COMMUNITY_PUSH === 'true',
      community_telemetry: process.env.FEATURE_COMMUNITY_TELEMETRY === 'true',
    };

    if (flag === 'disabled') {
      return CommunityMeResponseSchema.parse({
        feature_flag_state: 'disabled',
        workspace_id: null,
        membership: null,
        unread: { cohort_messages: 0, dm_messages: 0, mentions: 0 },
        flags,
        former_coach_dms: [],
      });
    }

    let membership = await this.repo.findActiveMembershipForUser(user.id);
    let workspace: CommunityWorkspace | null = null;

    if (scope === 'coach') {
      // Coaches do not ride in community_memberships the way students do; their
      // relationship to a workspace is ownership. Surface the owned workspace
      // (created on first open, B-E2E-1) and a synthetic coach membership view.
      workspace = await this.repo.ensureWorkspaceForCoach(user.id);
    } else if (scope === 'student' && !membership) {
      // Bootstrap (readiness §4 item 4): first touch creates the student's
      // membership in their coach's default cohort. Idempotent via upsert.
      // B-E2E-1: a coach with no space yet gets one first, so the client never
      // lands in a Hall it cannot post to.
      if (user.coach_id) {
        await this.repo.ensureWorkspaceForCoach(user.coach_id);
        const cohort = await this.repo.findDefaultCohortForCoach(user.coach_id);
        // B-610-2: a durable ban survives new/archived/re-ordered cohorts, so
        // first-touch bootstrap never re-admits a banned member.
        if (cohort && !(await isBannedFromWorkspace(this.prisma, cohort.workspace_id, user.id))) {
          membership = await this.repo.bootstrapStudentMembership({
            workspaceId: cohort.workspace_id,
            cohortId: cohort.id,
            userId: user.id,
          });
        }
      }
    }

    if (membership && !workspace) {
      workspace = await this.repo.findWorkspaceById(membership.workspace_id);
    }

    // SC-BE2: the tab badge adds up the space list's badges (the same spaces as GET /community/cohorts).
    const spaces = await this.repo.findCohortsForUser({ userId: user.id, role: scope });
    const unreadCohort = await communityTabUnread(this.prisma, user.id, spaces);

    const membershipView = membership
      ? {
          id: membership.id,
          role,
          notify_level: this.normalizeNotifyLevel(membership.notify_level),
          dm_enabled_effective: this.resolveDmEnabled(membership, workspace),
          last_read_message_at: membership.last_read_message_at?.toISOString() ?? null,
          joined_at: (membership.joined_at ?? membership.created_at).toISOString(),
        }
      : null;

    const names = scope === 'student' ? await fullNameChoice(this.prisma, user.id) : null;
    return CommunityMeResponseSchema.parse({
      feature_flag_state: 'enabled',
      workspace_id: workspace?.id ?? null,
      membership: membershipView,
      // COACH-SPACE-SETTINGS-BE: the welcome card (S2_d1_first) shows while this is true; only a coach can get it.
      ...(scope === 'coach' && workspace && (await this.repo.coachFirstRun(workspace.id, user.id))
        ? { first_run: true as const }
        : {}),
      ...(names ? { full_name_choice: names.choice } : {}),
      unread: {
        cohort_messages: unreadCohort,
        // TODO(v1-3): wire to community_dm_state read markers — currently zero by design
        dm_messages: 0,
        // TODO(v1-3): mentions are a v1-3 message feature — currently zero by design
        mentions: 0,
      },
      flags,
      former_coach_dms:
        scope === 'student' && flags.community_dm ? await this.formerCoachDms(user) : [],
    });
  }

  /** PUT /community/me/full-name (full-name-choice.ts). */
  setFullName(userId: string, show: boolean): Promise<FullNameChoice> {
    return setFullNameChoice(this.prisma, userId, show);
  }

  /** COMMUNITY-DM-FORMER-REACH-BE: a community where the caller keeps a DM thread with its coach as a former client, by
   *  the DM list's own arm (formerClientArm 'open'); the caller's own open community answers through the member arm, so
   *  it is never listed. DM-FORMER-COACH-BE (owner #ALM-E12, "cap at JUST the 1st most recent prior coach"; OPERATOR
   *  RULING 7209184240): the one place is the coach she moved away from last (lastLeft, over every coach she has left,
   *  kept or not), listed only when his thread is kept: his community not archived (the purge's archive), his account's
   *  deletion not finalized (User.deleted_at, set by both erasure paths with the tombstone name) and the arm 'open'.
   *  Otherwise nothing: an older coach never takes the place. Named by namesOf (b#1253's rule: trimmed, null when blank).
   *  First the rule's own floor (inLeftCommunity): with no place a thread can be kept in, nothing more is read. */
  private async formerCoachDms(
    user: Pick<User, 'id' | 'coach_id'>,
  ): Promise<CommunityMeResponse['former_coach_dms']> {
    if (!(await this.inLeftCommunity(user))) return [];
    const workspace = (await this.lastLeft(user))?.workspace;
    if (!workspace || workspace.archived_at) return [];
    const coach = await this.prisma.user.findUnique({
      where: { id: workspace.coach_id },
      select: { deleted_at: true },
    });
    if (!coach || coach.deleted_at) return [];
    const membership = await this.access.membershipInWorkspace(workspace.id, user.id);
    if (
      (await formerClientArm(this.access, this.safety, workspace, user.id, membership)) !== 'open'
    )
      return [];
    const names = await new CommunityDmsRepository(this.prisma).namesOf([workspace.coach_id]);
    return [
      {
        workspace_id: workspace.id,
        coach_user_id: workspace.coach_id,
        coach_display_name: names.get(workspace.coach_id) ?? null,
      },
    ];
  }

  /** DM-FORMER-COACH-BE (FIX-DMFC-1, OPERATOR NOTE 7209460757): the rule keeps a thread only in a community where she
   *  still holds an active row in a space that is not public (app.community_dm_former_client, R-a; dmSettingWorkspaces
   *  is that set, the read /me made here before this PR). True when one of those communities is a coach's she has left.
   *  When none is (every client who never moved), the list is empty whoever she left last, so /me reads what it read
   *  before this PR and nothing more: no plan, no community list. */
  private async inLeftCommunity(user: Pick<User, 'id' | 'coach_id'>): Promise<boolean> {
    for (const id of await this.access.dmSettingWorkspaces(user.id)) {
      const workspace = await this.access.findWorkspace(id);
      if (workspace && hasLeft(user, workspace.coach_id)) return true;
    }
    return false;
  }

  /** DM-FORMER-COACH-BE: the coach the caller moved away from last, with his community (null when he has none). No table
   *  holds a client's coach history: User.coach_id is the current coach, coach_joined_at when she joined that one. A move
   *  stamps ClientPurchase.moved_away_at on her plans from the coach she left (trg_user_coach_move_marks_plans,
   *  20270502003200); a coach she never bought from has no stored move time, so her rows in spaces of his community that
   *  are not public stand in (each made while she was his client: the bootstrap, onboarding, his own add), whatever their
   *  status now (a removal, a ban or an archived space keeps the row as 'removed'). Every coach she holds such a row or a
   *  stamped plan from counts, never her current coach. Per coach the later of the newest moved_away_at and the newest
   *  joined_at (else created_at) of those rows; she has one coach at a time, so this orders the coaches as she left them.
   *  A tie keeps the lowest workspace_id. */
  private async lastLeft(user: Pick<User, 'id' | 'coach_id'>): Promise<FormerCoach | null> {
    const [rows, stamps] = await Promise.all([
      this.prisma.communityMembership.findMany({
        where: { user_id: user.id, cohort: { visibility: { not: 'public' } } },
        select: { workspace_id: true, joined_at: true, created_at: true },
      }),
      this.prisma.clientPurchase.findMany({
        where: { client_user_id: user.id, moved_away_at: { not: null } },
        select: { coach_user_id: true, moved_away_at: true },
      }),
    ]);
    if (rows.length === 0 && stamps.length === 0) return null;
    const workspaces = await this.prisma.communityWorkspace.findMany({
      where: {
        OR: [
          { id: { in: rows.map((r) => r.workspace_id) } },
          { coach_id: { in: stamps.map((s) => s.coach_user_id) } },
        ],
      },
      orderBy: { id: 'asc' },
    });
    const left = (coachId: string) => hasLeft(user, coachId);
    const coaches: FormerCoach[] = [
      ...workspaces
        .filter((w) => left(w.coach_id))
        .map((w) => ({ coachId: w.coach_id, workspace: w })),
      ...[...new Set(stamps.map((s) => s.coach_user_id))]
        .filter((c) => left(c) && !workspaces.some((w) => w.coach_id === c))
        .map((coachId) => ({ coachId, workspace: null })),
    ];
    const at = (c: FormerCoach) =>
      Math.max(
        0,
        ...stamps
          .filter((s) => s.coach_user_id === c.coachId)
          .map((s) => s.moved_away_at?.getTime() ?? 0),
        ...rows
          .filter((r) => r.workspace_id === c.workspace?.id)
          .map((r) => (r.joined_at ?? r.created_at).getTime()),
      );
    return coaches.reduce<FormerCoach | null>(
      (best, c) => (!best || at(c) > at(best) ? c : best),
      null,
    );
  }

  // ── GET /community/today ────────────────────────────────────────────────────

  async getToday(user: User): Promise<CommunityTodayResponse> {
    const flag = this.flagState(user.id);
    if (flag === 'disabled') {
      return CommunityTodayResponseSchema.parse({
        feature_flag_state: 'disabled',
        cohort: null,
        event: null,
        pinned_post: null,
        challenge: null,
        empty_reason: null,
      });
    }

    const scope = this.scopingRole(user);
    const membership = await this.repo.findActiveMembershipForUser(user.id);
    const workspace =
      scope === 'coach'
        ? await this.repo.findWorkspaceOwnedByCoach(user.id)
        : membership
          ? await this.repo.findWorkspaceById(membership.workspace_id)
          : null;

    if (!workspace) {
      return CommunityTodayResponseSchema.parse({
        feature_flag_state: 'enabled',
        cohort: null,
        event: null,
        pinned_post: null,
        challenge: null,
        empty_reason: 'no_membership',
      });
    }

    const cohort =
      membership && membership.cohort_id
        ? await this.repo.findCohortById(membership.cohort_id)
        : null;

    const {
      event: eventRow,
      pinnedPosts: pinnedRows,
      challenge: challengeRow,
    } = await this.repo.findTodayContent(workspace.id, user.id, new Date());
    // LS-1197 B2: the pinned post is the newest pin the Hall and the space
    // feeds would show the caller: the posts' author rule (filterBlocked with
    // the row's place: a block either way, an author banned from this
    // community, an author who left it), so a pin by a hidden author gives way
    // to the next pin, and unban or coming back restores it.
    const [pinnedPost = null] = await this.safety.filterBlocked(
      user.id,
      pinnedRows,
      (p) => p.author_id,
      placeOf,
    );
    // Two-way block: Today never surfaces an event or challenge created by
    // someone in a block relation with the caller (the events and challenges
    // lists hide them too). One block lookup.
    const hidden = eventRow || challengeRow ? await this.safety.hiddenFromViewer(user.id) : null;
    const visibleTo = (authorId: string | null | undefined) =>
      !hidden || !authorId || !hidden.has(authorId);
    const event = eventRow && visibleTo(eventRow.created_by_id) ? eventRow : null;
    const challenge = challengeRow && visibleTo(challengeRow.created_by_id) ? challengeRow : null;

    const cohortCard = cohort
      ? {
          id: cohort.id,
          name: cohort.name,
          member_count: (await membersNow(this.prisma, cohort)).length,
        }
      : null;

    const anyContent =
      cohortCard !== null || event !== null || pinnedPost !== null || challenge !== null;

    return CommunityTodayResponseSchema.parse({
      feature_flag_state: 'enabled',
      cohort: cohortCard,
      event: event
        ? {
            id: event.id,
            title: event.title,
            starts_at: event.starts_at.toISOString(),
            live_url: event.live_url ?? null,
          }
        : null,
      pinned_post: pinnedPost
        ? {
            id: pinnedPost.id,
            title: pinnedPost.title ?? '',
            author_user_id: pinnedPost.author_id,
          }
        : null,
      challenge:
        challenge && challenge.ends_at
          ? {
              id: challenge.id,
              title: challenge.title,
              ends_at: challenge.ends_at.toISOString(),
            }
          : null,
      empty_reason: anyContent ? null : 'no_today_content',
    });
  }

  // ── GET /community/workspaces/:id ─────────────────────────────────────────

  async getWorkspace(user: User, workspaceId: string): Promise<CommunityWorkspaceResponse> {
    const role = this.effectiveRole(user);
    const workspace = await this.repo.findWorkspaceById(workspaceId);
    if (!workspace) {
      throw new NotFoundException(WORKSPACE_NOT_FOUND);
    }

    const isOwner = workspace.coach_id === user.id && mayCoach(user.role);
    const isMember =
      role === 'owner' || (await this.repo.userHasMembershipInWorkspace(workspaceId, user.id));

    if (!isOwner && !isMember) {
      throw new ForbiddenException(FORBIDDEN_WORKSPACE);
    }

    // COMMUNITY-NAME-BE: whose community it is, but not to somebody in a block with the coach.
    const coach = await this.repo.findWorkspaceCoach(workspace.coach_id);
    const [shown] = await this.safety.filterBlocked(user.id, [coach], (c) => c?.id);

    return CommunityWorkspaceResponseSchema.parse({
      feature_flag_state: 'enabled',
      id: workspace.id,
      name: workspace.name,
      owner_coach_user_id: workspace.coach_id,
      dm_enabled_default: workspace.dm_enabled_default,
      created_at: workspace.created_at.toISOString(),
      access: isOwner ? 'owner' : 'member',
      named: workspace.name !== DEFAULT_WORKSPACE_NAME,
      coach: shown
        ? {
            id: shown.id,
            first_name: realNameOrEmpty(shown.name, null) ? memberName(shown.name, false) : null,
            photo_url: shown.profile?.avatar_url ?? null,
          }
        : null,
      ...(isOwner
        ? { suggested_name: suggestedWorkspaceName(coach?.coach_profile?.business_name) }
        : {}),
    });
  }

  // ── PATCH /community/workspaces/:id ───────────────────────────────────────

  /** COMMUNITY-NAME-BE: the community's own coach names it. Not a team member and not the platform owner. */
  async renameWorkspace(
    user: User,
    workspaceId: string,
    name: string,
  ): Promise<CommunityWorkspaceResponse & { crisis_flag?: true }> {
    const workspace = await this.repo.findWorkspaceById(workspaceId);
    if (!workspace) throw new NotFoundException(WORKSPACE_NOT_FOUND);
    if (workspace.coach_id !== user.id || !mayCoach(user.role))
      throw new ForbiddenException(NOT_WORKSPACE_COACH);
    if (workspace.archived_at) throw new ConflictException(WORKSPACE_ARCHIVED);
    const screen = this.safety.screenText(user.id, [workspaceId, null], [name]);
    if (!(await this.repo.renameWorkspace(workspaceId, name)))
      throw new ConflictException(WORKSPACE_ARCHIVED);
    this.safety.alertOfText(screen);
    return { ...(await this.getWorkspace(user, workspaceId)), ...crisisField(screen) };
  }

  // ── GET /community/cohorts ────────────────────────────────────────────────

  /** LEAVE-MUTE-BE (owner D2): a space the caller left drops out; with includeLeft every row carries left_at
   *  (null = in it), for "Spaces you left". */
  async getCohorts(user: User, includeLeft = false): Promise<CommunityCohortListWithLeft> {
    const role = this.effectiveRole(user);
    const readable = await this.repo.findCohortsForUser({
      userId: user.id,
      role: this.scopingRole(user),
    });
    const left = await leftSpaces(
      this.prisma,
      user.id,
      readable.map((c) => c.id),
    );
    const cohorts = includeLeft ? readable : readable.filter((c) => !left.has(c.id));
    // SC-BE2: each space's unread badge (one round trip for the list).
    const unread = await spaceUnreadCounts(
      this.prisma,
      user.id,
      cohorts.map((c) => c.id),
    );
    // COMMUNITY-LAYERS-BE: a row's section only when that section is in this same answer (else the top level).
    const listed = new Set(cohorts.map((c) => c.id));
    // COACH-LIST-PACKAGE-IDS-BE (#203-D73): getCohort's coachView on every row. The owner role lists every space;
    // the coach role lists only the spaces of the communities it coaches (findCohortsForUser), so both read each
    // row's package ids ([] when none). Everyone else reads null.
    const coachView = role === 'owner' || role === 'coach';

    const summaries = await Promise.all(
      cohorts.map(async (c) => ({
        id: c.id,
        workspace_id: c.workspace_id,
        name: c.name,
        is_default: await this.repo.isDefaultCohort(c),
        is_default_space: c.is_default_space, // COACH-SPACE-SETTINGS-BE: made at setup
        replies_enabled: c.replies_enabled, // COACH-SPACE-SETTINGS-BE: Replies in threads
        kind: c.kind,
        posting_policy: c.posting_policy,
        visibility: c.visibility,
        description: spacePurpose(c.description),
        member_count: (await membersNow(this.prisma, c)).length,
        my_role: role,
        unread_count: unread.get(c.id) ?? 0,
        parent_id: listedParent(listed, c.parent_id),
        sort_order: c.sort_order,
        package_ids: coachView ? (c.packages ?? []).map((l) => l.package_id) : null, // C6-ACCESS: coach only
        ...(includeLeft ? { left_at: left.get(c.id)?.toISOString() ?? null } : {}),
      })),
    );
    // LOCKED-SECTIONS-BE (Style 3, PICK #ALM-P4): a client's answer also names, in `locked`, the live spaces of her
    // coach's community she cannot open (CONTRACT 7422710243); `cohorts` above is unchanged. The coach's and the
    // platform owner's answers carry no `locked` key.
    const locked =
      this.scopingRole(user) === 'student'
        ? await lockedSpaces(this.prisma, user.id, listed)
        : null;

    return CommunityCohortListWithLeftSchema.parse({
      feature_flag_state: 'enabled',
      cohorts: summaries,
      ...(locked ? { locked } : {}),
    });
  }

  // ── GET /community/cohorts/:id ────────────────────────────────────────────

  async getCohort(user: User, cohortId: string): Promise<CommunityCohortResponse> {
    const role = this.effectiveRole(user);
    const cohort = await this.repo.findCohortById(cohortId);
    if (!cohort) {
      throw new NotFoundException(COHORT_NOT_FOUND);
    }

    const workspace = await this.repo.findWorkspaceById(cohort.workspace_id);
    const coachView = role === 'owner' || (workspace?.coach_id === user.id && mayCoach(user.role));
    const membership = await this.repo.findMembershipInCohort(cohortId, user.id);
    const canRead = coachView || (await this.repo.canEnterCohort(cohortId, user.id));

    if (!canRead) {
      throw new NotFoundException(COHORT_NOT_FOUND);
    }

    // CHAT-PIN-BE: the space's pin, filtered by its author as the first page of its messages filters it.
    const pin = await pinOf(this.prisma, cohort.id);
    const [pinned] = pin
      ? await this.safety.filterBlocked(user.id, [pin], pinAuthor, pinPlace)
      : [];

    return CommunityCohortResponseSchema.parse({
      feature_flag_state: 'enabled',
      id: cohort.id,
      workspace_id: cohort.workspace_id,
      name: cohort.name,
      is_default: await this.repo.isDefaultCohort(cohort),
      is_default_space: cohort.is_default_space, // COACH-SPACE-SETTINGS-BE: made at setup
      replies_enabled: cohort.replies_enabled, // COACH-SPACE-SETTINGS-BE: Replies in threads
      kind: cohort.kind,
      posting_policy: cohort.posting_policy,
      visibility: cohort.visibility,
      description: spacePurpose(cohort.description),
      package_ids: coachView ? cohort.packages.map((l) => l.package_id) : null, // C6-ACCESS: coach only
      member_count: (await membersNow(this.prisma, cohort)).length,
      pinned: pinView(pinned),
      created_at: cohort.created_at.toISOString(),
      my_membership:
        membership && membership.status === 'active'
          ? {
              id: membership.id,
              notify_level: this.normalizeNotifyLevel(membership.notify_level),
              last_read_message_at: membership.last_read_message_at?.toISOString() ?? null,
              joined_at: (membership.joined_at ?? membership.created_at).toISOString(),
            }
          : null,
    });
  }

  // ── Legacy endpoints (preserved from v0; see community.controller.ts) ──────

  async getLeaderboard(userId: string, period: 'week' | 'month' = 'week') {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    const coachId = user?.role === 'coach' ? user.id : user?.coach_id;
    if (!coachId) return [];

    // B-AUTHZ-3: a client removed (or banned) from the coach's community no
    // longer sees teammates' rows; they keep their own (same rule as wins).
    let viewerRemoved = false;
    let workspaceId: string | null = null;
    if (user?.role === 'student') {
      workspaceId = await winModerationWorkspaceId(this.prisma, coachId);
      viewerRemoved =
        workspaceId !== null &&
        (await removedFromWorkspace(this.prisma, workspaceId, [userId])).has(userId);
    }

    // Privacy: only clients who opted in to leaderboard sharing (default off)
    // appear, plus the caller's own row; deleted accounts never appear. Same
    // rule as /me/leaderboard (leaderboard.service.ts).
    const students = await this.prisma.user.findMany({
      where: viewerRemoved
        ? { id: userId, coach_id: coachId, role: 'student', deleted_at: null }
        : {
            coach_id: coachId,
            role: 'student',
            deleted_at: null,
            OR: [{ show_on_leaderboard: true }, { id: userId }],
          },
    });
    if (students.length === 0) return [];

    const start = new Date();
    if (period === 'week') start.setDate(start.getDate() - 7);
    else start.setMonth(start.getMonth() - 1);

    const grouped = await this.prisma.workoutSession.groupBy({
      by: ['user_id'],
      where: { user_id: { in: students.map((s) => s.id) }, date: { gte: start } },
      _count: { _all: true },
    });

    const countByUser = new Map<string, number>();
    for (const g of grouped) countByUser.set(g.user_id, g._count._all);

    // Two-way block: hide roster rows in a block relation with the caller.
    const visibleStudents = await this.safety.filterBlocked(userId, students, (s) => s.id);
    // Client privacy: members see first names, full names where #C6-NAMES-EVERYWHERE allows
    // (fullNamesFor; the coach view has no workspace here, so no query); the coach sees full names.
    const isCoachView = user?.role === 'coach';
    const named = visibleStudents.map((s) => [null, s.id] as const);
    const full = await fullNamesFor(this.prisma, userId, workspaceId, named);
    const leaderboard = visibleStudents.map((s) => ({
      user_id: s.id,
      name: isCoachView ? s.name : memberName(s.name, full(null, s.id)),
      workouts_completed: countByUser.get(s.id) ?? 0,
    }));

    return leaderboard.sort((a, b) => b.workouts_completed - a.workouts_completed);
  }

  /**
   * GET /community/feed — the last 30 member wins the caller may see (see
   * community-wins.policy.ts): the coach's circle when the coach runs a
   * moderated community workspace, otherwise the caller's own wins only.
   * Never another tenant's wins. Hidden wins, wins by members removed from
   * the workspace, and wins by anyone in a block relation with the caller
   * (either direction) are dropped. Other members appear by first name, by
   * full name where #C6-NAMES-EVERYWHERE allows (fullNamesFor).
   */
  async getFeed(userId: string): Promise<CommunityWinView[]> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, coach_id: true },
    });
    if (!user) return [];
    const coachId = user.role === 'coach' ? user.id : user.coach_id;
    const workspaceId = await winModerationWorkspaceId(this.prisma, coachId);
    // B-610-2: a member banned (or removed) from the coach's community no
    // longer sees teammates' wins; they keep seeing their own.
    const viewerRemoved =
      workspaceId !== null &&
      (await removedFromWorkspace(this.prisma, workspaceId, [userId])).has(userId);
    // C6-WINS-MOVE (history follows the client): the viewer's own wins, whoever
    // coached them, and the circle's wins by people the coach still coaches
    // (the RLS teammate rule): a moved client's wins leave the old circle.
    const where =
      workspaceId && coachId && !viewerRemoved
        ? {
            hidden_at: null,
            OR: [
              { user_id: userId },
              { coach_id: coachId, OR: [{ user_id: coachId }, { user: { coach_id: coachId } }] },
            ],
          }
        : { user_id: userId, hidden_at: null };

    const wins = await this.prisma.communityWin.findMany({
      where,
      orderBy: { created_at: 'desc' },
      take: 30,
      select: WIN_SELECT,
    });

    let visible = wins;
    if (workspaceId) {
      const others = [...new Set(wins.map((w) => w.user_id))].filter((id) => id !== userId);
      const removed = await removedFromWorkspace(this.prisma, workspaceId, others);
      if (removed.size > 0) visible = visible.filter((w) => !removed.has(w.user_id));
    }
    // Two-way block: hide wins by anyone in a block relation with the caller.
    visible = await this.safety.filterBlocked(userId, visible, (w) => w.user_id);
    const named = visible.map((w) => [null, w.user_id] as const);
    const full = await fullNamesFor(this.prisma, userId, workspaceId, named);
    return visible.map((w) => winView(w, userId, full(null, w.user_id)));
  }

  /**
   * POST /community/wins — share a win with the coach's circle. The content
   * filter runs before the write (422 community.content.rejected, nothing
   * stored). A member removed from the coach's community cannot post (403
   * community.win.removed_member). Visibility is always the circle.
   */
  async postWin(
    userId: string,
    data: { title: string; description: string; visibility?: 'circle' | 'public' },
  ): Promise<CommunityWinView & { crisis_flag?: true }> {
    const screen = this.safety.screenText(userId, null, [data.title, data.description]);
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { coach_id: true, role: true, id: true },
    });
    const coachId = user?.role === 'coach' ? user.id : (user?.coach_id ?? null);
    const workspaceId = await winModerationWorkspaceId(this.prisma, coachId);
    if (workspaceId && (await removedFromWorkspace(this.prisma, workspaceId, [userId])).size > 0) {
      throw new ForbiddenException(WIN_POSTING_REMOVED);
    }

    const win = await this.prisma.communityWin.create({
      data: {
        user_id: userId,
        coach_id: coachId,
        title: data.title,
        description: data.description,
        // No cross-tenant public feed: every win is shared with the circle.
        visibility: 'circle',
      },
      select: WIN_SELECT,
    });
    this.safety.alertOfText(screen);
    const full = await fullNamesFor(this.prisma, userId, workspaceId, [[null, userId]]);
    return { ...winView(win, userId, full(null, userId)), ...crisisField(screen) };
  }

  /**
   * DELETE /community/wins/:id — the author deletes their own win (hard
   * delete; it is their content). Anyone else, or a missing id, gets the same
   * 404 so ids cannot be probed. Open reports on it show as "Removed".
   */
  async deleteWin(userId: string, winId: string): Promise<{ id: string; deleted: true }> {
    const win = await this.prisma.communityWin.findUnique({
      where: { id: winId },
      select: { id: true, user_id: true },
    });
    if (!win || win.user_id !== userId) throw new NotFoundException(WIN_NOT_FOUND);
    await this.prisma.communityWin.deleteMany({ where: { id: winId, user_id: userId } });
    return { id: winId, deleted: true };
  }
}

const WIN_SELECT = {
  id: true,
  user_id: true,
  title: true,
  description: true,
  created_at: true,
  user: { select: { name: true } },
} as const;

interface WinRow {
  id: string;
  user_id: string;
  title: string;
  description: string;
  created_at: Date;
  user: { name: string | null } | null;
}

/**
 * One member win as the app renders it. `displayName` / `action` /
 * `createdAt` are the legacy keys older app builds read; new builds use the
 * snake_case keys.
 */
export interface CommunityWinView {
  id: string;
  user_id: string;
  display_name: string;
  title: string;
  description: string;
  created_at: string;
  is_mine: boolean;
  displayName: string;
  action: string;
  createdAt: string;
}

function winView(w: WinRow, viewerId: string, fullName: boolean): CommunityWinView {
  // Client privacy: first names, full names where #C6-NAMES-EVERYWHERE allows (fullNamesFor).
  const name = memberName(w.user?.name, fullName);
  const created = w.created_at.toISOString();
  return {
    id: w.id,
    user_id: w.user_id,
    display_name: name,
    title: w.title,
    description: w.description,
    created_at: created,
    is_mine: w.user_id === viewerId,
    displayName: name,
    action: w.title,
    createdAt: created,
  };
}
