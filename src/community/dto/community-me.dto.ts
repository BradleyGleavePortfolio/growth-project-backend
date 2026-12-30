import { z } from 'zod';
import { FullNameChoiceSchema } from '../full-name-choice';

export const CommunityNotifyLevelSchema = z.enum(['live', 'digest', 'quiet']);
export type CommunityNotifyLevel = z.infer<typeof CommunityNotifyLevelSchema>;

// Membership role surfaced in the API. Gap G14: every UI-bound string says
// `client`, never `student` — the schema enum value `student` stays internal.
// The schema enum is `coach | assistant | student`; the API collapses
// `assistant` into `coach` and adds `owner` for the platform owner.
export const CommunityMemberRoleSchema = z.enum(['client', 'coach', 'owner']);
export type CommunityMemberRole = z.infer<typeof CommunityMemberRoleSchema>;

export const CommunityMeMembershipSchema = z
  .object({
    id: z.guid(),
    role: CommunityMemberRoleSchema,
    notify_level: CommunityNotifyLevelSchema,
    dm_enabled_effective: z.boolean(),
    last_read_message_at: z.string().datetime().nullable(),
    joined_at: z.string().datetime(),
  })
  .strict();

export const CommunityMeResponseSchema = z
  .object({
    feature_flag_state: z.enum(['enabled', 'disabled']),
    workspace_id: z.guid().nullable(),
    membership: CommunityMeMembershipSchema.nullable(),
    unread: z
      .object({
        cohort_messages: z.number().int().nonnegative(),
        dm_messages: z.number().int().nonnegative(),
        mentions: z.number().int().nonnegative(),
      })
      .strict(),
    flags: z
      .object({
        community_api: z.boolean(),
        community_dm: z.boolean(),
        community_realtime: z.boolean(),
        community_push: z.boolean(),
        community_telemetry: z.boolean(),
      })
      .strict(),
    // COMMUNITY-DM-FORMER-REACH-BE: a community where the caller keeps a DM thread with its coach as a former client
    // (formerClientArm 'open'); [] for coaches, the owner and with DMs switched off. DM-FORMER-COACH-BE (owner
    // #ALM-E12): at most one, the coach she moved away from last, with his stored name (trimmed; null when blank).
    former_coach_dms: z
      .array(
        z
          .object({
            workspace_id: z.guid(),
            coach_user_id: z.guid(),
            coach_display_name: z.string().nullable(),
          })
          .strict(),
      )
      .max(1),
    // COACH-SPACE-SETTINGS-BE: the welcome card (S2_d1_first) for the coach: true while his community's spaces not
    // deleted are exactly its two default spaces and he has written nothing in it. Absent otherwise (read it as false),
    // so every other /me answer stays as it was.
    first_run: z.literal(true).optional(),
    // NAMES-OPT-IN: what a client answered to "Show my full name"; absent when there is nothing to choose.
    full_name_choice: FullNameChoiceSchema.optional(),
  })
  .strict();

export type CommunityMeResponse = z.infer<typeof CommunityMeResponseSchema>;
