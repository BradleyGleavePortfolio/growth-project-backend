import { Module } from '@nestjs/common';
import { CoachMoneyController } from './coach-money.controller';
import { CoachMoneyService } from './coach-money.service';

// S-COACH (agent 111) — TGP Money read model (/v1/coach/money/*).
// JwtAuthGuard, CoachOrOwnerGuard and NoActiveSubCoachGuard come from the
// @Global SecurityGuardsModule.
@Module({
  controllers: [CoachMoneyController],
  providers: [CoachMoneyService],
  exports: [CoachMoneyService],
})
export class CoachMoneyModule {}
