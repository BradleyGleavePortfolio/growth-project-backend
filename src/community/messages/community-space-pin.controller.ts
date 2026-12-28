import {
  Body,
  Controller,
  Delete,
  Param,
  ParseUUIDPipe,
  Put,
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
import { CommunityMessagesEnabledGuard } from '../community-write-flag.guard';
import { PinMessageDto, type SpacePin } from '../dto/community-space-pin.dto';
import { CommunitySpacePinService } from './community-space-pin.service';

/**
 * CHAT-PIN-BE: one message on top of a space. Guards as every write of the space chat; every role passes them, so a
 * member reads 403 community.message.coach_only and a stranger the space's 404, as on the other message routes. The
 * pin is read with the first page of the space's messages and with GET /community/cohorts/:cohortId.
 */
@ApiTags('community')
@Controller('community')
export class CommunitySpacePinController {
  constructor(private readonly pins: CommunitySpacePinService) {}

  /** PUT /community/cohorts/:cohortId/pin { message_id }: this message replaces the space's pin. Answers the pin. */
  @Put('cohorts/:cohortId/pin')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityMessagesEnabledGuard)
  @Roles('student', 'coach', 'owner')
  @Throttle({ default: { ttl: 60_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_MSG_EDIT_PER_MIN } })
  pin(
    @Request() req: AuthedRequest,
    @Param('cohortId', new ParseUUIDPipe()) cohortId: string,
    @Body() body: PinMessageDto,
  ): Promise<{ pinned: SpacePin | null }> {
    return this.pins.pin(req.user, cohortId, body.message_id);
  }

  /** DELETE /community/cohorts/:cohortId/pin: the space has no pin. Answers `pinned: null`. */
  @Delete('cohorts/:cohortId/pin')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard, CommunityMessagesEnabledGuard)
  @Roles('student', 'coach', 'owner')
  @Throttle({ default: { ttl: 60_000, limit: THROTTLER_ROUTE_LIMITS.COMMUNITY_MSG_EDIT_PER_MIN } })
  unpin(
    @Request() req: AuthedRequest,
    @Param('cohortId', new ParseUUIDPipe()) cohortId: string,
  ): Promise<{ pinned: null }> {
    return this.pins.unpin(req.user, cohortId);
  }
}
