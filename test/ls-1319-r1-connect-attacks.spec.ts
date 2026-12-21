// LS-1319-1 (checker seat LS, round 1) attack cases for growth-project-backend#1319
// (CONNECT-FOLLOWUP-BE, ruling OR-1221-K1). Evidence only: every case is green at
// the PR head cb24de3f. Two cases (X9) pin a residual race as it is today.
//
// The Stripe fake here models the idempotency layer the way Stripe's public page
// describes it (docs.stripe.com/api/idempotent_requests): a key replays the first
// saved answer (a 500 included) for at least 24 hours, a request that overlaps
// another one with the same key is refused with a 409 and not saved, a 429 is not
// saved, and a key reused with other parameters is refused.
import 'reflect-metadata';
import { HttpException, Logger } from '@nestjs/common';
import { BillingService } from '../src/billing/billing.service';
import { CoachConnectController } from '../src/coach-connect/coach-connect.controller';
import { CoachConnectService } from '../src/coach-connect/coach-connect.service';
import { isConnectAccountReadyForCheckout } from '../src/connect/connect-readiness';
import { ConnectController } from '../src/connect/connect.controller';
import { ConnectService } from '../src/connect/connect.service';
import { StripeConnectApiError } from '../src/connect/stripe-connect-api.service';

type Row = Record<string, any>;

const COACH = '33333333-3333-4333-8333-333333333333';
const OTHER_COACH = '44444444-4444-4444-8444-444444444444';
const OLD = 'acct_1LsOldClosed';
const DAY_MS = 24 * 60 * 60 * 1000;

function freshExpress(id: string, country = 'US') {
  return {
    id,
    object: 'account',
    type: 'express',
    country,
    default_currency: country === 'GB' ? 'gbp' : 'usd',
    charges_enabled: false,
    payouts_enabled: false,
    details_submitted: false,
    requirements: { currently_due: ['external_account'], past_due: [], disabled_reason: null },
  };
}

function readyAnswer(id: string) {
  return {
    ...freshExpress(id),
    charges_enabled: true,
    payouts_enabled: true,
    details_submitted: true,
    requirements: { currently_due: [], past_due: [], disabled_reason: null },
  };
}

function disconnectedRow(over: Row = {}): Row {
  return {
    id: 'ca-1',
    coach_user_id: COACH,
    stripe_account_id: OLD,
    country: 'US',
    default_currency: 'usd',
    charges_enabled: false,
    payouts_enabled: false,
    details_submitted: true,
    requirements_due: { currently_due: [], past_due: [] },
    disabled_reason: null,
    deauthorized_at: new Date('2026-12-20T10:00:00Z'),
    created_at: new Date('2026-11-01T00:00:00Z'),
    updated_at: new Date('2026-12-20T10:00:00Z'),
    ...over,
  };
}

const notNull = (v: unknown) =>
  !!v && typeof v === 'object' && 'not' in v && (v as { not: unknown }).not === null;
const matches = (row: Row, where: Row) =>
  Object.entries(where).every(([k, v]) => (notNull(v) ? row[k] != null : row[k] === v));

/** In-memory Prisma with the two unique columns enforced. */
function makePrisma(rows: Row[], email: string | null = 'saved-email-value') {
  let tick = Date.parse('2026-12-21T00:00:00Z');
  const stamp = () => new Date((tick += 1000));
  const unique = (r: Row) => {
    for (const col of ['stripe_account_id', 'coach_user_id']) {
      if (rows.filter((x) => x[col] === r[col]).length > 1) {
        throw Object.assign(new Error(`Unique constraint failed on ${col}`), { code: 'P2002' });
      }
    }
  };
  const processed: Row[] = [];
  const stub: Row = {
    _rows: rows,
    user: {
      findUnique: jest.fn(async ({ where }: { where: Row }) =>
        where.id === COACH || where.id === OTHER_COACH ? { id: where.id, email } : null,
      ),
    },
    connectAccount: {
      findUnique: jest.fn(async ({ where }: { where: Row }) => {
        const r = rows.find((x) => matches(x, where));
        return r ? { ...r } : null;
      }),
      create: jest.fn(async ({ data }: { data: Row }) => {
        const r: Row = {
          id: `ca-${rows.length + 1}`,
          deauthorized_at: null,
          created_at: stamp(),
          updated_at: stamp(),
          ...data,
        };
        rows.push(r);
        unique(r);
        return { ...r };
      }),
      update: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const r = rows.find((x) => matches(x, where));
        if (!r) throw Object.assign(new Error('Record to update not found.'), { code: 'P2025' });
        Object.assign(r, data, { updated_at: stamp() });
        return { ...r };
      }),
      updateMany: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const hit = rows.filter((x) => matches(x, where));
        for (const r of hit) {
          Object.assign(r, data, { updated_at: stamp() });
          unique(r);
        }
        return { count: hit.length };
      }),
    },
    stripeProcessedEvent: {
      findUnique: jest.fn(
        async ({ where }: { where: Row }) =>
          processed.find((e) => e.stripe_event_id === where.stripe_event_id) ?? null,
      ),
      updateMany: jest.fn(async () => ({ count: 1 })),
      create: jest.fn(async ({ data }: { data: Row }) => {
        processed.push({ ...data });
        return data;
      }),
    },
    coachProfile: { findFirst: jest.fn(async () => null), findUnique: jest.fn(async () => null) },
    coachSubscription: {
      upsert: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    invoice: { upsert: jest.fn(), findMany: jest.fn(async () => []) },
    paymentFailure: { create: jest.fn() },
  };
  stub.$transaction = jest.fn(async (cb: (tx: Row) => Promise<unknown>) => cb(stub));
  return stub;
}

const stripeErr = (status: number, code: string | null, type: string | null, msg = 'stripe') =>
  new StripeConnectApiError(msg, status, code, type);

type Outcome = 'ok' | '500' | '429' | 'lost' | 'refused';

/**
 * Stripe fake with an idempotency layer. `plan` scripts what Stripe does at the
 * endpoint for each NEW (not replayed) create. `gate` holds a create in flight.
 */
function makeStripe() {
  const clock = { now: Date.parse('2026-12-21T12:00:00Z') };
  const saved = new Map<string, { at: number; params: string; ok?: Row; err?: Error }>();
  const inFlight = new Set<string>();
  const made: string[] = [];
  const closed = new Set<string>([OLD]);
  const plan: Outcome[] = [];
  const gates: Array<Promise<void> | undefined> = [];
  let n = 0;
  const api = {
    _clock: clock,
    _made: made,
    _closed: closed,
    _plan: plan,
    _gates: gates,
    _answers: {} as Record<string, Row>,
    isConfigured: () => true,
    createExpressAccount: jest.fn(async (args: Row): Promise<Row> => {
      const key = String(args.idempotencyKey);
      const params = JSON.stringify([args.country, args.email ?? null, args.metadata ?? null]);
      const s = saved.get(key);
      if (s && clock.now - s.at < DAY_MS) {
        if (s.params !== params) {
          throw stripeErr(400, 'idempotency_key_in_use', 'idempotency_error');
        }
        if (s.err) throw s.err;
        return { ...s.ok };
      }
      if (inFlight.has(key)) throw stripeErr(409, 'idempotency_key_in_use', 'idempotency_error');
      inFlight.add(key);
      try {
        const gate = gates.shift();
        if (gate) await gate;
        const step = plan.shift() ?? 'ok';
        if (step === '429') throw stripeErr(429, 'rate_limit', 'invalid_request_error');
        if (step === 'refused') {
          const err = stripeErr(400, 'country_unsupported', 'invalid_request_error');
          saved.set(key, { at: clock.now, params, err });
          throw err;
        }
        if (step === '500') {
          const err = stripeErr(500, null, 'api_error');
          saved.set(key, { at: clock.now, params, err });
          throw err;
        }
        const id = `acct_1LsMade${++n}`;
        made.push(id);
        const ok = freshExpress(id, String(args.country));
        saved.set(key, { at: clock.now, params, ok });
        if (step === 'lost') throw new TypeError('fetch failed');
        return { ...ok };
      } finally {
        inFlight.delete(key);
      }
    }),
    retrieveAccount: jest.fn(async (id: string): Promise<Row> => {
      if (api._answers[id]) return api._answers[id];
      if (closed.has(id)) throw stripeErr(403, 'account_invalid', 'invalid_request_error');
      return freshExpress(id);
    }),
    createAccountLink: jest.fn(async (args: { account: string; idempotencyKey: string }) => {
      if (closed.has(args.account)) {
        throw stripeErr(400, 'account_invalid', 'invalid_request_error');
      }
      return {
        object: 'account_link',
        url: `https://connect.stripe.com/setup/e/${args.account}`,
        expires_at: 1_900_000_000,
        created: 1_899_999_700,
      };
    }),
  };
  return api;
}

/** One server instance: its own ConnectService and controllers, shared DB and Stripe. */
function instance(prisma: Row, stripe: Row) {
  const connect: ConnectService = Reflect.construct(ConnectService, [prisma, stripe]);
  const coachConnect: CoachConnectService = Reflect.construct(CoachConnectService, [
    prisma,
    connect,
    stripe,
    { ready: true, reason: null },
    {},
    {},
  ]);
  const controller = new CoachConnectController(coachConnect);
  const olderController = new ConnectController({ ready: true, reason: null } as never, connect);
  const billing: BillingService = Reflect.construct(BillingService, [
    prisma,
    { capture: jest.fn(), identify: jest.fn() },
    { write: jest.fn(async () => undefined), list: jest.fn(async () => []) },
    connect,
  ]);
  return { connect, coachConnect, controller, olderController, billing };
}

const req = { user: { id: COACH } } as never;
const ENV_KEYS = ['FLY_APP_NAME', 'STRIPE_CONNECT_REFRESH_URL', 'STRIPE_CONNECT_RETURN_URL'];
const savedEnv: Record<string, string | undefined> = {};
let logSpy: jest.SpyInstance;
let warnSpy: jest.SpyInstance;
const lines = (code: string) =>
  [...logSpy.mock.calls, ...warnSpy.mock.calls]
    .map((c) => String(c[0]))
    .filter((l) => l.includes(code));
const fail = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e,
  );

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  delete process.env.STRIPE_CONNECT_REFRESH_URL;
  delete process.env.STRIPE_CONNECT_RETURN_URL;
  process.env.FLY_APP_NAME = 'tgp-ls-1319-test';
  logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  logSpy.mockRestore();
  warnSpy.mockRestore();
});

describe('LS-1319-1 X1: two "Connect Stripe again" taps on two instances', () => {
  it('X1a: the creates overlap at Stripe: one account, the other tap gets 409 and leaves the row alone, the next tap gets the new account', async () => {
    const rows = [disconnectedRow()];
    const prisma = makePrisma(rows);
    const stripe = makeStripe();
    const a = instance(prisma, stripe);
    const b = instance(prisma, stripe);
    let release!: () => void;
    stripe._gates.push(new Promise<void>((r) => (release = r)));

    const first = a.controller.onboardingLink(req, {});
    // Let A's create reach Stripe and hold there, then B taps.
    while (stripe.createExpressAccount.mock.calls.length < 1)
      await new Promise((r) => setImmediate(r));
    const second = await fail(b.controller.onboardingLink(req, {}));
    release();
    const linkA = await first;

    expect(stripe._made).toHaveLength(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stripe_account_id: stripe._made[0], deauthorized_at: null });
    expect(linkA.url).toContain(stripe._made[0]);
    expect(second).toBeInstanceOf(HttpException);
    expect((second as HttpException).getStatus()).toBe(409);
    expect(lines('CONNECT_RECONNECTED_NEW_ACCOUNT')).toHaveLength(1);

    const third = await b.controller.onboardingLink(req, {});
    expect(third.url).toContain(stripe._made[0]);
    expect(stripe._made).toHaveLength(1);
  });

  it('X1b: the creates do not overlap at Stripe: the second replays the same account, its write matches nothing, both links are for it', async () => {
    const rows = [disconnectedRow()];
    const prisma = makePrisma(rows);
    const stripe = makeStripe();
    const a = instance(prisma, stripe);
    const b = instance(prisma, stripe);
    // Both requests read the disconnected row before either write.
    const realUpdateMany = prisma.connectAccount.updateMany.getMockImplementation();
    let readers = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((r) => (release = r));
    prisma.connectAccount.updateMany.mockImplementation(async (arg: Row) => {
      readers += 1;
      if (readers === 2) release();
      await bothRead;
      return realUpdateMany(arg);
    });

    const [la, lb] = await Promise.all([
      a.controller.onboardingLink(req, {}),
      b.olderController.onboardingLink(req),
    ]);

    expect(stripe._made).toHaveLength(1);
    const [acct] = stripe._made;
    expect(rows[0]).toMatchObject({ stripe_account_id: acct, deauthorized_at: null });
    expect(la.url).toContain(acct);
    expect(lb.url).toContain(acct);
    expect(stripe.createAccountLink.mock.calls.map((c) => c[0].account)).toEqual([acct, acct]);
    expect(lines('CONNECT_RECONNECTED_NEW_ACCOUNT')).toHaveLength(1);
  });

  it('X1c: if Stripe ever made two accounts, the first write wins, the loser re-reads and mints on the winner, and the row never points at the other', async () => {
    const rows = [disconnectedRow()];
    const prisma = makePrisma(rows);
    const stripe = makeStripe();
    // A Stripe that ignores the key (worst case): two different accounts.
    let n = 0;
    stripe.createExpressAccount.mockImplementation(async () => freshExpress(`acct_1LsTwin${++n}`));
    const a = instance(prisma, stripe);
    const b = instance(prisma, stripe);
    const realUpdateMany = prisma.connectAccount.updateMany.getMockImplementation();
    let readers = 0;
    let release!: () => void;
    const bothRead = new Promise<void>((r) => (release = r));
    prisma.connectAccount.updateMany.mockImplementation(async (arg: Row) => {
      readers += 1;
      if (readers === 2) release();
      await bothRead;
      return realUpdateMany(arg);
    });

    const [la, lb] = await Promise.all([
      a.controller.onboardingLink(req, {}),
      b.controller.onboardingLink(req, {}),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stripe_account_id: 'acct_1LsTwin1', deauthorized_at: null });
    expect(la.url).toContain('acct_1LsTwin1');
    expect(lb.url).toContain('acct_1LsTwin1');
    expect(stripe.createAccountLink.mock.calls.map((c) => c[0].account)).not.toContain(
      'acct_1LsTwin2',
    );
    expect(lines('CONNECT_RECONNECTED_NEW_ACCOUNT')).toHaveLength(1);
  });
});

describe('LS-1319-1 X2: the key across a second disconnect and reconnect', () => {
  it('X2a: the second reconnect keys on the first new account, so Stripe never replays the closed one; three accounts, one row, never a replay', async () => {
    const rows = [disconnectedRow()];
    const prisma = makePrisma(rows);
    const stripe = makeStripe();
    const { controller, connect } = instance(prisma, stripe);

    await controller.onboardingLink(req, {});
    const [first] = stripe._made;
    // The coach closes the first new account too, within the 24 hours.
    stripe._closed.add(first);
    await connect.markDeauthorized(first);
    expect(rows[0]).toMatchObject({ stripe_account_id: first });
    expect(rows[0].deauthorized_at).toBeInstanceOf(Date);

    const link = await controller.onboardingLink(req, {});
    const keys = stripe.createExpressAccount.mock.calls.map((c) => c[0].idempotencyKey);
    expect(keys).toEqual([
      `connect-account-${COACH}-after-${OLD}`,
      `connect-account-${COACH}-after-${first}`,
    ]);
    expect(stripe._made).toHaveLength(2);
    const second = stripe._made[1];
    expect(second).not.toBe(first);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stripe_account_id: second, deauthorized_at: null });
    expect(link.url).toContain(second);
  });

  it('X2b: a tap on the old key after the row moved on (a request held for a long time) replays the first new account but moves nothing', async () => {
    const rows = [disconnectedRow()];
    const prisma = makePrisma(rows);
    const stripe = makeStripe();
    const { controller, connect } = instance(prisma, stripe);
    await controller.onboardingLink(req, {});
    const [first] = stripe._made;
    stripe._closed.add(first);
    await connect.markDeauthorized(first);
    await controller.onboardingLink(req, {});
    const second = stripe._made[1];

    // A late request that read the row when it still named OLD.
    const late = await (
      connect as unknown as { reconnectWithNewAccount(r: Row): Promise<Row> }
    ).reconnectWithNewAccount(disconnectedRow());

    expect(late).toMatchObject({ stripe_account_id: second, deauthorized_at: null });
    expect(rows[0]).toMatchObject({ stripe_account_id: second, deauthorized_at: null });
    expect(stripe._made).toHaveLength(2);
  });

  it('X2d: a late request on the old key while the first new account is itself disconnected never clears that mark (the write names the old account)', async () => {
    const rows = [disconnectedRow()];
    const prisma = makePrisma(rows);
    const stripe = makeStripe();
    const { controller, connect } = instance(prisma, stripe);
    await controller.onboardingLink(req, {});
    const [first] = stripe._made;
    stripe._closed.add(first);
    await connect.markDeauthorized(first);
    const marked = { ...rows[0] };

    // A late request that read the row when it still named OLD: its key
    // replays the first new account, which is closed now.
    const err = await fail(
      (
        connect as unknown as { reconnectWithNewAccount(r: Row): Promise<Row> }
      ).reconnectWithNewAccount(disconnectedRow()),
    );

    expect(err).toBeNull();
    expect(rows).toEqual([marked]);
    expect(rows[0].deauthorized_at).toBeInstanceOf(Date);
    expect(stripe._made).toHaveLength(1);
  });

  it('X2c: two coaches disconnected from the same old account id never share a key', async () => {
    const stripe = makeStripe();
    const rowsA = [disconnectedRow()];
    const rowsB = [disconnectedRow({ coach_user_id: OTHER_COACH, id: 'ca-9' })];
    await instance(makePrisma(rowsA), stripe).controller.onboardingLink(req, {});
    await instance(makePrisma(rowsB), stripe).controller.onboardingLink(
      { user: { id: OTHER_COACH } } as never,
      {},
    );
    const keys = stripe.createExpressAccount.mock.calls.map((c) => c[0].idempotencyKey);
    expect(new Set(keys).size).toBe(2);
    expect(stripe._made).toHaveLength(2);
    expect(rowsA[0].stripe_account_id).not.toBe(rowsB[0].stripe_account_id);
  });
});

describe('LS-1319-1 X3: the conditional write never moves a connected coach or a newer account', () => {
  it('X3a: a row that stopped being disconnected after the read (same account, mark cleared) is not moved; the link is minted on it', async () => {
    const rows = [disconnectedRow()];
    const prisma = makePrisma(rows);
    const stripe = makeStripe();
    stripe._closed.delete(OLD);
    const { connect } = instance(prisma, stripe);
    const realCreate = stripe.createExpressAccount.getMockImplementation()!;
    stripe.createExpressAccount.mockImplementation(async (args: Row) => {
      // Between the read and the write, the mark is cleared by someone else.
      rows[0].deauthorized_at = null;
      return realCreate(args);
    });

    const link = await connect.createOnboardingLink(COACH, { createIfMissing: true });

    expect(rows[0]).toMatchObject({ stripe_account_id: OLD, deauthorized_at: null });
    expect(link.url).toContain(OLD);
    expect(lines('CONNECT_RECONNECTED_NEW_ACCOUNT')).toHaveLength(0);
  });

  it('X3b: a lost race whose row has already moved to a newer account never overwrites it', async () => {
    const rows = [disconnectedRow()];
    const prisma = makePrisma(rows);
    const stripe = makeStripe();
    const { connect } = instance(prisma, stripe);
    const realCreate = stripe.createExpressAccount.getMockImplementation()!;
    stripe.createExpressAccount.mockImplementation(async (args: Row) => {
      const out = await realCreate(args);
      // Another request swapped the row to a newer account first.
      Object.assign(rows[0], { stripe_account_id: 'acct_1LsNewer', deauthorized_at: null });
      return out;
    });

    const link = await connect.createOnboardingLink(COACH, { createIfMissing: true });

    expect(rows[0]).toMatchObject({ stripe_account_id: 'acct_1LsNewer', deauthorized_at: null });
    expect(link.url).toContain('acct_1LsNewer');
    expect(lines('CONNECT_RECONNECTED_NEW_ACCOUNT')).toHaveLength(0);
  });

  it.each([
    ['ready', { deauthorized_at: null, charges_enabled: true, payouts_enabled: true }],
    ['not ready', { deauthorized_at: null }],
    ['restricted by Stripe', { deauthorized_at: null, disabled_reason: 'requirements.past_due' }],
  ])('X3c: a connected coach (%s) is never moved and no account is made', async (_s, over) => {
    const rows = [disconnectedRow({ stripe_account_id: 'acct_1LsKept', ...over })];
    const prisma = makePrisma(rows);
    const stripe = makeStripe();
    const { controller, olderController } = instance(prisma, stripe);
    await controller.onboardingLink(req, {});
    await olderController.onboardingLink(req);
    expect(stripe.createExpressAccount).not.toHaveBeenCalled();
    expect(prisma.connectAccount.updateMany).not.toHaveBeenCalled();
    expect(rows[0].stripe_account_id).toBe('acct_1LsKept');
  });
});

describe('LS-1319-1 X4: Stripe failures on the create and on the link', () => {
  it.each([
    ['400 refusal', 'refused' as Outcome, 400],
    ['429', '429' as Outcome, 429],
    ['500', '500' as Outcome, 500],
  ])(
    "X4a: a %s on the create leaves the row as it was and answers Stripe's status",
    async (_n, step, status) => {
      const rows = [disconnectedRow()];
      const prisma = makePrisma(rows);
      const stripe = makeStripe();
      stripe._plan.push(step);
      const { controller } = instance(prisma, stripe);

      const err = await fail(controller.onboardingLink(req, {}));

      expect((err as HttpException).getStatus()).toBe(status);
      expect((err as HttpException).getResponse()).toMatchObject({ error: 'STRIPE_CONNECT_ERROR' });
      expect(rows).toEqual([disconnectedRow()]);
      expect(prisma.connectAccount.updateMany).not.toHaveBeenCalled();
      expect(stripe.createAccountLink).not.toHaveBeenCalled();
    },
  );

  it('X4b: a 429 is not saved by Stripe, so the next tap makes the account', async () => {
    const rows = [disconnectedRow()];
    const stripe = makeStripe();
    stripe._plan.push('429');
    const { controller } = instance(makePrisma(rows), stripe);
    await fail(controller.onboardingLink(req, {}));
    const link = await controller.onboardingLink(req, {});
    expect(stripe._made).toHaveLength(1);
    expect(link.url).toContain(stripe._made[0]);
  });

  it('X4c: a lost answer (network error after Stripe made it) answers 500; the retry replays the same account, so still one account', async () => {
    const rows = [disconnectedRow()];
    const stripe = makeStripe();
    stripe._plan.push('lost');
    const { controller } = instance(makePrisma(rows), stripe);

    const err = await fail(controller.onboardingLink(req, {}));
    expect((err as HttpException).getStatus()).toBe(500);
    expect(rows).toEqual([disconnectedRow()]);

    const link = await controller.onboardingLink(req, {});
    expect(stripe._made).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stripe_account_id: stripe._made[0], deauthorized_at: null });
    expect(link.url).toContain(stripe._made[0]);
  });

  it('X4d: a Stripe 500 on the create is replayed for the same key for 24 hours (the coach waits a day), then the next tap works', async () => {
    const rows = [disconnectedRow()];
    const stripe = makeStripe();
    stripe._plan.push('500');
    const { controller } = instance(makePrisma(rows), stripe);

    for (const hours of [0, 1, 12, 23]) {
      stripe._clock.now = Date.parse('2026-12-21T12:00:00Z') + hours * 60 * 60 * 1000;
      const err = await fail(controller.onboardingLink(req, {}));
      expect((err as HttpException).getStatus()).toBe(500);
      expect(rows).toEqual([disconnectedRow()]);
    }
    stripe._clock.now = Date.parse('2026-12-21T12:00:00Z') + DAY_MS + 60_000;
    const link = await controller.onboardingLink(req, {});
    expect(stripe._made).toHaveLength(1);
    expect(link.url).toContain(stripe._made[0]);
  });

  it('X4e: the link fails after the swap: the row is fully moved (never half), and the next tap mints on the new account with no second create', async () => {
    const rows = [disconnectedRow()];
    const stripe = makeStripe();
    const { controller } = instance(makePrisma(rows), stripe);
    stripe.createAccountLink.mockRejectedValueOnce(stripeErr(500, null, 'api_error'));

    const err = await fail(controller.onboardingLink(req, {}));
    expect((err as HttpException).getStatus()).toBe(500);
    const [acct] = stripe._made;
    expect(rows[0]).toMatchObject({
      stripe_account_id: acct,
      deauthorized_at: null,
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: false,
    });

    const link = await controller.onboardingLink(req, {});
    expect(link.url).toContain(acct);
    expect(stripe.createExpressAccount).toHaveBeenCalledTimes(1);
  });

  it("X4f: a coach whose saved email changed between a failed swap and the retry gets Stripe's idempotency refusal for 24 hours", async () => {
    const rows = [disconnectedRow()];
    const prisma = makePrisma(rows);
    const stripe = makeStripe();
    const { controller } = instance(prisma, stripe);
    prisma.connectAccount.updateMany.mockRejectedValueOnce(new Error('db down'));
    await fail(controller.onboardingLink(req, {}));
    expect(stripe._made).toHaveLength(1);
    expect(rows).toEqual([disconnectedRow()]);

    prisma.user.findUnique.mockResolvedValue({ id: COACH, email: 'changed-email-value' });
    const err = await fail(controller.onboardingLink(req, {}));
    expect((err as HttpException).getStatus()).toBe(400);
    expect(rows).toEqual([disconnectedRow()]);
  });
});

describe('LS-1319-1 X5: email and country', () => {
  it.each([
    ['no saved email, empty country', null, '', 'US', undefined],
    ['a GB coach', 'saved-email-value', 'GB', 'GB', 'saved-email-value'],
  ])('X5: %s', async (_n, email, country, expectCountry, expectEmail) => {
    const rows = [disconnectedRow({ country })];
    const stripe = makeStripe();
    const { controller } = instance(makePrisma(rows, email), stripe);

    await controller.onboardingLink(req, {});

    expect(stripe.createExpressAccount.mock.calls[0][0]).toMatchObject({
      country: expectCountry,
      email: expectEmail,
    });
    expect(rows[0]).toMatchObject({ country: expectCountry, deauthorized_at: null });
  });
});

describe('LS-1319-1 X6: the older create route and the log line', () => {
  it('X6a: POST /v1/connect/accounts/create still returns the disconnected row unchanged and makes nothing', async () => {
    const rows = [disconnectedRow()];
    const stripe = makeStripe();
    const { olderController } = instance(makePrisma(rows), stripe);
    const out = await olderController.createAccount(req, {});
    expect(out).toMatchObject({ stripe_account_id: OLD, is_fully_onboarded: false });
    expect(out.deauthorized_at).toBeInstanceOf(Date);
    expect(stripe.createExpressAccount).not.toHaveBeenCalled();
    expect(rows).toEqual([disconnectedRow()]);
  });

  it('X6b: CONNECT_RECONNECTED_NEW_ACCOUNT carries no email and no secret, and does carry both full account ids', async () => {
    const rows = [disconnectedRow()];
    const stripe = makeStripe();
    const { controller } = instance(makePrisma(rows), stripe);
    await controller.onboardingLink(req, {});
    const [line] = lines('CONNECT_RECONNECTED_NEW_ACCOUNT');
    expect(line).not.toContain('saved-email-value');
    // Nothing but the closed code, the coach id and two account ids.
    expect(line).toMatch(
      /^createOnboardingLink: code=CONNECT_RECONNECTED_NEW_ACCOUNT coach=[0-9a-f-]{36} old=acct_\w+ new=acct_\w+$/,
    );
    expect(line).toContain(`old=${OLD}`);
    expect(line).toContain(`new=${stripe._made[0]}`);
  });
});

describe('LS-1319-1 X7: late events after the swap', () => {
  it('X7: account.updated for the OLD account after the swap reads nothing and writes nothing; for the NEW account it syncs as normal', async () => {
    const rows = [disconnectedRow()];
    const stripe = makeStripe();
    const { controller, billing } = instance(makePrisma(rows), stripe);
    await controller.onboardingLink(req, {});
    const [acct] = stripe._made;
    stripe._answers[OLD] = readyAnswer(OLD);
    stripe._answers[acct] = readyAnswer(acct);
    stripe.retrieveAccount.mockClear();

    await billing.handleEvent({
      id: 'evt_ls_old',
      type: 'account.updated',
      data: { object: { ...readyAnswer(OLD) } },
    } as never);
    expect(stripe.retrieveAccount).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ stripe_account_id: acct, charges_enabled: false });

    await billing.handleEvent({
      id: 'evt_ls_new',
      type: 'account.updated',
      data: { object: { ...readyAnswer(acct) } },
    } as never);
    expect(stripe.retrieveAccount.mock.calls).toEqual([[acct]]);
    expect(rows[0]).toMatchObject({ stripe_account_id: acct, charges_enabled: true });
  });
});

describe('LS-1319-1 X8: the guard checks only the disconnect mark', () => {
  it('X8: a disconnected row whose charges and payouts still read on is returned unchanged by every reader, with no Stripe read', async () => {
    const odd = disconnectedRow({ charges_enabled: true, payouts_enabled: true });
    const rows = [{ ...odd }];
    const stripe = makeStripe();
    stripe._answers[OLD] = readyAnswer(OLD);
    const { connect, coachConnect, billing } = instance(makePrisma(rows), stripe);

    expect(await connect.syncFromStripe(OLD)).toEqual(odd);
    expect(await connect.refreshNotReady({ ...odd } as never)).toEqual(odd);
    expect((await connect.freshAccountForCoach(COACH)).row).toEqual(odd);
    await billing.handleEvent({
      id: 'evt_ls_odd',
      type: 'capability.updated',
      data: { object: { id: 'transfers', object: 'capability', account: OLD, status: 'active' } },
    } as never);
    const refreshed = await coachConnect.refreshStatus(COACH);
    expect(refreshed).toMatchObject({ refreshed: false, state: 'deauthorized' });
    expect(stripe.retrieveAccount).not.toHaveBeenCalled();
    expect(rows).toEqual([odd]);
  });
});

describe('LS-1319-1 X9: residual race, pinned as it is at the head (C finding)', () => {
  it.each(['syncFromStripe', 'freshAccountForCoach'])(
    'X9: a %s read that started before the disconnect and answers after it turns charges and payouts back on next to deauthorized_at',
    async (reader) => {
      const rows = [
        disconnectedRow({
          deauthorized_at: null,
          charges_enabled: true,
          payouts_enabled: true,
          stripe_account_id: 'acct_1LsLive',
        }),
      ];
      const stripe = makeStripe();
      const { connect } = instance(makePrisma(rows), stripe);
      let answer!: (v: Row) => void;
      stripe.retrieveAccount.mockImplementationOnce(() => new Promise<Row>((r) => (answer = r)));

      const read =
        reader === 'syncFromStripe'
          ? connect.syncFromStripe('acct_1LsLive')
          : connect.freshAccountForCoach(COACH);
      while (!answer) await new Promise((r) => setImmediate(r));
      // The disconnect is recorded while the Stripe read is in flight.
      await connect.markDeauthorized('acct_1LsLive');
      expect(rows[0]).toMatchObject({ charges_enabled: false, payouts_enabled: false });
      answer(readyAnswer('acct_1LsLive'));
      await read;

      expect(rows[0].deauthorized_at).toBeInstanceOf(Date);
      expect(rows[0]).toMatchObject({ charges_enabled: true, payouts_enabled: true });
      expect(isConnectAccountReadyForCheckout(rows[0] as never)).toBe(true);
    },
  );
});
