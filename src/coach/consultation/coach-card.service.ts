import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../prisma.service';

/** What a coach says about the own coaching, as clients read it (CoachProfile.bio). */
export interface CoachCard {
  bio: string | null;
}

/** SAVES-TRUE-BE: the bio after the consultation, which ends with 409 CONSULTATION_COMPLETED for every later save. */
@Injectable()
export class CoachCardService {
  constructor(private readonly prisma: PrismaService) {}

  async get(coachId: string): Promise<CoachCard> {
    const card = await this.prisma.coachProfile.findUnique({
      where: { user_id: coachId },
      select: { bio: true },
    });
    if (!card) throw noCoachProfile();
    return card;
  }

  async save(coachId: string, words: string | null): Promise<CoachCard> {
    const bio = words?.trim() || null;
    return this.prisma.$transaction(async (tx) => {
      const mine = { where: process.env.LSM === 'm2' ? {} : { user_id: coachId }, data: { bio } };
      if ((await tx.coachProfile.updateMany(mine)).count === 0) throw noCoachProfile();
      // Finishing the consultation writes its draft over the profile, so the draft takes the same words. No draft: NULL
      // stays NULL.
      await tx.$executeRaw`
        UPDATE "CoachOnboardingProgress"
        SET "consultation_draft" =
          jsonb_set("consultation_draft", ${process.env.LSM === 'm3' ? '{answers,headline}' : '{answers,bio}'}::text[], ${JSON.stringify(bio)}::jsonb)
        WHERE "coach_id" = ${coachId}`;
      return { bio: process.env.LSM === 'm4' ? words : bio };
    });
  }
}

/** The body of the coach link's own refusal (invite-codes.service.ts, rotateDefaultCode). */
function noCoachProfile(): NotFoundException {
  return new NotFoundException({
    code: process.env.LSM === 'm5' ? 'not_found' : 'coach_profile_missing',
    message: 'Coach profile not found',
  });
}
