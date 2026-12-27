import { z } from 'zod';
import { CommunityMemberRoleSchema, CommunityNotifyLevelSchema } from './community-me.dto';
import { SpacePinSchema } from './community-space-pin.dto';
import { POSTING_POLICIES, SPACE_KINDS, SPACE_VISIBILITIES } from '../cohorts/community-cohort.dto';
import type { NotifyMode } from '../space-reads/community-space-reads.service';

export const CommunityCohortParamsSchema = z
  .object({
    cohortId: z.guid(),
  })
  .strict();

export type CommunityCohortParams = z.infer<typeof CommunityCohortParamsSchema>;

/** SC-PURPOSE-BE: a space's purpose as members read it. The coach writes it (trimmed, up to
 *  2,000 characters); none, or a cleared one (""), reads as null. */
export function spacePurpose(stored: string | null | undefined): string | null {
  return stored && stored.trim() !== '' ? stored : null;
}

// SC-PURPOSE-BE: string or null, always present on both space reads (getCohorts and
// getCohort fill it with spacePurpose).
const SpacePurposeSchema = z.string().nullable();

/** CHALLENGE-LIST-BE, on both space reads: when a program runs ("Week 2 of 8"; null when not set), and how loud the
 *  space is for the caller now (notifySettingOf's effective_mode: their choice, or mute_all while a silence runs). */
const SpaceStandingSchema = z.object({
  starts_at: z.string().datetime().nullable(),
  ends_at: z.string().datetime().nullable(),
  notify_mode: z.enum(['all', 'mute_low', 'mute_all'] as const satisfies readonly NotifyMode[]),
});

const CommunityCohortSummarySchema = z
  .object({
    id: z.guid(),
    workspace_id: z.guid(),
    name: z.string(),
    is_default: z.boolean(),
    is_default_space: z.boolean(), // COACH-SPACE-SETTINGS-BE: made when the community was set up
    replies_enabled: z.boolean(), // COACH-SPACE-SETTINGS-BE: the coach's Replies in threads switch
    kind: z.enum(SPACE_KINDS),
    posting_policy: z.enum(POSTING_POLICIES),
    visibility: z.enum(SPACE_VISIBILITIES),
    description: SpacePurposeSchema,
    member_count: z.number().int().nonnegative(),
    my_role: CommunityMemberRoleSchema,
    unread_count: z.number().int().min(0).max(99).optional(), // SC-BE2: on GET /community/cohorts rows; 99 = 99+
    // COMMUNITY-LAYERS-BE: the section a row sits in when that section is in the same answer, else null (top
    // level), and its order among its siblings.
    parent_id: z.guid().nullable(),
    sort_order: z.number().int(),
    // COACH-LIST-PACKAGE-IDS-BE (#203-D73): the space's package ids, the rule of GET /community/cohorts/:cohortId
    // (C6-ACCESS): the coach of its community and the owner role only; null to everyone else.
    package_ids: z.array(z.string()).nullable(),
    ...SpaceStandingSchema.shape,
  })
  .strict();

/** LOCKED-SECTIONS-BE (Style 3): a live space or section of her coach's community that she cannot open: its id, name,
 *  kind, place and why (CONTRACT 7422710243). Strict at every level, so nothing else of a locked row is ever sent. */
export const LockedSpaceSchema = z
  .object({
    id: z.guid(),
    name: z.string(),
    kind: z.enum(SPACE_KINDS),
    parent_id: z.guid().nullable(),
    sort_order: z.number().int(),
    lock_reason: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('package'),
          packages: z.array(z.object({ id: z.string(), name: z.string() }).strict()).min(1),
        })
        .strict(),
      z.object({ kind: z.literal('chosen') }).strict(),
    ]),
  })
  .strict();

export const CommunityCohortListResponseSchema = z
  .object({
    feature_flag_state: z.enum(['enabled', 'disabled']),
    cohorts: z.array(CommunityCohortSummarySchema),
    locked: z.array(LockedSpaceSchema).optional(), // LOCKED-SECTIONS-BE: a client's answer only
  })
  .strict();

export type CommunityCohortListResponse = z.infer<typeof CommunityCohortListResponseSchema>;

export const CommunityCohortResponseSchema = z
  .object({
    feature_flag_state: z.enum(['enabled', 'disabled']),
    id: z.guid(),
    workspace_id: z.guid(),
    name: z.string(),
    is_default: z.boolean(),
    is_default_space: z.boolean(), // COACH-SPACE-SETTINGS-BE: made when the community was set up
    replies_enabled: z.boolean(), // COACH-SPACE-SETTINGS-BE: the coach's Replies in threads switch
    kind: z.enum(SPACE_KINDS),
    posting_policy: z.enum(POSTING_POLICIES),
    visibility: z.enum(SPACE_VISIBILITIES),
    description: SpacePurposeSchema,
    package_ids: z.array(z.string()).nullable(), // C6-ACCESS: the coach's view only; null to a member
    member_count: z.number().int().nonnegative(),
    pinned: SpacePinSchema.nullable(), // CHAT-PIN-BE: as on the first page of the space's messages
    created_at: z.string().datetime(),
    ...SpaceStandingSchema.shape,
    my_membership: z
      .object({
        id: z.guid(),
        notify_level: CommunityNotifyLevelSchema,
        last_read_message_at: z.string().datetime().nullable(),
        joined_at: z.string().datetime(),
      })
      .strict()
      .nullable(),
  })
  .strict();

export type CommunityCohortResponse = z.infer<typeof CommunityCohortResponseSchema>;
