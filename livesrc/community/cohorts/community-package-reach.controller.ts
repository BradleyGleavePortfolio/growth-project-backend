import { Controller, Get, Param, Query, Request, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthedRequest } from '../../auth/auth-request';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { RolesGuard } from '../../auth/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CommunityFeatureFlagGuard } from '../community-feature-flag.guard';
import { CommunityWorkspaceParamsSchema } from '../dto/community-workspace.dto';
import { CommunityPackageReachService } from './community-package-reach.service';

/**
 * COMMUNITY-PACKAGE-REACH-BE: GET /community/workspaces/:workspaceId/package-reach?package_ids=<id>,<id> answers
 * { client_count }, the clients a package space with those packages would open to now (S2_v3_packages' total
 * line). The create route's guards; the service lets only the workspace's own coach ask.
 */
@ApiTags('community')
@Controller('community')
export class CommunityPackageReachController {
  constructor(private readonly packageReach: CommunityPackageReachService) {}

  @Get('workspaces/:workspaceId/package-reach')
  @UseGuards(JwtAuthGuard, RolesGuard, CommunityFeatureFlagGuard)
  @Roles('coach', 'owner')
  async reach(
    @Request() req: AuthedRequest,
    @Param('workspaceId') workspaceId: string,
    @Query('package_ids') packageIds: unknown,
  ) {
    const { workspaceId: id } = CommunityWorkspaceParamsSchema.parse({ workspaceId });
    return this.packageReach.reach(req.user, id, packageIds);
  }
}
