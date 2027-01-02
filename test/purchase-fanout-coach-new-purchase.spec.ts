import { Logger } from '@nestjs/common';
import { PurchaseFanoutService } from '../src/packages/purchase-fanout.service';
import { NotificationKind } from '../src/notifications/notification-kind';
import { stub } from './utils/trial-fakes';

// PR-15A A2 — PurchaseFanoutService.onPurchaseEntitled emits exactly one
// COACH_NEW_PURCHASE alert per purchase, idempotent across Stripe webhook
// replay, discarded on tx rollback, suppressed when coach prefs are off.

interface MockTxState {
  purchases: any[];
  packages: any[];
  users: any[];
  contents: any[];
  drops: any[];
  fanouts: any[];
  markers: any[];
}

function makeTxBundle(state: MockTxState) {
  const tx: any = {
    purchaseFanout: {
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const existing = state.fanouts.find((f) => f.purchase_id === where.purchase_id);
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const row = { ...create };
        state.fanouts.push(row);
        return row;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = state.fanouts.find((f) => f.purchase_id === where.purchase_id);
        if (row) Object.assign(row, data);
        return row;
      }),
    },
    clientPurchase: {
      findUnique: jest.fn(
        async ({ where }: any) => state.purchases.find((p) => p.id === where.id) ?? null,
      ),
    },
    coachPackageContent: {
      findMany: jest.fn(async ({ where }: any) =>
        state.contents.filter(
          (c) =>
            c.package_id === where.package_id &&
            (where.removed_at === null ? c.removed_at == null : true),
        ),
      ),
    },
    scheduledDrop: {
      createMany: jest.fn(async ({ data }: any) => {
        for (const row of data) {
          const existing = state.drops.find(
            (d) =>
              d.client_purchase_id === row.client_purchase_id && d.content_id === row.content_id,
          );
          if (existing) continue;
          state.drops.push({ id: `drop_${state.drops.length}`, ...row });
        }
        return { count: data.length };
      }),
      findMany: jest.fn(async ({ where }: any) =>
        state.drops.filter((d) => d.client_purchase_id === where.client_purchase_id),
      ),
      update: jest.fn(async ({ where, data }: any) => {
        const row = state.drops.find((d) => d.id === where.id);
        if (row) {
          for (const [k, v] of Object.entries(data)) {
            if (v && typeof v === 'object' && 'increment' in (v as any)) {
              row[k] = (row[k] ?? 0) + (v as any).increment;
            } else {
              row[k] = v;
            }
          }
        }
        return row;
      }),
    },
    coachPackage: {
      findUnique: jest.fn(
        async ({ where }: any) => state.packages.find((p) => p.id === where.id) ?? null,
      ),
    },
    dripResolverMarker: {
      // ON CONFLICT DO NOTHING (createMany + skipDuplicates): a duplicate
      // inserts nothing and never raises inside the webhook transaction.
      createMany: jest.fn(async ({ data }: any) => {
        let count = 0;
        for (const row of data) {
          const dupe = state.markers.find(
            (m) =>
              m.purpose === row.purpose &&
              m.purchase_id === row.purchase_id &&
              m.content_id === row.content_id,
          );
          if (dupe) continue;
          state.markers.push({ id: `marker_${state.markers.length}`, ...row });
          count += 1;
        }
        return { count };
      }),
    },
    user: {
      findUnique: jest.fn(
        async ({ where }: any) => state.users.find((u) => u.id === where.id) ?? null,
      ),
    },
  };
  return tx;
}

function makeNotifications() {
  return {
    createNotification: jest.fn(
      async (_input: unknown): Promise<unknown> => ({
        id: 'notif_1',
      }),
    ),
    sendPush: jest.fn(async () => undefined),
  };
}

function baseState(): MockTxState {
  return {
    purchases: [
      {
        id: 'pur_1',
        client_user_id: 'buyer_1',
        coach_user_id: 'coach_1',
        package_id: 'pkg_1',
        amount_cents: 4900,
        currency: 'usd',
        created_at: new Date('2026-01-15T00:00:00Z'),
      },
    ],
    packages: [{ id: 'pkg_1', name: 'Pro Strength 12-Week' }],
    users: [{ id: 'buyer_1', name: 'Alex Buyer', email: 'alex@example.com' }],
    contents: [],
    drops: [],
    fanouts: [],
    markers: [],
  };
}

describe('PurchaseFanoutService — COACH_NEW_PURCHASE (PR-15A A2)', () => {
  // Helper: let the fire-and-forget IIFE inside flushCoachNewPurchaseAlert
  // (two reads, then the three sends) finish before assertions.
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  // SALE-ALERT-BE: the service's own connection, where the two names are read after the commit.
  const namesOf = (state: MockTxState) => {
    const { user, coachPackage } = makeTxBundle(state);
    return stub<never>({ user, coachPackage });
  };

  it('coach gets exactly one COACH_NEW_PURCHASE on entitlement', async () => {
    const state = baseState();
    const tx = makeTxBundle(state);
    const notifications = makeNotifications();
    const svc = new PurchaseFanoutService(
      undefined,
      undefined,
      notifications as never,
      namesOf(state),
    );
    await svc.onPurchaseEntitled({ id: 'pur_1' }, { entrypoint: 'in_app_hosted' }, tx);
    svc.flushAlerts('pur_1');
    await flush();
    // One in-app row + one push row + one push send.
    const inAppCalls = notifications.createNotification.mock.calls.filter(
      ([c]: any[]) => c.kind === NotificationKind.COACH_NEW_PURCHASE,
    );
    expect(inAppCalls.length).toBe(2); // inapp + push channel row
    expect(notifications.sendPush).toHaveBeenCalledTimes(1);
    // AUDIT-09-125: the device push goes through sendPush (mute, the
    // coach_new_purchase switch, quiet hours, fixed lock-screen copy).
    expect(notifications.sendPush).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: 'coach_1',
        kind: NotificationKind.COACH_NEW_PURCHASE,
        deep_link: 'tgp://coach/purchases/pur_1',
      }),
    );
    const firstCall: any = inAppCalls[0]![0];
    expect(firstCall.user_id).toBe('coach_1');
    expect(firstCall.body).toMatch(/Alex Buyer/);
    expect(firstCall.body).toMatch(/Pro Strength/);
    expect(firstCall.deep_link).toBe('tgp://coach/purchases/pur_1');
  });

  it('SALE-ALERT-BE: no name is read inside the transaction, and none before the flush', async () => {
    const state = baseState();
    const tx = makeTxBundle(state);
    const own = makeTxBundle(state);
    const svc = new PurchaseFanoutService(
      undefined,
      undefined,
      stub<never>(makeNotifications()),
      stub<never>(own),
    );
    await svc.onPurchaseEntitled({ id: 'pur_1' }, { entrypoint: 'in_app_hosted' }, tx);
    await flush();
    const reads = () =>
      [tx, own].flatMap((db) => [db.user, db.coachPackage].map((t) => t.findUnique.mock.calls));
    expect(reads()).toEqual([[], [], [], []]);
    svc.flushAlerts('pur_1');
    await flush();
    expect(reads().map((calls) => calls.map(([args]: any[]) => args.where.id))).toEqual([
      ...[[], [], ['buyer_1'], ['pkg_1']],
    ]);
  });

  it.each([
    ['A new client just bought Pro Strength 12-Week ($49.00)', 'user'],
    ['Alex Buyer just bought your package ($49.00)', 'coachPackage'],
  ])('SALE-ALERT-BE: a read that fails after the commit: %s', async (words, table) => {
    const state = baseState();
    const own = makeTxBundle(state);
    own[table].findUnique.mockRejectedValue(new Error('synthetic outage'));
    const notifications = makeNotifications();
    const svc = new PurchaseFanoutService(
      undefined,
      undefined,
      stub<never>(notifications),
      stub<never>(own),
    );
    const tx = makeTxBundle(state);
    await svc.onPurchaseEntitled({ id: 'pur_1' }, { entrypoint: 'in_app_hosted' }, tx);
    svc.flushAlerts('pur_1');
    await flush();
    const bodies = notifications.createNotification.mock.calls.map(([n]: any[]) => n.body);
    expect(bodies).toEqual([words, words]);
    expect(notifications.sendPush).toHaveBeenCalledTimes(1);
  });

  // MONEY-WALK: the notice says what the sale charged. amount_cents of a plan is its renewal.
  it.each([
    ['a free trial: nothing was charged, so no price', 7, 0, true, 'Alex Buyer just bought Pro Strength 12-Week'],
    ['a free trial from the web page, which pins no terms', null, 0, true, 'Alex Buyer just bought Pro Strength 12-Week'],
    ['a one-time part and the first month', 0, 9900, false, 'Alex Buyer just bought Pro Strength 12-Week ($148.00)'],
    ['a plain month', 0, 0, false, 'Alex Buyer just bought Pro Strength 12-Week ($49.00)'],
  ])('MONEY-WALK: %s', async (_what, trialDays, oneTimeCents, trial, words) => {
    const state = baseState();
    Object.assign(state.purchases[0], {
      billing_type: 'recurring',
      trial_started_at: trial ? new Date('2026-01-15T00:00:00Z') : null,
      checkout_terms:
        trialDays === null
          ? null
          : {
              ...{ v: 1, amount_cents: 4900, currency: 'usd', interval: 'month', interval_count: 1 },
              ...{ one_time_cents: oneTimeCents, trial_days: trialDays },
              ...{ recurring_price_id: 'price_1', one_time_price_id: oneTimeCents ? 'price_2' : null },
            },
    });
    const notifications = makeNotifications();
    const svc = new PurchaseFanoutService(undefined, undefined, stub<never>(notifications), namesOf(state));
    await svc.onPurchaseEntitled({ id: 'pur_1' }, { entrypoint: 'in_app_ps' }, makeTxBundle(state));
    svc.flushAlerts('pur_1');
    await flush();
    const bodies = notifications.createNotification.mock.calls.map(([n]: any[]) => n.body);
    expect(bodies).toEqual([words, words]);
    // What the phone is sent beside the words says the same amount.
    const paid = trial ? 0 : 4900 + oneTimeCents;
    const sent = notifications.createNotification.mock.calls.map(([n]: any[]) => n.payload.amount_cents);
    expect(sent).toEqual([paid, paid]);
  });

  it('replay does not double-notify the coach', async () => {
    const state = baseState();
    const tx = makeTxBundle(state);
    const notifications = makeNotifications();
    const svc = new PurchaseFanoutService(
      undefined,
      undefined,
      notifications as never,
      namesOf(state),
    );

    // First commit.
    await svc.onPurchaseEntitled({ id: 'pur_1' }, { entrypoint: 'in_app_hosted' }, tx);
    svc.flushAlerts('pur_1');
    await flush();
    const firstCount = notifications.sendPush.mock.calls.length;

    // Stripe replay — same purchase id, same tx state already has marker.
    await svc.onPurchaseEntitled({ id: 'pur_1' }, { entrypoint: 'in_app_hosted' }, tx);
    svc.flushAlerts('pur_1');
    await flush();

    expect(notifications.sendPush.mock.calls.length).toBe(firstCount);
    expect(state.markers.length).toBe(1);
  });

  it('rollback fires none — discardPendingAlerts wipes the bucket', async () => {
    const state = baseState();
    const tx = makeTxBundle(state);
    const notifications = makeNotifications();
    const svc = new PurchaseFanoutService(
      undefined,
      undefined,
      notifications as never,
      namesOf(state),
    );

    await svc.onPurchaseEntitled({ id: 'pur_1' }, { entrypoint: 'in_app_hosted' }, tx);
    // Caller's tx rolled back — simulate the discardPending hook
    // (BillingService catch block) clearing the bucket.
    svc.discardPendingAlerts('pur_1');
    svc.flushAlerts('pur_1');
    await flush();
    expect(notifications.sendPush).not.toHaveBeenCalled();
    const calls = notifications.createNotification.mock.calls.filter(
      ([c]: any[]) => c.kind === NotificationKind.COACH_NEW_PURCHASE,
    );
    expect(calls.length).toBe(0);
  });

  it.each([
    // A freshly converted guest: no name, but an email.
    ['no name', '', 'guest@example.com', /^guest@example\.com just bought /],
    ['a name of blanks', '   ', 'guest@example.com', /^guest@example\.com just bought /],
    ['a name of blanks and no email', '   ', null, /^A new client just bought /],
  ])('a buyer with %s: the alert still says who bought', async (_who, name, email, words) => {
    const state = baseState();
    state.users[0] = { id: 'buyer_1', name, email };
    const tx = makeTxBundle(state);
    const notifications = makeNotifications();
    const svc = new PurchaseFanoutService(
      undefined,
      undefined,
      notifications as never,
      namesOf(state),
    );
    await svc.onPurchaseEntitled({ id: 'pur_1' }, { entrypoint: 'storefront_guest' }, tx);
    svc.flushAlerts('pur_1');
    await flush();
    const calls = notifications.createNotification.mock.calls.filter(
      ([c]: any[]) => c.kind === NotificationKind.COACH_NEW_PURCHASE,
    );
    expect(calls.length).toBeGreaterThan(0);
    const firstCallArgs: any = calls[0]![0];
    expect(firstCallArgs.body).toMatch(words);
  });

  it('the alert can not be stored or sent: the log has the purchase and the kind of error, never the text of it', async () => {
    const state = baseState();
    const tx = makeTxBundle(state);
    const notifications = makeNotifications();
    // As the database does it: the refused values stand in the message.
    const refuses = async (n?: unknown) => {
      throw new TypeError(`refused: ${JSON.stringify(n)}`);
    };
    notifications.createNotification.mockImplementation(refuses);
    notifications.sendPush.mockImplementation(refuses);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const svc = new PurchaseFanoutService(
      undefined,
      undefined,
      stub<never>(notifications),
      namesOf(state),
    );
    await svc.onPurchaseEntitled({ id: 'pur_1' }, { entrypoint: 'in_app_hosted' }, tx);
    svc.flushAlerts('pur_1');
    await flush();
    const lines = warn.mock.calls.map(([line]) => line);
    warn.mockRestore();
    expect(lines).toEqual(
      ['in-app row', 'push', 'push-row'].map(
        (what) => `coach_new_purchase ${what} failed purchase=pur_1: error=TypeError`,
      ),
    );
  });

  it('prefs OFF for the coach suppresses the row write via NotificationsService gate', async () => {
    // We test the wiring contract: createNotification is called with
    // kind=COACH_NEW_PURCHASE, channel=inapp/push — the actual prefs
    // gate lives in NotificationsService.createNotification, which
    // routes 'coach_new_purchase' to the dedicated prefs prefix (NOT
    // the digest fallback). A mocked createNotification returning null
    // proves the suppress path is plumbed through.
    const state = baseState();
    const tx = makeTxBundle(state);
    const notifications = makeNotifications();
    notifications.createNotification = jest.fn(async (_input: unknown): Promise<unknown> => null);
    const svc = new PurchaseFanoutService(
      undefined,
      undefined,
      notifications as never,
      namesOf(state),
    );
    await svc.onPurchaseEntitled({ id: 'pur_1' }, { entrypoint: 'in_app_hosted' }, tx);
    svc.flushAlerts('pur_1');
    await flush();
    // A null return from createNotification (= prefs OFF) MUST NOT throw.
    // sendPush is still attempted (NotificationsService.sendPush
    // applies its own per-kind prefs check inside).
    expect(notifications.createNotification).toHaveBeenCalled();
  });
});
