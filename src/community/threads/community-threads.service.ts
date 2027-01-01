/**
 * THREADS-BE: the threads a person is in (S2_c01_home "Threads, 2 new"), the page of one thread (S2_c03_thread) and
 * how far they read it.
 *
 * Which threads a person is in, and which replies count there, is Activity's own rule (community-thread-rule.ts). A
 * reply counts on a row under the chat's rule for a reply (community-message-extras.ts): live, by the reader or by
 * someone in no block with them, not banned from the community and still in it.
 * New is: later than the person's line in this thread; with no line yet, later than their line in the space. So no old
 * thread turns new on the first day. A reply that stands in its thread only is not read by reading the space.
 * A thread is a chat message of a space with its replies, one level deep; its id is the first message's.
 */
import { Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { type CommunityCohort, type CommunityMessage, Prisma, type User } from '@prisma/client';
import { countedReactions } from '../../common/count-rule';
import { PrismaService } from '../../prisma.service';
import { activityCursor, excerptOf, parseActivityCursor } from '../activity/community-activity.dto';
import {
  activityActors,
  activitySpaces,
  WORKSPACE_NOT_FOUND,
} from '../activity/community-activity.service';
import { CommunityAccessService } from '../community-access.service';
import { placeOf } from '../community-space-access';
import { CommunityMessagesRepository } from '../messages/community-messages.repository';
import { CommunityMessagesService } from '../messages/community-messages.service';
import { CommunitySafetyService } from '../safety/community-safety.service';
import { UNREAD_CAP } from '../space-reads/community-space-reads.service';
import { authorShown, myThreadsCte, SPACE_MUTED, spacesCte } from './community-thread-rule';
import {
  parseThreadsInput,
  RepliesQuerySchema,
  type ThreadList,
  ThreadListSchema,
  type ThreadPage,
  ThreadPageSchema,
  type ThreadRead,
  ThreadReadBodySchema,
  ThreadReadSchema,
  ThreadsQuerySchema,
} from './community-threads.dto';
import { ProfilePictureService } from '../../profile-picture/profile-picture.service';

const NOT_FOUND = { error: 'not_found', code: 'community.message.not_found' } as const;

/** One thread as the query returns it. */
interface ThreadRow {
  id: string;
  us: string;
  last_reply_at: Date;
  last_author_id: string;
  reply_count: number;
  new_count: number;
  first_new_id: string | null;
  muted: boolean;
  space_id: string;
  workspace_id: string;
  space_name: string;
  space_kind: 'chat' | 'announcement';
  coach_id: string;
  author_id: string;
  message_kind: 'text' | 'voice' | 'image';
  title: string | null;
  body: string | null;
}

/** One page of the person's threads, the newest reply first, and how many of all their threads have something new (a
 *  space on Mute all left out, as Activity's badge does). Each author is asked once for each space. */
async function threadRows(
  prisma: PrismaService,
  userId: string,
  spaceIds: string[],
  before: { us: string; id: string } | null,
  limit: number,
): Promise<{ rows: ThreadRow[]; newThreads: number }> {
  const isNew = Prisma.sql`("re"."sender_id" <> ${userId} AND "re"."created_at" > "re"."counts_from"
    AND "re"."created_at" > COALESCE(tr."last_read_at",
      CASE WHEN "re"."in_space" THEN r."last_read_at" END, '-infinity'::timestamptz))`;
  const us = Prisma.sql`(extract(epoch FROM "all"."last_reply_at") * 1000000)::bigint`;
  // "re" carries what the numbers need, and "thr" comes back for the page's rows alone: joined before, a person in many
  // threads has it read again for each of them.
  const found = await prisma.$queryRaw<Array<ThreadRow & { new_threads: number }>>`
    WITH ${spacesCte(spaceIds)}, ${myThreadsCte(userId)},
    "re" AS MATERIALIZED (
      SELECT m."id", m."cohort_id", m."sender_id", m."created_at", m."in_space", "thr"."id" AS "thread", "thr"."counts_from"
      FROM "thr" JOIN "community_messages" m ON m."parent_message_id" = "thr"."id" AND m."cohort_id" = "thr"."cohort_id"
      WHERE m."scope" = 'cohort' AND m."plan_context_type" IS NULL AND m."deleted_at" IS NULL),
    "authors" AS MATERIALIZED (SELECT DISTINCT "cohort_id", "sender_id" FROM "re"),
    "who" AS MATERIALIZED (
      SELECT a.* FROM "authors" a JOIN "sp" ON "sp"."id" = a."cohort_id"
      WHERE a."sender_id" = ${userId} OR ${authorShown(userId, Prisma.sql`a`)}),
    "all" AS MATERIALIZED (
      SELECT "re"."thread" AS "id", "re"."cohort_id", count(*)::int AS "reply_count", max("re"."created_at") AS "last_reply_at",
        (array_agg("re"."sender_id" ORDER BY "re"."created_at" DESC, "re"."id" DESC))[1] AS "last_author_id",
        LEAST(count(*) FILTER (WHERE ${isNew}), ${UNREAD_CAP})::int AS "new_count",
        (array_agg("re"."id"::text ORDER BY "re"."created_at", "re"."id") FILTER (WHERE ${isNew}))[1] AS "first_new_id"
      FROM "re" JOIN "who" ON "who"."cohort_id" = "re"."cohort_id" AND "who"."sender_id" = "re"."sender_id"
      LEFT JOIN "community_thread_reads" tr ON tr."user_id" = ${userId} AND tr."thread_message_id" = "re"."thread"
      LEFT JOIN "community_space_reads" r ON r."user_id" = ${userId} AND r."cohort_id" = "re"."cohort_id"
      GROUP BY "re"."thread", "re"."cohort_id"),
    "top" AS MATERIALIZED (
      SELECT "all".*, ${us} AS "us" FROM "all"
      WHERE ${before?.us ?? null}::bigint IS NULL OR (${us}, "all"."id") < (${before?.us ?? null}::bigint, ${before?.id ?? null}::uuid)
      ORDER BY "all"."last_reply_at" DESC, "all"."id" DESC LIMIT ${limit}),
    "page" AS (
      SELECT "top"."id"::text AS "id", "top"."us"::text AS "us", "top"."last_reply_at", "top"."last_author_id",
        "top"."reply_count", "top"."new_count", "top"."first_new_id", "thr"."muted", "thr"."sender_id" AS "author_id",
        "thr"."message_kind", "thr"."title", "thr"."body", "sp"."id"::text AS "space_id",
        "sp"."workspace_id"::text AS "workspace_id", "sp"."name" AS "space_name", "sp"."kind"::text AS "space_kind", "sp"."coach_id"
      FROM "top" JOIN "thr" ON "thr"."id" = "top"."id" JOIN "sp" ON "sp"."id" = "thr"."cohort_id"),
    "new" AS (
      SELECT count(*)::int AS "new_threads" FROM "all" JOIN "sp" ON "sp"."id" = "all"."cohort_id"
      LEFT JOIN "community_space_reads" r ON r."user_id" = ${userId} AND r."cohort_id" = "sp"."id"
      WHERE "all"."new_count" > 0 AND NOT ${SPACE_MUTED})
    SELECT "new"."new_threads", "page".* FROM "new" LEFT JOIN "page" ON true
    ORDER BY "page"."last_reply_at" DESC, "page"."id" DESC`;
  return { rows: found.filter((f) => f.id !== null), newThreads: found[0]?.new_threads ?? 0 };
}

@Injectable()
export class CommunityThreadsService {
  // PROFILE-PICTURE-BE: always there in the app (ProfilePictureModule is global); without it: no pictures.
  @Optional() @Inject(ProfilePictureService) private readonly pictures?: ProfilePictureService;

  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CommunityAccessService,
    private readonly safety: CommunitySafetyService,
    private readonly messages: CommunityMessagesService,
    private readonly repo: CommunityMessagesRepository,
  ) {}

  /** GET /community/me/threads */
  async list(user: User, raw: unknown): Promise<ThreadList> {
    const query = parseThreadsInput(ThreadsQuerySchema, raw);
    const spaces = await activitySpaces(this.prisma, user.id, query.workspace_id ?? null);
    if (query.workspace_id && spaces.length === 0) throw new NotFoundException(WORKSPACE_NOT_FOUND);
    const ids = spaces.filter((s) => !s.left).map((s) => s.id);
    if (ids.length === 0) return { threads: [], next_before: null, new_threads: 0 };
    const before = parseActivityCursor(query.before);
    const { rows, newThreads } = await threadRows(this.prisma, user.id, ids, before, query.limit);
    const last = rows[rows.length - 1];
    // The cursor is the query's own; then the shared filter, as every member read passes it (the query matches it).
    const next = rows.length === query.limit ? activityCursor(last) : null;
    const place = (r: ThreadRow) => [r.workspace_id, r.space_id] as const;
    const shown = await this.safety.filterBlocked(
      user.id,
      await this.safety.filterBlocked(user.id, rows, (r) => r.author_id, place),
      (r) => r.last_author_id,
      place,
    );
    const by = (r: ThreadRow, actor_id: string) => ({
      actor_id,
      space_id: r.space_id,
      workspace_id: r.workspace_id,
      coach_id: r.coach_id,
    });
    const actor = await activityActors(
      this.prisma,
      user.id,
      shown.flatMap((r) => [by(r, r.author_id), by(r, r.last_author_id)]),
      this.pictures,
    );
    return ThreadListSchema.parse({
      threads: shown.map((r) => ({
        thread_message_id: r.id,
        workspace_id: r.workspace_id,
        space: { id: r.space_id, name: r.space_name, kind: r.space_kind },
        author: actor(by(r, r.author_id)),
        kind: r.message_kind,
        title: r.title,
        excerpt: excerptOf(r.message_kind, r.body),
        reply_count: r.reply_count,
        last_reply_at: r.last_reply_at.toISOString(),
        last_reply_author: actor(by(r, r.last_author_id)),
        new_count: r.new_count,
        first_new_id: r.first_new_id,
        muted: r.muted,
      })),
      next_before: next,
      new_threads: newThreads,
    });
  }

  /**
   * GET /community/messages/:messageId/replies: a thread's first message and its replies, oldest first, each the row
   * the chat shows (CommunityMessagesService.chatRows). A reply the coach removed keeps its placeholder, as in the
   * chat. `root` is null when the first message is deleted, removed or by someone this person may not see; with no
   * reply left to show either, the thread is 404, as if it did not exist.
   */
  async page(user: User, messageId: string, raw: unknown): Promise<ThreadPage> {
    const query = parseThreadsInput(RepliesQuerySchema, raw);
    const { cohort, id, root } = await this.threadOf(user, messageId);
    const after = parseActivityCursor(query.after);
    const page = await this.repo.listReplies(cohort.id, id, after, query.limit);
    const next = page.length === query.limit ? activityCursor(page[page.length - 1]) : null;
    const stored = root && !root.deleted_at ? [root, ...page] : page;
    const shown = await this.safety.filterBlocked(user.id, stored, (m) => m.sender_id, placeOf);
    const rows = await this.messages.chatRows(user, cohort, shown);
    const first = rows.find((m) => m.id === id) ?? null;
    const reply_count = first?.reply_count ?? (await this.countReplies(user, cohort, id, root));
    if (!first && reply_count === 0) throw new NotFoundException(NOT_FOUND);
    return ThreadPageSchema.parse({
      thread_message_id: id,
      space: { id: cohort.id, name: cohort.name, kind: cohort.kind },
      root: first,
      replies: rows.filter((m) => m.id !== id),
      reply_count,
      next_after: next,
    });
  }

  /**
   * POST /community/messages/:messageId/replies/read: the person's line in this thread moves to `message_id`, a live
   * message of the thread they can see (404 otherwise, as the space's line answers), never back. Answers the line as
   * it stands. The space's own line does not move.
   * With no line here yet, the person's place in the thread was their line in the space. So the first line goes on from
   * the message to the newest live reply that line covers, and stops before the first reply they have not read: one
   * that went to its thread alone and counts for them (`counts_from` of myThreadsCte, here for this thread alone).
   */
  async markRead(user: User, messageId: string, raw: unknown): Promise<ThreadRead> {
    const { message_id } = parseThreadsInput(ThreadReadBodySchema, raw);
    const { cohort, id, root } = await this.threadOf(user, messageId);
    const m = await this.repo.findById(message_id);
    if (
      !m ||
      m.cohort_id !== cohort.id ||
      (m.parent_message_id ?? m.id) !== id ||
      m.scope !== 'cohort' ||
      m.plan_context_type !== null ||
      m.deleted_at
    )
      throw new NotFoundException(NOT_FOUND);
    await this.safety.assertVisibleTo(user.id, m.sender_id, NOT_FOUND, placeOf(m));
    // The message's own stored time (microseconds), so the count compares like with like.
    const [line] = await this.prisma.$queryRaw<{ last_read_at: Date }[]>`
      WITH ${spacesCte([cohort.id])},
      "m" AS MATERIALIZED (
        SELECT m."cohort_id", m."created_at" FROM "community_messages" m
        WHERE m."id" = ${m.id}::uuid AND m."cohort_id" = ${cohort.id}::uuid),
      "later" AS MATERIALIZED (
        SELECT o."sender_id", o."created_at", o."in_space" FROM "m" JOIN "community_messages" o ON o."created_at" > "m"."created_at"
        WHERE o."parent_message_id" = ${id}::uuid AND o."cohort_id" = ${cohort.id}::uuid AND o."scope" = 'cohort'
          AND o."plan_context_type" IS NULL AND o."deleted_at" IS NULL AND NOT EXISTS (
            SELECT 1 FROM "community_thread_reads" l WHERE l."user_id" = ${user.id} AND l."thread_message_id" = ${id}::uuid)),
      "since" AS (
        SELECT CASE WHEN tp."state" = 'followed' THEN tp."since" WHEN tp."state" IS NOT NULL THEN NULL
          WHEN ${root?.sender_id === user.id} THEN '-infinity'::timestamptz
          ELSE (SELECT min(o."created_at") FROM "community_messages" o
            WHERE o."parent_message_id" = ${id}::uuid AND o."sender_id" = ${user.id}) END AS "at"
        FROM (SELECT 1) one LEFT JOIN "community_thread_prefs" tp
          ON tp."user_id" = ${user.id} AND tp."thread_message_id" = ${id}::uuid),
      "unread" AS (
        SELECT min(a."created_at") AS "at" FROM "later" a CROSS JOIN "sp" CROSS JOIN "since"
        WHERE NOT a."in_space" AND a."sender_id" <> ${user.id} AND a."created_at" > "since"."at"
          AND ${authorShown(user.id, Prisma.sql`a`)}),
      "covered" AS (
        SELECT max(o."created_at") AS "at" FROM "later" o CROSS JOIN "unread"
        JOIN "community_space_reads" r ON r."user_id" = ${user.id} AND r."cohort_id" = ${cohort.id}::uuid
        WHERE o."in_space" AND o."created_at" <= r."last_read_at" AND o."created_at" < COALESCE("unread"."at", 'infinity'))
      INSERT INTO "community_thread_reads" ("user_id", "thread_message_id", "cohort_id", "last_read_at")
      SELECT ${user.id}, ${id}::uuid, "m"."cohort_id", GREATEST("m"."created_at", "covered"."at") FROM "m" CROSS JOIN "covered"
      ON CONFLICT ("user_id", "thread_message_id") DO UPDATE
        SET "last_read_at" = GREATEST("community_thread_reads"."last_read_at", EXCLUDED."last_read_at")
      RETURNING "last_read_at"`;
    if (!line) throw new NotFoundException(NOT_FOUND);
    return ThreadReadSchema.parse({
      thread_message_id: id,
      last_read_at: line.last_read_at.toISOString(),
    });
  }

  /**
   * The thread `messageId` leads to: its own when it is a first message, else that of the message it answers. 404
   * unless it is a chat message of a space the person may enter; a reply must be one the chat shows them (live, or a
   * coach's removal). `root` is the first message as stored, or null when its row is gone.
   */
  private async threadOf(
    user: User,
    messageId: string,
  ): Promise<{ cohort: CommunityCohort; id: string; root: CommunityMessage | null }> {
    const m = await this.repo.findById(messageId);
    if (!m || m.scope !== 'cohort' || !m.cohort_id || m.plan_context_type !== null)
      throw new NotFoundException(NOT_FOUND);
    const cohort = await this.access.findCohort(m.cohort_id);
    if (!cohort || !(await this.access.canAccessCohort(cohort, user)))
      throw new NotFoundException(NOT_FOUND);
    if (!m.parent_message_id) return { cohort, id: m.id, root: m };
    if (m.deleted_at && !m.removed_by_user_id) throw new NotFoundException(NOT_FOUND);
    await this.safety.assertVisibleTo(user.id, m.sender_id, NOT_FOUND, placeOf(m));
    const root = await this.repo.findById(m.parent_message_id);
    return { cohort, id: m.parent_message_id, root: root?.cohort_id === cohort.id ? root : null };
  }

  /** The live replies of a thread whose first message does not show, by the rule that counts them under one that does. */
  private async countReplies(
    user: User,
    cohort: CommunityCohort,
    id: string,
    root: CommunityMessage | null,
  ): Promise<number> {
    const from = root?.created_at ?? new Date(0);
    const replies = await this.repo.repliesTo(cohort.id, [{ id, created_at: from }]);
    const counted = await countedReactions(
      this.safety,
      user.id,
      replies.map((r) => ({ user_id: r.sender_id, n: r._count._all })),
      () => [cohort.workspace_id, cohort.id],
    );
    return counted.reduce((n, r) => n + r.n, 0);
  }
}
