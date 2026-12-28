import { Controller, Get, Headers, HttpStatus, Param, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Response } from 'express';
import { randomBytes } from 'crypto';
import { Public } from '../common/decorators/public.decorator';
import { androidPackageName, appDownloadUrl, storeInvite } from '../common/store-links';
import { resolveCommunityFlag } from '../community/community-feature-flag.guard';
import { PREVIEW_PER_MINUTE } from '../community/public-spaces/community-public-preview.controller';
import { CommunityPublicPreviewService } from '../community/public-spaces/community-public-preview.service';
import { extractIp, LoginThrottleResetService } from '../throttler/login-throttle-reset.service';
import { landingCsp } from './invite-landing.controller';
import { landingPlatformFromUserAgent } from './invite-landing.service';
import { renderSpaceInvalid, renderSpaceLanding } from './space-landing.html';

/**
 * COMMUNITY-PUBLIC-PREVIEW-BE: GET /s/:token, the page a public space link opens when the phone does not hand it to
 * the app (S2_p2_web), beside /join/:code and served the same way: outside /api (main.ts), no sign-in, 60 a minute
 * per address plus the invite-code miss bucket, no-store, a per-response CSP nonce, noindex. It shows what the JSON
 * preview shows a stranger: no member field, and the coach's own text exactly as typed (#ALM-E80); every link that
 * opens nothing, and every link while the community switch is off, gets one 404 page.
 */
@ApiTags('invite-landing')
@Controller()
export class SpaceLandingController {
  constructor(
    private readonly preview: CommunityPublicPreviewService,
    private readonly misses: LoginThrottleResetService,
  ) {}

  @Public()
  @Get('s/:token')
  @Throttle(PREVIEW_PER_MINUTE)
  async page(
    @Param('token') token: string,
    @Res() res: Response,
    @Headers('user-agent') userAgent?: string,
    @Req() req?: Record<string, unknown>,
  ): Promise<void> {
    const view =
      resolveCommunityFlag('') === 'enabled'
        ? await this.misses.guardInviteCodeLookup(
            extractIp(req),
            () => this.preview.find(token),
            (found) => found === null,
          )
        : null;
    const nonce = randomBytes(16).toString('base64');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', landingCsp(nonce));
    if (!view) {
      res.status(HttpStatus.NOT_FOUND).send(renderSpaceInvalid(nonce));
      return;
    }
    res.setHeader('Vary', 'User-Agent');
    res.status(HttpStatus.OK).send(
      renderSpaceLanding(view, {
        token,
        app_store_url: appDownloadUrl('ios', process.env.APP_STORE_URL),
        play_store_url: appDownloadUrl('android', process.env.PLAY_STORE_URL),
        android_by_invite: storeInvite(process.env.PLAY_STORE_URL) !== null,
        android_package: androidPackageName(),
        platform: landingPlatformFromUserAgent(userAgent),
        nonce,
      }),
    );
  }
}
