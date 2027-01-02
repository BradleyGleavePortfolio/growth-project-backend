import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import {
  CLIENT_PLAN_DUNNING,
  isCoachAccountHoldReason,
  isHeldRenewal,
  NOT_HELD_RENEWAL,
} from '../checkout/dunning-v2/coach-account-hold';
import { dunningCycleKey } from '../checkout/dunning-v2/dunning-cycle';
import { isBillingPauseReason } from '../checkout/dunning-v2/dunning-v2.service';
import { movedAwayClientIds } from '../checkout/moved-client-money';
import { movedAwayDates } from '../checkout/plan-renewal/switch-tell';
import { COUNTED_RECOVERY_STATUSES, coachNetCents } from '../connect/fees/coach-net';

// S-COACH (agent 111) — TGP Money read model for the coach Money page.
//
// Every number here is derived from rows the payment pipeline already
// writes (ClientPurchase, SplitLedgerEntry, ChargeRefund, ChargeDispute,
// DunningState, DunningAttempt). Nothing is estimated:
//   - net, TGP fee and head-coach split come from the split ledger slices
//     (`destination`, `application_fee`, `head_coach_split`);
//   - card processing comes from `stripe_fee` slices, which only the
//     separate-charges settlement (backend #627) writes. Before #627 the
//     platform pays Stripe's fee on a destination charge, so a charge with
//     no `stripe_fee` slice reports processing 0 with
//     `processing_paid_by: 'platform'` instead of an invented estimate;
//   - what refunds and chargebacks cost beyond the coach's share comes from
//     PayeeRecovery rows, through the one net definition (coachNetCents).
//
// Tenancy: every query is scoped to the authenticated coach (seller
// `coach_user_id` or ledger `payee_user_id`). No method accepts a coach id
// from the request.

export const MONEY_MAX_WINDOW_DAYS = 400;
export const MONEY_CHARGES_PAGE_DEFAULT = 20;
export const MONEY_CHARGES_PAGE_MAX = 50;

const DAY_MS = 86_400_000;

/**
 * Purchase statuses that mean "the client's payment did not go through".
 * PF-5-BE (LS-PAYFAIL B9): 'unpaid' is the status the webhook writes when
 * Stripe stops trying an invoice; it is a failed collection too. The one list
 * for the to-do list, the failed charge filter, the charge state and the
 * coach's failed-payments route.
 */
export const FAILED_PURCHASE_STATUSES = ['past_due', 'payment_failed', 'unpaid'] as const;
/** Purchase statuses that mean "the client paid and access is live". */
export const PAID_PURCHASE_STATUSES = ['paid', 'active'] as const;
/** Dispute statuses that still need the coach's attention. */
export const OPEN_DISPUTE_STATUSES = [
  'warning_needs_response',
  'warning_under_review',
  'needs_response',
  'under_review',
] as const;

/** Dispute statuses that mean the bank took the money back for the client. */
export const LOST_DISPUTE_STATUSES = ['lost'] as const;
/** Purchase status the dispute pipeline writes on a lost chargeback. */
export const CHARGEBACK_LOST_PURCHASE_STATUS = 'chargeback_lost';
/** Purchase status the refund pipeline writes on a full refund. */
export const REFUNDED_PURCHASE_STATUS = 'refunded';

/**
 * DunningAttempt kinds whose email carries the client's "Update payment"
 * button (templates payment-reminder-soft / -urgent / payment-final-notice /
 * dunning-final all render `billing_portal_url`). `recovered` is the
 * thank-you email and carries no card-update link.
 */
export const CARD_UPDATE_LINK_ATTEMPT_KINDS = ['soft', 'urgent', 'final', 'cancelled'] as const;

type CardLinkSends = {
  entered_at?: Date | null;
  last_failure_reason?: string | null;
  attempts?: Array<{ sent_at: Date | null }>;
  notice_deliveries?: Array<{ sent_at: Date | null; cycle_key: string }>;
};

/**
 * The newest "Update payment" email of the current cycle, from either dunning
 * path: v1's sent attempt (a reopened cycle deletes the old attempts) or v2's
 * sent client email, counted only when its cycle_key is the live cycle's.
 * FR-1217R1 (LS-1217 B2): a dispute or refund cycle's client email carries no
 * update-card link (the dispatcher renders it as a dispute notice), so a v2
 * delivery in a billing-pause cycle is never reported as a sent link.
 */
function cardUpdateLinkSentAt(d: CardLinkSends | null | undefined): string | null {
  const v1 = d?.attempts?.[0]?.sent_at ?? null;
  const v2 = d?.notice_deliveries?.[0];
  const v2At =
    v2?.sent_at &&
    d?.entered_at &&
    !isBillingPauseReason(d.last_failure_reason) &&
    v2.cycle_key === dunningCycleKey(d.entered_at)
      ? v2.sent_at
      : null;
  const newest = v1 && v2At ? (v2At > v1 ? v2At : v1) : (v1 ?? v2At);
  return newest ? newest.toISOString() : null;
}

/**
 * PAY-WORDS-BE: the phone prints this reason as the bank's own words. `last_error` holds a decline
 * code, which is not words for a person, so it is left out; a sentence saved earlier still shows.
 */
function sentenceOnly(lastError: string | null | undefined): string | null {
  return lastError && !/^[a-z][a-z_]*$/.test(lastError) ? lastError : null;
}

export type ChargeStatusFilter = 'all' | 'paid' | 'failed' | 'refunded' | 'disputed';
export const CHARGE_STATUS_FILTERS: readonly ChargeStatusFilter[] = [
  'all',
  'paid',
  'failed',
  'refunded',
  'disputed',
];

export type ProcessingPaidBy = 'coach' | 'platform' | 'mixed' | 'none';

export interface MoneyWindow {
  from: Date;
  to: Date;
}

/**
 * Window totals. Sales land in the window they were posted in; refunds and
 * lost chargebacks land in the window they HAPPENED in (C-641-1), so an old
 * sale refunded today lowers today's net and never rewrites last month.
 * `net_cents` can therefore be negative for a window with refunds and no
 * sales.
 */
export interface MoneyTotals {
  /** What clients were charged for sales posted in the window. */
  gross_cents: number;
  /** Stripe's actual processing fee borne by the coach (stripe_fee slices). */
  processing_cents: number;
  /** TGP's 2% on sales in the window, less TGP fee returned on reversals in the window. */
  platform_fee_cents: number;
  /** Head-coach share taken from this coach's sales, less share returned in the window. */
  head_coach_split_cents: number;
  /** Coach share taken back by refunds / lost chargebacks that happened in the window. */
  refunded_cents: number;
  /** Head-coach income on sub-coaches' sales, less income reversed in the window. */
  head_coach_income_cents: number;
  /**
   * COACH-NET-BE: what refunds and chargebacks cost beyond the coach's share (fees, and any share
   * Stripe refused to reverse), dated when the debt was made; the same before and after a later
   * sale collects it. 0 = none; null = this server does not record it.
   */
  owed_back_cents: number | null;
  /** Net to the coach = coach share of sales - refunded + head-coach income - owed back. */
  net_cents: number;
  /** Charges (purchases) that contributed a destination slice. */
  charge_count: number;
  processing_paid_by: ProcessingPaidBy;
}

export interface MoneySummaryDto {
  /**
   * B-641-3 — the ONE currency every money amount in this response is in.
   * Totals, comparison, MRR and held amounts only count ledger rows and
   * purchases in this currency; amounts in other currencies are never added
   * in and no exchange rate is applied.
   */
  currency: string;
  /** Every currency the coach has ledger activity in, sorted; pass one as `?currency=`. */
  currencies: string[];
  window: { from: string; to: string };
  compare: { from: string; to: string } | null;
  totals: MoneyTotals;
  compare_totals: MoneyTotals | null;
  /** totals.net - compare_totals.net, or null with no compare window. */
  change_cents: number | null;
  /** Percent change, 1 decimal; null when the previous net was 0. */
  change_pct: number | null;
  recurring: {
    /** Billing subscriptions only: a free trial is not income yet (AUD-OPUS-CM2-116). */
    mrr_cents: number;
    paying_clients: number;
    /** Clients in a free trial, and the MRR they add when they convert. */
    trial_clients: number;
    trial_mrr_cents: number;
    churned_30d: number;
    new_clients_30d: number;
  };
  attention_count: number;
  /**
   * C-641-3 — what TGP holds from the coach's next sale(s) after a refund or
   * chargeback (OR-111-1 forward netting: TGP 2% + every Stripe fee on that
   * charge + any share Stripe refused to reverse), in the summary currency.
   * `null` means this server does not record held amounts yet (the backend
   * #627 PayeeRecovery ledger is not deployed); `0` means nothing is held.
   * The app shows the line only when the field is a number.
   */
  held_from_next_sale_cents: number | null;
  generated_at: string;
}

export interface MoneyChargeDto {
  id: string;
  client: { id: string; name: string };
  package: { id: string; name: string };
  amount_cents: number;
  currency: string;
  billing_type: 'one_time' | 'recurring';
  /**
   * B-332-2 (S-COACH-3): the cadence a recurring charge bills at, so the app
   * never guesses "Monthly". From the package (recurring price, or the
   * recurring companion of a combo package); the B1 pricing lock keeps it
   * fixed while any subscriber is active. Null for one-time charges.
   */
  billing_interval: 'week' | 'month' | 'year' | null;
  billing_interval_count: number | null;
  /**
   * Coach-facing state. `canceled` = the checkout never completed.
   * `charged_back` = the client's bank took the payment back (lost dispute);
   * it is never `paid`.
   */
  state:
    | 'paid'
    | 'failed'
    | 'refunded'
    | 'partially_refunded'
    | 'disputed'
    | 'charged_back'
    | 'pending'
    | 'canceled';
  refunded_cents: number;
  /** Amount the bank took back on lost disputes (0 when none). */
  charged_back_cents: number;
  created_at: string;
  /**
   * HOLD-FU-BE (LS-1195 C2): `coach_account` when this charge is a renewal
   * held because the coach's own Stripe account can't take payments (PF-7).
   * It is not the client's failed charge: its state is `pending` (still owed,
   * never `paid`), it is left out of the `failed` list, and this field names
   * the cause. HELD-RENEWAL-BE: the same whether or not the plan was paid
   * before; the breakdown's `settled` still says whether earlier payments
   * went through (the phone keeps them on the charge screen). Null otherwise.
   */
  waiting_on: 'coach_account' | null;
  /**
   * SWITCH-TELL-BE: when this charge's client moved to another coach (the
   * quiet "Moved to another coach · {date}" line), from the coach's own
   * move notification. Null otherwise, and for a client who moved by any
   * other route (no notification, no date).
   */
  moved_away_at: string | null;
}

export interface MoneyChargeBreakdownDto {
  charge: MoneyChargeDto;
  breakdown: {
    price_cents: number;
    processing_cents: number;
    platform_fee_cents: number;
    head_coach_split_cents: number;
    refunded_cents: number;
    /** This charge's part of `MoneyTotals.owed_back_cents`. */
    owed_back_cents: number | null;
    net_cents: number;
    processing_paid_by: ProcessingPaidBy;
    /** False until the ledger has slices for this charge (e.g. still pending). */
    settled: boolean;
  };
}

export interface MoneyAttentionItem {
  kind: 'failed_payment' | 'dispute' | 'stripe_requirements';
  id: string;
  client: { id: string; name: string } | null;
  amount_cents: number | null;
  currency: string | null;
  created_at: string | null;
  failed_payment?: {
    purchase_id: string;
    package_name: string;
    /** Bank tries so far; 0 = not known (FR-1191R2: always 0, see getAttention). */
    attempt: number;
    /** The bank's try limit; 0 = not known, so the phone shows no "Try n of m". */
    max_attempts: number;
    /** The card's real next try when the server knows it, else null (PF-5-BE B8). */
    next_retry_at: string | null;
    locked_out_at: string | null;
    /**
     * When the client was last emailed an "Update payment" link for this
     * failure: the newest of the DunningAttempt the v1 dunning tick stamped
     * `sent` (B-641-1) and this cycle's v2 client email the v2 sweep
     * recorded `sent` (ALL-ON-FIX-BE). Null when no such email has gone out.
     */
    card_update_link_sent_at: string | null;
    last_failure_reason: string | null;
  };
  dispute?: {
    purchase_id: string;
    status: string;
    reason: string | null;
    evidence_due_by: string | null;
  };
  stripe_requirements?: {
    currently_due: string[];
    past_due: string[];
    current_deadline: string | null;
    disabled_reason: string | null;
  };
}

export interface MoneyAttentionDto {
  count: number;
  items: MoneyAttentionItem[];
}

interface SliceRow {
  kind: string;
  payee_user_id: string | null;
  amount_cents: number;
  reversed_cents: number;
  status: string;
  purchase_id: string;
  currency: string;
}

const COUNTED_SLICE_STATUSES = ['posted', 'reversed'];

const LOST_DISPUTE_STATUS_LIST: string[] = [...LOST_DISPUTE_STATUSES];

/**
 * A purchase that billed: a paid status, or the ledger holds a posted coach
 * slice for it. A free trial cancelled before its first bill has neither.
 */
export const BILLED_WHERE = {
  OR: [
    { status: { in: [...PAID_PURCHASE_STATUSES] } },
    { splits: { some: { kind: 'destination', status: { in: COUNTED_SLICE_STATUSES } } } },
  ],
};

/**
 * A purchase was paid when its status says so OR the ledger holds a posted
 * coach slice for it (a paid purchase that later canceled or expired keeps
 * its ledger rows, so it still counts as a sale) — unless the money went back
 * to the client: a fully refunded purchase or a lost chargeback is never
 * "paid", never a new client and never the coach's first client payment
 * (B-641-2). An open dispute still counts until the bank decides; a won
 * dispute flips the purchase back to `paid`.
 */
export const PAID_WHERE = {
  AND: [
    { status: { notIn: [CHARGEBACK_LOST_PURCHASE_STATUS, REFUNDED_PURCHASE_STATUS] } },
    { disputes: { none: { status: { in: [...LOST_DISPUTE_STATUSES] } } } },
    BILLED_WHERE,
  ],
};

/**
 * FR-1191 (LS-1191 B1): the `paid` charge filter is today's state, so a sale
 * whose current collection failed (an earlier invoice paid, the renewal did
 * not) is a Failed row, not a Paid one. PAID_WHERE and BILLED_WHERE stay the
 * historical "this sale was paid once" evidence for MRR, churn, new and
 * returning clients.
 */
export const PAID_NOW_WHERE = {
  AND: [...PAID_WHERE.AND, { status: { notIn: [...FAILED_PURCHASE_STATUSES] } }],
};

/** `refunded` filter: money went back by refund OR by a lost chargeback. */
export const REFUNDED_WHERE = {
  OR: [
    { refunds: { some: { status: 'succeeded' } } },
    { status: CHARGEBACK_LOST_PURCHASE_STATUS },
    { disputes: { some: { status: { in: [...LOST_DISPUTE_STATUSES] } } } },
  ],
};

/** `disputed` filter: open disputes and lost chargebacks. */
export const DISPUTED_WHERE = {
  OR: [
    { status: CHARGEBACK_LOST_PURCHASE_STATUS },
    {
      disputes: {
        some: { status: { in: [...OPEN_DISPUTE_STATUSES, ...LOST_DISPUTE_STATUSES] } },
      },
    },
  ],
};

function emptyTotals(): MoneyTotals {
  return {
    gross_cents: 0,
    processing_cents: 0,
    platform_fee_cents: 0,
    head_coach_split_cents: 0,
    refunded_cents: 0,
    head_coach_income_cents: 0,
    owed_back_cents: null,
    net_cents: 0,
    charge_count: 0,
    processing_paid_by: 'none',
  };
}

/** Takes the coach's recoveries off the net; undefined (not recorded here) leaves it as it is. */
function lessOwedBack(
  t: MoneyTotals,
  recoveries: ReadonlyArray<{ amount_cents: number }> | undefined,
): MoneyTotals {
  if (!recoveries) return t;
  const owed = recoveries.reduce((acc, r) => acc + r.amount_cents, 0);
  return { ...t, owed_back_cents: owed, net_cents: coachNetCents(t.net_cents, owed) };
}

/**
 * Pure fold of ledger slices into coach-facing totals. Exported for tests.
 *
 * `sellerSlices` are every slice of purchases the coach SOLD; `incomeSlices`
 * are head_coach_split slices where the coach is the PAYEE on a sub-coach's
 * sale. A reversal never counts twice: each slice contributes
 * amount - reversed exactly once.
 */
export function foldTotals(
  coachId: string,
  sellerSlices: readonly SliceRow[],
  incomeSlices: readonly SliceRow[],
  recoveries?: readonly MoneyRecovery[],
): MoneyTotals {
  const t = emptyTotals();
  const chargesWithDestination = new Set<string>();
  const chargesWithStripeFee = new Set<string>();
  for (const s of sellerSlices) {
    const kept = Math.max(0, s.amount_cents - s.reversed_cents);
    t.gross_cents += s.amount_cents;
    switch (s.kind) {
      case 'destination':
        if (s.payee_user_id === coachId) {
          t.net_cents += kept;
          t.refunded_cents += s.reversed_cents;
          chargesWithDestination.add(s.purchase_id);
        }
        break;
      case 'application_fee':
        t.platform_fee_cents += kept;
        break;
      case 'head_coach_split':
        t.head_coach_split_cents += kept;
        break;
      case 'stripe_fee':
        t.processing_cents += s.amount_cents;
        chargesWithStripeFee.add(s.purchase_id);
        break;
      default:
        break;
    }
  }
  for (const s of incomeSlices) {
    if (s.kind !== 'head_coach_split' || s.payee_user_id !== coachId) continue;
    const kept = Math.max(0, s.amount_cents - s.reversed_cents);
    t.head_coach_income_cents += kept;
    t.net_cents += kept;
  }
  t.charge_count = chargesWithDestination.size;
  if (chargesWithDestination.size === 0) t.processing_paid_by = 'none';
  else {
    let coachPaid = 0;
    for (const id of chargesWithDestination) if (chargesWithStripeFee.has(id)) coachPaid += 1;
    t.processing_paid_by =
      coachPaid === 0 ? 'platform' : coachPaid === chargesWithDestination.size ? 'coach' : 'mixed';
  }
  return lessOwedBack(t, recoveries);
}

/** One refund or lost chargeback that took money back from a charge. */
export interface ReversalEvent {
  kind: 'refund' | 'chargeback';
  at: Date;
  /** What the client got back in this event. */
  amount_cents: number;
  stripe_charge_id: string | null;
  /** ChargeRefund / ChargeDispute id (matches SplitLedgerReversal.source_id). */
  source_id?: string;
}

/** B-676-1: what one event took back from one slice, posted once by the writer. */
export interface ReversalPosting {
  source_kind: string;
  source_id: string;
  cents: number;
  posted_at: Date;
}

/** A ledger slice with its timing, for windowed totals and the tax export. */
export interface TimedSliceRow extends SliceRow {
  stripe_charge_id: string | null;
  posted_at: Date | null;
  reversed_at: Date | null;
  created_at: Date;
  client_name: string | null;
  package_name: string | null;
  /** The sale's client, to find a client who moved away (CONTRACT-1); never exported. */
  client_id?: string | null;
}

/** A slice with reversed_cents > 0 and the events that reversed it. */
export interface ReversedSliceRow extends TimedSliceRow {
  events: ReversalEvent[];
  postings?: ReversalPosting[];
}

export interface ReversalPortion {
  /** `reversal` = no refund / dispute row explains it (legacy rows). */
  kind: 'refund' | 'chargeback' | 'reversal';
  at: Date;
  cents: number;
  /** What the client got back in the event (null for `reversal`). */
  event_amount_cents: number | null;
  /** B-676-3: the ChargeRefund / ChargeDispute id and the event's own time. */
  source_id?: string;
  event_at?: Date;
}

/** When a slice was posted (legacy rows without posted_at use created_at). */
export function slicePostedAt(s: { posted_at: Date | null; created_at: Date }): Date {
  return s.posted_at ?? s.created_at;
}

function inWindow(at: Date, w: MoneyWindow): boolean {
  return at.getTime() >= w.from.getTime() && at.getTime() < w.to.getTime();
}

/**
 * C-641-1 — split a slice's `reversed_cents` across the refunds / lost
 * chargebacks that caused it, so each part lands at the time its event
 * happened. The ledger keeps one cumulative `reversed_cents` per slice
 * (SplitLedgerService.applyReversal), and the refund pipeline reverses each
 * event proportionally to its amount, so the parts are allocated in
 * proportion to the event amounts, oldest first, the newest event taking
 * the rounding remainder: the parts always sum to exactly `reversed_cents`.
 * Events of another charge of the same purchase (per-charge ledger rows
 * after #627) never count. A reversal with no matching event row falls back
 * to the slice's `reversed_at` (else its posting time).
 */
export function allocateReversal(slice: ReversedSliceRow): ReversalPortion[] {
  // B-676-1 (B-CM1-116): an event's posting is exactly what the writer took
  // back, at the event's own time, and never changes. Only cents with no
  // posting (legacy rows) are split across the events that have none.
  const postings = slice.postings ?? [];
  const posted: ReversalPortion[] = postings.map((p) => {
    const kind = p.source_kind === 'refund' ? 'refund' : 'chargeback';
    const e = slice.events.find((x) => x.kind === kind && x.source_id === p.source_id);
    return {
      kind,
      at: p.posted_at,
      cents: p.cents,
      event_amount_cents: e?.amount_cents ?? null,
      source_id: p.source_id,
      event_at: e?.at,
    };
  });
  const total = slice.reversed_cents - posted.reduce((acc, p) => acc + p.cents, 0);
  if (total <= 0) return posted;
  const events = slice.events
    .filter((e) => !postings.some((p) => p.source_id === e.source_id))
    .filter(
      (e) =>
        !slice.stripe_charge_id ||
        !e.stripe_charge_id ||
        e.stripe_charge_id === slice.stripe_charge_id,
    )
    .slice()
    .sort((a, b) => a.at.getTime() - b.at.getTime());
  if (events.length === 0) {
    return [
      ...posted,
      {
        kind: 'reversal',
        at: slice.reversed_at ?? slicePostedAt(slice),
        cents: total,
        event_amount_cents: null,
      },
    ];
  }
  const weight = events.reduce((acc, e) => acc + Math.max(0, e.amount_cents), 0);
  const out: ReversalPortion[] = posted;
  let left = total;
  events.forEach((e, i) => {
    const last = i === events.length - 1;
    const share = last
      ? left
      : weight > 0
        ? Math.min(left, Math.floor((total * Math.max(0, e.amount_cents)) / weight))
        : 0;
    left -= share;
    if (share > 0) {
      out.push({
        kind: e.kind,
        at: e.at,
        cents: share,
        event_amount_cents: e.amount_cents,
        source_id: e.source_id,
        event_at: e.at,
      });
    }
  });
  return out;
}

/** Cents of a slice's reversal that happened inside the window. */
export function reversedInWindow(slice: ReversedSliceRow, window: MoneyWindow): number {
  return allocateReversal(slice)
    .filter((p) => inWindow(p.at, window))
    .reduce((acc, p) => acc + p.cents, 0);
}

/**
 * B-676-3: a succeeded refund or lost chargeback of the coach's own sale,
 * loaded on its own (not through ledger slices), so it has its CSV row with
 * what the client got back even when no ledger cent moved (every portion
 * rounded to zero).
 */
export interface MoneyOccurrence {
  kind: 'refund' | 'chargeback';
  /** ChargeRefund / ChargeDispute id (matches ReversalPortion.source_id). */
  source_id: string;
  purchase_id: string;
  stripe_charge_id: string;
  currency: string;
  /** The event's own time (refund success / chargeback close). */
  at: Date;
  amount_cents: number;
  client_name: string | null;
  package_name: string | null;
  /** The sale's client, to find a client who moved away (CONTRACT-1); never exported. */
  client_id?: string | null;
}

/**
 * COACH-NET-BE: one recovery that counts against the coach (open or collected). `amount_cents` is
 * what the row holds now: a won dispute lowers it, so an old window's figure can move by that much.
 */
export interface MoneyRecovery {
  id: string;
  amount_cents: number;
  currency: string;
  /** When the debt was made (the row's created_at). */
  at: Date;
  purchase_id: string;
  stripe_charge_id: string;
  /** Null when the debt is the head coach's on a sub-coach's sale. */
  client_name: string | null;
  package_name: string | null;
  /** The sale's client, to find a client who moved away (CONTRACT-1); never exported. */
  client_id?: string | null;
}

export interface WindowSlices {
  /** The coach's own recoveries made in the window; absent when this server has none to read. */
  recoveries?: MoneyRecovery[];
  /** B-676-3: refund / chargeback occurrences (the tax export loads them). */
  occurrences?: MoneyOccurrence[];
  /** Slices of the coach's own sales posted in the window. */
  salesSeller: TimedSliceRow[];
  /** head_coach_split slices paid to the coach, posted in the window. */
  salesIncome: TimedSliceRow[];
  /** Reversed slices of the coach's own sales with a reversal that may fall in the window. */
  reversedSeller: ReversedSliceRow[];
  /** Reversed head_coach_split slices paid to the coach. */
  reversedIncome: ReversedSliceRow[];
}

/**
 * Pure windowed fold (C-641-1). Sales count in the window they were posted
 * in at their full amount; every refund / chargeback reversal counts in the
 * window it happened in. Over a window that covers both, this equals
 * `foldTotals` (each slice contributes amount - reversed exactly once).
 * Exported for tests.
 */
export function foldWindowTotals(
  coachId: string,
  window: MoneyWindow,
  slices: WindowSlices,
): MoneyTotals {
  const t = emptyTotals();
  const chargesWithDestination = new Set<string>();
  const chargesWithStripeFee = new Set<string>();
  const chargeKey = (s: SliceRow & { stripe_charge_id: string | null }) =>
    `${s.purchase_id}|${s.stripe_charge_id ?? ''}`;
  for (const s of slices.salesSeller) {
    t.gross_cents += s.amount_cents;
    switch (s.kind) {
      case 'destination':
        if (s.payee_user_id === coachId) {
          t.net_cents += s.amount_cents;
          chargesWithDestination.add(chargeKey(s));
        }
        break;
      case 'application_fee':
        t.platform_fee_cents += s.amount_cents;
        break;
      case 'head_coach_split':
        t.head_coach_split_cents += s.amount_cents;
        break;
      case 'stripe_fee':
        t.processing_cents += s.amount_cents;
        chargesWithStripeFee.add(chargeKey(s));
        break;
      default:
        break;
    }
  }
  for (const s of slices.salesIncome) {
    if (s.kind !== 'head_coach_split' || s.payee_user_id !== coachId) continue;
    t.head_coach_income_cents += s.amount_cents;
    t.net_cents += s.amount_cents;
  }
  for (const s of slices.reversedSeller) {
    const r = reversedInWindow(s, window);
    if (r === 0) continue;
    switch (s.kind) {
      case 'destination':
        if (s.payee_user_id === coachId) {
          t.net_cents -= r;
          t.refunded_cents += r;
        }
        break;
      case 'application_fee':
        t.platform_fee_cents -= r;
        break;
      case 'head_coach_split':
        t.head_coach_split_cents -= r;
        break;
      default:
        // Stripe keeps its processing fee on a refund; a stripe_fee slice is
        // never reported as returned (parity with foldTotals).
        break;
    }
  }
  for (const s of slices.reversedIncome) {
    if (s.kind !== 'head_coach_split' || s.payee_user_id !== coachId) continue;
    const r = reversedInWindow(s, window);
    t.head_coach_income_cents -= r;
    t.net_cents -= r;
  }
  t.charge_count = chargesWithDestination.size;
  if (chargesWithDestination.size === 0) t.processing_paid_by = 'none';
  else {
    let coachPaid = 0;
    for (const id of chargesWithDestination) if (chargesWithStripeFee.has(id)) coachPaid += 1;
    t.processing_paid_by =
      coachPaid === 0 ? 'platform' : coachPaid === chargesWithDestination.size ? 'coach' : 'mixed';
  }
  return lessOwedBack(t, slices.recoveries);
}

/** B-641-3 — currencies a package can be sold in (packages.dto). */
export const MONEY_SUPPORTED_CURRENCIES: readonly string[] = ['usd', 'gbp', 'eur', 'aud', 'cad'];

/** Validate an optional `?currency=`; returns the lower-case code or null when absent. */
export function parseCurrency(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === '') return null;
  const code = raw.trim().toLowerCase();
  if (!MONEY_SUPPORTED_CURRENCIES.includes(code)) {
    throw new BadRequestException({
      code: 'MONEY_CURRENCY_INVALID',
      message: `currency must be one of ${MONEY_SUPPORTED_CURRENCIES.join(', ')}. Pick one of the currencies listed in the summary's currencies field.`,
    });
  }
  return code;
}

/**
 * B-641-3 — the summary currency when the app does not ask for one: USD if
 * the coach has any USD activity (or none at all), otherwise their only
 * currency, otherwise the alphabetically first one. Deterministic, and the
 * response always names the currency it used.
 */
export function defaultCurrency(currencies: readonly string[]): string {
  if (currencies.length === 0 || currencies.includes('usd')) return 'usd';
  return [...currencies].sort()[0];
}

/** B-641-4 — billing cadence of one subscription. */
export interface RecurringCadence {
  amount_cents: number;
  interval: string | null;
  interval_count: number | null;
}

/**
 * B-641-4 — monthly-equivalent of one recurring charge, unrounded, so a
 * sum of many subscriptions is rounded once. A charge every N weeks counts
 * 52 / 12 / N times a month, every N months 1 / N, every N years 1 / (12N).
 * A missing interval is a monthly price (the package default).
 */
export function monthlyEquivalent(c: RecurringCadence): number {
  const count = c.interval_count && c.interval_count > 0 ? c.interval_count : 1;
  switch (c.interval) {
    case 'week':
      return (c.amount_cents * 52) / (12 * count);
    case 'year':
      return c.amount_cents / (12 * count);
    case 'month':
    default:
      return c.amount_cents / count;
  }
}

/**
 * B-641-4 — the recurring part of a purchase. For a one-time + recurring
 * combo package the purchase amount is the one-time charge; the
 * subscription bills the package's recurring companion price. For a pure
 * subscription the purchase amount snapshot is the subscription price.
 * The package cadence is stable for the life of the subscription: the
 * pricing lock (PACKAGE_PRICING_LOCKED) refuses every price or cadence edit
 * while the package has an active subscriber, which is exactly the set MRR
 * counts.
 */
export function recurringCadenceOf(p: {
  amount_cents: number;
  package: {
    interval: string | null;
    interval_count: number;
    recurring_amount_cents: number | null;
    recurring_interval: string | null;
    recurring_interval_count: number | null;
  } | null;
}): RecurringCadence {
  const pkg = p.package;
  if (pkg && pkg.recurring_amount_cents != null && pkg.recurring_interval) {
    return {
      amount_cents: pkg.recurring_amount_cents,
      interval: pkg.recurring_interval,
      interval_count: pkg.recurring_interval_count,
    };
  }
  return {
    amount_cents: p.amount_cents,
    interval: pkg?.interval ?? null,
    interval_count: pkg?.interval_count ?? null,
  };
}

/** Subscription statuses that bill now (a free trial is not income yet). */
export const MRR_SUBSCRIPTION_STATUSES: readonly string[] = ['active', 'past_due'];

export function changePct(current: number, previous: number): number | null {
  if (previous === 0) return null;
  return Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10;
}

/** Parse and bound a money window. Throws 400 with a stable code. */
export function parseWindow(
  fromRaw: string | undefined,
  toRaw: string | undefined,
  label: 'window' | 'compare',
): MoneyWindow {
  const code = label === 'window' ? 'MONEY_WINDOW_INVALID' : 'MONEY_COMPARE_WINDOW_INVALID';
  const from = fromRaw ? new Date(fromRaw) : null;
  const to = toRaw ? new Date(toRaw) : null;
  if (!from || !to || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw new BadRequestException({
      code,
      message: 'from and to must be ISO-8601 timestamps.',
    });
  }
  if (from.getTime() >= to.getTime()) {
    throw new BadRequestException({ code, message: 'from must be before to.' });
  }
  if (to.getTime() - from.getTime() > MONEY_MAX_WINDOW_DAYS * DAY_MS) {
    throw new BadRequestException({
      code,
      message: `A window can span at most ${MONEY_MAX_WINDOW_DAYS} days.`,
    });
  }
  return { from, to };
}

/** Backend #627's PayeeRecovery delegate, as far as this module reads it. */
type PayeeRecoveryReader = Pick<PrismaService['payeeRecovery'], 'findMany'>;

function isPayeeRecoveryReader(v: unknown): v is PayeeRecoveryReader {
  return typeof v === 'object' && v !== null && typeof Reflect.get(v, 'findMany') === 'function';
}

/** The PayeeRecovery delegate when this Prisma client has the model, else null. */
export function payeeRecoveryReader(prisma: object): PayeeRecoveryReader | null {
  const delegate: unknown = Reflect.get(prisma, 'payeeRecovery');
  return isPayeeRecoveryReader(delegate) ? delegate : null;
}

const CADENCE_UNITS = ['week', 'month', 'year'] as const;
type CadenceUnit = (typeof CADENCE_UNITS)[number];

/**
 * B-332-2 (S-COACH-3): the cadence one charge bills at, from the same rule
 * MRR uses (recurringCadenceOf: a combo package bills its recurring part at
 * the companion interval). An interval this build does not know is null
 * (the app then says "Recurring"), never a guess. Exported for tests.
 */
export function chargeCadence(
  purchaseBillingType: string,
  pkg: {
    interval?: string | null;
    interval_count?: number | null;
    recurring_amount_cents?: number | null;
    recurring_interval?: string | null;
    recurring_interval_count?: number | null;
  } | null,
): { billing_interval: CadenceUnit | null; billing_interval_count: number | null } {
  const none = { billing_interval: null, billing_interval_count: null };
  if (purchaseBillingType !== 'recurring' || !pkg) return none;
  const c = recurringCadenceOf({
    amount_cents: 0,
    package: {
      interval: pkg.interval ?? null,
      interval_count: pkg.interval_count ?? 1,
      recurring_amount_cents: pkg.recurring_amount_cents ?? null,
      recurring_interval: pkg.recurring_interval ?? null,
      recurring_interval_count: pkg.recurring_interval_count ?? null,
    },
  });
  const unit = CADENCE_UNITS.find((u) => u === c.interval);
  if (!unit) return none;
  return {
    billing_interval: unit,
    billing_interval_count:
      typeof c.interval_count === 'number' && c.interval_count >= 1 ? c.interval_count : 1,
  };
}

function displayName(u: { name?: string | null } | null | undefined): string {
  const n = (u?.name ?? '').trim();
  return n.length > 0 ? n : 'Client';
}

// CONTRACT-1: a charge to a client who moved away keeps the name, date and amount, never a link,
// the package or its cadence; billing_type stays (owner exception "#MONEY-BT - option 1").
// SWITCH-TELL-BE: plus the move's date when the move told this coach.
function unlinkMoved(
  charge: MoneyChargeDto,
  moved: ReadonlySet<string>,
  movedAt: ReadonlyMap<string, Date>,
): MoneyChargeDto {
  if (!moved.has(charge.client.id)) return charge;
  return {
    ...charge,
    client: { ...charge.client, id: '' },
    package: { id: '', name: '' },
    billing_interval: null,
    billing_interval_count: null,
    moved_away_at: movedAt.get(charge.client.id)?.toISOString() ?? null,
  };
}

// ── tax CSV (C-641-4) ─────────────────────────────────────────────────

/** Ledger rows per query the CSV export accepts before asking for a shorter period. */
export const MONEY_EXPORT_MAX_ROWS = 20_000;

function exportTooLarge(limit: number): BadRequestException {
  return new BadRequestException({
    code: 'MONEY_EXPORT_TOO_LARGE',
    message: `This period has more than ${limit} ledger rows, which is too many for one file. Choose a shorter period, for example one quarter, and export each part.`,
  });
}

export const MONEY_CSV_COLUMNS = [
  'date_utc',
  'type',
  'charge_id',
  'stripe_charge_id',
  'client',
  'package',
  'currency',
  'client_paid',
  'client_refunded',
  'processing_fee',
  'tgp_fee',
  'head_coach_share',
  'net_to_you',
] as const;

type CsvRow = {
  at: Date;
  type:
    | 'sale'
    | 'refund'
    | 'chargeback'
    | 'reversal'
    | 'team_share'
    | 'team_share_reversal'
    | 'owed_back';
  charge_id: string;
  stripe_charge_id: string;
  client: string;
  package: string;
  currency: string;
  client_paid: number | null;
  client_refunded: number | null;
  processing_fee: number;
  tgp_fee: number;
  head_coach_share: number;
  net_to_you: number;
};

/** Integer cents to a plain decimal string (no float maths): -1234 -> "-12.34". */
export function centsToDecimal(cents: number): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(Math.trunc(cents));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/**
 * One CSV text cell: RFC 4180 quoting plus a formula-injection guard
 * (a cell starting with = + - @ tab or CR is prefixed with an apostrophe so
 * a spreadsheet never runs a client-supplied name as a formula).
 */
export function csvText(value: string): string {
  let v = value;
  if (/^[=+\-@\t\r]/.test(v)) v = `'${v}`;
  return /[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

type CsvRowSource = Pick<
  TimedSliceRow,
  'purchase_id' | 'stripe_charge_id' | 'currency' | 'client_name' | 'package_name'
>;

function emptyCsvRow(s: CsvRowSource, at: Date, type: CsvRow['type'], withNames: boolean): CsvRow {
  return {
    at,
    type,
    charge_id: s.purchase_id,
    stripe_charge_id: s.stripe_charge_id ?? '',
    client: withNames ? (s.client_name ?? '') : '',
    package: s.package_name ?? '',
    currency: s.currency,
    client_paid: null,
    client_refunded: null,
    processing_fee: 0,
    tgp_fee: 0,
    head_coach_share: 0,
    net_to_you: 0,
  };
}

/** Pure CSV builder over the same slices as foldWindowTotals. Exported for tests. */
export function buildMoneyCsv(coachId: string, window: MoneyWindow, slices: WindowSlices): string {
  const rows = new Map<string, CsvRow>();
  const row = (key: string, make: () => CsvRow): CsvRow => {
    let r = rows.get(key);
    if (!r) {
      r = make();
      rows.set(key, r);
    }
    return r;
  };
  for (const s of slices.salesSeller) {
    const at = slicePostedAt(s);
    const r = row(`sale|${s.purchase_id}|${s.stripe_charge_id ?? ''}`, () =>
      emptyCsvRow(s, at, 'sale', true),
    );
    if (at.getTime() < r.at.getTime()) r.at = at;
    r.client_paid = (r.client_paid ?? 0) + s.amount_cents;
    if (s.kind === 'destination' && s.payee_user_id === coachId) r.net_to_you += s.amount_cents;
    else if (s.kind === 'application_fee') r.tgp_fee += s.amount_cents;
    else if (s.kind === 'head_coach_split') r.head_coach_share += s.amount_cents;
    else if (s.kind === 'stripe_fee') r.processing_fee += s.amount_cents;
  }
  for (const s of slices.salesIncome) {
    if (s.kind !== 'head_coach_split' || s.payee_user_id !== coachId) continue;
    const at = slicePostedAt(s);
    const r = row(`team|${s.purchase_id}|${s.stripe_charge_id ?? ''}`, () =>
      emptyCsvRow(s, at, 'team_share', false),
    );
    r.net_to_you += s.amount_cents;
  }
  // B-676-3: one row per money movement, i.e. one event (refund / chargeback
  // id) at one time. The writer posts an event's slices at the event's own
  // time, so they share a row; a later head-coach recovery (the sweep) is its
  // own row, dated when it happened. What the client got back shows once, on
  // the row at the event's own time, so it never repeats across rows or files.
  // Every succeeded refund / lost chargeback in the window seeds its row from
  // the event itself, so a refund whose portions all rounded to zero is
  // still exported with what the client got back.
  const eventKey = (type: string, purchaseId: string, sourceId: string, at: Date) =>
    `${type}|${purchaseId}|id:${sourceId}|${at.toISOString()}`;
  const reversalKey = (type: string, s: TimedSliceRow, p: ReversalPortion) =>
    p.source_id
      ? eventKey(type, s.purchase_id, p.source_id, p.at)
      : `${type}|${s.purchase_id}|${s.stripe_charge_id ?? ''}||${p.at.toISOString()}`;
  for (const o of slices.occurrences ?? []) {
    if (!inWindow(o.at, window)) continue;
    const r = row(eventKey(o.kind, o.purchase_id, o.source_id, o.at), () =>
      emptyCsvRow(o, o.at, o.kind, true),
    );
    r.client_refunded = o.amount_cents;
  }
  for (const s of slices.reversedSeller) {
    for (const p of allocateReversal(s)) {
      if (!inWindow(p.at, window)) continue;
      const r = row(reversalKey(p.kind, s, p), () => emptyCsvRow(s, p.at, p.kind, true));
      if (p.event_amount_cents !== null && p.event_at?.getTime() === p.at.getTime()) {
        r.client_refunded = p.event_amount_cents;
      }
      if (s.kind === 'destination' && s.payee_user_id === coachId) r.net_to_you -= p.cents;
      else if (s.kind === 'application_fee') r.tgp_fee -= p.cents;
      else if (s.kind === 'head_coach_split') r.head_coach_share -= p.cents;
    }
  }
  for (const s of slices.reversedIncome) {
    if (s.kind !== 'head_coach_split' || s.payee_user_id !== coachId) continue;
    for (const p of allocateReversal(s)) {
      if (!inWindow(p.at, window)) continue;
      const r = row(reversalKey('team_rev', s, p), () =>
        emptyCsvRow(s, p.at, 'team_share_reversal', false),
      );
      r.net_to_you -= p.cents;
    }
  }
  for (const o of slices.recoveries ?? []) {
    const r = row(`owed_back|${o.id}`, () => emptyCsvRow(o, o.at, 'owed_back', true));
    r.net_to_you -= o.amount_cents;
  }
  const sorted = [...rows.values()].sort(
    (a, b) => a.at.getTime() - b.at.getTime() || a.charge_id.localeCompare(b.charge_id),
  );
  const money = (c: number | null) => (c === null ? '' : centsToDecimal(c));
  const lines = [MONEY_CSV_COLUMNS.join(',')];
  for (const r of sorted) {
    lines.push(
      [
        r.at.toISOString(),
        r.type,
        csvText(r.charge_id),
        csvText(r.stripe_charge_id),
        csvText(r.client),
        csvText(r.package),
        csvText(r.currency.toUpperCase()),
        money(r.client_paid),
        money(r.client_refunded),
        money(r.processing_fee),
        money(r.tgp_fee),
        money(r.head_coach_share),
        money(r.net_to_you),
      ].join(','),
    );
  }
  return lines.join('\r\n') + '\r\n';
}

@Injectable()
export class CoachMoneyService {
  constructor(private readonly prisma: PrismaService) {}

  // ── summary ──────────────────────────────────────────────────────────

  async getSummary(
    coachId: string,
    window: MoneyWindow,
    compare: MoneyWindow | null,
    now: Date = new Date(),
    requestedCurrency: string | null = null,
  ): Promise<MoneySummaryDto> {
    const currencies = await this.currenciesFor(coachId);
    const currency = requestedCurrency ?? defaultCurrency(currencies);
    const [totals, compareTotals, recurring, attention, held] = await Promise.all([
      this.totalsFor(coachId, window, currency),
      compare ? this.totalsFor(coachId, compare, currency) : Promise.resolve(null),
      this.recurring(coachId, now, currency),
      this.getAttention(coachId),
      this.heldFromNextSale(coachId, currency),
    ]);
    return {
      currency,
      currencies,
      window: { from: window.from.toISOString(), to: window.to.toISOString() },
      compare: compare ? { from: compare.from.toISOString(), to: compare.to.toISOString() } : null,
      totals,
      compare_totals: compareTotals,
      change_cents: compareTotals ? totals.net_cents - compareTotals.net_cents : null,
      change_pct: compareTotals ? changePct(totals.net_cents, compareTotals.net_cents) : null,
      recurring,
      attention_count: attention.count,
      held_from_next_sale_cents: held,
      generated_at: now.toISOString(),
    };
  }

  /** B-641-3 — every currency the coach has counted ledger activity in. */
  async currenciesFor(coachId: string): Promise<string[]> {
    const rows = await this.prisma.splitLedgerEntry.findMany({
      where: {
        status: { in: COUNTED_SLICE_STATUSES },
        OR: [
          { purchase: { coach_user_id: coachId, source: null } },
          { kind: 'head_coach_split', payee_user_id: coachId },
        ],
      },
      select: { currency: true },
      distinct: ['currency'],
    });
    return [...new Set(rows.map((r) => r.currency.toLowerCase()))].sort();
  }

  private windowRange(window: MoneyWindow) {
    return { gte: window.from, lt: window.to };
  }

  private postedInWindow(window: MoneyWindow) {
    // A slice belongs to the window it was posted in; slices without a
    // posted_at (legacy rows) fall back to their creation time.
    const range = this.windowRange(window);
    return {
      OR: [{ posted_at: range }, { posted_at: null, created_at: range }],
    };
  }

  private reversedPossiblyInWindow(window: MoneyWindow) {
    // Candidate slices for reversals inside the window: the event rows that
    // explain a reversal (succeeded refund, lost dispute) or, for legacy
    // rows with no event, the slice's own reversal / posting time. The
    // exact in-window share is decided by allocateReversal.
    const range = this.windowRange(window);
    return {
      reversed_cents: { gt: 0 },
      OR: [
        { reversed_at: range },
        { reversed_at: null, posted_at: range },
        { reversed_at: null, posted_at: null, created_at: range },
        { reversal_postings: { some: { posted_at: range } } },
        // B-641-6 (S-COACH-3): a refund is booked when it SUCCEEDED
        // (posted_at, stamped by the refund pipeline on the pending ->
        // succeeded transition), not when it was requested. Legacy succeeded
        // rows written before posted_at existed fall back to created_at.
        {
          purchase: {
            refunds: {
              some: {
                status: 'succeeded',
                OR: [{ posted_at: range }, { posted_at: null, created_at: range }],
              },
            },
          },
        },
        {
          purchase: {
            disputes: { some: { status: { in: [...LOST_DISPUTE_STATUSES] }, closed_at: range } },
          },
        },
      ],
    };
  }

  private timedSliceSelect() {
    return {
      kind: true,
      payee_user_id: true,
      amount_cents: true,
      reversed_cents: true,
      status: true,
      purchase_id: true,
      currency: true,
      stripe_charge_id: true,
      posted_at: true,
      reversed_at: true,
      created_at: true,
      reversal_postings: {
        select: { source_kind: true, source_id: true, cents: true, posted_at: true },
      },
      purchase: {
        select: {
          client: { select: { id: true, name: true } },
          package: { select: { name: true } },
          refunds: {
            where: { status: 'succeeded' },
            select: {
              id: true,
              amount_cents: true,
              posted_at: true,
              created_at: true,
              stripe_charge_id: true,
            },
          },
          disputes: {
            where: { status: { in: LOST_DISPUTE_STATUS_LIST } },
            select: {
              id: true,
              amount_cents: true,
              closed_at: true,
              updated_at: true,
              stripe_charge_id: true,
            },
          },
        },
      },
    } as const;
  }

  private toTimed(
    r: {
      kind: string;
      payee_user_id: string | null;
      amount_cents: number;
      reversed_cents: number;
      status: string;
      purchase_id: string;
      currency: string;
      stripe_charge_id: string | null;
      posted_at: Date | null;
      reversed_at: Date | null;
      created_at: Date;
      reversal_postings?: ReversalPosting[];
      purchase: {
        client: { id?: string; name: string | null } | null;
        package: { name: string } | null;
        refunds: Array<{
          id?: string;
          amount_cents: number;
          posted_at?: Date | null;
          created_at: Date;
          stripe_charge_id: string;
        }>;
        disputes: Array<{
          id?: string;
          amount_cents: number;
          closed_at: Date | null;
          updated_at: Date;
          stripe_charge_id: string;
        }>;
      } | null;
    },
    withClient: boolean,
  ): ReversedSliceRow {
    const events: ReversalEvent[] = [
      ...(r.purchase?.refunds ?? []).map(
        (x): ReversalEvent => ({
          kind: 'refund',
          // B-641-6: completion time; created_at only for legacy rows.
          at: x.posted_at ?? x.created_at,
          amount_cents: x.amount_cents,
          stripe_charge_id: x.stripe_charge_id ?? null,
          source_id: x.id,
        }),
      ),
      ...(r.purchase?.disputes ?? []).map(
        (x): ReversalEvent => ({
          kind: 'chargeback',
          at: x.closed_at ?? x.updated_at,
          amount_cents: x.amount_cents,
          stripe_charge_id: x.stripe_charge_id ?? null,
          source_id: x.id,
        }),
      ),
    ];
    return {
      kind: r.kind,
      payee_user_id: r.payee_user_id,
      amount_cents: r.amount_cents,
      reversed_cents: r.reversed_cents,
      status: r.status,
      purchase_id: r.purchase_id,
      currency: r.currency,
      stripe_charge_id: r.stripe_charge_id,
      posted_at: r.posted_at,
      reversed_at: r.reversed_at,
      created_at: r.created_at,
      // Head-coach income rows come from a sub-coach's sale: the client is
      // the sub-coach's buyer, so the name is not carried.
      client_name: withClient ? displayName(r.purchase?.client) : null,
      package_name: r.purchase?.package?.name ?? null,
      client_id: r.purchase?.client?.id ?? null,
      events,
      postings: r.reversal_postings ?? [],
    };
  }

  /** Load every slice the window's totals and tax export need. */
  async loadWindow(
    coachId: string,
    window: MoneyWindow,
    opts: { currency?: string; limit?: number } = {},
  ): Promise<WindowSlices> {
    const { currency, limit } = opts;
    const select = this.timedSliceSelect();
    const take: number | undefined = limit === undefined ? undefined : limit + 1;
    // B-641-3: a money total only ever adds rows of one currency.
    const currencyScope = currency === undefined ? {} : { currency };
    const sellerScope = {
      ...currencyScope,
      status: { in: COUNTED_SLICE_STATUSES },
      purchase: { coach_user_id: coachId, source: null },
    };
    const incomeScope = {
      ...currencyScope,
      status: { in: COUNTED_SLICE_STATUSES },
      kind: 'head_coach_split',
      payee_user_id: coachId,
      purchase: { coach_user_id: { not: coachId } },
    };
    const [salesSeller, salesIncome, reversedSeller, reversedIncome, recoveries] =
      await Promise.all([
        this.prisma.splitLedgerEntry.findMany({
          where: { ...sellerScope, ...this.postedInWindow(window) },
          select,
          take,
        }),
        this.prisma.splitLedgerEntry.findMany({
          where: { ...incomeScope, ...this.postedInWindow(window) },
          select,
          take,
        }),
        this.prisma.splitLedgerEntry.findMany({
          where: { ...sellerScope, ...this.reversedPossiblyInWindow(window) },
          select,
          take,
        }),
        this.prisma.splitLedgerEntry.findMany({
          where: { ...incomeScope, ...this.reversedPossiblyInWindow(window) },
          select,
          take,
        }),
        this.loadRecoveries(
          coachId,
          { ...currencyScope, created_at: this.windowRange(window) },
          take,
        ),
      ]);
    if (
      limit !== undefined &&
      [salesSeller, salesIncome, reversedSeller, reversedIncome, recoveries ?? []].some(
        (rows) => rows.length > limit,
      )
    ) {
      throw exportTooLarge(limit);
    }
    // B-641-3 belt and braces: even if a query ever loses its currency
    // scope, a total never adds a row in another currency.
    const sameCurrency = (r: { currency: string }) =>
      currency === undefined || r.currency.toLowerCase() === currency;
    return {
      salesSeller: salesSeller.filter(sameCurrency).map((r) => this.toTimed(r, true)),
      salesIncome: salesIncome.filter(sameCurrency).map((r) => this.toTimed(r, false)),
      reversedSeller: reversedSeller.filter(sameCurrency).map((r) => this.toTimed(r, true)),
      reversedIncome: reversedIncome.filter(sameCurrency).map((r) => this.toTimed(r, false)),
      ...(recoveries ? { recoveries: recoveries.filter(sameCurrency) } : {}),
    };
  }

  /**
   * COACH-NET-BE: the coach's own recoveries that still count (COUNTED_RECOVERY_STATUSES), each
   * with the sale it is for. Undefined on a server without the ledger (heldFromNextSale's rule).
   */
  private async loadRecoveries(
    coachId: string,
    where: Prisma.PayeeRecoveryWhereInput,
    take?: number,
  ): Promise<MoneyRecovery[] | undefined> {
    const rows = await payeeRecoveryReader(this.prisma)?.findMany({
      where: { ...where, payee_user_id: coachId, status: { in: [...COUNTED_RECOVERY_STATUSES] } },
      select: {
        id: true,
        amount_cents: true,
        currency: true,
        created_at: true,
        settlement: {
          select: {
            purchase_id: true,
            stripe_charge_id: true,
            coach_user_id: true,
            purchase: {
              select: {
                client: { select: { id: true, name: true } },
                package: { select: { name: true } },
              },
            },
          },
        },
      },
      take,
    });
    return rows?.map(({ settlement: sale, created_at: at, ...r }) => ({
      ...r,
      at,
      purchase_id: sale.purchase_id,
      stripe_charge_id: sale.stripe_charge_id,
      // As for team income: a sub-coach's client is not named to the head coach.
      client_name: sale.coach_user_id === coachId ? displayName(sale.purchase?.client) : null,
      package_name: sale.purchase?.package?.name ?? null,
      client_id: sale.purchase?.client?.id ?? null,
    }));
  }

  /**
   * B-676-3: the coach's own succeeded refunds (completion time) and lost
   * chargebacks (close time) in the window, each read once from its own row
   * and scoped like the seller slices: the authenticated coach's sales in
   * the export's currency (the sale's currency; ChargeRefund rows do not
   * carry their own), at most `limit` rows per kind.
   */
  async loadOccurrences(
    coachId: string,
    window: MoneyWindow,
    opts: { currency?: string; limit: number },
  ): Promise<MoneyOccurrence[]> {
    const range = this.windowRange(window);
    const scope = {
      purchase: {
        coach_user_id: coachId,
        source: null,
        ...(opts.currency ? { currency: opts.currency } : {}),
      },
    };
    const common = {
      id: true,
      purchase_id: true,
      stripe_charge_id: true,
      amount_cents: true,
      purchase: {
        select: {
          currency: true,
          client: { select: { id: true, name: true } },
          package: { select: { name: true } },
        },
      },
    } as const;
    const [refunds, disputes] = await Promise.all([
      this.prisma.chargeRefund.findMany({
        where: {
          ...scope,
          status: 'succeeded',
          OR: [{ posted_at: range }, { posted_at: null, created_at: range }],
        },
        select: { ...common, posted_at: true, created_at: true },
        orderBy: { id: 'asc' },
        take: opts.limit + 1,
      }),
      this.prisma.chargeDispute.findMany({
        where: {
          ...scope,
          status: { in: LOST_DISPUTE_STATUS_LIST },
          OR: [{ closed_at: range }, { closed_at: null, updated_at: range }],
        },
        select: { ...common, closed_at: true, updated_at: true },
        orderBy: { id: 'asc' },
        take: opts.limit + 1,
      }),
    ]);
    if (refunds.length > opts.limit || disputes.length > opts.limit) {
      throw exportTooLarge(opts.limit);
    }
    const occurrence = (
      kind: MoneyOccurrence['kind'],
      x: (typeof refunds)[number] | (typeof disputes)[number],
      at: Date,
    ): MoneyOccurrence => ({
      kind,
      source_id: x.id,
      purchase_id: x.purchase_id,
      stripe_charge_id: x.stripe_charge_id,
      currency: x.purchase.currency,
      at,
      amount_cents: x.amount_cents,
      client_name: displayName(x.purchase.client),
      package_name: x.purchase.package?.name ?? null,
      client_id: x.purchase.client?.id ?? null,
    });
    return [
      ...refunds.map((x) => occurrence('refund', x, x.posted_at ?? x.created_at)),
      ...disputes.map((x) => occurrence('chargeback', x, x.closed_at ?? x.updated_at)),
    ].filter((o) => !opts.currency || o.currency.toLowerCase() === opts.currency);
  }

  async totalsFor(coachId: string, window: MoneyWindow, currency: string): Promise<MoneyTotals> {
    return foldWindowTotals(coachId, window, await this.loadWindow(coachId, window, { currency }));
  }

  /**
   * C-641-4 — "Export CSV for taxes". One row per sale (per charge) posted
   * in the window, one row per refund / chargeback that happened in the
   * window and one `owed_back` row per recovery made in the window, from the
   * same ledger fold as the summary: the `net_to_you` column, per currency,
   * sums to the summary's `totals.net_cents` for the same window and
   * currency. Every row names its currency (B-641-3); the
   * file never adds amounts across currencies.
   */
  async exportCsv(
    coachId: string,
    window: MoneyWindow,
    currency: string | null = null,
  ): Promise<string> {
    // C-641-6 (S-COACH-3): `?currency=` limits the file to one currency, so
    // a spreadsheet sum of net_to_you is one meaningful number.
    const scope = { limit: MONEY_EXPORT_MAX_ROWS, ...(currency ? { currency } : {}) };
    const [slices, occurrences] = await Promise.all([
      this.loadWindow(coachId, window, scope),
      this.loadOccurrences(coachId, window, scope),
    ]);
    // CONTRACT-1: every row about a client who moved away (the coach's own sale, refund or
    // chargeback, or a head-coach share of a sub-coach's sale) keeps its amounts, not the package.
    const all = { ...slices, occurrences };
    const rows = Object.values(all).flat();
    const moved = await movedAwayClientIds(
      this.prisma,
      coachId,
      rows.map((r) => r.client_id),
    );
    for (const r of rows) if (r.client_id && moved.has(r.client_id)) r.package_name = null;
    return buildMoneyCsv(coachId, window, all);
  }

  /**
   * C-641-3 — open held-from-next-sale amount for the coach, read from the
   * backend #627 PayeeRecovery ledger (open rows, amount - collected) when
   * this server has it. Feature-detected on the Prisma client so this
   * module has no compile-time dependency on #627: before #627 is deployed
   * the delegate does not exist and the field is null; after, it reports
   * the live number with no code change here.
   */
  async heldFromNextSale(coachId: string, currency: string): Promise<number | null> {
    const reader = payeeRecoveryReader(this.prisma);
    if (!reader) return null;
    const rows = await reader.findMany({
      where: { payee_user_id: coachId, status: 'open', currency },
      select: { amount_cents: true, collected_cents: true },
    });
    return rows.reduce((acc, r) => acc + Math.max(0, r.amount_cents - r.collected_cents), 0);
  }

  private async recurring(coachId: string, now: Date, currency: string) {
    const thirtyAgo = new Date(now.getTime() - 30 * DAY_MS);
    const [active, churned, newPurchases] = await Promise.all([
      this.prisma.clientPurchase.findMany({
        where: {
          coach_user_id: coachId,
          entitlement_active: true,
          source: null,
          amount_cents: { gt: 0 },
          // B-676-5: a trial whose first invoice failed never billed: not MRR.
          OR: [{ status: 'trialing' }, BILLED_WHERE],
        },
        select: {
          client_user_id: true,
          amount_cents: true,
          currency: true,
          billing_type: true,
          status: true,
          package: {
            select: {
              interval: true,
              interval_count: true,
              recurring_amount_cents: true,
              recurring_interval: true,
              recurring_interval_count: true,
            },
          },
        },
      }),
      this.prisma.clientPurchase.findMany({
        where: {
          coach_user_id: coachId,
          source: null,
          amount_cents: { gt: 0 },
          canceled_at: { gte: thirtyAgo, lte: now },
          // B-676-4: only a purchase that billed can churn.
          ...BILLED_WHERE,
        },
        select: { client_user_id: true },
      }),
      this.prisma.clientPurchase.findMany({
        where: {
          coach_user_id: coachId,
          source: null,
          amount_cents: { gt: 0 },
          ...PAID_WHERE,
          created_at: { gte: thirtyAgo, lte: now },
        },
        select: { client_user_id: true },
      }),
    ]);
    // B-641-4: MRR is the monthly equivalent of every billing subscription
    // in the summary currency (B-641-3), at its real cadence (week / month /
    // year x interval count; a combo package's recurring companion price),
    // summed unrounded and rounded once.
    // A free trial is counted apart (trial_*), never in MRR or paying clients.
    let mrrExact = 0;
    let trialExact = 0;
    const trialIds = new Set<string>();
    for (const p of active) {
      if (p.billing_type !== 'recurring') continue;
      if (p.currency.toLowerCase() !== currency) continue;
      if (p.status === 'trialing') {
        trialIds.add(p.client_user_id);
        trialExact += monthlyEquivalent(recurringCadenceOf(p));
        continue;
      }
      // A canceled / expired subscription keeps entitlement to the period
      // end but will not bill again.
      if (!MRR_SUBSCRIPTION_STATUSES.includes(p.status)) continue;
      mrrExact += monthlyEquivalent(recurringCadenceOf(p));
    }
    const mrr = Math.round(mrrExact);
    const payingIds = new Set(
      active.filter((p) => p.status !== 'trialing').map((p) => p.client_user_id),
    );
    // A client counts as new when their first paid purchase with this coach
    // is inside the last 30 days.
    const candidateIds = [...new Set(newPurchases.map((p) => p.client_user_id))];
    let newClients = 0;
    if (candidateIds.length > 0) {
      const earlier = await this.prisma.clientPurchase.findMany({
        where: {
          coach_user_id: coachId,
          source: null,
          amount_cents: { gt: 0 },
          client_user_id: { in: candidateIds },
          created_at: { lt: thirtyAgo },
          ...PAID_WHERE,
        },
        select: { client_user_id: true },
      });
      const returning = new Set(earlier.map((p) => p.client_user_id));
      newClients = candidateIds.filter((id) => !returning.has(id)).length;
    }
    // Churned = clients who canceled a billed purchase in the window and hold
    // no entitled purchase with this coach today; a client still on a free
    // trial (another plan) has not left (B-676-4).
    const heldIds = new Set(active.map((p) => p.client_user_id));
    const churnedIds = new Set(
      churned.map((p) => p.client_user_id).filter((id) => !heldIds.has(id)),
    );
    return {
      mrr_cents: mrr,
      paying_clients: payingIds.size,
      trial_clients: trialIds.size,
      trial_mrr_cents: Math.round(trialExact),
      churned_30d: churnedIds.size,
      new_clients_30d: newClients,
    };
  }

  // ── charges ──────────────────────────────────────────────────────────

  async listCharges(
    coachId: string,
    opts: { status: ChargeStatusFilter; cursor?: string | null; limit?: number },
  ): Promise<{ charges: MoneyChargeDto[]; next_cursor: string | null }> {
    const limit = Math.min(
      Math.max(opts.limit ?? MONEY_CHARGES_PAGE_DEFAULT, 1),
      MONEY_CHARGES_PAGE_MAX,
    );
    const statusWhere =
      opts.status === 'paid'
        ? PAID_NOW_WHERE
        : opts.status === 'failed'
          ? { status: { in: [...FAILED_PURCHASE_STATUSES] }, ...NOT_HELD_RENEWAL }
          : opts.status === 'refunded'
            ? REFUNDED_WHERE
            : opts.status === 'disputed'
              ? DISPUTED_WHERE
              : {};
    const find = (where: Prisma.ClientPurchaseWhereInput) =>
      this.prisma.clientPurchase.findMany({
        where: { coach_user_id: coachId, source: null, amount_cents: { gt: 0 }, ...where },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
        select: this.chargeSelect(),
      });
    let rows = await find(statusWhere);
    // FR-1191 (LO-1191 C1): `paid` with limit 1 and no cursor is the phone's
    // setup checklist asking "was this coach ever paid?" (mobile
    // src/lib/coachSetup/setupStatus.ts). When every paid sale's renewal is
    // failing now, that answer is still yes, so it falls back to the
    // historical evidence; the Money Paid list (20 a page) never takes this.
    if (opts.status === 'paid' && limit === 1 && !opts.cursor && rows.length === 0) {
      rows = await find(PAID_WHERE);
    }
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const moved = await movedAwayClientIds(
      this.prisma,
      coachId,
      page.map((r) => r.client?.id),
    );
    const movedAt = await movedAwayDates(this.prisma, coachId, moved);
    return {
      charges: page.map((r) => unlinkMoved(this.toCharge(r), moved, movedAt)),
      next_cursor: hasMore ? page[page.length - 1].id : null,
    };
  }

  async getChargeBreakdown(coachId: string, purchaseId: string): Promise<MoneyChargeBreakdownDto> {
    const row = await this.prisma.clientPurchase.findFirst({
      where: { id: purchaseId, coach_user_id: coachId, source: null },
      select: this.chargeSelect(),
    });
    if (!row) {
      throw new NotFoundException({
        code: 'MONEY_CHARGE_NOT_FOUND',
        message: 'This charge is not one of your sales.',
      });
    }
    const slices = await this.prisma.splitLedgerEntry.findMany({
      where: { purchase_id: row.id, status: { in: COUNTED_SLICE_STATUSES } },
      select: {
        kind: true,
        payee_user_id: true,
        amount_cents: true,
        reversed_cents: true,
        status: true,
        purchase_id: true,
        currency: true,
      },
    });
    const recoveries = await this.loadRecoveries(coachId, { settlement: { purchase_id: row.id } });
    const t = foldTotals(coachId, slices, [], recoveries);
    const settled = slices.some((s) => s.kind === 'destination');
    const moved = await movedAwayClientIds(this.prisma, coachId, [row.client?.id]);
    const movedAt = await movedAwayDates(this.prisma, coachId, moved);
    return {
      charge: unlinkMoved(this.toCharge(row), moved, movedAt),
      breakdown: {
        price_cents: settled ? t.gross_cents : row.amount_cents,
        processing_cents: t.processing_cents,
        platform_fee_cents: t.platform_fee_cents,
        head_coach_split_cents: t.head_coach_split_cents,
        refunded_cents: t.refunded_cents,
        owed_back_cents: t.owed_back_cents,
        net_cents: t.net_cents,
        processing_paid_by: settled ? t.processing_paid_by : 'none',
        settled,
      },
    };
  }

  private chargeSelect() {
    return {
      id: true,
      amount_cents: true,
      currency: true,
      billing_type: true,
      status: true,
      created_at: true,
      client: { select: { id: true, name: true } },
      package: {
        select: {
          id: true,
          name: true,
          interval: true,
          interval_count: true,
          recurring_amount_cents: true,
          recurring_interval: true,
          recurring_interval_count: true,
        },
      },
      refunds: { where: { status: 'succeeded' }, select: { amount_cents: true } },
      disputes: { select: { status: true, amount_cents: true } },
      splits: {
        where: { kind: 'destination', status: { in: COUNTED_SLICE_STATUSES } },
        select: { id: true },
        take: 1,
      },
      settlements: { select: { gross_cents: true, refunded_cents: true } },
      dunning: CLIENT_PLAN_DUNNING,
    } as const;
  }

  private toCharge(r: {
    id: string;
    amount_cents: number;
    currency: string;
    billing_type: string;
    status: string;
    created_at: Date;
    client: { id: string; name: string | null } | null;
    package: {
      id: string;
      name: string;
      interval?: string | null;
      interval_count?: number | null;
      recurring_amount_cents?: number | null;
      recurring_interval?: string | null;
      recurring_interval_count?: number | null;
    } | null;
    refunds: Array<{ amount_cents: number }>;
    disputes: Array<{ status: string; amount_cents: number }>;
    splits: Array<{ id: string }>;
    settlements?: Array<{ gross_cents: number; refunded_cents: number }>;
    dunning?: { status: string; last_failure_reason: string | null } | null;
  }): MoneyChargeDto {
    const refunded = r.refunds.reduce((acc, x) => acc + x.amount_cents, 0);
    const openDispute = r.disputes.some((d) =>
      (OPEN_DISPUTE_STATUSES as readonly string[]).includes(d.status),
    );
    const lostDisputes = r.disputes.filter((d) =>
      (LOST_DISPUTE_STATUSES as readonly string[]).includes(d.status),
    );
    const chargedBackCents = lostDisputes.reduce((acc, d) => acc + d.amount_cents, 0);
    const chargedBack = r.status === CHARGEBACK_LOST_PURCHASE_STATUS || lostDisputes.length > 0;
    const failed = (FAILED_PURCHASE_STATUSES as readonly string[]).includes(r.status);
    // HOLD-FU-BE (LS-1195 C2): a renewal held on the coach's account is owed, not failed.
    // HELD-RENEWAL-BE: paid before or not (the Failed filter's NOT_HELD_RENEWAL).
    const held = failed && isHeldRenewal(r.dunning);
    // MONEY-WALK: amount_cents is one payment, `refunded` the refunds of every payment on the plan.
    // A plan is refunded when its status says so or every payment went back, never for one month.
    const payments = r.settlements ?? [];
    const allBack =
      refunded > 0 &&
      (r.status === REFUNDED_PURCHASE_STATUS ||
        (payments.length > 0
          ? payments.every((x) => x.refunded_cents >= x.gross_cents)
          : refunded >= r.amount_cents));
    let state: MoneyChargeDto['state'];
    // B-641-2: a lost chargeback is checked first — the ledger keeps its
    // (reversed) destination slice, which must never read as `paid`.
    if (chargedBack) state = 'charged_back';
    else if (openDispute) state = 'disputed';
    else if (held) state = 'pending';
    else if (failed) state = 'failed';
    else if (allBack) state = 'refunded';
    else if (refunded > 0) state = 'partially_refunded';
    else if (
      (PAID_PURCHASE_STATUSES as readonly string[]).includes(r.status) ||
      r.splits.length > 0
    )
      state = 'paid';
    else if (r.status === 'canceled' || r.status === 'expired') state = 'canceled';
    else state = 'pending';
    return {
      id: r.id,
      client: { id: r.client?.id ?? '', name: displayName(r.client) },
      package: { id: r.package?.id ?? '', name: r.package?.name ?? 'Package' },
      amount_cents: r.amount_cents,
      currency: r.currency,
      billing_type: r.billing_type === 'recurring' ? 'recurring' : 'one_time',
      ...chargeCadence(r.billing_type, r.package),
      state,
      refunded_cents: refunded,
      charged_back_cents: chargedBackCents,
      created_at: r.created_at.toISOString(),
      waiting_on: held ? 'coach_account' : null,
      moved_away_at: null,
    };
  }

  // ── needs attention ──────────────────────────────────────────────────

  async getAttention(coachId: string): Promise<MoneyAttentionDto> {
    const [failed, disputes, account] = await Promise.all([
      this.prisma.clientPurchase.findMany({
        where: {
          coach_user_id: coachId,
          source: null,
          status: { in: [...FAILED_PURCHASE_STATUSES] },
          ...NOT_HELD_RENEWAL,
        },
        orderBy: { updated_at: 'desc' },
        take: 50,
        select: {
          id: true,
          amount_cents: true,
          currency: true,
          updated_at: true,
          last_error: true,
          client: { select: { id: true, name: true } },
          package: { select: { name: true } },
          dunning: {
            select: {
              status: true,
              locked_out_at: true,
              last_failed_amount_cents: true,
              last_failure_at: true,
              last_failure_reason: true,
              // B-641-1: the production write. DunningService.fireAttempt
              // stamps status 'sent' + sent_at on the attempt once the
              // reminder email (with the "Update payment" button) is
              // accepted by the provider. A reopened cycle deletes the old
              // cycle's attempts, so this is always the current cycle.
              attempts: {
                where: {
                  status: 'sent',
                  sent_at: { not: null },
                  kind: { in: [...CARD_UPDATE_LINK_ATTEMPT_KINDS] },
                },
                orderBy: { sent_at: 'desc' },
                take: 1,
                select: { sent_at: true },
              },
              // ALL-ON-FIX-BE: with FEATURE_DUNNING_V2 on the v1 tick sends
              // nothing; the v2 sweep emails the link (update_card_url) and
              // DunningV2Service.recordDelivery stamps the client_email
              // delivery 'sent' + sent_at. Its cycle_key says which cycle.
              entered_at: true,
              notice_deliveries: {
                where: { channel: 'client_email', status: 'sent', sent_at: { not: null } },
                orderBy: { sent_at: 'desc' },
                take: 1,
                select: { sent_at: true, cycle_key: true },
              },
            },
          },
        },
      }),
      this.prisma.chargeDispute.findMany({
        where: {
          status: { in: [...OPEN_DISPUTE_STATUSES] },
          purchase: { coach_user_id: coachId },
        },
        orderBy: { created_at: 'desc' },
        take: 50,
        select: {
          id: true,
          purchase_id: true,
          amount_cents: true,
          currency: true,
          status: true,
          reason: true,
          evidence_due_by: true,
          created_at: true,
          purchase: { select: { client: { select: { id: true, name: true } } } },
        },
      }),
      this.prisma.connectAccount.findUnique({
        where: { coach_user_id: coachId },
        select: { requirements_due: true, disabled_reason: true },
      }),
    ]);

    // CONTRACT-1: a client who moved away leaves the to-do list (each item's
    // action is to message them); the charge stays in Charges with its state.
    const moved = await movedAwayClientIds(this.prisma, coachId, [
      ...failed.map((p) => p.client?.id),
      ...disputes.map((d) => d.purchase?.client?.id),
    ]);
    const items: MoneyAttentionItem[] = [];
    for (const p of failed) {
      if (p.client && moved.has(p.client.id)) continue;
      const d = p.dunning;
      // PF-7-BE (R7): a renewal waiting on the coach's own Stripe account is
      // not the client's failed payment; the coach sees it only as PF-W9.
      if (d?.status === 'active' && isCoachAccountHoldReason(d.last_failure_reason)) continue;
      // FR-1191R2 (LS-1191R2B B1): no "Try n of m". The server has no record
      // of the bank charges that really ran on this invoice, nor of Stripe's
      // real retry limit. last_attempt_number is Stripe's invoice.attempt_count,
      // a retry-schedule counter: a manual payment after a card update does not
      // raise it, and skipped hard-decline slots do. failure_count counts
      // failure webhooks; the reminder cadence is not a bank limit. So every
      // row sends the unknown form (attempt 0, max_attempts 0), which the
      // phone's reader shows with no try line.
      items.push({
        kind: 'failed_payment',
        id: `failed:${p.id}`,
        client: p.client ? { id: p.client.id, name: displayName(p.client) } : null,
        amount_cents: d?.last_failed_amount_cents ?? p.amount_cents,
        currency: p.currency,
        created_at: (d?.last_failure_at ?? p.updated_at).toISOString(),
        failed_payment: {
          purchase_id: p.id,
          package_name: p.package?.name ?? 'Package',
          attempt: 0,
          max_attempts: 0,
          // PF-5-BE (LS-PAYFAIL B8): the card's real next try. The server does
          // not store Stripe's next_payment_attempt; DunningState.next_attempt_at
          // is the next reminder email, never a card try. So: unknown, null.
          next_retry_at: null,
          locked_out_at: d?.locked_out_at ? d.locked_out_at.toISOString() : null,
          card_update_link_sent_at: cardUpdateLinkSentAt(d),
          // COACH-NET-BE: a plan with a dunning row is a renewal, and its saved reason is Stripe's
          // sentence or the server's own marker (charge_disputed), never words to quote.
          last_failure_reason: d ? null : sentenceOnly(p.last_error),
        },
      });
    }
    for (const dsp of disputes) {
      const c = dsp.purchase?.client;
      if (c && moved.has(c.id)) continue;
      items.push({
        kind: 'dispute',
        id: `dispute:${dsp.id}`,
        client: c ? { id: c.id, name: displayName(c) } : null,
        amount_cents: dsp.amount_cents,
        currency: dsp.currency,
        created_at: dsp.created_at.toISOString(),
        dispute: {
          purchase_id: dsp.purchase_id,
          status: dsp.status,
          reason: dsp.reason,
          evidence_due_by: dsp.evidence_due_by ? dsp.evidence_due_by.toISOString() : null,
        },
      });
    }
    const req = readRequirements(account?.requirements_due);
    if (req.currently_due.length > 0 || req.past_due.length > 0) {
      items.push({
        kind: 'stripe_requirements',
        id: 'stripe_requirements',
        client: null,
        amount_cents: null,
        currency: null,
        created_at: null,
        stripe_requirements: {
          currently_due: req.currently_due,
          past_due: req.past_due,
          current_deadline: req.current_deadline,
          disabled_reason: account?.disabled_reason ?? null,
        },
      });
    }
    return { count: items.length, items };
  }
}

export interface ParsedRequirements {
  currently_due: string[];
  past_due: string[];
  eventually_due: string[];
  pending_verification: string[];
  current_deadline: string | null;
}

/** Read Stripe's `requirements` hash as mirrored on ConnectAccount. */
export function readRequirements(raw: unknown): ParsedRequirements {
  const out: ParsedRequirements = {
    currently_due: [],
    past_due: [],
    eventually_due: [],
    pending_verification: [],
    current_deadline: null,
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const r = raw as Record<string, unknown>;
  const list = (k: string): string[] =>
    Array.isArray(r[k])
      ? (r[k] as unknown[]).filter((x): x is string => typeof x === 'string')
      : [];
  out.currently_due = list('currently_due');
  out.past_due = list('past_due');
  out.eventually_due = list('eventually_due');
  out.pending_verification = list('pending_verification');
  const deadline = r['current_deadline'];
  if (typeof deadline === 'number' && Number.isFinite(deadline) && deadline > 0) {
    out.current_deadline = new Date(deadline * 1000).toISOString();
  }
  return out;
}
