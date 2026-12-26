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
import { NotificationKind } from '../../notifications/notification-kind';
import { NotificationsService } from '../../notifications/notifications.service';
import {
  COMMUNITY_CRISIS_ALERT_KEY,
  COMMUNITY_CRISIS_ALERT_TITLE,
  SAFETY_ALERT_INBOX_BODY,
  SAFETY_ALERT_PUSH_BODY,
} from '../../notifications/push/lock-screen-copy';
import { COMMUNITY_CRISIS_STAFF_ALERT_ON } from '../../notifications/push/community-crisis-staff-alert';
import { describeFailure } from '../../observability/log-pii';
import { classifySafety } from '../../roman/guardrails/safety-router';
import { checkCommunityText } from './community-content-filter';
import { memberFirstName } from '../member-display-name';
import { SUPPORT_EMAIL } from '../../public-pages/trust-pages.html';
import { winModerationWorkspaceId } from '../community-wins.policy';
import { type RowPlace, rowsByAuthorsWhoStay } from '../community-space-access';
import { clientsAmong } from '../community-public-row';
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

/** The community write a crisis match came from (alert payload only). */
export type CrisisSurface =
  | 'space_chat'
  | 'space_chat_edit'
  | 'post'
  | 'post_edit'
  | 'post_comment'
  | 'dm'
  | 'challenge_comment'
  | 'win';

type TextFields = ReadonlyArray<string | null | undefined>;

/**
 * What screenText found for one write. `flag`: the text as it will be stored
 * matched, so the poster's answer carries crisis_flag. `page`: staff are told
 * (a match on an edit whose text before it already matched was told once).
 */
export interface CrisisScreen {
  surface: CrisisSurface;
  posterId: string;
  flag: boolean;
  page: boolean;
}

/** The poster's own answer: `{ crisis_flag: true }` on a match, otherwise nothing at all. */
export function crisisField(screen: CrisisScreen): { crisis_flag?: true } {
  return screen.flag ? { crisis_flag: true } : {};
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
    const found = classifySafety(field).class;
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
    // Finds NotificationsService without importing NotificationsModule into
    // the six modules that provide this service (as alertCoachOfPhotoSafety
    // finds CoachAlertsService).
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  // ── Content filter and crisis check ──────────────────────────────────────

  /**
   * Every community text write comes through here, so no surface can have
   * one check without the other (#200-S1 op 1). The word list runs over
   * `fields` exactly as it always has: 422, nothing stored. The crisis check
   * runs over the text as it will be stored, each field alone. A refused
   * text that matched keeps its 422, with crisis_flag beside CONTENT_REJECTED's
   * keys, and staff are told now, as nothing is written afterwards. A text
   * that passes is answered with the screen; the caller spreads crisisField
   * on its own answer and calls alertStaff right after its write (and its
   * replayed return), before any later step that can throw.
   *
   * `edit`: the post or message as it will be stored and as it is now. An edit
   * pages staff only when the text before it did not match.
   */
  screenText(
    surface: CrisisSurface,
    posterId: string,
    fields: TextFields,
    edit?: { asStored: TextFields; before: TextFields },
  ): CrisisScreen {
    const on = communityCrisisCheckEnabled();
    const flag = on && crisisIn(edit?.asStored ?? fields);
    const page = flag && !(edit && crisisIn(edit.before));
    const screen: CrisisScreen = { surface, posterId, flag, page };
    if (!checkCommunityText(...fields).allowed) {
      void this.alertStaff(screen, null);
      throw new UnprocessableEntityException(
        flag ? { ...CONTENT_REJECTED, crisis_flag: true } : CONTENT_REJECTED,
      );
    }
    return screen;
  }

  /**
   * Case F for a photo: the photo check's refusal of a matching caption keeps
   * its own 422 body (and its coach alert), with crisis_flag beside it and
   * staff told once. Anything else (the check is unavailable, no match) is
   * left exactly as it was thrown.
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
      void this.alertStaff(screen, null);
      throw new UnprocessableEntityException({ ...body, crisis_flag: true });
    }
  }

  /**
   * #200-S1 op 1: every TGP staff account (role owner, the one definition in
   * code) except the poster gets one inbox row and one push: the approved
   * generic line, ids only, no text, class or name. Never throws and is never
   * awaited by a write; a failure is one log line by closed code.
   *
   * #203-E21 ("Op 1: normal push"): the row carries `type` (the alert's key),
   * which the inbox rule lists it by (current-coach-inbox.ts), so the push's
   * tap to the notification center finds it. The push is a normal one: Mute
   * all stops it (push-preferences.ts) and quiet hours hold it, and its dedupe
   * key is the poster and the UTC day, so each staff account gets at most one
   * push per poster per day (a repeat is 'duplicate'). Every match still
   * writes its rows. A match that reached nobody (no row written and no push
   * queued, deferred or duplicate) is one warn line, by code and counts only.
   */
  async alertStaff(screen: CrisisScreen, rowId: string | null): Promise<void> {
    if (!COMMUNITY_CRISIS_STAFF_ALERT_ON || !screen.page) return;
    try {
      const notifications = this.moduleRef?.get(NotificationsService, { strict: false });
      if (!notifications) {
        this.logger.warn('community.crisis_alert outcome=no_service');
        return;
      }
      const staff = await this.prisma.user.findMany({
        where: {
          role: 'owner',
          deleted_at: null,
          deletion_scheduled_at: null,
          id: { not: screen.posterId },
        },
        select: { id: true },
      });
      if (staff.length === 0) {
        this.logger.warn('community.crisis_alert outcome=no_recipient');
        return;
      }
      const dedupeKey = `community_crisis:${screen.posterId}:${new Date().toISOString().slice(0, 10)}`;
      let failure: unknown;
      let reached = 0;
      for (const { id } of staff) {
        let got = false;
        try {
          const row = await notifications.createNotification({
            user_id: id,
            kind: NotificationKind.COACH_ALERT,
            body: SAFETY_ALERT_INBOX_BODY[COMMUNITY_CRISIS_ALERT_KEY],
            payload: {
              type: COMMUNITY_CRISIS_ALERT_KEY,
              title: COMMUNITY_CRISIS_ALERT_TITLE,
              severity: 'critical',
              surface: screen.surface,
              poster_id: screen.posterId,
              ...(rowId ? { row_id: rowId } : {}),
            },
            channel: 'inapp',
          });
          got = row !== null;
        } catch (err) {
          failure = err;
        }
        try {
          const push = await notifications.sendPush({
            user_id: id,
            kind: NotificationKind.COACH_ALERT,
            body: SAFETY_ALERT_PUSH_BODY[COMMUNITY_CRISIS_ALERT_KEY],
            // No alertId: there is no CoachAlert row for a tap to open; the tap opens the inbox that lists the row.
            context: { safetyAlert: COMMUNITY_CRISIS_ALERT_KEY },
            dedupe_key: dedupeKey,
          });
          got = got || push !== null;
        } catch (err) {
          failure = err;
        }
        if (got) reached += 1;
      }
      if (failure)
        this.logger.warn(`community.crisis_alert outcome=send_failed ${describeFailure(failure)}`);
      if (reached === 0)
        this.logger.warn(`community.crisis_alert outcome=none_delivered staff=${staff.length}`);
    } catch (err) {
      this.logger.warn(`community.crisis_alert outcome=failed ${describeFailure(err)}`);
    }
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
   */
  async block(
    viewer: { id: string },
    targetUserId: string,
  ): Promise<{ blocked_user_id: string; blocked: true }> {
    if (viewer.id === targetUserId) {
      throw new BadRequestException(BLOCK_SELF);
    }
    const target = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      select: { id: true, deleted_at: true },
    });
    if (!target || target.deleted_at) {
      throw new NotFoundException(BLOCK_NOT_FOUND);
    }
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
    await this.prisma.userBlock.upsert({
      where: {
        UserBlock_pair_key: { blocker_id: viewer.id, blocked_id: targetUserId },
      },
      update: {},
      create: { blocker_id: viewer.id, blocked_id: targetUserId },
    });
    return { blocked_user_id: targetUserId, blocked: true };
  }

  async unblock(
    viewer: { id: string },
    targetUserId: string,
  ): Promise<{ blocked_user_id: string; blocked: false }> {
    await this.prisma.userBlock.deleteMany({
      where: { blocker_id: viewer.id, blocked_id: targetUserId },
    });
    return { blocked_user_id: targetUserId, blocked: false };
  }

  async listBlocks(viewer: { id: string }): Promise<{
    blocks: Array<{ user_id: string; name: string; blocked_at: string }>;
  }> {
    const rows = await this.prisma.userBlock.findMany({
      where: { blocker_id: viewer.id },
      orderBy: { created_at: 'desc' },
      select: {
        blocked_id: true,
        created_at: true,
        blocked: { select: { name: true } },
      },
    });
    return {
      blocks: rows.map((r) => ({
        user_id: r.blocked_id,
        // Client privacy: other members see first names only.
        name: memberFirstName(r.blocked?.name),
        blocked_at: r.created_at.toISOString(),
      })),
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
