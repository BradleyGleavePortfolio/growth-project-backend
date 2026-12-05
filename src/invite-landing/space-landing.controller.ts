import { Controller, Get, Headers, NotImplementedException, Param, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CommunityPublicPreviewService } from '../community/public-spaces/community-public-preview.service';
import { LoginThrottleResetService } from '../throttler/login-throttle-reset.service';

/** COMMUNITY-PUBLIC-PREVIEW-BE: tests-first shape; answers 501 until the build. */
@ApiTags('invite-landing')
@Controller()
export class SpaceLandingController {
  constructor(
    private readonly preview: CommunityPublicPreviewService,
    private readonly misses: LoginThrottleResetService,
  ) {}

  @Get('s/:token')
  async page(
    @Param('token') token: string,
    @Res() res: Response,
    @Headers('user-agent') userAgent?: string,
    @Req() req?: Record<string, unknown>,
  ): Promise<void> {
    throw new NotImplementedException({
      token,
      res: !!res,
      userAgent,
      req: !!req,
      s: !!this.preview,
      m: !!this.misses,
    });
  }
}
