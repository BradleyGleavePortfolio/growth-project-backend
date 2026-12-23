/**
 * COACH-REMOVES-ANY: whoever coaches a client today takes planned work off the
 * client's plan. Not behind FEATURE_MWB_TEMPLATES: a client can hold a program
 * while the coach's own library is off.
 */
import { Body, Controller, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { AuthedRequest } from '../auth/auth-request';
import { JwtAuthGuard } from '../auth/auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { RemovePlannedWorkoutsDto } from './planned-workouts.dto';
import { PlannedWorkoutsService } from './planned-workouts.service';
import { RequiredIdempotencyKey } from './workout-builder.controller';

@ApiTags('coach-planned-workouts')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('coach', 'owner')
@Controller('coach/clients/:clientId/planned-workouts')
export class PlannedWorkoutsController {
  constructor(private readonly planned: PlannedWorkoutsService) {}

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
