import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PrismaService } from '../../prisma.service';
import type { CreateAlertInput } from '../../coach/coach-alerts.service';
import {
  SAFETY_ALERT_PUSH_BODY,
  SPACE_SAFETY_ALERT_PUSH_BODY,
} from '../../notifications/push/lock-screen-copy';
import { describeFailure } from '../../observability/log-pii';
import { COACH_ALERTS_SERVICE } from '../../ptm/ptm-recompute.service';
import { classifySafety } from '../../roman/guardrails/safety-router';
import { checkCommunityText } from './community-content-filter';
import { MEMBER_NAME_FALLBACK, memberFirstName } from '../member-display-name';
import { SUPPORT_EMAIL } from '../../public-pages/trust-pages.html';
import { winModerationWorkspaceId } from '../community-wins.policy';
import { type RowPlace, rowsByAuthorsWhoStay } from '../community-space-access';
import { type CommunitySafetyType, leadersOf } from '../space-safety-alerts';
import { clientsAmong } from '../community-public-row';
import { boardName } from '../../leaderboard/board-name';
import { personOfBoardRow } from '../../leaderboard/board-row-key';
import { type BoardRow, blockAsListed, liftBlock, placeBlock } from '../../messaging/user-block';
import {
  COMMUNITY_MODERATION_NOTICE_KIND,
  type ModerationNoticeView,
  noticeView,
} from './community-moderation-notices';

export const CONTENT_REJECTED = {
  error: 'content_rejected',
  code: 'community.content.rejected',
  message:
    'This message was not posted because it appears to contain abusive or explicit language. Please rephrase it.',
} as const;

/**
 * COMMUNITY_CRISIS_CHECK_ENABLED: unset = on; only the exact string "false"
 * turns the crisis check off (no field, no alert, today's word list).
 */
export function communityCrisisCheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.COMMUNITY_CRISIS_CHECK_ENABLED !== 'false';
}

type TextFields = ReadonlyArray<string | null | undefined>;

/**
 * What screenText found for one write, and who wrote it where (`place` null: a
 * win, which has none). `flag`: the text as it will be stored matched, so the
 * poster's answer carries crisis_flag. `alert`: the people who lead that place
 * are told (an edit whose text before it matched was told once already).
 */
export interface CrisisScreen {
  posterId: string;
  place: RowPlace | null;
  flag: boolean;
  alert: boolean;
}

/** The poster's own answer: `{ crisis_flag: true }` on a match, otherwise nothing at all. */
export function crisisField(screen: CrisisScreen): { crisis_flag?: true } {
  return screen.flag ? { crisis_flag: true } : {};
}

/**
 * CoachAlertsService, asked for by its token (PtmModule, global). Not by its
 * class: that file loads the push worker, which loads this file again
 * (space-push-still-due.ts), and in such a circle the app does not start.
 */
interface AlertWriter {
  createAlert(input: CreateAlertInput): Promise<unknown>;
}

/** The photo check's two refusals (community-photo-check.ts); its 503 is not a refusal. */
const PHOTO_REFUSAL_CODES: ReadonlySet<string> = new Set([
  'PHOTO_NOT_ALLOWED',
  'CAPTION_NOT_ALLOWED',
]);

/**
 * Roman's crisis check over each field alone. Only the two classes that get
 * the 911 / 988 line count; `short_circuit` is also true for urgent_symptoms.
 * `matched` is never read: no log, row or answer holds what fired.
 */
function crisisIn(fields: TextFields): boolean {
  return fields.some((field) => {
    if (!field) return false;
    const found = classifySafety(field, '', 'post').class;
    return found === 'emergency' || found === 'self_harm';
  });
}

/**
 * DM refusal for the person who placed the block: they know, so they get the
 * way back (owner rule 13:34: what happened + what to do next).
 */
export const DM_BLOCKED_BY_YOU = {
  error: 'forbidden',
  code: 'community.dm.blocked_by_you',
  message: 'You blocked this member. To message them again, unblock them in Community safety.',
} as const;

/**
 * #169-5 CLOSED-LINE (owner): in a one-to-one conversation the person who WAS
 * blocked is told, so the phone shows "{N} has blocked you" (BAM-2b). Nobody
 * else learns of the block: spaces, search and notifications are unchanged.
 */
export const DM_BLOCKED_BY_THEM = {
  error: 'forbidden',
  code: 'community.dm.blocked_by_them',
} as const;

/**
 * DM refusal when a member is not there (left, banned, never joined). Kept
 * identical to CommunityDmsService's not-found body.
 */
export const DM_UNAVAILABLE = {
  error: 'not_found',
  code: 'community.dm.not_found',
  message:
    'This conversation is not available. The member may have left the community. Refresh and try again.',
} as const;

/**
 * Block route refusals: stable machine `code` plus a human `message` the app
 * can show as-is (owner rule 13:34: every failure says what happened and what
 * to do next).
 */
export const BLOCK_SELF = {
  error: 'bad_request',
  code: 'community.block.self',
  message: 'You cannot block yourself.',
} as const;

export const BLOCK_NOT_FOUND = {
  error: 'not_found',
  code: 'community.block.not_found',
  message:
    'This member could not be found in your community. They may have left. Refresh and try again.',
} as const;

export const BLOCK_WORKSPACE_COACH = {
  error: 'forbidden',
  code: 'community.block.workspace_coach',
  message:
    'You cannot block your coach. You can report a message or post, or email the safety contact in Community safety.',
} as const;

export const NOTICE_NOT_FOUND = {
  error: 'not_found',
  code: 'community.notice.not_found',
  message: 'This notice could not be found. Refresh Community safety to see your notices.',
} as const;

/** Report reasons offered by the app (stored verbatim in the moderation row). */
export const COMMUNITY_REPORT_REASONS = [
  { code: 'harassment', label: 'Harassment or bullying' },
  { code: 'hate', label: 'Hate speech or discrimination' },
  { code: 'sexual', label: 'Sexual or explicit content' },
  { code: 'violence', label: 'Threats or violence' },
  { code: 'self_harm', label: 'Self-harm or suicide' },
  { code: 'spam', label: 'Spam or scams' },
  { code: 'misinformation', label: 'Harmful health misinformation' },
  { code: 'other', label: 'Something else' },
] as const;

/**
 * The community safety contact shown to members is the one support address
 * (OR-109-1): SUPPORT_EMAIL from src/public-pages/trust-pages.html.ts, the
 * repo's single support constant. No separate env override, so the app,
 * the public pages and the safety screen can never disagree.
 */
export const COMMUNITY_SAFETY_EMAIL: string = SUPPORT_EMAIL;

/**
 * Community guidelines shown in Community > Community safety. Owner-approved
 * copy (2026-10-01 09:07 PDT, launch copy section 2); change only with a new
 * owner approval. Pinned by test/community/safety/community-safety-copy.spec.ts.
 */
export const COMMUNITY_GUIDELINES: readonly string[] = [
  'Be respectful. No harassment, bullying, hate speech or threats.',
  'No sexual or explicit content.',
  'No spam, advertising or scams.',
  'Share training experience, not medical advice. This is a personal-training community.',
  "Keep private things private. Do not share anyone else's personal or health information.",
  'Report anything that breaks these rules. Reports go to your coach and to the team.',
  'This space is not for emergencies. If you are in danger, call 911. If you are struggling emotionally, call or text 988.',
];

/**
 * Public 24-hour moderation commitment (owner-approved 2026-10-01 09:07 PDT,
 * launch copy section 4; block sentence owner-approved 2026-10-23 10:57 PDT,
 * A6.0-170, 137-2 row RC-BLOCK on b#1145). Pinned by
 * community-safety-copy.spec.ts.
 */
export const COMMUNITY_RESPONSE_COMMITMENT =
  'Reports are reviewed within 24 hours, every day, by your coach and The Growth Project team. Content that breaks these guidelines is removed, and people who break them repeatedly lose access. If you block someone, they can no longer see your posts or message you. In a direct message they see that you blocked them; nobody else is told.';

/**
 * A DM row (dm_key set) is only addressable by its two participants. Used by
 * every path that resolves a CommunityMessage by id outside the DM routes
 * (reactions, reports), so a third member cannot react to or pull someone
 * else's DM into the moderation queue by id. Same 404 body as "not found".
 */
export function assertDmParticipantIfDm(
  message: { dm_key: string | null; sender_id: string; recipient_user_id: string | null },
  viewerId: string,
  notFoundBody: object,
): void {
  if (message.dm_key === null) return;
  if (viewerId === message.sender_id || viewerId === message.recipient_user_id) return;
  throw new NotFoundException(notFoundBody);
}

/**
 * Community safety primitives (Apple 1.2): user blocking across every
 * community surface, the pre-publication content filter, and the published
 * contact path.
 *
 * Blocks reuse the existing `UserBlock` table (one block list per user, the
 * same list coach-client messaging already honours), so blocking someone in
 * the community also stops them messaging you there. A block is TWO-WAY on
 * every member-facing community read surface: the blocker no longer sees
 * anything the blocked user authored (posts, comments and replies, cohort
 * messages, DMs, challenge comments, voice notes, roster and leaderboard rows,
 * wins, search results, reaction counts, and coach-authored lessons, events
 * and challenges), AND the blocked user no longer sees the blocker's. Single
 * reads by id answer 404 (same body as "does not exist"), and every
 * interaction that targets the other side (reply, react, RSVP, join, DM) is
 * refused the same way, so no push can cross a block. Unblocking restores
 * both directions at once (one row). Nobody else learns of a block. In a
 * one-to-one DM the two people are told (#169-5 CLOSED-LINE): the blocker gets
 * 403 community.dm.blocked_by_you and the blocked person 403
 * community.dm.blocked_by_them, while the thread leaves both DM lists (owner
 * 10-23 "Dissapear"). Coach/owner moderation surfaces (queue, flagged list,
 * coach inbox, AI triage, the coach roster view) stay complete so reports can
 * be actioned. COMMUNITY_RESPONSE_COMMITMENT says the same (owner-approved
 * 2026-10-23 10:57 PDT).
 */
@Injectable()
export class CommunitySafetyService {
  private readonly logger = new Logger(CommunitySafetyService.name);

  constructor(
    private readonly prisma: PrismaService,
    // Finds CoachAlertsService without importing CoachModule into the six
    // modules that provide this service.
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  // ── Content filter and crisis check ──────────────────────────────────────

  /**
   * Every community text write comes through here, so no surface can have
   * one check without the other (#200-S1 op 1). The word list runs over
   * `fields` exactly as it always has: 422, nothing stored. The crisis check
   * runs over the text as it will be stored, each field alone. A refused
   * text that matched keeps its 422, with crisis_flag beside CONTENT_REJECTED's
   * keys, and the alert goes now, as nothing is written afterwards. A text
   * that passes is answered with the screen; the caller spreads crisisField
   * on its own answer and calls alertOfText right after its write (and its
   * replayed return), before any later step that can throw. A direct message
   * is not screened: it asks the word list alone (CommunityDmsService.send).
   *
   * `edit`: the post or message as it will be stored and as it is now. An edit
   * alerts only when the text before it did not match.
   */
  screenText(
    posterId: string,
    place: RowPlace | null,
    fields: TextFields,
    edit?: { asStored: TextFields; before: TextFields },
  ): CrisisScreen {
    const on = communityCrisisCheckEnabled();
    const flag = on && crisisIn(edit?.asStored ?? fields);
    const alert = flag && !(edit && crisisIn(edit.before));
    const screen: CrisisScreen = { posterId, place, flag, alert };
    if (!checkCommunityText(...fields).allowed) {
      this.alertOfText(screen);
      throw new UnprocessableEntityException(
        flag ? { ...CONTENT_REJECTED, crisis_flag: true } : CONTENT_REJECTED,
      );
    }
    return screen;
  }

  /**
   * Case F for a photo: the photo check's refusal of a matching caption keeps
   * its own 422 body (and its own alert, which counts for this send: the text
   * alerts only if the photo did not), with crisis_flag beside it. Anything
   * else (the check is unavailable, no match) is left exactly as it was thrown.
   */
  async crisisOnPhotoRefusal<T>(screen: CrisisScreen, check: () => Promise<T>): Promise<T> {
    try {
      return await check();
    } catch (err) {
      const body =
        err instanceof UnprocessableEntityException
          ? (err.getResponse() as Record<string, unknown>)
          : null;
      if (!screen.flag || !body || !PHOTO_REFUSAL_CODES.has(String(body.code))) throw err;
      this.alertOfText(screen);
      throw new UnprocessableEntityException({ ...body, crisis_flag: true });
    }
  }

  /** The alert of a text that matched. No write waits for it, and none fails with it. */
  alertOfText(screen: CrisisScreen): void {
    if (screen.alert) void this.alertLeaders('community_text_safety', screen);
  }

  /**
   * One critical alert about a client's photo or text (#172-5 op 2, owner rule
   * D, #DYN-E66) for each person who leads the place (leadersOf) and for the
   * client's own coach; who is both gets the leader's copy. Never for the
   * writer, nor for a leader in a block with them either way (their own coach
   * is told in a block too). The text of anyone but a client alerts nobody. A
   * row holds the fixed line and the place: no word of the text, no photo and
   * not which danger. The text's alert is once in 24 hours for each reader and
   * writer (CoachAlertsService.createAlert). Never throws: what failed is one
   * line by code. True when somebody was told.
   */
  async alertLeaders(
    kind: CommunitySafetyType,
    { posterId, place }: Pick<CrisisScreen, 'posterId' | 'place'>,
  ): Promise<boolean> {
    let told = false;
    let failure: unknown;
    const attempt = (step: () => Promise<void>) => step().catch((err) => void (failure = err));
    await attempt(async () => {
      const alerts = this.moduleRef?.get<AlertWriter>(COACH_ALERTS_SERVICE, { strict: false });
      const writer = await this.prisma.user.findUnique({
        where: { id: posterId },
        select: { role: true, coach_id: true },
      });
      if (!alerts || writer?.role !== 'student') return;
      const copies = new Map<string, Record<string, string> | undefined>();
      if (writer.coach_id) copies.set(writer.coach_id, undefined);
      await attempt(async () => {
        const community =
          place?.[0] ?? (await winModerationWorkspaceId(this.prisma, writer.coach_id));
        if (!community) return;
        const spaceId = place?.[1] ?? null;
        const [leaders, hidden] = await Promise.all([
          leadersOf(this.prisma, [community, spaceId]),
          this.hiddenFromViewer(posterId),
        ]);
        for (const id of leaders) {
          if (!hidden.has(id))
            copies.set(id, spaceId ? { space_id: spaceId } : { community_id: community });
        }
      });
      copies.delete(posterId);
      for (const [coachId, payload] of copies) {
        await attempt(async () => {
          await alerts.createAlert({
            coachId,
            clientId: posterId,
            alertType: kind,
            severity: 'critical',
            message: payload ? SPACE_SAFETY_ALERT_PUSH_BODY : SAFETY_ALERT_PUSH_BODY[kind],
            payload,
          });
          told = true;
        });
      }
    });
    if (failure)
      this.logger.warn(`community.safety_alert outcome=failed ${describeFailure(failure)}`);
    return told;
  }

  // ── Blocks ───────────────────────────────────────────────────────────────

  /** True when either user has blocked the other. */
  async isBlockedEitherWay(a: string, b: string): Promise<boolean> {
    const row = await this.prisma.userBlock.findFirst({
      where: {
        OR: [
          { blocker_id: a, blocked_id: b },
          { blocker_id: b, blocked_id: a },
        ],
      },
      select: { id: true },
    });
    return row !== null;
  }

  /**
   * Ids hidden from the viewer in BOTH directions: users the viewer blocked
   * and users who blocked the viewer. One query over both columns.
   */
  async hiddenFromViewer(viewerId: string): Promise<Set<string>> {
    const rows = await this.prisma.userBlock.findMany({
      where: { OR: [{ blocker_id: viewerId }, { blocked_id: viewerId }] },
      select: { blocker_id: true, blocked_id: true },
    });
    const hidden = new Set<string>();
    for (const r of rows) {
      if (r.blocker_id === viewerId) hidden.add(r.blocked_id);
      else if (r.blocked_id === viewerId) hidden.add(r.blocker_id);
    }
    hidden.delete(viewerId);
    return hidden;
  }

  /**
   * Drop rows authored by anyone in a block relation with the viewer, in
   * either direction (the viewer blocked them, or they blocked the viewer).
   * C6-WINS-MOVE: given the row's place, also drop rows whose author left the
   * community they were written in, or (#168-4) is banned from it (rowsByAuthorsWhoStay).
   */
  async filterBlocked<T>(
    viewerId: string,
    rows: T[],
    authorOf: (row: T) => string | null | undefined,
    placeOf?: (row: T) => RowPlace,
  ): Promise<T[]> {
    if (rows.length === 0) return rows;
    const kept = placeOf
      ? await rowsByAuthorsWhoStay(this.prisma, viewerId, rows, authorOf, placeOf)
      : rows;
    const hidden = await this.hiddenFromViewer(viewerId);
    if (hidden.size === 0) return kept;
    return kept.filter((r) => {
      const author = authorOf(r);
      return !author || !hidden.has(author);
    });
  }

  /**
   * Single-item reads: 404 (same body as "does not exist") when the viewer
   * and the author are in a block relation either way, so a direct link or
   * id cannot be used to read around the list filter. C6-WINS-MOVE: given the
   * row's place, the same 404 when its author left that community.
   */
  async assertVisibleTo(
    viewerId: string,
    authorId: string | null | undefined,
    notFoundBody: object,
    place?: RowPlace,
  ): Promise<void> {
    if (!authorId || authorId === viewerId) return;
    const left = async (p: RowPlace) =>
      (
        await rowsByAuthorsWhoStay(
          this.prisma,
          viewerId,
          [p],
          () => authorId,
          (r) => r,
        )
      ).length === 0;
    if ((await this.isBlockedEitherWay(viewerId, authorId)) || (place && (await left(place)))) {
      throw new NotFoundException(notFoundBody);
    }
  }

  /**
   * A block in either direction closes the DM (open, read, send). The blocker
   * gets 403 community.dm.blocked_by_you with the unblock step; the blocked
   * person gets 403 community.dm.blocked_by_them (#169-5 CLOSED-LINE).
   */
  async assertDmAllowed(senderId: string, recipientId: string): Promise<void> {
    const rows = await this.prisma.userBlock.findMany({
      where: {
        OR: [
          { blocker_id: senderId, blocked_id: recipientId },
          { blocker_id: recipientId, blocked_id: senderId },
        ],
      },
      select: { blocker_id: true, blocked_id: true },
    });
    if (rows.length === 0) return;
    if (rows.some((r) => r.blocker_id === senderId && r.blocked_id === recipientId)) {
      throw new ForbiddenException(DM_BLOCKED_BY_YOU);
    }
    throw new ForbiddenException(DM_BLOCKED_BY_THEM);
  }

  /**
   * Block a user the caller shares a community workspace with. A current
   * client cannot block their own coach in the coach's community (the coach
   * runs the space and its moderation; they report the coach to the platform
   * contact instead), and neither can a member who is not a student. A former
   * client can (owner 203-D51 op 1): a student whose coach is no longer the
   * target, the relation of app.community_dm_former_client (20270502011600
   * migration.sql:71-72), read here as not clientOf (community-public-row.ts),
   * so the block closes the DM thread they kept with that coach both ways.
   *
   * `askedId` is a user id, or the caller's own key of a row of the board
   * (LEADERBOARD-PRIVATE-BE); the answer names the one that was sent. By a key
   * the block keeps the name the row shows; a person who stopped sharing since
   * the page was read has no row, so "Member".
   */
  async block(
    viewer: { id: string },
    askedId: string,
  ): Promise<{ blocked_user_id: string; blocked: true }> {
    if (viewer.id === askedId) {
      throw new BadRequestException(BLOCK_SELF);
    }
    const byId = (id: string) =>
      this.prisma.user.findUnique({
        where: { id },
        select: {
          id: true,
          deleted_at: true,
          name: true,
          show_on_leaderboard: true,
          leaderboard_display_name: true,
        },
      });
    let row: BoardRow | undefined;
    let target = await byId(askedId);
    if (!target) {
      const personId = await personOfBoardRow(this.prisma, viewer.id, askedId);
      target = personId ? await byId(personId) : null;
      row = target
        ? {
            key: askedId.toLowerCase(),
            name: target.show_on_leaderboard ? boardName(target) : MEMBER_NAME_FALLBACK,
          }
        : undefined;
    }
    if (!target || target.deleted_at) {
      throw new NotFoundException(BLOCK_NOT_FOUND);
    }
    const targetUserId = target.id;
    if (
      !(await this.sharesWorkspace(viewer.id, targetUserId)) &&
      !(await this.sharesWinsCircle(viewer.id, targetUserId))
    ) {
      throw new NotFoundException(BLOCK_NOT_FOUND);
    }
    const coachesViewer = await this.prisma.communityWorkspace.findFirst({
      where: {
        coach_id: targetUserId,
        memberships: { some: { user_id: viewer.id } },
      },
      select: { id: true },
    });
    if (coachesViewer) {
      const [caller, current] = await Promise.all([
        this.prisma.user.findUnique({ where: { id: viewer.id }, select: { role: true } }),
        clientsAmong(this.prisma, targetUserId, [viewer.id]),
      ]);
      if (caller?.role !== 'student' || current.has(viewer.id)) {
        throw new ForbiddenException(BLOCK_WORKSPACE_COACH);
      }
    }
    await placeBlock(this.prisma, viewer.id, targetUserId, row);
    return { blocked_user_id: askedId, blocked: true };
  }

  /** `askedId` as in block(). */
  async unblock(
    viewer: { id: string },
    askedId: string,
  ): Promise<{ blocked_user_id: string; blocked: false }> {
    await liftBlock(this.prisma, viewer.id, askedId);
    return { blocked_user_id: askedId, blocked: false };
  }

  async listBlocks(viewer: { id: string }): Promise<{
    blocks: Array<{ user_id: string; name: string; blocked_at: string }>;
  }> {
    const rows = await this.prisma.userBlock.findMany({
      where: { blocker_id: viewer.id },
      orderBy: { created_at: 'desc' },
      select: {
        blocked_id: true,
        board_key: true,
        board_name: true,
        created_at: true,
        blocked: { select: { name: true } },
      },
    });
    return {
      blocks: rows.map((r) => {
        // Client privacy: other members see first names only.
        const { id, name } = blockAsListed(r, memberFirstName(r.blocked?.name));
        return { user_id: id, name, blocked_at: r.created_at.toISOString() };
      }),
    };
  }

  /**
   * B-610-1: true when the target's wins can appear in the viewer's wins
   * feed (or the other way round): both are clients of the same coach, that
   * coach runs a community workspace (the wins audience). Wins are shown without any cohort membership, so this is
   * what lets a never-joined member block a teammate they can see.
   */
  private async sharesWinsCircle(a: string, b: string): Promise<boolean> {
    const users = await this.prisma.user.findMany({
      where: { id: { in: [a, b] } },
      select: { id: true, role: true, coach_id: true, deleted_at: true },
    });
    const ua = users.find((u) => u.id === a);
    const ub = users.find((u) => u.id === b);
    if (!ua || !ub || ua.deleted_at || ub.deleted_at) return false;
    if (ua.role !== 'student' || ub.role !== 'student') return false;
    if (!ua.coach_id || ua.coach_id !== ub.coach_id) return false;
    // Blocking only ever reduces contact, so a ban on either side does not
    // take this safety control away.
    return (await winModerationWorkspaceId(this.prisma, ua.coach_id)) !== null;
  }

  // ── Moderation notices (B-610-4) ─────────────────────────────────────────

  /** The caller's own moderation notices, newest first (always readable). */
  async listNotices(viewer: { id: string }): Promise<{
    notices: ModerationNoticeView[];
    unread_count: number;
  }> {
    const rows = await this.prisma.notification.findMany({
      where: { user_id: viewer.id, kind: COMMUNITY_MODERATION_NOTICE_KIND },
      orderBy: { created_at: 'desc' },
      take: 20,
      select: { id: true, payload: true, created_at: true, read_at: true },
    });
    const notices = rows
      .map((r) => noticeView(r))
      .filter((n): n is ModerationNoticeView => n !== null);
    return { notices, unread_count: notices.filter((n) => !n.read).length };
  }

  /** Mark one of the caller's notices read. Someone else's id is a 404. */
  async markNoticeRead(
    viewer: { id: string },
    noticeId: string,
  ): Promise<{ id: string; read: true }> {
    const res = await this.prisma.notification.updateMany({
      where: { id: noticeId, user_id: viewer.id, kind: COMMUNITY_MODERATION_NOTICE_KIND },
      data: { read_at: new Date() },
    });
    if (res.count === 0) throw new NotFoundException(NOTICE_NOT_FOUND);
    return { id: noticeId, read: true };
  }

  /** True when both users hold (or own) a membership in a common workspace. */
  private async sharesWorkspace(a: string, b: string): Promise<boolean> {
    const workspacesOf = async (userId: string): Promise<Set<string>> => {
      const [memberships, owned] = await Promise.all([
        this.prisma.communityMembership.findMany({
          where: { user_id: userId },
          select: { workspace_id: true },
        }),
        this.prisma.communityWorkspace.findMany({
          where: { coach_id: userId },
          select: { id: true },
        }),
      ]);
      return new Set([...memberships.map((m) => m.workspace_id), ...owned.map((w) => w.id)]);
    };
    const [wa, wb] = await Promise.all([workspacesOf(a), workspacesOf(b)]);
    for (const w of wa) if (wb.has(w)) return true;
    return false;
  }

  // ── Published contact path ───────────────────────────────────────────────

  safetyInfo(): {
    contact_email: string;
    report_reasons: typeof COMMUNITY_REPORT_REASONS;
    guidelines: string[];
    response_commitment: string;
  } {
    return {
      contact_email: COMMUNITY_SAFETY_EMAIL,
      report_reasons: COMMUNITY_REPORT_REASONS,
      guidelines: [...COMMUNITY_GUIDELINES],
      response_commitment: COMMUNITY_RESPONSE_COMMITMENT,
    };
  }
}
