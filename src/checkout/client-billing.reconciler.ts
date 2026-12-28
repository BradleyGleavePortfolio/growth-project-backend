import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ClientBillingService } from './client-billing.service';
import { dunningErrorCode } from './dunning-v2/dunning-v2.safe-error';
import { UnpaidChoiceService } from './unpaid-choice/unpaid-choice.service';

/** Hourly at minute 37 UTC: away from the dunning v2 sweep (minute 7). */
export const CLIENT_BILLING_RECONCILE_CRON_EXPRESSION = '37 * * * *';

/**
 * MOVEBILL: every 5 minutes, so a moved client's old plan stops renewing
 * within minutes of the move (its failed-payment notices stop at the move
 * itself: the dunning senders skip a stamped purchase).
 */
export const MOVED_PLAN_RENEWAL_CRON_EXPRESSION = '*/5 * * * *';

/**
 * S-DUNNING-R2 (owner 2A) — finishes a client's in-dunning cancel whose
 * Stripe cancel did not complete after the invoice was voided (the voided
 * invoice turns the subscription active again, so an unfinished cancel would
 * otherwise renew next month), and, with FEATURE_DUNNING_V2 on, applies 2A to
 * a cycle whose subscription was set to cancel outside the app.
 *
 * Every step is idempotent (Stripe Idempotency-Keys, already-void and
 * already-canceled count as done), so two machines running the same tick do
 * no harm. Within one process a slow tick is never stacked (`running`).
 */
@Injectable()
export class ClientBillingReconciler {
  private readonly logger = new Logger(ClientBillingReconciler.name);
  private running = false;
  private movedRunning = false;

  constructor(
    private readonly billing: ClientBillingService,
    @Optional() private readonly choices?: UnpaidChoiceService,
  ) {}

  @Cron(CLIENT_BILLING_RECONCILE_CRON_EXPRESSION, {
    name: 'client-billing-reconcile',
    timeZone: 'UTC',
  })
  async handleCron(): Promise<void> {
    if (this.running) {
      this.logger.warn('client billing reconcile: previous tick still running, skipping');
      return;
    }
    this.running = true;
    try {
      const out = await this.billing.reconcile();
      if (out.finished + out.applied + out.failed > 0) {
        this.logger.log(JSON.stringify({ event: 'client_billing.reconcile_completed', ...out }));
      }
      // UNPAID-CHOICE-BE: then every Remove of a coach that stopped half way.
      const removes = await this.choices?.finishRemoves();
      if (removes && removes.finished + removes.failed > 0) {
        this.logger.log(JSON.stringify({ event: 'unpaid_choice.removes_completed', ...removes }));
      }
    } catch (err: unknown) {
      this.logger.error(`client billing reconcile: fatal error: ${dunningErrorCode(err)}`);
    } finally {
      this.running = false;
    }
  }

  /** MOVEBILL (MOVE-BILLING option 1): renewal off on plans left by a move. */
  @Cron(MOVED_PLAN_RENEWAL_CRON_EXPRESSION, {
    name: 'client-billing-moved-plans',
    timeZone: 'UTC',
  })
  async handleMovedPlans(): Promise<void> {
    if (this.movedRunning) return;
    this.movedRunning = true;
    try {
      const out = await this.billing.endPlansLeftByMove();
      if (out.ended + out.failed > 0) {
        this.logger.log(JSON.stringify({ event: 'client_billing.moved_plans_completed', ...out }));
      }
      // COACH-GONE-DELIVERY: renewal off while the plan's coach is leaving, back on if he stays.
      const gone = await this.billing.syncPlansOfLeavingCoaches();
      if (gone.ended + gone.resumed + gone.failed > 0) {
        this.logger.log(
          JSON.stringify({ event: 'client_billing.leaving_coach_plans_completed', ...gone }),
        );
      }
    } catch (err: unknown) {
      this.logger.error(`moved plans: fatal error: ${dunningErrorCode(err)}`);
    } finally {
      // OR-1221-K1: renewal off on plans of a coach who disconnected Stripe. Its own try, after the
      // steps above, so a throw in either one never skips it and its throw never stops the next run.
      try {
        const cut = await this.billing.endPlansOfDisconnectedCoaches();
        if (cut.ended + cut.ended_now + cut.failed > 0) {
          this.logger.log(
            JSON.stringify({ event: 'client_billing.disconnected_coach_plans_completed', ...cut }),
          );
        }
      } catch (err: unknown) {
        this.logger.error(`disconnected coach plans: fatal error: ${dunningErrorCode(err)}`);
      }
      this.movedRunning = false;
    }
  }
}
