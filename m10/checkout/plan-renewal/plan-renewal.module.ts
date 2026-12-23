import { Module } from '@nestjs/common';
import { AuthModule } from '../../auth/auth.module';
import { ConnectModule } from '../../connect/connect.module';
import { NotificationsModule } from '../../notifications/notifications.module';
import { ChurnedClientsController } from './churned-clients.controller';
import { ChurnedClientsService } from './churned-clients.service';
import { PlanRenewalController } from './plan-renewal.controller';
import { PlanRenewalService } from './plan-renewal.service';

/** RENEWAL-BE: the plan-renewal sequence (sweep, the step pushes, pop-up ack); CHURN-BE: the coach's churned list. FEATURE_PLAN_RENEWAL, default off. */
@Module({
  // ConnectModule exports ConnectService: the sweep re-reads a not-ready coach from Stripe
  // (STRIPE-RENEWAL-REFRESH-BE), the same import CheckoutModule makes.
  imports: [AuthModule, ConnectModule, NotificationsModule],
  controllers: [PlanRenewalController, ChurnedClientsController],
  providers: [PlanRenewalService, ChurnedClientsService],
})
export class PlanRenewalModule {}
