import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { RolesGuard } from '../auth/roles.guard';
import { FoodModule } from '../food/food.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { CopilotController, CopilotFeatureGuard } from './copilot.controller';
import { CopilotService } from './copilot.service';
import { LogBoxService } from './log-box.service';

/** COPILOT-BE: Path Copilot, the client's side (owner #162-1 style A). AiEgressService comes from the global AiEgressModule. */
@Module({
  imports: [AuthModule, FoodModule, NotificationsModule],
  controllers: [CopilotController],
  providers: [CopilotService, LogBoxService, CopilotFeatureGuard, RolesGuard],
})
export class CopilotModule {}
