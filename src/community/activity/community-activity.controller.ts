/** COMMUNITY-ACTIVITY-BE commit 1 shell: compiles for the tests; no route is served (no module imports it yet). */
import { Body, Controller, Get, Post, Query, Request } from '@nestjs/common';
import type { AuthedRequest } from '../../auth/auth-request';
import type { ActivityPage, ActivityRead } from './community-activity.dto';
import { CommunityActivityService } from './community-activity.service';

@Controller('community/me/activity-shell')
export class CommunityActivityController {
  constructor(private readonly activity: CommunityActivityService) {}

  @Get()
  async list(@Request() req: AuthedRequest, @Query() rawQuery: unknown): Promise<ActivityPage> {
    return this.activity.list(req.user, rawQuery);
  }

  @Post('read')
  async markRead(@Request() req: AuthedRequest, @Body() rawBody: unknown): Promise<ActivityRead> {
    return this.activity.markRead(req.user, rawBody);
  }
}
