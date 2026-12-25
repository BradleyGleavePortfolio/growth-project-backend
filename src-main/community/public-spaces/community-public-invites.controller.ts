import {
  Controller,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { AuthedRequest } from '../../auth/auth-request';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { RolesGuard } from '../../auth/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { THROTTLER_ROUTE_LIMITS } from '../../throttler/throttler.config';
import { CommunityFeatureFlagGuard } from '../community-feature-flag.guard';
import {
  CommunityPublicInvitesService,
  type InviteLinkView,
  type JoinView,
} from './community-public-invites.service';

const PER_MINUTE = (limit: number) => ({ default: { ttl: 60_000, limit } });

/**
 * COMMUNITY-PUBLIC-SPACES-BE (203-D62, #203-E124): a public space takes people in by link. Guard order as every
 * community route: JwtAuthGuard (with AGEGATE16: a client who has not confirmed 16 or older is refused before any
 * of this runs; no route here opts out) -> RolesGuard -> CommunityFeatureFlagGuard. Coach routes are POSTs so a
 * token never sits in a URL the coach's app reads; the mint is idempotent (it returns the live link).
 */
@ApiTags('community')
@Controller('community')
export class CommunityPublicInvitesController {
  constructor(private readonly invites: CommunityPublicInvitesService) {}

  /** POST /community/cohorts/:cohortId/invite-link: the coach's link for a public space (minted on first call). */
  @Post('cohorts/:cohortId/invite-link')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
  @Roles('coach', 'owner')
  @Throttle(PER_MINUTE(THROTTLER_ROUTE_LIMITS.COMMUNITY_READS_PER_MIN))
  link(
    @Request() req: AuthedRequest,
    @Param('cohortId', new ParseUUIDPipe()) cohortId: string,
  ): Promise<InviteLinkView> {
    return this.invites.link(req.user, cohortId);
  }

  /** POST /community/cohorts/:cohortId/invite-link/reset: a new link; the old one stops working at once. */
  @Post('cohorts/:cohortId/invite-link/reset')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
  @Roles('coach', 'owner')
  @Throttle(PER_MINUTE(THROTTLER_ROUTE_LIMITS.COMMUNITY_POSTS_PER_MIN))
  reset(
    @Request() req: AuthedRequest,
    @Param('cohortId', new ParseUUIDPipe()) cohortId: string,
  ): Promise<InviteLinkView> {
    return this.invites.reset(req.user, cohortId);
  }

  /** POST /community/spaces/:token/join: a signed-in client joins the public space the link opens. */
  @Post('spaces/:token/join')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
  @Roles('student')
  @Throttle(PER_MINUTE(THROTTLER_ROUTE_LIMITS.COMMUNITY_POSTS_PER_MIN))
  join(@Request() req: AuthedRequest, @Param('token') token: string): Promise<JoinView> {
    return this.invites.join(req.user, token);
  }
}
