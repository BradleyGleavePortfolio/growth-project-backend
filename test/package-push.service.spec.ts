import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { SubCoachOutOfScopeError } from '../src/packages/asset-resolvers/assignable-asset-resolver.errors';
import { PackagesService } from '../src/packages/packages.service';
import { CoachPackageContentsController } from '../src/packages/package-contents.controller';
import {
  MAX_PUSH_AUDIENCE,
  PackagePushService,
  SHIPPED_STATUSES,
} from '../src/packages/package-push.service';

// PR-17 B2 tests — package PUSH / BACKFILL service. Hand-rolled prisma
// stubs in the PR-8 package-contents.service.spec.ts style. Covers
// (PR17_EXPANSION_PLAN.md §2.8):
//   - audience scoping (all / active / cohort)
//   - chunking (>500 buyers → multiple createMany calls in ONE tx)
//   - push_seq computation (push_existing → 0; resend → max+1)
//   - resend-vs-unique (skip set per G4)
//   - past-date 400
//   - idempotent replay no-op (skipDuplicates, deterministic push_seq)
//   - notify-suppression stamps alert_dispatched_at at seed time
//   - NO Stripe (resolver/prisma stubs never construct a billing client)
//   - cohort cross-tenant rejection (IDOR re-filter by package_id)
//   - push_seq>0 inline-materialise resolver-key bypass (resolver called
//     WITHOUT the (clientPurchaseId, contentId) pair)

// ─────────────────────────────────────────────────────────────────────────
// Stubs
// ─────────────────────────────────────────────────────────────────────────
// Minimal Prisma P2002 error shape the service's claimAndRun matches on
// (err instanceof Prisma.PrismaClientKnownRequestError && err.code==='P2002').
// We import the REAL class so the instanceof check passes.
import { Prisma } from '@prisma/client';
import { FakePrisma } from './support/dunning-v2-fake-prisma';

function makePrismaStub() {
  const packages: any[] = [];
  const contents: any[] = [];
  const purchases: any[] = [];
  const drops: any[] = [];
  // Generic idempotency ledger rows (WorkoutBuilderIdempotencyKey) keyed by
  // (user_id, route_key, idempotency_key). The push request-level claim
  // (claimAndRun) reuses this existing table (R2 P0).
  const idemRows: any[] = [];
  let idemSeq = 0;
  const createManyCalls: Array<{ count: number; chunkSize: number }> = [];
  // Set when ANY code path reaches for a Stripe/billing client on the stub —
  // the NO-Stripe test asserts this stays false.
  const stripeTouch = { touched: false };

  let dropSeq = 0;

  function matchScalar(rowVal: any, cond: any): boolean {
    if (cond === null) return rowVal === null || rowVal === undefined;
    if (typeof cond === 'object' && cond !== null) {
      if ('in' in cond) return (cond.in as any[]).includes(rowVal);
      if ('notIn' in cond) return !cond.notIn.includes(rowVal);
      if ('not' in cond) return rowVal !== cond.not;
      if ('lte' in cond) return rowVal != null && rowVal <= cond.lte;
      if ('gte' in cond) return rowVal != null && rowVal >= cond.gte;
      // A filter on a related row (ClientPurchase.client).
      return rowVal != null && filterMatch(rowVal, cond);
    }
    return rowVal === cond;
  }
  function filterMatch(row: any, where: any): boolean {
    if (!where) return true;
    return Object.entries(where).every(([k, v]) => matchScalar(row[k], v));
  }
  function project(row: any, select: any) {
    if (!select) return { ...row };
    const o: any = {};
    for (const k of Object.keys(select)) if (select[k]) o[k] = row[k];
    return o;
  }

  const dropClient = {
    findMany: jest.fn(async ({ where, select }: any) =>
      drops.filter((d) => filterMatch(d, where)).map((d) => project(d, select)),
    ),
    findFirst: jest.fn(async ({ where, select, orderBy }: any) => {
      let matches = drops.filter((d) => filterMatch(d, where));
      if (orderBy?.push_seq === 'desc') {
        matches = [...matches].sort((a, b) => b.push_seq - a.push_seq);
      }
      const row = matches[0] ?? null;
      return row ? project(row, select) : null;
    }),
    createMany: jest.fn(async ({ data, skipDuplicates }: any) => {
      const rows: any[] = Array.isArray(data) ? data : [data];
      let count = 0;
      for (const d of rows) {
        const dup = drops.find(
          (x) =>
            x.client_purchase_id === d.client_purchase_id &&
            x.content_id === d.content_id &&
            x.push_seq === (d.push_seq ?? 0),
        );
        if (dup) {
          if (!skipDuplicates) throw new Error('unique violation');
          continue;
        }
        dropSeq += 1;
        drops.push({
          id: `drop-${dropSeq}`,
          asset_revision_id: null,
          display_title: null,
          display_caption: null,
          fired_at: null,
          materialised_ref: null,
          attempt_count: 0,
          failure_reason: null,
          locked_at: null,
          next_retry_at: null,
          alert_dispatched_at: null,
          push_seq: 0,
          created_at: new Date(),
          updated_at: new Date(),
          ...d,
        });
        count += 1;
      }
      createManyCalls.push({ count, chunkSize: rows.length });
      return { count };
    }),
    update: jest.fn(async ({ where, data }: any) => {
      const row = drops.find((d) => d.id === where.id);
      if (!row) throw new Error('drop not found');
      const next = { ...data };
      if (next.attempt_count && typeof next.attempt_count === 'object') {
        next.attempt_count = row.attempt_count + next.attempt_count.increment;
      }
      Object.assign(row, next, { updated_at: new Date() });
      return { ...row };
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const matches = drops.filter((d) => filterMatch(d, where));
      for (const r of matches) Object.assign(r, data);
      return { count: matches.length };
    }),
  };

  const stub: any = {
    _packages: packages,
    _contents: contents,
    _purchases: purchases,
    _drops: drops,
    _createManyCalls: createManyCalls,
    _stripeTouch: stripeTouch,
    coachPackage: {
      findFirst: jest.fn(
        async ({ where }: any) => packages.find((p) => filterMatch(p, where)) ?? null,
      ),
    },
    coachPackageContent: {
      findFirst: jest.fn(async ({ where }: any) => {
        const row = contents.find((c) => filterMatch(c, where));
        return row ? { ...row } : null;
      }),
    },
    clientPurchase: {
      findMany: jest.fn(async ({ where }: any) =>
        purchases.filter((p) => filterMatch(p, where)).map((p) => ({ ...p })),
      ),
    },
    scheduledDrop: dropClient,
    // PACKAGE-DAYS-BE: nobody here has a time zone, so the clock is Los Angeles.
    notificationPreferences: { findUnique: jest.fn(async () => null) },
    coachProfile: { findUnique: jest.fn(async () => null) },
    user: { findUnique: jest.fn(async () => null) },
    // COACH-COUNT-BE: nobody here is on a program (test/rls/coach-count-rls.spec.ts holds that).
    workoutProgram: { findUnique: jest.fn(async () => ({ weeks: 4 })) },
    clientWorkoutAssignment: { findMany: jest.fn(async () => []) },
    $executeRaw: jest.fn(async () => 1),
    _idemRows: idemRows,
    workoutBuilderIdempotencyKey: {
      create: jest.fn(async ({ data }: any) => {
        const dup = idemRows.find(
          (r) =>
            r.user_id === data.user_id &&
            r.route_key === data.route_key &&
            r.idempotency_key === data.idempotency_key,
        );
        if (dup) {
          // Mimic the Postgres unique-violation Prisma surfaces as P2002.
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint', {
            code: 'P2002',
            clientVersion: 'test',
          } as any);
        }
        idemSeq += 1;
        const row = {
          id: `idem-${idemSeq}`,
          status: 'in_progress',
          response_json: null,
          status_code: null,
          ...data,
        };
        idemRows.push(row);
        return { ...row };
      }),
      findUnique: jest.fn(async ({ where }: any) => {
        const k = where.WorkoutBuilderIdempotencyKey_user_route_key_key;
        const row = idemRows.find(
          (r) =>
            r.user_id === k.user_id &&
            r.route_key === k.route_key &&
            r.idempotency_key === k.idempotency_key,
        );
        return row ? { ...row } : null;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = idemRows.find((r) => r.id === where.id);
        if (!row) throw new Error('idem row not found');
        Object.assign(row, data);
        return { ...row };
      }),
      delete: jest.fn(async ({ where }: any) => {
        const idx = idemRows.findIndex((r) => r.id === where.id);
        if (idx >= 0) idemRows.splice(idx, 1);
        return {};
      }),
    },
    // A getter that flags any attempt to use a Stripe/billing client. The
    // push path must NEVER reach for one.
    get billing() {
      stripeTouch.touched = true;
      return {};
    },
    get stripe() {
      stripeTouch.touched = true;
      return {};
    },
    $transaction: jest.fn(async (arg: any) => {
      if (typeof arg === 'function') {
        // Hand the same stub back as the tx-client — the service only uses
        // scheduledDrop on the tx handle.
        return arg(stub);
      }
      throw new Error('unexpected $transaction arg');
    }),
  };
  return stub;
}

function makeSubCoachStub(headMap: Record<string, string | null> = {}) {
  return {
    getHeadCoachIdForSubCoach: jest.fn(async (userId: string) => headMap[userId] ?? null),
  };
}

// Resolver registry stub — records every materialise() call so we can assert
// the resolver-key bypass and that NO Stripe client is ever touched.
function makeResolverStub() {
  const calls: any[] = [];
  let n = 0;
  return {
    _calls: calls,
    materialise: jest.fn(async (assetType: string, input: any) => {
      calls.push({ assetType, input });
      n += 1;
      return { materialisedRef: `ref-${n}` };
    }),
    // S-MWB (B-640-4): none of these fixtures is a whole-program asset.
    shouldDeferInline: jest.fn<Promise<boolean>, [string, unknown?]>(async () => false),
  };
}

function makeNotificationsStub() {
  return {
    createNotification: jest.fn(async () => ({ id: 'notif' })),
    sendPush: jest.fn(async () => undefined),
  };
}

// Seed helpers.
function seedPackage(prisma: any, p: { id: string; coach_id: string }) {
  prisma._packages.push({ id: p.id, coach_id: p.coach_id });
}
function seedContent(
  prisma: any,
  c: {
    id: string;
    package_id: string;
    asset_type?: string;
    asset_id?: string;
    cadence_kind?: string;
    cadence_payload?: any;
    display_title?: string | null;
  },
) {
  prisma._contents.push({
    id: c.id,
    package_id: c.package_id,
    asset_type: c.asset_type ?? 'auto_message',
    asset_id: c.asset_id ?? 'asset-1',
    asset_revision_id: null,
    cadence_kind: c.cadence_kind ?? 'immediate',
    cadence_payload: c.cadence_payload ?? {},
    display_title: c.display_title ?? 'Week 1',
    display_caption: null,
    display_order: 0,
    removed_at: null,
  });
}
function seedPurchase(
  prisma: any,
  p: {
    id: string;
    package_id: string;
    client_user_id?: string;
    coach_user_id?: string;
    entitlement_active?: boolean;
    status?: string;
    client?: { coach_id: string };
  },
) {
  prisma._purchases.push({
    id: p.id,
    package_id: p.package_id,
    client_user_id: p.client_user_id ?? `client-${p.id}`,
    coach_user_id: p.coach_user_id ?? 'coach-1',
    entitlement_active: p.entitlement_active ?? true,
    status: p.status ?? 'active',
    created_at: new Date('2026-01-01T00:00:00Z'),
    client: { role: 'student', deleted_at: null, coach_id: 'coach-1', ...p.client },
  });
}
function seedDrop(
  prisma: any,
  d: {
    client_purchase_id: string;
    content_id: string;
    status: string;
    push_seq?: number;
  },
) {
  prisma._drops.push({
    id: `seed-${prisma._drops.length + 1}`,
    client_purchase_id: d.client_purchase_id,
    content_id: d.content_id,
    asset_type: 'auto_message',
    asset_id: 'asset-1',
    asset_revision_id: null,
    cadence_kind: 'immediate',
    cadence_payload: {},
    display_title: 'Week 1',
    display_caption: null,
    fire_at: new Date('2026-01-01T00:00:00Z'),
    fired_at: new Date('2026-01-01T00:00:00Z'),
    status: d.status,
    materialised_ref: 'old-ref',
    attempt_count: 1,
    failure_reason: null,
    locked_at: null,
    next_retry_at: null,
    alert_dispatched_at: new Date('2026-01-01T00:00:00Z'),
    push_seq: d.push_seq ?? 0,
    created_at: new Date(),
    updated_at: new Date(),
  });
}

// A fire_at "today or later" the service accepts. Use far-future for
// forward-dated cases, now for due-now inline materialise.
const FUTURE = new Date(Date.now() + 7 * 24 * 3600 * 1000);

// ─────────────────────────────────────────────────────────────────────────
// Suite
// ─────────────────────────────────────────────────────────────────────────
describe('PackagePushService', () => {
  let prisma: ReturnType<typeof makePrismaStub>;
  let subCoach: ReturnType<typeof makeSubCoachStub>;
  let packages: PackagesService;
  let resolvers: ReturnType<typeof makeResolverStub>;
  let notifications: ReturnType<typeof makeNotificationsStub>;
  let svc: PackagePushService;

  beforeEach(() => {
    prisma = makePrismaStub();
    subCoach = makeSubCoachStub();
    packages = new PackagesService(prisma as any, subCoach as any);
    resolvers = makeResolverStub();
    notifications = makeNotificationsStub();
    svc = new PackagePushService(prisma as any, packages, resolvers as any, notifications as any);
    seedPackage(prisma, { id: 'pkg-1', coach_id: 'coach-1' });
    seedContent(prisma, { id: 'content-1', package_id: 'pkg-1' });
  });

  // ── SHIPPED_STATUSES constant (G4) ───────────────────────────────────
  it.each(['all', 'active', 'cohort'] as const)(
    'LS-1190 B2: inline %s push skips a locked purchase after F6 resync',
    async (audience) => {
      seedPurchase(prisma, { id: 'locked-plan', package_id: 'pkg-1', status: 'past_due' });
      seedPurchase(prisma, { id: 'live-plan', package_id: 'pkg-1', status: 'active' });
      // customer.subscription.updated has restored the bit, but no invoice
      // was paid and the persisted Day-10 lock remains authoritative.
      const store = new FakePrisma();
      for (const { client, ...p } of prisma._purchases) {
        store.seed('clientPurchase', p);
        store.seed('user', { id: p.client_user_id, ...client });
      }
      store.seed('dunningState', {
        id: 'locked-cycle',
        purchase_id: 'locked-plan',
        status: 'active',
        locked_out_at: new Date(Date.now() - 60_000),
      });
      prisma.clientPurchase.findMany = store.client().clientPurchase.findMany;
      const now = new Date();
      await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
        audience,
        cohortPurchaseIds: ['locked-plan', 'live-plan'],
        fireAt: now,
        mode: 'push_existing',
        notify: true,
      });

      expect(resolvers.materialise.mock.calls.map((call) => call[1].clientId)).toEqual([
        'client-live-plan',
      ]);
      expect(
        prisma._drops.filter(
          (d: { client_purchase_id: string; status: string }) =>
            d.client_purchase_id === 'locked-plan' && ['fired', 'delivered'].includes(d.status),
        ),
      ).toHaveLength(0);
    },
  );

  it('centralizes the shipped-status set as fired + delivered (G4)', () => {
    expect([...SHIPPED_STATUSES].sort()).toEqual(['delivered', 'fired']);
  });

  // ── IDOR / content existence ─────────────────────────────────────────
  it('a buyer who has left the coach is in no count and holds up nobody', async () => {
    const client = { coach_id: 'coach-2' };
    seedPurchase(prisma, { id: 'left', package_id: 'pkg-1', client });
    seedPurchase(prisma, { id: 'stays', package_id: 'pkg-1' });
    resolvers.materialise.mockImplementation(async (_type, { coachId, clientId }) => {
      if (clientId === 'client-left') throw new SubCoachOutOfScopeError(coachId, clientId);
      return { materialisedRef: 'ref' };
    });
    const how = { audience: 'all', mode: 'push_existing' } as const;
    await expect(svc.previewPush('coach-1', 'pkg-1', 'content-1', how)).resolves.toMatchObject({
      count: 1,
    });
    const press = { ...how, fireAt: new Date(), notify: false };
    await expect(
      svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', press),
    ).resolves.toEqual({ scheduled: 1, skipped: 0, already_on_program: 0 });
    expect(prisma._drops.map((d: any) => [d.client_purchase_id, d.status])).toEqual([
      ['stays', 'fired'],
    ]);
  });

  it("rejects a push to another coach's package (IDOR)", async () => {
    seedPackage(prisma, { id: 'pkg-2', coach_id: 'coach-2' });
    seedContent(prisma, { id: 'content-2', package_id: 'pkg-2' });
    await expect(
      svc.pushContentToExistingBuyers('coach-1', 'pkg-2', 'content-2', {
        audience: 'all',
        fireAt: FUTURE,
        mode: 'push_existing',
        notify: true,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('404s when the content row does not exist on the package', async () => {
    await expect(
      svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'missing', {
        audience: 'all',
        fireAt: FUTURE,
        mode: 'push_existing',
        notify: true,
      }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  // ── past-date 400 (#2/#6) ────────────────────────────────────────────
  it('rejects fire_at before the start of today with a 400', async () => {
    seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1' });
    const past = new Date(Date.now() - 2 * 24 * 3600 * 1000);
    await expect(
      svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
        audience: 'all',
        fireAt: past,
        mode: 'push_existing',
        notify: true,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  // PACKAGE-PIECES-KEPT-BE: "today" is the coach's day. The server's clock is UTC.
  describe('a piece sent today, by the midnight of the place the coach is in', () => {
    // [where and when, now, the midnight the coach picked]
    const today: Array<[string, string, string]> = [
      ['New York 19:30 on 12-23', '2026-12-24T00:30:00Z', '2026-12-23T05:00:00Z'],
      ['Los Angeles 16:30 on 12-23', '2026-12-24T00:30:00Z', '2026-12-23T08:00:00Z'],
      [
        'New York 23:59, the longest day (clocks go back)',
        '2026-11-02T04:59:00Z',
        '2026-11-01T04:00:00Z',
      ],
      [
        'New York 23:59, the shortest day (clocks go forward)',
        '2027-03-15T03:59:00Z',
        '2027-03-14T05:00:00Z',
      ],
      ['Sydney 11:00', '2026-12-23T00:00:00Z', '2026-12-22T13:00:00Z'],
      ['pin: 25 hours and 30 minutes back', '2026-12-24T06:30:00Z', '2026-12-23T05:00:00Z'],
      ['New York noon (pin)', '2026-12-23T17:00:00Z', '2026-12-23T05:00:00Z'],
    ];
    const past: Array<[string, string, string]> = [
      ["New York 03:00, yesterday's midnight", '2026-12-23T08:00:00Z', '2026-12-22T05:00:00Z'],
      ['26 hours and a minute back', '2026-12-24T07:01:00Z', '2026-12-23T05:00:00Z'],
      ['a week ago', '2026-12-23T17:00:00Z', '2026-12-16T05:00:00Z'],
    ];
    const push = (now: string, picked: string, key?: string) => {
      jest.useFakeTimers({
        now: new Date(now),
        doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
      });
      return svc.pushContentToExistingBuyers(
        'coach-1',
        'pkg-1',
        'content-1',
        { audience: 'all', fireAt: new Date(picked), mode: 'push_existing', notify: true },
        key,
      );
    };
    beforeEach(() => {
      seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1' });
      // The picked moment goes into the row as it is for every piece but a text (package-days.spec.ts, point 8).
      Object.assign(prisma._contents[0], { asset_type: 'pdf' });
    });
    afterEach(() => jest.useRealTimers());

    it.each(today)(
      '%s: accepted, sent, and the row keeps the date the coach picked',
      async (_where, now, picked) => {
        expect(await push(now, picked)).toEqual({
          scheduled: 1,
          skipped: 0,
          already_on_program: 0,
        });
        expect(prisma._drops).toHaveLength(1);
        expect(prisma._drops[0]).toMatchObject({ fire_at: new Date(picked), status: 'fired' });
      },
    );

    it('what waits for the dispatcher is due at its next tick', async () => {
      resolvers.shouldDeferInline.mockResolvedValue(true);
      await push(today[0][1], today[0][2]);
      expect(prisma._drops[0]).toMatchObject({ fire_at: new Date(today[0][2]), status: 'pending' });
      expect(prisma._drops[0].fire_at.getTime()).toBeLessThan(Date.now());
    });

    it('the same key twice still pushes once', async () => {
      const key = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
      const first = await push(today[0][1], today[0][2], key);
      expect(await push(today[0][1], today[0][2], key)).toEqual(first);
      expect(prisma._drops).toHaveLength(1);
      expect(resolvers.materialise).toHaveBeenCalledTimes(1);
    });

    it.each(past)('pin: %s is refused with the same code', async (_what, now, picked) => {
      const err = await push(now, picked).then(
        () => null,
        (e: BadRequestException) => e,
      );
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err!.getResponse()).toEqual({
        error: 'FIRE_AT_IN_PAST',
        message: 'fire_at must be today or later',
      });
      expect(prisma._drops).toHaveLength(0);
    });
  });

  // ── audience scoping (#1 / §2.6) ─────────────────────────────────────
  describe('audience scoping', () => {
    beforeEach(() => {
      seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1', entitlement_active: true });
      seedPurchase(prisma, { id: 'p2', package_id: 'pkg-1', entitlement_active: false });
      seedPurchase(prisma, { id: 'p3', package_id: 'pkg-1', entitlement_active: true });
    });

    it('all → every purchase for the package', async () => {
      const res = await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
        audience: 'all',
        fireAt: FUTURE,
        mode: 'push_existing',
        notify: true,
      });
      expect(res.scheduled).toBe(3);
    });

    it('active → only entitlement_active purchases', async () => {
      const res = await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
        audience: 'active',
        fireAt: FUTURE,
        mode: 'push_existing',
        notify: true,
      });
      expect(res.scheduled).toBe(2);
    });

    it('cohort → only the listed purchase ids', async () => {
      const res = await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
        audience: 'cohort',
        cohortPurchaseIds: ['p1'],
        fireAt: FUTURE,
        mode: 'push_existing',
        notify: true,
      });
      expect(res.scheduled).toBe(1);
    });

    // MEDIA-ARCHIVE-DRIP (#162-2 op 1): a refund stops what is not yet delivered, so no
    // audience seeds a new drop on a refunded or lost-dispute purchase.
    it.each(['all', 'cohort'] as const)(
      '%s → skips refunded and lost-dispute purchases',
      async (audience) => {
        seedPurchase(prisma, {
          id: 'p-refunded',
          package_id: 'pkg-1',
          entitlement_active: false,
          status: 'refunded',
        });
        seedPurchase(prisma, {
          id: 'p-dispute',
          package_id: 'pkg-1',
          entitlement_active: false,
          status: 'chargeback_lost',
        });
        const res = await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
          audience,
          cohortPurchaseIds: audience === 'cohort' ? ['p1', 'p-refunded', 'p-dispute'] : undefined,
          fireAt: FUTURE,
          mode: 'push_existing',
          notify: true,
        });
        expect(res.scheduled).toBe(audience === 'all' ? 3 : 1);
        const seeded = prisma._drops.map((d: any) => d.client_purchase_id);
        expect(seeded).not.toContain('p-refunded');
        expect(seeded).not.toContain('p-dispute');
      },
    );
  });

  // ── cohort cross-tenant rejection (IDOR re-filter by package_id) ─────
  it('cohort ignores purchase ids that belong to another package', async () => {
    seedPackage(prisma, { id: 'pkg-2', coach_id: 'coach-2' });
    seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1' });
    // p-foreign belongs to pkg-2 — a coach-1 push must NOT reach it.
    seedPurchase(prisma, { id: 'p-foreign', package_id: 'pkg-2' });
    const res = await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
      audience: 'cohort',
      cohortPurchaseIds: ['p1', 'p-foreign'],
      fireAt: FUTURE,
      mode: 'push_existing',
      notify: true,
    });
    // Only p1 (in pkg-1) is seeded; p-foreign is filtered out by package_id.
    expect(res.scheduled).toBe(1);
    const seeded = prisma._drops.map((d: any) => d.client_purchase_id);
    expect(seeded).toEqual(['p1']);
  });

  // ── push_seq computation + resend-vs-unique (G4 / #5) ────────────────
  describe('push_seq computation & resend-vs-unique', () => {
    it('push_existing skips buyers with ANY existing drop, seeds seq 0 for the rest', async () => {
      seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1' }); // already has a drop
      seedPurchase(prisma, { id: 'p2', package_id: 'pkg-1' }); // fresh
      seedDrop(prisma, { client_purchase_id: 'p1', content_id: 'content-1', status: 'delivered' });
      const res = await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
        audience: 'all',
        fireAt: FUTURE,
        mode: 'push_existing',
        notify: true,
      });
      expect(res.scheduled).toBe(1);
      expect(res.skipped).toBe(1);
      const newRow = prisma._drops.find(
        (d: any) => d.client_purchase_id === 'p2' && d.content_id === 'content-1',
      );
      expect(newRow.push_seq).toBe(0);
    });

    it('resend targets only buyers whose latest drop is shipped, at push_seq=max+1', async () => {
      seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1' }); // delivered → resend
      seedPurchase(prisma, { id: 'p2', package_id: 'pkg-1' }); // pending → skip
      seedPurchase(prisma, { id: 'p3', package_id: 'pkg-1' }); // no drop → skip
      seedDrop(prisma, {
        client_purchase_id: 'p1',
        content_id: 'content-1',
        status: 'delivered',
        push_seq: 0,
      });
      seedDrop(prisma, {
        client_purchase_id: 'p2',
        content_id: 'content-1',
        status: 'pending',
        push_seq: 0,
      });
      const res = await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
        audience: 'all',
        fireAt: FUTURE,
        mode: 'resend',
        notify: true,
      });
      expect(res.scheduled).toBe(1);
      expect(res.skipped).toBe(2);
      const resendRow = prisma._drops.find(
        (d: any) => d.client_purchase_id === 'p1' && d.push_seq === 1,
      );
      expect(resendRow).toBeTruthy();
      expect(resendRow.status).toBe('pending');
    });

    it('resend off an already-resent drop computes max+1 (seq 2)', async () => {
      seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1' });
      seedDrop(prisma, {
        client_purchase_id: 'p1',
        content_id: 'content-1',
        status: 'fired',
        push_seq: 0,
      });
      seedDrop(prisma, {
        client_purchase_id: 'p1',
        content_id: 'content-1',
        status: 'delivered',
        push_seq: 1,
      });
      const res = await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
        audience: 'all',
        fireAt: FUTURE,
        mode: 'resend',
        notify: true,
      });
      expect(res.scheduled).toBe(1);
      const row = prisma._drops.find((d: any) => d.client_purchase_id === 'p1' && d.push_seq === 2);
      expect(row).toBeTruthy();
    });
  });

  // ── chunking (decision #7) ───────────────────────────────────────────
  it('seeds >500 buyers in chunked createMany calls inside ONE transaction', async () => {
    for (let i = 0; i < 1201; i++) {
      seedPurchase(prisma, { id: `pp${i}`, package_id: 'pkg-1' });
    }
    const res = await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
      audience: 'all',
      fireAt: FUTURE,
      mode: 'push_existing',
      notify: true,
    });
    expect(res.scheduled).toBe(1201);
    // Exactly ONE $transaction opened.
    expect((prisma as any).$transaction).toHaveBeenCalledTimes(1);
    // 1201 rows → 3 chunks of <=500.
    const chunkSizes = (prisma as any)._createManyCalls.map((c: any) => c.chunkSize);
    expect(chunkSizes).toEqual([500, 500, 201]);
  });

  // ── idempotent replay no-op (#8 / R2 P0) ─────────────────────────────
  it('a replayed push_existing with the SAME idempotency key returns the CACHED result and inserts no new rows', async () => {
    seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1' });
    seedPurchase(prisma, { id: 'p2', package_id: 'pkg-1' });
    const first = await svc.pushContentToExistingBuyers(
      'coach-1',
      'pkg-1',
      'content-1',
      { audience: 'all', fireAt: FUTURE, mode: 'push_existing', notify: true },
      'idem-key-1',
    );
    expect(first.scheduled).toBe(2);
    const dropCountAfterFirst = prisma._drops.length;

    const replay = await svc.pushContentToExistingBuyers(
      'coach-1',
      'pkg-1',
      'content-1',
      { audience: 'all', fireAt: FUTURE, mode: 'push_existing', notify: true },
      'idem-key-1',
    );
    // The request-level claim is 'completed' → the replay returns the CACHED
    // { scheduled: 2, skipped: 0 } WITHOUT re-running the mutation. No new
    // rows are inserted and the audience is never even re-resolved.
    expect(prisma._drops.length).toBe(dropCountAfterFirst);
    expect(replay.scheduled).toBe(2);
    expect(replay.skipped).toBe(0);
    expect((prisma as any).clientPurchase.findMany).toHaveBeenCalledTimes(1);
  });

  // ── R2 P0: resend replay after seq-1 fired is a TRUE no-op (no seq-2) ─
  it('a due-now resend replayed with the SAME key after seq-1 fired mints NO seq-2 and re-materialises NOTHING (cached result)', async () => {
    seedPurchase(prisma, {
      id: 'p1',
      package_id: 'pkg-1',
      client_user_id: 'cl1',
      coach_user_id: 'coach-1',
    });
    // Buyer already has a shipped (delivered) original at seq 0 → resend.
    seedDrop(prisma, {
      client_purchase_id: 'p1',
      content_id: 'content-1',
      status: 'delivered',
      push_seq: 0,
    });

    // First resend, due NOW → seeds seq 1 and materialises it inline (fired).
    const first = await svc.pushContentToExistingBuyers(
      'coach-1',
      'pkg-1',
      'content-1',
      { audience: 'all', fireAt: new Date(), mode: 'resend', notify: true },
      'resend-key-1',
    );
    expect(first.scheduled).toBe(1);
    const seq1 = prisma._drops.find((d: any) => d.client_purchase_id === 'p1' && d.push_seq === 1);
    expect(seq1).toBeTruthy();
    expect(seq1.status).toBe('fired');
    expect(resolvers.materialise).toHaveBeenCalledTimes(1);
    const dropCountAfterFirst = prisma._drops.length;

    // Replay the SAME request/key AFTER seq-1 fired. The OLD bug minted a
    // fresh seq-2 (maxSeq+1 off the just-shipped seq-1). With the request-
    // level claim, the replay returns the CACHED result and never runs the
    // body → NO seq-2 row, NO second materialise.
    const replay = await svc.pushContentToExistingBuyers(
      'coach-1',
      'pkg-1',
      'content-1',
      { audience: 'all', fireAt: new Date(), mode: 'resend', notify: true },
      'resend-key-1',
    );
    expect(replay).toEqual(first);
    expect(prisma._drops.length).toBe(dropCountAfterFirst);
    const seq2 = prisma._drops.find((d: any) => d.client_purchase_id === 'p1' && d.push_seq === 2);
    expect(seq2).toBeUndefined();
    // No SECOND materialise call (still exactly the one from the first push).
    expect(resolvers.materialise).toHaveBeenCalledTimes(1);
  });

  // ── R2 P0: concurrent same-key (in_progress) → 409 ───────────────────
  it('a concurrent same-key push whose claim is still in_progress is rejected with a 409', async () => {
    seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1' });
    // Pre-seed an in_progress claim for the same (user, route, key) to model
    // a request that is mid-flight.
    (prisma as any)._idemRows.push({
      id: 'idem-pre',
      user_id: 'coach-1',
      route_key: 'package-push:pkg-1:content-1',
      idempotency_key: 'concurrent-key',
      status: 'in_progress',
      response_json: null,
      status_code: null,
    });
    await expect(
      svc.pushContentToExistingBuyers(
        'coach-1',
        'pkg-1',
        'content-1',
        { audience: 'all', fireAt: FUTURE, mode: 'push_existing', notify: true },
        'concurrent-key',
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    // The mutation never ran → no drops were seeded.
    expect(prisma._drops.length).toBe(0);
  });

  // ── R2 P0: a different content with the SAME key is independent ───────
  it('the same idempotency key for a DIFFERENT content is independent (distinct routeKey)', async () => {
    seedContent(prisma, { id: 'content-2', package_id: 'pkg-1' });
    seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1' });
    const a = await svc.pushContentToExistingBuyers(
      'coach-1',
      'pkg-1',
      'content-1',
      { audience: 'all', fireAt: FUTURE, mode: 'push_existing', notify: true },
      'shared-key',
    );
    const b = await svc.pushContentToExistingBuyers(
      'coach-1',
      'pkg-1',
      'content-2',
      { audience: 'all', fireAt: FUTURE, mode: 'push_existing', notify: true },
      'shared-key',
    );
    // Both run (different routeKey) → a drop seeded for each content.
    expect(a.scheduled).toBe(1);
    expect(b.scheduled).toBe(1);
    expect(prisma._drops.length).toBe(2);
  });

  // ── R2 P2: audience cap ──────────────────────────────────────────────
  it('rejects a push whose resolved audience exceeds MAX_PUSH_AUDIENCE with a 400 (AUDIENCE_TOO_LARGE)', async () => {
    for (let i = 0; i < MAX_PUSH_AUDIENCE + 1; i++) {
      seedPurchase(prisma, { id: `big${i}`, package_id: 'pkg-1' });
    }
    await expect(
      svc.pushContentToExistingBuyers(
        'coach-1',
        'pkg-1',
        'content-1',
        { audience: 'all', fireAt: FUTURE, mode: 'push_existing', notify: true },
        'cap-key-over',
      ),
    ).rejects.toMatchObject({
      response: { error: 'AUDIENCE_TOO_LARGE' },
    });
    // No drops seeded; the cap fires before the seed tx.
    expect(prisma._drops.length).toBe(0);
  });

  it('an audience exactly AT the cap proceeds', async () => {
    for (let i = 0; i < MAX_PUSH_AUDIENCE; i++) {
      seedPurchase(prisma, { id: `atcap${i}`, package_id: 'pkg-1' });
    }
    const res = await svc.pushContentToExistingBuyers(
      'coach-1',
      'pkg-1',
      'content-1',
      { audience: 'all', fireAt: FUTURE, mode: 'push_existing', notify: true },
      'cap-key-at',
    );
    expect(res.scheduled).toBe(MAX_PUSH_AUDIENCE);
  });

  // ── notify suppression stamps alert_dispatched_at (#9) ───────────────
  it('notify=false stamps alert_dispatched_at at seed time and sends NO inline alert', async () => {
    // PACKAGE-WORDS-BE: a message has no such alert at all, so this case sends a meal plan.
    prisma._contents[0].asset_type = 'meal_plan';
    seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1' });
    // due-now so inline materialise runs; notify false must still suppress.
    const res = await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
      audience: 'all',
      fireAt: new Date(),
      mode: 'push_existing',
      notify: false,
    });
    expect(res.scheduled).toBe(1);
    const row = prisma._drops.find((d: any) => d.client_purchase_id === 'p1');
    expect(row.alert_dispatched_at).not.toBeNull();
    // No buyer push/in-app was sent.
    expect(notifications.createNotification).not.toHaveBeenCalled();
    expect(notifications.sendPush).not.toHaveBeenCalled();
  });

  it('notify=true leaves alert_dispatched_at NULL at seed for a forward-dated push (cron alerts later)', async () => {
    seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1' });
    await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
      audience: 'all',
      fireAt: FUTURE,
      mode: 'push_existing',
      notify: true,
    });
    const row = prisma._drops.find((d: any) => d.client_purchase_id === 'p1');
    // Forward-dated, not materialised inline → alert_dispatched_at stays NULL
    // so the cron fires DRIP_RELEASED when it delivers.
    expect(row.alert_dispatched_at).toBeNull();
  });

  // ── NO Stripe (decision #7 / watchpoint §6.3) ────────────────────────
  it('never touches a Stripe / billing client on the push path', async () => {
    seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1' });
    await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
      audience: 'all',
      fireAt: new Date(),
      mode: 'push_existing',
      notify: true,
    });
    expect((prisma as any)._stripeTouch.touched).toBe(false);
  });

  // ── resolver-key bypass (#5, the single most fragile rule) ───────────
  describe('resolver-key bypass on inline due-now materialise', () => {
    it('push_seq===0 backfill → resolver called WITH the (clientPurchaseId, contentId) pair', async () => {
      seedPurchase(prisma, {
        id: 'p1',
        package_id: 'pkg-1',
        client_user_id: 'cl1',
        coach_user_id: 'coach-1',
      });
      await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
        audience: 'all',
        fireAt: new Date(),
        mode: 'push_existing',
        notify: true,
      });
      expect(resolvers.materialise).toHaveBeenCalledTimes(1);
      const input = resolvers._calls[0].input;
      expect(input.clientPurchaseId).toBe('p1');
      expect(input.contentId).toBe('content-1');
      expect(input.scheduledDropId).toBeTruthy();
    });

    it('push_seq>0 resend → resolver called WITHOUT the pair (scheduledDropId only) for a FRESH delivery', async () => {
      seedPurchase(prisma, {
        id: 'p1',
        package_id: 'pkg-1',
        client_user_id: 'cl1',
        coach_user_id: 'coach-1',
      });
      // Existing shipped drop so resend lands at push_seq=1.
      seedDrop(prisma, {
        client_purchase_id: 'p1',
        content_id: 'content-1',
        status: 'delivered',
        push_seq: 0,
      });
      await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
        audience: 'all',
        fireAt: new Date(),
        mode: 'resend',
        notify: true,
      });
      expect(resolvers.materialise).toHaveBeenCalledTimes(1);
      const input = resolvers._calls[0].input;
      // The pair MUST be omitted so the resolver does not collapse to the
      // cached marker/ledger result — this is the fresh-delivery guarantee.
      expect(input.clientPurchaseId).toBeNull();
      expect(input.contentId).toBeNull();
      expect(input.scheduledDropId).toBeTruthy();
    });

    it('S-MWB B-640-4: a due-now push of a whole program to many buyers copies NOTHING inside the push transaction; every drop stays pending for the dispatcher (own transaction per buyer) and no inline alert fires', async () => {
      seedContent(prisma, {
        id: 'content-prog',
        package_id: 'pkg-1',
        asset_type: 'workout_program',
      });
      for (let i = 0; i < 40; i += 1) {
        seedPurchase(prisma, {
          id: `pp${i}`,
          package_id: 'pkg-1',
          client_user_id: `cl${i}`,
          coach_user_id: 'coach-1',
        });
      }
      resolvers.shouldDeferInline.mockImplementation(
        async (assetType: string) => assetType === 'workout_program',
      );
      const res = await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-prog', {
        audience: 'all',
        fireAt: new Date(),
        mode: 'push_existing',
        notify: true,
      });
      expect(res.scheduled).toBe(40);
      // C-640-13: decided once per asset for the whole push, not per buyer.
      expect(resolvers.shouldDeferInline).toHaveBeenCalledTimes(1);
      expect(resolvers.materialise).not.toHaveBeenCalled();
      const rows = prisma._drops.filter((d: any) => d.content_id === 'content-prog');
      expect(rows).toHaveLength(40);
      for (const row of rows) {
        expect(row.status).toBe('pending');
        expect(row.materialised_ref).toBeNull();
      }
      expect(notifications.createNotification).not.toHaveBeenCalled();
    });

    it('forward-dated push does NOT materialise inline (cron handles it)', async () => {
      seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1' });
      await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
        audience: 'all',
        fireAt: FUTURE,
        mode: 'push_existing',
        notify: true,
      });
      expect(resolvers.materialise).not.toHaveBeenCalled();
      const row = prisma._drops.find((d: any) => d.client_purchase_id === 'p1');
      expect(row.status).toBe('pending');
      expect(row.materialised_ref).toBeNull();
    });
  });

  // ── immutable fired drop (watchpoint §6.5) ───────────────────────────
  it('resend leaves the original shipped row byte-identical (new row at max+1)', async () => {
    seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1', client_user_id: 'cl1' });
    seedDrop(prisma, {
      client_purchase_id: 'p1',
      content_id: 'content-1',
      status: 'delivered',
      push_seq: 0,
    });
    const original = { ...prisma._drops[0] };
    await svc.pushContentToExistingBuyers('coach-1', 'pkg-1', 'content-1', {
      audience: 'all',
      fireAt: new Date(),
      mode: 'resend',
      notify: true,
    });
    const stillOriginal = prisma._drops.find((d: any) => d.push_seq === 0);
    expect(stillOriginal.materialised_ref).toBe(original.materialised_ref);
    expect(stillOriginal.status).toBe('delivered');
    expect(stillOriginal.id).toBe(original.id);
  });

  // ── preview endpoint (pure read, §2.1) ───────────────────────────────
  describe('previewPush', () => {
    it('push_existing → count of buyers with no drop; already_delivered counts shipped', async () => {
      seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1' });
      seedPurchase(prisma, { id: 'p2', package_id: 'pkg-1' });
      seedPurchase(prisma, { id: 'p3', package_id: 'pkg-1' });
      seedDrop(prisma, { client_purchase_id: 'p1', content_id: 'content-1', status: 'delivered' });
      const res = await svc.previewPush('coach-1', 'pkg-1', 'content-1', {
        audience: 'all',
        mode: 'push_existing',
      });
      // p2, p3 have no drop → count 2; p1 shipped → already_delivered 1.
      expect(res.count).toBe(2);
      expect(res.already_delivered).toBe(1);
    });

    it('resend → count of buyers whose latest drop is shipped', async () => {
      seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1' });
      seedPurchase(prisma, { id: 'p2', package_id: 'pkg-1' });
      seedDrop(prisma, { client_purchase_id: 'p1', content_id: 'content-1', status: 'fired' });
      seedDrop(prisma, { client_purchase_id: 'p2', content_id: 'content-1', status: 'pending' });
      const res = await svc.previewPush('coach-1', 'pkg-1', 'content-1', {
        audience: 'all',
        mode: 'resend',
      });
      expect(res.count).toBe(1);
      expect(res.already_delivered).toBe(1);
    });

    it("preview rejects another coach's package (IDOR)", async () => {
      seedPackage(prisma, { id: 'pkg-2', coach_id: 'coach-2' });
      seedContent(prisma, { id: 'content-2', package_id: 'pkg-2' });
      await expect(
        svc.previewPush('coach-1', 'pkg-2', 'content-2', {
          audience: 'all',
          mode: 'push_existing',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });

  // ── R2 P0: controller Idempotency-Key validation (#8, R19) ──────────
  // The POST push route REQUIRES a valid UUID Idempotency-Key. A missing or
  // non-UUID key is a 400 BEFORE any service work. We exercise the real
  // controller method directly with a stubbed PackagesService
  // (resolveEffectiveCoachId) + the real push service.
  describe('POST push Idempotency-Key validation', () => {
    let controller: CoachPackageContentsController;
    const VALID_KEY = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
    const req = { user: { id: 'coach-1' } } as any;
    const body = {
      audience: 'all',
      fire_at: FUTURE.toISOString(),
      mode: 'push_existing',
      notify: true,
    };

    beforeEach(() => {
      jest.spyOn(packages, 'resolveEffectiveCoachId').mockResolvedValue('coach-1');
      controller = new CoachPackageContentsController(packages, {} as any, svc);
      seedPurchase(prisma, { id: 'p1', package_id: 'pkg-1' });
    });

    it('rejects a MISSING Idempotency-Key with a 400', async () => {
      await expect(
        controller.pushToExisting(req, 'pkg-1', 'content-1', body, undefined),
      ).rejects.toMatchObject({
        response: { error: 'INVALID_IDEMPOTENCY_KEY' },
      });
      expect(prisma._drops.length).toBe(0);
    });

    it('rejects a NON-UUID Idempotency-Key with a 400', async () => {
      await expect(
        controller.pushToExisting(req, 'pkg-1', 'content-1', body, 'not-a-uuid'),
      ).rejects.toMatchObject({
        response: { error: 'INVALID_IDEMPOTENCY_KEY' },
      });
      expect(prisma._drops.length).toBe(0);
    });

    it('accepts a valid UUID Idempotency-Key and schedules the push', async () => {
      const res = await controller.pushToExisting(req, 'pkg-1', 'content-1', body, VALID_KEY);
      expect(res.scheduled).toBe(1);
      expect(res.audience).toBe('all');
    });
  });
});
