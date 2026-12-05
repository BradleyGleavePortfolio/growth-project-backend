import { IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import { Transform } from 'class-transformer';
import { z } from 'zod';

const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? value.trim() : value;

/** POST /community/dms/threads — open (or fetch) a 1:1 thread. */
export class CreateDmThreadDto {
  @IsUUID()
  recipient_user_id!: string;
}

/** POST /community/dms/threads/:threadId/messages — send a DM. */
export class SendDmDto {
  @Transform(trim)
  @IsString()
  @MinLength(1, { message: 'DM body must not be empty' })
  @MaxLength(4000, { message: 'DM body must be 4000 characters or fewer' })
  body!: string;

  // DM-PARITY-REPLY-BE (203-D67): a reply, as space chat's SendMessageDto. A live message of the same DM that this
  // one answers; a reply to a reply joins the first message's thread.
  @IsOptional()
  @IsUUID('4')
  parent_message_id?: string;
}

/** DM-PARITY-READ-BE (203-D67): POST .../dms/:recipientId/read, space chat's MarkSpaceReadDto: the message read up to. */
export class MarkDmReadDto {
  @IsUUID()
  message_id!: string;
}

// ── Response schemas (Zod) ─────────────────────────────────────────────────

export const CommunityDmThreadSchema = z
  .object({
    thread_id: z.string(),
    workspace_id: z.guid(),
    other_user_id: z.guid(),
    // COMMUNITY-DM-FORMER-REACH-BE: the other person's stored name on the workspace coach's own list; null elsewhere.
    other_display_name: z.string().nullable(),
    created_at: z.string().datetime().nullable(),
    last_message_at: z.string().datetime().nullable(),
    // DM-PARITY-READ-BE: on GET .../dms only, the caller's unread messages in the thread (capped at 99, as a space row).
    unread_count: z.number().int().nonnegative().optional(),
  })
  .strict();

export type CommunityDmThreadView = z.infer<typeof CommunityDmThreadSchema>;

export const CommunityDmThreadResponseSchema = z
  .object({ thread: CommunityDmThreadSchema })
  .strict();
export type CommunityDmThreadResponse = z.infer<typeof CommunityDmThreadResponseSchema>;

export const CommunityDmThreadListResponseSchema = z
  .object({ threads: z.array(CommunityDmThreadSchema) })
  .strict();
export type CommunityDmThreadListResponse = z.infer<typeof CommunityDmThreadListResponseSchema>;

/** DM-PARITY-REPLY-BE (203-D67): a reply's quote, the phone's ParentSchema (space-chat/spaceChatApi.ts) key for key, as
 *  space chat's `parent` (community-message.dto.ts) without the photo key (a DM has no photo). `gone` and the id alone
 *  when the quoted message is deleted or no longer stored. */
export const CommunityDmParentSchema = z
  .object({
    id: z.guid(),
    gone: z.boolean(),
    kind: z.enum(['text', 'voice', 'system', 'image']).nullable(),
    sender_name: z.string().nullable(),
    snippet: z.string().nullable(),
    voice_duration_ms: z.number().int().nullable(),
  })
  .strict();

export type CommunityDmParentView = z.infer<typeof CommunityDmParentSchema>;

export const CommunityDmMessageSchema = z
  .object({
    id: z.guid(),
    thread_id: z.string(),
    sender_user_id: z.guid(),
    recipient_user_id: z.guid(),
    body: z.string().nullable(),
    created_at: z.string().datetime(),
    deleted: z.boolean(),
    // DM-PARITY-REPLY-BE: the quoted message on a reply; null on a message that is no reply, or is deleted.
    parent: CommunityDmParentSchema.nullable(),
  })
  .strict();

export type CommunityDmMessageView = z.infer<typeof CommunityDmMessageSchema>;

export const CommunityDmMessageResponseSchema = z
  .object({ message: CommunityDmMessageSchema })
  .strict();
export type CommunityDmMessageResponse = z.infer<typeof CommunityDmMessageResponseSchema>;

export const CommunityDmMessageListResponseSchema = z
  .object({ messages: z.array(CommunityDmMessageSchema) })
  .strict();
export type CommunityDmMessageListResponse = z.infer<typeof CommunityDmMessageListResponseSchema>;

/** DM-PARITY-READ-BE (203-D67): a person's read line in one DM, the space read line's shape (the phone's ReadSchema,
 *  space-chat/spaceChatApi.ts): the stored time of the message read up to and its id, both null before the first read. */
export const CommunityDmReadSchema = z
  .object({
    last_read_at: z.string().datetime().nullable(),
    last_read_message_id: z.guid().nullable(),
  })
  .strict();
export type CommunityDmReadView = z.infer<typeof CommunityDmReadSchema>;
