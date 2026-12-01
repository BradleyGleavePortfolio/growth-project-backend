import { Controller } from '@nestjs/common';
import type { AuthedRequest } from '../../auth/auth-request';
import {
  CommunityPublicInvitesService,
  type InviteLinkView,
  type JoinView,
} from './community-public-invites.service';

/** COMMUNITY-PUBLIC-SPACES-BE: the shapes the tests import. Not built yet: no route is declared. */
@Controller('community')
export class CommunityPublicInvitesController {
  constructor(private readonly invites: CommunityPublicInvitesService) {}

  link(req: AuthedRequest, cohortId: string): Promise<InviteLinkView> {
    return this.invites.link(req.user, cohortId);
  }

  reset(req: AuthedRequest, cohortId: string): Promise<InviteLinkView> {
    return this.invites.reset(req.user, cohortId);
  }

  join(req: AuthedRequest, token: string): Promise<JoinView> {
    return this.invites.join(req.user, token);
  }
}
