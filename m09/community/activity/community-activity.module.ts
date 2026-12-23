import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { CommunityFeatureFlagGuard } from '../community-feature-flag.guard';
import { CommunitySafetyService } from '../safety/community-safety.service';
import { CommunityActivityController } from './community-activity.controller';
import { CommunityActivityService } from './community-activity.service';

/** COMMUNITY-ACTIVITY-BE (agent alm): the Activity feed. A self-contained module registered as one line in
 *  CommunityModule.imports (the leave-mute module's pattern). */
@Module({
  imports: [AuthModule],
  controllers: [CommunityActivityController],
  providers: [CommunityActivityService, CommunitySafetyService, CommunityFeatureFlagGuard],
})
export class CommunityActivityModule {}
