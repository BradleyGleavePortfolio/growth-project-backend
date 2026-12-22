/**
 * STRIPE-RENEWAL-REFRESH-BE (owner list item 23, #ALM-E130; b#1303 LO C1 and LS C2,
 * LS C1, LO N3): before the renewal sweep holds a nudge because the coach's SAVED
 * Connect row is not ready for sale, it re-reads that row from Stripe once, the way
 * every buy path does (readinessRow -> ConnectService.refreshNotReady, 60 s cooldown
 * per account, any failure keeps the saved row).
 *
 * R1  saved not ready, Stripe now ready: the step due today is claimed and sent once
 *     in that sweep, with the push exactly as at main.
 * R2  saved not ready and still not ready after the re-read: held, unclaimed, no push.
 * R3  saved ready: no re-read (no Stripe read for a ready coach); sent as at main.
 * R4  no Connect row: held, and no re-read.
 * R5  the re-read fails (the saved row comes back): held, and nothing throws.
 * R6  (LS C1) the saved-row read rejects: the sweep claims and sends nothing, and the
 *     push worker's check rejects (never true). PushDeliveryService.stillOwed turns
 *     that rejection into 'unread' (push-delivery.service.ts, the catch around
 *     planRenewalPushStillDue) and asks again SOURCE_RECHECK_MS (60 s) later.
 * R7  (LO N3) the sweep result and its plan_renewal.sweep_completed log line count
 *     the steps held because the coach is not ready.
 * R8  two due rows for clients of one not-ready coach in one sweep: one Stripe
 *     account read (the real ConnectService and its 60 s cooldown); when Stripe says
 *     ready, the fresh row is saved, so the push worker's saved-row check agrees.
 * R9  (wiring) the app hands the sweep the real ConnectService: PlanRenewalModule
 *     imports ConnectModule and ConnectService is the service's third argument
 *     (without them the optional argument would be empty and nothing re-read).
 */
import { Logger } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import type { ConnectAccount, PlanRenewal } from '@prisma/client';
import { PlanRenewalModule } from '../src/checkout/plan-renewal/plan-renewal.module';
import { PlanRenewalService } from '../src/checkout/plan-renewal/plan-renewal.service';
import { planRenewalPushStillDue } from '../src/checkout/plan-renewal/plan-renewal.state';
import { ConnectModule } from '../src/connect/connect.module';
import { ConnectService } from '../src/connect/connect.service';
import {
  StripeConnectApiError,
  type StripeConnectApiService,
} from '../src/connect/stripe-connect-api.service';
import type { NotificationsService } from '../src/notifications/notifications.service';
import type { PrismaService } from '../src/prisma.service';
import { stub } from './utils/trial-fakes';

jest.mock('../src/notifications/recipient-timezone', () => ({
  ...jest.requireActual('../src/notifications/recipient-timezone'),
  resolveRecipientTimeZone: jest.fn(async () => 'America/New_York'),
}));

const DAY = 24 * 60 * 60 * 1000;
const NY_AFTERNOON = new Date('2026-06-02T18:00:00Z'); // 14:00 in New York: outside quiet hours
const COACH = 'k1';
const ACCOUNT_ID = 'acct_test_k1';
const READY = {
  charges_enabled: true,
  payouts_enabled: true,
  details_submitted: true,
  disabled_reason: null as string | null,
  deauthorized_at: null as Date | null,
};
const NOT_READY = { ...READY, charges_enabled: false };

type Fields = Record<string, unknown>;

/** A due renewal row whose plan ended at 12:00 New York, `daysAgo` local days before NY_AFTERNOON. */
const row = (daysAgo: number, pushedStep: number, id = 'r1', client = 'c1') =>
  stub<PlanRenewal>({
    id,
    client_user_id: client,
    coach_user_id: COACH,
    status: 'active',
    pushed_step: pushedStep,
    popup_acked_step: -1,
    ended_at: new Date(NY_AFTERNOON.getTime() - daysAgo * DAY - 2 * 60 * 60 * 1000),
  });

/** The push main sends for a step, byte for byte (words, deep link, dedupe key, offer context). */
const mainPush = (step: number, id = 'r1', client = 'c1') => ({
  user_id: client,
  kind: 'plan_renewal',
  body: 'Your plan has ended.',
  deep_link: 'tgp://home',
  dedupe_key: `plan_renewal:${id}:${step}`,
  ...(step > 0 ? { context: { renewalOffer: true } } : {}),
});

function world(saved: Fields | null, rows: PlanRenewal[] = []) {
  const state = { account: saved, readFails: false };
  const claims: unknown[] = [];
  const clients = new Set(rows.map((r) => r.client_user_id).concat('c1'));
  const connectRow = () =>
    state.account
      ? { coach_user_id: COACH, stripe_account_id: ACCOUNT_ID, ...state.account }
      : null;
  const tx = {
    planRenewal: {
      updateMany: jest.fn(async (a: unknown) => {
        claims.push(a);
        return { count: 1 };
      }),
    },
  };
  const prisma = {
    user: {
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) =>
        clients.has(where.id)
          ? {
              role: 'student',
              coach_id: COACH,
              archived_at: null,
              deleted_at: null,
              deletion_scheduled_at: null,
            }
          : { name: 'Kim Coach', role: 'coach' },
      ),
      findFirst: jest.fn(async () => null),
    },
    clientPurchase: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0) },
    dunningState: { count: jest.fn(async () => 0) },
    connectAccount: {
      findUnique: jest.fn(
        async ({ where }: { where: { coach_user_id?: string; stripe_account_id?: string } }) => {
          if (state.readFails) throw new Error('connect read failed');
          return where.coach_user_id === COACH || where.stripe_account_id === ACCOUNT_ID
            ? connectRow()
            : null;
        },
      ),
      // ConnectService.writeMirror: the fresh Stripe answer becomes the saved row.
      update: jest.fn(async ({ data }: { data: Fields }) => {
        state.account = { ...state.account, ...data };
        return connectRow();
      }),
    },
    planRenewal: {
      findMany: jest.fn(async () => rows),
      updateMany: jest.fn(async () => ({ count: 0 })),
      findFirst: jest.fn(
        async ({ where }: { where: { client_user_id: string } }) =>
          rows.find((r) => r.client_user_id === where.client_user_id) ?? row(0, -1),
      ),
    },
    $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  const sendPush = jest.fn(async (..._args: unknown[]) => null);
  // Built through stub so this file also compiles against main's two-argument constructor
  // (the tests commit runs there, red before the fix).
  const Service = stub<new (...args: unknown[]) => PlanRenewalService>(PlanRenewalService);
  const build = (connect?: ConnectService) =>
    new Service(stub<PrismaService>(prisma), stub<NotificationsService>({ sendPush }), connect);
  return { state, prisma, tx, claims, sendPush, build };
}

/** A ConnectService stand-in whose refreshNotReady answers `fresh` (or the saved row, as on any failure). */
function refreshTo(fresh: Fields | 'saved') {
  const refreshNotReady = jest.fn(async (saved: ConnectAccount) =>
    fresh === 'saved' ? saved : stub<ConnectAccount>({ ...saved, ...fresh }),
  );
  return { refreshNotReady, connect: stub<ConnectService>({ refreshNotReady }) };
}

/** The real ConnectService with Stripe's account read stubbed. */
function realConnect(w: ReturnType<typeof world>, answer: () => Promise<Fields>) {
  const retrieveAccount = jest.fn(async (id: string) => ({ id, ...(await answer()) }));
  const connect = new ConnectService(
    stub<PrismaService>(w.prisma),
    stub<StripeConnectApiService>({ retrieveAccount }),
  );
  return { retrieveAccount, connect };
}

const stripeSays = (fields: typeof READY) => ({
  country: 'US',
  default_currency: 'usd',
  charges_enabled: fields.charges_enabled,
  payouts_enabled: fields.payouts_enabled,
  details_submitted: fields.details_submitted,
  requirements: null,
});

let renewalFlag: string | undefined;
beforeEach(() => {
  renewalFlag = process.env.FEATURE_PLAN_RENEWAL;
  process.env.FEATURE_PLAN_RENEWAL = 'true';
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  if (renewalFlag === undefined) delete process.env.FEATURE_PLAN_RENEWAL;
  else process.env.FEATURE_PLAN_RENEWAL = renewalFlag;
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe('STRIPE-RENEWAL-REFRESH-BE the renewal sweep re-reads a not-ready coach from Stripe before it holds', () => {
  it.each([
    ['Day 0, the notice', 0, -1],
    ['Day 1, an offer', 1, 0],
    ['Day 7, the last offer', 7, 1],
  ])(
    'R1 saved not ready, Stripe now ready: %s is claimed and sent once in that sweep, as at main',
    async (_n, day, pushed) => {
      const w = world(NOT_READY, [row(day, pushed)]);
      const r = refreshTo(READY);
      const out = await w.build(r.connect).runSweep(NY_AFTERNOON);
      expect(out).toMatchObject({ opened: 0, pushed: 1, stopped: 0 });
      expect(r.refreshNotReady).toHaveBeenCalledTimes(1);
      expect(r.refreshNotReady.mock.calls[0][0]).toMatchObject({
        coach_user_id: COACH,
        stripe_account_id: ACCOUNT_ID,
        charges_enabled: false,
      });
      expect(w.claims).toEqual([
        {
          where: { id: 'r1', status: 'active', pushed_step: { lt: day } },
          data: day === 7 ? { pushed_step: 7, status: 'done' } : { pushed_step: day },
        },
      ]);
      expect(w.sendPush).toHaveBeenCalledTimes(1);
      expect(w.sendPush.mock.calls[0][0]).toStrictEqual(mainPush(day));
      expect(w.sendPush.mock.calls[0][1]).toBe(w.tx);
    },
  );

  it('R2 saved not ready and still not ready after the re-read: held, unclaimed, no push', async () => {
    const w = world(NOT_READY);
    const r = refreshTo({ payouts_enabled: false });
    expect(await w.build(r.connect)['advance'](row(1, 0), NY_AFTERNOON)).toBe('idle');
    expect(w.claims).toEqual([]);
    expect(w.sendPush).not.toHaveBeenCalled();
    expect(r.refreshNotReady.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('R3 saved ready: no re-read (no Stripe read for a ready coach), and the send is as at main', async () => {
    const w = world(READY);
    const r = refreshTo(NOT_READY);
    expect(await w.build(r.connect)['advance'](row(1, 0), NY_AFTERNOON)).toBe('pushed');
    expect(r.refreshNotReady).not.toHaveBeenCalled();
    expect(w.sendPush).toHaveBeenCalledTimes(1);
    expect(w.sendPush.mock.calls[0][0]).toStrictEqual(mainPush(1));
  });

  it('R4 no Connect row: held, and no re-read', async () => {
    const w = world(null);
    const r = refreshTo(READY);
    expect(await w.build(r.connect)['advance'](row(1, 0), NY_AFTERNOON)).toBe('idle');
    expect(r.refreshNotReady).not.toHaveBeenCalled();
    expect(w.claims).toEqual([]);
    expect(w.sendPush).not.toHaveBeenCalled();
  });

  it('R5 the re-read fails (the saved row comes back): held, and nothing throws', async () => {
    const w = world(NOT_READY);
    const r = refreshTo('saved');
    expect(await w.build(r.connect)['advance'](row(1, 0), NY_AFTERNOON)).toBe('idle');
    expect(r.refreshNotReady.mock.calls.length).toBeLessThanOrEqual(1);
    expect(w.claims).toEqual([]);
    expect(w.sendPush).not.toHaveBeenCalled();
  });

  it.each([
    ['Stripe refuses the read', () => new StripeConnectApiError('refused', 500, null, null)],
    ['the read fails outright', () => new Error('socket hang up')],
  ])('R5 the real ConnectService when %s: held, and nothing throws', async (_n, failure) => {
    const w = world(NOT_READY);
    const s = realConnect(w, () => Promise.reject(failure()));
    await expect(w.build(s.connect)['advance'](row(1, 0), NY_AFTERNOON)).resolves.toBe('idle');
    expect(s.retrieveAccount.mock.calls.length).toBeLessThanOrEqual(1);
    expect(w.prisma.connectAccount.update).not.toHaveBeenCalled();
    expect(w.claims).toEqual([]);
    expect(w.sendPush).not.toHaveBeenCalled();
  });

  it('R6 (LS C1) the saved-row read rejects: the sweep claims and sends nothing; the push worker check rejects, never true', async () => {
    const w = world(READY, [row(1, 0)]);
    const r = refreshTo(READY);
    w.state.readFails = true;
    await expect(w.build(r.connect).runSweep(NY_AFTERNOON)).rejects.toThrow('connect read failed');
    expect(w.claims).toEqual([]);
    expect(w.sendPush).not.toHaveBeenCalled();
    expect(r.refreshNotReady).not.toHaveBeenCalled();
    // Send time: a rejection, which PushDeliveryService.stillOwed answers with 'unread' (wait 60 s, ask again).
    await expect(planRenewalPushStillDue(w.prisma as never, 'c1')).rejects.toThrow(
      'connect read failed',
    );
  });

  it('R7 (LO N3) the sweep result and its plan_renewal.sweep_completed log line count the held steps', async () => {
    const w = world(NOT_READY, [
      row(1, 0, 'r1', 'c1'),
      row(7, 1, 'r2', 'c2'),
      row(3, 0, 'r3', 'c3'),
    ]);
    const r = refreshTo('saved');
    const service = w.build(r.connect);
    // r1 (Day 1) and r2 (Day 7) are due today and held; r3's Day 1 step passed: claimed without a send, not held.
    expect(await service.runSweep(NY_AFTERNOON)).toEqual({
      opened: 0,
      pushed: 0,
      stopped: 0,
      held: 2,
    });
    jest.useFakeTimers({
      now: NY_AFTERNOON,
      doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'],
    });
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    await service.handleCron();
    const lines = log.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes('plan_renewal.sweep_completed'));
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { event: 'plan_renewal.sweep_completed', opened: 0, pushed: 0, stopped: 0, held: 2 },
    ]);
    expect(w.sendPush).not.toHaveBeenCalled();
  });

  it.each([
    ['still not ready', NOT_READY, 0],
    ['now ready', READY, 2],
  ])(
    'R8 two due rows of one coach whose saved row is not ready, Stripe %s: one Stripe account read in the sweep',
    async (_n, stripe, pushes) => {
      const w = world(NOT_READY, [row(1, 0, 'r1', 'c1'), row(1, 0, 'r2', 'c2')]);
      const s = realConnect(w, async () => stripeSays(stripe));
      const out = await w.build(s.connect).runSweep(NY_AFTERNOON);
      expect(s.retrieveAccount).toHaveBeenCalledTimes(1);
      expect(s.retrieveAccount).toHaveBeenCalledWith(ACCOUNT_ID);
      expect(out).toMatchObject({ pushed: pushes });
      expect(w.sendPush.mock.calls.map(([push]) => push)).toStrictEqual(
        pushes ? [mainPush(1, 'r1', 'c1'), mainPush(1, 'r2', 'c2')] : [],
      );
      // The fresh row was saved (the webhook's write), so the push worker's saved-row check agrees, with no
      // Stripe read at send time.
      expect(w.prisma.connectAccount.update).toHaveBeenCalledTimes(1);
      expect(await planRenewalPushStillDue(w.prisma as never, 'c1')).toBe(pushes > 0);
      expect(s.retrieveAccount).toHaveBeenCalledTimes(1);
    },
  );

  it('R9 (wiring) the app hands the sweep the real ConnectService', () => {
    expect(Reflect.getMetadata(MODULE_METADATA.IMPORTS, PlanRenewalModule)).toContain(
      ConnectModule,
    );
    const params: unknown[] = Reflect.getMetadata('design:paramtypes', PlanRenewalService) ?? [];
    expect(params[2]).toBe(ConnectService);
  });
});

// MONEY-FOLLOWUP-BE (LS-1306-1 C1): a step quiet hours push past its day is claimed without a send
// (as at main) and is neither re-read from Stripe nor counted as held. Every case above runs at
// 14:00 New York; this one runs inside quiet hours.
describe('MONEY-FOLLOWUP-BE the renewal sweep inside quiet hours', () => {
  const NY_LATE = new Date('2026-06-03T02:00:00Z'); // 22:00 in New York on Day 1: quiet hours

  it.each([
    ['Stripe would say ready', READY],
    ['Stripe would still say not ready', 'saved' as const],
  ])(
    'F4 a Day 1 step at 22:00 New York, saved row not ready, %s: no re-read, nothing held, one claim, no push',
    async (_n, fresh) => {
      // row(1, 0): the plan ended at 12:00 New York on June 1, Day 0 already sent.
      const w = world(NOT_READY, [row(1, 0)]);
      const r = refreshTo(fresh);
      expect(await w.build(r.connect).runSweep(NY_LATE)).toEqual({
        opened: 0,
        pushed: 0,
        stopped: 0,
        held: 0,
      });
      expect(r.refreshNotReady).not.toHaveBeenCalled();
      expect(w.claims).toEqual([
        { where: { id: 'r1', status: 'active', pushed_step: { lt: 1 } }, data: { pushed_step: 1 } },
      ]);
      expect(w.sendPush).not.toHaveBeenCalled();
    },
  );
});
