import { Prisma } from '@prisma/client';

/**
 * CHALLENGE-LIST-BE: who takes part in a challenge now. The one rule for everybody a challenge names or counts, so
 * that two of its numbers can never contradict each other; a change of who stays in belongs here and nowhere else.
 *
 * In: whoever may enter its space (or its community, for a challenge of the whole one) and has not left it.
 * Out: who left the space, whom the coach took out of it, whose package for it ended, who is banned from the community,
 * who has another coach now (but in a public space), and a closed account. A space the coach archived lets nobody else
 * in, so there the people it had stay on its results: by their row, or as the coach's clients where a space needs none.
 *
 * The three are SQL, a column or a value: the community, the space (null for the whole community) and the person.
 */
export const takesPart = (
  workspace: Prisma.Sql,
  space: Prisma.Sql,
  person: Prisma.Sql,
): Prisma.Sql => Prisma.sql`(
  CASE WHEN ${space} IS NULL
       THEN app.community_workspace_open(${workspace}, ${person})
         OR EXISTS (SELECT 1 FROM "community_workspaces" own_ WHERE own_."id" = ${workspace} AND own_."coach_id" = ${person})
       ELSE app.community_can_access(${space}, ${person}, false)
         OR EXISTS (SELECT 1 FROM "community_cohorts" shut_
              LEFT JOIN "community_memberships" row_ ON row_."cohort_id" = shut_."id" AND row_."user_id" = ${person}
              WHERE shut_."id" = ${space} AND shut_."archived_at" IS NOT NULL AND (row_."status" = 'active'
                OR (row_."id" IS NULL AND shut_."visibility" IN ('clients', 'package'))))
       END
  AND app.community_author_stays(${workspace}, ${space}, ${person})
  AND app.community_author_unbanned(${workspace}, ${person})
  AND NOT EXISTS (SELECT 1 FROM "community_space_reads" left_
    WHERE left_."cohort_id" = ${space} AND left_."user_id" = ${person} AND left_."left_at" IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM "User" closed_ WHERE closed_."id" = ${person} AND closed_."deleted_at" IS NOT NULL))`;
