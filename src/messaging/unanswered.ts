// src/messaging/unanswered.ts
//
// NEEDS-ANSWER-BE (#DYN-D1 op 1): the one rule for "this client waits for an answer". Who reads it: the coach's
// Needs you list and Home count (GET /coach/messages/unread-count), the coach inbox, the Done route and the Coach
// Brief. A client waits when they wrote, in the thread with their coach of today, a message that is not deleted and is
//   a) newer than the last message a person on the coach's side sent there (the head coach, a sub-coach, an approved
//      Roman draft; text, voice or card). A message that sends itself (automated_by), a broadcast copy, a deleted
//      message and one whose author is in a block with the reader answer nobody, as in the Replies ring
//      (contactRings, coach-home-day.ts; test/rls/unanswered-rls.spec.ts holds the two together);
//   b) newer than the last Done (CoachThreadState.done_up_to on the row of the thread's coach); and
//   c) not read yet, or read since UNANSWERED_SINCE.
// It never touches read_at: "unread" (by_client, the Messages badge) keeps its own meaning. No text is read here.
import { HttpStatus, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { countedClients } from '../common/count-rule';
import { PrismaService } from '../prisma.service';
import { SubCoachScopeService } from '../sub-coach/sub-coach-scope.service';
import { MESSAGING_ERRORS, messagingError } from './messaging-errors';
import type { InboxResponse, InboxThreadView } from './messaging-inbox.service';
import type { ResolvedThread } from './messaging.service';

/** The start day, 22 December 2026 in Los Angeles: a chat read before it never comes back by itself. */
export const UNANSWERED_SINCE = '2026-12-22T08:00:00.000Z';

/** One waiting client: how many of their messages wait, since when, and the newest of them. */
export interface Unanswered {
  count: number;
  since: string;
  last_at: string;
  last_message_id: string;
}

/**
 * The clients of `roster` (the reader's own client set) who wait for an answer. A client in a block with `readerId`
 * either way is left out (the count rule). One question for all clients; for each it seeks the newest answer, then
 * only the client's messages after it, both on the index (coach_id, client_id, created_at). Two parts of the second
 * read only steer Postgres to that index and a small plan: IS NOT DISTINCT FROM in place of = on the sender, and the
 * upper bound on created_at. Without them it read every message of every thread: seconds, not milliseconds.
 */
export async function unansweredByClient(
  prisma: Pick<PrismaService, '$queryRaw' | 'userBlock'>,
  readerId: string,
  roster: readonly string[],
): Promise<Record<string, Unanswered>> {
  const clientIds = await countedClients(prisma, readerId, roster);
  if (clientIds.length === 0) return {};
  const rows = await prisma.$queryRaw<
    Array<{ client_id: string; count: number; since: Date; last_at: Date; last_message_id: string }>
  >(Prisma.sql`
    SELECT u."id" AS "client_id", w.*
      FROM "User" u
     CROSS JOIN LATERAL (
       SELECT GREATEST(
         (SELECT m."created_at" FROM "CoachMessage" m
           WHERE m."coach_id" = u."coach_id" AND m."client_id" = u."id"
             AND m."sender_id" IS DISTINCT FROM u."id"
             AND m."deleted_at" IS NULL AND m."automated_by" IS NULL
             AND NOT EXISTS (SELECT 1 FROM "coach_broadcast_deliveries" d WHERE d."message_id" = m."id")
             AND NOT EXISTS (SELECT 1 FROM "UserBlock" b
                              WHERE (b."blocker_id" = ${readerId} AND b."blocked_id" = m."sender_id")
                                 OR (b."blocked_id" = ${readerId} AND b."blocker_id" = m."sender_id"))
           ORDER BY m."created_at" DESC LIMIT 1),
         (SELECT s."done_up_to" FROM "CoachThreadState" s
           WHERE s."user_id" = u."coach_id" AND s."coach_id" = u."coach_id" AND s."client_id" = u."id")
       ) AS "up_to"
     ) a
     CROSS JOIN LATERAL (
       SELECT count(*)::int AS "count", min(m."created_at") AS "since", max(m."created_at") AS "last_at",
              (array_agg(m."id" ORDER BY m."created_at" DESC, m."id" DESC))[1] AS "last_message_id"
         FROM "CoachMessage" m
        WHERE m."coach_id" = u."coach_id" AND m."client_id" = u."id"
          AND m."sender_id" IS NOT DISTINCT FROM u."id" AND m."deleted_at" IS NULL
          AND m."created_at" > COALESCE(a."up_to", '-infinity') AND m."created_at" < 'infinity'
          AND (m."read_at" IS NULL OR m."read_at" >= ${UNANSWERED_SINCE}::timestamptz AT TIME ZONE 'UTC')
     ) w
     WHERE u."id" = ANY(${clientIds}::text[]) AND w."count" > 0`);
  return Object.fromEntries(
    rows.map(({ client_id, count, since, last_at, last_message_id }) => [
      client_id,
      { count, since: since.toISOString(), last_at: last_at.toISOString(), last_message_id },
    ]),
  );
}

/** The rule as the coach routes give it (coach-messaging.controller.ts). No client route has any of it. */
@Injectable()
export class UnansweredService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: SubCoachScopeService,
  ) {}

  /** GET /coach/messages/unread-count, `unanswered_by_client`: a key only for a client who waits. */
  async byClient(coachId: string): Promise<Record<string, Unanswered>> {
    return unansweredByClient(
      this.prisma,
      coachId,
      await this.scope.getAuthorizedClientIds(coachId),
    );
  }

  /** GET /coach/messages/inbox: each row with `unanswered`, or null. */
  async onInbox(coachId: string, inbox: InboxResponse) {
    const waiting = await unansweredByClient(
      this.prisma,
      coachId,
      inbox.items.map((row) => row.client_id),
    );
    const items = inbox.items.map((row): InboxThreadView & { unanswered: Unanswered | null } => ({
      ...row,
      unanswered: waiting[row.client_id] ?? null,
    }));
    return { ...inbox, items };
  }

  /**
   * Done: this client needs no answer to `messageId` or anything before it. One row per thread, the thread coach's
   * own, whoever taps, so it holds on every phone and for the whole team. It only moves forward: a late retry never
   * moves it back. It marks nothing read and tells nobody (no push, no ping). A blocked pair is answered as
   * POST .../read answers it. Returns what the client wrote in the meantime, or null.
   */
  async done(
    thread: ResolvedThread,
    messageId: string,
  ): Promise<{ unanswered: Unanswered | null }> {
    const saved = await this.prisma.$executeRaw(Prisma.sql`
      INSERT INTO "CoachThreadState" ("id", "user_id", "coach_id", "client_id", "done_up_to", "updated_at")
      SELECT gen_random_uuid()::text, m."coach_id", m."coach_id", m."client_id", m."created_at", now() AT TIME ZONE 'UTC'
        FROM "CoachMessage" m
       WHERE m."id" = ${messageId} AND m."coach_id" = ${thread.coachId} AND m."client_id" = ${thread.clientId}
         AND m."sender_id" = m."client_id" AND m."deleted_at" IS NULL
      ON CONFLICT ("user_id", "coach_id", "client_id") DO UPDATE
        SET "done_up_to" = GREATEST("CoachThreadState"."done_up_to", EXCLUDED."done_up_to"),
            "updated_at" = EXCLUDED."updated_at"`);
    if (saved === 0) {
      throw messagingError(HttpStatus.NOT_FOUND, MESSAGING_ERRORS.MESSAGE_NOT_FOUND);
    }
    const waiting = await unansweredByClient(this.prisma, thread.actorId, [thread.clientId]);
    return { unanswered: waiting[thread.clientId] ?? null };
  }
}
