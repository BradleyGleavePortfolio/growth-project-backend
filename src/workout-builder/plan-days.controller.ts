import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { IsOptional } from 'class-validator';
import type { AuditableRequest, AuthedRequest } from '../auth/auth-request';
import { JwtAuthGuard } from '../auth/auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../common/decorators/roles.decorator';
import {
  AddPlanDayDto,
  IsDay,
  MovePlanDayDto,
  SavePlanDayDto,
  UndoPlanDaysDto,
} from './plan-days.dto';
import { PlanDaysService } from './plan-days.service';
import { RequiredIdempotencyKey } from './workout-builder.controller';

export class PlanDaysQuery {
  @ApiPropertyOptional({ example: '2026-10-13', description: 'Any day of the week; none: now.' })
  @IsOptional()
  @IsDay()
  week?: string;
}

function auditContext(req: AuditableRequest): { ip: string | null; userAgent: string | null } {
  const forwarded = [req.headers?.['x-forwarded-for'] ?? ''].flat()[0].split(',')[0].trim();
  const agent = [req.headers?.['user-agent'] ?? ''].flat()[0];
  return { ip: forwarded || req.ip || req.socket?.remoteAddress || null, userAgent: agent || null };
}

/** PLAN-DAYS: one client's planned days, for the coach who has the client now. */
@ApiTags('coach-plan-days')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('coach', 'owner')
@Controller('coach/clients/:clientId/plan-days')
export class PlanDaysController {
  constructor(private readonly planDays: PlanDaysService) {}

  @Get()
  @ApiOperation({
    summary: 'One week as the client was given it, what changed, and the days ahead.',
  })
  readWeek(
    @Req() req: AuthedRequest,
    @Param('clientId', new ParseUUIDPipe()) clientId: string,
    @Query() { week }: PlanDaysQuery,
  ) {
    return this.planDays.readWeek(req.user, clientId, week, auditContext(req));
  }

  @Put(':id')
  @ApiOperation({
    summary:
      'Change one day of one client: its exercises, its note, or both; `also` names later days.',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  saveDay(
    @Req() req: AuthedRequest,
    @Param('clientId', new ParseUUIDPipe()) clientId: string,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body() body: SavePlanDayDto,
    @RequiredIdempotencyKey() key: string,
  ) {
    return this.planDays.saveDay(req.user, clientId, id, body, key, auditContext(req));
  }

  @Post('undo')
  @HttpCode(200)
  @ApiOperation({
    summary: 'Take one change back from its days; one trained or changed since stays as it is.',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  undo(
    @Req() req: AuthedRequest,
    @Param('clientId', new ParseUUIDPipe()) clientId: string,
    @Body() body: UndoPlanDaysDto,
    @RequiredIdempotencyKey() key: string,
  ) {
    return this.planDays.undo(req.user, clientId, body, key, auditContext(req));
  }

  @Post('move')
  @HttpCode(200)
  @ApiOperation({
    summary:
      'One day to another date; `also` names days that go by as many days. Only dates change.',
  })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  move(
    @Req() req: AuthedRequest,
    @Param('clientId', new ParseUUIDPipe()) clientId: string,
    @Body() body: MovePlanDayDto,
    @RequiredIdempotencyKey() key: string,
  ) {
    return this.planDays.move(req.user, clientId, body, key, auditContext(req));
  }

  @Post()
  @ApiOperation({ summary: 'One saved workout as one more day, together with its changes.' })
  @ApiHeader({ name: 'Idempotency-Key', required: true })
  add(
    @Req() req: AuthedRequest,
    @Param('clientId', new ParseUUIDPipe()) clientId: string,
    @Body() body: AddPlanDayDto,
    @RequiredIdempotencyKey() key: string,
  ) {
    return this.planDays.add(req.user, clientId, body, key, auditContext(req));
  }
}
