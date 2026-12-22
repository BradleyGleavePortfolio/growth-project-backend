// CONNECT-FOLLOWUP-BE (ruling OR-1221-K1; LO-1315-1 C1 and C2, LS-1315-1 C2 and C3).
//
// Reconnect (r1-r6): a coach whose Stripe account disconnected taps "Connect
// Stripe again", which posts /coach/connect/onboarding-link. TGP makes Express
// accounts, and for an Express account the disconnect means the account was
// closed, so Stripe gives that account no working onboarding link. The link
// route makes the coach a new Express account (a create key that names the old
// account, never connect-account-<coach>), points the row at it with one
// conditional write, and mints the link for it. Late Stripe events for the old
// account never touch the row.
//
// Guard (g1-g3): syncFromStripe returns a disconnected row unchanged, with no
// Stripe read, through the webhook and through "Check status again", so a late
// Stripe answer never turns charges and payouts back on.
//
// The Stripe fake answers like Stripe is expected to for a closed account: no
// account link and no account read for it.
import 'reflect-metadata';
import { HttpException, Logger } from '@nestjs/common';
import { BillingService } from '../src/billing/billing.service';
import { CoachConnectController } from '../src/coach-connect/coach-connect.controller';
import { CoachConnectService } from '../src/coach-connect/coach-connect.service';
import { isConnectAccountReadyForCheckout } from '../src/connect/connect-readiness';
import { ConnectService } from '../src/connect/connect.service';
import { StripeConnectApiError } from '../src/connect/stripe-connect-api.service';

type Row = Record<string, any>;

const COACH = '22222222-2222-4222-8222-222222222222';
// The coach's saved email, passed to Stripe as is (the fake never reads it).
const COACH_EMAIL = 'coach-one-saved-email';
const OLD = 'acct_1OldClosedAccount';
const NEW = 'acct_1NewExpressAccount';
const KEPT = 'acct_1KeptAccount';
const DISCONNECTED_AT = new Date('2026-12-20T10:00:00Z');
// GET-PAID-LINK-BE: a random v4 UUID per ask (it was a five-minute time bucket).
const UUID_V4 = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const LINK_KEY = (account: string) => new RegExp(`^account_link:${COACH}:${account}:${UUID_V4}$`);
const RECONNECT_LINE = `createOnboardingLink: code=CONNECT_RECONNECTED_NEW_ACCOUNT coach=${COACH} old=${OLD} new=${NEW}`;

const REQUIREMENTS_NEW = {
  currently_due: ['external_account', 'tos_acceptance.date'],
  past_due: [],
  eventually_due: [],
  disabled_reason: 'requirements.past_due',
};

/** Stripe's answer for a brand-new Express account: nothing on yet. */
function freshExpress(id: string) {
  return {
    id,
    object: 'account',
    type: 'express',
    country: 'US',
    default_currency: 'usd',
    charges_enabled: false,
    payouts_enabled: false,
    details_submitted: false,
    requirements: REQUIREMENTS_NEW,
  };
}

/** Stripe's answer with everything on (the worst case the guard is for). */
function readyAnswer(id: string) {
  return {
    ...freshExpress(id),
    charges_enabled: true,
    payouts_enabled: true,
    details_submitted: true,
    requirements: { currently_due: [], past_due: [], eventually_due: [], disabled_reason: null },
  };
}

/** What markDeauthorized leaves: the row stays, marked, charges and payouts off. */
function disconnectedRow(): Row {
  return {
    id: 'ca-1',
    coach_user_id: COACH,
    stripe_account_id: OLD,
    country: 'US',
    default_currency: 'usd',
    charges_enabled: false,
    payouts_enabled: false,
    details_submitted: true,
    requirements_due: { currently_due: [], past_due: [], eventually_due: [] },
    disabled_reason: null,
    deauthorized_at: DISCONNECTED_AT,
    created_at: new Date('2026-11-01T00:00:00Z'),
    updated_at: new Date('2026-12-20T10:00:00Z'),
  };
}

function connectedRow(over: Row = {}): Row {
  return {
    ...disconnectedRow(),
    stripe_account_id: KEPT,
    charges_enabled: true,
    payouts_enabled: true,
    deauthorized_at: null,
    ...over,
  };
}

const notNull = (v: unknown) =>
  !!v && typeof v === 'object' && 'not' in v && (v as { not: unknown }).not === null;
const matches = (row: Row, where: Row) =>
  Object.entries(where).every(([k, v]) => (notNull(v) ? row[k] != null : row[k] === v));

/** In-memory Prisma: ConnectAccount rows, the coach, and the webhook dedup table. */
function makePrisma(rows: Row[]) {
  let tick = Date.parse('2026-12-21T00:00:00Z');
  const stamp = () => new Date((tick += 1000));
  const swaps: number[] = [];
  const processed: Row[] = [];
  const stub: Row = {
    _rows: rows,
    _swaps: swaps,
    user: {
      findUnique: jest.fn(async ({ where }: { where: Row }) =>
        where.id === COACH ? { id: COACH, email: COACH_EMAIL } : null,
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
          country: 'US',
          default_currency: 'usd',
          charges_enabled: false,
          payouts_enabled: false,
          details_submitted: false,
          requirements_due: null,
          disabled_reason: null,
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
        Object.assign(r, data, { updated_at: stamp() });
        return { ...r };
      }),
      updateMany: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const hit = rows.filter((x) => matches(x, where));
        for (const r of hit) Object.assign(r, data, { updated_at: stamp() });
        swaps.push(hit.length);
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

/** Method-level Stripe fake. A closed account gets no link and no read. */
function makeStripe(answers: Record<string, Row> = {}) {
  const closed = new Set<string>([OLD]);
  return {
    _closed: closed,
    isConfigured: () => true,
    createExpressAccount: jest.fn(async (_args: Row): Promise<Row> => freshExpress(NEW)),
    retrieveAccount: jest.fn(async (id: string): Promise<Row> => {
      if (answers[id]) return answers[id];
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
}

function setup(rows: Row[], answers: Record<string, Row> = {}) {
  const prisma = makePrisma(rows);
  const stripe = makeStripe(answers);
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
  const audit = { write: jest.fn(async () => undefined), list: jest.fn(async () => []) };
  const analytics = { capture: jest.fn(), identify: jest.fn() };
  const billing: BillingService = Reflect.construct(BillingService, [
    prisma,
    analytics,
    audit,
    connect,
  ]);
  const req = { user: { id: COACH } } as never;
  return { prisma, rows, stripe, connect, coachConnect, controller, billing, req };
}

const ENV_KEYS = ['FLY_APP_NAME', 'STRIPE_CONNECT_REFRESH_URL', 'STRIPE_CONNECT_RETURN_URL'];
const saved: Record<string, string | undefined> = {};
let logSpy: jest.SpyInstance;
let warnSpy: jest.SpyInstance;
const reconnectLines = () =>
  logSpy.mock.calls
    .map((c) => String(c[0]))
    .filter((l) => l.includes('CONNECT_RECONNECTED_NEW_ACCOUNT'));

beforeEach(() => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  delete process.env.STRIPE_CONNECT_REFRESH_URL;
  delete process.env.STRIPE_CONNECT_RETURN_URL;
  // The return and refresh addresses are built from the Fly app name.
  process.env.FLY_APP_NAME = 'tgp-connect-followup-test';
  logSpy = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  warnSpy = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  logSpy.mockRestore();
  warnSpy.mockRestore();
});

describe('CONNECT-FOLLOWUP-BE reconnect: a disconnected coach can connect Stripe again', () => {
  it.each([
    ['the Get paid route (createIfMissing)', { createIfMissing: true }],
    ['the older /v1/connect/accounts route', {}],
  ])(
    'r1: %s makes ONE new Express account under a key that names the old account, swaps the row and mints the link for the new account',
    async (_route, opts) => {
      const { rows, stripe, prisma, connect } = setup([disconnectedRow()]);

      const link = await connect.createOnboardingLink(COACH, opts);

      expect(stripe.createExpressAccount).toHaveBeenCalledTimes(1);
      expect(stripe.createExpressAccount).toHaveBeenCalledWith({
        country: 'US',
        email: COACH_EMAIL,
        metadata: { tgp_coach_user_id: COACH },
        idempotencyKey: `connect-account-${COACH}-after-${OLD}`,
      });
      // Stripe replays connect-account-<coach> (the old account) for at least 24 hours.
      expect(stripe.createExpressAccount.mock.calls[0][0].idempotencyKey).not.toBe(
        `connect-account-${COACH}`,
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: 'ca-1',
        coach_user_id: COACH,
        stripe_account_id: NEW,
        deauthorized_at: null,
        charges_enabled: false,
        payouts_enabled: false,
        details_submitted: false,
        country: 'US',
        default_currency: 'usd',
        requirements_due: REQUIREMENTS_NEW,
        disabled_reason: 'requirements.past_due',
      });
      // One conditional write: this coach, the old account, still disconnected.
      expect(prisma.connectAccount.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.connectAccount.updateMany.mock.calls[0][0].where).toEqual({
        coach_user_id: COACH,
        stripe_account_id: OLD,
        deauthorized_at: { not: null },
      });
      expect(prisma._swaps).toEqual([1]);
      expect(prisma.connectAccount.create).not.toHaveBeenCalled();
      // The link is for the new account, under the existing key shape.
      expect(stripe.createAccountLink).toHaveBeenCalledTimes(1);
      expect(stripe.createAccountLink.mock.calls[0][0].account).toBe(NEW);
      expect(stripe.createAccountLink.mock.calls[0][0].idempotencyKey).toMatch(LINK_KEY(NEW));
      expect(link.url).toBe(`https://connect.stripe.com/setup/e/${NEW}`);
      // One server line: closed code, coach, old and new account, no free text.
      expect(reconnectLines()).toEqual([RECONNECT_LINE]);
    },
  );

  it('r1: the addresses are checked first, so a bad setting makes no account and leaves the row as it was', async () => {
    const { rows, stripe, prisma, controller, req } = setup([disconnectedRow()]);
    delete process.env.FLY_APP_NAME;

    const err = await controller.onboardingLink(req, {}).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(503);
    expect(stripe.createExpressAccount).not.toHaveBeenCalled();
    expect(stripe.createAccountLink).not.toHaveBeenCalled();
    expect(prisma.connectAccount.updateMany).not.toHaveBeenCalled();
    expect(rows).toEqual([disconnectedRow()]);
  });

  it('r2: two taps at once send the SAME create key, the row is swapped once, and both get a link for the new account', async () => {
    const { rows, stripe, prisma, controller, req } = setup([disconnectedRow()]);
    // Hold both creates until both requests have read the disconnected row.
    let release!: () => void;
    const bothIn = new Promise<void>((r) => (release = r));
    stripe.createExpressAccount.mockImplementation(async () => {
      if (stripe.createExpressAccount.mock.calls.length === 2) release();
      await bothIn;
      return freshExpress(NEW);
    });

    const [a, b] = await Promise.all([
      controller.onboardingLink(req, {}),
      controller.onboardingLink(req, {}),
    ]);

    const keys = stripe.createExpressAccount.mock.calls.map((c) => c[0].idempotencyKey);
    expect(keys).toEqual([
      `connect-account-${COACH}-after-${OLD}`,
      `connect-account-${COACH}-after-${OLD}`,
    ]);
    // Both writes carry the condition; only the first one matches.
    expect(prisma.connectAccount.updateMany).toHaveBeenCalledTimes(2);
    for (const [arg] of prisma.connectAccount.updateMany.mock.calls) {
      expect(arg.where).toEqual({
        coach_user_id: COACH,
        stripe_account_id: OLD,
        deauthorized_at: { not: null },
      });
    }
    expect(prisma._swaps).toEqual([1, 0]);
    expect(reconnectLines()).toEqual([RECONNECT_LINE]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stripe_account_id: NEW, deauthorized_at: null });
    expect(stripe.createAccountLink.mock.calls.map((c) => c[0].account)).toEqual([NEW, NEW]);
    expect(a.url).toBe(`https://connect.stripe.com/setup/e/${NEW}`);
    expect(b.url).toBe(`https://connect.stripe.com/setup/e/${NEW}`);
  });

  it('r2: a second tap after the swap makes no new account and mints the link for the new account', async () => {
    const { stripe, prisma, controller, req } = setup([disconnectedRow()]);

    await controller.onboardingLink(req, {});
    const second = await controller.onboardingLink(req, {});

    expect(stripe.createExpressAccount).toHaveBeenCalledTimes(1);
    expect(prisma.connectAccount.updateMany).toHaveBeenCalledTimes(1);
    expect(stripe.createAccountLink.mock.calls.map((c) => c[0].account)).toEqual([NEW, NEW]);
    expect(second.url).toBe(`https://connect.stripe.com/setup/e/${NEW}`);
    expect(reconnectLines()).toHaveLength(1);
  });

  it('r3: Stripe refuses the new account: the row is unchanged and the route answers as it does today for a Stripe error', async () => {
    const { rows, stripe, prisma, controller, req } = setup([disconnectedRow()]);
    stripe.createExpressAccount.mockRejectedValue(refusal());

    const err = await controller.onboardingLink(req, {}).then(
      () => null,
      (e: unknown) => e,
    );

    // Main answers the same for its refused link on the old account: Stripe's
    // status with { error: STRIPE_CONNECT_ERROR, message, stripeCode }.
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(400);
    expect((err as HttpException).getResponse()).toEqual({
      error: 'STRIPE_CONNECT_ERROR',
      message: 'refused by the test fake',
      stripeCode: 'account_invalid',
    });
    expect(rows).toEqual([disconnectedRow()]);
    expect(prisma.connectAccount.updateMany).not.toHaveBeenCalled();
    expect(prisma.connectAccount.update).not.toHaveBeenCalled();
    expect(stripe.createAccountLink.mock.calls.map((c) => c[0].account)).not.toContain(NEW);
    expect(reconnectLines()).toEqual([]);
  });

  it.each([
    ['connected and ready', connectedRow()],
    [
      'connected, not ready',
      connectedRow({ charges_enabled: false, payouts_enabled: false, details_submitted: false }),
    ],
  ])(
    'r4: a coach %s gets the link for the same account, with no new account (as today)',
    async (_state, row) => {
      const { rows, stripe, prisma, controller, req } = setup([row]);

      const link = await controller.onboardingLink(req, {});

      expect(stripe.createExpressAccount).not.toHaveBeenCalled();
      expect(prisma.connectAccount.updateMany).not.toHaveBeenCalled();
      expect(stripe.createAccountLink).toHaveBeenCalledTimes(1);
      expect(stripe.createAccountLink.mock.calls[0][0].account).toBe(KEPT);
      expect(stripe.createAccountLink.mock.calls[0][0].idempotencyKey).toMatch(LINK_KEY(KEPT));
      expect(link.url).toBe(`https://connect.stripe.com/setup/e/${KEPT}`);
      expect(rows).toEqual([row]);
      expect(reconnectLines()).toEqual([]);
    },
  );

  it('r4: a coach with no row gets an account under connect-account-<coach> and its link (as today)', async () => {
    const { rows, stripe, prisma, controller, req } = setup([]);
    stripe.createExpressAccount.mockResolvedValue(freshExpress(KEPT));

    const link = await controller.onboardingLink(req, {});

    expect(stripe.createExpressAccount).toHaveBeenCalledTimes(1);
    expect(stripe.createExpressAccount).toHaveBeenCalledWith({
      country: 'US',
      email: COACH_EMAIL,
      metadata: { tgp_coach_user_id: COACH },
      idempotencyKey: `connect-account-${COACH}`,
    });
    expect(prisma.connectAccount.create).toHaveBeenCalledTimes(1);
    expect(prisma.connectAccount.updateMany).not.toHaveBeenCalled();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ stripe_account_id: KEPT, deauthorized_at: null });
    expect(stripe.createAccountLink.mock.calls[0][0].account).toBe(KEPT);
    expect(link.url).toBe(`https://connect.stripe.com/setup/e/${KEPT}`);
    expect(reconnectLines()).toEqual([]);
  });

  it('r4: the older route with no row answers CONNECT_ACCOUNT_NOT_FOUND and makes nothing (as today)', async () => {
    const { rows, stripe, connect } = setup([]);

    const err = await connect.createOnboardingLink(COACH).then(
      () => null,
      (e: unknown) => e,
    );

    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(404);
    expect((err as HttpException).getResponse()).toMatchObject({
      error: 'CONNECT_ACCOUNT_NOT_FOUND',
    });
    expect(stripe.createExpressAccount).not.toHaveBeenCalled();
    expect(stripe.createAccountLink).not.toHaveBeenCalled();
    expect(rows).toEqual([]);
  });

  // Stripe's real shape puts the connected account on the event (top-level
  // `account`); the older made-up shape puts it on the data object. Both
  // name the OLD account here.
  const lateOldAccountEvents: Array<[string, Row]> = [
    [
      'account.updated',
      {
        id: 'evt_late_account',
        type: 'account.updated',
        account: OLD,
        data: { object: { ...readyAnswer(OLD) } },
      },
    ],
    [
      'capability.updated',
      {
        id: 'evt_late_capability',
        type: 'capability.updated',
        account: OLD,
        data: {
          object: { id: 'card_payments', object: 'capability', account: OLD, status: 'active' },
        },
      },
    ],
    [
      'account.application.deauthorized (Stripe shape)',
      {
        id: 'evt_late_deauth',
        type: 'account.application.deauthorized',
        account: OLD,
        data: { object: { id: 'ca_TestPlatformApp', object: 'application' } },
      },
    ],
    [
      'account.application.deauthorized (older shape)',
      {
        id: 'evt_late_deauth_old',
        type: 'account.application.deauthorized',
        data: { object: { id: OLD } },
      },
    ],
  ];

  it.each(lateOldAccountEvents)(
    'r5: after the swap, a late %s for the OLD account changes nothing on the new row',
    async (_type, event) => {
      const { rows, stripe, prisma, controller, billing, req } = setup([disconnectedRow()], {
        [OLD]: readyAnswer(OLD),
      });
      await controller.onboardingLink(req, {});
      expect(rows[0]).toMatchObject({ stripe_account_id: NEW, deauthorized_at: null });
      const before = { ...rows[0] };
      stripe.retrieveAccount.mockClear();
      prisma.connectAccount.update.mockClear();
      prisma.connectAccount.updateMany.mockClear();

      const result = await billing.handleEvent(event as never);

      expect(result.processed).toBe(true);
      expect(rows).toEqual([before]);
      expect(stripe.retrieveAccount).not.toHaveBeenCalled();
      expect(prisma.connectAccount.update).not.toHaveBeenCalled();
      expect(prisma.connectAccount.updateMany).not.toHaveBeenCalled();
    },
  );

  it.each(lateOldAccountEvents)(
    'r5: a row already on a new account (as the swap leaves it) is never reached by a late %s for the old account',
    async (_type, event) => {
      const swapped = connectedRow({
        stripe_account_id: NEW,
        charges_enabled: false,
        payouts_enabled: false,
        details_submitted: false,
      });
      const { rows, stripe, prisma, billing } = setup([swapped], { [OLD]: readyAnswer(OLD) });

      const result = await billing.handleEvent(event as never);

      expect(result.processed).toBe(true);
      expect(rows).toEqual([swapped]);
      expect(stripe.retrieveAccount).not.toHaveBeenCalled();
      expect(prisma.connectAccount.update).not.toHaveBeenCalled();
    },
  );

  it('r6: after the swap every reader uses the new account and treats the coach as not disconnected', async () => {
    const { rows, stripe, connect, coachConnect, controller, req } = setup([disconnectedRow()]);
    await controller.onboardingLink(req, {});

    stripe.retrieveAccount.mockClear();
    const view = await connect.getStatusForCoach(COACH);
    expect(view).toMatchObject({ stripe_account_id: NEW, deauthorized_at: null });
    expect(view?.is_fully_onboarded).toBe(false);
    // Not disconnected and not ready, so it re-reads the NEW account.
    expect(stripe.retrieveAccount.mock.calls).toEqual([[NEW]]);

    stripe.retrieveAccount.mockClear();
    const refreshed = await connect.refreshNotReady({ ...rows[0] } as never);
    expect(refreshed).toMatchObject({ stripe_account_id: NEW, deauthorized_at: null });
    expect(stripe.retrieveAccount.mock.calls).toEqual([[NEW]]);

    stripe.retrieveAccount.mockClear();
    const fresh = await connect.freshAccountForCoach(COACH);
    expect(fresh.fresh).toBe(true);
    expect(fresh.row).toMatchObject({ stripe_account_id: NEW, deauthorized_at: null });
    expect(stripe.retrieveAccount.mock.calls).toEqual([[NEW]]);

    // What the phone shows: the existing "Finish your Stripe details" state.
    const status = await coachConnect.getStatus(COACH, false);
    expect(status).toMatchObject({
      configured: false,
      charges_enabled: false,
      payouts_enabled: false,
      account_id: NEW,
      state: 'details_needed',
      details_submitted: false,
    });
  });
});

describe('CONNECT-FOLLOWUP-BE guard: a late Stripe read never turns a disconnected account back on', () => {
  it('g1: syncFromStripe returns a disconnected row unchanged, with no Stripe read, even when Stripe would answer ready', async () => {
    const { rows, stripe, prisma, connect } = setup([disconnectedRow()], {
      [OLD]: readyAnswer(OLD),
    });

    const out = await connect.syncFromStripe(OLD);

    expect(stripe.retrieveAccount).not.toHaveBeenCalled();
    expect(prisma.connectAccount.update).not.toHaveBeenCalled();
    expect(out).toEqual(disconnectedRow());
    expect(rows).toEqual([disconnectedRow()]);
    expect(rows[0].charges_enabled).toBe(false);
    expect(rows[0].payouts_enabled).toBe(false);
  });

  it.each(['account.updated', 'capability.updated'])(
    'g2: a %s webhook for a disconnected account leaves charges and payouts off and the checkout gate closed',
    async (type) => {
      const { rows, stripe, prisma, billing } = setup([disconnectedRow()], {
        [OLD]: readyAnswer(OLD),
      });
      const object =
        type === 'account.updated'
          ? { ...readyAnswer(OLD) }
          : { id: 'card_payments', object: 'capability', account: OLD, status: 'active' };

      const result = await billing.handleEvent({
        id: `evt_after_disconnect_${type}`,
        type,
        account: OLD,
        data: { object },
      } as never);

      expect(result.processed).toBe(true);
      expect(stripe.retrieveAccount).not.toHaveBeenCalled();
      expect(prisma.connectAccount.update).not.toHaveBeenCalled();
      expect(rows).toEqual([disconnectedRow()]);
      // The share link, guest checkout and renewal hold read this predicate.
      expect(isConnectAccountReadyForCheckout(rows[0] as never)).toBe(false);
    },
  );

  it('g2: POST /coach/connect/status/refresh for a disconnected coach: refreshed is false and the status still reads disconnected', async () => {
    const { rows, stripe, controller, req } = setup([disconnectedRow()], {
      [OLD]: readyAnswer(OLD),
    });

    const out = await controller.refreshStatus(req);

    expect(stripe.retrieveAccount).not.toHaveBeenCalled();
    expect(out).toMatchObject({
      refreshed: false,
      state: 'deauthorized',
      configured: false,
      charges_enabled: false,
      payouts_enabled: false,
      account_id: OLD,
    });
    expect(rows).toEqual([disconnectedRow()]);
  });

  it('g3: a row that is not disconnected still syncs from Stripe as today', async () => {
    const pending = connectedRow({
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: false,
    });
    const { rows, stripe, connect, billing, controller, req } = setup([pending], {
      [KEPT]: readyAnswer(KEPT),
    });

    const out = await connect.syncFromStripe(KEPT);
    expect(stripe.retrieveAccount.mock.calls).toEqual([[KEPT]]);
    expect(out).toMatchObject({
      stripe_account_id: KEPT,
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
    });
    expect(rows[0]).toMatchObject({ charges_enabled: true, payouts_enabled: true });

    // The webhook and the refresh route reach the same read.
    Object.assign(rows[0], { charges_enabled: false, payouts_enabled: false });
    stripe.retrieveAccount.mockClear();
    await billing.handleEvent({
      id: 'evt_pending_account',
      type: 'account.updated',
      account: KEPT,
      data: { object: { ...readyAnswer(KEPT) } },
    } as never);
    expect(stripe.retrieveAccount.mock.calls).toEqual([[KEPT]]);
    expect(rows[0]).toMatchObject({ charges_enabled: true, payouts_enabled: true });

    Object.assign(rows[0], { charges_enabled: false, payouts_enabled: false });
    stripe.retrieveAccount.mockClear();
    const status = await controller.refreshStatus(req);
    expect(stripe.retrieveAccount.mock.calls).toEqual([[KEPT]]);
    expect(status).toMatchObject({ refreshed: true, state: 'active', configured: true });
  });
});
