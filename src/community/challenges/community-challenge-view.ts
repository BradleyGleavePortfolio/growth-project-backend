import { z } from 'zod';
import {
  ChallengeListResponseSchema,
  ChallengeResponseSchema,
  ChallengeSchema,
  LeaderboardResponseSchema,
  LeaderboardRowSchema,
  ParticipationSchema,
} from './community-challenges.dto';

/**
 * CHALLENGE-LIST-BE: what the new challenge pages show without opening anything: my own progress, who set the
 * challenge, its space, and how many people share.
 *
 * The phone version in the store reads the challenge answers strictly (`.strict()` in its
 * src/api/communityChallengesApi.ts): one key it does not know and the page fails. So every key here goes out only to
 * a phone that sends this header with "2". Without it the answers are today's.
 */
export const CHALLENGE_VIEW_HEADER = 'x-client-challenge-view';
export const showsChallengeView = (header: string | undefined): boolean => header === '2';

/** A challenge as its card and its page show it. `space` is null for one of the whole community. */
const ChallengeCardSchema = ChallengeSchema.extend({
  // first_name: null when none is saved (savedNameOrNull), so a page can say it in words of its own.
  created_by: z.object({ first_name: z.string().nullable(), is_coach: z.boolean() }).strict(),
  space: z.object({ id: z.guid(), name: z.string() }).strict().nullable(),
});

/** How many share their progress, of the people the caller may see. A number only: never who. */
const SharingCountSchema = z.number().int().nonnegative();

/** CHALLENGE-LIFE-BE: a challenge in three numbers ("18 of 24 joined", "3 reached the goal"), only in the answers of the
 *  community's own coach (CommunityChallengesRepository.crowds). Never who has not joined or fell short. */
const CrowdKeys = {
  joined_count: z.number().int().nonnegative().optional(),
  finished_count: z.number().int().nonnegative().optional(),
  can_join_count: z.number().int().nonnegative().optional(),
  taken_out_count: z.number().int().nonnegative().optional(), // CHALLENGE-STAY-BE: in none of the three
};

export const ChallengeListViewSchema = ChallengeListResponseSchema.extend({
  challenges: z.array(
    // The caller's own participation, null when not joined.
    ChallengeCardSchema.extend({
      my_participation: ParticipationSchema.nullable(),
      ...CrowdKeys,
    }),
  ),
});
export type ChallengeListView = z.infer<typeof ChallengeListViewSchema>;

export const ChallengeViewSchema = ChallengeResponseSchema.extend({
  challenge: ChallengeCardSchema.extend({ sharing_count: SharingCountSchema, ...CrowdKeys }),
});
export type ChallengePageView = z.infer<typeof ChallengeViewSchema>;

/** CHALLENGE-STAY-BE: somebody the coach has taken out of a challenge, and since when. */
const TakenOutSchema = z
  .object({ user_id: z.string(), removed_at: z.string().nullable() })
  .strict();

export const TakenOutResponseSchema = z.object({ participant: TakenOutSchema }).strict();
export type TakenOutResponse = z.infer<typeof TakenOutResponseSchema>;

export const LeaderboardViewSchema = LeaderboardResponseSchema.extend({
  // Only for the community's own coach: who is out, so that they can be let back in.
  taken_out: z
    .array(
      TakenOutSchema.extend({ name: z.string().nullable(), avatar_url: z.string().nullable() }),
    )
    .optional(),
  // Also when `available` is false: the number is all that a person who does not share is told.
  sharing_count: SharingCountSchema,
  // The name and photo by the space chat's rule: a first name, in full where every client of the coach is; null when
  // none is saved.
  rows: z.array(
    LeaderboardRowSchema.extend({
      name: z.string().nullable(),
      avatar_url: z.string().nullable(),
    }),
  ),
});
export type LeaderboardView = z.infer<typeof LeaderboardViewSchema>;
