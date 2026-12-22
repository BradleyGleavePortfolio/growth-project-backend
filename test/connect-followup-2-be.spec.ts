// CONNECT-FOLLOWUP-2-BE (stacked on #1319; LS-1319-1 C1 and C2, LO-1319-1 N5).
//
// Late read (r1-r3): a Stripe read of a coach's account that is already in
// flight when the disconnect is recorded (markDeauthorized) must not write
// charges, payouts and details back on next to deauthorized_at. The mirror
// write lands only while the row is the same row, on the same account, and
// not disconnected; otherwise the caller gets the row as it is now and one
// server line names the coach only. A read with no disconnect in between
// writes every field as before.
//
// #1319's CONTRACT (r4): the re-read after a lost race, the old row's
// country, and a guard that checks only the disconnect mark. These copy
// LS-1319-1's cases X1c, X2b, X3a, X3b, X5 and X8 into this file's words.
//
// The Stripe fake replays a create key's first answer (Stripe's idempotency
// layer) and gives a closed account no link and no read.
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { BillingService } from '../src/billing/billing.service';
import { CoachConnectController } from '../src/coach-connect/coach-connect.controller';
import { CoachConnectService } from '../src/coach-connect/coach-connect.service';
import { CoachAccountHoldService } from '../src/checkout/dunning-v2/coach-account-hold.service';
import { isConnectAccountReadyForCheckout } from '../src/connect/connect-readiness';
import { ConnectService } from '../src/connect/connect.service';
import { StripeConnectApiError } from '../src/connect/stripe-connect-api.service';

type Row = Record<string, any>;

const COACH = '55555555-5555-4555-8555-555555555555';
const OTHER_COACH = '66666666-6666-4666-8666-666666666666';
const COACH_EMAIL = 'coach-two-saved-email';
// The coach's live account while it is connected, and its closed account
// after a disconnect (r4).
const LIVE = 'acct_1F2LiveAccount';
const OLD = 'acct_1F2OldClosed';
const SKIPPED_LINE = `writeMirror: code=CONNECT_MIRROR_SKIPPED_DISCONNECTED coach=${COACH}`;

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

/** Stripe's answer with everything on: the worst answer to land late. */
function readyAnswer(id: string) {
  return {
    ...freshExpress(id),
    charges_enabled: true,
    payouts_enabled: true,
    details_submitted: true,
    requirements: { currently_due: [], past_due: [], disabled_reason: null },
  };
}

function connectedRow(over: Row = {}): Row {
  return {
    id: 'ca-1',
    coach_user_id: COACH,
    stripe_account_id: LIVE,
    country: 'US',
    default_currency: 'usd',
    charges_enabled: true,
    payouts_enabled: true,
    details_submitted: true,
    requirements_due: { currently_due: [], past_due: [] },
    disabled_reason: null,
    deauthorized_at: null,
    created_at: new Date('2026-11-01T00:00:00Z'),
    updated_at: new Date('2026-12-20T10:00:00Z'),
    ...over,
  };
}

/** What markDeauthorized leaves: the row stays, marked, charges and payouts off. */
function disconnectedRow(over: Row = {}): Row {
  return connectedRow({
    stripe_account_id: OLD,
    charges_enabled: false,
    payouts_enabled: false,
    deauthorized_at: new Date('2026-12-20T10:00:00Z'),
    ...over,
  });
}

const notNull = (v: unknown) =>
  !!v && typeof v === 'object' && 'not' in v && (v as { not: unknown }).not === null;
const matches = (row: Row, where: Row) =>
  Object.entries(where).every(([k, v]) => (notNull(v) ? row[k] != null : row[k] === v));

/**
 * In-memory Prisma. A write's where-clause is matched in full (Prisma sends
 * it to the database as one UPDATE ... WHERE), and update throws P2025 when
 * no row matches, as Prisma does.
 */
function makePrisma(rows: Row[], email: string | null = COACH_EMAIL) {
  let tick = Date.parse('2026-12-21T00:00:00Z');
  const stamp = () => new Date((tick += 1000));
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
        return { ...r };
      }),
      update: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const r = rows.find((x) => matches(x, where));
        if (!r) throw Object.assign(new Error('Record to update not found.'), { code: 'P2025' });
        for (const [k, v] of Object.entries(data)) if (v !== undefined) r[k] = v;
        r.updated_at = stamp();
        return { ...r };
      }),
      updateMany: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const hit = rows.filter((x) => matches(x, where));
        for (const r of hit) {
          for (const [k, v] of Object.entries(data)) if (v !== undefined) r[k] = v;
          r.updated_at = stamp();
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

const refusal = () =>
  new StripeConnectApiError(
    'refused by the test fake',
    400,
    'account_invalid',
    'invalid_request_error',
  );

/** Stripe fake: a create key replays its first account; a closed account gets no link and no read. */
function makeStripe() {
  const saved = new Map<string, Row>();
  const made: string[] = [];
  const closed = new Set<string>([OLD]);
  let n = 0;
  const api = {
    _made: made,
    _closed: closed,
    _answers: {} as Record<string, Row>,
    isConfigured: () => true,
    createExpressAccount: jest.fn(async (args: Row): Promise<Row> => {
      const key = String(args.idempotencyKey);
      const replay = saved.get(key);
      if (replay) return { ...replay };
      const id = `acct_1F2Made${++n}`;
      made.push(id);
      const ok = freshExpress(id, String(args.country));
      saved.set(key, ok);
      return { ...ok };
    }),
    retrieveAccount: jest.fn(async (id: string): Promise<Row> => {
      if (api._answers[id]) return api._answers[id];
      if (closed.has(id)) throw refusal();
      return freshExpress(id);
    }),
    createAccountLink: jest.fn(async (args: { account: string; idempotencyKey: string }) => {
      if (closed.has(args.account)) throw refusal();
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

/** One server instance: its own services and controllers, over a shared database and Stripe. */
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
  const billing: BillingService = Reflect.construct(BillingService, [
    prisma,
    { capture: jest.fn(), identify: jest.fn() },
    { write: jest.fn(async () => undefined), list: jest.fn(async () => []) },
    connect,
  ]);
  // The PF-7 renewal hold reads the coach's account through freshAccountForCoach.
  const hold: CoachAccountHoldService = Reflect.construct(CoachAccountHoldService, [
    prisma,
    stripe,
    {},
    connect,
  ]);
  return { connect, coachConnect, controller, billing, hold };
}

function world(rows: Row[], email: string | null = COACH_EMAIL) {
  const prisma = makePrisma(rows, email);
  const stripe = makeStripe();
  return { rows, prisma, stripe, ...instance(prisma, stripe) };
}

/** Hold the next Stripe read of an account until the test answers it. */
function holdNextRead(stripe: ReturnType<typeof makeStripe>) {
  const held: { answer?: (v: Row) => void } = {};
  stripe.retrieveAccount.mockImplementationOnce(
    () => new Promise<Row>((resolve) => (held.answer = resolve)),
  );
  return {
    async started() {
      while (!held.answer) await new Promise((r) => setImmediate(r));
    },
    answer(v: Row) {
      held.answer!(v);
    },
  };
}

const req = { user: { id: COACH } } as never;
const ENV_KEYS = ['FLY_APP_NAME', 'STRIPE_CONNECT_REFRESH_URL', 'STRIPE_CONNECT_RETURN_URL'];
const savedEnv: Record<string, string | undefined> = {};
let logSpy: jest.SpyInstance;
let warnSpy: jest.SpyInstance;
const lines = (spy: jest.SpyInstance, code: string) =>
  spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes(code));

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  delete process.env.STRIPE_CONNECT_REFRESH_URL;
  delete process.env.STRIPE_CONNECT_RETURN_URL;
  // The return and refresh addresses are built from the Fly app name.
  process.env.FLY_APP_NAME = 'tgp-connect-followup-2-test';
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

// The two states a connected coach's row can be in when a read starts.
const startStates: Array<[string, Row]> = [
  ['ready', connectedRow()],
  [
    'not ready yet',
    connectedRow({ charges_enabled: false, payouts_enabled: false, details_submitted: false }),
  ],
];

/** The skipped-write line names the coach and nothing else: no account id. */
function expectOneSkippedLine() {
  const skipped = lines(warnSpy, 'CONNECT_MIRROR_SKIPPED_DISCONNECTED');
  expect(skipped).toEqual([SKIPPED_LINE]);
  expect(skipped[0]).not.toContain('acct_');
}

describe('CONNECT-FOLLOWUP-2-BE r1: a syncFromStripe read that lands after the disconnect never marks the account ready', () => {
  it.each(startStates)(
    'r1: the coach was %s; the read started before markDeauthorized and answers ready after it',
    async (_state, start) => {
      const { rows, stripe, connect } = world([{ ...start }]);
      const read = holdNextRead(stripe);

      const pending = connect.syncFromStripe(LIVE);
      await read.started();
      // The disconnect is recorded while Stripe's answer is in flight.
      await connect.markDeauthorized(LIVE);
      const marked = { ...rows[0] };
      expect(marked.deauthorized_at).toBeInstanceOf(Date);
      read.answer(readyAnswer(LIVE));
      const out = await pending;

      // Nothing is written back: the row is exactly what the disconnect left.
      expect(rows).toEqual([marked]);
      expect(rows[0].charges_enabled).toBe(false);
      expect(rows[0].payouts_enabled).toBe(false);
      expect(rows[0].details_submitted).toBe(start.details_submitted);
      expect(isConnectAccountReadyForCheckout(rows[0] as never)).toBe(false);
      // The caller gets the row as it is now.
      expect(out).toEqual(marked);
      expectOneSkippedLine();
    },
  );

  it('r1: the account.updated webhook whose read straddles the disconnect leaves the row disconnected and not ready', async () => {
    const { rows, stripe, connect, billing } = world([connectedRow()]);
    const read = holdNextRead(stripe);

    const delivery = billing.handleEvent({
      id: 'evt_f2_late_read',
      type: 'account.updated',
      account: LIVE,
      data: { object: { ...readyAnswer(LIVE) } },
    } as never);
    await read.started();
    await connect.markDeauthorized(LIVE);
    const marked = { ...rows[0] };
    read.answer(readyAnswer(LIVE));
    const result = await delivery;

    expect(result.processed).toBe(true);
    expect(rows).toEqual([marked]);
    expect(rows[0].deauthorized_at).toBeInstanceOf(Date);
    expect(isConnectAccountReadyForCheckout(rows[0] as never)).toBe(false);
    expectOneSkippedLine();
  });

  it('r1: the coach disconnects AND connects Stripe again during the read: the old answer never lands on the new account', async () => {
    const { rows, stripe, connect, controller } = world([connectedRow()]);
    const read = holdNextRead(stripe);

    const pending = connect.syncFromStripe(LIVE);
    await read.started();
    await connect.markDeauthorized(LIVE);
    stripe._closed.add(LIVE);
    await controller.onboardingLink(req, {});
    const [fresh] = stripe._made;
    const moved = { ...rows[0] };
    expect(moved).toMatchObject({ stripe_account_id: fresh, deauthorized_at: null });
    read.answer(readyAnswer(LIVE));
    const out = await pending;

    expect(rows).toEqual([moved]);
    expect(rows[0]).toMatchObject({
      stripe_account_id: fresh,
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: false,
    });
    expect(out).toEqual(moved);
    expectOneSkippedLine();
  });
});

describe('CONNECT-FOLLOWUP-2-BE r2: a freshAccountForCoach read that lands after the disconnect never marks the account ready', () => {
  it.each(startStates)(
    'r2: the coach was %s; the read started before markDeauthorized and answers ready after it',
    async (_state, start) => {
      const { rows, stripe, connect } = world([{ ...start }]);
      const read = holdNextRead(stripe);

      const pending = connect.freshAccountForCoach(COACH);
      await read.started();
      await connect.markDeauthorized(LIVE);
      const marked = { ...rows[0] };
      read.answer(readyAnswer(LIVE));
      const out = await pending;

      expect(rows).toEqual([marked]);
      expect(rows[0].deauthorized_at).toBeInstanceOf(Date);
      expect(rows[0].charges_enabled).toBe(false);
      expect(rows[0].payouts_enabled).toBe(false);
      expect(rows[0].details_submitted).toBe(start.details_submitted);
      // As for a row that was disconnected before the read: fresh, as it is now.
      expect(out).toEqual({ row: marked, fresh: true });
      expectOneSkippedLine();
    },
  );

  it('r2: the PF-7 renewal hold reads the coach as not ready when its read straddles the disconnect', async () => {
    const { rows, stripe, connect, hold } = world([connectedRow()]);
    const read = holdNextRead(stripe);

    const pending = hold.freshCoachAccountReady(COACH);
    await read.started();
    await connect.markDeauthorized(LIVE);
    const marked = { ...rows[0] };
    read.answer(readyAnswer(LIVE));

    expect(await pending).toBe(false);
    expect(rows).toEqual([marked]);
    expectOneSkippedLine();
  });

  it('r2: the coach disconnects AND connects Stripe again during the read: the caller gets the new account untouched', async () => {
    const { rows, stripe, connect, controller } = world([connectedRow()]);
    const read = holdNextRead(stripe);

    const pending = connect.freshAccountForCoach(COACH);
    await read.started();
    await connect.markDeauthorized(LIVE);
    stripe._closed.add(LIVE);
    await controller.onboardingLink(req, {});
    const [fresh] = stripe._made;
    const moved = { ...rows[0] };
    read.answer(readyAnswer(LIVE));
    const out = await pending;

    expect(rows).toEqual([moved]);
    expect(rows[0]).toMatchObject({ stripe_account_id: fresh, charges_enabled: false });
    expect(out).toEqual({ row: moved, fresh: true });
    expectOneSkippedLine();
  });
});

describe('CONNECT-FOLLOWUP-2-BE r3: a read with no disconnect in between writes every field as before', () => {
  const answers: Array<[string, Row, Row]> = [
    [
      'a full answer',
      {
        id: LIVE,
        object: 'account',
        country: 'GB',
        default_currency: 'gbp',
        charges_enabled: true,
        payouts_enabled: true,
        details_submitted: true,
        requirements: {
          currently_due: ['x'],
          past_due: [],
          disabled_reason: 'requirements.past_due',
        },
      },
      {
        country: 'GB',
        default_currency: 'gbp',
        charges_enabled: true,
        payouts_enabled: true,
        details_submitted: true,
        requirements_due: {
          currently_due: ['x'],
          past_due: [],
          disabled_reason: 'requirements.past_due',
        },
        disabled_reason: 'requirements.past_due',
      },
    ],
    [
      'a sparse answer (no country, currency or requirements)',
      { id: LIVE, object: 'account', charges_enabled: true },
      {
        country: 'US',
        default_currency: 'usd',
        charges_enabled: true,
        payouts_enabled: false,
        details_submitted: false,
        requirements_due: { currently_due: ['saved'], past_due: [] },
        disabled_reason: null,
      },
    ],
  ];
  const readers: Array<[string, (c: ConnectService) => Promise<unknown>, (out: any) => Row]> = [
    ['syncFromStripe', (c) => c.syncFromStripe(LIVE), (out) => out],
    ['freshAccountForCoach', (c) => c.freshAccountForCoach(COACH), (out) => out.row],
  ];
  const cases = readers.flatMap(([reader, call, pick]) =>
    answers.map(([what, answer, written]) => [reader, what, call, pick, answer, written] as const),
  );

  it.each(cases)('r3: %s with %s', async (reader, _what, call, pick, answer, written) => {
    const start = connectedRow({
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: false,
      requirements_due: { currently_due: ['saved'], past_due: [] },
      disabled_reason: 'requirements.pending_verification',
    });
    const { rows, stripe, connect } = world([{ ...start }]);
    stripe._answers[LIVE] = answer;

    const out = await call(connect);

    expect(stripe.retrieveAccount.mock.calls).toEqual([[LIVE]]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'ca-1',
      coach_user_id: COACH,
      stripe_account_id: LIVE,
      deauthorized_at: null,
      ...written,
    });
    expect(rows[0].updated_at.getTime()).not.toBe(start.updated_at.getTime());
    expect(pick(out)).toEqual(rows[0]);
    if (reader === 'freshAccountForCoach') expect((out as Row).fresh).toBe(true);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('CONNECT-FOLLOWUP-2-BE r4: #1319 CONTRACT behaviours pinned (LS-1319-1 C2)', () => {
  /** Both requests read the disconnected row before either conditional write runs. */
  function bothReadFirst(prisma: Row) {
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
  }

  it('r4 (LS X1c): if Stripe ever made two accounts for one key, the first write wins and the request that lost re-reads the row and mints on the winner', async () => {
    const rows = [disconnectedRow()];
    const prisma = makePrisma(rows);
    const stripe = makeStripe();
    // A Stripe that ignores the key (the worst case): two different accounts.
    let n = 0;
    stripe.createExpressAccount.mockImplementation(async () => freshExpress(`acct_1F2Twin${++n}`));
    const a = instance(prisma, stripe);
    const b = instance(prisma, stripe);
    bothReadFirst(prisma);

    const [la, lb] = await Promise.all([
      a.controller.onboardingLink(req, {}),
      b.controller.onboardingLink(req, {}),
    ]);

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stripe_account_id: 'acct_1F2Twin1', deauthorized_at: null });
    expect(la.url).toContain('acct_1F2Twin1');
    expect(lb.url).toContain('acct_1F2Twin1');
    expect(stripe.createAccountLink.mock.calls.map((c) => c[0].account)).not.toContain(
      'acct_1F2Twin2',
    );
    expect(lines(logSpy, 'CONNECT_RECONNECTED_NEW_ACCOUNT')).toHaveLength(1);
  });

  it('r4 (LS X2b): a late request that still holds the old row, after the row moved on twice, replays the first new account and moves nothing', async () => {
    const { rows, stripe, connect, controller } = world([disconnectedRow()]);
    await controller.onboardingLink(req, {});
    const [first] = stripe._made;
    // The coach closes the first new account too, and connects again.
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

  it('r4 (LS X3a): a row whose mark is cleared between the read and the write (same account) is not moved; the link is minted on it', async () => {
    const { rows, stripe, connect } = world([disconnectedRow()]);
    stripe._closed.delete(OLD);
    const realCreate = stripe.createExpressAccount.getMockImplementation()!;
    stripe.createExpressAccount.mockImplementation(async (args: Row) => {
      // Between the read and the write, someone else clears the mark.
      rows[0].deauthorized_at = null;
      return realCreate(args);
    });

    const link = await connect.createOnboardingLink(COACH, { createIfMissing: true });

    expect(rows[0]).toMatchObject({ stripe_account_id: OLD, deauthorized_at: null });
    expect(link.url).toContain(OLD);
    expect(lines(logSpy, 'CONNECT_RECONNECTED_NEW_ACCOUNT')).toHaveLength(0);
  });

  it('r4 (LS X3b): a lost race whose row has already moved to a newer account never overwrites it; the link is for the newer account', async () => {
    const { rows, stripe, connect } = world([disconnectedRow()]);
    const realCreate = stripe.createExpressAccount.getMockImplementation()!;
    stripe.createExpressAccount.mockImplementation(async (args: Row) => {
      const out = await realCreate(args);
      // Another request moved the row to a newer account first.
      Object.assign(rows[0], { stripe_account_id: 'acct_1F2Newer', deauthorized_at: null });
      return out;
    });

    const link = await connect.createOnboardingLink(COACH, { createIfMissing: true });

    expect(rows[0]).toMatchObject({ stripe_account_id: 'acct_1F2Newer', deauthorized_at: null });
    expect(link.url).toContain('acct_1F2Newer');
    expect(lines(logSpy, 'CONNECT_RECONNECTED_NEW_ACCOUNT')).toHaveLength(0);
  });

  it.each([
    ['no saved email and an empty country', null, '', 'US', undefined],
    ['a GB coach', COACH_EMAIL, 'GB', 'GB', COACH_EMAIL],
  ])(
    'r4 (LS X5): %s: the new account takes the old row country (US when empty) and the saved email when there is one',
    async (_n, email, country, expectCountry, expectEmail) => {
      const { rows, stripe, controller } = world([disconnectedRow({ country })], email);

      await controller.onboardingLink(req, {});

      expect(stripe.createExpressAccount.mock.calls[0][0]).toMatchObject({
        country: expectCountry,
        email: expectEmail,
      });
      expect(rows[0]).toMatchObject({ country: expectCountry, deauthorized_at: null });
    },
  );

  it('r4 (LS X8): the guard checks only the disconnect mark: a disconnected row whose charges and payouts still read on is returned unchanged by every reader, with no Stripe read', async () => {
    const odd = disconnectedRow({ charges_enabled: true, payouts_enabled: true });
    const { rows, stripe, connect, coachConnect, billing } = world([{ ...odd }]);
    stripe._answers[OLD] = readyAnswer(OLD);

    expect(await connect.syncFromStripe(OLD)).toEqual(odd);
    expect(await connect.refreshNotReady({ ...odd } as never)).toEqual(odd);
    expect((await connect.freshAccountForCoach(COACH)).row).toEqual(odd);
    await billing.handleEvent({
      id: 'evt_f2_odd',
      type: 'capability.updated',
      data: { object: { id: 'transfers', object: 'capability', account: OLD, status: 'active' } },
    } as never);
    const refreshed = await coachConnect.refreshStatus(COACH);
    expect(refreshed).toMatchObject({ refreshed: false, state: 'deauthorized' });
    expect(stripe.retrieveAccount).not.toHaveBeenCalled();
    expect(rows).toEqual([odd]);
  });
});
