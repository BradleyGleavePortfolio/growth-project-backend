/**
 * STRIPE-READY-BE (owner list item 23, #ALM-E130; b#1298 review C8 / LS C2):
 * renewal nudges never reach clients of a coach whose Stripe account cannot
 * take charges, and start again once the coach is ready.
 *
 * H1-H3  the sweep's step notification (Day 0, 1, 7) goes out for a ready coach
 *        (H1) and is held while the coach is not ready (H2: no account, charges
 *        off, payouts off, details missing, a Stripe hold, disconnected); nothing
 *        is claimed for a step due today, and the hold never stops the sequence
 *        (H3). There is no H4.
 * H5     the coach becomes ready again later the same day: the held step goes out.
 * H6     a step whose day passed while the coach was not ready is never sent late.
 * H7     the push worker's send-time check drops a queued renewal push once the
 *        coach is not ready, and keeps it when the coach is ready.
 * H8     (STRIPE-RENEWAL-HOLD-BE) while the coach is not ready, a step whose day
 *        passed is still claimed without a send, so the sequence moves on and
 *        ends after Day 7 instead of waiting at the front of the sweep forever.
 */
import type { PlanRenewal } from '@prisma/client';
import { PlanRenewalService } from '../src/checkout/plan-renewal/plan-renewal.service';
import { planRenewalPushStillDue } from '../src/checkout/plan-renewal/plan-renewal.state';
import type { NotificationsService } from '../src/notifications/notifications.service';
import { stub } from './utils/trial-fakes';

jest.mock('../src/notifications/recipient-timezone', () => ({
  ...jest.requireActual('../src/notifications/recipient-timezone'),
  resolveRecipientTimeZone: jest.fn(async () => 'America/New_York'),
}));

const DAY = 24 * 60 * 60 * 1000;
const NY_AFTERNOON = new Date('2026-06-02T18:00:00Z'); // 14:00 in New York: outside quiet hours
const READY = {
  charges_enabled: true,
  payouts_enabled: true,
  details_submitted: true,
  disabled_reason: null as string | null,
  deauthorized_at: null as Date | null,
};

type Account = typeof READY | null;

function world(account: Account) {
  const state = { account };
  const claims: unknown[] = [];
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
        where.id === 'c1'
          ? {
              role: 'student',
              coach_id: 'k1',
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
      findUnique: jest.fn(async ({ where }: { where: { coach_user_id?: string } }) =>
        where.coach_user_id === 'k1' && state.account
          ? { coach_user_id: 'k1', stripe_account_id: 'acct_test_k1', ...state.account }
          : null,
      ),
    },
    planRenewal: {
      updateMany: jest.fn(async () => ({ count: 0 })),
      findFirst: jest.fn(async () => ({
        id: 'r1',
        client_user_id: 'c1',
        coach_user_id: 'k1',
        status: 'active',
        pushed_step: -1,
        popup_acked_step: -1,
        ended_at: new Date(NY_AFTERNOON.getTime() - 2 * 60 * 60 * 1000),
      })),
    },
    $transaction: jest.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  const sendPush = jest.fn(async () => null);
  const service = new PlanRenewalService(
    stub<ConstructorParameters<typeof PlanRenewalService>[0]>(prisma),
    stub<NotificationsService>({ sendPush }),
  );
  return { state, prisma, service, sendPush, claims };
}

const row = (daysAgo: number, pushedStep: number) =>
  stub<PlanRenewal>({
    id: 'r1',
    client_user_id: 'c1',
    coach_user_id: 'k1',
    status: 'active',
    pushed_step: pushedStep,
    ended_at: new Date(NY_AFTERNOON.getTime() - daysAgo * DAY - 2 * 60 * 60 * 1000), // 12:00 New York
  });

const withRenewalOn = async (fn: () => Promise<void>) => {
  const before = process.env.FEATURE_PLAN_RENEWAL;
  process.env.FEATURE_PLAN_RENEWAL = 'true';
  try {
    await fn();
  } finally {
    if (before === undefined) delete process.env.FEATURE_PLAN_RENEWAL;
    else process.env.FEATURE_PLAN_RENEWAL = before;
  }
};

describe('STRIPE-READY-BE renewal nudges wait for a coach who can take payments', () => {
  it('H1 a ready coach: the Day 0 notification goes out (control)', async () => {
    const w = world(READY);
    expect(await w.service['advance'](row(0, -1), NY_AFTERNOON)).toBe('pushed');
    expect(w.sendPush).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['no Stripe account', null],
    ['charges off', { ...READY, charges_enabled: false }],
    ['payouts off', { ...READY, payouts_enabled: false }],
    ['details not sent', { ...READY, details_submitted: false }],
    ['a Stripe hold', { ...READY, disabled_reason: 'requirements.past_due' }],
    ['disconnected from TGP', { ...READY, deauthorized_at: new Date('2026-05-01T00:00:00Z') }],
  ])('H2 %s: Day 0, 1 and 7 send nothing and claim nothing', async (_n, account) => {
    for (const [day, pushed] of [
      [0, -1],
      [1, 0],
      [7, 1],
    ] as const) {
      const w = world(account as Account);
      expect(await w.service['advance'](row(day, pushed), NY_AFTERNOON)).toBe('idle');
      expect(w.sendPush).not.toHaveBeenCalled();
      expect(w.claims).toEqual([]);
    }
  });

  it('H3 the hold never stops the sequence (the coach can still become ready)', async () => {
    const w = world(null);
    await w.service['advance'](row(1, 0), NY_AFTERNOON);
    expect(w.prisma.planRenewal.updateMany).not.toHaveBeenCalled();
  });

  it('H5 the coach becomes ready later the same day: the held step goes out then, once', async () => {
    const w = world({ ...READY, charges_enabled: false });
    expect(await w.service['advance'](row(1, 0), NY_AFTERNOON)).toBe('idle');
    expect(w.sendPush).not.toHaveBeenCalled();
    w.state.account = READY;
    expect(
      await w.service['advance'](row(1, 0), new Date(NY_AFTERNOON.getTime() + 60 * 60 * 1000)),
    ).toBe('pushed');
    expect(w.sendPush).toHaveBeenCalledTimes(1);
    expect(w.sendPush.mock.calls[0]).toEqual([
      expect.objectContaining({ dedupe_key: 'plan_renewal:r1:1' }),
      expect.anything(),
    ]);
  });

  it('H6 ready again on Day 3: the Day 1 step that passed is claimed without a send (never late); Day 7 goes out', async () => {
    const w = world(READY);
    expect(await w.service['advance'](row(3, 0), NY_AFTERNOON)).toBe('idle');
    expect(w.sendPush).not.toHaveBeenCalled();
    expect(await w.service['advance'](row(7, 1), NY_AFTERNOON)).toBe('pushed');
    expect(w.sendPush.mock.calls[0]).toEqual([
      expect.objectContaining({ dedupe_key: 'plan_renewal:r1:7' }),
      expect.anything(),
    ]);
  });

  it('H7 the push worker drops a queued renewal push once the coach is not ready; keeps it when ready', async () => {
    await withRenewalOn(async () => {
      const w = world(READY);
      expect(await planRenewalPushStillDue(w.prisma as never, 'c1')).toBe(true);
      w.state.account = { ...READY, payouts_enabled: false };
      expect(await planRenewalPushStillDue(w.prisma as never, 'c1')).toBe(false);
      w.state.account = null;
      expect(await planRenewalPushStillDue(w.prisma as never, 'c1')).toBe(false);
    });
  });

  it('H8 not ready: a step whose day passed is claimed without a send, and Day 7 still ends the sequence', async () => {
    const w = world(null);
    expect(await w.service['advance'](row(2, 0), NY_AFTERNOON)).toBe('idle');
    expect(await w.service['advance'](row(8, 1), NY_AFTERNOON)).toBe('idle');
    expect(w.sendPush).not.toHaveBeenCalled();
    expect(w.claims).toEqual([
      expect.objectContaining({ data: { pushed_step: 1 } }),
      expect.objectContaining({ data: { pushed_step: 7, status: 'done' } }),
    ]);
  });
});
