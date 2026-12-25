import { Module } from '@nestjs/common';
import { CommunityPublicPreviewModule } from '../community/public-spaces/community-public-preview.module';
import { InviteCodesModule } from '../invite-codes/invite-codes.module';
import { InviteLandingController } from './invite-landing.controller';
import { InviteLandingService } from './invite-landing.service';
import { ThrottlerModule } from '../throttler/throttler.module';
import { WellKnownController } from './well-known.controller';
import { SpaceLandingController } from './space-landing.controller';

// The HTML landing pages live in a dedicated module so they can be lifted
// out into a separate web app later without rewriting controllers or wiring.
// See docs/invite-landing.md for the future-extraction plan.
//
// WellKnownController serves /.well-known/apple-app-site-association and
// /.well-known/assetlinks.json. It sits in this module because the same
// invite-landing surface is the consumer of universal links — when these
// 404, the invite flow breaks end-to-end.
//
// COMMUNITY-PUBLIC-PREVIEW-BE: SpaceLandingController serves GET /s/:token, the
// page a public space link opens; CommunityPublicPreviewModule brings its read
// and the JSON route GET /api/public/spaces/:token.
@Module({
  imports: [InviteCodesModule, ThrottlerModule, CommunityPublicPreviewModule],
  controllers: [InviteLandingController, WellKnownController, SpaceLandingController],
  providers: [InviteLandingService],
})
export class InviteLandingModule {}
