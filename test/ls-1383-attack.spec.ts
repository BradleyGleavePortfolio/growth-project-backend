// INVITE-GET-PAID-BE (ALM-D119, #ALM-E131, #DYN-E29 "make all coaches sign up for stripe payouts") —
// a coach shares nothing before Get paid is finished, free or paid. The coach's link and codes answer
// `share_needs_get_paid`: true while the coach cannot sell now, whatever the link or code gives. The
// phone then shows the Get paid stop in place of Share. The server refuses nothing for it.
//
// These specs run the real answers, the real ConnectService (over a Stripe double), the real join and
// both real checkouts on one in-memory store, so both halves are held: the field, and that whoever
// holds the same link or code joins as before.
import { ConflictException, Logger } from '@nestjs/common';
import type { CoachPackage, ConnectCustomer } from '@prisma/client';
import { CheckoutService } from '../src/checkout/checkout.service';
import { SubscriptionCheckoutService } from '../src/checkout/subscription-checkout.service';
import { ConnectModule } from '../src/connect/connect.module';
import { ConnectService } from '../src/connect/connect.service';
import { CoachCodeToolsService } from '../src/invite-codes/coach-code-tools.service';
import { InviteCodesController } from '../src/invite-codes/invite-codes.controller';
import { InviteCodesModule } from '../src/invite-codes/invite-codes.module';
import { InviteCodesService } from '../src/invite-codes/invite-codes.service';
import { TrialCheckoutCapability } from '../src/packages/trials/trial-checkout-capability';
import { TrialUsageService } from '../src/packages/trials/trial-usage.service';
import { PrismaService } from '../src/prisma.service';
import {
  makeCheckoutHelpers,
  makeFakePrisma,
  makeFakeStripe,
  matchWhere,
} from './support/b-recur-fakes';
import { makeTrialUsageTable, stub } from './utils/trial-fakes';

const COACH = '22222222-2222-4222-8222-222222222222';
const SUB = '33333333-3333-4333-8333-333333333333'; // a team member of COACH
const CLIENT = '11111111-1111-4111-8111-111111111111';
const KEY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ACCOUNT = 'acct_coach';
const LINK = 'TGP-L1NKAAA';
const ROW = 'TGP-R0WAAAA';
const NOW = new Date('2026-12-22T17:30:00.000Z');
const FIELD = 'share_needs_get_paid';
type Row = Record<string, any>;

const pkg = (id: string, created: string, over: Row = {}) =>
  stub<CoachPackage>({
    id,
    coach_id: COACH,
    name: `Plan ${id}`,
    amount_cents: 4900,
    currency: 'usd',
    billing_type: 'one_time',
    interval: null,
    interval_count: 1,
    recurring_amount_cents: null,
    trial_days: 0,
    is_active: true,
    archived_at: null,
    published_at: new Date('2026-09-01'),
    requires_contract: false,
    contract_template_id: null,
    created_at: new Date(created),
    ...over,
  });
const ONCE = pkg('p-once', '2026-02-01');
const MONTHLY = pkg('p-monthly', '2026-03-01', { billing_type: 'recurring', interval: 'month' });
const FREE = pkg('p-free', '2026-04-01', { amount_cents: 0 });
const FREE_FIRST = pkg('p-free-first', '2026-01-01', { amount_cents: 0 });
const ARCHIVED = pkg('p-archived', '2026-01-02', { archived_at: new Date('2026-09-02') });

const READY = {
  charges_enabled: true,
  payouts_enabled: true,
  details_submitted: true,
  disabled_reason: null,
  deauthorized_at: null,
};
/** Every state of the coach's account, and whether a sale can start. */
const ACCOUNTS: Array<[string, Row | null, boolean]> = [
  ['no account', null, false],
  ['charges off', { ...READY, charges_enabled: false }, false],
  ['payouts off', { ...READY, payouts_enabled: false }, false],
  ['details missing', { ...READY, details_submitted: false }, false],
  ['something disabled', { ...READY, disabled_reason: 'requirements.past_due' }, false],
  ['disconnected', { ...READY, deauthorized_at: new Date('2026-12-01') }, false],
  ['ready', READY, true],
];
/** Every pick of a link or code: packages, pick, and whether a new client pays in the app. */
const PICKS: Array<[string, CoachPackage[], Row, boolean]> = [
  ['a paid default', [ONCE, FREE], {}, true],
  ['a paid monthly default', [MONTHLY], {}, true],
  ['a free default', [FREE_FIRST, ONCE], {}, false],
  ['no package at all', [], {}, false],
  ['a picked paid package', [FREE_FIRST, MONTHLY], { package_id: MONTHLY.id }, true],
  ['a picked free package', [ONCE, FREE], { package_id: FREE.id }, false],
  ['a free code', [ONCE], { package_id: ONCE.id, grant_mode: 'free' }, false],
  ['a prepaid code', [ONCE], { package_id: ONCE.id, grant_mode: 'prepaid' }, false],
  ['an archived pick over a paid default', [ARCHIVED, ONCE], { package_id: ARCHIVED.id }, true],
  [
    'an archived free pick over a paid default',
    [ARCHIVED, ONCE],
    { package_id: ARCHIVED.id, grant_mode: 'free' },
    true,
  ],
];

const codeRow = (over: Row = {}): Row => ({
  id: `row-${over.code ?? ROW}`,
  code: ROW,
  coach_id: COACH,
  label: null,
  created_at: NOW,
  revoked: false,
  revoked_at: null,
  expires_at: null,
  max_uses: null,
  used_count: 0,
  intended_email: null,
  invited_by_user_id: null,
  successor_code: null,
  package_id: null,
  grant_mode: 'none',
  rotated_from: null,
  rotated_to: null,
  ...over,
});

/** One coach (and a team member), a coachless client, the coach's link and codes, and Stripe's own copy. */
function world(opts: { account?: Row | null; atStripe?: Row; rows?: CoachPackage[]; pick?: Row }) {
  const { account = null, rows = [ONCE], pick = {} } = opts;
  const db = makeFakePrisma();
  db.packageTrialUsage = makeTrialUsageTable();
  db._users.push(
    { id: CLIENT, email: 'client@example.com', name: 'Client', role: 'student', coach_id: null },
    { id: COACH, email: 'coach@example.com', name: 'Sam Rivera', role: 'coach', coach_id: null },
  );
  db._packages.push(...rows.map((r) => ({ ...r })));
  if (account) {
    db._accounts.push({
      id: 'ca-1',
      coach_user_id: COACH,
      stripe_account_id: ACCOUNT,
      ...account,
    });
  }
  const codes = [codeRow(pick)];
  const profile: Row = {
    user_id: COACH,
    invite_code: LINK,
    invite_code_package_id: pick.package_id ?? null,
    invite_code_grant_mode: pick.grant_mode ?? 'none',
    created_at: NOW,
    user: { id: COACH, role: 'coach' },
  };
  const one = (list: Row[]) =>
    jest.fn(async ({ where }: Row) => list.find((r) => matchWhere(r, where)) ?? null);
  const change = (list: Row[]) => async (args: Row) => {
    const hits = list.filter((r) => matchWhere(r, args.where));
    for (const r of hits)
      for (const [key, value] of Object.entries<any>(args.data))
        r[key] = value?.increment ? r[key] + value.increment : value;
    return { count: hits.length };
  };
  db.user.updateMany = jest.fn(change(db._users));
  db.coachProfile = { findUnique: one([profile]), updateMany: jest.fn(change([profile])) };
  db.teamSubCoachAssignment = {
    findFirst: jest.fn(async ({ where }: Row) =>
      where.sub_coach_id === SUB ? { head_coach_id: COACH } : null,
    ),
  };
  db.teamAuditEvent = { create: jest.fn(async () => ({})) };
  const ledger: Row[] = [];
  db.inviteRedemption = {
    groupBy: jest.fn(async () =>
      [...new Set(ledger.map((r) => r.code))].map((code) => ({
        code,
        _count: { _all: ledger.filter((r) => r.code === code).length },
      })),
    ),
    create: jest.fn(async ({ data }: Row) => ledger[ledger.push(data) - 1]),
  };
  db.inviteCode = {
    findUnique: jest.fn(async ({ where: { coach: _coach, ...where } }: Row) => {
      const hit = codes.find((c) => matchWhere(c, where));
      return hit ? { ...hit, coach: { id: COACH, name: 'Sam', role: 'coach' } } : null;
    }),
    findMany: jest.fn(async ({ where }: Row) => codes.filter((c) => matchWhere(c, where))),
    create: jest.fn(async ({ data }: Row) => {
      codes.push(codeRow({ ...data, id: `row-${data.code}` }));
      return codes[codes.length - 1];
    }),
    updateMany: jest.fn(change(codes)),
  };
  const packagesOf = ({ where: { NOT, ...where } }: Row) =>
    db._packages
      .filter((p: Row) => matchWhere(p, where) && !(NOT && matchWhere(p, NOT)))
      .sort((a: Row, b: Row) => a.created_at.getTime() - b.created_at.getTime());
  db.coachPackage.findFirst = jest.fn(async (args: Row) => packagesOf(args)[0] ?? null);
  db.coachPackage.findMany = jest.fn(async (args: Row) => packagesOf(args));
  db.coachPackage.create = jest.fn(async ({ data }: Row) => pkg('p-started', '2026-12-22', data));
  db.connectAccount = {
    findUnique: one(db._accounts),
    update: jest.fn(async ({ where, data }: Row) => {
      const row = db._accounts.find((r: Row) => matchWhere(r, where));
      Object.assign(row, data);
      return { ...row };
    }),
  };

  // Stripe answers what it holds; by default that is what our own row says.
  const atStripe: Row = opts.atStripe ?? account ?? {};
  const retrieveAccount = jest.fn(async () => ({
    ...atStripe,
    requirements: { disabled_reason: atStripe.disabled_reason ?? null },
  }));
  const connect = new ConnectService(
    db,
    stub<ConstructorParameters<typeof ConnectService>[1]>({ retrieveAccount }),
  );
  const grants = {
    joinGrantActive: jest.fn(async () => true),
    grantForJoinTx: jest.fn(async () => ({ status: 'created', purchase_id: 'cp-grant' })),
    flushAfterCommit: jest.fn(),
    assertBindablePackage: jest.fn(async (_coach: string, id: string) => id),
  };
  type Inv = ConstructorParameters<typeof InviteCodesService>;
  const audit = stub<Inv[3]>({ write: jest.fn(async () => undefined) });
  const capability = new TrialCheckoutCapability();
  const invites = new InviteCodesService(
    db,
    stub<Inv[1]>({ capture: jest.fn() }),
    stub<Inv[2]>({}),
    audit,
    stub<Inv[4]>(grants),
    new TrialUsageService(db, capability),
  );
  // Built by position, as the older specs do; the connect service is the LAST argument of both.
  const link: InviteCodesController = Reflect.construct(InviteCodesController, [
    invites,
    {},
    db,
    connect,
  ]);
  const tools: CoachCodeToolsService = Reflect.construct(CoachCodeToolsService, [
    db,
    invites,
    audit,
    grants,
    connect,
  ]);

  // The two in-app checkouts, as test/code-packages-pick-be.spec.ts builds them.
  const packages = {
    getById: jest.fn(async (id: string) => db._packages.find((p: Row) => p.id === id) ?? null),
  };
  const plan = { application_fee_cents: 98, head_coach_split_cents: 0, head_coach_id: null };
  const fees = { planFor: jest.fn(async () => plan) };
  const pay = {
    createPaymentIntent: jest.fn(async () => ({ id: 'pi_1', client_secret: 'pi_1_secret' })),
    createEphemeralKey: jest.fn(async () => ({ secret: 'ek_1' })),
  };
  type Pi = ConstructorParameters<typeof CheckoutService>;
  const oneTime = new CheckoutService(
    db,
    stub<Pi[1]>(pay),
    stub<Pi[2]>(packages),
    stub<Pi[3]>({ ready: true }),
    stub<Pi[4]>(fees),
    stub<Pi[5]>({ evaluate: jest.fn(async () => ({ ok: true })) }),
    connect,
  );
  const customer = stub<ConnectCustomer>({ stripe_customer_id: 'cus_1' });
  jest.spyOn(oneTime, 'ensureCustomer').mockResolvedValue(customer);
  type Sb = ConstructorParameters<typeof SubscriptionCheckoutService>;
  const monthly = new SubscriptionCheckoutService(
    db,
    makeFakeStripe(),
    stub<Sb[2]>(packages),
    stub<Sb[3]>({ ready: true }),
    stub<Sb[4]>(fees),
    stub<Sb[5]>(makeCheckoutHelpers(db)),
    capability,
    connect,
  );

  const req = stub<Parameters<InviteCodesController['getMyInviteLink']>[0]>({
    user: { id: COACH, role: 'coach' },
  });
  /** What a NEW client meets on this code: joined, asked to pay and let through, or refused. */
  const client = async (code: string): Promise<string> => {
    const { join } = await invites.attachUserToCoachByCode(CLIENT, code);
    if (join?.status !== 'checkout_required') return `join ${join?.status}`;
    const bought = db._packages.find((p: Row) => p.id === join.package.id);
    const input = { package_id: bought.id, idempotency_key: KEY, join_code: code };
    try {
      if (bought.billing_type === 'one_time')
        await oneTime.createPaymentIntentForClient(CLIENT, input);
      else await monthly.createSubscriptionIntent(CLIENT, input);
      return 'sale starts';
    } catch (err) {
      if (!(err instanceof ConflictException)) throw err;
      return `sale refused ${Reflect.get(Object(err.getResponse()), 'error')}`;
    }
  };
  return { db, codes, retrieveAccount, invites, link, tools, req, client };
}

const saysOf = (answer: object | null | undefined) => Reflect.get(Object(answer), FIELD);
/** The coach's link and the code ROW, as the two answers give them. */
async function answers(w: ReturnType<typeof world>) {
  const link = await w.link.getMyInviteLink(w.req);
  const { codes } = await w.tools.list(COACH);
  const by = (code: string) => saysOf(codes.find((c) => c.code === code));
  return { link: saysOf(link), linkInCodes: by(LINK), row: by(ROW) };
}
const all = (value: boolean) => ({ link: value, linkInCodes: value, row: value });
const actor = { id: COACH, role: 'coach' };

let warn: jest.SpyInstance;
beforeEach(() => {
  jest.useFakeTimers({
    doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'],
  });
  jest.setSystemTime(NOW);
  warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

// ================= LS round 1: own attacks =================
import { createServer, type Server } from 'http';
import type { AddressInfo } from 'net';
import { Test } from '@nestjs/testing';
import { AppModule } from '../src/app.module';
import { StripeConnectApiService } from '../src/connect/stripe-connect-api.service';

const NOT_YET = { ...READY, payouts_enabled: false };
const later = (ms: number) => new Promise<'no answer'>((r) => setTimeout(() => r('no answer'), ms));

describe('LS attack: the answer itself', () => {
  it('two calls at once while Stripe is asked: what each says, and the read after', async () => {
    const w = world({ account: NOT_YET, atStripe: READY });
    let go: () => void = () => undefined;
    const gate = new Promise<void>((r) => (go = r));
    w.retrieveAccount.mockImplementation(async () => {
      await gate;
      return { ...READY, requirements: { disabled_reason: null } } as any;
    });
    const first = w.link.getMyInviteLink(w.req);
    await later(20);
    const second = await Promise.race([w.tools.list(COACH), later(500)]);
    go();
    const said = { first: saysOf(await first), second: second === 'no answer' ? second : second.codes.map(saysOf) };
    console.log('LS-OBS two at once', JSON.stringify(said), 'stripe', w.retrieveAccount.mock.calls.length);
    expect(second).not.toBe('no answer');
    expect(said.first).toBe(false);
    expect(await answers(w)).toEqual(all(false));
    expect(w.retrieveAccount).toHaveBeenCalledTimes(1);
  });

  describe('a real Stripe client over a socket', () => {
    let server: Server;
    let mode: 'silent' | 'stalls' | 'garbage' | '500' = 'silent';
    beforeAll(async () => {
      process.env.STRIPE_SECRET_KEY = ['sk', 'test', 'abc123'].join('_');
      server = createServer((_req, res) => {
        if (mode === 'silent') return;
        if (mode === '500') return void res.writeHead(500).end('{}');
        res.writeHead(200, { 'content-type': 'application/json' });
        if (mode === 'garbage') return void res.end('<html>');
        res.write('{"charges_enabled":');
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    });
    afterAll(async () => {
      delete process.env.STRIPE_SECRET_KEY;
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    });
    class Near extends StripeConnectApiService {
      protected readonly stripeTimeoutMs = 300;
      constructor() {
        super();
        const own = this.fetchImpl;
        const port = (server.address() as AddressInfo).port;
        this.fetchImpl = (_url, init) => own(`http://127.0.0.1:${port}/`, init);
      }
    }
    const withReal = () => {
      const w = world({ account: NOT_YET });
      const connect = new ConnectService(w.db, new Near() as any);
      const link: InviteCodesController = Reflect.construct(InviteCodesController, [
        w.invites,
        {},
        w.db,
        connect,
      ]);
      return { w, link };
    };
    it.each(['silent', '500', 'garbage'] as const)('Stripe %s: the link comes, saved row decides', async (m) => {
      mode = m;
      const { w, link } = withReal();
      const t = process.hrtime.bigint();
      const got = await Promise.race([link.getMyInviteLink(w.req), later(3000)]);
      console.log('LS-OBS', m, Number((process.hrtime.bigint() - t) / 1000000n), 'ms', JSON.stringify(got));
      expect(got).toMatchObject({ code: LINK, [FIELD]: true });
    });
    it('Stripe sends the head of its answer and then stalls (observed, not judged)', async () => {
      mode = 'stalls';
      const { w, link } = withReal();
      const t = process.hrtime.bigint();
      const asked = link.getMyInviteLink(w.req).catch(() => 'threw');
      const got = await Promise.race([asked, later(3000)]);
      console.log('LS-OBS stalls', Number((process.hrtime.bigint() - t) / 1000000n), 'ms', JSON.stringify(got));
      server.closeAllConnections();
      console.log('LS-OBS stalls, socket cut', JSON.stringify(await asked));
    });
  });

  it('200 codes and an old saved row: reads, writes and Stripe calls', async () => {
    const w = world({ account: NOT_YET, atStripe: READY });
    w.codes.push(...Array.from({ length: 199 }, (_, i) => codeRow({ code: `TGP-X${String(i).padStart(6, '0')}` })));
    const { codes } = await w.tools.list(COACH);
    expect(codes).toHaveLength(201);
    expect(new Set(codes.map(saysOf))).toEqual(new Set([false]));
    console.log(
      'LS-OBS 200 codes: account reads',
      w.db.connectAccount.findUnique.mock.calls.length,
      'account writes',
      w.db.connectAccount.update.mock.calls.length,
      'stripe',
      w.retrieveAccount.mock.calls.length,
    );
    expect(w.retrieveAccount).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an Error', () => new Error(`broken for ${COACH}`)],
    ['no Error at all', () => `broken for ${COACH}`],
    ['nothing', () => undefined],
  ])('the account read throws %s: every route still answers, each write happens once', async (_n, what) => {
    const w = world({ account: READY, rows: [ONCE, FREE] });
    w.db.connectAccount.findUnique = jest.fn(async () => {
      throw what();
    });
    const bare = (a: object) => JSON.stringify(a).includes(FIELD);
    const outs = [
      await w.link.getMyInviteLink(w.req),
      await w.link.regenerateMyInviteLink(w.req),
      await w.tools.list(COACH),
    ];
    const made = await w.tools.create(actor, { label: 'Desk' }, 'one-key-1234');
    const turned = await w.tools.rotate(actor, made.code.id, 0);
    const off = await w.tools.revoke(actor, turned.code.id);
    for (const o of [...outs, made, turned, off]) expect(bare(o)).toBe(false);
    expect(made.replayed).toBe(false);
    expect(turned.previous).toMatchObject({ status: 'revoked' });
    expect(off.code.status).toBe('revoked');
    // the link's reset archives one row, the create makes one, the rotate one
    expect(w.db.inviteCode.create).toHaveBeenCalledTimes(3);
    for (const [line] of warn.mock.calls) expect(line).not.toContain(COACH);
  });

  it('no refusal: with the account table broken a free link, a free code and the older create work', async () => {
    const broken = (w: ReturnType<typeof world>) => {
      for (const k of ['findUnique', 'update'])
        w.db.connectAccount[k] = jest.fn(async () => {
          throw new Error('no account table');
        });
      return w;
    };
    expect(await broken(world({ rows: [FREE] })).client(LINK)).toBe('join granted');
    const w = broken(world({ rows: [ONCE], pick: { package_id: ONCE.id, grant_mode: 'free' } }));
    expect(await w.client(ROW)).toBe('join granted');
    expect(w.db.connectAccount.findUnique).not.toHaveBeenCalled();
    const old = await w.invites.createForCoach(COACH, {});
    expect(old).toMatchObject({ coach_id: COACH });
    expect(old).not.toHaveProperty(FIELD);
    expect(w.db.connectAccount.findUnique).not.toHaveBeenCalled();
  });

  it("a team member's own link reads the member's own account (observed)", async () => {
    const w = world({ account: READY });
    const own: Row = { user_id: SUB, invite_code: 'TGP-SUBAAAA', invite_code_package_id: null, invite_code_grant_mode: 'none', created_at: NOW };
    const before = w.db.coachProfile.findUnique;
    w.db.coachProfile.findUnique = jest.fn(async (a: Row) => (a.where.user_id === SUB ? own : before(a)));
    const req = { user: { id: SUB, role: 'coach' } } as any;
    const link = await w.link.getMyInviteLink(req);
    const codes = (await w.tools.list(SUB)).codes;
    const made = await w.tools.create({ id: SUB, role: 'coach' }, {}, null);
    console.log('LS-OBS team member, head coach ready: own link', saysOf(link), 'list', codes.length, 'own code', saysOf(made.code));
    expect(saysOf(made.code)).toBe(false);
  });

  it('reading the link uses the minute the sale would have used (observed)', async () => {
    const meets = async (readFirst: boolean) => {
      const atStripe: Row = { ...NOT_YET };
      const w = world({ account: NOT_YET, atStripe });
      if (readFirst) await w.link.getMyInviteLink(w.req);
      Object.assign(atStripe, READY);
      jest.setSystemTime(NOW.getTime() + 10_000);
      const at10 = await w.client(LINK);
      jest.setSystemTime(NOW.getTime() + 60_000);
      const at60 = await w.client(ROW);
      jest.setSystemTime(NOW);
      return [at10, at60];
    };
    console.log('LS-OBS sale 10 s and 60 s after: no read', await meets(false), 'link read first', await meets(true));
  });

  it('disconnected, then connected again: true without a Stripe call, then false at once', async () => {
    const w = world({ account: { ...READY, deauthorized_at: NOW } });
    expect(await answers(w)).toEqual(all(true));
    expect(w.retrieveAccount).not.toHaveBeenCalled();
    Object.assign(w.db._accounts[0], { stripe_account_id: 'acct_new', deauthorized_at: null, ...NOT_YET });
    w.retrieveAccount.mockResolvedValue({ ...READY, requirements: { disabled_reason: null } } as any);
    expect(await answers(w)).toEqual(all(false));
  });

  it('a code that is being changed over but is used up, run out or turned off answers false', async () => {
    const next = { id: 'x', code: 'TGP-NEXTAAA' };
    for (const over of [
      { max_uses: 1, used_count: 1 },
      { max_uses: 1, used_count: 5 },
      { expires_at: NOW },
      { revoked: true, expires_at: new Date(NOW.getTime() + 1000) },
    ])
      expect((await answers(world({ pick: { rotated_to: next, ...over } }))).row).toBe(false);
    for (const over of [{}, { expires_at: new Date(NOW.getTime() + 1) }, { max_uses: 2, used_count: 1 }])
      expect((await answers(world({ pick: { rotated_to: next, ...over } }))).row).toBe(true);
  });

  it('every mix of the five account facts agrees with what the sale does', async () => {
    const wrong: string[] = [];
    for (let bits = 0; bits < 32; bits++) {
      const account = {
        charges_enabled: !!(bits & 1),
        payouts_enabled: !!(bits & 2),
        details_submitted: !!(bits & 4),
        disabled_reason: bits & 8 ? 'rejected.fraud' : null,
        deauthorized_at: bits & 16 ? NOW : null,
      };
      for (const rows of [[ONCE], [MONTHLY]]) {
        const said = await answers(world({ account, rows }));
        const met = await world({ account, rows }).client(LINK);
        if (JSON.stringify(said) !== JSON.stringify(all(met !== 'sale starts'))) wrong.push(`${bits} ${met}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe('LS attack: in the real app module', () => {
  it('the app starts, and both answers hold the one ConnectService the checkouts use', async () => {
    jest.useRealTimers();
    const app = await Test.createTestingModule({ imports: [AppModule] }).compile();
    const one = app.get(ConnectService, { strict: false });
    const of = (t: any) => (app.get(t, { strict: false }) as any).connect;
    expect(one).toBeInstanceOf(ConnectService);
    expect(of(InviteCodesController)).toBe(one);
    expect(of(CoachCodeToolsService)).toBe(one);
    expect(of(CheckoutService)).toBe(one);
    expect(of(SubscriptionCheckoutService)).toBe(one);
    expect((app.get(InviteCodesController, { strict: false }) as any).prisma).toBe(app.get(PrismaService, { strict: false }));
    await app.close();
  }, 60_000);
});
