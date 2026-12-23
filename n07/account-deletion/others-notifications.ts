import { NotificationKind } from '../notifications/notification-kind';
import { COMMUNITY_CRISIS_ALERT_KEY } from '../notifications/push/lock-screen-copy';
import type { PrismaService } from '../prisma.service';

type Db = Pick<PrismaService, '$executeRaw'>;

/**
 * ACCOUNT-DATA-BE: the notifications and stored pushes OTHER people hold about a deleted person. The
 * person's own rows go with the erasure manifest (user_id).
 *
 * The rule: a row goes when it holds the person's id, or points (session, dunning, AI draft) at a row of
 * theirs. A name is never enough on its own, so a namesake loses nothing. These rows stay:
 *   - a sale and a move notice, which the coach needs for Money: only the name goes (step 1);
 *   - the first-payment notice and the crisis alert to staff: they name nobody.
 * Safe to repeat, and after the commit too: a row written while the deletion ran holds the id.
 */
export async function eraseFromOthersNotifications(db: Db, userIds: string[]): Promise<number> {
  if (userIds.length === 0) return 0;
  const holdsId = userIds.map((id) => `%${id}%`);
  const { COACH_NEW_PURCHASE, COACH_CLIENT_MOVED, FIRST_PAYMENT } = NotificationKind;
  const kept = [COACH_NEW_PURCHASE, COACH_CLIENT_MOVED, FIRST_PAYMENT] as string[];

  // 1. The text after the name stays ("... just bought Plan ($99.00)"); date and payload are untouched.
  const renamed = await db.$executeRaw`
    UPDATE "Notification"
       SET "body" = 'Deleted user' ||
           COALESCE(substring("body" from ' (?:just bought|has moved to another coach).*$'), '')
     WHERE "user_id" <> ALL(${userIds}::text[])
       AND "kind" IN (${COACH_NEW_PURCHASE}, ${COACH_CLIENT_MOVED})
       AND COALESCE("payload"->>'buyer_id', "payload"->>'client_id') = ANY(${userIds}::text[])
       AND "body" NOT LIKE 'Deleted user%'`;

  // 2. Notifications.
  const rows = await db.$executeRaw`
    DELETE FROM "Notification" n
     WHERE n."user_id" <> ALL(${userIds}::text[])
       AND n."kind" <> ALL(${kept}::text[])
       AND COALESCE(n."payload"->>'type', '') <> ${COMMUNITY_CRISIS_ALERT_KEY}
       AND (concat_ws(' ', n."payload"::text, n."deep_link") LIKE ANY(${holdsId}::text[])
         OR n."payload"->>'sessionId' IN (
              SELECT s."id" FROM "CoachingSession" s
               WHERE s."client_id" = ANY(${userIds}::text[]) OR s."coach_id" = ANY(${userIds}::text[]))
         OR n."payload"->>'dunningStateId' IN (
              SELECT d."id" FROM "DunningState" d JOIN "ClientPurchase" p ON p."id" = d."purchase_id"
               WHERE p."coach_user_id" = ANY(${userIds}::text[]))
         OR COALESCE(n."ai_draft_id", n."payload"->>'aiDraftId') IN (
              SELECT a."id" FROM "AiActionDraft" a
               WHERE ARRAY[a."requester_id", a."subject_user_id", a."tenant_coach_id", a."decided_by_id"]
                     && ${userIds}::text[]))`;

  // 3. Pushes, queued or sent. The morning brief's push shows the brief's first line, and the brief
  //    itself lists the people it is about.
  const pushes = await db.$executeRaw`
    DELETE FROM "PushOutbox" o
     WHERE o."user_id" <> ALL(${userIds}::text[])
       AND o."kind" <> ALL(${kept}::text[])
       AND COALESCE(o."dedupe_key", '') NOT LIKE 'community_crisis:%'
       AND (concat_ws(' ', o."dedupe_key", o."data"::text, o."context"::text) LIKE ANY(${holdsId}::text[])
         OR o."context"->>'sessionId' IN (
              SELECT s."id" FROM "CoachingSession" s
               WHERE s."client_id" = ANY(${userIds}::text[]) OR s."coach_id" = ANY(${userIds}::text[]))
         OR (o."dedupe_key" LIKE 'dunning_v2:%' AND split_part(o."dedupe_key", ':', 2) IN (
              SELECT d."id" FROM "DunningState" d JOIN "ClientPurchase" p ON p."id" = d."purchase_id"
               WHERE p."coach_user_id" = ANY(${userIds}::text[])))
         OR o."dedupe_key" IN (
              SELECT 'coach_brief:' || b."coach_id" || ':' || b."brief_date" FROM "CoachBrief" b
               WHERE concat_ws(' ', b."brief_context"::text, b."action_items"::text) LIKE ANY(${holdsId}::text[])))`;
  return renamed + rows + pushes;
}

/**
 * Message notices written before the row held the sender's id. Only in chats this person wrote in or
 * coached. The message a notice announces is the newest one in the chat at that time that its reader did
 * not write. When another person with an account wrote it, the row stays, whatever that person is called
 * now. Else a row goes when it shows this person's name, or when the message is theirs under an earlier
 * name and nobody else in that chat has the name it shows.
 * Runs before the deletion takes the name and the sender ids away. The rows are picked first, and each
 * later step reads only their chats, once: the time grows with the chats, never with rows times accounts.
 */
export async function eraseOldMessageNotices(db: Db, userId: string): Promise<number> {
  return db.$executeRaw`
    WITH picked AS MATERIALIZED (
      SELECT n."id", n."user_id" AS reader, n."created_at" AS at,
             n."payload"->>'threadId' AS chat, n."payload"->>'senderName' AS shown
        FROM "Notification" n
       WHERE n."kind" = ${NotificationKind.MESSAGE_RECEIVED}
         AND n."user_id" <> ${userId}
         AND n."payload"->>'senderId' IS NULL
         AND n."payload"->>'threadId' IN (
               SELECT m."client_id" FROM "CoachMessage" m WHERE m."sender_id" = ${userId} OR m."coach_id" = ${userId}
               UNION SELECT u."id" FROM "User" u WHERE u."coach_id" = ${userId})),
    timeline AS (
      SELECT "id", chat, reader, at, shown, NULL AS sender FROM picked
      UNION ALL
      SELECT NULL, r.chat, r.reader, m."created_at", NULL, m."sender_id"
        FROM (SELECT DISTINCT chat, reader FROM picked) r
        JOIN "CoachMessage" m ON m."client_id" = r.chat AND m."sender_id" IS DISTINCT FROM r.reader),
    -- A message and the notices up to the next message share one number.
    numbered AS (
      SELECT *, count(*) FILTER (WHERE "id" IS NULL) OVER (PARTITION BY chat, reader ORDER BY at) AS nth
        FROM timeline),
    notice AS (
      SELECT "id", chat, shown, max(sender) OVER (PARTITION BY chat, reader, nth) AS author FROM numbered),
    writer AS (
      SELECT DISTINCT m."client_id" AS chat, btrim(o."name") AS name
        FROM "CoachMessage" m JOIN "User" o ON o."id" = m."sender_id"
       WHERE m."client_id" IN (SELECT chat FROM picked) AND o."id" <> ${userId})
    DELETE FROM "Notification" d
     USING notice
      JOIN "User" x ON x."id" = ${userId}
      LEFT JOIN "User" other ON other."id" = notice.author AND other."id" <> x."id" AND other."deleted_at" IS NULL
      LEFT JOIN writer ON writer.chat = notice.chat AND writer.name = notice.shown
     WHERE d."id" = notice."id" AND notice."id" IS NOT NULL
       AND other."id" IS NULL
       AND (notice.shown = btrim(x."name") OR (notice.author = x."id" AND writer.name IS NULL))`;
}
