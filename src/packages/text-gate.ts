// PACKAGE-DAYS-BE: the gate before a message or a check-in of a package leaves. One function for each step, and
// every step looks at texts only: any other piece passes untouched.
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { ClientPurchase, CoachPackageContent, ScheduledDrop } from '@prisma/client';
import type { PrismaService } from '../prisma.service';
import { liveAccessWhere } from '../checkout/dunning-v2/dunning-grace';
import { SubCoachOutOfScopeError } from './asset-resolvers/assignable-asset-resolver.errors';
import { sendsAnyway } from './check-in-asks';
import {
  clientClock,
  dayOf,
  hasDay,
  isCheckIn,
  isText,
  localDate,
  plannedMoment,
  plannedRow,
  planOf,
  todayFor,
  type Clock,
  type DayPlan,
} from './drip-fire-at';
import { REFUND_STOPS } from './drop-status';
import { firstAhead, isPaused, oneAfter, repeats, scheduleForm } from './text-schedule';

/** Later than this it is left out, never sent: what fell into a payment lock is not made up. */
const LATE_MS = 12 * 3600 * 1000;

/** Both dates count: a row can be written for a moment that has passed, and is new all the same. */
const isLate = (row: ScheduledDrop, now: Date) =>
  now.getTime() - Math.max(row.fire_at?.getTime() ?? 0, row.created_at.getTime()) > LATE_MS;

/**
 * Inside a purchase or a push only a "Right away" message is sent. Every other text, and one that is late, stays due:
 * the dispatcher takes it within a minute, through the steps below.
 */
export function leftToDispatcher(row: ScheduledDrop, now: Date): boolean {
  if (!isText(row)) return false;
  return hasDay(row.cadence_kind) || isCheckIn(row) || isLate(row, now);
}

type Piece = Pick<CoachPackageContent, 'cadence_kind' | 'cadence_payload'>;

/**
 * PACKAGE-REPEATS-BE: stands in failure_reason while a waiting row is to be planned again. The settings alone do not
 * tell it: a coach can change them and change them back, and a plan that is locked meanwhile waits on.
 */
const WOKEN = 'the coach has changed its day, hour or rhythm';

/**
 * In the transaction in which the coach saves a text: when its schedule is another one, and it stood and still stands
 * on a day or a date, every waiting row of it is due at once. The gate then plans it again and does not send it.
 */
export async function wakeWaiting(
  tx: Prisma.TransactionClient,
  before: Piece,
  piece: CoachPackageContent,
): Promise<void> {
  if (!isText(piece) || !hasDay(before.cadence_kind) || !hasDay(piece.cadence_kind)) return;
  if (sameSchedule(before, piece)) return;
  await tx.scheduledDrop.updateMany({
    where: {
      content_id: piece.id,
      status: 'pending',
      cadence_kind: { in: ['relative_to_purchase', 'fixed_calendar'] },
      cadence_payload: { path: ['plan'], not: Prisma.DbNull },
      // There is no index on content_id: the purchases of the package lead to the rows.
      client_purchase: { package_id: piece.package_id },
    },
    data: { fire_at: new Date(), next_retry_at: null, failure_reason: WOKEN },
  });
}

const sameSchedule = (a: Piece, b: Piece) =>
  scheduleForm(a.cadence_kind, a.cadence_payload) ===
  scheduleForm(b.cadence_kind, b.cadence_payload);

/** True when a text has another turn after this one. A day that a person picked is one day. */
const goesOn = (piece: Piece, plan: DayPlan) =>
  hasDay(piece.cadence_kind) && repeats(piece.cadence_payload) && !plan.hand;

/**
 * Before the take of a due text: 'waits' when it is not taken now (it was planned again, its hour has not come, or
 * a newer purchase sends it), 'once' when it is taken as it is, and the client's clock when it is taken with a next one.
 * A row without a plan was written before texts had days, and is only taken.
 */
export async function lookAtText(
  prisma: PrismaService,
  row: ScheduledDrop,
  now: Date,
): Promise<'waits' | 'once' | Clock> {
  const plan = planOf(row.cadence_payload);
  if (!isText(row) || !plan) return 'once';
  const purchase = await prisma.clientPurchase.findUnique({
    where: { id: row.client_purchase_id },
    select: { client_user_id: true, coach_user_id: true, created_at: true },
  });
  if (!purchase) return 'once';
  const clock = await clientClock(prisma, purchase.client_user_id, purchase.coach_user_id);
  const piece = await prisma.coachPackageContent.findUnique({
    where: { id: row.content_id },
    select: { removed_at: true, cadence_kind: true, cadence_payload: true },
  });
  const stands = piece && !piece.removed_at ? piece : null;
  const moved =
    (stands && (await planAgain(prisma, row, plan, stands, clock, now))) ||
    (await heldForHour(prisma, row, plan, clock, now));
  if (moved) return 'waits';
  if (!stands || !goesOn(stands, plan)) return 'once';
  return (await newerSends(prisma, row, purchase, now)) ? 'waits' : clock;
}

/** Every change of a waiting row names the moment it read: one server does it once, and a new change goes first. */
const change = (
  prisma: PrismaService,
  { id, fire_at }: ScheduledDrop,
  data: Prisma.ScheduledDropUpdateManyMutationInput,
) => prisma.scheduledDrop.updateMany({ where: { id, status: 'pending', fire_at }, data });

/**
 * True when the hour of a row has not come where the client is now (they flew west, or gave their zone after the
 * purchase). It then moves to that hour, still waiting, with no attempt spent. A row planned on the client's own zone
 * moves only by that zone: when it cannot be read, the row goes out at the hour it was planned for.
 */
async function heldForHour(
  prisma: PrismaService,
  row: ScheduledDrop,
  plan: DayPlan,
  { zone, own }: Clock,
  now: Date,
): Promise<boolean> {
  if (!own && !plan.early) return false;
  const hour = plannedMoment(row.cadence_payload, zone);
  if (!hour || hour <= now) return false;
  await change(prisma, row, { fire_at: hour });
  return true;
}

/**
 * True when the row's own copy of the schedule is not the coach's any more, or the row was woken: it is planned again
 * by the schedule of now, and not taken.
 */
async function planAgain(
  prisma: PrismaService,
  row: ScheduledDrop,
  plan: DayPlan,
  piece: Piece,
  clock: Clock,
  now: Date,
): Promise<boolean> {
  const onDays = hasDay(row.cadence_kind) && hasDay(piece.cadence_kind);
  const woken = row.failure_reason === WOKEN;
  const hour = plannedMoment(row.cadence_payload, clock.zone)!;
  // Planned before the client's own zone was known, for an hour that had gone by where they are.
  const missed = clock.own && !!plan.early && goesOn(piece, plan) && hour <= row.created_at;
  if (!woken && !missed && (!onDays || sameSchedule(row, piece))) return false;
  const { client_purchase_id, content_id, push_seq } = row;
  const beside = await prisma.scheduledDrop.findMany({
    where: { client_purchase_id, content_id, push_seq: { in: [push_seq - 1, push_seq + 1] } },
    select: { push_seq: true, cadence_payload: true },
  });
  // Taken before, and not sent yet: the one after it is there already and follows the new schedule.
  const goes = beside.some((other) => other.push_seq > push_seq);
  if (goes && !woken) return false;
  const last = beside.find((other) => other.push_seq < push_seq);
  const next =
    goes || !onDays ? null : planNow(piece, plan, planOf(last?.cadence_payload), clock, now);
  if (next) {
    const { cadence_kind, cadence_payload } = piece;
    const { fire_at, plan: own } = plannedRow(cadence_payload, next, clock);
    const copy = { ...(cadence_payload as Prisma.JsonObject), plan: { ...own } };
    await change(prisma, row, {
      cadence_kind,
      cadence_payload: copy,
      fire_at,
      failure_reason: null,
    });
  } else if (goes || !onDays || hour > now) {
    // Back to its own hour. With nothing left for it, it is canceled only then: a coach who changes the settings and
    // changes them back takes nothing from anybody.
    await change(prisma, row, { fire_at: hour, failure_reason: null });
  } else {
    await change(prisma, row, { status: 'canceled', failure_reason: 'it does not go out again' });
  }
  return true;
}

/** The plan of a waiting row by the schedule of now, or null when nothing is left for this client. */
function planNow(
  piece: Piece,
  plan: DayPlan,
  last: DayPlan | undefined,
  { zone }: Clock,
  now: Date,
): DayPlan | null {
  const { day1, hand } = plan;
  const payload = piece.cadence_payload;
  const day = dayOf(piece, day1, zone, now);
  if (goesOn(piece, plan)) {
    // Not a second one on a day that has had one.
    const next = firstAhead(
      payload,
      day,
      { ...plan, after: last?.on },
      todayFor(payload, now, zone),
    );
    return next && { day1, ...next };
  }
  // Sent by hand: a person picked that day for this client, and only the hour follows.
  if (hand) return { day1, on: plan.on, hand };
  // It goes once now. Above the first one the client has had it.
  if ((plan.n ?? 1) > 1) return null;
  // The new day at the new hour; when that has gone by, the later of the two days. What is then more than 12 hours
  // late is left out after the take, like every text.
  const ahead = plannedMoment({ ...(payload as object), plan: { day1, on: day } }, zone)! > now;
  return { day1, on: ahead || day > plan.on ? day : plan.on };
}

/** Two purchases of one package that are both live: the newer one sends, and the older one's row ends here. */
async function newerSends(
  prisma: PrismaService,
  row: ScheduledDrop,
  { client_user_id, created_at }: Pick<ClientPurchase, 'client_user_id' | 'created_at'>,
  now: Date,
): Promise<boolean> {
  const newer = { client_user_id, created_at: { gt: created_at } };
  const other = await prisma.scheduledDrop.findFirst({
    where: {
      content_id: row.content_id,
      status: { in: ['pending', 'dispatching'] },
      client_purchase: { AND: [liveAccessWhere(now), newer] },
    },
    select: { id: true },
  });
  if (!other) return false;
  await change(prisma, row, { status: 'canceled', failure_reason: 'a newer purchase sends it' });
  return true;
}

/**
 * The take of a text that repeats, and with it, in one transaction, its next row: the words and settings as they are
 * now, on the next date whose hour is ahead. One row makes one next row, however often it is taken. The two people, the
 * piece and the purchase are locked first, in this order, as a deletion of an account, a change and a refund write them
 * before the rows: what they cancel is never written again after them.
 */
export function takeWithNext(
  prisma: PrismaService,
  { content_id, client_purchase_id }: ScheduledDrop,
  clock: Clock,
  now: Date,
  take: (tx: Prisma.TransactionClient) => Promise<ScheduledDrop | null>,
): Promise<ScheduledDrop | null> {
  return prisma.$transaction(async (tx) => {
    // While an account is being deleted this does not wait for it: the next tick looks again.
    const [bothHere] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT p."id"
      FROM "ClientPurchase" p
      JOIN "User" client ON client."id" = p."client_user_id" AND client."deleted_at" IS NULL
      JOIN "User" coach ON coach."id" = p."coach_user_id" AND coach."deleted_at" IS NULL
      WHERE p."id" = ${client_purchase_id}
      FOR KEY SHARE OF client, coach SKIP LOCKED`;
    if (!bothHere) return null;
    const [piece] = await tx.$queryRaw<
      Array<CoachPackageContent & { purchase_status: string; entitlement_active: boolean }>
    >`
      SELECT c.*, p."status" AS "purchase_status", p."entitlement_active"
      FROM "CoachPackageContent" c, "ClientPurchase" p
      WHERE c."id" = ${content_id} AND p."id" = ${client_purchase_id}
      FOR SHARE OF c, p`;
    // The plan ended in this second, and what ended it cancels the row: it is not taken. After a refund it is taken,
    // to be canceled.
    const stopped = piece && REFUND_STOPS[piece.purchase_status] !== undefined;
    if (piece && !piece.entitlement_active && !stopped) return null;
    const taken = await take(tx);
    const plan = planOf(taken?.cadence_payload);
    if (!taken || !plan || !piece || piece.removed_at || !goesOn(piece, plan)) return taken;
    if (stopped) return taken;
    const { cadence_kind, cadence_payload } = piece;
    const day = dayOf(piece, plan.day1, clock.zone, now);
    const next = oneAfter(cadence_payload, day, plan, todayFor(cadence_payload, now, clock.zone));
    if (!next) return taken;
    const { fire_at, plan: own } = plannedRow(cadence_payload, { day1: plan.day1, ...next }, clock);
    await tx.scheduledDrop.createMany({
      data: [
        {
          client_purchase_id,
          content_id,
          push_seq: taken.push_seq + 1,
          asset_type: piece.asset_type,
          asset_id: piece.asset_id,
          asset_revision_id: piece.asset_revision_id,
          cadence_kind,
          cadence_payload: { ...(cadence_payload as Prisma.JsonObject), plan: { ...own } },
          display_title: piece.display_title,
          display_caption: piece.display_caption,
          fire_at,
          status: 'pending',
        },
      ],
      skipDuplicates: true,
    });
    return taken;
  });
}

export type TextStop = { status: 'canceled' | 'skipped'; failure_reason: string };

/** After the take: why this text does not go out, or the row with the coach's words as they are now. */
export async function textToSend(
  prisma: PrismaService,
  row: ScheduledDrop,
  purchase: Pick<ClientPurchase, 'client_user_id' | 'coach_user_id' | 'status'>,
  now: Date,
): Promise<ScheduledDrop | TextStop> {
  if (!isText(row)) return row;
  const skipped = (failure_reason: string): TextStop => ({ status: 'skipped', failure_reason });
  const piece = await prisma.coachPackageContent.findUnique({
    where: { id: row.content_id },
    select: {
      ...{ removed_at: true, display_title: true, display_caption: true },
      ...{ cadence_kind: true, cadence_payload: true },
    },
  });
  if (piece?.removed_at) return { status: 'canceled', failure_reason: 'the coach removed it' };
  if (purchase.status === 'disputed') return skipped('the payment is in dispute');
  if (isPaused((piece ?? row).cadence_payload)) return skipped('the coach has paused it');
  // What a client has bought still comes while the coach has archived them (#1448), but a text that repeats stops
  // until they are back: its next row is there and waits, and what fell due meanwhile is not made up.
  const plan = planOf(row.cadence_payload);
  if (plan && goesOn(piece ?? row, plan) && (await isArchived(prisma, purchase.client_user_id)))
    return skipped('the client is archived');
  if (isLate(row, now)) return skipped('more than 12 hours late');
  if (
    isCheckIn(row) &&
    !sendsAnyway((piece ?? row).cadence_payload) &&
    (await checkedInToday(prisma, purchase, now))
  )
    return skipped('the client has checked in today');
  // A piece whose row is gone from the table: the client's own copy goes out.
  if (!piece) return row;
  return { ...row, display_title: piece.display_title, display_caption: piece.display_caption };
}

async function isArchived(prisma: PrismaService, id: string): Promise<boolean> {
  const client = await prisma.user.findUnique({ where: { id }, select: { archived_at: true } });
  return !!client?.archived_at;
}

/** A check-in is kept by the client's own date, at midnight UTC. */
async function checkedInToday(
  prisma: PrismaService,
  {
    client_user_id: user_id,
    coach_user_id,
  }: Pick<ClientPurchase, 'client_user_id' | 'coach_user_id'>,
  now: Date,
) {
  const { zone } = await clientClock(prisma, user_id, coach_user_id);
  const date = new Date(localDate(now, zone));
  const where: Prisma.CheckInWhereUniqueInput = { CheckIn_user_id_date_key: { user_id, date } };
  return (await prisma.checkIn.findUnique({ where, select: { id: true } })) !== null;
}

/** A block on either side: the chat refuses the message. */
export function isBlocked(row: { asset_type: string }, err: unknown): boolean {
  if (!isText(row) || !(err instanceof ForbiddenException)) return false;
  return (err.getResponse() as { error?: unknown }).error === 'BLOCKED';
}

/** The client has left this coach, or there is a block: nothing is sent, no second try, and the coach hears nothing. */
export function nobodyToSendTo(row: { asset_type: string }, err: unknown): boolean {
  if (!isText(row)) return false;
  const left = err instanceof SubCoachOutOfScopeError || err instanceof NotFoundException;
  return left || isBlocked(row, err);
}
