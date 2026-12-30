import {
  Controller,
  Delete,
  Get,
  Patch,
  Post,
  Put,
  Body,
  Param,
  Query,
  UseGuards,
  Request,
  HttpCode,
  GoneException,
  ParseUUIDPipe,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { AuthedRequest } from '../auth/auth-request';
import { CommunityService } from './community.service';
import { JwtAuthGuard } from '../auth/auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { PostWinDto } from './community.dto';
import { ClientEntitlementGuard } from '../common/guards/client-entitlement.guard';
import {
  CommunityFeatureFlagGuard,
  CommunityAlwaysReachable,
} from './community-feature-flag.guard';
import { THROTTLER_ROUTE_LIMITS } from '../throttler/throttler.config';
import { CommunityWorkspaceParamsSchema, RenameWorkspaceDto } from './dto/community-workspace.dto';
import { CommunityCohortParamsSchema } from './dto/community-cohort.dto';
import { SetFullNameDto } from './full-name-choice';

@ApiTags('community')
@Controller('community')
export class CommunityController {
  constructor(private communityService: CommunityService) {}

  // ── v1-2 foundation endpoints ──────────────────────────────────────────────
  // Guard order matches the brief: JwtAuthGuard → RolesGuard →
  // CommunityFeatureFlagGuard. JwtAuthGuard + RolesGuard are also registered
  // globally (APP_GUARD); listing them here is explicit and harmless (idempotent
  // canActivate), and keeps the route's contract readable at the handler.

  /** GET /community/me — caller's community state envelope (always reachable). */
  @Get('me')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
  @Roles('student', 'coach', 'owner')
  @CommunityAlwaysReachable()
  async getMe(@Request() req: AuthedRequest) {
    return this.communityService.getMe(req.user);
  }

  /**
   * PUT /community/me/full-name { show, mark }: gated. A client says whether the coach's other clients read the full name
   * (NAMES-OPT-IN). Answers what stands, as /me's full_name_choice; 404 community.full_name.nothing_to_choose, also
   * when `mark` is not the one of the coach the client has now.
   */
  @Put('me/full-name')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
  @Roles('student')
  @Throttle({ default: { ttl: 60_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_POSTS_PER_MIN } })
  async setFullName(@Request() req: AuthedRequest, @Body() body: SetFullNameDto) {
    return this.communityService.setFullName(req.user.id, body);
  }

  /** GET /community/today — bounded Today envelope (always reachable). */
  @Get('today')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
  @Roles('student', 'coach', 'owner')
  @CommunityAlwaysReachable()
  async getToday(@Request() req: AuthedRequest) {
    return this.communityService.getToday(req.user);
  }

  /** GET /community/workspaces/:workspaceId — gated (503 when flag off). */
  @Get('workspaces/:workspaceId')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
  @Roles('student', 'coach', 'owner')
  async getWorkspace(@Request() req: AuthedRequest, @Param('workspaceId') workspaceId: string) {
    const { workspaceId: id } = CommunityWorkspaceParamsSchema.parse({
      workspaceId,
    });
    return this.communityService.getWorkspace(req.user, id);
  }

  /**
   * PATCH /community/workspaces/:workspaceId { name }: gated. The community's own coach names it (COMMUNITY-NAME-BE).
   * Every role reaches the service, so whoever else asks is told why (403 community.workspace.not_coach).
   */
  @Patch('workspaces/:workspaceId')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
  @Roles('student', 'coach', 'owner')
  @Throttle({ default: { ttl: 60_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_POSTS_PER_MIN } })
  async renameWorkspace(
    @Request() req: AuthedRequest,
    @Param('workspaceId', new ParseUUIDPipe()) workspaceId: string,
    @Body() body: RenameWorkspaceDto,
  ) {
    return this.communityService.renameWorkspace(req.user, workspaceId, body.name);
  }

  /** GET /community/cohorts — gated. Scope is server-derived (gap G14). */
  @Get('cohorts')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
  @Roles('student', 'coach', 'owner')
  async getCohorts(@Request() req: AuthedRequest, @Query('include_left') includeLeft?: string) {
    // LEAVE-MUTE-BE: ?include_left=1 (or true) keeps the spaces the caller left, marked with left_at.
    return this.communityService.getCohorts(
      req.user,
      includeLeft === '1' || includeLeft === 'true',
    );
  }

  /** GET /community/cohorts/:cohortId — gated. */
  @Get('cohorts/:cohortId')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
  @Roles('student', 'coach', 'owner')
  async getCohort(@Request() req: AuthedRequest, @Param('cohortId') cohortId: string) {
    const { cohortId: id } = CommunityCohortParamsSchema.parse({ cohortId });
    return this.communityService.getCohort(req.user, id);
  }

  // ── Legacy v0 endpoints (preserved) ─────────────────────────────────────────
  // These keep their original {JwtAuthGuard, ClientEntitlementGuard, RolesGuard}
  // + @Roles('student') stack, moved from the class level so the new endpoints
  // above can use the community feature-flag guard without inheriting the
  // client-entitlement gate.

  /**
   * GET /community/leaderboard
   * No version of the app reads it: an empty list, in the shape it had
   * (LEADERBOARD-PRIVATE-BE). The board is GET /me/leaderboard.
   */
  @Get('leaderboard')
  @UseGuards(JwtAuthGuard, ClientEntitlementGuard, RolesGuard)
  @Roles('student')
  getLeaderboard(): never[] {
    return [];
  }

  /**
   * GET /community/feed
   * The last 30 member wins the caller may see: the coach's moderated circle,
   * or only the caller's own wins when the coach runs no community space
   * (community-wins.policy.ts). Block-filtered both ways; first names, full
   * names where #C6-NAMES-EVERYWHERE allows (fullNamesFor).
   * Response: [{ id, user_id, display_name, title, description, created_at,
   * is_mine, displayName, action, createdAt }] (the last three are the
   * legacy keys older app builds read).
   */
  @Get('feed')
  @UseGuards(JwtAuthGuard, ClientEntitlementGuard, RolesGuard)
  @Roles('student')
  async getFeed(@Request() req: AuthedRequest) {
    return this.communityService.getFeed(req.user.id);
  }

  /**
   * POST /community/wins
   * Shares a win with the coach's circle. Content filter first (422
   * community.content.rejected, nothing stored); members removed from the
   * community get 403 community.win.removed_member.
   * Body: { title, description, visibility?: "circle" | "public" } ("public"
   * is accepted for older builds and stored as "circle").
   */
  @Post('wins')
  @UseGuards(JwtAuthGuard, ClientEntitlementGuard, RolesGuard)
  @Roles('student')
  async postWin(@Request() req: AuthedRequest, @Body() body: PostWinDto) {
    return this.communityService.postWin(req.user.id, body);
  }

  /**
   * DELETE /community/wins/:id
   * The author deletes their own win. No entitlement gate: a member can always
   * remove their own content. Anyone else gets 404 community.win.not_found.
   */
  @Delete('wins/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles('student')
  async deleteWin(@Request() req: AuthedRequest, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.communityService.deleteWin(req.user.id, id);
  }

  /**
   * POST /community/wins/:id/react — REMOVED (doctrine cleanup).
   * Per-Win reactions are no longer part of the product surface; the route
   * returns 410 Gone for one mobile release window before being deleted.
   */
  // TODO: remove route entirely after one mobile release window.
  @Post('wins/:id/react')
  @UseGuards(JwtAuthGuard, ClientEntitlementGuard, RolesGuard)
  @Roles('student')
  @HttpCode(410)
  async reactToWin() {
    throw new GoneException(
      'This endpoint has been removed. Reactions on community wins are no longer part of the product surface.',
    );
  }
}
