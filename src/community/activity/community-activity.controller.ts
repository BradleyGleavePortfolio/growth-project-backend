/**
 * COMMUNITY-ACTIVITY-BE (agent alm; 203-D62, #203-E124; it feeds S2_c11_activity): the Activity feed and its read
 * marker. Gated by the community API switch (CommunityFeatureFlagGuard). The query and body are checked by the
 * service (400 community.activity.invalid_query); a named community the person reads no space of answers 404
 * community.workspace.not_found, like an unknown one.
 */
import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthedRequest } from '../../auth/auth-request';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { RolesGuard } from '../../auth/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CommunityFeatureFlagGuard } from '../community-feature-flag.guard';
import type { ActivityPage, ActivityRead } from './community-activity.dto';
import { CommunityActivityService } from './community-activity.service';

@ApiTags('community')
@Controller('community/me/activity')
@UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
@Roles('student', 'coach', 'owner')
export class CommunityActivityController {
  constructor(private readonly activity: CommunityActivityService) {}

  /** ?filter=all|mentions|replies&before=<next_before>&limit=1..50&workspace_id=<uuid> */
  @Get()
  async list(@Request() req: AuthedRequest, @Query() rawQuery: unknown): Promise<ActivityPage> {
    return this.activity.list(req.user, rawQuery);
  }

  /** Mark all as read: { workspace_id? }. The marker moves to now, never back. */
  @Post('read')
  @HttpCode(HttpStatus.OK)
  async markRead(@Request() req: AuthedRequest, @Body() rawBody: unknown): Promise<ActivityRead> {
    return this.activity.markRead(req.user, rawBody);
  }
}
