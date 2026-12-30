// FLAG-PUSH-BE (#CABO-E20: a coach hears about it before any further interactions): the note a coach gets
// about a client flagged for extra care also goes to the coach's phone, at the moment it is written, once,
// and in words that say nothing about health. Here: the join by code or link and the paid join. The yes at
// sign-up is in onboarding.service.spec.ts and the web purchase in guest-eligibility.spec.ts.
import 'reflect-metadata';
import { Test } from '@nestjs/testing';
import { Logger } from '@nestjs/common';
import { AnalyticsService } from '../src/analytics/analytics.service';
import { AuditService } from '../src/audit/audit.service';
import { EmailService } from '../src/email/email.service';
import { InviteCodesModule } from '../src/invite-codes/invite-codes.module';
import { InviteCodesService } from '../src/invite-codes/invite-codes.service';
import { NotificationsModule } from '../src/notifications/notifications.module';
import { NotificationsService } from '../src/notifications/notifications.service';
import type { ExpoPushClient } from '../src/notifications/push/push-delivery.service';
import { OnboardingModule } from '../src/onboarding/onboarding.module';
import { OnboardingService } from '../src/onboarding/onboarding.service';
import { PurchaseFanoutService } from '../src/packages/purchase-fanout.service';
import { PrismaService } from '../src/prisma.service';
import {
  COACH_A,
  COACH_B,
  addUser,
  buildAttachDb,
  fakeAnalytics,
  fakeAudit,
  fakeEmail,
} from './support/attach-fixture';
import {
  type CoachPhone,
  NY_NIGHT,
  coachPhone,
  expectFlagNotice,
  settle,
} from './support/coach-phone';
import type { StatefulPrisma } from './support/stateful-prisma';
import { fakeOf } from './ai-egress/ai-egress.fakes';
import { whereMatches } from './utils/notification-where';

const DONE = new Date('2026-10-01T10:00:00.000Z');
const CLIENT = 'stu';

function flaggedClientDb(flagged = true): StatefulPrisma {
  const db = buildAttachDb();
  db.model('clientOnboardingIntake', [['id'], ['client_id']]);
  db.model('notification', [['id']]);
  db.model('purchaseFanout', [['id'], ['purchase_id']]);
  // The "told before" read filters on the note's JSON, which stateful-prisma does not model.
  db.notification.findMany = async ({ where, take }: any) =>
    db.state.notification.filter((n) => whereMatches(n, where)).slice(0, take);
  addUser(db, { id: CLIENT });
  db.state.clientOnboardingIntake.push({
    id: 'intake-1',
    client_id: CLIENT,
    completed_at: DONE,
    screening_flagged_at: flagged ? DONE : null,
  });
  return db;
}

const notes = (db: StatefulPrisma, coachId = COACH_A) =>
  db.state.notification.filter((n) => n.user_id === coachId);
const coachOf = (db: StatefulPrisma) => db.state.user.find((u) => u.id === CLIENT)?.coach_id;
/** The client leaves the coach (or the coach removes them), so they can join again. */
const leave = (db: StatefulPrisma) => {
  Object.assign(db.state.user.find((u) => u.id === CLIENT) ?? {}, { coach_id: null });
};

interface Way {
  /** One join of `coachId`; a new purchase each time, unless `purchase` names one again. */
  join(coachId?: string, purchase?: string): Promise<void>;
}

/** Through Nest, so a service that is not handed the notices fails here. */
async function byCode(db: StatefulPrisma, notifications: NotificationsService): Promise<Way> {
  const module = await Test.createTestingModule({
    providers: [
      InviteCodesService,
      { provide: PrismaService, useValue: db },
      { provide: AnalyticsService, useValue: fakeAnalytics() },
      { provide: EmailService, useValue: fakeEmail() },
      { provide: AuditService, useValue: fakeAudit() },
      { provide: NotificationsService, useValue: notifications },
    ],
  }).compile();
  const svc = module.get(InviteCodesService);
  return {
    join: async (coachId = COACH_A) => {
      await svc.attachUserToCoachByCode(CLIENT, coachId === COACH_A ? 'GP-AAAAAA' : 'GP-BBBBBB');
    },
  };
}

type FanoutTx = Parameters<PurchaseFanoutService['onPurchaseEntitled']>[2];

/** As billing does it: the purchase in one transaction, the notices after its commit. */
async function byPurchase(db: StatefulPrisma, notifications: NotificationsService): Promise<Way> {
  const module = await Test.createTestingModule({
    providers: [
      { provide: PrismaService, useValue: db },
      { provide: NotificationsService, useValue: notifications },
      {
        provide: PurchaseFanoutService,
        inject: [NotificationsService, PrismaService],
        useFactory: (n: NotificationsService, p: PrismaService) =>
          new PurchaseFanoutService(undefined, undefined, n, p),
      },
    ],
  }).compile();
  const svc = module.get(PurchaseFanoutService);
  let n = 0;
  return {
    join: async (coachId = COACH_A, purchase = `cp-${(n += 1)}`) => {
      const ctx = { entrypoint: 'in_app_hosted' as const, clientId: CLIENT, coachId };
      await db.$transaction((tx: FanoutTx) => svc.onPurchaseEntitled({ id: purchase }, ctx, tx));
      svc.flushAlerts(purchase);
    },
  };
}

beforeAll(() => {
  for (const level of ['log', 'warn', 'error', 'debug'] as const)
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
});
afterAll(() => jest.restoreAllMocks());

describe.each([
  ['a join by code or link', byCode],
  ['a paid join', byPurchase],
])('%s of a client who said yes before they had a coach', (_name, way) => {
  async function build(phone: CoachPhone, flagged = true) {
    const db = flaggedClientDb(flagged);
    return { db, ...(await way(db, phone.notifications)) };
  }
  const phoneOfA = (o: Partial<Parameters<typeof coachPhone>[0]> = {}) =>
    coachPhone({ coachId: COACH_A, clients: [CLIENT], ...o });

  it('the coach gets the note and one phone notice, which opens the same page', async () => {
    const phone = phoneOfA();
    const w = await build(phone);
    await w.join();
    expect(notes(w.db)).toHaveLength(1);
    const messages = await phone.messages();
    expectFlagNotice(messages, CLIENT);
    const { actionScreen, actionParams } = notes(w.db)[0].payload;
    expect(messages[0].data).toMatchObject({ actionScreen, actionParams });
  });

  it('a client who was not flagged: no note and no phone notice', async () => {
    const phone = phoneOfA();
    const w = await build(phone, false);
    await w.join();
    expect(coachOf(w.db)).toBe(COACH_A);
    expect(notes(w.db)).toEqual([]);
    expect(await phone.messages()).toEqual([]);
  });

  it('the same join sent again: one notice', async () => {
    const phone = phoneOfA();
    const w = await build(phone);
    for (let i = 0; i < 3; i += 1) await w.join(COACH_A, 'cp-same');
    expect(notes(w.db)).toHaveLength(1);
    expect(await phone.messages()).toHaveLength(1);
  });

  it('a second join of the same coach: no second notice, also when the first is long gone from the queue', async () => {
    const phone = phoneOfA();
    const w = await build(phone);
    await w.join();
    expect(await phone.messages()).toHaveLength(1);
    leave(w.db);
    await w.join();
    expect(notes(w.db)).toHaveLength(2);
    expect(await phone.messages()).toHaveLength(1);
    phone.outbox.length = 0; // the queue forgets a notice after 30 days
    leave(w.db);
    await w.join();
    expect(notes(w.db)).toHaveLength(3);
    expect(await phone.messages()).toHaveLength(1);
  });

  it('a new coach later gets their own', async () => {
    const phone = phoneOfA();
    const w = await build(phone);
    await w.join();
    leave(w.db);
    await w.join(COACH_B);
    await settle();
    expect(notes(w.db, COACH_B)).toHaveLength(1);
    expect(phone.outbox.map((r) => r.user_id)).toEqual([COACH_A, COACH_B]);
  });

  it('Mute all does not stop it', async () => {
    const phone = phoneOfA({ prefs: { muted: true } });
    const w = await build(phone);
    await w.join();
    expectFlagNotice(await phone.messages(), CLIENT);
  });

  it('it does not wait for the morning in quiet hours', async () => {
    const phone = phoneOfA({ at: NY_NIGHT });
    const w = await build(phone);
    await w.join();
    expectFlagNotice(await phone.messages(), CLIENT);
  });

  it('the coach alert switch turned off stops the phone notice only, as for the other safety alerts', async () => {
    const phone = phoneOfA({ prefs: { coach_alert_push: false } });
    const w = await build(phone);
    await w.join();
    expect(notes(w.db)).toHaveLength(1);
    expect(await phone.messages()).toEqual([]);
  });

  it('a coach without a device: the note stays, nothing is sent and nothing fails', async () => {
    const phone = phoneOfA({ token: null });
    const w = await build(phone);
    await w.join();
    expect(notes(w.db)).toHaveLength(1);
    expect(await phone.messages()).toEqual([]);
    expect(phone.outbox).toMatchObject([{ status: 'dropped', result_code: 'no-token' }]);
  });

  const providers: Array<[string, ExpoPushClient['send'], string]> = [
    ['fails', () => Promise.reject(new Error('provider down')), 'transport-error'],
    [
      'never answers',
      (_messages, signal) =>
        new Promise((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(new Error('given up'))),
        ),
      'transport-timeout',
    ],
  ];
  it.each(providers)(
    'the push provider %s: the join is answered first, and the note stays',
    async (_how, provider, result_code) => {
      const phone = phoneOfA({ provider });
      phone.delivery.autoDrain = true; // as in the app: the push worker starts by itself
      phone.delivery.sendDeadlineMs = 40;
      const w = await build(phone);
      await w.join();
      expect(phone.outbox.filter((r) => r.result_code)).toEqual([]); // the provider has not answered yet
      expect(coachOf(w.db)).toBe(COACH_A);
      for (let i = 0; i < 100 && !phone.outbox[0]?.result_code; i += 1)
        await new Promise((r) => setTimeout(r, 10));
      expect(phone.outbox).toMatchObject([{ status: 'dropped', result_code }]);
      expect(coachOf(w.db)).toBe(COACH_A);
      expect(notes(w.db)).toHaveLength(1);
    },
  );

  it.each([
    ['fails', () => Promise.reject(new Error('push stack down'))],
    ['never answers', () => new Promise<never>(() => undefined)],
  ])('the push stack %s: the join is answered all the same', async (_how, sendPush) => {
    const phone = phoneOfA();
    const spy = jest.spyOn(phone.notifications, 'sendPush').mockImplementation(sendPush);
    const w = await build(phone);
    await w.join();
    await settle();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(coachOf(w.db)).toBe(COACH_A);
    expect(notes(w.db)).toHaveLength(1);
  });

  it('a "told before" read that never answers holds nothing up; one that fails still tells the coach', async () => {
    const stuck = phoneOfA();
    const a = await build(stuck);
    a.db.notification.findMany = () => new Promise(() => undefined);
    await a.join();
    expect(coachOf(a.db)).toBe(COACH_A);
    const phone = phoneOfA();
    const b = await build(phone);
    b.db.notification.findMany = () => Promise.reject(new Error('read failed'));
    await b.join();
    expectFlagNotice(await phone.messages(), CLIENT);
  });

  it('the client is gone from this coach before the notice leaves: it is not sent', async () => {
    const phone = phoneOfA({ clients: [] });
    const w = await build(phone);
    await w.join();
    expect(await phone.messages()).toEqual([]);
    expect(phone.outbox).toMatchObject([{ status: 'dropped', result_code: 'obsolete' }]);
  });
});

describe('a join that is rolled back sends nothing', () => {
  it('by code: the join fails after the note was written', async () => {
    const phone = coachPhone({ coachId: COACH_A, clients: [CLIENT] });
    const db = flaggedClientDb();
    const w = await byCode(db, phone.notifications);
    const run = db.$transaction.bind(db);
    db.$transaction = (fn: (tx: unknown) => Promise<unknown>) =>
      run(async (tx: unknown) => {
        await fn(tx);
        throw new Error('commit failed');
      });
    await expect(w.join()).rejects.toThrow('commit failed');
    await settle();
    expect(notes(db)).toEqual([]);
    expect(phone.outbox).toEqual([]);
  });

  const ctx = { entrypoint: 'in_app_ps' as const, clientId: CLIENT, coachId: COACH_A };
  async function rolledBackPurchase() {
    const phone = coachPhone({ coachId: COACH_A, clients: [CLIENT] });
    const db = flaggedClientDb();
    const svc = new PurchaseFanoutService(
      undefined,
      undefined,
      phone.notifications,
      fakeOf<PrismaService>(db),
    );
    const paid = (after: () => void = () => undefined) =>
      db.$transaction(async (tx: FanoutTx) => {
        await svc.onPurchaseEntitled({ id: 'cp-1' }, ctx, tx);
        after();
      });
    const failing = paid(() => {
      throw new Error('entitlement failed later');
    });
    await expect(failing).rejects.toThrow('entitlement failed later');
    return { phone, db, svc, paid };
  }

  it('by purchase: rolled back, then sent again by Stripe: one note, one notice', async () => {
    const { phone, db, svc, paid } = await rolledBackPurchase();
    svc.discardPendingAlerts('cp-1');
    svc.flushAlerts('cp-1');
    expect(await phone.messages()).toEqual([]);
    await paid();
    svc.flushAlerts('cp-1');
    expect(notes(db)).toHaveLength(1);
    expectFlagNotice(await phone.messages(), CLIENT);
  });

  it('by purchase: a rolled-back note nobody discarded is still never sent (there is no note)', async () => {
    const { phone, db, svc } = await rolledBackPurchase();
    svc.flushAlerts('cp-1');
    expect(await phone.messages()).toEqual([]);
    expect(notes(db)).toEqual([]);
    expect(phone.outbox).toEqual([]);
  });
});

describe('the wiring (the notices are optional arguments, so a missing import would say nothing)', () => {
  it.each([
    ['sign-up', OnboardingModule, OnboardingService],
    ['a join by code', InviteCodesModule, InviteCodesService],
  ])('%s is handed the notices', (_name, module, service) => {
    expect(Reflect.getMetadata('imports', module)).toContain(NotificationsModule);
    expect(Reflect.getMetadata('design:paramtypes', service)).toContain(NotificationsService);
  });
});
