import {
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Prisma, UnpaidPlanChoice, User } from '@prisma/client';
import { AuditAction, AuditService, type AuditWriteInput } from '../../audit/audit.service';
import { clientArchivedAudit, setArchived } from '../../coach/archive-client';
import { PAID_WHERE } from '../../coach-money/coach-money.service';
import {
  GRANT_SOURCE,
  grantRevokedAudit,
  revokeGrantRows,
} from '../../invite-grant/invite-grant.service';
import { PurchaseFanoutService } from '../../packages/purchase-fanout.service';
import { PrismaService } from '../../prisma.service';
import { ClientBillingService, PaidMeanwhileError } from '../client-billing.service';
import { liveAccessWhere } from '../dunning-v2/dunning-effective-access';
import { isDunningV2Enabled } from '../dunning-v2/dunning-v2.feature';
import { dunningErrorCode } from '../dunning-v2/dunning-v2.safe-error';
import { type ClosedPlan, closedPlansWhere } from '../dunning-v2/unpaid-plan-pieces';

export const UNPAID_CHOICES = ['remove', 'keep'] as const;
export type UnpaidChoice = (typeof UNPAID_CHOICES)[number];

export interface UnpaidChoiceItem {
  /** The purchase of the plan. */
  id: string;
  client_id: string;
  client_name: string | null;
  plan_name: string;
  amount_cents: number;
  currency: string;
  /** The day of the payment that failed. */
  unpaid_since: string;
  /** Day 10. */
  closed_since: string;
  plan_ended: boolean;
  /** Never empty, the newest first. */
  free_plan_names: string[];
  state: 'waiting' | 'removing';
}

/** `left`: how many clients still wait for a choice. */
export type UnpaidChoiceAnswer = Pick<
  UnpaidChoiceItem,
  'id' | 'client_id' | 'client_name' | 'plan_name' | 'free_plan_names' | 'plan_ended'
> & { choice: UnpaidChoice; chosen_at: string; left: number };

type Db = Prisma.TransactionClient;
type Coach = Pick<User, 'id' | 'role' | 'email'>;
export type ChoiceContext = Pick<AuditWriteInput, 'ip' | 'userAgent'>;
/** `fresh`: this very request stored the choice. */
interface Taken {
  row: UnpaidPlanChoice;
  fresh: boolean;
}
interface Entry {
  coach_id: string;
  client_id: string;
  client_name: string | null;
  /** The plans the choice is about, the longest unpaid first. */
  plans: ClosedPlan[];
  free: string[];
  state: UnpaidChoiceItem['state'];
}

const LIST_LIMIT = 100;
/** The phone has the page, and the page is not refused (NoActiveSubCoachGuard). */
const MAY_ANSWER = {
  unpaid_choice_alert: { isNot: null },
  OR: [{ role: 'owner' }, { sub_coach_assignments_as_sub: { none: { archived_at: null } } }],
} satisfies Prisma.UserWhereInput;
/** A Remove younger than this is still on its way in the request that began it. */
const SETTLE_MS = 5 * 60_000;
const FREE_SOURCES: string[] = [GRANT_SOURCE.INVITE_FREE, GRANT_SOURCE.FREE_PACKAGE_CLAIM];

/** The filter that answers the app keeps `code` and `message` only. */
const says = (code: string, message: string) => ({ code, error: code, message });
const alreadyMade = () =>
  new ConflictException(says('CHOICE_ALREADY_MADE', 'Another choice was made before.'));
const notWaiting = () =>
  new NotFoundException(says('UNPAID_CHOICE_NOT_FOUND', 'There is nothing to choose here.'));
const unreachable = () =>
  new HttpException(
    says('STRIPE_UNREACHABLE', 'The payment provider did not answer. Nothing was changed.'),
    HttpStatus.BAD_GATEWAY,
  );
const pending = () =>
  new ServiceUnavailableException(
    says('REMOVE_PENDING', 'This client is being removed. It finishes by itself.'),
  );
const isInProgress = (err: unknown) =>
  err instanceof ConflictException &&
  (err.getResponse() as { code?: string }).code === 'BILLING_ACTION_IN_PROGRESS';

const same = (a: Date | null | undefined, b: Date) => a?.getTime() === b.getTime();
const rowOf = (rows: UnpaidPlanChoice[], plan: ClosedPlan) =>
  rows.find((r) => r.purchase_id === plan.purchase_id && same(r.cycle_entered_at, plan.entered_at));
const isFreeOf = (p: { coach_user_id: string; source: string | null }, coachId: string) =>
  p.coach_user_id === coachId && FREE_SOURCES.includes(p.source ?? '');

/**
 * UNPAID-CHOICE-BE (owner #203-E233): from day 10 on the plan nobody paid for is closed to the client by itself, and
 * the free package goes on. The coach then chooses, once per plan and cycle: off the active roster, or kept on the
 * free package. Who waits is worked out at every reading (`entries`), only the choice is stored.
 *
 * Remove has two halves: the plan ends through the one cancel there is (ClientBillingService.cancelPlan: open bills
 * void, no charge), then the free packages and the roster in one transaction. Money that came at any point wins:
 * nothing is changed, 409 PAID_MEANWHILE. A Remove that stops half way keeps its row without done_at, and the hourly
 * billing job goes on from there (`finishRemoves`); every step may be taken again.
 */
@Injectable()
export class UnpaidChoiceService {
  private readonly logger = new Logger(UnpaidChoiceService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly billing: ClientBillingService,
    private readonly fanout: PurchaseFanoutService,
    private readonly audit: AuditService,
  ) {}

  async list(coachId: string): Promise<{ total: number; items: UnpaidChoiceItem[] }> {
    const entries = await this.entries(this.prisma, coachId);
    const items = entries.slice(0, LIST_LIMIT).map((e): UnpaidChoiceItem => {
      const [plan] = e.plans;
      return {
        ...{ id: plan.purchase_id, client_id: e.client_id, client_name: e.client_name },
        ...{ plan_name: plan.package_name, plan_ended: plan.ended },
        ...{ amount_cents: plan.amount_cents, currency: plan.currency },
        unpaid_since: plan.entered_at.toISOString(),
        closed_since: plan.closed_since.toISOString(),
        ...{ free_plan_names: e.free, state: e.state },
      };
    });
    return { total: entries.length, items };
  }

  /** UNPAID-ALERT-BE: the clients who wait, by coach, the longest unpaid first; of the coaches whose phone has asked. */
  async waiting(coachId: string | null = null): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    for (const { coach_id, client_id, state } of await this.entries(this.prisma, coachId))
      if (state === 'waiting') out.set(coach_id, [...(out.get(coach_id) ?? []), client_id]);
    return out;
  }

  async choose(
    coach: Coach,
    purchase_id: string,
    choice: UnpaidChoice,
    ctx: ChoiceContext = {},
  ): Promise<UnpaidChoiceAnswer> {
    const taken = await this.prisma.$transaction((tx) =>
      this.take(tx, coach, { purchase_id }, choice, ctx),
    );
    if (!taken.row.done_at) await this.finishRemove(coach, taken, ctx);
    return this.answer(taken.row);
  }

  /**
   * The hourly billing job, after its own work: every Remove that stopped half way is taken up again. One that has
   * nothing left to do (paid meanwhile, or the client is no longer this coach's) is forgotten.
   */
  async finishRemoves(now: Date = new Date()): Promise<{ finished: number; failed: number }> {
    const out = { finished: 0, failed: 0 };
    if (!isDunningV2Enabled()) return out;
    const rows = await this.prisma.unpaidPlanChoice.findMany({
      where: { done_at: null, chosen_at: { lte: new Date(now.getTime() - SETTLE_MS) } },
      orderBy: { chosen_at: 'asc' },
      take: LIST_LIMIT,
      include: { coach: true },
    });
    for (const { coach, ...row } of new Map(rows.map((r) => [r.client_id, r])).values()) {
      try {
        const taken = await this.prisma.$transaction((tx) =>
          this.take(tx, coach, row, 'remove', {}),
        );
        if (!taken.row.done_at) await this.finishRemove(coach, taken, {});
        out.finished += 1;
      } catch (err) {
        const gone = err instanceof NotFoundException;
        if (gone) await this.forget(row);
        if (gone || err instanceof PaidMeanwhileError) {
          out.finished += 1;
          continue;
        }
        out.failed += 1;
        this.logger.warn(`remove: not finished choice=${row.id}: ${dunningErrorCode(err)}`);
      }
    }
    return out;
  }

  /**
   * Who waits for this coach's choice, or is being removed: one entry per client, the longest unpaid first. The client
   * is this coach's and neither archived nor deleted; a plan this coach sold is closed because nobody paid and has no
   * finished choice; and what else the client has is free packages of this coach, at least one, and nothing more.
   * An unpaid plan that has ended is settled once the client bought from this coach again after it had closed, and paid.
   * Without a coach (null): the same for every coach whose phone has asked for the list, each with the own plans.
   */
  private async entries(db: Db, coachId: string | null, clientId?: string): Promise<Entry[]> {
    const here = { archived_at: null, deleted_at: null };
    const plans = await closedPlansWhere(
      db,
      coachId === null
        ? { coach: MAY_ANSWER, client: here }
        : { coach_user_id: coachId, client: { id: clientId, coach_id: coachId, ...here } },
    );
    if (plans.length === 0) return [];
    const ids = [...new Set(plans.map((p) => p.client_id))];
    const rows = await db.unpaidPlanChoice.findMany({
      where: { client_id: { in: ids } },
    });
    const live = await db.clientPurchase.findMany({
      where: { client_user_id: { in: ids }, ...liveAccessWhere() },
      orderBy: { created_at: 'desc' },
      select: {
        ...{ client_user_id: true, coach_user_id: true, source: true },
        ...{
          package: { select: { name: true } },
          client: { select: { name: true, coach_id: true } },
        },
      },
    });
    const paid = await db.clientPurchase.findMany({
      where: { client_user_id: { in: ids }, ...PAID_WHERE },
      select: { client_user_id: true, coach_user_id: true, source: true, created_at: true },
    });
    const settles = (b: (typeof paid)[number], p: ClosedPlan) =>
      b.client_user_id === p.client_id &&
      b.coach_user_id === p.coach_id &&
      b.created_at > p.closed_since &&
      !isFreeOf(b, p.coach_id);
    const settled = (p: ClosedPlan) => p.ended && paid.some((b) => settles(b, p));
    // `plans` stand in the order of their first failed payment, so the entries do too.
    return ids.flatMap((client_id): Entry[] => {
      const has = live.filter((p) => p.client_user_id === client_id);
      const coach_id = has[0]?.client.coach_id;
      if (!coach_id || !has.every((p) => isFreeOf(p, coach_id))) return [];
      const theirs = { client_id, coach_id };
      const of = (r: typeof theirs) => r.client_id === client_id && r.coach_id === coach_id;
      const open = plans.filter((p) => of(p) && !rowOf(rows, p)?.done_at && !settled(p));
      if (!open.length) return [];
      const removing = rows.some((r) => of(r) && !r.done_at);
      return [
        {
          ...{ ...theirs, client_name: has[0].client.name, plans: open },
          ...{ free: has.map((p) => p.package.name), state: removing ? 'removing' : 'waiting' },
        },
      ];
    });
  }

  /**
   * The choice is read again and stored under a lock on this client's cycles with this coach, so of two taps one is
   * first. It counts for every plan of the entry; the row of the asked plan is given back. A Keep is done with this.
   * With `cycle_entered_at` (a Remove that goes on) only that very cycle is meant.
   */
  private async take(
    tx: Db,
    coach: Coach,
    of: { purchase_id: string; cycle_entered_at?: Date },
    choice: UnpaidChoice,
    ctx: ChoiceContext,
  ): Promise<Taken> {
    const { purchase_id } = of;
    const mine = { coach_user_id: coach.id, client: { coach_id: coach.id, deleted_at: null } };
    const plan = isDunningV2Enabled()
      ? await tx.clientPurchase.findFirst({ where: { id: purchase_id, ...mine } })
      : null;
    if (!plan) throw notWaiting();
    const client_id = plan.client_user_id;
    await tx.$queryRaw`SELECT d."id" FROM "DunningState" d JOIN "ClientPurchase" p ON p."id" = d."purchase_id"
      WHERE p."client_user_id" = ${client_id} AND p."coach_user_id" = ${coach.id}
      ORDER BY d."id" FOR UPDATE OF d`;
    const cycle = await tx.dunningState.findUnique({ where: { purchase_id } });
    const cycle_entered_at = cycle?.entered_at;
    if (!cycle_entered_at || !same(of.cycle_entered_at ?? cycle_entered_at, cycle_entered_at))
      throw notWaiting();
    const rows = await tx.unpaidPlanChoice.findMany({ where: { client_id, coach_id: coach.id } });
    const under_way = rows.some((r) => !r.done_at);
    const stands = rows.find(
      (r) => r.purchase_id === purchase_id && same(r.cycle_entered_at, cycle_entered_at),
    );
    if (stands ? stands.choice !== choice : under_way && choice === 'keep') throw alreadyMade();
    if (stands) return { row: stands, fresh: false };
    const [entry] = await this.entries(tx, coach.id, client_id);
    if (!entry?.plans.some((p) => p.purchase_id === purchase_id))
      throw cycle.status === 'resolved' ? new PaidMeanwhileError() : notWaiting();
    const chosen_at = new Date();
    const plans = entry.plans.filter((p) => !rowOf(rows, p));
    await tx.unpaidPlanChoice.createMany({
      data: plans.map((p) => ({
        ...{ purchase_id: p.purchase_id, cycle_entered_at: p.entered_at, client_id, choice },
        ...{ coach_id: coach.id, chosen_by: coach.id, chosen_at },
        done_at: choice === 'keep' ? chosen_at : null,
      })),
    });
    const row = await tx.unpaidPlanChoice.findUniqueOrThrow({
      where: { purchase_id_cycle_entered_at: { purchase_id, cycle_entered_at } },
    });
    if (row.done_at) await this.writeChoice(tx, coach, row, plans, ctx);
    return { row, fresh: !under_way };
  }

  /** The plans end, then the free packages and the roster. */
  private async finishRemove(coach: Coach, { row, fresh }: Taken, ctx: ChoiceContext) {
    const { client_id, coach_id } = row;
    const purchase = { client_user_id: client_id, coach_user_id: coach_id };
    const begun = await this.prisma.unpaidPlanChoice.findMany({
      where: { client_id, coach_id, done_at: null },
    });
    const closed = await closedPlansWhere(this.prisma, purchase);
    // True once a step was taken that is not taken back.
    let begunToEnd = false;
    try {
      for (const id of new Set([...begun, ...closed].map((p) => p.purchase_id))) {
        const { outcome } = await this.billing.cancelPlan(client_id, id, undefined, 'leave');
        // The client had asked for the end before, and the money came: the plan runs out as the client asked.
        if (outcome === 'scheduled') {
          await this.forget(row);
          throw new PaidMeanwhileError();
        }
        begunToEnd ||= outcome === 'ended';
      }
    } catch (err) {
      if (err instanceof PaidMeanwhileError) throw err;
      this.logger.warn(`remove: plan not ended choice=${row.id}: ${dunningErrorCode(err)}`);
      const open = { purchase, kind: 'cancel', completed_at: null };
      begunToEnd ||= (await this.prisma.clientBillingOperation.count({ where: open })) > 0;
      if (!fresh || begunToEnd || isInProgress(err)) throw pending();
      await this.forget(row);
      throw unreachable();
    }
    try {
      await this.prisma.$transaction((tx) => this.takeOffRoster(tx, coach, row, ctx));
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this.logger.warn(`remove: not off the roster choice=${row.id}: ${dunningErrorCode(err)}`);
      throw pending();
    }
  }

  /** In one transaction: the free packages, the roster, done_at and the audit rows. Another one was first: nothing. */
  private async takeOffRoster(tx: Db, coach: Coach, begun: UnpaidPlanChoice, ctx: ChoiceContext) {
    const { row } = await this.take(tx, coach, begun, 'remove', ctx);
    if (row.done_at) return;
    const { client_id, coach_id } = row;
    const live = await tx.clientPurchase.findMany({
      where: { client_user_id: client_id, ...liveAccessWhere() },
    });
    // Something else was bought or given since: this is no longer a client without a paid plan.
    if (!live.every((p) => isFreeOf(p, coach_id))) throw notWaiting();
    const now = new Date();
    await revokeGrantRows(
      tx,
      { client_user_id: client_id, coach_user_id: coach_id, source: { in: FREE_SOURCES } },
      { id: coach.id, reason: null, now },
      async (grant) => {
        await this.fanout.cancelPendingForPurchase(grant.id, 'grant_revoked', tx);
        await this.audit.writeTx(tx, grantRevokedAudit(coach, client_id, grant, null, ctx));
      },
    );
    const { archived_at } = await tx.user.findUniqueOrThrow({ where: { id: client_id } });
    if (!archived_at) {
      await setArchived(tx, client_id, now);
      await this.audit.writeTx(
        tx,
        clientArchivedAudit(coach.id, coach.role, client_id, coach_id, ctx),
      );
    }
    const undone = { client_id, coach_id, done_at: null };
    const plans = await tx.unpaidPlanChoice.findMany({ where: undone });
    await tx.unpaidPlanChoice.updateMany({ where: undone, data: { done_at: now } });
    await this.writeChoice(tx, coach, row, plans, ctx);
  }

  /** What the app is told: read back from the rows, so the same tap gets the same answer. */
  private async answer({
    purchase_id,
    cycle_entered_at,
  }: UnpaidPlanChoice): Promise<UnpaidChoiceAnswer> {
    const name = { select: { name: true } };
    const row = await this.prisma.unpaidPlanChoice.findUniqueOrThrow({
      where: { purchase_id_cycle_entered_at: { purchase_id, cycle_entered_at } },
      include: {
        client: name,
        purchase: {
          select: { status: true, package: name, dunning: { select: { status: true } } },
        },
      },
    });
    const { client_id, coach_id, purchase } = row;
    const removed = row.choice === 'remove';
    const free = await this.prisma.clientPurchase.findMany({
      where: {
        ...{ client_user_id: client_id, coach_user_id: coach_id, source: { in: FREE_SOURCES } },
        ...(removed ? { canceled_at: row.done_at } : liveAccessWhere()),
      },
      orderBy: { created_at: 'desc' },
      select: { package: name },
    });
    const entries = await this.entries(this.prisma, coach_id);
    return {
      ...{ id: purchase_id, choice: removed ? 'remove' : 'keep' },
      ...{ client_id, client_name: row.client.name, plan_name: purchase.package.name },
      free_plan_names: free.map((p) => p.package.name),
      plan_ended:
        removed || purchase.status === 'canceled' || purchase.dunning?.status === 'abandoned',
      chosen_at: row.chosen_at.toISOString(),
      left: entries.filter((e) => e.state === 'waiting').length,
    };
  }

  /** A Remove that is not to be finished leaves no row behind. */
  private async forget({ client_id, coach_id }: UnpaidPlanChoice): Promise<void> {
    await this.prisma.unpaidPlanChoice.deleteMany({
      where: { client_id, coach_id, done_at: null },
    });
  }

  /** One audit row for a choice, however many plans it counted for: ids and the choice, no name. */
  private async writeChoice(
    tx: Db,
    coach: Coach,
    { choice, client_id, coach_id, purchase_id }: UnpaidPlanChoice,
    plans: Array<{ purchase_id: string }>,
    ctx: ChoiceContext,
  ): Promise<void> {
    await this.audit.writeTx(tx, {
      action: AuditAction.UNPAID_PLAN_CHOSEN,
      ...{ actorId: coach.id, actorRole: coach.role, actorEmail: coach.email, ...ctx },
      ...{ tenantCoachId: coach_id, targetUserId: client_id },
      ...{ targetType: 'client_purchase', targetId: purchase_id },
      metadata: { choice, purchase_ids: plans.map((p) => p.purchase_id) },
    });
  }
}
