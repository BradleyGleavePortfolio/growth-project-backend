import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { AuthedRequest } from '../auth/auth-request';
import { JwtAuthGuard } from '../auth/auth.guard';
import { CoachGuard } from '../auth/coach.guard';
import { ClientEntitlementGuard } from '../common/guards/client-entitlement.guard';
import { OpenToCoachlessClient } from '../common/decorators/open-to-coachless-client.decorator';
import {
  AssignDailyPlanDto,
  AssignDailyPlanToSeveralDto,
  CreateDailyMealPlanDto,
  CreateMealTemplateDto,
  EndDailyPlanAssignmentDto,
  UpdateDailyMealPlanDto,
  UpdateMealTemplateDto,
} from './real-meal-plans.dto';
import { RealMealPlansService } from './real-meal-plans.service';

@ApiTags('real-meal-plans')
@Controller()
@UseGuards(JwtAuthGuard, CoachGuard)
export class CoachMealTemplatesController {
  constructor(private readonly meals: RealMealPlansService) {}

  @Post('coach/meal-templates')
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  create(@Req() req: AuthedRequest, @Body() dto: CreateMealTemplateDto) {
    return this.meals.createTemplate(req.user.id, dto);
  }

  @Get('coach/meal-templates')
  list(@Req() req: AuthedRequest) {
    return this.meals.listTemplates(req.user.id);
  }

  @Get('coach/meal-templates/:id')
  get(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.meals.getTemplate(req.user.id, id);
  }

  @Patch('coach/meal-templates/:id')
  update(@Req() req: AuthedRequest, @Param('id') id: string, @Body() dto: UpdateMealTemplateDto) {
    return this.meals.updateTemplate(req.user.id, id, dto);
  }

  @Delete('coach/meal-templates/:id')
  archive(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.meals.archiveTemplate(req.user.id, id);
  }
}

@ApiTags('real-meal-plans')
@Controller()
@UseGuards(JwtAuthGuard, CoachGuard)
export class CoachDailyMealPlansController {
  constructor(private readonly meals: RealMealPlansService) {}

  @Post('coach/daily-meal-plans')
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  create(@Req() req: AuthedRequest, @Body() dto: CreateDailyMealPlanDto) {
    return this.meals.createPlan(req.user.id, dto);
  }

  @Get('coach/daily-meal-plans')
  list(@Req() req: AuthedRequest) {
    return this.meals.listPlans(req.user.id);
  }

  @Get('coach/daily-meal-plans/:id')
  get(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.meals.getPlan(req.user.id, id);
  }

  @Patch('coach/daily-meal-plans/:id')
  update(@Req() req: AuthedRequest, @Param('id') id: string, @Body() dto: UpdateDailyMealPlanDto) {
    return this.meals.updatePlan(req.user.id, id, dto);
  }

  @Delete('coach/daily-meal-plans/:id')
  archive(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.meals.archivePlan(req.user.id, id);
  }

  @Post('coach/daily-meal-plans/:id/assignments')
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  @HttpCode(HttpStatus.CREATED)
  assign(@Req() req: AuthedRequest, @Param('id') id: string, @Body() dto: AssignDailyPlanDto) {
    return this.meals.assignPlan(req.user.id, id, dto);
  }

  // SEVERAL-CLIENTS-BE: up to 50 clients picked by hand, a result for each; no key, pressed twice gives it once.
  @Post('coach/daily-meal-plans/:id/assignments/several')
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  assignToSeveral(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Body() dto: AssignDailyPlanToSeveralDto,
  ) {
    return this.meals.assignPlanToSeveral(req.user.id, id, dto);
  }

  @Get('coach/daily-meal-plans/:id/assignments')
  listAssignments(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.meals.listAssignmentsForCoach(req.user.id, id);
  }

  // MEALPLAN-END: 204 once the client's last day on the plan is ends_on or earlier.
  @Post('coach/daily-meal-plans/:id/assignments/:assignmentId/end')
  @Throttle({ default: { ttl: 60_000, limit: 30 } })
  @HttpCode(HttpStatus.NO_CONTENT)
  endAssignment(
    @Req() req: AuthedRequest,
    @Param('id') id: string,
    @Param('assignmentId') assignmentId: string,
    @Body() dto: EndDailyPlanAssignmentDto,
  ) {
    return this.meals.endAssignment(req.user.id, id, assignmentId, dto);
  }
}

@ApiTags('real-meal-plans')
@Controller()
@UseGuards(JwtAuthGuard, ClientEntitlementGuard)
// B23: a client with no coach reads today's plan (empty until a coach assigns one).
@OpenToCoachlessClient()
export class ClientMealPlanController {
  constructor(private readonly meals: RealMealPlansService) {}

  // GET /me/meal-plan/today — today's plan(s). Optional ?date=YYYY-MM-DD
  // for selectively viewing a future or past day.
  @Get('me/meal-plan/today')
  today(@Req() req: AuthedRequest, @Query('date') date?: string) {
    return this.meals.getTodayForClient(req.user.id, date);
  }
}
