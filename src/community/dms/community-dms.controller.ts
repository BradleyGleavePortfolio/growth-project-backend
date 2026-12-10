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
  Post,
  Query,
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
import { CommunityDmEnabledGuard } from '../community-write-flag.guard';
import { CommunityDmsService } from './community-dms.service';
import { CreateDmThreadDto, MarkDmReadDto, SendDmDto } from '../dto/community-dm.dto';
import { messageKey } from '../messages/message-idempotency';

/**
 * 1:1 direct messages within a workspace.
 *
 * Threads are keyed by participant pair (no separate thread row), so the
 * recipient user id is the thread handle. EVERY DM route carries
 * CommunityDmEnabledGuard (FEATURE_COMMUNITY_DM) — unlike messages/posts, DM is
 * the sensitive surface and its kill switch silences reads too, so flipping the
 * flag off fully disables direct messaging. Eligibility (membership + dm_enabled
 * tri-state) is enforced in the service, not the guard — the guard is the global
 * on/off, the service is the per-pair policy.
 */
@ApiTags('community')
@Controller('community')
export class CommunityDmsController {
  constructor(private readonly dms: CommunityDmsService) {}

  @Get('workspaces/:workspaceId/dms')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityDmEnabledGuard)
  @Roles('student', 'coach', 'owner')
  async listThreads(
    @Request() req: AuthedRequest,
    @Param('workspaceId') workspaceId: string,
    @Query('limit') limit?: string,
  ) {
    return this.dms.listThreads(req.user, workspaceId, { limit });
  }

  @Post('workspaces/:workspaceId/dms')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityDmEnabledGuard)
  @Roles('student', 'coach', 'owner')
  @Throttle({
    default: { ttl: 60_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_DM_PER_MIN },
  })
  async openThread(
    @Request() req: AuthedRequest,
    @Param('workspaceId') workspaceId: string,
    @Body() body: CreateDmThreadDto,
  ) {
    return this.dms.openThread(req.user, workspaceId, body.recipient_user_id);
  }

  @Get('workspaces/:workspaceId/dms/:recipientId/messages')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityDmEnabledGuard)
  @Roles('student', 'coach', 'owner')
  async listThread(
    @Request() req: AuthedRequest,
    @Param('workspaceId') workspaceId: string,
    @Param('recipientId') recipientId: string,
    @Query('before') before?: string,
    @Query('limit') limit?: string,
  ) {
    return this.dms.listThread(req.user, workspaceId, recipientId, {
      before,
      limit,
    });
  }

  @Post('workspaces/:workspaceId/dms/:recipientId/messages')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityDmEnabledGuard)
  @Roles('student', 'coach', 'owner')
  @Throttle({
    default: { ttl: 60_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_DM_PER_MIN },
  })
  async send(
    @Request() req: AuthedRequest,
    @Param('workspaceId') workspaceId: string,
    @Param('recipientId') recipientId: string,
    @Body() body: SendDmDto,
    // SEND-ONCE-SERVER: optional; a UUID makes a resend land once (the space chat's rule), blank keeps today's send.
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    const key = messageKey(idempotencyKey);
    return this.dms.send(
      req.user,
      workspaceId,
      recipientId,
      body.body,
      key,
      body.parent_message_id,
    );
  }

  // DM-PARITY-REPLY-BE (203-D67): each person deletes their own DM message, as space chat's DELETE
  // messages/:messageId (same throttle); the DM guards and roles of every DM route, so DMs off answers 503.
  @Delete('workspaces/:workspaceId/dms/:recipientId/messages/:messageId')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityDmEnabledGuard)
  @Roles('student', 'coach', 'owner')
  @Throttle({
    default: { ttl: 60_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_MSG_EDIT_PER_MIN },
  })
  async remove(
    @Request() req: AuthedRequest,
    @Param('workspaceId') workspaceId: string,
    @Param('recipientId') recipientId: string,
    @Param('messageId', new ParseUUIDPipe()) messageId: string,
  ) {
    return this.dms.remove(req.user, workspaceId, recipientId, messageId);
  }

  // DM-PARITY-READ-BE (203-D67): a person's read line in one DM, space chat's GET and POST
  // community/cohorts/:cohortId/read; the DM guards and roles of every DM route, so DMs off answers 503.
  @Get('workspaces/:workspaceId/dms/:recipientId/read')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityDmEnabledGuard)
  @Roles('student', 'coach', 'owner')
  async getRead(
    @Request() req: AuthedRequest,
    @Param('workspaceId') workspaceId: string,
    @Param('recipientId') recipientId: string,
  ) {
    return this.dms.getRead(req.user, workspaceId, recipientId);
  }

  /** Moves the read line forward; an older message is a no-op (200, the line as it stands), as the space POST. */
  @Post('workspaces/:workspaceId/dms/:recipientId/read')
  @HttpCode(HttpStatus.OK)
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityDmEnabledGuard)
  @Roles('student', 'coach', 'owner')
  async markRead(
    @Request() req: AuthedRequest,
    @Param('workspaceId') workspaceId: string,
    @Param('recipientId') recipientId: string,
    @Body() body: MarkDmReadDto,
  ) {
    return this.dms.markRead(req.user, workspaceId, recipientId, body.message_id);
  }
}
