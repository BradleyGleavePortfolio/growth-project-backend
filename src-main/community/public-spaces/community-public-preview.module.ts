import { Module } from '@nestjs/common';
import { JwksVerifierService } from '../../auth/jwks.service';
import { ThrottlerModule } from '../../throttler/throttler.module';
import { CommunityFeatureFlagGuard } from '../community-feature-flag.guard';
import { CommunityPublicPreviewController } from './community-public-preview.controller';
import { CommunityPublicPreviewService } from './community-public-preview.service';

/** COMMUNITY-PUBLIC-PREVIEW-BE: the public preview of a space link. Imported by InviteLandingModule, whose
 *  GET /s/:token page reads the same preview; the JWKS verifier is local (the scheduling module's pattern) because
 *  the route is public and only reads a session when one is sent. */
@Module({
  imports: [ThrottlerModule],
  controllers: [CommunityPublicPreviewController],
  providers: [CommunityPublicPreviewService, JwksVerifierService, CommunityFeatureFlagGuard],
  exports: [CommunityPublicPreviewService],
})
export class CommunityPublicPreviewModule {}
