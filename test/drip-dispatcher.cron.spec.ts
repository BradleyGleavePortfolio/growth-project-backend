import { DripDispatcherCron, __dripDispatcherConsts } from '../src/packages/drip-dispatcher.cron';
import { NotificationsService } from '../src/notifications/notifications.service';
import { NotificationKind } from '../src/notifications/notification-kind';
import { MealPlanNotFoundError } from '../src/packages/asset-resolvers/assignable-asset-resolver.errors';

// PR-10 — DripDispatcherCron tests.
//
// Covers the verification matrix from the brief:
//   1. Due pending drop is claimed + materialised + delivered + alerted.
//   2. Future drop (fire_at > now) is NOT picked up this tick.
//   3. on_completion / on_milestone (fire_at = NULL) is NOT picked up.
//   4. Already-delivered drop (materialised_ref set) is NOT re-materialised.
//   5. Concurrency: two parallel dispatch passes over the same due drop
//      result in exactly ONE materialisation (atomic claim works).
//   6. Failure → attempts++ / backoff / status=pending; after MAX_ATTEMPTS
//      → status=failed + COACH_ALERT + structured log. Retried drop does
//      not double-fire.
//   7. Push failure does NOT mark the drop undelivered.
//   8. Batch limit respected.

type Row = Record<string, any>;

interface MockPrismaState {
  drops: Row[];
  purchases: Row[];
}

function makeMockPrisma(state: MockPrismaState) {
  const matches = (row: Row, where: Record<string, any>): boolean => {
    for (const [k, v] of Object.entries(where)) {
      if (k === 'AND') {
        const arr = v as Array<Record<string, any>>;
        if (!arr.every((sub) => matches(row, sub))) return false;
        continue;
      }
      if (k === 'OR') {
        const arr = v as Array<Record<string, any>>;
        if (!arr.some((sub) => matches(row, sub))) return false;
        continue;
      }
      const cur = row[k];
      if (v === null) {
        if (cur != null) return false;
        continue;
      }
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        const cond = v as Record<string, any>;
        if ('lte' in cond) {
          if (cur == null) return false;
          const a = cur instanceof Date ? cur.getTime() : cur;
          const b = cond.lte instanceof Date ? cond.lte.getTime() : cond.lte;
          if (a > b) return false;
        }
        if ('lt' in cond) {
          if (cur == null) return false;
          const a = cur instanceof Date ? cur.getTime() : cur;
          const b = cond.lt instanceof Date ? cond.lt.getTime() : cond.lt;
          if (a >= b) return false;
        }
        if ('gte' in cond) {
          if (cur == null) return false;
          const a = cur instanceof Date ? cur.getTime() : cur;
          const b = cond.gte instanceof Date ? cond.gte.getTime() : cond.gte;
          if (a < b) return false;
        }
        if ('not' in cond) {
          if (cur == null && cond.not == null) return false;
        }
        if ('in' in cond) {
          if (!(cond.in as any[]).includes(cur)) return false;
        }
        continue;
      }
      if (v !== cur) return false;
    }
    return true;
  };

  const applyData = (row: Row, data: Record<string, any>) => {
    for (const [k, v] of Object.entries(data)) {
      if (
        v &&
        typeof v === 'object' &&
        !(v instanceof Date) &&
        'increment' in (v as Record<string, any>)
      ) {
        row[k] = (row[k] ?? 0) + (v as { increment: number }).increment;
      } else {
        row[k] = v;
      }
    }
  };

  return {
    scheduledDrop: {
      findMany: jest.fn(async ({ where, orderBy, take }: any) => {
        let rows = state.drops.filter((d) => matches(d, where));
        if (orderBy?.fire_at === 'asc') {
          rows = [...rows].sort((a, b) => {
            const ta = a.fire_at ? a.fire_at.getTime() : Infinity;
            const tb = b.fire_at ? b.fire_at.getTime() : Infinity;
            return ta - tb;
          });
        }
        if (take) rows = rows.slice(0, take);
        return rows.map((r) => ({ ...r }));
      }),
      findUnique: jest.fn(async ({ where }: any) => {
        const row = state.drops.find((d) => d.id === where.id);
        return row ? { ...row } : null;
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        let count = 0;
        for (const row of state.drops) {
          if (matches(row, where)) {
            applyData(row, data);
            count += 1;
          }
        }
        return { count };
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = state.drops.find((d) => d.id === where.id);
        if (!row) throw new Error(`no drop ${where.id}`);
        applyData(row, data);
        return { ...row };
      }),
    },
    clientPurchase: {
      findUnique: jest.fn(async ({ where, select }: any) => {
        const row = state.purchases.find((p) => p.id === where.id);
        if (!row) return null;
        if (!select) return { ...row };
        const out: Row = {};
        for (const k of Object.keys(select)) {
          if (select[k]) out[k] = row[k];
        }
        return out;
      }),
    },
  };
}

function makeDrop(over: Partial<Row> = {}): Row {
  return {
    id: 'drop-1',
    client_purchase_id: 'purchase-1',
    content_id: 'content-1',
    asset_type: 'meal_plan',
    asset_id: 'asset-1',
    asset_revision_id: null,
    cadence_kind: 'relative_to_purchase',
    cadence_payload: {},
    display_title: 'Week 1 Plan',
    display_caption: null,
    fire_at: new Date(2026, 0, 1, 12, 0, 0),
    fired_at: null,
    status: 'pending',
    attempt_count: 0,
    materialised_ref: null,
    failure_reason: null,
    locked_at: null,
    next_retry_at: null,
    alert_dispatched_at: null,
    created_at: new Date(),
    updated_at: new Date(),
    ...over,
  };
}

function makePurchase(over: Partial<Row> = {}): Row {
  return {
    id: 'purchase-1',
    client_user_id: 'client-1',
    coach_user_id: 'coach-1',
    package_id: 'package-1',
    entitlement_active: true, // PF-2-BE: a drop delivers only on an entitled purchase
    ...over,
  };
}

function makeRegistry(materialise: jest.Mock) {
  return {
    materialise,
    resolve: jest.fn(),
    list: jest.fn(() => []),
  } as any;
}

function makeNotifications() {
  return {
    createNotification: jest.fn(async () => ({ id: 'n-1' })),
    sendPush: jest.fn(async () => ({ delivered: true, code: 'delivered' })),
  } as any;
}

const NOW = new Date(2026, 0, 1, 13, 0, 0);

describe('DripDispatcherCron', () => {
  it('dispatches a due pending drop: materialises, stamps delivered, sends push+in-app alert', async () => {
    const state: MockPrismaState = {
      drops: [makeDrop()],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'mp-assignment-99' });
    const registry = makeRegistry(materialise);
    const notifications = makeNotifications();
    const cron = new DripDispatcherCron(prisma as any, registry, notifications);

    const stats = await cron.runOnce(NOW);

    expect(stats).toEqual({
      claimed: 1,
      delivered: 1,
      retried: 0,
      failed_permanently: 0,
    });
    expect(materialise).toHaveBeenCalledTimes(1);
    const [assetType, input] = materialise.mock.calls[0];
    expect(assetType).toBe('meal_plan');
    expect(input.clientPurchaseId).toBe('purchase-1');
    expect(input.contentId).toBe('content-1');
    expect(input.scheduledDropId).toBe('drop-1');
    expect(input.clientId).toBe('client-1');
    expect(input.coachId).toBe('coach-1');
    expect(state.drops[0].materialised_ref).toBe('mp-assignment-99');
    expect(state.drops[0].status).toBe('delivered');
    expect(state.drops[0].fired_at).toEqual(NOW);
    expect(state.drops[0].attempt_count).toBe(1);
    expect(state.drops[0].alert_dispatched_at).toBeInstanceOf(Date);
    // 2 in-app + push notification calls happen via the same helper —
    // we expect both an in-app and a push channel write, plus sendPush.
    expect(notifications.sendPush).toHaveBeenCalledTimes(1);
    expect(notifications.createNotification).toHaveBeenCalledTimes(2);
    const channels = notifications.createNotification.mock.calls.map((c: any[]) => c[0].channel);
    expect(channels.sort()).toEqual(['inapp', 'push']);
  });

  it('does NOT dispatch a future drop (fire_at > now)', async () => {
    const future = new Date(NOW.getTime() + 60 * 60 * 1000);
    const state: MockPrismaState = {
      drops: [makeDrop({ fire_at: future })],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn();
    const cron = new DripDispatcherCron(
      prisma as any,
      makeRegistry(materialise),
      makeNotifications(),
    );

    const stats = await cron.runOnce(NOW);

    expect(stats.claimed).toBe(0);
    expect(materialise).not.toHaveBeenCalled();
    expect(state.drops[0].status).toBe('pending');
  });

  it('does NOT dispatch on_completion / on_milestone drops (fire_at NULL)', async () => {
    const state: MockPrismaState = {
      drops: [
        makeDrop({
          id: 'drop-trig-1',
          cadence_kind: 'on_completion',
          fire_at: null,
        }),
        makeDrop({
          id: 'drop-trig-2',
          content_id: 'content-2',
          cadence_kind: 'on_milestone',
          fire_at: null,
        }),
      ],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn();
    const cron = new DripDispatcherCron(
      prisma as any,
      makeRegistry(materialise),
      makeNotifications(),
    );

    const stats = await cron.runOnce(NOW);

    expect(stats.claimed).toBe(0);
    expect(materialise).not.toHaveBeenCalled();
  });

  it('does NOT re-materialise an already-delivered drop (materialised_ref set)', async () => {
    const state: MockPrismaState = {
      drops: [
        makeDrop({
          materialised_ref: 'already-shipped',
          status: 'delivered',
          fired_at: new Date(NOW.getTime() - 1000),
        }),
      ],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn();
    const cron = new DripDispatcherCron(
      prisma as any,
      makeRegistry(materialise),
      makeNotifications(),
    );

    const stats = await cron.runOnce(NOW);

    expect(stats.claimed).toBe(0);
    expect(materialise).not.toHaveBeenCalled();
    expect(state.drops[0].materialised_ref).toBe('already-shipped');
  });

  it('concurrency: two simultaneous dispatch passes produce exactly ONE materialisation', async () => {
    const state: MockPrismaState = {
      drops: [makeDrop()],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'mp-once' });
    const cron = new DripDispatcherCron(
      prisma as any,
      makeRegistry(materialise),
      makeNotifications(),
    );

    const [a, b] = await Promise.all([cron.runOnce(NOW), cron.runOnce(NOW)]);

    // Exactly one of the two passes claimed; the other got 0.
    expect(a.claimed + b.claimed).toBe(1);
    expect(a.delivered + b.delivered).toBe(1);
    expect(materialise).toHaveBeenCalledTimes(1);
    expect(state.drops[0].materialised_ref).toBe('mp-once');
  });

  it('failure: resolver throws → attempts++, next_retry_at set with backoff, status pending', async () => {
    const state: MockPrismaState = {
      drops: [makeDrop()],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn().mockRejectedValue(new Error('transient downstream blip'));
    const notifications = makeNotifications();
    const cron = new DripDispatcherCron(prisma as any, makeRegistry(materialise), notifications);

    const stats = await cron.runOnce(NOW);

    expect(stats).toEqual({
      claimed: 1,
      delivered: 0,
      retried: 1,
      failed_permanently: 0,
    });
    expect(state.drops[0].status).toBe('pending');
    expect(state.drops[0].attempt_count).toBe(1);
    expect(state.drops[0].materialised_ref).toBeNull();
    expect(state.drops[0].failure_reason).toContain('transient');
    expect(state.drops[0].next_retry_at).toBeInstanceOf(Date);
    expect((state.drops[0].next_retry_at as Date).getTime() - NOW.getTime()).toBe(
      __dripDispatcherConsts.BACKOFF_MS[0],
    );
    // No COACH_ALERT yet (not permanent).
    expect(notifications.createNotification).not.toHaveBeenCalled();
  });

  it('failure: after MAX_ATTEMPTS-1 prior failures, hitting MAX → status=failed + COACH_ALERT + log', async () => {
    const state: MockPrismaState = {
      drops: [makeDrop({ attempt_count: __dripDispatcherConsts.MAX_ATTEMPTS - 1 })],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn().mockRejectedValue(new Error('still broken'));
    const notifications = makeNotifications();
    const cron = new DripDispatcherCron(prisma as any, makeRegistry(materialise), notifications);

    const stats = await cron.runOnce(NOW);

    expect(stats).toEqual({
      claimed: 1,
      delivered: 0,
      retried: 0,
      failed_permanently: 1,
    });
    expect(state.drops[0].status).toBe('failed');
    expect(state.drops[0].attempt_count).toBe(__dripDispatcherConsts.MAX_ATTEMPTS);
    // COACH_ALERT sent.
    expect(notifications.createNotification).toHaveBeenCalledTimes(1);
    const call = notifications.createNotification.mock.calls[0][0];
    expect(call.kind).toBe('coach_alert');
    expect(call.user_id).toBe('coach-1');
    expect(call.payload.event).toBe('drip_drop_failed');
    expect(call.payload.client_purchase_id).toBe('purchase-1');
    expect(call.payload.content_id).toBe('content-1');
    expect(call.payload.attempts).toBe(__dripDispatcherConsts.MAX_ATTEMPTS);
  });

  // PACKAGE-PIECES-KEPT-BE: an archived plan never comes back, so no second try is spent on it.
  it('an archived day plan fails at the first try and the coach is told once', async () => {
    const state: MockPrismaState = { drops: [makeDrop()], purchases: [makePurchase()] };
    const materialise = jest.fn().mockRejectedValue(new MealPlanNotFoundError('asset-1'));
    const notifications = makeNotifications();
    const cron = new DripDispatcherCron(
      makeMockPrisma(state) as any,
      makeRegistry(materialise),
      notifications,
    );

    const first = await cron.runOnce(NOW);
    await cron.runOnce(new Date(NOW.getTime() + 2 * 60 * 60 * 1000));

    expect(first).toEqual({ claimed: 1, delivered: 0, retried: 0, failed_permanently: 1 });
    expect(materialise).toHaveBeenCalledTimes(1);
    expect(state.drops[0]).toMatchObject({
      status: 'failed',
      attempt_count: 1,
      next_retry_at: null,
    });
    expect(
      notifications.createNotification.mock.calls.map(([n]: any[]) => [n.kind, n.user_id]),
    ).toEqual([['coach_alert', 'coach-1']]);
    expect(notifications.sendPush).not.toHaveBeenCalled();
  });

  it('drop with attempt_count >= MAX_ATTEMPTS is NOT picked up (no infinite retry)', async () => {
    const state: MockPrismaState = {
      drops: [makeDrop({ attempt_count: __dripDispatcherConsts.MAX_ATTEMPTS })],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn();
    const cron = new DripDispatcherCron(
      prisma as any,
      makeRegistry(materialise),
      makeNotifications(),
    );

    const stats = await cron.runOnce(NOW);

    expect(stats.claimed).toBe(0);
    expect(materialise).not.toHaveBeenCalled();
  });

  it('retry idempotency: a retried drop reuses the SAME stable (clientPurchaseId, contentId) keys', async () => {
    // Same drop fails first attempt, then succeeds on the retry. The
    // brief invariant: the resolver MUST see the same stable
    // (clientPurchaseId, contentId) on both attempts so the resolver's
    // own per-type idempotency ledger (workout: WorkoutBuilderIdempotencyKey
    // with drip:workout:p={purchaseId}:c={contentId}; auto_message:
    // DripResolverMarker(purpose, purchase_id, content_id)) collapses the
    // retry onto the cached row and never double-fires.
    const state: MockPrismaState = {
      drops: [makeDrop()],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest
      .fn()
      .mockRejectedValueOnce(new Error('blip'))
      .mockResolvedValueOnce({ materialisedRef: 'mp-final' });
    const cron = new DripDispatcherCron(
      prisma as any,
      makeRegistry(materialise),
      makeNotifications(),
    );

    await cron.runOnce(NOW);
    // Simulate the backoff timer expiring on the next tick.
    state.drops[0].next_retry_at = new Date(NOW.getTime() - 1);
    await cron.runOnce(new Date(NOW.getTime() + 2 * 60 * 1000));

    expect(materialise).toHaveBeenCalledTimes(2);
    const firstKey = materialise.mock.calls[0][1];
    const secondKey = materialise.mock.calls[1][1];
    expect(firstKey.clientPurchaseId).toBe(secondKey.clientPurchaseId);
    expect(firstKey.contentId).toBe(secondKey.contentId);
    expect(state.drops[0].materialised_ref).toBe('mp-final');
    expect(state.drops[0].status).toBe('delivered');
  });

  it('push failure does NOT mark the drop undelivered', async () => {
    const state: MockPrismaState = {
      drops: [makeDrop()],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'mp-ok' });
    const notifications = {
      createNotification: jest.fn().mockRejectedValue(new Error('expo blew up')),
      sendPush: jest.fn().mockRejectedValue(new Error('expo blew up')),
    } as any;
    const cron = new DripDispatcherCron(prisma as any, makeRegistry(materialise), notifications);

    const stats = await cron.runOnce(NOW);

    expect(stats.delivered).toBe(1);
    expect(state.drops[0].status).toBe('delivered');
    expect(state.drops[0].materialised_ref).toBe('mp-ok');
    // alert_dispatched_at still stamped (we tried).
    expect(state.drops[0].alert_dispatched_at).toBeInstanceOf(Date);
  });

  it('batch limit: never claims more than TICK_BATCH_SIZE in one tick', async () => {
    const N = __dripDispatcherConsts.TICK_BATCH_SIZE + 25;
    const drops = Array.from({ length: N }, (_, i) =>
      makeDrop({
        id: `drop-${i}`,
        content_id: `content-${i}`,
      }),
    );
    const state: MockPrismaState = {
      drops,
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'x' });
    const cron = new DripDispatcherCron(
      prisma as any,
      makeRegistry(materialise),
      makeNotifications(),
    );

    const stats = await cron.runOnce(NOW);

    expect(stats.claimed).toBe(__dripDispatcherConsts.TICK_BATCH_SIZE);
    expect(materialise).toHaveBeenCalledTimes(__dripDispatcherConsts.TICK_BATCH_SIZE);
  });

  it('cron tick wrapper: env-gated (NODE_ENV=test → no-op)', async () => {
    const state: MockPrismaState = {
      drops: [makeDrop()],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn();
    const cron = new DripDispatcherCron(
      prisma as any,
      makeRegistry(materialise),
      makeNotifications(),
    );
    // jest.setup.ts already pins NODE_ENV='test', so the cron tick must
    // short-circuit without calling the registry.
    await cron.tick();
    expect(materialise).not.toHaveBeenCalled();
  });

  it('backoff schedule increases monotonically and clamps at the last entry', () => {
    const schedule = __dripDispatcherConsts.BACKOFF_MS;
    for (let i = 1; i < schedule.length; i++) {
      expect(schedule[i]).toBeGreaterThan(schedule[i - 1]);
    }
    expect(schedule[0]).toBe(60_000); // 1 min
    expect(schedule[schedule.length - 1]).toBe(6 * 60 * 60 * 1000); // 6 hours
    expect(__dripDispatcherConsts.MAX_ATTEMPTS).toBe(5);
  });

  it('canceled / failed / delivered drops are NOT picked up', async () => {
    const state: MockPrismaState = {
      drops: [
        makeDrop({ id: 'd-canceled', status: 'canceled' }),
        makeDrop({ id: 'd-failed', content_id: 'c-2', status: 'failed' }),
        makeDrop({
          id: 'd-delivered',
          content_id: 'c-3',
          status: 'delivered',
          materialised_ref: 'r',
        }),
      ],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn();
    const cron = new DripDispatcherCron(
      prisma as any,
      makeRegistry(materialise),
      makeNotifications(),
    );

    const stats = await cron.runOnce(NOW);

    expect(stats.claimed).toBe(0);
    expect(materialise).not.toHaveBeenCalled();
  });

  it('drop blocked by future next_retry_at is NOT picked up (backoff respected)', async () => {
    const future = new Date(NOW.getTime() + 5 * 60 * 1000);
    const state: MockPrismaState = {
      drops: [makeDrop({ next_retry_at: future, attempt_count: 1 })],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn();
    const cron = new DripDispatcherCron(
      prisma as any,
      makeRegistry(materialise),
      makeNotifications(),
    );

    const stats = await cron.runOnce(NOW);

    expect(stats.claimed).toBe(0);
    expect(materialise).not.toHaveBeenCalled();
  });

  // PR-10 R1 audit-fix (P1) — stranded-dispatching reclaim.
  //
  // Simulates the real worker-crash scenario: a previous tick called
  // claim() (flipping the row to status='dispatching' + stamping
  // locked_at = T0) and then the worker process was SIGKILLed / OOMed /
  // k8s-evicted before the success or failure update landed. The drop
  // is permanently stuck in 'dispatching' until a later tick reclaims
  // it. STALE_CLAIM_MS later the next tick MUST pick the drop back up,
  // re-stamp locked_at, run the resolver (whose stable
  // (clientPurchaseId, contentId) keys collapse any partial work), and
  // ship the buyer their content.
  //
  // Before this fix the cron exclusively filtered on status='pending',
  // so a stranded 'dispatching' row was silently dropped — lost
  // delivery the buyer paid for. The test must FAIL if the reclaim
  // branch is removed from findDue/claim.
  it('stranded-dispatching reclaim: a worker-crash drop (status=dispatching + stale locked_at) IS materialised on a later tick', async () => {
    const crashedAt = new Date(NOW.getTime() - __dripDispatcherConsts.STALE_CLAIM_MS - 60_000);
    const state: MockPrismaState = {
      drops: [
        makeDrop({
          status: 'dispatching', // <-- the crashed-worker fingerprint
          locked_at: crashedAt,
        }),
      ],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'mp-reclaimed' });
    const notifications = makeNotifications();
    const cron = new DripDispatcherCron(prisma as any, makeRegistry(materialise), notifications);

    const stats = await cron.runOnce(NOW);

    expect(stats.claimed).toBe(1);
    expect(stats.delivered).toBe(1);
    expect(materialise).toHaveBeenCalledTimes(1);
    // The reclaim path MUST pass the same stable (clientPurchaseId,
    // contentId) keys so the resolver's per-type dedup ledger
    // (WorkoutBuilderIdempotencyKey for workout, DripResolverMarker for
    // auto_message) collapses any partial work the crashed worker did.
    const input = materialise.mock.calls[0][1];
    expect(input.clientPurchaseId).toBe('purchase-1');
    expect(input.contentId).toBe('content-1');
    expect(state.drops[0].status).toBe('delivered');
    expect(state.drops[0].materialised_ref).toBe('mp-reclaimed');
  });

  it('stranded-dispatching reclaim: a FRESHLY claimed dispatching row (locked_at NOT stale) is NOT stolen', async () => {
    // Sanity check the other direction — a healthy in-flight claim
    // from another worker must NOT be reclaimed. locked_at is recent
    // (only 30s old) so the stale cutoff (5 min) excludes it.
    const recentLockedAt = new Date(NOW.getTime() - 30 * 1000);
    const state: MockPrismaState = {
      drops: [
        makeDrop({
          status: 'dispatching',
          locked_at: recentLockedAt,
        }),
      ],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn();
    const cron = new DripDispatcherCron(
      prisma as any,
      makeRegistry(materialise),
      makeNotifications(),
    );

    const stats = await cron.runOnce(NOW);

    expect(stats.claimed).toBe(0);
    expect(materialise).not.toHaveBeenCalled();
    // Drop still owned by the original worker.
    expect(state.drops[0].status).toBe('dispatching');
    expect(state.drops[0].locked_at).toEqual(recentLockedAt);
  });

  it('stranded-dispatching reclaim: respects MAX_ATTEMPTS — a poison drop that has already failed MAX times is NOT reclaimed', async () => {
    const crashedAt = new Date(NOW.getTime() - __dripDispatcherConsts.STALE_CLAIM_MS - 60_000);
    const state: MockPrismaState = {
      drops: [
        makeDrop({
          status: 'dispatching',
          locked_at: crashedAt,
          attempt_count: __dripDispatcherConsts.MAX_ATTEMPTS,
        }),
      ],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn();
    const cron = new DripDispatcherCron(
      prisma as any,
      makeRegistry(materialise),
      makeNotifications(),
    );

    const stats = await cron.runOnce(NOW);

    expect(stats.claimed).toBe(0);
    expect(materialise).not.toHaveBeenCalled();
  });

  it('missing registry → no-op + structured log (defensive)', async () => {
    const state: MockPrismaState = {
      drops: [makeDrop()],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    // No registry passed.
    const cron = new DripDispatcherCron(prisma as any);

    const stats = await cron.runOnce(NOW);

    expect(stats.claimed).toBe(0);
    expect(stats.delivered).toBe(0);
    expect(state.drops[0].status).toBe('pending');
  });

  it('order: due drops processed by fire_at ASC (oldest first)', async () => {
    const old = new Date(NOW.getTime() - 60 * 60 * 1000);
    const newer = new Date(NOW.getTime() - 30 * 60 * 1000);
    const state: MockPrismaState = {
      drops: [
        makeDrop({ id: 'd-new', content_id: 'c-new', fire_at: newer }),
        makeDrop({ id: 'd-old', content_id: 'c-old', fire_at: old }),
      ],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'x' });
    const cron = new DripDispatcherCron(
      prisma as any,
      makeRegistry(materialise),
      makeNotifications(),
    );

    await cron.runOnce(NOW);

    expect(materialise.mock.calls[0][1].scheduledDropId).toBe('d-old');
    expect(materialise.mock.calls[1][1].scheduledDropId).toBe('d-new');
  });

  // PR-10 R1 audit-fix (P2) — DRIP_RELEASED routes to the real
  // `drip_released_*` prefs columns, not the 'digest' safe-default.
  //
  // Before the fix the new NotificationKind fell through every
  // `startsWith` branch in `_kindToPrefsPrefix` and hit `return 'digest'`
  // whose _inapp + _push defaults are FALSE. createNotification then
  // returned null and silently skipped the in-app inbox row — the
  // buyer's library badge never updated when content unlocked.
  //
  // This test builds a REAL NotificationsService (not a jest.fn mock)
  // so it exercises the actual preference gate. If `_kindToPrefsPrefix`
  // is reverted to dropping `drip_released` into 'digest', the
  // expectations below would fail because the prefs gate would return
  // null and `notificationStore.length` would stay 0.
  it('DRIP_RELEASED writes the in-app inbox row through the REAL NotificationsService prefs gate (defaults: drip_released_inapp=true)', async () => {
    const notificationStore: any[] = [];
    const realPrisma: any = {
      notificationPreferences: {
        findUnique: jest.fn(async () => null), // <-- falls through to in-memory defaults
      },
      notification: {
        create: jest.fn(async ({ data }: any) => {
          const row = { id: `n-${notificationStore.length + 1}`, ...data };
          notificationStore.push(row);
          return row;
        }),
      },
      user: {
        findUnique: jest.fn(async () => ({ expo_push_token: null })),
      },
      scheduledDrop: { update: jest.fn(async () => ({})) },
      clientPurchase: {
        findUnique: jest.fn(async () => makePurchase()),
      },
    };
    // The cron itself needs more prisma surface — build a wrapper that
    // delegates the cron's queries to the in-memory mock and exposes
    // the realPrisma's notification + user + notificationPreferences
    // tables to the real NotificationsService.
    const state: MockPrismaState = {
      drops: [makeDrop({ display_title: 'Week 1 Strength' })],
      purchases: [makePurchase()],
    };
    const cronMock = makeMockPrisma(state);
    const sharedPrisma: any = {
      ...cronMock,
      notificationPreferences: realPrisma.notificationPreferences,
      notification: realPrisma.notification,
      user: realPrisma.user,
    };

    const realNotifications = new NotificationsService(sharedPrisma);
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'mp-ok' });
    const cron = new DripDispatcherCron(sharedPrisma, makeRegistry(materialise), realNotifications);

    const stats = await cron.runOnce(NOW);

    expect(stats.delivered).toBe(1);
    expect(state.drops[0].status).toBe('delivered');

    // The fix: the real prefs gate now routes DRIP_RELEASED to
    // `drip_released_inapp` (default TRUE) so the in-app row IS
    // written. Without the prefs branch this length would be 0.
    const inappRows = notificationStore.filter(
      (n) => n.channel === 'inapp' && n.kind === NotificationKind.DRIP_RELEASED,
    );
    expect(inappRows.length).toBe(1);
    expect(inappRows[0].body).toContain('New content unlocked: Week 1 Strength');
    expect((inappRows[0].payload as any).asset_type).toBe('meal_plan');
    expect((inappRows[0].payload as any).scheduled_drop_id).toBe('drop-1');

    // Push-channel row also written (drip_released_push default TRUE).
    const pushRows = notificationStore.filter(
      (n) => n.channel === 'push' && n.kind === NotificationKind.DRIP_RELEASED,
    );
    expect(pushRows.length).toBe(1);
  });

  it('DRIP_RELEASED in-app write is GATED by drip_released_inapp pref (false → no row)', async () => {
    const notificationStore: any[] = [];
    const realPrisma: any = {
      notificationPreferences: {
        findUnique: jest.fn(async () => ({
          user_id: 'client-1',
          muted: false,
          drip_released_inapp: false, // <-- buyer opted out
          drip_released_push: false,
          drip_released_email: false,
        })),
      },
      notification: {
        create: jest.fn(async ({ data }: any) => {
          const row = { id: `n-${notificationStore.length + 1}`, ...data };
          notificationStore.push(row);
          return row;
        }),
      },
      user: {
        findUnique: jest.fn(async () => ({ expo_push_token: null })),
      },
    };
    const state: MockPrismaState = {
      drops: [makeDrop()],
      purchases: [makePurchase()],
    };
    const cronMock = makeMockPrisma(state);
    const sharedPrisma: any = {
      ...cronMock,
      notificationPreferences: realPrisma.notificationPreferences,
      notification: realPrisma.notification,
      user: realPrisma.user,
    };
    const realNotifications = new NotificationsService(sharedPrisma);
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'mp-ok' });
    const cron = new DripDispatcherCron(sharedPrisma, makeRegistry(materialise), realNotifications);

    const stats = await cron.runOnce(NOW);

    // Content still delivered — opt-out doesn't un-deliver.
    expect(stats.delivered).toBe(1);
    expect(state.drops[0].status).toBe('delivered');
    // But zero notification rows because every channel is opted out.
    expect(notificationStore.length).toBe(0);
  });

  // PR-17 B1 — push_seq re-send: resolver-key bypass + notify suppression.
  //
  // Decision #5: an already-FIRED drop is IMMUTABLE; a coach "re-send
  // updated version" creates a FRESH ScheduledDrop row sharing the same
  // (client_purchase_id, content_id) pair but with push_seq > 0. Because
  // the resolver idempotency keys ride that STABLE pair, the cron must
  // pass ONLY the per-drop scheduledDropId (omitting the pair) for a
  // push_seq > 0 drop so the resolver produces a genuinely fresh delivery
  // instead of collapsing onto the cached original.
  it('push_seq === 0 (original) drop is materialised WITH the stable (clientPurchaseId, contentId) pair', async () => {
    const state: MockPrismaState = {
      drops: [makeDrop({ push_seq: 0 })],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'mp-original' });
    const cron = new DripDispatcherCron(
      prisma as any,
      makeRegistry(materialise),
      makeNotifications(),
    );

    const stats = await cron.runOnce(NOW);

    expect(stats.delivered).toBe(1);
    expect(materialise).toHaveBeenCalledTimes(1);
    const input = materialise.mock.calls[0][1];
    // Original drop: pair preserved so the resolver's PR-9 idempotency
    // ledger collapses any inline/cron race onto a single delivery.
    expect(input.clientPurchaseId).toBe('purchase-1');
    expect(input.contentId).toBe('content-1');
    expect(input.scheduledDropId).toBe('drop-1');
  });

  it('push_seq > 0 (re-send) drop is materialised WITHOUT the pair — only scheduledDropId — so it produces a FRESH delivery', async () => {
    const state: MockPrismaState = {
      drops: [
        makeDrop({
          id: 'drop-resend',
          push_seq: 1,
        }),
      ],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'mp-resend-fresh' });
    const cron = new DripDispatcherCron(
      prisma as any,
      makeRegistry(materialise),
      makeNotifications(),
    );

    const stats = await cron.runOnce(NOW);

    expect(stats.delivered).toBe(1);
    expect(materialise).toHaveBeenCalledTimes(1);
    const input = materialise.mock.calls[0][1];
    // Re-send: pair deliberately OMITTED (null) so the resolver does NOT
    // short-circuit to the cached original — the buyer gets the new
    // version. The per-drop scheduledDropId is still passed so the
    // resolver's per-drop fallback key keeps the re-send itself idempotent.
    expect(input.clientPurchaseId).toBeNull();
    expect(input.contentId).toBeNull();
    expect(input.scheduledDropId).toBe('drop-resend');
    expect(state.drops[0].materialised_ref).toBe('mp-resend-fresh');
    expect(state.drops[0].status).toBe('delivered');
  });

  it('notify suppression: a drop pre-stamped with alert_dispatched_at is delivered SILENTLY (no push / in-app send)', async () => {
    // B2 pre-stamps alert_dispatched_at at SEED time when the coach
    // toggles "notify" OFF. The cron must still materialise the content
    // but the dispatchBuyerAlert guard short-circuits the DRIP_RELEASED
    // push + in-app so the buyer is not announced.
    const preStamped = new Date(NOW.getTime() - 10 * 60 * 1000);
    const state: MockPrismaState = {
      drops: [makeDrop({ alert_dispatched_at: preStamped })],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'mp-silent' });
    const notifications = makeNotifications();
    const cron = new DripDispatcherCron(prisma as any, makeRegistry(materialise), notifications);

    const stats = await cron.runOnce(NOW);

    // Content delivered.
    expect(stats.delivered).toBe(1);
    expect(state.drops[0].status).toBe('delivered');
    expect(state.drops[0].materialised_ref).toBe('mp-silent');
    // But NO alert sent — guard short-circuited on the pre-set column.
    expect(notifications.createNotification).not.toHaveBeenCalled();
    expect(notifications.sendPush).not.toHaveBeenCalled();
    // Guard returns before the re-stamp, so the original timestamp is
    // preserved untouched.
    expect(state.drops[0].alert_dispatched_at).toEqual(preStamped);
  });

  it('notify suppression: a normal drop (alert_dispatched_at NULL) SENDS the alert and stamps the column', async () => {
    const state: MockPrismaState = {
      drops: [makeDrop({ alert_dispatched_at: null })],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'mp-loud' });
    const notifications = makeNotifications();
    const cron = new DripDispatcherCron(prisma as any, makeRegistry(materialise), notifications);

    const stats = await cron.runOnce(NOW);

    expect(stats.delivered).toBe(1);
    // Alert fully sent: push + 2 in-app/push channel rows.
    expect(notifications.sendPush).toHaveBeenCalledTimes(1);
    expect(notifications.createNotification).toHaveBeenCalledTimes(2);
    // And the column is now stamped so a later tick never re-pushes.
    expect(state.drops[0].alert_dispatched_at).toBeInstanceOf(Date);
  });

  it('seq-0 dedup intact: a forward-dated re-send drop is NOT picked up until due', async () => {
    // The widened unique key includes push_seq; the dispatcher gating is
    // unchanged, so a re-send seeded with a future fire_at must wait its
    // turn exactly like any other pending drop.
    const future = new Date(NOW.getTime() + 60 * 60 * 1000);
    const state: MockPrismaState = {
      drops: [
        makeDrop({
          id: 'drop-resend-future',
          push_seq: 2,
          fire_at: future,
        }),
      ],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn();
    const cron = new DripDispatcherCron(
      prisma as any,
      makeRegistry(materialise),
      makeNotifications(),
    );

    const stats = await cron.runOnce(NOW);

    expect(stats.claimed).toBe(0);
    expect(materialise).not.toHaveBeenCalled();
    expect(state.drops[0].status).toBe('pending');
  });

  // PR-18 B4 — ATOMIC duplicate-alert dedup.
  //
  // The pre-B4 guard read the in-memory `drop.alert_dispatched_at`
  // snapshot and only stamped the column AFTER the notification
  // attempts. A slow worker could send, then BEFORE stamping a
  // stale-claim reclaim worker (STALE_CLAIM_MS) loaded its OWN snapshot
  // (alert_dispatched_at still NULL) and sent the SAME push + in-app a
  // second time. B4 replaces that with an atomic conditional UPDATE
  // claim taken BEFORE any send:
  //   updateMany({ where:{ id, alert_dispatched_at: null }, data:{ alert_dispatched_at: now } })
  // Exactly one worker's UPDATE matches the NULL row (count===1) and
  // sends; every contender (sibling reclaim, safety sweep, or a
  // notify-off pre-stamped row) sees count===0 and skips.
  //
  // ---------------------------------------------------------------
  // TODO (future, OUT OF SCOPE here): DB-backed alert-race harness.
  // These unit tests assert the count-branch LOGIC against the
  // in-memory prisma mock, which serialises updateMany calls and
  // therefore proves the branch contract but NOT true concurrent
  // contention. A faithful race test requires a real transactional
  // store: spin up a throwaway Postgres, seed one ScheduledDrop with
  // alert_dispatched_at=NULL, open TWO real prisma connections, and
  // fire dispatchBuyerAlert() in parallel — exactly one connection's
  // conditional UPDATE must win (count===1) and the other must observe
  // count===0 and send nothing, with exactly one push + one in-app row
  // landing. That harness (test container / pg-mem with row locking)
  // is deliberately not built in this unit per the B4 brief; tracked
  // as a follow-up integration test.
  // ---------------------------------------------------------------
  it('alert dedup: first worker claims the alert (count===1) and sends; a second worker over the SAME drop sees count===0 and sends nothing', async () => {
    // One shared drop + shared prisma state — the second runOnce models
    // a stale-claim reclaim worker hitting the same row after the first
    // already claimed + stamped alert_dispatched_at.
    const state: MockPrismaState = {
      drops: [makeDrop({ alert_dispatched_at: null })],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'mp-dedup' });
    const notifications = makeNotifications();
    const cron = new DripDispatcherCron(prisma as any, makeRegistry(materialise), notifications);

    // First worker: delivers + wins the alert claim.
    const first = await cron.runOnce(NOW);
    expect(first.delivered).toBe(1);
    expect(state.drops[0].alert_dispatched_at).toBeInstanceOf(Date);
    const stampedAt = state.drops[0].alert_dispatched_at as Date;
    // Exactly one push + the in-app/push channel rows from the first send.
    expect(notifications.sendPush).toHaveBeenCalledTimes(1);
    expect(notifications.createNotification).toHaveBeenCalledTimes(2);

    // Second worker over the SAME (now-stamped) row: the alert claim
    // updateMany matches zero rows (alert_dispatched_at is no longer
    // NULL) so NO further notifications fire — the buyer is alerted ONCE.
    await (cron as any).dispatchBuyerAlert(
      { ...state.drops[0] },
      'client-1',
      new Date(NOW.getTime() + 6 * 60 * 1000),
    );
    expect(notifications.sendPush).toHaveBeenCalledTimes(1);
    expect(notifications.createNotification).toHaveBeenCalledTimes(2);
    // The original stamp is untouched (we never re-write on a count===0).
    expect(state.drops[0].alert_dispatched_at).toEqual(stampedAt);
  });

  it('alert dedup: the claim updateMany targets the row by id WHERE alert_dispatched_at IS NULL and stamps it BEFORE the send', async () => {
    // Verifies the atomic-claim shape itself: the gate is the DB write,
    // not the JS snapshot. The updateMany must run against the NULL
    // column, and the stamp must use the deterministic tick `now`.
    const state: MockPrismaState = {
      drops: [makeDrop({ alert_dispatched_at: null })],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'mp-claim' });
    const notifications = makeNotifications();
    const cron = new DripDispatcherCron(prisma as any, makeRegistry(materialise), notifications);

    await cron.runOnce(NOW);

    // Find the alert-claim updateMany call: where filters on the drop id
    // AND alert_dispatched_at === null, and stamps the column to NOW.
    const claimCall = prisma.scheduledDrop.updateMany.mock.calls.find(
      (c: any[]) =>
        c[0]?.where?.id === 'drop-1' &&
        'alert_dispatched_at' in (c[0]?.where ?? {}) &&
        c[0].where.alert_dispatched_at === null,
    );
    expect(claimCall).toBeDefined();
    expect(claimCall![0].data.alert_dispatched_at).toEqual(NOW);
    expect(state.drops[0].alert_dispatched_at).toEqual(NOW);
  });

  it('alert dedup: a notify-off PRE-STAMPED drop yields claim count===0 — content materialises but NO alert is sent and the seed stamp is preserved', async () => {
    // B2 pre-stamps alert_dispatched_at at SEED time when the coach
    // toggles "notify" OFF. The atomic claim's WHERE alert_dispatched_at
    // IS NULL matches zero rows, so the send is skipped and the original
    // seed timestamp is never overwritten.
    const preStamped = new Date(NOW.getTime() - 10 * 60 * 1000);
    const state: MockPrismaState = {
      drops: [makeDrop({ alert_dispatched_at: preStamped })],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'mp-notify-off' });
    const notifications = makeNotifications();
    const cron = new DripDispatcherCron(prisma as any, makeRegistry(materialise), notifications);

    const stats = await cron.runOnce(NOW);

    // Content delivered.
    expect(stats.delivered).toBe(1);
    expect(state.drops[0].status).toBe('delivered');
    expect(state.drops[0].materialised_ref).toBe('mp-notify-off');
    // NO alert: claim count was 0 because the column was non-NULL.
    expect(notifications.createNotification).not.toHaveBeenCalled();
    expect(notifications.sendPush).not.toHaveBeenCalled();
    // Seed stamp untouched (we never write on count===0).
    expect(state.drops[0].alert_dispatched_at).toEqual(preStamped);
  });

  it('alert dedup: a provider failure does NOT clear the stamp — the alert is never re-attempted as a duplicate', async () => {
    // The stamp is claimed BEFORE the send. If the notification provider
    // throws, delivery stays committed (decision #9) and the stamp is
    // NOT rolled back, so a later tick / reclaim sees count===0 and
    // never duplicates the alert.
    const state: MockPrismaState = {
      drops: [makeDrop({ alert_dispatched_at: null })],
      purchases: [makePurchase()],
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'mp-fail-alert' });
    const notifications = {
      createNotification: jest.fn().mockRejectedValue(new Error('expo blew up')),
      sendPush: jest.fn().mockRejectedValue(new Error('expo blew up')),
    } as any;
    const cron = new DripDispatcherCron(prisma as any, makeRegistry(materialise), notifications);

    const stats = await cron.runOnce(NOW);

    // Delivery committed despite the provider failure.
    expect(stats.delivered).toBe(1);
    expect(state.drops[0].status).toBe('delivered');
    // Stamp set (claimed up-front) and NOT cleared on failure.
    expect(state.drops[0].alert_dispatched_at).toEqual(NOW);

    // A second worker now sees count===0 and sends nothing more.
    const callsBefore = notifications.sendPush.mock.calls.length;
    await (cron as any).dispatchBuyerAlert(
      { ...state.drops[0] },
      'client-1',
      new Date(NOW.getTime() + 6 * 60 * 1000),
    );
    expect(notifications.sendPush.mock.calls.length).toBe(callsBefore);
  });

  it('parent ClientPurchase missing → drop canceled defensively, never re-tried', async () => {
    const state: MockPrismaState = {
      drops: [makeDrop()],
      purchases: [], // purchase row missing
    };
    const prisma = makeMockPrisma(state);
    const materialise = jest.fn();
    const cron = new DripDispatcherCron(
      prisma as any,
      makeRegistry(materialise),
      makeNotifications(),
    );

    const stats = await cron.runOnce(NOW);

    expect(stats).toEqual({
      claimed: 1,
      delivered: 0,
      retried: 0,
      failed_permanently: 0,
    });
    expect(state.drops[0].status).toBe('canceled');
    expect(materialise).not.toHaveBeenCalled();
  });

  // MEDIA-ARCHIVE-DRIP (#162-2 op 1): a refunded purchase keeps what it got; nothing more ships.
  const asPrisma = (mock: unknown) => mock as ConstructorParameters<typeof DripDispatcherCron>[0];
  it.each(['pending', 'dispatching'])(
    'LS-1190 B5: an ended one-time purchase cannot dispatch a %s paid drop',
    async (status) => {
      // Finite one-time plans normally retain paid + entitlement_active;
      // expiry ends their coached access (see endedPlanWhere), not a webhook.
      for (const expired of [false, true]) {
        const state: MockPrismaState = {
          drops: [
            makeDrop({
              status,
              locked_at:
                status === 'dispatching'
                  ? new Date(NOW.getTime() - __dripDispatcherConsts.STALE_CLAIM_MS - 60_000)
                  : null,
            }),
          ],
          purchases: [
            makePurchase({
              status: 'paid',
              billing_type: 'one_time',
              entitlement_active: true,
              access_expires_at: new Date(NOW.getTime() + (expired ? -1 : 1) * 86_400_000),
              dunning: null,
              client: { deleted_at: null },
              coach: { deleted_at: null },
            }),
          ],
        };
        const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'new-paid-assignment' });
        const notifications = makeNotifications();
        const cron = new DripDispatcherCron(
          asPrisma(makeMockPrisma(state)),
          makeRegistry(materialise),
          notifications,
        );
        await cron.runOnce(NOW);
        if (!expired) {
          expect(materialise).toHaveBeenCalledTimes(1);
          continue;
        }
        expect(materialise).not.toHaveBeenCalled();
        expect(notifications.sendPush).not.toHaveBeenCalled();
        expect(state.drops[0].status).not.toBe('delivered');
      }
    },
  );

  it.each([
    ['refunded', 'canceled:refund'],
    ['chargeback_lost', 'canceled:dispute'],
  ])(
    'a %s purchase: a drop that still reaches dispatch is canceled (%s), nothing is materialised',
    async (status, reason) => {
      const crashedAt = new Date(NOW.getTime() - __dripDispatcherConsts.STALE_CLAIM_MS - 60_000);
      const state: MockPrismaState = {
        // A claim stranded before the refund and a waiting drop the refund writer did not cancel.
        drops: [
          makeDrop({ status: 'dispatching', locked_at: crashedAt }),
          makeDrop({ id: 'drop-2', content_id: 'content-2' }),
        ],
        purchases: [makePurchase({ status })],
      };
      const materialise = jest.fn();
      const notifications = makeNotifications();
      const cron = new DripDispatcherCron(
        asPrisma(makeMockPrisma(state)),
        makeRegistry(materialise),
        notifications,
      );

      const stats = await cron.runOnce(NOW);

      expect(stats).toEqual({ claimed: 2, delivered: 0, retried: 0, failed_permanently: 0 });
      expect(state.drops.map((d) => [d.status, d.failure_reason, d.locked_at])).toEqual([
        ['canceled', reason, null],
        ['canceled', reason, null],
      ]);
      expect(materialise).not.toHaveBeenCalled();
      expect(notifications.sendPush).not.toHaveBeenCalled();
    },
  );

  it('a paid purchase still ships (the refund stop reads the purchase status only)', async () => {
    const state: MockPrismaState = {
      drops: [makeDrop()],
      purchases: [makePurchase({ status: 'paid' })],
    };
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'grant-1' });
    const cron = new DripDispatcherCron(
      asPrisma(makeMockPrisma(state)),
      makeRegistry(materialise),
      makeNotifications(),
    );
    expect((await cron.runOnce(NOW)).delivered).toBe(1);
    expect(state.drops[0].status).toBe('delivered');
  });

  it.each(['past_due', 'unpaid'])(
    'LS-PAYFAIL B3: a %s purchase locked at Day 10 receives no new paid drop',
    async (status) => {
      // tryLock deliberately keeps the subscription status for Stripe retries,
      // and revokes entitlement_active. Neither person has left or been deleted.
      const state: MockPrismaState = {
        drops: [makeDrop({ display_title: 'New coached week after lockout' })],
        purchases: [
          makePurchase({
            status,
            billing_type: 'recurring',
            entitlement_active: false,
            current_period_end: new Date(NOW.getTime() + 20 * 86_400_000),
            access_expires_at: new Date(NOW.getTime() + 21 * 86_400_000),
            client: { deleted_at: null },
            coach: { deleted_at: null },
          }),
        ],
      };
      const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'new-coached-plan' });
      const notifications = makeNotifications();
      const cron = new DripDispatcherCron(
        asPrisma(makeMockPrisma(state)),
        makeRegistry(materialise),
        notifications,
      );

      await cron.runOnce(NOW);

      // Retaining an already-delivered plan is not the same as creating a new
      // assignment and notifying the client after coached access was revoked.
      expect(materialise).not.toHaveBeenCalled();
      expect(notifications.sendPush).not.toHaveBeenCalled();
      expect(state.drops[0].status).not.toBe('delivered');
    },
  );

  const LOCKED = { status: 'active', locked_out_at: NOW };
  it.each([
    ['the lock revoked entitlement', { entitlement_active: false, dunning: LOCKED }],
    [
      'a Stripe resync re-set entitlement under the lock (F6)',
      { entitlement_active: true, dunning: LOCKED },
    ],
  ])(
    'PF-2-BE: %s: the drop is held with its attempts, then delivers once the client pays',
    async (_case, held) => {
      const purchase = makePurchase({ status: 'past_due', billing_type: 'recurring', ...held });
      const state: MockPrismaState = { drops: [makeDrop()], purchases: [purchase] };
      const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'week-3' });
      const notifications = makeNotifications();
      const cron = new DripDispatcherCron(
        asPrisma(makeMockPrisma(state)),
        makeRegistry(materialise),
        notifications,
      );

      await cron.runOnce(NOW);
      expect(materialise).not.toHaveBeenCalled();
      expect(notifications.sendPush).not.toHaveBeenCalled();
      expect(state.drops[0]).toMatchObject({
        status: 'pending',
        locked_at: null,
        attempt_count: 0,
      });
      // invoice.paid: the cycle resolves (locked_out_at cleared) and the plan is active again.
      Object.assign(purchase, {
        status: 'active',
        entitlement_active: true,
        dunning: { status: 'resolved', locked_out_at: null },
      });
      expect((await cron.runOnce(NOW)).delivered).toBe(1);
      expect(state.drops[0].status).toBe('delivered');
    },
  );

  it('PF-2-BE: grace days (an active, unlocked cycle on a past_due plan) still deliver', async () => {
    const state: MockPrismaState = {
      drops: [makeDrop()],
      purchases: [
        makePurchase({ status: 'past_due', dunning: { status: 'active', locked_out_at: null } }),
      ],
    };
    const materialise = jest.fn().mockResolvedValue({ materialisedRef: 'week-2' });
    const cron = new DripDispatcherCron(
      asPrisma(makeMockPrisma(state)),
      makeRegistry(materialise),
      makeNotifications(),
    );
    expect((await cron.runOnce(NOW)).delivered).toBe(1);
  });
});
