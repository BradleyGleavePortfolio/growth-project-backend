/**
 * THREADS-BE: the queries, the body and the answers of the threads a person is in (S2_c01_home, S2_c03_thread). Data
 * only: the phone writes every word ("Threads, 2 new", "4 replies") from the numbers and names.
 */
import { BadRequestException } from '@nestjs/common';
import { z } from 'zod';
import { ActorSchema, CURSOR, UUID } from '../activity/community-activity.dto';
import { MessageRowSchema } from '../messages/community-messages.service';

export const THREADS_PAGE_DEFAULT = 30;
export const THREADS_PAGE_MAX = 50;
/** The page of one thread, as the chat's page. */
export const REPLIES_PAGE_DEFAULT = 50;
export const REPLIES_PAGE_MAX = 100;

const limit = (max: number, fallback: number) =>
  z.coerce.number().int().min(1).max(max).default(fallback);

export const ThreadsQuerySchema = z
  .object({
    workspace_id: z.string().regex(UUID).optional(),
    before: z.string().regex(CURSOR).optional(),
    limit: limit(THREADS_PAGE_MAX, THREADS_PAGE_DEFAULT),
  })
  .strict();

export const RepliesQuerySchema = z
  .object({
    after: z.string().regex(CURSOR).optional(),
    limit: limit(REPLIES_PAGE_MAX, REPLIES_PAGE_DEFAULT),
  })
  .strict();

export const ThreadReadBodySchema = z.object({ message_id: z.string().regex(UUID) }).strict();

/** The query or body, or 400 community.threads.invalid_query (before anything is read or written). */
export function parseThreadsInput<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.infer<S> {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success)
    throw new BadRequestException({
      error: 'invalid_query',
      code: 'community.threads.invalid_query',
    });
  return parsed.data;
}

const SpaceSchema = z
  .object({ id: z.string(), name: z.string(), kind: z.enum(['chat', 'announcement', 'section']) })
  .strict();

/** One thread of the list: its first message, and its replies as this person may count them. */
export const ThreadItemSchema = z
  .object({
    thread_message_id: z.string(),
    workspace_id: z.string(),
    space: SpaceSchema,
    author: ActorSchema,
    kind: z.enum(['text', 'voice', 'image']),
    title: z.string().nullable(),
    excerpt: z.string().nullable(),
    reply_count: z.number().int().positive(),
    last_reply_at: z.string(),
    last_reply_author: ActorSchema,
    /** The replies that are new to the person, at most 99, and the oldest of them; 0 and null in a muted thread. */
    new_count: z.number().int().min(0).max(99),
    first_new_id: z.string().nullable(),
    muted: z.boolean(),
  })
  .strict();
export type ThreadItem = z.infer<typeof ThreadItemSchema>;

export const ThreadListSchema = z
  .object({
    threads: z.array(ThreadItemSchema),
    next_before: z.string().nullable(),
    /** How many threads (of all of them, not of this page) have something new, muted ones left out. */
    new_threads: z.number().int().nonnegative(),
  })
  .strict();
export type ThreadList = z.infer<typeof ThreadListSchema>;

/** One thread: the first message, or null when it is gone, and its replies, oldest first, in the chat's own shape. */
export const ThreadPageSchema = z
  .object({
    thread_message_id: z.string(),
    space: SpaceSchema,
    root: MessageRowSchema.nullable(),
    replies: z.array(MessageRowSchema),
    /** The live replies as this person may count them, the number under the first message in the chat. */
    reply_count: z.number().int().nonnegative(),
    next_after: z.string().nullable(),
  })
  .strict();
export type ThreadPage = z.infer<typeof ThreadPageSchema>;

export const ThreadReadSchema = z
  .object({ thread_message_id: z.string(), last_read_at: z.string() })
  .strict();
export type ThreadRead = z.infer<typeof ThreadReadSchema>;
