/**
 * COACH-REMOVES-ANY: whoever coaches a client today sees the planned work on
 * the client's plan and takes it off. Not behind FEATURE_MWB_TEMPLATES: a
 * client can hold a program while the coach's own library is off.
 */
import { Body, Controller, Get, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthedRequest } from '../auth/auth-request';
import { JwtAuthGuard } from '../auth/auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { RemovePlannedWorkoutsDto } from './planned-workouts.dto';
import { PlannedWorkoutsReadService } from './planned-workouts-read.service';
import { PlannedWorkoutsService } from './planned-workouts.service';
import { RequiredIdempotencyKey } from './workout-builder.controller';

@ApiTags('coach-planned-workouts')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('coach', 'owner')
@Controller('coach/clients/:clientId/planned-workouts')
export class PlannedWorkoutsController {
  constructor(
    private readonly planned: PlannedWorkoutsService,
    private readonly plan: PlannedWorkoutsReadService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'What is planned for the client, who made it, what can be taken off.' })
  read(@Req() req: AuthedRequest, @Param('clientId') clientId: string) {
    return this.plan.read(req.user.id, clientId);
  }

  @Post('remove')
  @HttpCode(200)
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  @ApiOperation({
    summary:
      "Take one program, or a list of workouts, off the client's plan. Finished ones stay. " +
      'The same Idempotency-Key and body again answers the first numbers.',
  })
  remove(
    @Req() req: AuthedRequest,
    @Param('clientId') clientId: string,
    @Body() dto: RemovePlannedWorkoutsDto,
    @RequiredIdempotencyKey() idempotencyKey: string,
  ) {
    return this.planned.remove(req.user.id, clientId, dto, idempotencyKey);
  }
}
