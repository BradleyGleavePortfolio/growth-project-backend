import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { CommunityAccessService } from '../community-access.service';
import { CommunityFeatureFlagGuard } from '../community-feature-flag.guard';
import { CommunityLeaveMuteService } from '../leave-mute/community-leave-mute.service';
import { CommunityRealtimeModule } from '../realtime/community-realtime.module';
import { CommunitySafetyService } from '../safety/community-safety.service';
import { CommunityPublicInvitesController } from './community-public-invites.controller';
import { CommunityPublicInvitesService } from './community-public-invites.service';

/** COMMUNITY-PUBLIC-SPACES-BE: a public space takes people in by link. A self-contained module registered as one
 *  line in CommunityModule.imports (the leave-mute module's pattern). The leave-mute service ("join again": the
 *  read line at now, a leave ended, the ids-only ping) needs the realtime module's broadcaster. */
@Module({
  imports: [AuthModule, CommunityRealtimeModule],
  controllers: [CommunityPublicInvitesController],
  providers: [
    CommunityPublicInvitesService,
    CommunityLeaveMuteService,
    CommunityAccessService,
    CommunitySafetyService,
    CommunityFeatureFlagGuard,
  ],
})
export class CommunityPublicSpacesModule {}
