import { Prisma } from '@prisma/client';

/** The person `them_` has another coach now than the community `own_`, or none. */
const AWAY = Prisma.sql`them_."coach_id" IS DISTINCT FROM own_."coach_id"`;

/**
 * Whether a package that opens the space `shut_` was still the person's when the space was archived, or when they got
 * another coach (the move itself ends the plan: ClientPurchase.moved_away_at): it ended later, or not yet. An end the
 * server keeps no date of (a refund) counts as before it. The days to pay a failed bill are not an end.
 */
const hadPackage = (person: Prisma.Sql): Prisma.Sql => Prisma.sql`EXISTS (
  SELECT 1 FROM "community_cohort_packages" link_
  JOIN "ClientPurchase" had_ ON had_."package_id" = link_."package_id" AND had_."client_user_id" = ${person}
  LEFT JOIN "DunningState" due_ ON due_."purchase_id" = had_."id" AND due_."status" <> 'resolved'
  WHERE link_."cohort_id" = shut_."id"
    AND COALESCE(
      LEAST(shut_."archived_at" AT TIME ZONE 'UTC', CASE WHEN ${AWAY} THEN had_."moved_away_at" END),
      now() AT TIME ZONE 'UTC') < LEAST(due_."locked_out_at", CASE
      WHEN had_."entitlement_active" AND had_."status" IN ('past_due', 'unpaid') AND due_."status" = 'active' THEN 'infinity'
      WHEN had_."entitlement_active" THEN COALESCE(had_."access_expires_at", 'infinity')
      WHEN had_."status" = 'canceled'
        THEN COALESCE(CASE WHEN had_."cancel_at_period_end" THEN had_."current_period_end" END, had_."canceled_at") END))`;

/**
 * CHALLENGE-LIST-BE: who takes part in a challenge now. The one rule for everybody a challenge names or counts, so
 * that two of its numbers can never contradict each other; a change of who stays in belongs here and nowhere else.
 *
 * In: whoever may enter its space (or its community, for a challenge of the whole one) and has not left it.
 * CHALLENGE-STAY-BE: and who `joined` this challenge and then got another coach, or none. They keep the challenge, and
 * nothing else of that community: only the challenge's own reads and writes ask this rule, every other door asks
 * app.community_can_access, which stays shut.
 * Out: who left the space, whom the coach took out of it, whose package for it ended, who is banned from the community
 * or in a block with its coach, and a closed account. A space the coach archived lets nobody else
 * in, so there the people it had stay on its results: by the row the archive itself closed (the same moment on both),
 * or as the coach's clients where a space needs none; in a package space only who still had a package at that moment.
 *
 * The three are SQL, a column or a value: the community, the space (null for the whole community) and the person.
 * `joined` says that the person has a row in the challenge that is asked about.
 */
export const takesPart = (
  workspace: Prisma.Sql,
  space: Prisma.Sql,
  person: Prisma.Sql,
  joined: boolean,
): Prisma.Sql => Prisma.sql`(
  CASE WHEN ${space} IS NULL
       THEN app.community_workspace_open(${workspace}, ${person})
         OR EXISTS (SELECT 1 FROM "community_workspaces" own_ JOIN "User" them_ ON them_."id" = ${person}
              WHERE own_."id" = ${workspace} AND (own_."coach_id" = them_."id" OR (${joined} AND ${AWAY})))
       ELSE app.community_can_access(${space}, ${person}, false)
         OR EXISTS (SELECT 1 FROM "community_cohorts" shut_
              JOIN "community_workspaces" own_ ON own_."id" = shut_."workspace_id"
              JOIN "User" them_ ON them_."id" = ${person}
              LEFT JOIN "community_memberships" row_ ON row_."cohort_id" = shut_."id" AND row_."user_id" = ${person}
              WHERE shut_."id" = ${space} AND (shut_."archived_at" IS NOT NULL OR (${joined} AND ${AWAY}))
                AND (row_."status" = 'active' OR row_."removed_at" = shut_."archived_at"
                  OR (row_."id" IS NULL AND shut_."visibility" IN ('clients', 'package')))
                AND (shut_."visibility" <> 'package' OR row_."role" <> 'student' OR ${hadPackage(person)}))
       END
  AND (${joined} OR app.community_author_stays(${workspace}, ${space}, ${person}))
  AND app.community_author_unbanned(${workspace}, ${person})
  AND NOT EXISTS (SELECT 1 FROM "community_workspaces" shy_
    WHERE shy_."id" = ${workspace} AND app.users_in_block(shy_."coach_id", ${person}))
  AND NOT EXISTS (SELECT 1 FROM "community_space_reads" left_
    WHERE left_."cohort_id" = ${space} AND left_."user_id" = ${person} AND left_."left_at" IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM "User" closed_ WHERE closed_."id" = ${person} AND closed_."deleted_at" IS NOT NULL))`;
