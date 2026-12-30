import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Matches,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { z } from 'zod';
import { joinedWords, withoutHiddenInWords } from '../safety/community-content-filter';
import { PlanContextTagSchema } from '../plan-context/plan-context.dto';
import { CommunityReactionSummarySchema } from './community-reaction.dto';
import { SpacePinSchema } from './community-space-pin.dto';

// Trim incoming body before validation so a whitespace-only payload fails the
// MinLength(1) check rather than slipping through as a "non-empty" string.
const trim = ({ value }: { value: unknown }): unknown =>
  typeof value === 'string' ? withoutHiddenInWords(value.trim()) : value;

type Place = { start: number; length: number };
/** COMMUNITY-GUARDS-BE: the places move with the hidden characters `trim` takes out of the body before and inside them. */
const placesInTrimmed = ({ value, obj }: { value: unknown; obj: { body?: unknown } }): unknown => {
  const typed = typeof obj.body === 'string' ? obj.body.trim() : '';
  const at = (n: number) => joinedWords(typed.slice(0, n)).length;
  // More than 20 are refused below, unread.
  if (!Array.isArray(value) || value.length > 20 || at(typed.length) === typed.length) return value;
  for (const p of value as Place[]) {
    if (!Number.isInteger(p?.start) || !Number.isInteger(p.length) || p.start < 0) continue;
    [p.start, p.length] = [at(p.start), at(p.start + p.length) - at(p.start)];
  }
  return value;
};

/** CHAT-PIN-BE: a title is one line of 2 to 160 characters: whole characters, as the column counts them (an emoji is
 *  one), and no control character or line break. */
const TITLE = /^[^\p{Cc}\p{Cs}\p{Zl}\p{Zp}]{2,160}$/u;
const TITLE_RULE = { message: 'title must be one line of 2 to 160 characters' };

/** COMMUNITY-MENTIONS-BE (R1): a place in UTF-16 code units of the trimmed body. Only its shape is checked here: a
 * place that does not hold is dropped at the write (community-message-mentions.ts), never a 400. */
export class MentionPlaceDto {
  @IsString()
  user_id!: string;
  @IsInt()
  start!: number;
  @IsInt()
  length!: number;
}

/** POST /community/cohorts/:cohortId/messages — send a cohort message. */
export class CreateMessageDto {
  // SC-BE3: a photo's caption is optional; a text message still needs a body.
  @ValidateIf((o: CreateMessageDto) => o.kind !== 'image' || o.body !== undefined)
  @Transform(trim)
  @IsString()
  @MinLength(1, { message: 'message body must not be empty' })
  @MaxLength(4000, { message: 'message body must be 4000 characters or fewer' })
  body!: string;

  // v2-1 plan-context tag (OPTIONAL, additive). Declared as a loose object here
  // so `forbidNonWhitelisted` accepts the field; the precise discriminated-union
  // shape is enforced by PlanContextTagSchema (Zod) in CommunityMessagesService
  // before any persistence, which raises a structured 422 on a malformed tag.
  // When FEATURE_COMMUNITY_PLAN_TAGS is off the field is dropped on send.
  @IsOptional()
  @IsObject()
  plan_context?: unknown;

  // SC-BE1: a reply (press and hold, Reply). The plain message in the same space
  // this one answers; a reply to a reply joins the first message's thread.
  @IsOptional()
  @IsUUID('4')
  parent_message_id?: string;

  // SC-PUSH: a coach's High alert (the coach of the space only, 3 a day).
  @IsOptional()
  @IsBoolean()
  high_alert?: boolean;

  // SC-BE3: a photo (FEATURE_COMMUNITY_IMAGES). The key from POST
  // .../images/upload-url and the photo's pixel size; `body` is its caption.
  @IsOptional()
  @IsIn(['text', 'image'])
  kind?: 'text' | 'image';

  @ValidateIf((o: CreateMessageDto) => o.kind === 'image')
  @IsString()
  @MaxLength(200)
  image_key?: string;

  @ValidateIf((o: CreateMessageDto) => o.kind === 'image')
  @IsInt()
  @Min(1)
  @Max(10000)
  width?: number;

  @ValidateIf((o: CreateMessageDto) => o.kind === 'image')
  @IsInt()
  @Min(1)
  @Max(10000)
  height?: number;

  // COMMUNITY-MENTIONS-BE (R1): where this text message, thread reply or photo caption names each person, at most
  // 20 places (FEATURE_COMMUNITY_MENTIONS; ignored while off).
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => MentionPlaceDto)
  @Transform(placesInTrimmed)
  mentions?: MentionPlaceDto[];

  // CHAT-PIN-BE: an announcement's title, and `pin: true` to put the message on top of the space in the same write.
  // Both from the space's coach only (403 community.message.coach_only), and never on a reply.
  @IsOptional()
  @Transform(trim)
  @Matches(TITLE, TITLE_RULE)
  title?: string | null;

  @IsOptional()
  @IsBoolean()
  pin?: boolean;

  // THREADS-BE ("Also send to Everyone"): only with parent_message_id (400). False: the reply stands in its thread
  // alone. Left out (every build before) it stands in the space's chat as well.
  @IsOptional()
  @IsBoolean()
  also_to_space?: boolean;
}

/** POST /community/cohorts/:cohortId/images/upload-url — SC-BE3. */
export class ImageUploadUrlDto {
  @IsIn(['image/jpeg'])
  mime!: 'image/jpeg';

  @IsInt()
  @Min(1)
  @Max(10 * 1024 * 1024)
  size_bytes!: number;
}

/** PATCH /community/messages/:messageId — edit own message (5-min window). */
export class EditMessageDto {
  @Transform(trim)
  @IsString()
  @MinLength(1, { message: 'message body must not be empty' })
  @MaxLength(4000, { message: 'message body must be 4000 characters or fewer' })
  body!: string;

  // COMMUNITY-MENTIONS-BE (R1): the new body's places, as on the send; left out (an older build): every place [].
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @ValidateNested({ each: true })
  @Type(() => MentionPlaceDto)
  @Transform(placesInTrimmed)
  mentions?: MentionPlaceDto[];

  // CHAT-PIN-BE: the coach's title with the new body; left out it stays, null takes it off.
  @IsOptional()
  @Transform(trim)
  @Matches(TITLE, TITLE_RULE)
  title?: string | null;
}

/** Cursor pagination query for message listings. */
export class ListMessagesQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  before?: string;

  @IsOptional()
  @IsString()
  @MaxLength(8)
  limit?: string;

  // THREADS-BE: `channel` answers first messages and the replies that were also sent to the space, and one that was not
  // when its thread's first message no longer shows; left out, every reply.
  @IsOptional()
  @IsIn(['channel'])
  view?: 'channel';
}

// ── Response schemas (Zod, matching the v1-2 .parse() convention) ──────────

// v2-2: the OPTIONAL coach ack envelope. Present ONLY when
// FEATURE_COMMUNITY_ACKS is on; absent entirely when the flag is off so the
// v1-6/v2-1 response shape is byte-for-byte preserved (back-compat /
// kill-switch invariant). Coach-side-only signals shown TO the client:
// seen/acked/replied timestamps plus the derived read-time SLA state.
export const MessageAckEnvelopeSchema = z
  .object({
    seen_at: z.string().datetime().nullable(),
    acked_at: z.string().datetime().nullable(),
    replied_at: z.string().datetime().nullable(),
    sla_state: z.enum(['within', 'warning', 'breached']),
  })
  .strict();

export type MessageAckEnvelope = z.infer<typeof MessageAckEnvelopeSchema>;

/** COMMUNITY-MENTIONS-BE (R1): a person a message names, and where (UTF-16 code units of the body). */
const PlaceSchema = z.object({ start: z.number().int(), length: z.number().int() }).strict();
const MentionSchema = z
  .object({ id: z.string(), name: z.string(), places: z.array(PlaceSchema) })
  .strict();

/** SC-BE3: a photo with a short-lived signed read URL (null when storage cannot sign it). */
const ChatImageSchema = z
  .object({
    url: z.string().nullable(),
    width: z.number().int(),
    height: z.number().int(),
    expires_at: z.string().datetime(),
  })
  .strict();

export const CommunityMessageSchema = z
  .object({
    id: z.guid(),
    cohort_id: z.guid().nullable(),
    sender_user_id: z.guid(),
    // CHAT-PIN-BE: a coach's title above the words, else null (always null on a deleted or removed row).
    title: z.string().nullable(),
    body: z.string().nullable(),
    kind: z.enum(['text', 'voice', 'system', 'image']),
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
    edited: z.boolean(),
    deleted: z.boolean(),
    // v2-1: the validated plan-context tag persisted on the row, or null when
    // the message carries no tag (the common case, and always null when the
    // FEATURE_COMMUNITY_PLAN_TAGS flag is off — the tag is dropped on send).
    plan_context: PlanContextTagSchema.nullable(),
    // v2-2: OPTIONAL coach ack envelope (see MessageAckEnvelopeSchema). Omitted
    // when FEATURE_COMMUNITY_ACKS is off; .optional() (not .nullable()) so the
    // key is simply absent in the flag-off shape.
    ack: MessageAckEnvelopeSchema.optional(),
    // VOICE-BE: the thread's first message this one replies to, or null; and on a
    // live kind 'voice' message its voice note (same id; the playable URL is
    // GET /community/voice-notes/:id), else null.
    parent_message_id: z.guid().nullable(),
    voice_note: z
      .object({
        id: z.guid(),
        duration_ms: z.number().int(),
        waveform_peaks: z.array(z.number()).nullable(),
        heard_at: z.string().datetime().nullable(),
      })
      .strict()
      .nullable(),
    // SC-BE1: on the reads (list, get one) only, like `ack` absent elsewhere. Who
    // sent the row (the voice note name rule) and, on a reply, a short quote of
    // the message it answers, or `gone` with nothing else when that message was
    // deleted or removed or its author is blocked or has left.
    sender: z
      .object({
        id: z.guid(),
        name: z.string(),
        avatar_url: z.string().nullable(),
        is_coach: z.boolean(),
      })
      .strict()
      .optional(),
    parent: z
      .object({
        id: z.guid(),
        gone: z.boolean(),
        kind: z.enum(['text', 'voice', 'system', 'image']).nullable(),
        sender_name: z.string().nullable(),
        // THREADS-BE: the coach's title of the answered message, or null (always null when it is gone).
        title: z.string().nullable(),
        snippet: z.string().nullable(),
        voice_duration_ms: z.number().int().nullable(),
        // FR-1139 (Opus C2): on a live quoted photo only, the photo as on its own row.
        image: ChatImageSchema.nullable().optional(),
      })
      .strict()
      .nullable()
      .optional(),
    // SC-BE3: on a live kind 'image' row, its photo with a short-lived signed
    // read URL (null when storage cannot sign it), else null.
    image: ChatImageSchema.nullable().optional(),
    // COMMUNITY-MENTIONS-BE (R1): whom the message names and where, as this reader may see them now; [] when it
    // names nobody, on a deleted or removed row, and while FEATURE_COMMUNITY_MENTIONS is off.
    mentions: z.array(MentionSchema).optional(),
    // CHAT-REACTIONS-READ-BE: on the reads (list, get one) only, absent elsewhere and on a row read from outside the
    // space. The reactions in the shape a tap answers, how many live replies a thread's first message has and when
    // the newest came, as this reader may count them (community-message-extras.ts); [], 0 and null on a deleted or
    // removed row, 0 and null on a reply.
    reactions: z.array(CommunityReactionSummarySchema).optional(),
    reply_count: z.number().int().nonnegative().optional(),
    last_reply_at: z.string().datetime().nullable().optional(),
    // THREADS-BE: false on a reply that was sent to its thread alone; absent on every other row.
    also_to_space: z.boolean().optional(),
  })
  .strict();

export type CommunityMessageView = z.infer<typeof CommunityMessageSchema>;

export const CommunityMessageResponseSchema = z
  .object({
    message: CommunityMessageSchema,
  })
  .strict();

export type CommunityMessageResponse = z.infer<typeof CommunityMessageResponseSchema>;

export const CommunityMessageListResponseSchema = z
  .object({
    messages: z.array(CommunityMessageSchema),
    next_before: z.string().nullable(),
    // CHAT-PIN-BE: on the first page only (no `before`); null when nothing is pinned or this reader may not see it.
    pinned: SpacePinSchema.nullable().optional(),
  })
  .strict();

export type CommunityMessageListResponse = z.infer<typeof CommunityMessageListResponseSchema>;
