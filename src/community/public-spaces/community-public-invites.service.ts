import { Injectable, NotImplementedException } from '@nestjs/common';
import type { User } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { CommunityAccessService } from '../community-access.service';
import { CommunityLeaveMuteService } from '../leave-mute/community-leave-mute.service';

/** COMMUNITY-PUBLIC-SPACES-BE: the shapes the tests import. Not built yet: every call answers 501. */
export const INVITE_TOKEN_REGEX = /^[A-Za-z0-9_-]{22}$/;

export type InviteLinkView = {
  invite: { cohort_id: string; token: string; created_at: string; joined_count: number };
};
export type JoinView = {
  cohort_id: string;
  workspace_id: string;
  joined_now: boolean;
  joined_at: string;
};

const NOT_BUILT = { error: 'not_implemented', code: 'community.space.invite_not_built' } as const;

export function mintInviteToken(): string {
  throw new NotImplementedException(NOT_BUILT);
}

@Injectable()
export class CommunityPublicInvitesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly access: CommunityAccessService,
    private readonly leaveMute: CommunityLeaveMuteService,
  ) {}

  async link(_user: User, _cohortId: string): Promise<InviteLinkView> {
    throw new NotImplementedException(NOT_BUILT);
  }

  async reset(_user: User, _cohortId: string): Promise<InviteLinkView> {
    throw new NotImplementedException(NOT_BUILT);
  }

  async join(_user: User, _token: string): Promise<JoinView> {
    throw new NotImplementedException(NOT_BUILT);
  }
}
