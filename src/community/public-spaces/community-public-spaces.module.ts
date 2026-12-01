import { Module } from '@nestjs/common';
import { CommunityPublicInvitesController } from './community-public-invites.controller';
import { CommunityPublicInvitesService } from './community-public-invites.service';

/** COMMUNITY-PUBLIC-SPACES-BE: the shapes the tests import. Not built yet: not registered in CommunityModule. */
@Module({
  controllers: [CommunityPublicInvitesController],
  providers: [CommunityPublicInvitesService],
})
export class CommunityPublicSpacesModule {}
