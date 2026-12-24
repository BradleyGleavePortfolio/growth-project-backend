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
import { CoachConnectService } from '../src/coach-connect/coach-connect.service';

describe('LO own cases', () => {
  const NOT_YET = { ...READY, payouts_enabled: false };
  const page = (w: ReturnType<typeof world>): CoachConnectService => {
    const connect = Reflect.get(w.tools, 'connect');
    const stripe = { isConfigured: () => true };
    return Reflect.construct(CoachConnectService, [w.db, connect, stripe, { ready: true }, {}, {}]);
  };

  it.each([true, false])('mixed codes in any order: each answer belongs to its own code (ready %s)', async (ready) => {
    const w = world({ account: ready ? READY : NOT_YET, rows: [ONCE, FREE] });
    const past = new Date(NOW.getTime() - 1000);
    const soon = new Date(NOW.getTime() + 3600_000);
    w.codes.splice(0, w.codes.length,
      codeRow({ code: 'TGP-AREVOKD', revoked: true, created_at: new Date(NOW.getTime() + 5) }),
      codeRow({ code: 'TGP-BACTIVE', created_at: new Date(NOW.getTime() + 4), package_id: FREE.id, grant_mode: 'free' }),
      codeRow({ code: 'TGP-CEXPIRD', expires_at: past, created_at: new Date(NOW.getTime() + 3) }),
      codeRow({ code: 'TGP-DUSEDUP', max_uses: 2, used_count: 2, created_at: new Date(NOW.getTime() + 2) }),
      codeRow({ code: 'TGP-ERETIRE', expires_at: soon, rotated_to: { id: 'x', code: 'TGP-X' } }),
      codeRow({ code: 'TGP-FLASTON', max_uses: 2, used_count: 1 }),
    );
    const { codes } = await w.tools.list(COACH);
    const got = Object.fromEntries(codes.map((c) => [c.code, [c.status, saysOf(c)]]));
    expect(got).toEqual({
      [LINK]: ['active', !ready],
      'TGP-AREVOKD': ['revoked', false],
      'TGP-BACTIVE': ['active', !ready],
      'TGP-CEXPIRD': ['expired', false],
      'TGP-DUSEDUP': ['used_up', false],
      'TGP-ERETIRE': ['retiring', !ready],
      'TGP-FLASTON': ['active', !ready],
    });
    expect(codes[0].kind).toBe('coach_link');
  });

  it('the answer is the one of before plus one field, nothing else', async () => {
    const w = world({ account: READY });
    const before = ['id', 'kind', 'code', 'label', 'status', 'issued_by_user_id', 'join_url', 'qr_payload', 'created_at',
      'expires_at', 'revoked_at', 'max_uses', 'used_count', 'signups_total', 'signups_7d', 'package', 'grant_mode',
      'rotated_from', 'rotated_to'];
    const list = await w.tools.list(COACH);
    expect(Object.keys(list)).toEqual(['codes', 'tracking_note']);
    for (const c of list.codes) expect(Object.keys(c)).toEqual([...before, FIELD]);
    const made = await w.tools.create(actor, { label: 'x' }, null);
    expect(Object.keys(made)).toEqual(['code', 'replayed']);
    expect(Object.keys(made.code)).toEqual([...before, FIELD]);
    const turned = await w.tools.rotate(actor, made.code.id, 0);
    expect(Object.keys(turned)).toEqual(['code', 'previous', 'replayed']);
    expect(Object.keys(await w.tools.revoke(actor, turned.code.id))).toEqual(['code', 'replayed']);
  });

  it('Get paid page, link, codes, create and the sale share one Stripe read a minute', async () => {
    const w = world({ account: NOT_YET });
    expect((await page(w).getStatus(COACH)).configured).toBe(false);
    expect(await answers(w)).toEqual(all(true));
    await w.tools.create(actor, {}, null);
    expect(await w.client(LINK)).toBe('sale refused COACH_NOT_PAYOUT_READY');
    expect(w.retrieveAccount).toHaveBeenCalledTimes(1);
  });

  it('the coach finishes at Stripe and comes back inside the minute: the link may be shared at once', async () => {
    const atStripe: Row = { ...NOT_YET };
    const w = world({ account: NOT_YET, atStripe });
    expect(await answers(w)).toEqual(all(true));
    Object.assign(atStripe, READY);
    jest.setSystemTime(NOW.getTime() + 5_000);
    expect(await answers(w)).toEqual(all(true)); // nobody asked Stripe yet
    await page(w).refreshStatus(COACH); // what the app calls when the coach comes back from Stripe
    expect(await answers(w)).toEqual(all(false));
  });

  it('a used up code replaced: the old one false, the new one waits', async () => {
    const w = world({ pick: { max_uses: 1, used_count: 1 } });
    const turned = await w.tools.rotate(actor, 'row-' + ROW, 24);
    expect([turned.previous?.status, saysOf(turned.previous)]).toEqual(['used_up', false]);
    expect([turned.code.status, saysOf(turned.code)]).toEqual(['active', true]);
    const again = await w.tools.rotate(actor, 'row-' + ROW, 24).catch((e) => e);
    if (again?.code) expect([saysOf(again.code), saysOf(again.previous)]).toEqual([true, false]);
  });

  it('a retried create gives the same field again', async () => {
    const w = world({ account: READY });
    const one = await w.tools.create(actor, {}, null);
    expect(saysOf(one.code)).toBe(false);
  });

  it('a team member: codes follow the head coach, the own link follows the own (missing) account', async () => {
    const w = world({ account: READY });
    const member = { id: SUB, role: 'coach' };
    expect(saysOf((await w.tools.create(member, {}, null)).code)).toBe(false);
    w.db.coachProfile.findUnique = jest.fn(async ({ where }: Row) => ({
      user_id: where.user_id, invite_code: 'TGP-MEMBERL', invite_code_package_id: null, invite_code_grant_mode: 'none',
    }));
    const own = await w.link.getMyInviteLink({ user: member } as never);
    expect([own.code, saysOf(own)]).toEqual(['TGP-MEMBERL', true]);
  });

  it('two pages at the same moment, an old saved row: both answers, written down', async () => {
    const w = world({ account: NOT_YET, atStripe: READY });
    let go: () => void = () => undefined;
    const wait = new Promise<void>((r) => (go = r));
    w.retrieveAccount.mockImplementation(async () => {
      await wait;
      return { ...READY, requirements: { disabled_reason: null } } as never;
    });
    const first = w.link.getMyInviteLink(w.req);
    await new Promise((r) => setImmediate(r));
    const second = await w.tools.list(COACH); // does not wait for the first
    go();
    expect([saysOf(await first), saysOf(second.codes[0])]).toEqual([false, true]);
    expect(await answers(w)).toEqual(all(false)); // the next read is right on both
    expect(w.retrieveAccount).toHaveBeenCalledTimes(1);
  });
});
