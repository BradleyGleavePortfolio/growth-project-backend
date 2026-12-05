import { Controller, Get, Headers, NotFoundException, Param, Req, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Public } from '../../common/decorators/public.decorator';
import { extractIp, LoginThrottleResetService } from '../../throttler/login-throttle-reset.service';
import { CommunityFeatureFlagGuard } from '../community-feature-flag.guard';
import { INVITE_NOT_FOUND } from './community-public-invites.service';
import {
  CommunityPublicPreviewService,
  type PublicSpacePreview,
} from './community-public-preview.service';

/** The invite landing's limit (src/invite-landing/invite-landing.controller.ts, /join/:code): 60 a minute per address. */
export const PREVIEW_PER_MINUTE = { default: { ttl: 60_000, limit: 60 } };

/**
 * COMMUNITY-PUBLIC-PREVIEW-BE: GET /public/spaces/:token, what a stranger sees from a public space link (Style 1).
 * No sign-in (@Public); a session, when the request carries one, only fills `viewer`. Rate-limited as the invite
 * landing is: 60 a minute per address, and every token that opens nothing counts as a miss in the same per-address
 * invite-code-miss bucket (60 an hour, then 429 for the hour). Behind the community switch (503 when it is off).
 * Every token that opens nothing answers COMMUNITY-PUBLIC-SPACES-BE's one 404 body, the join route's own.
 */
@ApiTags('community')
@Controller('public/spaces')
export class CommunityPublicPreviewController {
  constructor(
    private readonly preview: CommunityPublicPreviewService,
    private readonly misses: LoginThrottleResetService,
  ) {}

  @Public()
  @Get(':token')
  @UseGuards(CommunityFeatureFlagGuard)
  @Throttle(PREVIEW_PER_MINUTE)
  async get(
    @Param('token') token: string,
    @Headers('authorization') authorization?: string,
    @Req() req?: Record<string, unknown>,
  ): Promise<PublicSpacePreview> {
    const view = await this.misses.guardInviteCodeLookup(
      extractIp(req),
      () => this.preview.find(token, authorization),
      (found) => found === null,
    );
    // MUTATION M3: a token of the link's shape (a reset link) answers its own 404 body
    if (!view)
      throw new NotFoundException(
        /^[A-Za-z0-9_-]{22}$/.test(token)
          ? { error: 'not_found', code: 'community.space.invite_reset' }
          : INVITE_NOT_FOUND,
      );
    return view;
  }
}
