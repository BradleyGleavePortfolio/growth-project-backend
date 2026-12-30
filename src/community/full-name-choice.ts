/**
 * NAMES-OPT-IN (the owner, 12-30: "if they opt in + agree to show their name"): a client's one yes or no to showing the
 * full name to the coach's other clients. GET /community/me carries it (full_name_choice), PUT /community/me/full-name
 * sets it, and fullNamesFor (community-space-access.ts) is the one place that reads it for other people.
 *
 * The answer is about the coach the question named with its `mark` ("User".full_name_coach_id). Every change of coach
 * ends it (the trigger of 20270502015850), so a client who comes back is asked again. There is something to choose only
 * for a client whose coach has a space open to all of the coach's clients that lets them in, and whose stored name is a
 * real one of two words or more; everybody else gets null.
 */
import { createHash } from 'crypto';
import { NotFoundException } from '@nestjs/common';
import { IsBoolean, IsString } from 'class-validator';
import { z } from 'zod';
import { realNameOrEmpty } from '../common/person-name';
import type { PrismaService } from '../prisma.service';
import { spacesOpenTo } from './community-space-access';
import { FULL_NAME_VISIBILITY, memberFirstName } from './member-display-name';

export const FullNameChoiceSchema = z
  .object({
    on: z.boolean(),
    /** False until they have answered for this coach, on any phone. */
    asked: z.boolean(),
    first_name: z.string(),
    full_name: z.string(),
    /** Which coach the question is about (coachMark); the answer sends it back. */
    mark: z.string(),
  })
  .strict();
export type FullNameChoice = z.infer<typeof FullNameChoiceSchema>;

export class SetFullNameDto {
  @IsBoolean()
  show!: boolean;

  /** full_name_choice.mark as the page had it when the client answered. */
  @IsString()
  mark!: string;
}

/** A mark of this client with this coach. It says nothing by itself; with another coach it is another one. */
const coachMark = (userId: string, coachId: string): string =>
  createHash('sha256')
    .update(JSON.stringify(['full-name', userId, coachId]))
    .digest('base64url');

const NOTHING_TO_CHOOSE = {
  error: 'not_found',
  code: 'community.full_name.nothing_to_choose',
} as const;

export async function fullNameChoice(
  prisma: PrismaService,
  userId: string,
): Promise<{ coachId: string; choice: FullNameChoice } | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      name: true,
      email: true,
      role: true,
      coach_id: true,
      full_name_shown: true,
      full_name_coach_id: true,
    },
  });
  if (user?.role !== 'student' || !user.coach_id) return null;
  const full = realNameOrEmpty(user.name, user.email);
  const first = memberFirstName(full);
  if (!full || full === first) return null;
  const spaces = await prisma.communityCohort.findMany({
    where: {
      visibility: FULL_NAME_VISIBILITY,
      workspace: { coach_id: user.coach_id, archived_at: null },
    },
    select: { id: true },
  });
  const open = await spacesOpenTo(
    prisma,
    spaces.map((s) => [s.id, userId] as const),
  );
  if (open.size === 0) return null;
  const asked = user.full_name_coach_id === user.coach_id;
  return {
    coachId: user.coach_id,
    choice: {
      on: asked && user.full_name_shown,
      asked,
      first_name: first,
      full_name: full,
      mark: coachMark(userId, user.coach_id),
    },
  };
}

/**
 * Stores the answer for the coach it was given for, and says what stands. With another coach by now, whether the `mark`
 * shows it or the change comes between the two steps, nothing is stored: that question was not asked.
 */
export async function setFullNameChoice(
  prisma: PrismaService,
  userId: string,
  { show, mark }: SetFullNameDto,
): Promise<FullNameChoice> {
  const now = await fullNameChoice(prisma, userId);
  const saved =
    now?.choice.mark === mark
      ? await prisma.user.updateMany({
          where: { id: userId, coach_id: now.coachId },
          data: { full_name_shown: show, full_name_coach_id: now.coachId },
        })
      : null;
  if (!now || !saved?.count) throw new NotFoundException(NOTHING_TO_CHOOSE);
  return { ...now.choice, on: show, asked: true };
}
