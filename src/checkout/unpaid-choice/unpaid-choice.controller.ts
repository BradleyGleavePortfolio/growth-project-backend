import { Body, Controller, Get, HttpCode, Param, Post, Request, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { IsIn } from 'class-validator';
import type { AuthedRequest } from '../../auth/auth-request';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CoachOrOwnerGuard } from '../../common/guards/coach-or-owner.guard';
import { NoActiveSubCoachGuard } from '../../common/guards/no-active-sub-coach.guard';
import { UNPAID_CHOICES, type UnpaidChoice, UnpaidChoiceService } from './unpaid-choice.service';

export class UnpaidChoiceDto {
  @IsIn(UNPAID_CHOICES)
  choice!: UnpaidChoice;
}

/**
 * UNPAID-CHOICE-BE: the clients of the coach whose plan stayed unpaid past day 10, and the coach's choice for each.
 * An assistant coach is refused as on the money pages. With FEATURE_DUNNING_V2 off the list is empty.
 */
@ApiTags('coach-payments')
@Controller('v1/coach/unpaid-choices')
@UseGuards(JwtAuthGuard, CoachOrOwnerGuard, NoActiveSubCoachGuard)
export class UnpaidChoiceController {
  constructor(private readonly choices: UnpaidChoiceService) {}

  @Roles('coach', 'owner')
  @Get()
  list(@Request() req: AuthedRequest) {
    return this.choices.list(req.user.id);
  }

  /** `id` is an entry's id. An id that is not one is the same 404 as one that no longer waits. */
  @Roles('coach', 'owner')
  @Post(':id')
  @HttpCode(200)
  choose(@Request() req: AuthedRequest, @Param('id') id: string, @Body() body: UnpaidChoiceDto) {
    const agent = req.headers?.['user-agent'];
    const ctx = { ip: req.ip ?? null, userAgent: typeof agent === 'string' ? agent : null };
    return this.choices.choose(req.user, id, body.choice, ctx);
  }
}
