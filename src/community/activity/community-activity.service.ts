/** COMMUNITY-ACTIVITY-BE commit 1 shell: compiles for the tests; every call answers 501 until the build commits. */
import { Injectable, NotImplementedException } from '@nestjs/common';
import type { User } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { CommunitySafetyService } from '../safety/community-safety.service';
import type { ActivityPage, ActivityRead } from './community-activity.dto';

@Injectable()
export class CommunityActivityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly safety: CommunitySafetyService,
  ) {}

  async list(_user: User, _raw: unknown): Promise<ActivityPage> {
    throw new NotImplementedException();
  }

  async markRead(_user: User, _raw: unknown): Promise<ActivityRead> {
    throw new NotImplementedException();
  }
}
