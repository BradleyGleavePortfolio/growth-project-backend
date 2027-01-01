import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Put,
  Request,
  UseGuards,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { AuthedRequest } from '../auth/auth-request';
import { JwtAuthGuard } from '../auth/auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { OpenToCoachlessClient } from '../common/decorators/open-to-coachless-client.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { keepRomanContextFor } from '../roman/context/roman-context-invalidation';
import { BuiltMealDto, LogBuiltMealDto } from './built-meals.dto';
import { BuiltMealsService } from './built-meals.service';
import { withClientKey } from './log.dto';

/**
 * Meals built from a chain's menu (GET /foods/chains): basic self logging like /log/food, so open to every client, one
 * without a coach too, and while a plan's payment is late.
 */
@ApiTags('food')
@Controller('me/foods/built')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('student')
@OpenToCoachlessClient()
export class BuiltMealsController {
  constructor(private built: BuiltMealsService) {}

  @Get()
  usuals(@Request() req: AuthedRequest) {
    return this.built.usuals(req.user.id);
  }

  @Get(':foodItemId')
  one(@Request() req: AuthedRequest, @Param('foodItemId') foodItemId: string) {
    return this.built.one(req.user.id, foodItemId);
  }

  @Post()
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  add(
    @Request() req: AuthedRequest,
    @Body() body: LogBuiltMealDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ) {
    return this.built.add(req.user.id, withClientKey(body, idempotencyKey), () =>
      keepRomanContextFor(req),
    );
  }

  @Put('entries/:entryId')
  @Throttle({ default: { ttl: 60_000, limit: 60 } })
  change(
    @Request() req: AuthedRequest,
    @Param('entryId') entryId: string,
    @Body() body: BuiltMealDto,
  ) {
    return this.built.change(req.user.id, entryId, body);
  }
}
