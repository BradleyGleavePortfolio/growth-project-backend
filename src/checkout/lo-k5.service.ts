import { Injectable, Logger, Optional } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import type {
  ChargeDispute,
  ChargeSettlement,
  ConnectTransfer,
  PayeeRecovery,
  Prisma,
} from '@prisma/client';
import { realNameOrEmpty } from '../common/person-name';
import { payeePositionCents, splitOf } from '../connect/fees/charge-settlement.service';
import { formatMoney } from '../connect/fees/payout-notice-copy';
import { EmailService } from '../email/email.service';
import { EmailTemplateKey } from '../email/email.types';
import { MONEY_ALERTS_RUNBOOK } from '../observability/money-alert-fields';
import { computeAdjustedTargets } from '../payouts-v2/platform-fee.service';
import { PrismaService } from '../prisma.service';
import { errorLabel } from './error-label';
import { DAILY_CRON, ownerAlertEmail } from './reconciliation-daily.cron';

// DISPUTE-WON-ALERT-BE (owner #ALM-E179): one email to OWNER_ALERT_EMAIL when a dispute is won.
//
// - Sent after the webhook's work is committed, whichever notice says "won". It never throws, so a
//   mail that fails changes no money and Stripe still gets its answer.
// - One accepted email per dispute for good. A used EmailSendLog key is spent, also when the send
//   failed, so each new try has a key of its own; the mail provider gets the same key every time.
// - No address set, the provider down, or the server stopped before the send: once a day, with the
//   money check at 11:00 UTC, `tick` looks for won disputes of the last 30 days that have no accepted
//   email and sends it then. So it does for a sale whose money the settlement sweep still works on.
//   It needs no lease: the EmailSendLog key lets one of two machines send.
// - No email while a transfer of the sale is pending: Stripe can still refuse it, and there is no
//   second email. The first daily check after the answer sends it; after three days without an
//   answer it says that the server cannot tell.
// - Whether the coach has the share back is read from the money rows. The server never reads
//   charge.dispute.funds_reinstated: when Stripe says won before the money is back, nothing pays the
//   coach later. The email then says how much is owed and that a person has to pay it. Only the
//   daily check says that, and only half a day after the win: a server that stopped in the middle of
//   a win leaves the row "won" and the money undone, and Stripe's next notice brings it by itself.

const NOT_SENT = 'DISPUTE_WON_NO_EMAIL';
const SEND_FAILED = 'DISPUTE_WON_EMAIL_FAILED';
const LATER = 'the daily check tries again';

/** Stripe waits for our answer while the email is sent. */
const SEND_LIMIT_MS = 8_000;
/** A send that has no result by then belongs to a server that stopped. */
const SEND_ABANDONED_MS = 15 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const MISSED_WINDOW_MS = 30 * DAY_MS;
/** From the win. Stripe's refusals end after about 29 hours; an answer that was lost may never come. */
const PENDING_LIMIT_MS = 3 * DAY_MS;
/** From the win. Stripe sends a notice it got no answer for again, many times in half a day. */
const OWED_AFTER_MS = DAY_MS / 2;
const DISPUTES_PER_RUN = 200;

const PAGE_URL = `https://github.com/BradleyGleavePortfolio/growth-project-backend/blob/main/${MONEY_ALERTS_RUNBOOK}#a-dispute-was-won`;

type Sale = ChargeSettlement & {
  transfers: ConnectTransfer[];
  recoveries: PayeeRecovery[];
  notices: Array<{ id: string }>;
};
type Won = Pick<
  ChargeDispute,
  | 'id'
  | 'purchase_id'
  | 'stripe_charge_id'
  | 'amount_cents'
  | 'currency'
  | 'ledger_reversed'
  | 'closed_at'
  | 'updated_at'
> & {
  purchase: { created_at: Date; coach: { id: string; name: string | null; email: string | null } };
};
/** Did the coach (and on a team sale the head coach) get it all back? `owed` is in words. */
interface Share {
  is: 'untouched' | 'back' | 'unknown' | 'owed';
  owed?: string;
  /** `owed`: all of it. `unknown`: the largest transfer back that waits, if one does. */
  total?: string;
}
interface Lines {
  happens: string;
  todo: string;
  steps: string[];
}

const isPending = (sale: Sale | null) => !!sale?.transfers.some((t) => t.status === 'pending');

/** `closed_at` stays at the first closing: for a dispute that was lost first that is the loss. */
const wonAt = (d: Won) => (d.ledger_reversed ? null : d.closed_at) ?? d.updated_at;

const money = (cents: number, currency: string) =>
  `${formatMoney(cents, currency)}${currency.toLowerCase() === 'usd' ? ' USD' : ''}`;

/**
 * Where the share stands now. Each payee should hold what the sale pays with the disputed money
 * back; what is short of that has not come back, whatever the reason: Stripe had not returned the
 * money yet, there is no Stripe account to send it to, or the transfer failed for good.
 */
function shareOf(dispute: Won, sale: Sale | null): Share {
  // Paid at the charge itself: only a loss takes anything, and a win after it gives nothing back.
  if (!sale || sale.status === 'legacy_destination') {
    return { is: dispute.ledger_reversed ? 'unknown' : 'untouched' };
  }
  if (sale.reconcile_requested_at || isPending(sale)) {
    // It can be larger than the dispute: Stripe's fee back too, and a hold that a later sale had paid.
    const waits = sale.transfers.filter(
      (t) => t.status === 'pending' && t.kind.endsWith('_reinstate'),
    );
    const most = Math.max(0, ...waits.map((t) => t.amount_cents));
    return { is: 'unknown', total: most > 0 && !sale.reconcile_requested_at ? money(most, sale.currency) : undefined };
  }
  const split = splitOf(sale);
  if (!split) return { is: sale.dispute_withdrawn_cents > 0 ? 'unknown' : 'untouched' };
  const due = computeAdjustedTargets(split, {
    refunded_cents: sale.refunded_cents,
    dispute_withdrawn_cents: 0,
    dispute_fee_cents: sale.dispute_fee_cents,
  });
  const short = (payee: string | null, target: number) =>
    target -
    payeePositionCents(
      sale.transfers.filter((t) => t.destination_user_id === payee),
      sale.recoveries.filter((r) => r.payee_user_id === payee),
    );
  const owed = [
    ['the coach', short(sale.coach_user_id, due.coach_net_cents)] as const,
    ...(sale.head_coach_user_id
      ? [['the head coach', short(sale.head_coach_user_id, due.head_coach_split_cents)] as const]
      : []),
  ].filter(([, cents]) => cents > 0);
  if (owed.length > 0) {
    const parts = owed.map(([who, cents]) => `${money(cents, sale.currency)} to ${who}`);
    const total = owed.reduce((sum, [, cents]) => sum + cents, 0);
    return { is: 'owed', owed: parts.join(' and '), total: money(total, sale.currency) };
  }
  return { is: sale.notices.length > 0 ? 'back' : 'untouched' };
}

/**
 * The two last lines of the email: what happens by itself, and what a person has to do. Step 1 names
 * the payment as the transfer's own text does (describeTransfer), so that no other sale's transfer
 * passes for it. The transfer can be smaller than `most`: a hold is lifted, not sent.
 */
function linesFor(share: Share, fee: string | null, purchaseId: string, most: string): Lines {
  if (share.is === 'untouched') {
    const happens = fee
      ? `Only Stripe's dispute fee of ${fee} was taken from the coach's share, and Stripe keeps it.`
      : "Nothing was taken from the coach's share for this dispute, so nothing has to go back.";
    return { happens, todo: 'Nothing.', steps: [] };
  }
  if (share.is === 'back') {
    const back =
      "The coach's share goes back to the coach: the server sends what it took and lifts what it held.";
    const kept = ` Stripe kept its dispute fee of ${fee}, so that part does not come back.`;
    return { happens: fee ? back + kept : back, todo: 'Nothing.', steps: [] };
  }
  // What is owed counts every earlier transfer. A transfer that waits is older than the email.
  const after = share.is === 'owed' ? 'this email' : 'the dispute closed';
  const look =
    `1. In Stripe, open Connected accounts, then the coach. Look for a transfer from after ${after} with the text ` +
    `"TGP coach payout reinstated after dispute (purchase ${purchaseId})" and an amount of ${most} or less. ` +
    'Another id is another sale, and one transfer counts for one dispute only. It is there: you are done.';
  const page = `The steps are under "A dispute was won" on this page: ${PAGE_URL}`;
  if (share.is === 'unknown') {
    return {
      happens: 'The server cannot tell if the coach has the whole share back.',
      todo: 'Look it up.',
      steps: [
        look,
        `2. It is not there: ask engineering how much is owed. Pay nothing before that. ${page}`,
      ],
    };
  }
  return {
    happens: `Not everything went back, and the server may never send the rest. Still owed: ${share.owed}.`,
    todo: 'Look first, then pay.',
    steps: [look, `2. It is not there: a person has to pay ${share.owed}. ${page}`],
  };
}

@Injectable()
export class DisputeWonAlertService {
  private readonly logger = new Logger(DisputeWonAlertService.name);

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly email?: EmailService,
  ) {}

  /** A notice about this charge was handled and its work is committed. Never throws. */
  async tellOwner(chargeId: string): Promise<void> {
    await this.tell({ stripe_charge_id: chargeId });
  }

  @Cron(DAILY_CRON, { name: 'dispute-won-alert', timeZone: 'UTC' })
  async tick(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    await this.tellOwnerOfMissed(new Date());
  }

  /** The daily check: the wins of the last 30 days that no email told. Never throws. */
  async tellOwnerOfMissed(now: Date): Promise<void> {
    await this.tell({ updated_at: { gte: new Date(now.getTime() - MISSED_WINDOW_MS) } }, now);
  }

  /** `daily` is the time of the daily check; without it a notice from Stripe came in. */
  private async tell(where: Prisma.ChargeDisputeWhereInput, daily?: Date): Promise<void> {
    const { email } = this;
    if (!email) return;
    const failed = (err: unknown) =>
      this.logger.warn(`${SEND_FAILED} status=thrown error=${errorLabel(err)}; ${LATER}`);
    try {
      const won: Won[] = await this.prisma.chargeDispute.findMany({
        where: { ...where, status: 'won' },
        select: {
          ...{ id: true, stripe_charge_id: true, amount_cents: true, currency: true },
          ...{ ledger_reversed: true, purchase_id: true, closed_at: true, updated_at: true },
          purchase: {
            select: {
              created_at: true,
              coach: { select: { id: true, name: true, email: true } },
            },
          },
        },
        orderBy: { updated_at: 'desc' },
        take: DISPUTES_PER_RUN,
      });
      for (const dispute of won) await this.tellOne(email, dispute, daily).catch(failed);
    } catch (err) {
      failed(err);
    }
  }

  private async tellOne(email: EmailService, dispute: Won, daily?: Date): Promise<void> {
    const key = `dispute-won:${dispute.id}`;
    const tried = await this.prisma.emailSendLog.findMany({
      where: { idempotency_key: { startsWith: key } },
      select: { status: true, created_at: true },
    });
    const running = Date.now() - SEND_ABANDONED_MS;
    const told = tried.some(
      ({ status, created_at }) =>
        status === 'sent' ||
        status === 'logged' ||
        (status === 'sending' && created_at.getTime() > running),
    );
    if (told) return;
    const sale: Sale | null = await this.prisma.chargeSettlement.findUnique({
      where: { stripe_charge_id: dispute.stripe_charge_id },
      include: {
        ...{ transfers: true, recoveries: true },
        notices: { where: { event: 'dispute_won' }, select: { id: true }, take: 1 },
      },
    });
    const share = shareOf(dispute, sale);
    // Not the last word yet: the settlement sweep still works on this sale, or money is missing that
    // the next notice can bring.
    if (!daily && (sale?.reconcile_requested_at || share.is === 'owed')) return;
    if (daily && share.is === 'owed' && +daily - +wonAt(dispute) < OWED_AFTER_MS) return;
    // Stripe has not taken the transfer yet, and may never do so.
    if (isPending(sale) && !(daily && +daily - +wonAt(dispute) >= PENDING_LIMIT_MS)) return;
    const to = ownerAlertEmail();
    if (!to) {
      const reason = process.env.OWNER_ALERT_EMAIL === undefined ? 'unset' : 'invalid';
      this.logger.warn(
        `${NOT_SENT} reason=${reason} dispute=${dispute.id}; OWNER_ALERT_EMAIL is not set to one address; ${LATER}`,
      );
      return;
    }
    const { coach, created_at } = dispute.purchase;
    const fee =
      sale && sale.dispute_fee_cents > 0 ? money(sale.dispute_fee_cents, sale.currency) : null;
    const name = realNameOrEmpty(coach.name, coach.email) || 'no name saved';
    const amount = money(dispute.amount_cents, dispute.currency);
    const result = await email.send({
      to,
      template: EmailTemplateKey.DISPUTE_WON,
      data: {
        // The id also when there is a name: Stripe can know the coach under another one.
        coach: `${name}. The coach id is ${coach.id}.`,
        amount,
        // A plan pays every month: the settlement is that month's payment.
        day: (sale?.created_at ?? created_at).toISOString().slice(0, 10),
        ...linesFor(share, fee, dispute.purchase_id, share.total ?? amount),
      },
      idempotencyKey: tried.length === 0 ? key : `${key}:e${tried.length + 1}`,
      providerIdempotencyKey: key,
      signal: AbortSignal.timeout(SEND_LIMIT_MS),
    });
    if (result.status === 'failed') {
      this.logger.warn(
        `${SEND_FAILED} status=failed error=${result.error ?? 'none'} dispute=${dispute.id}; ${LATER}`,
      );
    }
  }
}
