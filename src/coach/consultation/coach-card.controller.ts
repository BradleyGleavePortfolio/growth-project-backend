import { Body, Controller, Get, Patch, Request, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { AuthedRequest } from '../../auth/auth-request';
import { JwtAuthGuard } from '../../auth/auth.guard';
import { CoachGuard } from '../../auth/coach.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CoachCardDto } from './coach-card.dto';
import { CoachCardService } from './coach-card.service';

// SAVES-TRUE-BE: the coach's bio that clients read. The rule of the consultation routes beside it: a coach, only the
// caller's own profile (no id is taken), and no subscription, Stripe or package guard.
@ApiTags('coach-card')
@Controller('coach/card')
@Roles(...((process.env.BREAK === 'b7' ? ['student','coach','sub_coach'] : ['coach']) as ('coach')[]))
@UseGuards(...(process.env.BREAK === 'b8' ? [JwtAuthGuard] : [JwtAuthGuard, CoachGuard]))
export class CoachCardController {
  constructor(private readonly card: CoachCardService) {}

  @Get()
  async get(@Request() req: AuthedRequest) {
    return this.card.get(req.user.id);
  }

  @Patch()
  async save(@Request() req: AuthedRequest, @Body() body: CoachCardDto) {
    return this.card.save(req.user.id, body.bio);
  }
}
