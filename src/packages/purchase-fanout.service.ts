import { Injectable, Logger, Optional } from '@nestjs/common';
import type { ClientPurchase, Prisma } from '@prisma/client';
import { isSourceGone } from './asset-resolvers/assignable-asset-resolver.errors';
import { AssignableAssetResolverRegistry } from './asset-resolvers/assignable-asset-resolver.registry';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationKind } from '../notifications/notification-kind';
import { PrismaService } from '../prisma.service';
import { clientCadencePayload, clientClock, hasDay, isText, planPiece } from './drip-fire-at';
import { SHIPPED_STATUSES } from './drop-status';
import { runsAlready } from './welcome-package';
import { isBlocked, leftToDispatcher } from './text-gate';
import { attachPaidJoinTx, countPaidJoinTx } from '../invite-codes/join-package';
import {
  alertCoachOfFlaggedJoinTx,
  pushFlaggedClientAlert,
} from '../onboarding/flagged-join-alert';
import { moveToHouseCoachTx } from '../checkout/plan-renewal/house-join';
import { isLiveAccess } from '../checkout/dunning-v2/dunning-grace';
import { parseCheckoutTerms, planPriceFromTerms } from '../checkout/subscription-terms';
import { describeFailure } from '../observability/log-pii';
import {
  SchedulingSessionLifecycleService,
  type MoveCancelledSession,
} from '../scheduling/scheduling-session-lifecycle.service';

// PR-9 (Packages & Drip-Feed) — REAL fan-out body.
//
// Replaces the PR-4 no-op seam. onPurchaseEntitled() now:
//
//   1. Idempotently records the PurchaseFanout row (PR-4 contract preserved).
//   2. Loads the package's non-removed CoachPackageContent rows (authored in
//      PR-8) and SNAPSHOTS each into a ScheduledDrop row keyed on
//      (client_purchase_id, content_id) — the @@unique guard makes the seed
//      idempotent across Stripe webhook replays.
//   3. Per snapshot computes `fire_at` from the cadence:
//        - immediate                   → fire_at = now; MATERIALISE INLINE
//        - relative_to_purchase        → the client's own day, at 0:00 or a text's hour,
//                                        never earlier than the purchase (planPiece);
//                                        a text with after_minutes: that many minutes later
//        - fixed_calendar (future)     → fire_at = release_at
//        - fixed_calendar (past)       → fire_at = now; MATERIALISE INLINE
//        - fixed_calendar, a text      → its hour of that date where the client is; no row
//                                        when that date was over before the purchase
//        - on_completion / on_milestone → fire_at = null (PR-11 wires triggers)
//   4. For drops that should fire NOW it calls the PR-7
//      AssignableAssetResolverRegistry with the ambient `tx` so the
//      resolver's writes commit-or-roll-back together with the entitlement.
//      On success it stamps `materialised_ref` + `status='fired'` +
//      `fired_at`. PACKAGE-DAYS-BE: a text on a day or a date, and every
//      check-in, is left due for the dispatcher (text-gate.ts).
//   5. PACKAGE-DAYS-BE: no new text is planned when this purchase was fanned
//      out before (a plan paid again after a lock has no second Day 1), nor one
//      this client already got from the same piece by another purchase.
//
// IDEMPOTENCY (KEEPS PR-4 contract; PR-9 R1 closes the rollback-and-retry gap):
//   - PurchaseFanout.purchase_id @unique + upsert({update:{}}) — webhook
//     replay does not create a second row.
//   - ScheduledDrop.@@unique([client_purchase_id, content_id]) + use of
//     `skipDuplicates: true` on the bulk createMany — replay does not seed
//     duplicate drops.
//   - Immediate-materialisation guard (happy-path replay): after createMany
//     we re-read the drops we just seeded; we materialise ONLY drops whose
//     `materialised_ref IS NULL`. A happy-path replay finds the prior
//     fire's ref already set and skips.
//   - Rollback-and-retry replay (audit P1-1/P1-2 fix): the resolvers
//     additionally use STABLE per-(purchaseId, contentId) keys instead of
//     the regenerated scheduledDropId so a rolled-back+retried event
//     cannot double-fire downstream side-effects:
//       * workout → WorkoutBuilderIdempotencyKey value
//         `drip:workout:p={purchaseId}:c={contentId}`. The ledger is
//         written via `this.prisma` outside the outer tx, so it survives
//         the rollback and a retry observes the cached completed claim.
//       * auto_message → durable `DripResolverMarker(purpose=auto_message,
//         purchase_id, content_id)` claimed BEFORE sendAsCoach and
//         updated with the resulting CoachMessage id after. A retry
//         observes the marker and replays the cached message id without
//         a second send (see auto-message.resolver.ts for the
//         marker.materialised_ref==null reclaim case).
//       * meal_plan → `DailyMealPlanAssignment.drip_drop_id @unique`. The
//         per-drop key still regenerates on rollback, but the write rides
//         the outer tx so a rollback erases the row entirely — the retry
//         starts from a clean slate.
//       * pdf/video → `ClientAssetGrant @@unique[client_id, media_asset_id]`.
//         Composite is stable across UUID churn; retry collapses cleanly.
//     Net invariant: a rollback+retry of the same Stripe event id never
//     produces a second ClientWorkoutAssignment, CoachMessage,
//     DailyMealPlanAssignment, or ClientAssetGrant.
//
// ATOMICITY CONTRACT — IMMEDIATE RESOLVER FAILURE INSIDE THE TX:
//   We DO NOT swallow a resolver failure. We rethrow it so the outer
//   $transaction (opened by BillingService.handleEvent OR by
//   GuestCheckoutService.convertGuestToUser) rolls back the entire
//   purchase — the ClientPurchase.entitlement_active flip, the
//   PurchaseFanout row, every ScheduledDrop seed — together. Stripe (or
//   the guest reconciler) then retries the same event id and the
//   StripeProcessedEvent dedup + PR-7 per-type uniques make the retry
//   safe. One exception: a source that is gone for good (isSourceGone: a
//   moved client's copy day, a day plan the coach archived) is left due for
//   the dispatcher, which fails it at once and tells the coach. And a message
//   refused by a block between client and coach is left due; the dispatcher
//   skips it and tells nobody.
//
//   Rationale: PR-7's at-least-once contract is documented assuming a
//   crash between successful materialisation and ref-persist (the
//   per-drop @unique covers the loser). A resolver-internal failure
//   that NEVER materialised the deliverable is a different beast — if
//   we committed the money + entitlement and silently left the immediate
//   drop pending, the buyer would see their purchase succeed in the UI
//   but the promised content would not arrive until PR-10's cron fires
//   (which today does not exist; even when it does, the buyer just paid
//   $X for the content and expects it AT CHECKOUT — decision #8). Rolling
//   back gives Stripe a normal retry path; the buyer's checkout UI shows
//   "still processing" briefly rather than "succeeded but empty".
//
// ALERT SIDE-EFFECT BOUNDARY (decision #9):
//   Push + in-app drop alerts are NOT in the money tx. Failing to send
//   a push notification must NEVER roll back entitlement. PR-9 exposes
//   the AlertDispatchHook below and a fire-and-forget queue; the actual
//   push wire-up lands in PR-13. For now we record the drop IDs that
//   need alerting on the service instance (or via Logger if no hook is
//   injected) so an out-of-tx step can pick them up after the outer
//   $transaction commits.
//
// SALE-ALERT-BE: a failed statement inside the tx is never caught here. After
//   one, PostgreSQL keeps nothing of the tx and the COMMIT reports no error, so
//   a caught one is a purchase that is gone while the caller reads success.
//   What only the alert needs (the two names) is read after the commit. The
//   catch around materialise lets refusals pass, and a write follows it.

export type FanoutEntrypoint =
  | 'in_app_hosted'
  | 'in_app_ps'
  | 'storefront_guest'
  // C01 — $0 grants (invite-code binding / free package claim) are delivered
  // through the same fan-out as paid purchases.
  | 'invite_grant'
  | 'free_package_claim';

export interface FanoutContext {
  entrypoint: FanoutEntrypoint;
  coachId?: string;
  clientId?: string;
  /**
   * Time the entitlement was granted ("purchase time" for cadence math).
   * Falls back to the purchase row's created_at when omitted — callers
   * SHOULD supply NOW() at the entitlement moment so the
   * relative_to_purchase offset is anchored to the actual entitlement,
   * not the original `pending` row creation. Provided for testability.
   */
  purchaseTime?: Date;
  /** MONEY-SEATS: what the checkout charged today, from a web sale: its row pins no terms. */
  chargedCents?: number;
}

// Accepts either the live PrismaService or a Prisma.TransactionClient.
// onPurchaseEntitled MUST be called with a real tx (post-PR-9 mandate)
// so the entitlement + drop seeding + immediate materialisation
// commit-or-rollback together. We still keep the type flexible so
// legacy unit tests that hand-construct the service with a bare upsert
// stub continue to work.
type TxOrPrisma = Prisma.TransactionClient & {
  coachPackageContent?: Prisma.TransactionClient['coachPackageContent'];
  scheduledDrop?: Prisma.TransactionClient['scheduledDrop'];
  clientPurchase?: Prisma.TransactionClient['clientPurchase'];
  purchaseFanout: Prisma.TransactionClient['purchaseFanout'];
  // PR-15A — DripResolverMarker is the idempotency surface for the
  // COACH_NEW_PURCHASE alert: an in-tx upsert against
  // (purpose='coach_new_purchase', purchase_id, content_id='-') gates
  // a single flush per purchase across Stripe webhook replay. Optional
  // because legacy PR-4 tests stub the tx without engine tables.
  dripResolverMarker?: Prisma.TransactionClient['dripResolverMarker'];
};

interface AlertDescriptor {
  scheduledDropId: string;
  clientId: string;
  coachId: string;
  clientPurchaseId: string;
  assetType: string;
  displayTitle: string | null;
  displayCaption: string | null;
}

/**
 * Hook for the post-commit alert outbox. PR-13 wires the real
 * push+in-app emitter behind this seam. PR-9 keeps the wiring
 * structurally so the alert side-effect boundary is enforced today.
 */
export interface DripAlertDispatchHook {
  enqueue(alert: AlertDescriptor): void;
}

// PR-15A — COACH_NEW_PURCHASE alert descriptor. Captured inside the
// entitlement tx; flushed via NotificationsService (push + in-app)
// AFTER the outer tx commits, exactly like PR-9's drip-released
// pendingAlerts pattern.
interface CoachNewPurchaseAlertDescriptor {
  coachId: string;
  buyerId: string;
  purchaseId: string;
  packageId: string;
  amountCents: number;
  currency: string;
  // ClientPurchase.source: null for a Stripe sale, set for a $0 grant (an
  // invite code's free or prepaid grant, a free package claim).
  source: string | null;
}

@Injectable()
export class PurchaseFanoutService {
  private readonly logger = new Logger(PurchaseFanoutService.name);

  // Pending alerts captured in-tx; flushed (fire-and-forget) only when
  // the outer tx caller indicates commit succeeded. Keyed by
  // purchase_id so a rollback can discard the bucket cleanly.
  private readonly pendingAlerts = new Map<string, AlertDescriptor[]>();

  // PR-15A — pending coach-new-purchase alerts, same staging+flush
  // model as pendingAlerts. Capped at one per purchase via the
  // DripResolverMarker(purpose='coach_new_purchase') in-tx claim, so a
  // Stripe webhook replay (which re-enters onPurchaseEntitled) cannot
  // produce a second alert: the second tx's marker upsert is a no-op
  // and the staging block is skipped.
  private readonly pendingCoachNewPurchaseAlerts = new Map<
    string,
    CoachNewPurchaseAlertDescriptor
  >();

  // HOUSE-JOIN-BE — the former coach's sessions a house coach move ended in
  // the tx; their audit and calendar clean-up run after commit (flushAlerts).
  private readonly pendingMoveCancels = new Map<
    string,
    { clientId: string; cancelled: MoveCancelledSession[] }
  >();

  // FLAG-PUSH-BE — the flag note this purchase's join wrote in the tx; its
  // phone notice goes out after commit (flushAlerts).
  private readonly pendingFlagPushes = new Map<string, { coachId: string; clientId: string }>();

  constructor(
    @Optional() private readonly resolvers?: AssignableAssetResolverRegistry,
    @Optional() private readonly alertHook?: DripAlertDispatchHook,
    @Optional() private readonly notifications?: NotificationsService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() private readonly sessions?: SchedulingSessionLifecycleService,
  ) {}

  async onPurchaseEntitled(
    purchase: ClientPurchase | { id: string },
    ctx: FanoutContext,
    tx: TxOrPrisma,
  ): Promise<void> {
    // Read before the upsert below writes it; an undone purchase leaves none. (Some test doubles have no read.)
    const fannedOutBefore =
      typeof tx.purchaseFanout.findUnique === 'function' &&
      (await tx.purchaseFanout.findUnique({
        where: { purchase_id: purchase.id },
        select: { id: true },
      })) != null;

    // --- (1) PR-4 idempotency row ----------------------------------------
    await tx.purchaseFanout.upsert({
      where: { purchase_id: purchase.id },
      create: {
        purchase_id: purchase.id,
        entrypoint: ctx.entrypoint,
        state: 'pending',
      },
      update: {},
    });

    // B-PACKAGE-135 — a paid join completes here: a coachless buyer could only
    // check out a package the server lists for their join code's coach
    // (paidJoinAllowed, #ALM-E109), so this makes them that coach's client in
    // this tx; a coached client is left alone.
    const inApp = ctx.entrypoint === 'in_app_hosted' || ctx.entrypoint === 'in_app_ps';
    if (inApp && ctx.clientId && ctx.coachId && typeof tx.user?.updateMany === 'function') {
      // Owner 61a: only the purchase that attaches tells the coach about a
      // flagged consultation (a webhook replay attaches nothing).
      if (await attachPaidJoinTx(tx, ctx.clientId, ctx.coachId)) {
        // PAID-JOIN-INVITE-BE: its invite counts them, once per purchase: a plan paid again after a
        // lock can attach a client the coach had removed, but it is no new join.
        if (!fannedOutBefore && tx.clientPurchase)
          await countPaidJoinTx(tx, purchase.id, ctx.clientId, ctx.coachId);
        await this.noteFlaggedJoinTx(tx, purchase.id, ctx.clientId, ctx.coachId);
      }
      // HOUSE-JOIN-BE — a client whose plan ended bought TGP's house coach's
      // package through the renewal door: now that it is paid, they move.
      const cancelled = await moveToHouseCoachTx(tx, ctx.clientId, ctx.coachId, this.sessions);
      // b#1131 LO B2 (owner 61a): the move made the house coach the client's
      // coach, so a flagged consultation alerts them once (a replay moves
      // nothing: cancelled is null).
      if (cancelled) await this.noteFlaggedJoinTx(tx, purchase.id, ctx.clientId, ctx.coachId);
      if (cancelled?.length)
        this.pendingMoveCancels.set(purchase.id, { clientId: ctx.clientId, cancelled });
    }

    // Defensive: legacy unit-test wiring may pass a minimal stub that
    // doesn't expose the engine tables. Bail out (no-op fan-out) so
    // PR-4-era tests continue to pass.
    if (!tx.coachPackageContent || !tx.scheduledDrop || !tx.clientPurchase) {
      this.logger.debug(
        `fanout: skipping drop seed for purchase=${purchase.id} (no engine tables on tx)`,
      );
      return;
    }

    // --- (2) Load the purchase + the package's authoring rows -----------
    const purchaseRow = await tx.clientPurchase.findUnique({
      where: { id: purchase.id },
      include: { dunning: { select: { status: true, locked_out_at: true } } },
    });
    if (!purchaseRow) {
      // Should never happen — entitlement just wrote it. Treat as a
      // wiring bug.
      throw new Error(`PurchaseFanout: ClientPurchase ${purchase.id} not found inside tx`);
    }
    const purchaseTime = ctx.purchaseTime ?? purchaseRow.created_at ?? new Date();

    const contents = await tx.coachPackageContent.findMany({
      where: { package_id: purchaseRow.package_id, removed_at: null },
      orderBy: { display_order: 'asc' },
    });

    // Empty package (paywall-only legacy package): nothing to seed.
    // PR-15A — even an empty package still fires COACH_NEW_PURCHASE; a
    // legacy paywall-only purchase is still a sale the coach should
    // hear about. Stage the alert and return; the bucket flushes via
    // the normal flushAlerts() post-commit hook.
    if (contents.length === 0) {
      this.logger.debug(
        `fanout: package=${purchaseRow.package_id} has no contents — purchase=${purchase.id}`,
      );
      await this.stageCoachNewPurchaseAlert(tx, purchase.id, purchaseRow, ctx.chargedCents);
      return;
    }

    // --- (3) Compute snapshots + per-cadence fire_at --------------------
    const now = new Date();
    const texts = fannedOutBefore ? [] : contents.filter(isText);
    // The same piece by an earlier purchase of this client: a package bought twice does not welcome twice.
    const got = new Set(
      texts.length === 0
        ? []
        : (
            await tx.scheduledDrop.findMany({
              where: {
                content_id: { in: texts.map((t) => t.id) },
                status: { in: [...SHIPPED_STATUSES] },
                client_purchase: { client_user_id: purchaseRow.client_user_id },
              },
              select: { content_id: true },
            })
          ).map((d) => d.content_id),
    );
    const clock = contents.some((c) => hasDay(c.cadence_kind))
      ? await clientClock(tx, purchaseRow.client_user_id, purchaseRow.coach_user_id)
      : { zone: 'UTC', own: true };
    // START-SELF: only the coach's welcome package asks it (its mark is in the grant, InviteGrantService).
    const runs = await runsAlready(tx, purchaseRow);
    const seedRows = contents.flatMap((c) => {
      if (isText(c) && (fannedOutBefore || got.has(c.id))) return [];
      // The anchor is the BUYER'S purchase time, never `now`: that is a second reading of the clock and can
      // fall on the next day (see drip-fire-at.ts header LAW).
      const planned = planPiece(c, purchaseTime, now, clock);
      if (!planned) return [];
      // PACKAGE-PIECES-KEPT-BE: what the piece waits for is written down now, in the client's row.
      const own = clientCadencePayload(c, contents) as Prisma.JsonObject;
      return {
        client_purchase_id: purchase.id,
        content_id: c.id,
        asset_type: c.asset_type,
        asset_id: c.asset_id,
        asset_revision_id: c.asset_revision_id,
        cadence_kind: c.cadence_kind,
        cadence_payload: (planned.plan
          ? { ...own, plan: { ...planned.plan } }
          : own) as Prisma.InputJsonValue,
        display_title: c.display_title,
        display_caption: c.display_caption,
        fire_at: planned.fire_at,
        ...(runs(c.asset_type) ?? { status: 'pending' }),
      };
    });

    // skipDuplicates so a webhook replay (which already seeded these
    // drops on the prior delivery) is a true no-op rather than a
    // unique-constraint abort.
    await tx.scheduledDrop.createMany({
      data: seedRows,
      skipDuplicates: true,
    });

    // --- (4) Re-read what's on disk now and materialise the
    //          due-immediately drops INLINE inside the tx. -----------------
    const persisted = await tx.scheduledDrop.findMany({
      where: { client_purchase_id: purchase.id },
    });

    // FR-1190 (LS-1190 B4): the caller has just written the entitlement, but a Stripe resync (F6)
    // writes it on a plan under its own Day-10 lock too, so the rest of the live rule is read here.
    // A plan that is not live delivers nothing inline; its drops stay pending and the dispatcher
    // (dueWhere, same rule) delivers them once the plan is live again.
    const live =
      purchaseRow.entitlement_active !== false &&
      isLiveAccess({ ...purchaseRow, entitlement_active: true }, now);
    const dueNow = persisted.filter(
      (d) =>
        live &&
        d.materialised_ref == null &&
        d.fire_at != null &&
        d.fire_at.getTime() <= now.getTime() &&
        d.status !== 'fired' &&
        d.status !== 'failed' &&
        d.status !== 'canceled' &&
        d.status !== 'skipped',
    );

    // Collect alerts in a local list so a tx rollback discards them
    // (we only flush after the tx returns).
    const localAlerts: AlertDescriptor[] = [];

    for (const drop of dueNow) {
      if (leftToDispatcher(drop, now)) continue;
      if (!this.resolvers) {
        // No registry wired — bail with a hard error rather than
        // silently committing money for content that never arrived.
        throw new Error(
          `PurchaseFanout: AssignableAssetResolverRegistry not wired; cannot materialise drop=${drop.id} type=${drop.asset_type}`,
        );
      }
      const materialiseInput = {
        clientId: purchaseRow.client_user_id,
        coachId: purchaseRow.coach_user_id,
        assetId: drop.asset_id,
        assetRevisionId: drop.asset_revision_id ?? null,
        displayTitle: drop.display_title,
        displayCaption: drop.display_caption,
        scheduledDropId: drop.id,
        // PR-9 R1 audit-fix — STABLE keys for cross-rollback idempotency.
        // ScheduledDrop UUIDs regenerate when the outer tx rolls back; the
        // (clientPurchaseId, contentId) pair does not. Resolvers whose
        // side-effects commit OUTSIDE this tx (workout, auto_message)
        // use this pair to gate their dedup so a rolled-back-then-retried
        // event cannot create a second ClientWorkoutAssignment or a
        // second CoachMessage. See P1-1/P1-2 in PR9_AUDIT.md.
        clientPurchaseId: purchase.id,
        contentId: drop.content_id,
        pieceId: drop.content_id,
        tx: tx as Prisma.TransactionClient,
      };
      // S-MWB Programs (B-640-4 / C-640-6): a whole program is never copied
      // inside this checkout / $0-grant transaction. The drop stays `pending`
      // (due now) and the one-minute drip dispatcher delivers it in its own
      // transaction with retries + a coach alert, so a large or broken program
      // can never time out or roll back the purchase. Its buyer alert fires
      // when the dispatcher delivers it. FX-JOIN: so does a workout plan or
      // welcome message for a client this tx just attached (see onlyInTx).
      if (await this.resolvers.shouldDeferInline(drop.asset_type, materialiseInput)) {
        this.logger.log(
          `PurchaseFanout: drop=${drop.id} type=${drop.asset_type} left pending for the drip dispatcher (it delivers in its own transaction)`,
        );
        continue;
      }
      // PKG-MOVE-FULFILMENT: a source the coach can no longer deliver (a moved
      // client's copy day, an archived day plan) never comes back, so it must not
      // roll the sale back for Stripe to retry. The drop stays due; the dispatcher
      // fails it at once and alerts the coach. PACKAGE-DAYS-BE: nor does a block between
      // the two undo a purchase; the dispatcher skips that message and tells nobody.
      let result: { materialisedRef: string };
      try {
        result = await this.resolvers.materialise(drop.asset_type, materialiseInput);
      } catch (err) {
        if (isSourceGone(err) || isBlocked(drop, err)) continue;
        throw err;
      }

      await tx.scheduledDrop.update({
        where: { id: drop.id },
        data: {
          materialised_ref: result.materialisedRef,
          status: 'fired',
          fired_at: now,
          attempt_count: { increment: 1 },
          failure_reason: null,
        },
      });

      // PACKAGE-WORDS-BE: a message rings by the chat, and only by it.
      if (drop.asset_type === 'auto_message') continue;
      localAlerts.push({
        scheduledDropId: drop.id,
        clientId: purchaseRow.client_user_id,
        coachId: purchaseRow.coach_user_id,
        clientPurchaseId: purchase.id,
        assetType: drop.asset_type,
        displayTitle: drop.display_title,
        displayCaption: drop.display_caption,
      });
    }

    // Stamp the fanout row as succeeded INSIDE the tx so a partial
    // commit (entitlement+drops without fanout state) is impossible.
    await tx.purchaseFanout.update({
      where: { purchase_id: purchase.id },
      data: { state: 'succeeded', finished_at: new Date() },
    });

    // Stash the alerts into the per-purchase bucket. The caller (the
    // webhook handler / guest path) is expected to call
    // flushAlerts(purchase.id) AFTER the outer tx commits. If they
    // forget, we degrade to silent — never roll back entitlement on a
    // push failure.
    if (localAlerts.length > 0) {
      this.pendingAlerts.set(purchase.id, localAlerts);
    }

    // --- (5) PR-15A — COACH_NEW_PURCHASE staging ----------------------
    await this.stageCoachNewPurchaseAlert(tx, purchase.id, purchaseRow, ctx.chargedCents);
  }

  // PR-15A — claim the per-purchase idempotency marker IN-TX and stage
  // the alert into the post-commit bucket. Called from the empty-contents
  // early-return path AND the normal fan-out path so paywall-only
  // packages still notify the coach.
  //
  // Idempotency: DripResolverMarker (purpose='coach_new_purchase',
  // purchase_id, content_id='-') is unique per purchase. The first
  // commit wins; a replay or a repeat grant inserts nothing (ON CONFLICT
  // DO NOTHING, never a raised violation inside the tx) → the staging is
  // skipped → exactly one COACH_NEW_PURCHASE per purchase.
  //
  // Rollback semantics: marker INSERT rides the outer tx; a rollback
  // erases it, and discardPendingAlerts() wipes the in-memory bucket.
  // A successful retry re-claims the marker on the next attempt.
  private async stageCoachNewPurchaseAlert(
    tx: TxOrPrisma,
    purchaseId: string,
    purchaseRow: {
      coach_user_id: string;
      client_user_id: string;
      package_id: string;
      amount_cents?: number;
      currency?: string;
      source?: string | null;
      trial_started_at?: Date | null;
      checkout_terms?: unknown;
    },
    chargedCents?: number,
  ): Promise<void> {
    if (!tx.dripResolverMarker) return;

    // MONEY-WEBHOOK-124 (B-WH-1): claim with INSERT ... ON CONFLICT DO NOTHING.
    // A raised unique violation aborts the caller's PostgreSQL transaction, so
    // a purchase granted a second time (a client locked out for an unpaid
    // renewal who then pays) failed every Stripe delivery and stayed locked.
    const claimed = await tx.dripResolverMarker.createMany({
      data: [{ purpose: 'coach_new_purchase', purchase_id: purchaseId, content_id: '-' }],
      skipDuplicates: true,
    });
    if (claimed.count === 0) {
      this.logger.debug(
        `coach_new_purchase: marker already claimed for purchase=${purchaseId} (repeat grant)`,
      );
      return;
    }

    const coachId = purchaseRow.coach_user_id;
    // MONEY-WALK: what this sale charged, 0 (no price in the notice) for a free trial. amount_cents of a plan is its renewal.
    const terms = parseCheckoutTerms(purchaseRow.checkout_terms);
    const paid = terms
      ? planPriceFromTerms(terms).first_charge_cents
      : (chargedCents ?? purchaseRow.amount_cents);
    const amountCents = purchaseRow.trial_started_at ? 0 : (paid ?? 0);
    const currency = purchaseRow.currency ?? 'usd';

    this.pendingCoachNewPurchaseAlerts.set(purchaseId, {
      coachId,
      buyerId: purchaseRow.client_user_id,
      purchaseId,
      packageId: purchaseRow.package_id,
      amountCents,
      currency,
      source: purchaseRow.source ?? null,
    });
  }

  /** SALE-ALERT-BE: a name for the coach's alert, after the commit. One that cannot be read is left out. */
  private async readForAlert<T>(purchaseId: string, read: () => Promise<T> | undefined) {
    try {
      return await read();
    } catch (err) {
      this.logger.warn(
        `coach_new_purchase: a name could not be read purchase=${purchaseId}: ${describeFailure(err)}`,
      );
      return undefined;
    }
  }

  /** Owner 61a: the note for a flagged client's new coach; its phone notice waits for the commit. */
  private async noteFlaggedJoinTx(
    tx: TxOrPrisma,
    purchaseId: string,
    clientId: string,
    coachId: string,
  ): Promise<void> {
    if (await alertCoachOfFlaggedJoinTx(tx, clientId, coachId))
      this.pendingFlagPushes.set(purchaseId, { coachId, clientId });
  }

  /**
   * Fire-and-forget alert dispatch for drops materialised inline at
   * checkout. MUST be called AFTER the outer $transaction commits;
   * MUST NEVER be allowed to roll back entitlement (returns void,
   * swallows errors). PR-13 wires the actual push+in-app emit behind
   * `alertHook`.
   */
  flushAlerts(purchaseId: string): void {
    const bucket = this.pendingAlerts.get(purchaseId);
    if (bucket && bucket.length > 0) {
      this.pendingAlerts.delete(purchaseId);
      for (const alert of bucket) {
        try {
          if (this.alertHook) {
            this.alertHook.enqueue(alert);
          } else {
            // PR-13 will replace this with push+in-app via NotificationsService.
            this.logger.log(
              `drip alert (no hook): drop=${alert.scheduledDropId} client=${alert.clientId} asset=${alert.assetType}`,
            );
          }
        } catch (err) {
          // Alert side-effect failure MUST NEVER bubble.
          this.logger.warn(
            `drip alert dispatch failed drop=${alert.scheduledDropId}: ${(err as Error).message}`,
          );
        }
      }
    }
    // PR-15A — also flush the COACH_NEW_PURCHASE alert on the same hook
    // so the webhook/guest path's existing flushAlerts(purchaseId) call
    // post-commit lights up both buyer (drip-released, PR-10) and coach
    // (coach-new-purchase, PR-15A) sides without a new call site.
    this.flushCoachNewPurchaseAlert(purchaseId);
    const flag = this.pendingFlagPushes.get(purchaseId);
    this.pendingFlagPushes.delete(purchaseId);
    if (flag && this.prisma)
      void pushFlaggedClientAlert(this.prisma, this.notifications, flag.coachId, flag.clientId);
    const moved = this.pendingMoveCancels.get(purchaseId);
    this.pendingMoveCancels.delete(purchaseId);
    // The client's purchase made the move, so the client is the actor.
    if (moved && this.sessions) {
      void this.sessions
        .finishMoveCancels(moved.clientId, moved.cancelled, 'student')
        .catch(() =>
          this.logger.warn(`house move: session clean-up failed client=${moved.clientId}`),
        );
    }
  }

  // PR-16 — Refund / dispute / subscription-deleted → cancel pending drops.
  //
  // CONTRACT
  // --------
  // Single set-based UPDATE flips every NOT-YET-FIRED ScheduledDrop for the
  // given purchase to status='canceled'. The WHERE clause filters
  // status IN ('pending','due') so the call is naturally idempotent: a
  // Stripe webhook replay (or duplicate revocation path) sees zero
  // matching rows on the second pass and is a true no-op.
  //
  // We deliberately leave the following statuses ALONE:
  //   - 'fired' / 'delivered' — already shipped; can't un-deliver.
  //   - 'failed' — terminal, owned by PR-10's MAX_ATTEMPTS + COACH_ALERT path.
  //   - 'skipped' — terminal, a text the gate left out (text-gate.ts).
  //   - 'canceled' — already canceled (replay-safety).
  //   - 'dispatching' — a worker has already CLAIMED this row and may be
  //     mid-resolver-call. PR-10's claim is exactly-once and the resolver
  //     side-effects ride STABLE (clientPurchaseId, contentId) keys, so
  //     allowing an already-claimed dispatching row to finish does not
  //     double-deliver. We do NOT flip it — flipping would race with the
  //     dispatcher's own post-success UPDATE (which asserts
  //     status='dispatching') and could either strand the row or, worse,
  //     drop the materialised_ref stamp. Rule: cancel pending+due now,
  //     let an already-claimed dispatching row finish on its own.
  //     (See PR16_BUILD_REPORT.md.)
  //
  // TRANSACTION
  // -----------
  // Accepts an optional tx so callers (the three revocation handlers) can
  // run this INSIDE their existing $transaction — entitlement-revoke +
  // drop-cancel commit-or-rollback together. With no tx we fall back to
  // this.prisma and the cancel runs in its own implicit single-statement tx.
  //
  // CRON INTERACTION (PR-10)
  // ------------------------
  // DripDispatcherCron.findDue gates on `status IN ('pending','dispatching')`
  // (see drip-dispatcher.cron.ts:185-218); a canceled drop is excluded
  // from candidate selection AND the claim re-checks status, so a
  // mid-tick race after a cancel cannot flip a canceled row back to
  // dispatching.
  //
  // Returns the number of rows transitioned. Callers may log it; a return
  // of 0 is a valid replay no-op, not an error.
  async cancelPendingForPurchase(
    clientPurchaseId: string,
    reason:
      | 'refund'
      | 'dispute'
      | 'subscription_canceled'
      | 'payment_failed'
      // F2 — coach chose "Unassign drops" on a partial-refund decision card.
      | 'partial_refund_decision'
      // C01 — coach/owner revoked a $0 grant.
      | 'grant_revoked',
    tx?: TxOrPrisma | Prisma.TransactionClient,
  ): Promise<number> {
    const db: { scheduledDrop: Prisma.TransactionClient['scheduledDrop'] } | undefined = (
      tx as TxOrPrisma | undefined
    )?.scheduledDrop
      ? (tx as TxOrPrisma)
      : this.prisma
        ? (this.prisma as unknown as TxOrPrisma)
        : undefined;
    if (!db || !db.scheduledDrop) {
      this.logger.warn(
        `cancelPendingForPurchase: no scheduledDrop client available (purchase=${clientPurchaseId}, reason=${reason}) — skipping`,
      );
      return 0;
    }
    // B-661-9 (Sol, round 6): any other cancel (refund, dispute, cancel,
    // coach decision, grant revoke) also takes over the drops a payment
    // failure canceled, so recovering that payment never brings them back
    // (restoreAfterPaymentRecovered). One statement: a restore that commits
    // first left them pending (matched here); one that waits on these rows
    // no longer matches them.
    const cancelable: Prisma.ScheduledDropWhereInput[] = [{ status: { in: ['pending', 'due'] } }];
    if (reason !== 'payment_failed') {
      cancelable.push({ status: 'canceled', failure_reason: 'canceled:payment_failed' });
    }
    const result = await db.scheduledDrop.updateMany({
      where: { client_purchase_id: clientPurchaseId, OR: cancelable },
      data: {
        status: 'canceled',
        failure_reason: `canceled:${reason}`,
        next_retry_at: null,
        locked_at: null,
      },
    });
    if (result.count > 0) {
      this.logger.log(
        `cancelPendingForPurchase: canceled ${result.count} drop(s) for purchase=${clientPurchaseId} reason=${reason}`,
      );
    } else {
      this.logger.debug(
        `cancelPendingForPurchase: no pending/due drops for purchase=${clientPurchaseId} (replay or never-entitled) reason=${reason}`,
      );
    }
    return result.count;
  }

  // B-661-3 (round 5) — a payment that failed after its purchase was
  // activated, then succeeded (the same PaymentIntent). The drops that
  // failure canceled (`canceled:payment_failed`) are pending again; the drip
  // dispatcher delivers the ones already due on its next tick. Drops
  // canceled for any other reason (refund, dispute, cancel, coach decision,
  // grant revoke), also after the failure (B-661-9), stay canceled.
  // Idempotent: a replay finds none.
  async restoreAfterPaymentRecovered(
    clientPurchaseId: string,
    tx?: TxOrPrisma | Prisma.TransactionClient,
  ): Promise<number> {
    const db: { scheduledDrop: Prisma.TransactionClient['scheduledDrop'] } | undefined = (
      tx as TxOrPrisma | undefined
    )?.scheduledDrop
      ? (tx as TxOrPrisma)
      : this.prisma;
    if (!db || !db.scheduledDrop) {
      this.logger.warn(
        `restoreAfterPaymentRecovered: no scheduledDrop client available (purchase=${clientPurchaseId}) — skipping`,
      );
      return 0;
    }
    const result = await db.scheduledDrop.updateMany({
      where: {
        client_purchase_id: clientPurchaseId,
        status: 'canceled',
        failure_reason: 'canceled:payment_failed',
      },
      data: { status: 'pending', failure_reason: null, next_retry_at: null, locked_at: null },
    });
    this.logger.log(
      `restoreAfterPaymentRecovered: ${result.count} drop(s) pending again for purchase=${clientPurchaseId}`,
    );
    return result.count;
  }

  /**
   * Discard alerts staged inside a rolled-back tx so a successful
   * retry doesn't double-alert. Callers invoke from their tx catch
   * block.
   */
  discardPendingAlerts(purchaseId: string): void {
    this.pendingAlerts.delete(purchaseId);
    this.pendingMoveCancels.delete(purchaseId);
    this.pendingFlagPushes.delete(purchaseId);
    // PR-15A — discard the coach-new-purchase bucket together with the
    // drip-released bucket so a rolled-back+retried Stripe event does
    // not double-alert. The DripResolverMarker row in the rolled-back
    // tx is gone too, so the retry's marker insert claims the alert
    // anew (correct).
    this.pendingCoachNewPurchaseAlerts.delete(purchaseId);
  }

  /**
   * PR-15A — fire-and-forget COACH_NEW_PURCHASE dispatch. Sends push +
   * in-app to the selling coach via NotificationsService. Failure-
   * isolated like flushAlerts above: a hostile push provider or
   * prisma blip MUST NEVER reach back into entitlement.
   *
   * Called from flushAlerts() so the existing post-commit hook lights
   * up both pillars without a new wiring site. Idempotency rides the
   * DripResolverMarker upsert inside the entitlement tx — by the time
   * we reach this method we are guaranteed at most one staged alert
   * per purchase, and a missing bucket is the expected no-op when the
   * marker upsert lost the race to a prior commit.
   */
  flushCoachNewPurchaseAlert(purchaseId: string): void {
    const alert = this.pendingCoachNewPurchaseAlerts.get(purchaseId);
    if (!alert) return;
    this.pendingCoachNewPurchaseAlerts.delete(purchaseId);

    if (!this.notifications) {
      this.logger.log(
        `coach_new_purchase alert (no NotificationsService wired): coach=${alert.coachId} purchase=${alert.purchaseId}`,
      );
      return;
    }

    // The charge page shows Stripe sales only (getChargeBreakdown reads
    // source null), so a $0 grant's alert opens the client's page instead.
    const deep_link = alert.source
      ? `tgp://coach/clients/${alert.buyerId}`
      : `tgp://coach/purchases/${alert.purchaseId}`;

    void (async () => {
      const buyer = await this.readForAlert(purchaseId, () =>
        this.prisma?.user.findUnique({
          where: { id: alert.buyerId },
          select: { name: true, email: true },
        }),
      );
      const pkg = await this.readForAlert(purchaseId, () =>
        this.prisma?.coachPackage.findUnique({
          where: { id: alert.packageId },
          select: { name: true },
        }),
      );
      const buyerDisplayName = buyer?.name?.trim() || buyer?.email || 'A new client';
      const packageName = pkg?.name || 'your package';
      const amountStr = formatAmount(alert.amountCents, alert.currency);
      const body =
        `${buyerDisplayName} just bought ${packageName}` + (amountStr ? ` (${amountStr})` : '');
      const payload = {
        purchase_id: alert.purchaseId,
        buyer_id: alert.buyerId,
        package_name: packageName,
        amount_cents: alert.amountCents,
        currency: alert.currency,
      };
      // B-648-7: the push row below is hidden only behind a stored inapp row.
      let inappStored = false;
      try {
        const inapp = await this.notifications!.createNotification({
          user_id: alert.coachId,
          kind: NotificationKind.COACH_NEW_PURCHASE,
          body: body.slice(0, 160),
          payload,
          deep_link,
          channel: 'inapp',
        });
        inappStored = inapp !== null;
      } catch (err) {
        this.logger.warn(
          `coach_new_purchase in-app row failed purchase=${alert.purchaseId}: ${describeFailure(err)}`,
        );
      }
      try {
        // AUDIT-09-125: through sendPush, so the push honours "Mute all",
        // the coach_new_purchase switch and quiet hours, and the lock screen
        // shows fixed copy (never the buyer's name or the amount paid).
        await this.notifications!.sendPush({
          user_id: alert.coachId,
          kind: NotificationKind.COACH_NEW_PURCHASE,
          body: body.slice(0, 160),
          deep_link,
        });
      } catch (err) {
        this.logger.warn(
          `coach_new_purchase push failed purchase=${alert.purchaseId}: ${describeFailure(err)}`,
        );
      }
      try {
        await this.notifications!.createNotification({
          user_id: alert.coachId,
          kind: NotificationKind.COACH_NEW_PURCHASE,
          body: body.slice(0, 160),
          payload,
          deep_link,
          channel: 'push',
          // B-648-7: a twin only when the inapp row above was stored.
          push_twin: inappStored,
        });
      } catch (err) {
        this.logger.warn(
          `coach_new_purchase push-row failed purchase=${alert.purchaseId}: ${describeFailure(err)}`,
        );
      }
    })();
  }
}

// PR-15A helper — format integer minor-unit amounts as a human string
// for the coach alert body. Currency is the lowercase ISO code stored on
// ClientPurchase.currency. Falls back to a bare-number representation if
// the locale/currency combo throws (rare for ISO codes Stripe accepts).
function formatAmount(amountCents: number, currency: string): string {
  if (!Number.isFinite(amountCents) || amountCents <= 0) return '';
  try {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: (currency || 'usd').toUpperCase(),
    }).format(amountCents / 100);
  } catch {
    return `${(amountCents / 100).toFixed(2)} ${(currency || 'usd').toUpperCase()}`;
  }
}
