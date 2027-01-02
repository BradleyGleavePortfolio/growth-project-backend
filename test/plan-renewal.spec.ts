/**
 * RENEWAL-BE: the plan-renewal cadence (owner #RENEWAL-PUSH, OPERATOR RULING
 * 6327651587: Day 0, 1 and 7, local days), the plan-end rule, the
 * push wiring (kind, lock-screen line, no buttons, the client's switch)
 * and the flag gate. The database behaviour (who gets a sequence, the latest
 * plan only, each step's push once, the stop rules, row security) is
 * test/rls/plan-renewal-rls.spec.ts.
 */
import { NotFoundException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CheckoutController } from '../src/checkout/checkout.controller';
import type { CheckoutService } from '../src/checkout/checkout.service';
import {
  houseCoachUserId,
  isPlanRenewalEnabled,
  PLAN_RENEWAL_BANNER_DAYS,
  PLAN_RENEWAL_LAST_DAY,
  PLAN_RENEWAL_STEP_DAYS,
  planRenewalDay,
} from '../src/checkout/plan-renewal/plan-renewal.cadence';
import {
  PlanRenewalAckDto,
  PlanRenewalController,
} from '../src/checkout/plan-renewal/plan-renewal.controller';
import { PlanRenewalService } from '../src/checkout/plan-renewal/plan-renewal.service';
import {
  NO_RENEWAL,
  planEndedAt,
  planRenewalHouseCoach,
} from '../src/checkout/plan-renewal/plan-renewal.state';
import { ENV_RULES } from '../src/common/env-validation';
import { NotificationKind } from '../src/notifications/notification-kind';
import { lockScreenCopy } from '../src/notifications/push/lock-screen-copy';
import { quietHoursFor } from '../src/notifications/push/push-quiet-hours';
import {
  notificationPrefsPrefix,
  pushAllowedByPreferences,
} from '../src/notifications/push/push-preferences';
import { pushTapData, type NotificationsService } from '../src/notifications/notifications.service';
import type { PrismaService } from '../src/prisma.service';
import type { AuthedRequest } from '../src/auth/auth-request';
import { stub } from './utils/trial-fakes';

const req = (id: string) => stub<AuthedRequest>({ user: { id, role: 'student' } });
const withFlag = async (value: string | undefined, fn: () => Promise<void> | void) => {
  const before = process.env.FEATURE_PLAN_RENEWAL;
  if (value === undefined) delete process.env.FEATURE_PLAN_RENEWAL;
  else process.env.FEATURE_PLAN_RENEWAL = value;
  try {
    await fn();
  } finally {
    if (before === undefined) delete process.env.FEATURE_PLAN_RENEWAL;
    else process.env.FEATURE_PLAN_RENEWAL = before;
  }
};

describe('RENEWAL-BE cadence (owner #RENEWAL-PUSH)', () => {
  it('Day 0, Day 1 and Day 7: a notification and a pop-up each; the Home banner for 30 days', () => {
    expect([PLAN_RENEWAL_STEP_DAYS, PLAN_RENEWAL_LAST_DAY, PLAN_RENEWAL_BANNER_DAYS]).toEqual([
      [0, 1, 7],
      7,
      30,
    ]);
  });

  it("days are the client's local calendar days: Day 0 is the day the plan ends there", () => {
    const ended = new Date('2026-10-21T06:30:00Z'); // 23:30 on Oct 20 in Los Angeles, 15:30 on Oct 21 in Tokyo
    const la = 'America/Los_Angeles';
    expect(planRenewalDay(ended, new Date('2026-10-21T06:45:00Z'), la)).toBe(0);
    expect(planRenewalDay(ended, new Date('2026-10-21T07:05:00Z'), la)).toBe(1); // 00:05 Oct 21 there: Day 1
    expect(planRenewalDay(ended, new Date('2026-10-28T07:05:00Z'), la)).toBe(8);
    expect(planRenewalDay(ended, new Date('2026-10-27T08:00:00Z'), la)).toBe(7);
    expect(planRenewalDay(ended, new Date('2026-10-21T14:00:00Z'), 'Asia/Tokyo')).toBe(0); // 23:00 Oct 21 there
    // No usable zone known: UTC days.
    expect(planRenewalDay(ended, new Date('2026-10-21T23:59:00Z'), null)).toBe(0);
    expect(planRenewalDay(ended, new Date('2026-10-22T00:01:00Z'), null)).toBe(1);
  });

  it('the flag is on only for "true"; HOUSE_COACH_USER_ID unset or blank offers no house coach', () => {
    expect(
      ['true', 'TRUE', 'false', '1', ''].map((v) =>
        isPlanRenewalEnabled({ FEATURE_PLAN_RENEWAL: v }),
      ),
    ).toEqual([true, true, false, false, false]);
    expect(isPlanRenewalEnabled({})).toBe(false);
    const id = '6f1c2b3a-0d4e-4f5a-8b6c-7d8e9f0a1b2c';
    expect([
      houseCoachUserId({}),
      houseCoachUserId({ HOUSE_COACH_USER_ID: '  ' }),
      houseCoachUserId({ HOUSE_COACH_USER_ID: id }),
    ]).toEqual([null, null, id]);
    const rule = ENV_RULES.find((r) => r.name === 'HOUSE_COACH_USER_ID');
    // An inventory rule adds no validator (no boot change); an id that is not a live coach offers nothing.
    expect([rule?.tier, rule?.values, rule?.validate]).toEqual(['optional', undefined, undefined]);
  });
});

describe('FX-860 the house coach full name (owner W-168-HC)', () => {
  const HOUSE = '6f1c2b3a-0d4e-4f5a-8b6c-7d8e9f0a1b2c';
  const house = async (row: { name: string } | null, clientCoachId = 'k') => {
    const findFirst = jest.fn(async () => row);
    const before = process.env.HOUSE_COACH_USER_ID;
    process.env.HOUSE_COACH_USER_ID = HOUSE;
    try {
      return {
        view: await planRenewalHouseCoach(
          stub<PrismaService>({ user: { findFirst } }),
          clientCoachId,
        ),
        findFirst,
      };
    } finally {
      if (before === undefined) delete process.env.HOUSE_COACH_USER_ID;
      else process.env.HOUSE_COACH_USER_ID = before;
    }
  };

  it('adds full_name next to first_name, spaces tidied; a one-word name is its own full name', async () => {
    expect((await house({ name: '  Bradley   Gleave ' })).view).toEqual({
      id: HOUSE,
      first_name: 'Bradley',
      full_name: 'Bradley Gleave',
    });
    expect((await house({ name: 'Bradley' })).view).toEqual({
      id: HOUSE,
      first_name: 'Bradley',
      full_name: 'Bradley',
    });
    expect((await house({ name: '   ' })).view).toEqual({
      id: HOUSE,
      first_name: null,
      full_name: null,
    });
    expect((await house({ name: `A ${'b'.repeat(200)}` })).view?.full_name).toHaveLength(120);
  });

  it("reads only a live coach, and never for the house coach's own client", async () => {
    const live = await house({ name: 'Bradley Gleave' });
    expect(live.findFirst).toHaveBeenCalledWith({
      where: { id: HOUSE, role: { in: ['coach', 'owner'] }, deleted_at: null },
      select: { name: true },
    });
    expect((await house(null)).view).toBeNull();
    const own = await house({ name: 'Bradley Gleave' }, HOUSE);
    expect([own.view, own.findFirst.mock.calls.length]).toEqual([null, 0]);
  });
});

describe('RENEWAL-BE plan-end rule (LS B2: never read off the clock)', () => {
  const at = (iso: string | null) => (iso ? new Date(iso) : null);
  const p = (
    billing_type: string,
    access: string | null,
    canceled: string | null,
    periodEnd: string | null,
    atPeriodEnd = false,
  ) => ({
    billing_type,
    access_expires_at: at(access),
    canceled_at: at(canceled),
    current_period_end: at(periodEnd),
    cancel_at_period_end: atPeriodEnd,
  });

  it('a package ends on its last day; a subscription cancelled at period end ends at the period end', () => {
    expect(planEndedAt(p('one_time', '2026-10-20T09:00:00Z', null, null))).toEqual(
      at('2026-10-20T09:00:00Z'),
    );
    expect(
      planEndedAt(p('recurring', null, '2026-10-01T10:00:00Z', '2026-10-19T10:00:00Z', true)),
    ).toEqual(at('2026-10-19T10:00:00Z'));
  });

  it('a subscription cancelled at once keeps the cancel as its end, whatever its old period end was', () => {
    // Cancelled at once on Oct 1 with an unused period to Oct 20: the end is Oct 1, before and after Oct 20.
    expect(
      planEndedAt(p('recurring', null, '2026-10-01T08:00:00Z', '2026-10-20T08:00:00Z')),
    ).toEqual(at('2026-10-01T08:00:00Z'));
    expect(
      planEndedAt(p('recurring', null, '2026-10-20T08:00:00Z', '2026-11-05T08:00:00Z')),
    ).toEqual(at('2026-10-20T08:00:00Z'));
    expect(planEndedAt(p('recurring', null, null, '2026-11-05T08:00:00Z'))).toBeNull(); // still running
  });
});

describe('RENEWAL-BE app notifications', () => {
  it('kind plan_renewal: fixed lock-screen line (no names), tap opens Home, which opens the renewal page', () => {
    expect(NotificationKind.PLAN_RENEWAL).toBe('plan_renewal');
    expect(
      lockScreenCopy(NotificationKind.PLAN_RENEWAL, 'Sam Coach wrote something private', null),
    ).toEqual({
      title: 'Your plan',
      body: 'Your plan has ended. Open the app to see your options.',
    });
    expect(pushTapData(NotificationKind.PLAN_RENEWAL, 'tgp://home', undefined)).toEqual({
      actionScreen: 'NotificationCenter',
      deepLink: 'tgp://home',
    });
  });

  it('a renewal push due at 23:00 New York waits for 08:00 there (its own schedule); it is never urgent', () => {
    const late = new Date('2026-10-22T03:00:00Z'); // 23:00 EDT
    expect(
      quietHoursFor({
        kind: NotificationKind.PLAN_RENEWAL,
        timeZone: 'America/New_York',
        picked: null,
        now: late,
      }),
    ).toEqual({
      deliverAt: new Date('2026-10-22T12:00:00Z'),
      deferred: true,
      reason: 'daytime',
    });
    expect(
      quietHoursFor({
        kind: NotificationKind.PLAN_RENEWAL,
        timeZone: 'Asia/Tokyo',
        picked: null,
        now: late,
      }).deferred,
    ).toBe(false);
  });

  it('the client\'s "plan renewal reminders" switch (default on) stops it; Mute all does not (money, MUTE-PAY)', () => {
    expect(notificationPrefsPrefix(NotificationKind.PLAN_RENEWAL)).toBe('plan_renewal');
    expect(
      pushAllowedByPreferences({ plan_renewal_push: true }, NotificationKind.PLAN_RENEWAL),
    ).toBe(true);
    expect(pushAllowedByPreferences({}, NotificationKind.PLAN_RENEWAL)).toBe(true);
    expect(
      pushAllowedByPreferences({ plan_renewal_push: false }, NotificationKind.PLAN_RENEWAL),
    ).toBe(false);
    expect(
      pushAllowedByPreferences(
        { plan_renewal_push: true, muted: true },
        NotificationKind.PLAN_RENEWAL,
      ),
    ).toBe(true);
    expect(
      pushAllowedByPreferences(
        { plan_renewal_push: false, muted: true },
        NotificationKind.PLAN_RENEWAL,
      ),
    ).toBe(false);
    // STORE-B2: that rule is the Day 0 notice's. The Day 1 and Day 7 offers need the person's yes and Mute all
    // stops them (test/store-b2-renewal-offer-consent.spec.ts).
    expect(
      pushAllowedByPreferences({ plan_renewal_push: true }, NotificationKind.PLAN_RENEWAL, {
        renewalOffer: true,
      }),
    ).toBe(false);
    // Turning renewal reminders off leaves every other kind alone.
    expect(
      pushAllowedByPreferences({ plan_renewal_push: false }, NotificationKind.MESSAGE_RECEIVED),
    ).toBe(true);
  });
});

describe('RENEWAL-BE route and the flag', () => {
  const service = { ackPopup: jest.fn(async () => ({ renewal: NO_RENEWAL })) };
  const routes = new PlanRenewalController(stub<PlanRenewalService>(service));
  const revoked = { ...NO_RENEWAL, state: 'revoked', coach: { id: 'k', first_name: 'Sam' } };
  const checkout = {
    hasActiveEntitlement: jest.fn(async () => false),
    planRenewal: jest.fn(async () => revoked),
  };
  const entitlement = new CheckoutController(stub<CheckoutService>(checkout));
  beforeEach(() => jest.clearAllMocks());

  it('flag off: the ack is 404 PLAN_RENEWAL_OFF and the entitlement answer is exactly as before', async () => {
    await withFlag(undefined, async () => {
      let thrown: unknown;
      try {
        await routes.ack(req('c'), { step: 0 });
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(NotFoundException);
      expect((thrown as NotFoundException).getResponse()).toMatchObject({
        code: 'PLAN_RENEWAL_OFF',
      });
      expect(await entitlement.checkEntitlement(req('c'))).toEqual({
        active: false,
        entitlement_active: false,
      });
      expect([service.ackPopup, checkout.planRenewal].map((f) => f.mock.calls.length)).toEqual([
        0, 0,
      ]);
    });
  });

  it("flag on: the ack reaches the service with the caller's own id; the entitlement answer adds the renewal block", async () => {
    await withFlag('true', async () => {
      await routes.ack(req('c'), { step: 1 });
      expect(service.ackPopup).toHaveBeenCalledWith('c', 1);
      expect(await entitlement.checkEntitlement(req('c'), undefined, 'k')).toEqual({
        active: false,
        entitlement_active: false,
        renewal: revoked,
      });
      expect(checkout.planRenewal).toHaveBeenCalledWith('c', 'k');
    });
  });

  it('request shape: the ack step is an integer', async () => {
    const errors = async (plain: object) =>
      (await validate(plainToInstance(PlanRenewalAckDto, plain))).map((e) => e.property);
    expect([await errors({ step: 1 }), await errors({ step: '1' }), await errors({})]).toEqual([
      [],
      ['step'],
      ['step'],
    ]);
  });
});

describe('RENEWAL-BE opening a sequence on two machines at once (round 2 C1)', () => {
  it('a sweep that read before another machine opened the same end never stops that new row; older ends still stop', async () => {
    const now = new Date('2026-10-21T15:00:00Z');
    const end = new Date('2026-10-21T14:00:00Z');
    const pair = { client_user_id: 'c', coach_user_id: 'k' };
    const plan = {
      id: 'p2',
      ...pair,
      billing_type: 'one_time',
      status: 'paid',
      entitlement_active: true,
      access_expires_at: end,
      canceled_at: null,
      current_period_end: null,
      cancel_at_period_end: false,
    };
    // Machine A already opened p2's row; this machine's count ran before A committed (it saw none).
    const rows = [
      {
        id: 'old',
        purchase_id: 'p1',
        ...pair,
        status: 'active',
        ended_at: new Date('2026-10-14T14:00:00Z'),
      },
      { id: 'a', purchase_id: 'p2', ...pair, status: 'active', ended_at: end },
    ];
    const prisma = {
      user: {
        findUnique: async () => ({
          role: 'student',
          coach_id: 'k',
          archived_at: null,
          deleted_at: null,
          deletion_scheduled_at: null,
        }),
      },
      clientPurchase: { findMany: async () => [plan], count: async () => 0 },
      dunningState: { count: async () => 0 },
      planRenewal: {
        count: async () => 0,
        updateMany: async ({
          where,
          data,
        }: {
          where: { status: string; ended_at?: { lt: Date } };
          data: object;
        }) => {
          const hit = rows.filter(
            (r) => r.status === where.status && (!where.ended_at || r.ended_at < where.ended_at.lt),
          );
          hit.forEach((r) => Object.assign(r, data));
          return { count: hit.length };
        },
        createMany: async ({ data }: { data: { purchase_id: string }[] }) => ({
          count: data.filter((d) => !rows.some((r) => r.purchase_id === d.purchase_id)).length,
        }),
      },
      $transaction: (ops: Promise<unknown>[]) => Promise.all(ops),
    };
    const service = new PlanRenewalService(
      stub<PrismaService>(prisma),
      stub<NotificationsService>({}),
    );
    expect(await service['openEnded'](now)).toBe(0);
    expect(rows.map((r) => [r.id, r.status])).toEqual([
      ['old', 'stopped'],
      ['a', 'active'],
    ]);
  });
});
