/**
 * PartialRefundDecisionService — F2 coach-decision surface for partial refunds.
 *
 * Operator decision (F2 brief §4): a FULL refund already cancels pending drops
 * (PR-16, untouched). A PARTIAL refund must NOT auto-cancel — instead the coach
 * gets a decision card on the affected client offering "Keep drops" or
 * "Unassign drops".
 *
 * Hook: RefundDisputeHandlerService calls `onPartialRefund` when a ChargeRefund
 * is applied whose cumulative amount stays below the purchase amount (so
 * `entitlement_active` remains true). We create a PartialRefundDecision with
 * decision='pending'. The row is keyed on the unique stripe_refund_id so Stripe
 * webhook redelivery collapses to the same pending decision (idempotent).
 *
 * The hook is also gated by FEATURE_NAMED_REGIMES — while the flag is OFF no
 * decision rows are written, so the feature is invisible end-to-end.
 */

import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { movedAwayClientIds } from '../checkout/moved-client-money';
import { PrismaService } from '../prisma.service';
import { PurchaseFanoutService } from '../packages/purchase-fanout.service';
import { isNamedRegimesEnabled } from './named-regimes.feature';

export interface PendingRefundDecisionItem {
  id: string;
  client_purchase_id: string;
  stripe_refund_id: string;
  decision: string;
  created_at: Date;
  client_user_id: string | null;
  amount_cents: number;
}

@Injectable()
export class PartialRefundDecisionService {
  private readonly logger = new Logger(PartialRefundDecisionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly fanout: PurchaseFanoutService,
  ) {}

  /**
   * Create a pending coach-decision row for a partial refund. Called from the
   * refund webhook handler AFTER the ChargeRefund row is applied and the
   * purchase-level state has been (or stays) entitlement_active=true.
   *
   * No-op when the feature flag is OFF. Idempotent under Stripe redelivery via
   * the unique stripe_refund_id (a duplicate insert is swallowed as a no-op).
   *
   * R81 PR #401 F2 — the find-then-create pair is race-safe: the check and the
   * insert run inside a single transaction (the ambient tx when one is supplied,
   * otherwise a fresh $transaction) and a P2002 unique-constraint violation on
   * `stripe_refund_id` is caught as an idempotent skip (logged, not thrown). A
   * concurrent Stripe redelivery whose findUnique observed null before the first
   * delivery committed therefore collapses to the same pending decision instead
   * of propagating an uncaught P2002 to the webhook handler. (Same lesson as the
   * dispute-path P2002-catch six rows up the call graph; matches PR #395 F1.)
   *
   * `upsert` is deliberately NOT used: the regime version backing a decision can
   * change between retries and an upsert would silently overwrite committed
   * financial state.
   *
   * @returns true when a new pending row was created, false otherwise.
   */
  async onPartialRefund(
    args: {
      client_purchase_id: string;
      stripe_refund_id: string;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    if (!isNamedRegimesEnabled()) return false;

    // Run the check-and-create atomically. When the caller already holds a
    // transaction we reuse it (Prisma cannot nest $transaction on a
    // TransactionClient); otherwise we open our own so the findUnique and the
    // create share one snapshot/commit boundary.
    if (tx) {
      return this.createPendingDecision(tx, args);
    }
    return this.prisma.$transaction((innerTx) => this.createPendingDecision(innerTx, args));
  }

  /**
   * Find-or-create the pending decision row inside the supplied transaction.
   * The create is attempted directly; a P2002 (duplicate stripe_refund_id) is
   * an idempotent skip — a concurrent delivery already inserted the row.
   */
  private async createPendingDecision(
    tx: Prisma.TransactionClient,
    args: { client_purchase_id: string; stripe_refund_id: string },
  ): Promise<boolean> {
    const existing = await tx.partialRefundDecision.findUnique({
      where: { stripe_refund_id: args.stripe_refund_id },
      select: { id: true },
    });
    if (existing) return false;

    try {
      await tx.partialRefundDecision.create({
        data: {
          client_purchase_id: args.client_purchase_id,
          stripe_refund_id: args.stripe_refund_id,
          decision: 'pending',
        },
      });
    } catch (err) {
      // P2002 = unique-constraint violation on stripe_refund_id: a concurrent
      // Stripe redelivery won the race and inserted the pending row between our
      // findUnique and this create. Treat as an idempotent no-op, never throw.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        this.logger.log(
          `onPartialRefund: concurrent insert collapsed (P2002) for purchase=${args.client_purchase_id} refund=${args.stripe_refund_id}`,
        );
        return false;
      }
      throw err;
    }

    this.logger.log(
      `onPartialRefund: pending decision created for purchase=${args.client_purchase_id} refund=${args.stripe_refund_id}`,
    );
    return true;
  }

  /**
   * List pending partial-refund decisions for the calling coach. Joined to the
   * purchase so the mobile card can show which client + amount is affected.
   */
  async listPendingForCoach(coachUserId: string): Promise<PendingRefundDecisionItem[]> {
    const rows = await this.prisma.partialRefundDecision.findMany({
      where: {
        decision: 'pending',
        client_purchase: { coach_user_id: coachUserId },
      },
      orderBy: { created_at: 'desc' },
      select: {
        id: true,
        client_purchase_id: true,
        stripe_refund_id: true,
        decision: true,
        created_at: true,
        client_purchase: {
          select: { client_user_id: true, amount_cents: true },
        },
      },
    });
    // CONTRACT-1: a client who moved away is never linked (the decision stays).
    const ids = rows.map((r) => r.client_purchase.client_user_id);
    const moved = await movedAwayClientIds(this.prisma, coachUserId, ids);
    return rows.map((r) => ({
      id: r.id,
      client_purchase_id: r.client_purchase_id,
      stripe_refund_id: r.stripe_refund_id,
      decision: r.decision,
      created_at: r.created_at,
      client_user_id: moved.has(r.client_purchase.client_user_id)
        ? null
        : r.client_purchase.client_user_id,
      amount_cents: r.client_purchase.amount_cents,
    }));
  }

  /**
   * Apply a coach decision to a pending partial-refund decision.
   *   - 'keep_drops'     => mark decided, leave ScheduledDrops untouched.
   *   - 'unassign_drops' => mark decided AND cancel the buyer's pending/due
   *                          drops via cancelPendingForPurchase.
   *
   * Validates the decision row exists, is still pending, and belongs to the
   * calling coach (404 otherwise so another coach's decision is never leaked).
   * The decision write + drop-cancel run in one transaction.
   */
  async decide(
    coachUserId: string,
    stripeRefundId: string,
    decision: 'keep_drops' | 'unassign_drops',
  ): Promise<{ id: string; decision: string; drops_canceled: number }> {
    const row = await this.prisma.partialRefundDecision.findUnique({
      where: { stripe_refund_id: stripeRefundId },
      select: {
        id: true,
        decision: true,
        client_purchase_id: true,
        client_purchase: { select: { coach_user_id: true } },
      },
    });
    if (!row || row.client_purchase.coach_user_id !== coachUserId) {
      throw new NotFoundException('Refund decision not found');
    }
    if (row.decision !== 'pending') {
      throw new NotFoundException('Refund decision already decided');
    }

    let dropsCanceled = 0;
    await this.prisma.$transaction(async (tx) => {
      // WHERE-guard on decision='pending' makes the decision write idempotent:
      // a concurrent second decide matches zero rows. Capturing count and
      // throwing on zero rolls back the loser of a keep_drops/unassign_drops
      // race INSIDE the tx, so cancelPendingForPurchase never runs against a
      // decision this call did not actually persist (otherwise a concurrent
      // unassign_drops could cancel the buyer's drops while the committed
      // decision is keep_drops).
      const updated = await tx.partialRefundDecision.updateMany({
        where: { id: row.id, decision: 'pending' },
        data: {
          decision,
          decided_at: new Date(),
          decided_by_coach_user_id: coachUserId,
        },
      });
      if (updated.count === 0) {
        throw new NotFoundException('Refund decision already decided');
      }

      if (decision === 'unassign_drops') {
        // PACKAGE-REPEATS-BE: the dispatcher writes the next row of a text under a lock on the purchase. This way out
        // writes no purchase, so it takes that lock itself: a row that is being written is there to be canceled.
        await tx.$executeRaw`SELECT 1 FROM "ClientPurchase" WHERE "id" = ${row.client_purchase_id} FOR NO KEY UPDATE`;
        dropsCanceled = await this.fanout.cancelPendingForPurchase(
          row.client_purchase_id,
          'partial_refund_decision',
          tx,
        );
      }
    });

    this.logger.log(
      `decide: refund=${stripeRefundId} decision=${decision} drops_canceled=${dropsCanceled} by coach=${coachUserId}`,
    );
    return { id: row.id, decision, drops_canceled: dropsCanceled };
  }
}
