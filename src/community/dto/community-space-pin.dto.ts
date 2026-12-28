import { IsUUID } from 'class-validator';
import { z } from 'zod';

/** PUT /community/cohorts/:cohortId/pin — CHAT-PIN-BE: the message to put on top of the space. */
export class PinMessageDto {
  @IsUUID()
  message_id!: string;
}

/** CHAT-PIN-BE: the message on top of a space, as this reader may see it (community-space-pin.service.ts). */
export const SpacePinSchema = z
  .object({
    message_id: z.guid(),
    title: z.string().nullable(),
    excerpt: z.string().nullable(),
    kind: z.enum(['text', 'voice', 'system', 'image']),
    pinned_at: z.string().datetime(),
  })
  .strict();

export type SpacePin = z.infer<typeof SpacePinSchema>;
