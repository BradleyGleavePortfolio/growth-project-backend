/**
 * COMMUNITY-ACTIVITY-BE (agent alm; 203-D62, #203-E124; it feeds S2_c11_activity): the Activity feed's query, body
 * and answers. The phone (COACH-COMMUNITY-ACTIVITY-M) writes every word on a row from `kind`, the actor's name and
 * the space's name ("{name} replied in a thread you are in", "{coach} posted in {space}", "{name} mentioned you in
 * {space}"); the server sends data only, never a sentence.
 */
import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';

export const ACTIVITY_FILTERS = ['all', 'mentions', 'replies'] as const;
export type ActivityFilter = (typeof ACTIVITY_FILTERS)[number];
/** What made the row: a mention of the person (COMMUNITY-MENTIONS-BE fills it), a reply in a thread they are in,
 *  or the coach's post in an Announcements space. One message is one row; mention wins over reply. */
export const ACTIVITY_KINDS = ['mention', 'reply', 'announcement'] as const;
export type ActivityKind = (typeof ACTIVITY_KINDS)[number];
export const ACTIVITY_PAGE_DEFAULT = 30;
export const ACTIVITY_PAGE_MAX = 50;
/** How much of a message a row shows: the reply quote's length (community-messages.service.ts QUOTE_CHARS). */
export const EXCERPT_CHARS = 120;

/** An id as a query or body names it. */
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** next_before: the last row's time in microseconds since the epoch (the stored precision, so two rows written in
 *  one millisecond never skip or repeat across pages) and its id, the tie-break. */
export const CURSOR =
  /^(\d{1,17}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export const ActivityQuerySchema = z
  .object({
    filter: z.enum(ACTIVITY_FILTERS).default('all'),
    before: z.string().regex(CURSOR).optional(),
    limit: z.coerce.number().int().min(1).max(ACTIVITY_PAGE_MAX).default(ACTIVITY_PAGE_DEFAULT),
    workspace_id: z.string().regex(UUID).optional(),
  })
  .strict();
export type ActivityQuery = z.infer<typeof ActivityQuerySchema>;

export const ActivityReadBodySchema = z
  .object({ workspace_id: z.string().regex(UUID).optional() })
  .strict();

const INVALID = { error: 'invalid_query', code: 'community.activity.invalid_query' } as const;

/** The query or body, or 400 community.activity.invalid_query (before anything is read or written). */
export function parseActivityInput<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.infer<S> {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) throw new BadRequestException(INVALID);
  return parsed.data;
}

/** A person as a row names them: the name as the chat shows it to this reader. */
export const ActorSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    is_coach: z.boolean(),
    avatar_url: z.string().nullable(),
  })
  .strict();

export const ActivityItemSchema = z
  .object({
    id: z.string(), // the message id
    kind: z.enum(ACTIVITY_KINDS),
    created_at: z.string(),
    unread: z.boolean(),
    workspace_id: z.string(),
    space: z
      .object({ id: z.string(), name: z.string(), kind: z.enum(['chat', 'announcement']) })
      .strict(),
    message: z
      .object({
        kind: z.enum(['text', 'voice', 'image']),
        excerpt: z.string().nullable(),
        voice_duration_ms: z.number().int().nullable(),
      })
      .strict(),
    /** The thread's first message for a reply (the phone opens that thread); null for a first message. */
    thread_message_id: z.string().nullable(),
    actor: ActorSchema,
  })
  .strict();
export type ActivityItem = z.infer<typeof ActivityItemSchema>;

export const ActivityPageSchema = z
  .object({
    filter: z.enum(ACTIVITY_FILTERS),
    items: z.array(ActivityItemSchema),
    next_before: z.string().nullable(),
    /** The Activity segment's badge: unread rows of every kind (whatever the filter), at most 99. */
    unread_count: z.number().int().min(0).max(99),
    /** COMMUNITY-MENTIONS-BE: true while the Mentions filter is served (FEATURE_COMMUNITY_MENTIONS); the phone shows
     *  its chip only then. */
    mentions: z.boolean(),
  })
  .strict();
export type ActivityPage = z.infer<typeof ActivityPageSchema>;

export const ActivityReadSchema = z
  .object({ read_at: z.string(), unread_count: z.number().int().min(0).max(99) })
  .strict();
export type ActivityRead = z.infer<typeof ActivityReadSchema>;

/** A row's one-line excerpt: the first EXCERPT_CHARS characters of its words (whole characters, so an emoji is
 *  never split), none for a voice message or a message with no words. */
export function excerptOf(kind: string, body: string | null): string | null {
  if (kind === 'voice' || !body || body.trim() === '') return null;
  return Array.from(body).slice(0, EXCERPT_CHARS).join('');
}

export function activityCursor(row: { us: string; id: string }): string {
  return `${row.us}:${row.id}`;
}

export function parseActivityCursor(before: string | undefined): { us: string; id: string } | null {
  const m = before ? CURSOR.exec(before) : null;
  return m ? { us: m[1], id: m[2] } : null;
}
