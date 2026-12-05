import { Controller, Get, Headers, NotImplementedException, Param, Req } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { LoginThrottleResetService } from '../../throttler/login-throttle-reset.service';
import {
  CommunityPublicPreviewService,
  type PublicSpacePreview,
} from './community-public-preview.service';

/** COMMUNITY-PUBLIC-PREVIEW-BE: tests-first shape; answers 501 until the build. */
@ApiTags('community')
@Controller('public/spaces')
export class CommunityPublicPreviewController {
  constructor(
    private readonly preview: CommunityPublicPreviewService,
    private readonly misses: LoginThrottleResetService,
  ) {}

  @Get(':token')
  get(
    @Param('token') token: string,
    @Headers('authorization') authorization?: string,
    @Req() req?: Record<string, unknown>,
  ): Promise<PublicSpacePreview> {
    throw new NotImplementedException({
      token,
      authorization,
      req: !!req,
      s: !!this.preview,
      m: !!this.misses,
    });
  }
}
