import { Global, Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { CommunityImageStore } from '../community/images/community-image-store';
import { ProfilePictureController } from './profile-picture.controller';
import { ProfilePictureService } from './profile-picture.service';

// PROFILE-PICTURE-BE. Global: every place that shows a person asks this one service for the picture. The photo store
// is the space chat's (stateless); Prisma, Supabase and the AI egress are global.
@Global()
@Module({
  imports: [AuthModule],
  controllers: [ProfilePictureController],
  providers: [ProfilePictureService, CommunityImageStore],
  exports: [ProfilePictureService],
})
export class ProfilePictureModule {}
