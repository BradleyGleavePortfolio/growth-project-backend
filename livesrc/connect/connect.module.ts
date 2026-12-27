import { Logger, Module, OnModuleInit } from '@nestjs/common';
import { JwksVerifierService } from '../auth/jwks.service';
import { ConnectController } from './connect.controller';
import { ConnectOnboardingReturnController } from './connect-onboarding-return.controller';
import { armReadyRecheck, checkPlatformEnabled } from './connect-ready-recheck';
import { ConnectModuleState } from './connect.module-state';
import { type ConnectOnboardingUrl, resolveConnectOnboardingUrl } from './connect-onboarding-urls';
import { ConnectService } from './connect.service';
import { ChargeSettlementService } from './fees/charge-settlement.service';
import { FeePolicyService } from './fees/fee-policy.service';
import { PayoutReadinessService } from './fees/payout-readiness.service';
import { ReconciliationService } from './fees/reconciliation.service';
import { SplitLedgerService } from './fees/split-ledger.service';
import { TransferOrchestratorService } from './fees/transfer-orchestrator.service';
import { StripeConnectApiError, StripeConnectApiService } from './stripe-connect-api.service';

// Phase 1 Connect module — Stripe Express account creation, onboarding/login
// links, and webhook-driven mirror. See /CONNECT_MASTER_PLAN.md §Phase 1.
//
// onModuleInit performs the "real or flagged" boot gate:
//   - STRIPE_SECRET_KEY present + shaped correctly (sk_test_* / sk_live_*)
//   - Stripe Connect platform-enabled probe (GET /v1/accounts?limit=1)
//
// On failure we log a clear warning AND set ConnectModuleState.ready=false
// so every controller route returns 503 + an actionable message. We do NOT
// crash the process — the rest of the backend (SaaS billing, etc.) must
// still boot. When only the Stripe call failed, a later money request asks
// again (connect-ready-recheck.ts).
@Module({
  controllers: [ConnectController, ConnectOnboardingReturnController],
  providers: [
    ConnectService,
    StripeConnectApiService,
    ConnectModuleState,
    // Phase 4-5 — fee policy + split ledger + follow-on transfer worker.
    FeePolicyService,
    SplitLedgerService,
    TransferOrchestratorService,
    ChargeSettlementService,
    // Phase 6 — payout readiness cache + Stripe-vs-ledger reconciliation.
    PayoutReadinessService,
    ReconciliationService,
    // JwtAuthGuard (provided globally in AppModule via APP_GUARD) injects
    // JwksVerifierService. Controllers that mount JwtAuthGuard via
    // @UseGuards must have it in scope; BillingModule does the same.
    JwksVerifierService,
  ],
  exports: [
    ConnectService,
    ConnectModuleState,
    StripeConnectApiService,
    FeePolicyService,
    SplitLedgerService,
    TransferOrchestratorService,
    ChargeSettlementService,
    PayoutReadinessService,
    ReconciliationService,
  ],
})
export class ConnectModule implements OnModuleInit {
  private readonly logger = new Logger(ConnectModule.name);

  constructor(
    private readonly state: ConnectModuleState,
    private readonly stripeConnect: StripeConnectApiService,
  ) {}

  async onModuleInit() {
    // Skip the live probe during unit tests — Jest sets NODE_ENV=test and
    // tests inject their own fixture state via ConnectModuleState directly.
    if (process.env.NODE_ENV === 'test') {
      this.state.ready = !!process.env.STRIPE_SECRET_KEY;
      this.state.reason = this.state.ready ? null : 'STRIPE_SECRET_KEY unset (test mode)';
      return;
    }

    try {
      this.stripeConnect.requireSecret();
    } catch (err) {
      const msg = (err as Error)?.message ?? 'Stripe Connect: secret not usable';
      this.logger.warn(`Connect routes disabled: ${msg}`);
      this.state.ready = false;
      this.state.reason = msg;
      return;
    }

    const calledAt = Date.now();
    try {
      await checkPlatformEnabled(this.stripeConnect);
    } catch (err) {
      const msg =
        err instanceof StripeConnectApiError
          ? err.message
          : ((err as Error)?.message ?? 'Stripe Connect platform check failed');
      this.logger.warn(`Connect routes disabled: ${msg}`);
      this.state.ready = false;
      this.state.reason = msg;
      armReadyRecheck(this.state, this.stripeConnect, calledAt);
      return;
    }

    // The return and refresh addresses are checked at link-creation time (so
    // the module can still serve GET /v1/connect/accounts/me as a status read
    // without them). STRIPE-READY-BE: the boot log reads the same resolution
    // as the link routes (connect-onboarding-urls.ts): unset addresses are
    // built from FLY_APP_NAME, so this warns only when neither is usable. No
    // value is logged.
    this.warnUnusableAddress(
      'STRIPE_CONNECT_REFRESH_URL',
      resolveConnectOnboardingUrl('STRIPE_CONNECT_REFRESH_URL'),
    );
    this.warnUnusableAddress(
      'STRIPE_CONNECT_RETURN_URL',
      resolveConnectOnboardingUrl('STRIPE_CONNECT_RETURN_URL'),
    );

    this.state.ready = true;
    this.state.reason = null;
    this.logger.log('Stripe Connect platform check passed — routes enabled.');
  }

  private warnUnusableAddress(name: string, resolved: ConnectOnboardingUrl): void {
    if (resolved.ok) return;
    this.logger.warn(
      resolved.problem === 'missing'
        ? `${name} is unset and FLY_APP_NAME is not usable — POST /coach/connect/onboarding-link and POST /v1/connect/accounts/onboarding-link will return 503 until one is set.`
        : `${name} is not an https URL — POST /coach/connect/onboarding-link and POST /v1/connect/accounts/onboarding-link will return 503 until it is fixed or unset.`,
    );
  }
}
