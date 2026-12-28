/**
 * COMMUNITY-ACTIVITY-BE (agent alm; 203-D62, #203-E124; it feeds S2_c11_activity): the Activity feed.
 *
 * GET /community/me/activity lists, newest first and paged, what happened to the person in the spaces they read now:
 * - reply: a reply in a thread they started, replied in (after their own first reply) or follow (a thread row in
 *   community_thread_prefs with state 'followed', after its since); never in a thread they muted or left;
 * - announcement: the community coach's first message in an Announcements space (never the coach's own);
 * - mention: a message that names them (community_message_mentions, COMMUNITY-MENTIONS-BE), while
 *   FEATURE_COMMUNITY_MENTIONS is on; off, the Mentions filter is empty and the page says `mentions: false`. A thread
 *   the person muted or left hides its replies, never a mention.
 * Every row passes, in its query: the space is not archived, in a community that is not archived, opens to the
 * person now (app.community_can_access) and they have not left it; a plain chat message of that space (scope
 * cohort, no plan context: never a post comment, a DM or a challenge row), not deleted, not their own, with an
 * author who stays in the community (app.community_author_stays) and is not banned from it
 * (app.community_author_unbanned), and no block either way (app.users_in_block); a reply's thread first message
 * passes the same. Reactions are never rows (community_responses is never read). The page then goes through the
 * shared block filter (CommunitySafetyService.filterBlocked) as every member read does.
 * A row is unread while it is newer than the person's Activity marker for that community (community_activity_reads,
 * POST /community/me/activity/read) and newer than their read line in its space (community_space_reads), so reading
 * the space chat also reads its Activity rows. The badge (unread_count) counts unread rows of every kind, leaves out
 * a space on Mute all (owner #168-16 MUTE-BADGE, as the Community tab badge does) and stops at 99.
 */
import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, type User } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { fullNamesFor } from '../community-space-access';
import { mentionsOn } from '../messages/community-message-mentions';
import { memberName } from '../member-display-name';
import { CommunitySafetyService } from '../safety/community-safety.service';
import { UNREAD_CAP } from '../space-reads/community-space-reads.service';
import {
  type ActivityFilter,
  type ActivityItem,
  type ActivityKind,
  type ActivityPage,
  ActivityPageSchema,
  ActivityQuerySchema,
  type ActivityRead,
  ActivityReadBodySchema,
  ActivityReadSchema,
  activityCursor,
  excerptOf,
  parseActivityCursor,
  parseActivityInput,
} from './community-activity.dto';

const WORKSPACE_NOT_FOUND = { error: 'not_found', code: 'community.workspace.not_found' } as const;

/** A space the person reads now (app.community_activity_open's rule, per space), and whether they left it. */
interface ActivitySpace {
  id: string;
  workspace_id: string;
  left: boolean;
}

/** One feed row as the query returns it. */
interface ActivityRow {
  id: string;
  us: string;
  created_at: Date;
  space_id: string;
  workspace_id: string;
  space_name: string;
  space_kind: 'chat' | 'announcement';
  coach_id: string;
  actor_id: string;
  message_kind: 'text' | 'voice' | 'image';
  title: string | null;
  body: string | null;
  voice_duration_ms: number | null;
  thread_message_id: string | null;
  kind: ActivityKind;
  unread: boolean;
}

/**
 * The spaces the person reads now, of every community or of one: not archived, in a community that is not archived,
 * opened by app.community_can_access (the rule app.community_activity_open asks per community). Only spaces of a
 * community the person coaches, of their own coach's, or with a row of theirs can pass, so only those are asked.
 */
export async function activitySpaces(
  prisma: PrismaService,
  userId: string,
  workspaceId: string | null,
): Promise<ActivitySpace[]> {
  return prisma.$queryRaw<ActivitySpace[]>`
    SELECT c."id"::text AS "id", c."workspace_id"::text AS "workspace_id", (r."left_at" IS NOT NULL) AS "left"
    FROM "community_cohorts" c
    JOIN "community_workspaces" w ON w."id" = c."workspace_id"
    LEFT JOIN "community_space_reads" r ON r."cohort_id" = c."id" AND r."user_id" = ${userId}
    WHERE c."archived_at" IS NULL AND w."archived_at" IS NULL
      AND (${workspaceId}::uuid IS NULL OR c."workspace_id" = ${workspaceId}::uuid)
      AND (w."coach_id" = ${userId}
           OR w."coach_id" = (SELECT u."coach_id" FROM "User" u WHERE u."id" = ${userId})
           OR EXISTS (SELECT 1 FROM "community_memberships" m WHERE m."cohort_id" = c."id" AND m."user_id" = ${userId}))
      AND app.community_can_access(c."id", ${userId})
      AND NOT EXISTS (SELECT 1 FROM "User" u WHERE u."id" = ${userId} AND u."id" = w."coach_id"
                      AND u."role" NOT IN ('coach', 'owner'))`;
}

/**
 * The feed's sources and rules as one WITH clause over the given spaces (the person's, not left), ending in `one`:
 * one row per message, the strongest kind (mention, then reply, then announcement), every rule applied. `filter`
 * picks the sources. Every Activity read (the page and the badge) starts from here, so they cannot disagree.
 */
export function activityCtes(
  userId: string,
  spaceIds: string[],
  filter: ActivityFilter,
): Prisma.Sql {
  return Prisma.sql`
    WITH "sp" AS MATERIALIZED (
      SELECT c."id", c."workspace_id", c."name", c."kind", w."coach_id"
      FROM "community_cohorts" c JOIN "community_workspaces" w ON w."id" = c."workspace_id"
      WHERE c."id" = ANY(${spaceIds}::uuid[]) AND c."kind" IN ('chat', 'announcement')),
    "msg" AS (
      SELECT m."id", m."created_at", m."cohort_id", m."sender_id", m."kind"::text AS "message_kind", m."title",
             m."body", m."voice_duration_ms", m."parent_message_id"
      FROM "sp" JOIN "community_messages" m ON m."cohort_id" = "sp"."id"
      WHERE m."scope" = 'cohort' AND m."plan_context_type" IS NULL AND m."deleted_at" IS NULL
        AND m."kind" IN ('text', 'voice', 'image') AND m."sender_id" <> ${userId}),
    "men" AS (
      -- COMMUNITY-MENTIONS-BE: the messages that name the person; none while FEATURE_COMMUNITY_MENTIONS is off.
      SELECT m.*, 'mention'::text AS "kind", 0 AS "rank" FROM "msg" m
      JOIN "community_message_mentions" mm ON mm."message_id" = m."id" AND mm."user_id" = ${userId}
      WHERE ${filter}::text IN ('all', 'mentions') AND ${mentionsOn()}::boolean),
    "rep" AS (
      SELECT m.*, 'reply'::text AS "kind", 1 AS "rank"
      FROM "msg" m
      JOIN "sp" ON "sp"."id" = m."cohort_id"
      JOIN "community_messages" t ON t."id" = m."parent_message_id" AND t."cohort_id" = m."cohort_id"
      LEFT JOIN "community_thread_prefs" tp ON tp."user_id" = ${userId} AND tp."thread_message_id" = m."parent_message_id"
      WHERE ${filter}::text IN ('all', 'replies')
        AND t."scope" = 'cohort' AND t."plan_context_type" IS NULL AND t."deleted_at" IS NULL
        AND (t."sender_id" = ${userId}
             OR (NOT app.users_in_block(${userId}, t."sender_id")
                 AND app.community_author_stays("sp"."workspace_id", "sp"."id", t."sender_id")
                 AND app.community_author_unbanned("sp"."workspace_id", t."sender_id")))
        AND (tp."state" IS NULL OR (tp."state" = 'followed' AND m."created_at" > tp."since"))
        AND (t."sender_id" = ${userId} OR tp."state" = 'followed' OR EXISTS (
              SELECT 1 FROM "community_messages" o
              WHERE o."cohort_id" = m."cohort_id" AND o."parent_message_id" = m."parent_message_id"
                AND o."sender_id" = ${userId} AND o."scope" = 'cohort' AND o."plan_context_type" IS NULL
                AND o."created_at" < m."created_at"))),
    "ann" AS (
      SELECT m.*, 'announcement'::text AS "kind", 2 AS "rank"
      FROM "msg" m JOIN "sp" ON "sp"."id" = m."cohort_id"
      WHERE ${filter}::text = 'all' AND "sp"."kind" = 'announcement' AND m."parent_message_id" IS NULL
        AND m."sender_id" = "sp"."coach_id"),
    "src" AS (SELECT * FROM "men" UNION ALL SELECT * FROM "rep" UNION ALL SELECT * FROM "ann"),
    "one" AS (
      SELECT DISTINCT ON (s."id") s.*
      FROM "src" s JOIN "sp" ON "sp"."id" = s."cohort_id"
      WHERE NOT app.users_in_block(${userId}, s."sender_id")
        AND app.community_author_stays("sp"."workspace_id", "sp"."id", s."sender_id")
        AND app.community_author_unbanned("sp"."workspace_id", s."sender_id")
      ORDER BY s."id", s."rank")`;
}

/** Unread: newer than the person's Activity marker for the community and than their read line in the space. */
const UNREAD = Prisma.sql`(o."created_at" > COALESCE(ar."last_read_at", '-infinity'::timestamptz)
  AND o."created_at" > COALESCE(r."last_read_at", '-infinity'::timestamptz))`;
/** A space on Mute all now: chosen, or a silence running (notifySettingOf's effective mode, in SQL). */
const MUTED = Prisma.sql`(COALESCE(r."notify_mode", CASE WHEN "sp"."kind" = 'announcement' THEN 'all' ELSE 'mute_low' END) = 'mute_all'
  OR COALESCE(r."silenced_until", '-infinity'::timestamptz) > now())`;
const READ_STATE = Prisma.sql`
  JOIN "sp" ON "sp"."id" = o."cohort_id"
  LEFT JOIN "community_space_reads" r ON r."cohort_id" = o."cohort_id" AND r."user_id" = ar_user."id"
  LEFT JOIN "community_activity_reads" ar ON ar."user_id" = ar_user."id" AND ar."workspace_id" = "sp"."workspace_id"`;

async function activityRows(
  prisma: PrismaService,
  userId: string,
  spaceIds: string[],
  filter: ActivityFilter,
  before: { us: string; id: string } | null,
  limit: number,
): Promise<ActivityRow[]> {
  return prisma.$queryRaw<ActivityRow[]>`
    ${activityCtes(userId, spaceIds, filter)}
    SELECT o."id"::text AS "id", ((extract(epoch FROM o."created_at") * 1000000)::bigint)::text AS "us",
      o."created_at", o."cohort_id"::text AS "space_id", "sp"."workspace_id"::text AS "workspace_id",
      "sp"."name" AS "space_name", "sp"."kind"::text AS "space_kind", "sp"."coach_id", o."sender_id" AS "actor_id",
      o."message_kind", o."title", o."body", o."voice_duration_ms", o."parent_message_id"::text AS "thread_message_id",
      o."kind", ${UNREAD} AS "unread"
    FROM "one" o CROSS JOIN (SELECT ${userId}::text AS "id") ar_user
    ${READ_STATE}
    WHERE (${before?.us ?? null}::bigint IS NULL
           OR ((extract(epoch FROM o."created_at") * 1000000)::bigint, o."id") < (${before?.us ?? null}::bigint, ${before?.id ?? null}::uuid))
    ORDER BY o."created_at" DESC, o."id" DESC
    LIMIT ${limit}`;
}

/** The Activity badge: unread rows of every kind, a space on Mute all left out, at most UNREAD_CAP. */
async function activityUnread(
  prisma: PrismaService,
  userId: string,
  spaceIds: string[],
): Promise<number> {
  if (spaceIds.length === 0) return 0;
  const [row] = await prisma.$queryRaw<{ n: number }[]>`
    ${activityCtes(userId, spaceIds, 'all')}
    SELECT count(*)::int AS "n" FROM (
      SELECT 1 FROM "one" o CROSS JOIN (SELECT ${userId}::text AS "id") ar_user
      ${READ_STATE}
      WHERE ${UNREAD} AND NOT ${MUTED}
      LIMIT ${UNREAD_CAP}) t`;
  return row?.n ?? 0;
}

@Injectable()
export class CommunityActivityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly safety: CommunitySafetyService,
  ) {}

  /** GET /community/me/activity */
  async list(user: User, raw: unknown): Promise<ActivityPage> {
    const query = parseActivityInput(ActivityQuerySchema, raw);
    const spaces = await this.scope(user, query.workspace_id ?? null);
    const ids = spaces.filter((s) => !s.left).map((s) => s.id);
    if (ids.length === 0)
      return ActivityPageSchema.parse({
        filter: query.filter,
        items: [],
        next_before: null,
        unread_count: 0,
        mentions: mentionsOn(),
      });
    const rows = await activityRows(
      this.prisma,
      user.id,
      ids,
      query.filter,
      parseActivityCursor(query.before),
      query.limit,
    );
    // The cursor comes from the query's own page, before the shared filter below (which the query already matches).
    const next = rows.length === query.limit ? activityCursor(rows[rows.length - 1]) : null;
    const shown = await this.safety.filterBlocked(
      user.id,
      rows,
      (r) => r.actor_id,
      (r) => [r.workspace_id, r.space_id] as const,
    );
    const [items, unread_count] = await Promise.all([
      this.itemsOf(user.id, shown),
      activityUnread(this.prisma, user.id, ids),
    ]);
    return ActivityPageSchema.parse({
      filter: query.filter,
      items,
      next_before: next,
      unread_count,
      mentions: mentionsOn(),
    });
  }

  /** POST /community/me/activity/read: the marker of every community the person reads now (or of the one named)
   *  moves to now, never back. Answers the time and the badge as it stands after it. */
  async markRead(user: User, raw: unknown): Promise<ActivityRead> {
    const body = parseActivityInput(ActivityReadBodySchema, raw);
    const spaces = await this.scope(user, body.workspace_id ?? null);
    const workspaces = [...new Set(spaces.map((s) => s.workspace_id))];
    const now = new Date();
    if (workspaces.length === 0)
      return ActivityReadSchema.parse({ read_at: now.toISOString(), unread_count: 0 });
    const marked = await this.prisma.$queryRaw<{ at: Date }[]>`
      INSERT INTO "community_activity_reads" ("user_id", "workspace_id", "last_read_at", "updated_at")
      SELECT ${user.id}, t."w", now(), now() FROM unnest(${workspaces}::uuid[]) AS t("w")
      ON CONFLICT ("user_id", "workspace_id") DO UPDATE
        SET "last_read_at" = GREATEST("community_activity_reads"."last_read_at", EXCLUDED."last_read_at"), "updated_at" = now()
      RETURNING "last_read_at" AS "at"`;
    const at = marked.reduce((max, r) => (r.at > max ? r.at : max), marked[0]?.at ?? now);
    const unread_count = await activityUnread(
      this.prisma,
      user.id,
      spaces.filter((s) => !s.left).map((s) => s.id),
    );
    return ActivityReadSchema.parse({ read_at: at.toISOString(), unread_count });
  }

  /** The person's spaces now; naming a community they read no space of is 404, like an unknown one. */
  private async scope(user: User, workspaceId: string | null): Promise<ActivitySpace[]> {
    const spaces = await activitySpaces(this.prisma, user.id, workspaceId);
    if (workspaceId && spaces.length === 0) throw new NotFoundException(WORKSPACE_NOT_FOUND);
    return spaces;
  }

  /** Rows as the phone reads them: names as the chat shows them (#C6-NAMES-EVERYWHERE: a full name in a space open
   *  to all of a coach's clients, a first name elsewhere), the coach marked, the excerpt cut. */
  private async itemsOf(viewerId: string, rows: ActivityRow[]): Promise<ActivityItem[]> {
    if (rows.length === 0) return [];
    const people = await this.prisma.user.findMany({
      where: { id: { in: [...new Set(rows.map((r) => r.actor_id))] } },
      select: { id: true, name: true, profile: { select: { avatar_url: true } } },
    });
    const byId = new Map(people.map((p) => [p.id, p]));
    const workspaces = [...new Set(rows.map((r) => r.workspace_id))];
    const full = new Map(
      await Promise.all(
        workspaces.map(async (w) => {
          const named = rows
            .filter((r) => r.workspace_id === w)
            .map((r) => [r.space_id, r.actor_id] as const);
          return [w, await fullNamesFor(this.prisma, viewerId, w, named)] as const;
        }),
      ),
    );
    return rows.map((r) => ({
      id: r.id,
      kind: r.kind,
      created_at: r.created_at.toISOString(),
      unread: r.unread,
      workspace_id: r.workspace_id,
      space: { id: r.space_id, name: r.space_name, kind: r.space_kind },
      message: {
        kind: r.message_kind,
        // CHAT-PIN-BE: an announcement shows its title, when it has one.
        excerpt: excerptOf(r.message_kind, (r.kind === 'announcement' && r.title) || r.body),
        voice_duration_ms: r.message_kind === 'voice' ? r.voice_duration_ms : null,
      },
      thread_message_id: r.thread_message_id,
      actor: {
        id: r.actor_id,
        name: memberName(
          byId.get(r.actor_id)?.name,
          full.get(r.workspace_id)?.(r.space_id, r.actor_id) ?? false,
        ),
        is_coach: r.actor_id === r.coach_id,
        avatar_url: byId.get(r.actor_id)?.profile?.avatar_url ?? null,
      },
    }));
  }
}
