import { Module, forwardRef } from '@nestjs/common';
import { CoachController } from './coach.controller';
import { ClientGuidelinesController } from './client-guidelines.controller';
import { CoachService } from './coach.service';
import { ClientFollowsService } from './client-follows.service';
import { CallPageController } from './call-page.controller';
import { CallPageService } from './call-page.service';
import { ClientFirstDaysController, CoachFirstDaysController } from './first-days.controller';
import { FirstDaysService } from './first-days.service';
import { CoachEffectivenessService } from './coach-effectiveness.service';
import { CoachEffectivenessScheduler } from './coach-effectiveness.scheduler';
import { CoachAlertsService } from './coach-alerts.service';
import { CoachAlertsController } from './coach-alerts.controller';
import { CoachOnboardingService } from './coach-onboarding.service';
import { CoachOnboardingController } from './coach-onboarding.controller';
// COACH-CONSULT-BE-134 — the coach consultation K0-K8 (/coach/consultation).
import { CoachConsultationController } from './consultation/coach-consultation.controller';
import { CoachConsultationService } from './consultation/coach-consultation.service';
import { CoachCardController } from './consultation/coach-card.controller';
import { CoachCardService } from './consultation/coach-card.service';
import { InviteCodesModule } from '../invite-codes/invite-codes.module';
// Stage 3 — coach-facing cross-pillar federation. Reuses FederationService
// and FinanceAdminClient from AdminModule (already imported via forwardRef).
import { CrossPillarController } from './cross-pillar/cross-pillar.controller';
import { CrossPillarService } from './cross-pillar/cross-pillar.service';
import { CrossPillarPracticeGuard } from './cross-pillar/cross-pillar-practice.guard';
import { PracticeTypeController } from './practice-type/practice-type.controller';
import { PracticeTypeService } from './practice-type/practice-type.service';
import { AuthModule } from '../auth/auth.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { AdminModule } from '../admin/admin.module';
// EFF-3: SubCoachScopeService resolves the authorized client roster for a
// coach (head → full roster; sub → assigned). SubCoachModule is @Global so
// the provider is reachable, but we import it explicitly here so the
// CoachEffectivenessService dependency is declared at the module we own.
import { SubCoachModule } from '../sub-coach/sub-coach.module';
import { MealPhotoModule } from '../log/meal-photo.module';
// EFF-2: coach-facing self-service effectiveness route.
import { CoachEffectivenessController } from './coach-effectiveness.controller';
// LTV metrics suite — Coach Command Center revenue dashboard
import { LtvMetricsController } from './command-center/ltv-metrics.controller';
import { LtvMetricsService } from './command-center/ltv-metrics.service';
// Coach Command Center — 5 P0 endpoints + churn intervention flow
import { CommandCenterController } from './command-center/command-center.controller';
import { CommandCenterService } from './command-center/command-center.service';
import { ChurnInterventionService } from './command-center/churn-intervention.service';

// PrismaService provided globally via PrismaModule.
//
// Phase 6A/6B additions:
//   * CoachEffectivenessService — per-coach scalar score (admin-only consumer)
//   * CoachEffectivenessScheduler — nightly recompute (05:00 UTC default)
//   * CoachAlertsService — proactive red-flag alert writer + ack flow
//   * CoachAlertsController — coach-facing /coach/alerts surface
//
// Phase 6B push delivery: NotificationsModule imported so CoachAlertsService
// can inject NotificationsService.pushToCoach.
//
// Phase 6D additions:
//   * CoachOnboardingService — 6-step wizard state machine; exported so
//     AdminModule.promoteUser can call startWizard() at promote time.
//   * CoachOnboardingController — coach-scoped /coach/onboarding endpoints.
//
// Phase 1E addition:
//   * AdminModule is imported with forwardRef() to break the
//     CoachModule ↔ AdminModule circular reference. CoachModule needs
//     AdminPtmService (for the coach-scoped risk board); AdminModule
//     needs CoachModule (for CoachOnboardingService and CoachAlertsService).
//   * AdminPtmService is resolved from the AdminModule export rather
//     than re-declared here so the bucket logic stays in one place.
//
// CoachAlertsService, CoachEffectivenessService, and CoachOnboardingService are
// exported so AdminModule (admin endpoints) and PtmModule (PTM-recompute →
// alert hook) can inject them.
//
// LTV metrics addition:
//   * LtvMetricsService — computes the LTV metrics suite from ClientPurchase data
//   * LtvMetricsController — exposes GET /coach/command-center/ltv-metrics
@Module({
  imports: [
    AuthModule,
    NotificationsModule,
    forwardRef(() => AdminModule),
    SubCoachModule,
    // CoachConsultationService reads the coach's /join link (lazy-create).
    InviteCodesModule,
    // MEAL-PHOTO-BE: CoachService signs the photos of the food its summary and timeline return.
    MealPhotoModule,
  ],
  controllers: [
    CoachController,
    // CALL-PAGE: the page before the weekly call, and the coach's private notes on a client.
    CallPageController,
    // THIRTY-DAYS: the first 30 days of a package, for the client and for their coach.
    ClientFirstDaysController,
    CoachFirstDaysController,
    // GUIDE-READ-128: GET /coach/my-guidelines for the client (student role).
    ClientGuidelinesController,
    CoachAlertsController,
    CoachOnboardingController,
    CoachConsultationController,
    CoachCardController,
    // EFF-2 — GET /coach/my-effectiveness (coach-role-guarded)
    CoachEffectivenessController,
    // Stage 3
    CrossPillarController,
    PracticeTypeController,
    // LTV metrics
    LtvMetricsController,
    // Command Center P0 endpoints
    CommandCenterController,
  ],
  providers: [
    CoachService,
    // CLIENT-FOLLOWS-BE: what a client follows now and their past sessions.
    ClientFollowsService,
    CallPageService,
    FirstDaysService,
    CoachEffectivenessService,
    CoachEffectivenessScheduler,
    CoachAlertsService,
    CoachOnboardingService,
    CoachConsultationService,
    CoachCardService,
    // Stage 3
    CrossPillarService,
    CrossPillarPracticeGuard,
    PracticeTypeService,
    // LTV metrics
    LtvMetricsService,
    // Command Center
    CommandCenterService,
    ChurnInterventionService,
  ],
  exports: [CoachEffectivenessService, CoachAlertsService, CoachOnboardingService],
})
export class CoachModule {}
