import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { JwksVerifierService } from '../../auth/jwks.service';
import { PrismaService } from '../../prisma.service';
import { mayCoach, membersNow } from '../community-space-access';
import { memberFirstName } from '../member-display-name';
import { INVITE_TOKEN_REGEX } from './community-public-invites.service';
import { ProfilePictureService } from '../../profile-picture/profile-picture.service';

/**
 * COMMUNITY-PUBLIC-PREVIEW-BE (203-D62, #203-E124): what a stranger sees from a public space link. Owner pick
 * #ALM-P5 = Style 1 "Channel" (#203-E139, "public link - style 1"): the space, the coach card and the coach's own
 * posts. No member field (a member's words, name, initial, photo or id) leaves the server for anyone who is
 * not a member, signed in or not: the posts are the community coach's own top-level messages, and the replies
 * and reactions under them are counts. The coach's own text (the posts, the space name and its description) is
 * sent exactly as the coach typed it, names included (#ALM-E80).
 * The post the coach pinned stands first (PIN-PUBLIC-BE), however old it is; the others follow, newest first.
 * The link opens a space by COMMUNITY-PUBLIC-SPACES-BE's one rule (takesLink and the join's own lookup): the link
 * row exists (a reset replaces it in place), the space is public, active, not archived and not a section, and its
 * community is not archived. Every other token finds nothing, and the callers answer that with one 404.
 */
export const PREVIEW_POSTS = 20;

export type PublicSpacePost = {
  id: string;
  title: string | null;
  text: string;
  created_at: string;
  pinned: boolean;
  reply_count: number;
  reactions: Record<string, number>;
};

export type PublicSpacePreview = {
  space: { name: string; description: string | null; member_count: number };
  coach: {
    first_name: string;
    business_name: string | null;
    role_line: string | null;
    photo_url: string | null;
    initial: string;
  };
  posts: PublicSpacePost[];
  has_older: boolean;
  viewer: { is_member: boolean; is_coach: boolean; first_name: string } | null;
};

type SpaceRow = {
  id: string;
  workspace_id: string;
  name: string;
  description: string | null;
  coach_id: string;
};

/** The only rows the link reads: the community coach's own top-level text posts in this space's chat, live. */
const coachPosts = (space: SpaceRow) =>
  ({
    cohort_id: space.id,
    scope: 'cohort',
    sender_id: space.coach_id,
    parent_message_id: null,
    plan_context_type: null,
    kind: 'text',
    deleted_at: null,
    visibility: 'active',
  }) satisfies Prisma.CommunityMessageWhereInput;
const POST = { id: true, title: true, body: true, created_at: true } as const;

@Injectable()
export class CommunityPublicPreviewService {
  private readonly logger = new Logger(CommunityPublicPreviewService.name);

  // PROFILE-PICTURE-BE: always there in the app (ProfilePictureModule is global); without it: no pictures.
  @Optional() @Inject(ProfilePictureService) private readonly pictures?: ProfilePictureService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwks: JwksVerifierService,
  ) {}

  /** The preview the link opens, or null when it opens nothing (the caller answers one 404 for every such token). */
  async find(token: string, authorization?: string): Promise<PublicSpacePreview | null> {
    if (!INVITE_TOKEN_REGEX.test(token)) return null;
    const [space] = await this.prisma.$queryRaw<SpaceRow[]>`
      SELECT c."id"::text AS "id", c."workspace_id"::text AS "workspace_id", c."name", c."description", w."coach_id"
      FROM "community_space_invites" i
      JOIN "community_cohorts" c ON c."id" = i."cohort_id"
      JOIN "community_workspaces" w ON w."id" = c."workspace_id"
      WHERE i."token" = ${token}
        AND c."visibility" = 'public' AND c."status" = 'active' AND c."archived_at" IS NULL AND c."kind" <> 'section'
        AND w."archived_at" IS NULL`;
    if (!space) return null;
    const [members, coach, newest, viewer, top] = await Promise.all([
      membersNow(this.prisma, space),
      this.prisma.user.findUniqueOrThrow({
        where: { id: space.coach_id },
        select: {
          name: true,
          role: true,
          coach_profile: { select: { business_name: true, headline: true } },
        },
      }),
      // Newest first, one more than shown, to tell has_older.
      this.prisma.communityMessage.findMany({
        where: coachPosts(space),
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        take: PREVIEW_POSTS + 1,
        select: POST,
      }),
      this.viewer(authorization),
      this.pinned(space),
    ]);
    const rows = top ? [top, ...newest.filter((r) => r.id !== top.id)] : newest;
    const shown = rows.slice(0, PREVIEW_POSTS);
    const counts = await this.counts(
      space,
      shown.map((r) => r.id),
    );
    // The coach's own text goes out exactly as typed (#ALM-E80): no swap, and no post is dropped or held for it.
    const kept = shown.map((r) => ({ ...r, text: r.body ?? '' }));
    const pictures = await this.pictures?.linksFor(viewer?.id ?? null, [space.coach_id]);
    const firstName = (coach.name ?? '').trim().split(/\s+/)[0] || 'Coach';
    return {
      space: {
        name: space.name,
        description: space.description,
        member_count: members.length,
      },
      coach: {
        first_name: firstName,
        business_name: coach.coach_profile?.business_name ?? null,
        role_line: coach.coach_profile?.headline ?? null,
        photo_url: pictures?.get(space.coach_id) ?? null,
        initial: firstName.charAt(0).toUpperCase(),
      },
      posts: kept.map((r) => ({
        id: r.id,
        title: r.title,
        text: r.text,
        created_at: r.created_at.toISOString(),
        pinned: r.id === top?.id,
        reply_count: counts.replies.get(r.id) ?? 0,
        reactions: counts.reactions.get(r.id) ?? {},
      })),
      has_older: rows.length > PREVIEW_POSTS,
      viewer: viewer && {
        is_member: members.includes(viewer.id),
        is_coach: viewer.id === space.coach_id && mayCoach(coach.role),
        first_name: memberFirstName(viewer.name),
      },
    };
  }

  /**
   * PIN-PUBLIC-BE: the post on top of the space, read by itself, when it is one the link shows. A pin on anything else
   * (a member's message, a photo, a post that is gone) is no pin here: it is not read, and nothing says it is there.
   */
  private async pinned(space: SpaceRow) {
    const pin = await this.prisma.communitySpacePin.findUnique({
      where: { cohort_id: space.id },
      select: { message_id: true, message_created_at: true },
    });
    if (!pin) return null;
    const at = pin.message_created_at;
    // The partition key, so only one partition is read; the column keeps microseconds, a Date does not.
    const created_at = { gte: at, lt: new Date(at.getTime() + 1) };
    return this.prisma.communityMessage.findFirst({
      where: { ...coachPosts(space), id: pin.message_id, created_at },
      select: POST,
    });
  }

  /**
   * Live replies under each post and its reactions by kind, never who. The app's one count rule
   * (common/count-rule.ts): nothing by a member banned from the community, or by one who left it, adds 1.
   */
  private async counts(space: SpaceRow, ids: string[]) {
    const replies = new Map<string, number>();
    const reactions = new Map<string, Record<string, number>>();
    if (ids.length === 0) return { replies, reactions };
    const [r, x] = await Promise.all([
      this.prisma.$queryRaw<{ id: string; n: number }[]>`
        SELECT m."parent_message_id"::text AS "id", count(*)::int AS "n" FROM "community_messages" m
        WHERE m."parent_message_id" = ANY(${ids}::uuid[]) AND m."cohort_id" = ${space.id}::uuid
          AND m."scope" = 'cohort' AND m."plan_context_type" IS NULL AND m."deleted_at" IS NULL AND m."visibility" = 'active'
          AND app.community_author_unbanned(m."workspace_id", m."sender_id")
          AND app.community_author_stays(m."workspace_id", m."cohort_id", m."sender_id")
        GROUP BY 1`,
      this.prisma.$queryRaw<{ id: string; kind: string; n: number }[]>`
        SELECT x."target_id"::text AS "id", x."response_kind" AS "kind", count(*)::int AS "n" FROM "community_responses" x
        WHERE x."target_type" = 'message' AND x."target_id" = ANY(${ids}::uuid[]) AND x."workspace_id" = ${space.workspace_id}::uuid
          AND app.community_author_unbanned(x."workspace_id", x."user_id")
          AND app.community_author_stays(x."workspace_id", ${space.id}::uuid, x."user_id")
        GROUP BY 1, 2 ORDER BY min(x."created_at")`,
    ]);
    for (const row of r) replies.set(row.id, row.n);
    for (const row of x) reactions.set(row.id, { ...reactions.get(row.id), [row.kind]: row.n });
    return { replies, reactions };
  }

  /** The signed-in person, when the request carries a valid session; otherwise none (the preview needs no sign-in). */
  private async viewer(
    authorization?: string,
  ): Promise<{ id: string; name: string | null } | null> {
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
    if (!token) return null;
    let sub: unknown;
    try {
      sub = (await this.jwks.verify(token)).sub;
    } catch (err) {
      this.logger.debug(
        `preview viewer: no valid session (${err instanceof Error ? err.name : 'error'})`,
      );
      return null;
    }
    if (typeof sub !== 'string') return null;
    const user = await this.prisma.user.findUnique({
      where: { supabase_id: sub },
      select: { id: true, name: true, deleted_at: true, deletion_scheduled_at: true },
    });
    return user && !user.deleted_at && !user.deletion_scheduled_at
      ? { id: user.id, name: user.name }
      : null;
  }
}
