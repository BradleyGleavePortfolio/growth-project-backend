import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { messageKey } from '../messages/message-idempotency';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { AuthedRequest } from '../../auth/auth-request';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { RolesGuard } from '../../auth/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { THROTTLER_ROUTE_LIMITS } from '../../throttler/throttler.config';
import { CommunityFeatureFlagGuard } from '../community-feature-flag.guard';
import { CommunityChallengesEnabledGuard } from './community-challenges-flag.guard';
import { CommunityChallengesService } from './community-challenges.service';
import { CHALLENGE_VIEW_HEADER, showsChallengeView } from './community-challenge-view';
import { REMOVED_ROWS_HEADER, showsRemoved } from '../posts/community-post-removal';
import { CreateReportDto } from '../dto/community-moderation.dto';
import {
  CreateChallengeCommentDto,
  CreateChallengeDto,
  EditChallengeDto,
  LeaderboardOptInDto,
  ListChallengesQueryDto,
  PaginationQueryDto,
  UpdateProgressDto,
} from './community-challenges.dto';

/**
 * Community challenges (v3-1).
 *
 * Write handlers carry the master CommunityFeatureFlagGuard PLUS the
 * CommunityChallengesEnabledGuard (FEATURE_COMMUNITY_CHALLENGES, default off).
 * GET handlers carry ONLY the master guard, so active progress stays readable
 * when the challenge surface is killed. Coach-only operations (create / edit /
 * end / archive) are additionally enforced in the service (workspace ownership), not
 * by @Roles alone, because clients must reach join/progress/comment routes.
 * Write limits reuse the existing community throttle buckets (no new config).
 */
@ApiTags('community')
@Controller('community')
export class CommunityChallengesController {
  constructor(private readonly challenges: CommunityChallengesService) {}

  // ── Coach CRUD ──────────────────────────────────────────────────────────────

  @Post('workspaces/:workspaceId/challenges')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityChallengesEnabledGuard)
  @Roles('coach', 'owner')
  @Throttle({
    default: { ttl: 60_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_POSTS_PER_MIN },
  })
  async create(
    @Request() req: AuthedRequest,
    @Param('workspaceId', new ParseUUIDPipe({ version: '4' }))
    workspaceId: string,
    @Body() body: CreateChallengeDto,
  ) {
    return this.challenges.create(req.user, workspaceId, body);
  }

  @Patch('challenges/:challengeId')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityChallengesEnabledGuard)
  @Roles('coach', 'owner')
  @Throttle({
    default: { ttl: 60_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_POSTS_PER_MIN },
  })
  async edit(
    @Request() req: AuthedRequest,
    @Param('challengeId', new ParseUUIDPipe({ version: '4' }))
    challengeId: string,
    @Body() body: EditChallengeDto,
  ) {
    return this.challenges.edit(req.user, challengeId, body);
  }

  /** CHALLENGE-LIFE-BE: the coach ends it now; it stays readable, with everyone's result. */
  @Post('challenges/:challengeId/end')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityChallengesEnabledGuard)
  @Roles('coach', 'owner')
  @Throttle({
    default: { ttl: 60_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_POSTS_PER_MIN },
  })
  async end(
    @Request() req: AuthedRequest,
    @Param('challengeId', new ParseUUIDPipe({ version: '4' }))
    challengeId: string,
  ) {
    return this.challenges.end(req.user, challengeId);
  }

  @Post('challenges/:challengeId/archive')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityChallengesEnabledGuard)
  @Roles('coach', 'owner')
  @Throttle({
    default: { ttl: 60_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_POSTS_PER_MIN },
  })
  async archive(
    @Request() req: AuthedRequest,
    @Param('challengeId', new ParseUUIDPipe({ version: '4' }))
    challengeId: string,
  ) {
    return this.challenges.archive(req.user, challengeId);
  }

  // ── Reads (master guard only) ───────────────────────────────────────────────

  @Get('workspaces/:workspaceId/challenges')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
  @Roles('student', 'coach', 'owner')
  async list(
    @Request() req: AuthedRequest,
    @Param('workspaceId', new ParseUUIDPipe({ version: '4' }))
    workspaceId: string,
    @Query() query: ListChallengesQueryDto,
    @Headers(CHALLENGE_VIEW_HEADER) view?: string,
  ) {
    return this.challenges.list(req.user, workspaceId, query, showsChallengeView(view));
  }

  // CHALLENGE-STAY-BE: a client's own challenges, also those of a coach they had. A new route: always the new view.
  @Get('challenges')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
  @Roles('student', 'coach', 'owner')
  async listMine(@Request() req: AuthedRequest, @Query() query: ListChallengesQueryDto) {
    return this.challenges.listMine(req.user, query);
  }

  @Get('challenges/:challengeId')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
  @Roles('student', 'coach', 'owner')
  async getOne(
    @Request() req: AuthedRequest,
    @Param('challengeId', new ParseUUIDPipe({ version: '4' }))
    challengeId: string,
    @Headers(CHALLENGE_VIEW_HEADER) view?: string,
  ) {
    return this.challenges.getOne(req.user, challengeId, showsChallengeView(view));
  }

  @Get('challenges/:challengeId/leaderboard')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
  @Roles('student', 'coach', 'owner')
  async leaderboard(
    @Request() req: AuthedRequest,
    @Param('challengeId', new ParseUUIDPipe({ version: '4' }))
    challengeId: string,
    @Query() query: PaginationQueryDto,
    @Headers(CHALLENGE_VIEW_HEADER) view?: string,
  ) {
    return this.challenges.getLeaderboard(req.user, challengeId, query, showsChallengeView(view));
  }

  @Get('challenges/:challengeId/comments')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
  @Roles('student', 'coach', 'owner')
  async listComments(
    @Request() req: AuthedRequest,
    @Param('challengeId', new ParseUUIDPipe({ version: '4' }))
    challengeId: string,
    @Query() query: PaginationQueryDto,
    @Headers(REMOVED_ROWS_HEADER) removedRows?: string,
  ) {
    return this.challenges.listComments(req.user, challengeId, query, showsRemoved(removedRows));
  }

  // ── Participation writes ──────────────────────────────────────────────────

  // CHALLENGE-STAY-BE: the coach takes a person out of a challenge, and lets them back in. Every role gets here, so that
  // who may not do it reads "not found" (CommunityChallengesService.setTakenOut), never that the challenge exists.
  @Delete('challenges/:challengeId/participants/:userId')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityChallengesEnabledGuard)
  @Roles('student', 'coach', 'owner')
  @Throttle({
    default: { ttl: 60_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_POSTS_PER_MIN },
  })
  async takeOut(
    @Request() req: AuthedRequest,
    @Param('challengeId', new ParseUUIDPipe({ version: '4' })) challengeId: string,
    @Param('userId') userId: string,
  ) {
    return this.challenges.setTakenOut(req.user, challengeId, userId, true);
  }

  @Post('challenges/:challengeId/participants/:userId/restore')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityChallengesEnabledGuard)
  @Roles('student', 'coach', 'owner')
  @Throttle({
    default: { ttl: 60_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_POSTS_PER_MIN },
  })
  async restore(
    @Request() req: AuthedRequest,
    @Param('challengeId', new ParseUUIDPipe({ version: '4' })) challengeId: string,
    @Param('userId') userId: string,
  ) {
    return this.challenges.setTakenOut(req.user, challengeId, userId, false);
  }

  @Post('challenges/:challengeId/join')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityChallengesEnabledGuard)
  @Roles('student', 'coach', 'owner')
  @Throttle({
    default: { ttl: 60_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_POSTS_PER_MIN },
  })
  async join(
    @Request() req: AuthedRequest,
    @Param('challengeId', new ParseUUIDPipe({ version: '4' }))
    challengeId: string,
  ) {
    return this.challenges.join(req.user, challengeId);
  }

  @Put('challenges/:challengeId/progress')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityChallengesEnabledGuard)
  @Roles('student', 'coach', 'owner')
  @Throttle({
    default: { ttl: 60_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_MESSAGES_PER_MIN },
  })
  async updateProgress(
    @Request() req: AuthedRequest,
    @Param('challengeId', new ParseUUIDPipe({ version: '4' }))
    challengeId: string,
    @Body() body: UpdateProgressDto,
  ) {
    return this.challenges.updateProgress(req.user, challengeId, body.progress_value);
  }

  @Put('challenges/:challengeId/leaderboard-opt-in')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityChallengesEnabledGuard)
  @Roles('student', 'coach', 'owner')
  @Throttle({
    default: { ttl: 60_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_POSTS_PER_MIN },
  })
  async leaderboardOptIn(
    @Request() req: AuthedRequest,
    @Param('challengeId', new ParseUUIDPipe({ version: '4' }))
    challengeId: string,
    @Body() body: LeaderboardOptInDto,
  ) {
    return this.challenges.setLeaderboardOptIn(req.user, challengeId, body.opted_in);
  }

  @Post('challenges/:challengeId/comments')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityChallengesEnabledGuard)
  @Roles('student', 'coach', 'owner')
  @Throttle({
    default: { ttl: 60_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_COMMENTS_PER_MIN },
  })
  async addComment(
    @Request() req: AuthedRequest,
    @Param('challengeId', new ParseUUIDPipe({ version: '4' }))
    challengeId: string,
    @Body() body: CreateChallengeCommentDto,
    // SEND-ONCE-SERVER: optional; a UUID makes a resend land once (the space chat's rule), blank keeps today's send.
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const key = messageKey(idempotencyKey);
    return this.challenges.addComment(req.user, challengeId, body.body, key);
  }

  @Post('challenges/:challengeId/comments/:commentId/report')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityChallengesEnabledGuard)
  @Roles('student', 'coach', 'owner')
  @Throttle({
    default: { ttl: 300_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_REPORTS_PER_5MIN },
  })
  async reportComment(
    @Request() req: AuthedRequest,
    @Param('challengeId', new ParseUUIDPipe({ version: '4' }))
    challengeId: string,
    @Param('commentId', new ParseUUIDPipe({ version: '4' }))
    commentId: string,
    @Body() body: CreateReportDto,
  ) {
    return this.challenges.reportComment(req.user, challengeId, commentId, body.reason, body.notes);
  }
}
