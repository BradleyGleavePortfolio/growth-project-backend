import {
  BadRequestException,
  ConflictException,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { isAddressName, nameUpgrade } from '../common/person-name';
import { NotificationsService } from '../notifications/notifications.service';
import { PrismaService } from '../prisma.service';

@Injectable()
export class UsersService {
  constructor(
    private prisma: PrismaService,
    // Optional for the thin unit tests that build the service by hand.
    @Optional() private notifications?: NotificationsService,
  ) {}

  async getFoundingNumber(userId: string): Promise<{
    rank: number;
    total: number;
    isFoundingMember: boolean;
  }> {
    // Fetch the current user to get their createdAt timestamp
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { created_at: true },
    });

    // rank = count of users created on or before this user (inclusive, 1-indexed)
    const [rankResult, total] = await Promise.all([
      this.prisma.user.count({
        where: { created_at: { lte: user.created_at } },
      }),
      this.prisma.user.count(),
    ]);

    return {
      rank: rankResult,
      total,
      isFoundingMember: rankResult <= 1000,
    };
  }

  async getCircleStats(userId: string): Promise<{
    trainedTodayCount: number;
    totalMembers: number;
  }> {
    // UTC day boundaries for "today"
    const now = new Date();
    const startOfDay = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const endOfDay = new Date(startOfDay.getTime() + 24 * 60 * 60 * 1000);

    // Check if a coach→client relationship exists (scope to circle if possible)
    const coachUser = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { coach_id: true, role: true },
    });

    let userIds: string[] | undefined;

    if (coachUser?.role === 'coach') {
      // For a coach: their own students
      const students = await this.prisma.user.findMany({
        where: { coach_id: userId },
        select: { id: true },
      });
      if (students.length > 0) {
        userIds = students.map((s) => s.id);
      }
    } else if (coachUser?.coach_id) {
      // For a student: all other students of the same coach (the "circle")
      const circlemates = await this.prisma.user.findMany({
        where: { coach_id: coachUser.coach_id },
        select: { id: true },
      });
      if (circlemates.length > 0) {
        userIds = circlemates.map((s) => s.id);
      }
    }
    // If no coach/circle relationship, fall back to global count

    // trainedTodayCount: distinct users with a WorkoutSession or LoggedFoodEntry today
    const [workoutUsers, logUsers, totalMembers] = await Promise.all([
      this.prisma.workoutSession.findMany({
        where: {
          date: { gte: startOfDay, lt: endOfDay },
          ...(userIds ? { user_id: { in: userIds } } : {}),
        },
        select: { user_id: true },
        distinct: ['user_id'],
      }),
      this.prisma.loggedFoodEntry.findMany({
        where: {
          date: { gte: startOfDay, lt: endOfDay },
          ...(userIds ? { user_id: { in: userIds } } : {}),
        },
        select: { user_id: true },
        distinct: ['user_id'],
      }),
      this.prisma.user.count(),
    ]);

    const trainedIds = new Set([
      ...workoutUsers.map((u) => u.user_id),
      ...logUsers.map((u) => u.user_id),
    ]);

    return {
      trainedTodayCount: trainedIds.size,
      totalMembers,
    };
  }

  /**
   * NAME-ASK-BE: saves `name` where the account has no real name (person-name.ts); the same name
   * again changes nothing. The write lands only on the name that was read, so a name another
   * request saves in between is judged again and never replaced.
   */
  async fillMissingName(userId: string, name: string): Promise<void> {
    const saved = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { name: true, email: true },
    });
    if (!saved) throw new UnauthorizedException('User not found');
    if (isAddressName(name, saved.email)) {
      throw new BadRequestException({
        code: 'name_is_address',
        message: 'An email address is not a name',
      });
    }
    if (saved.name === name) return;
    if (!nameUpgrade(saved, name).name) {
      throw new ConflictException({
        code: 'name_already_set',
        message: 'This account already has a name',
      });
    }
    const { count } = await this.prisma.user.updateMany({
      where: { id: userId, name: saved.name },
      data: { name },
    });
    if (count === 0) await this.fillMissingName(userId, name);
  }

  async updatePushToken(userId: string, token: string | null): Promise<void> {
    const first = await this.prisma.$transaction(async (tx) => {
      // A phone has one Expo token, so it belongs to one account: the account
      // signed in before on this phone stops getting its notifications.
      if (token) {
        // One handover of this token at a time, so two accounts registering
        // it at once cannot both keep it (lock held until commit).
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`expo_push_token:${token}`}))`;
        await tx.user.updateMany({
          where: { expo_push_token: token, id: { not: userId } },
          data: { expo_push_token: null },
        });
      }
      const data = { expo_push_token: token };
      // Of two addresses at the same moment only one finds none before it.
      const none = { id: userId, expo_push_token: null };
      if (token && (await tx.user.updateMany({ where: none, data })).count > 0) return true;
      await tx.user.update({ where: { id: userId }, data });
      return false;
    });
    // MSG-TIME-BE: a new client gives an address only after the questions; what came before then rings now, once.
    if (first) await this.notifications?.ringWaitingMessage(userId);
  }
}
