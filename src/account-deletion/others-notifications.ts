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
 * coached: a row goes when it shows their name, or when the message it announces (the newest one in the
 * chat at that time) is theirs under an earlier name. If that message is by a namesake, the row stays.
 * Runs before the deletion takes the name and the sender ids away.
 */
export async function eraseOldMessageNotices(db: Db, userId: string): Promise<number> {
  return db.$executeRaw`
    WITH notice AS (
      SELECT n."id", n."payload"->>'threadId' AS chat, n."payload"->>'senderName' AS shown, btrim(x."name") AS name,
             (SELECT m."sender_id" FROM "CoachMessage" m
               WHERE m."client_id" = n."payload"->>'threadId'
                 AND m."sender_id" IS DISTINCT FROM n."user_id" AND m."created_at" <= n."created_at"
               ORDER BY m."created_at" DESC LIMIT 1) AS author
        FROM "Notification" n JOIN "User" x ON x."id" = ${userId}
       WHERE n."kind" = ${NotificationKind.MESSAGE_RECEIVED}
         AND n."user_id" <> ${userId}
         AND n."payload"->>'senderId' IS NULL
         AND n."payload"->>'threadId' IN (
               SELECT m."client_id" FROM "CoachMessage" m WHERE m."sender_id" = ${userId} OR m."coach_id" = ${userId}
               UNION SELECT u."id" FROM "User" u WHERE u."coach_id" = ${userId}))
    DELETE FROM "Notification" d USING notice
     WHERE d."id" = notice."id"
       AND ((notice.shown = notice.name AND NOT EXISTS (
              SELECT 1 FROM "User" o
               WHERE o."id" = notice.author AND o."id" <> ${userId} AND btrim(o."name") = notice.name))
         OR (notice.author = ${userId} AND NOT EXISTS (
              SELECT 1 FROM "CoachMessage" m JOIN "User" o ON o."id" = m."sender_id"
               WHERE m."client_id" = notice.chat AND o."id" <> ${userId} AND btrim(o."name") = notice.shown)))`;
}
