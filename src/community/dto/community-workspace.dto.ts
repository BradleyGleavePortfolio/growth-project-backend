import { Transform } from 'class-transformer';
import { Matches } from 'class-validator';
import { z } from 'zod';
import { checkCommunityText, withoutHiddenInWords } from '../safety/community-content-filter';

// Path-param input schema. Server never trusts client query params for tenant
// scope (gap G14) — only the resource id in the path is accepted here.
export const CommunityWorkspaceParamsSchema = z
  .object({
    workspaceId: z.guid(),
  })
  .strict();

export type CommunityWorkspaceParams = z.infer<typeof CommunityWorkspaceParamsSchema>;

// COMMUNITY-NAME-BE: one rule for a community's name, typed by the coach or offered to them. Trimmed, inner spaces
// made one; then 2 to 60 characters, at least one of them visible, none a line break, another control character or
// half a picture character (the database refuses half of one).
const NAME_SPACES = /[^\S\n\v\f\r\u2028\u2029]+/g;
const NAME_RULE = /^(?=.*[\p{L}\p{N}\p{P}\p{S}])[^\p{Cc}\p{Cs}\u2028\u2029]{2,60}$/u;
const CONTROL = /[^\P{Cc}\s]/u; // refused, so never taken out
const tidyName = (name: string): string =>
  (CONTROL.test(name) ? name : withoutHiddenInWords(name.trim())).replace(NAME_SPACES, ' ');

/** PATCH /community/workspaces/:workspaceId: the name and nothing else (no switch for member DMs, owner 203-D80). */
export class RenameWorkspaceDto {
  @Transform(({ value }: { value: unknown }) =>
    typeof value === 'string' ? tidyName(value) : value,
  )
  @Matches(NAME_RULE, { message: 'Use 2 to 60 characters.' })
  name!: string;
}

/** The coach's business name as a name for the community, or null when it is not set or would be refused. */
export function suggestedWorkspaceName(businessName: string | null | undefined): string | null {
  const name = tidyName(businessName ?? '');
  return NAME_RULE.test(name) && checkCommunityText(name).allowed ? name : null;
}

export const CommunityWorkspaceResponseSchema = z
  .object({
    feature_flag_state: z.enum(['enabled', 'disabled']),
    id: z.guid(),
    name: z.string(),
    owner_coach_user_id: z.guid(),
    dm_enabled_default: z.boolean(),
    created_at: z.string().datetime(),
    access: z.enum(['owner', 'member', 'forbidden']),
    // COMMUNITY-NAME-BE: false while the name is still the one from set-up.
    named: z.boolean(),
    // Null for a caller in a block with the coach, either way. first_name is null when no real name is saved.
    coach: z
      .object({
        id: z.string(),
        first_name: z.string().nullable(),
        photo_url: z.string().nullable(),
      })
      .strict()
      .nullable(),
    // The community's own coach alone; for anybody else the key is absent.
    suggested_name: z.string().nullable().optional(),
  })
  .strict();

export type CommunityWorkspaceResponse = z.infer<typeof CommunityWorkspaceResponseSchema>;
