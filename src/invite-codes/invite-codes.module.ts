import { Module } from '@nestjs/common';
import { BillingModule } from '../billing/billing.module';
import { ConnectModule } from '../connect/connect.module';
import { CoachCodeToolsController } from './coach-code-tools.controller';
import { CoachCodeToolsService } from './coach-code-tools.service';
import { InviteCodesController } from './invite-codes.controller';
import { InviteCodesService } from './invite-codes.service';
import { InviteGrantModule } from '../invite-grant/invite-grant.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PackagesModule } from '../packages/packages.module';
import { ThrottlerModule } from '../throttler/throttler.module';

// PrismaService and SupabaseService are provided globally. Guards
// (JwtAuthGuard, CoachGuard) and JwksVerifierService are provided by the
// @Global SecurityGuardsModule — InviteCodesModule does NOT import AuthModule
// (that would re-open the AuthModule ↔ InviteCodesModule cycle that
// AuthService → InviteCodesService closes on the runtime side).
//
// BillingModule is imported so the invite-code controller can read coach
// subscription state when redeeming a coach invite. PackagesModule gives
// TrialUsageService for the paid join's quote (JOINQUOTE). ConnectModule (it
// imports nothing) gives ConnectService for `share_needs_get_paid`.
// NotificationsModule: the phone notice of a flagged client's join (FLAG-PUSH-BE).
@Module({
  imports: [
    BillingModule,
    ConnectModule,
    InviteGrantModule,
    NotificationsModule,
    PackagesModule,
    ThrottlerModule,
  ],
  controllers: [InviteCodesController, CoachCodeToolsController],
  providers: [InviteCodesService, CoachCodeToolsService],
  exports: [InviteCodesService],
})
export class InviteCodesModule {}
