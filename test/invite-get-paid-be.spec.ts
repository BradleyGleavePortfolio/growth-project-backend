// INVITE-GET-PAID-BE (ALM-D119, #ALM-E131) — a coach shares nothing a client cannot pay for yet. The
// coach's link and codes answer `share_needs_get_paid`: true when a new client on that very code
// would be asked to pay in the app AND the coach whose package it is cannot sell now. The phone then
// shows "Finish Get paid setup to share this package." in place of Share.
//
// These specs run the real answers, the real ConnectService (over a Stripe double), the real join and
// both real checkouts on one in-memory store, so the field is held against what a client meets.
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
    for (const r of hits) Object.assign(r, args.data);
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
  db.inviteRedemption = { groupBy: jest.fn(async () => []), create: jest.fn(async () => ({})) };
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

describe('INVITE-GET-PAID-BE the field is what a new client meets', () => {
  const cases = ACCOUNTS.flatMap(([a, account, ready]) =>
    PICKS.map(([p, rows, pick, paid]) => ({ a, p, account, rows, pick, paid, ready })),
  );

  it.each(cases)('$p, $a', async ({ account, rows, pick, paid, ready }) => {
    const w = world({ account, rows, pick });
    const needs = paid && !ready;
    expect(await answers(w)).toEqual(all(needs));
    expect(w.db.coachPackage.create).not.toHaveBeenCalled(); // reading never makes a package
    // The same question to the join and to the checkout of that package, for the link and the code.
    const refused = `sale refused ${account ? 'COACH_NOT_PAYOUT_READY' : 'COACH_NOT_CONNECTED'}`;
    const meets = needs ? refused : paid ? 'sale starts' : 'join granted';
    expect(await w.client(LINK)).toBe(meets);
    expect(await world({ account, rows, pick }).client(ROW)).toBe(meets);
  });
});

describe('INVITE-GET-PAID-BE the exact answers', () => {
  const url = `https://app.trygrowthproject.com/join/${LINK}`;

  it('the link: { code, url, share_needs_get_paid }, and the new link after a reset', async () => {
    const w = world({});
    expect(await w.link.getMyInviteLink(w.req)).toEqual({ code: LINK, url, [FIELD]: true });
    const next = await w.link.regenerateMyInviteLink(w.req);
    expect(next).toEqual({ code: expect.any(String), url: expect.any(String), [FIELD]: true });
    expect(next.code).not.toBe(LINK);
  });

  it('create, rotate and revoke carry it on their code; a code turned off answers false', async () => {
    const w = world({ pick: { package_id: ONCE.id } });
    const made = await w.tools.create(actor, { label: 'Front desk' }, null);
    expect(saysOf(made.code)).toBe(true);
    const free = { package_id: ONCE.id, grant_mode: 'free' as const };
    expect(saysOf((await w.tools.create(actor, free, null)).code)).toBe(false);
    // One list, one package: the link and the plain codes are paid, the free code is not.
    const listed = (await w.tools.list(COACH)).codes.map((c) => `${c.grant_mode} ${saysOf(c)}`);
    expect(listed.sort()).toEqual(['free false', 'none true', 'none true', 'none true']);
    const turned = await w.tools.rotate(actor, made.code.id, 0);
    expect([saysOf(turned.code), saysOf(turned.previous)]).toEqual([true, false]);
    expect(saysOf((await w.tools.revoke(actor, turned.code.id)).code)).toBe(false);
    // The old link still takes new clients for a day, so it answers like the new one.
    const link = await w.tools.rotate(actor, 'coach-link', 24, {}, LINK);
    expect(link.previous).toMatchObject({ code: LINK, status: 'retiring' });
    expect([saysOf(link.code), saysOf(link.previous)]).toEqual([true, true]);
  });

  it.each([
    ['revoked', { revoked: true }],
    ['expired', { expires_at: new Date(NOW.getTime() - 1) }],
    ['used up', { max_uses: 1, used_count: 1 }],
  ])('a %s code answers false, and takes no client', async (_name, over) => {
    const w = world({ pick: over });
    expect(await answers(w)).toEqual({ ...all(true), row: false });
    await expect(w.client(ROW)).rejects.toMatchObject({ status: 400 });
  });

  it("a team member's code: the head coach's package and the head coach's account", async () => {
    const w = world({});
    w.db._accounts.push({ id: 'ca-2', coach_user_id: SUB, stripe_account_id: 'acct_s', ...READY });
    const member = { id: SUB, role: 'coach' };
    expect(saysOf((await w.tools.create(member, {}, null)).code)).toBe(true);
    expect((await w.tools.list(SUB)).codes.map(saysOf)).toEqual([true]);
    w.db._accounts.push({ id: 'ca-1', coach_user_id: COACH, stripe_account_id: ACCOUNT, ...READY });
    expect((await w.tools.list(SUB)).codes.map(saysOf)).toEqual([false]);
  });
});

describe('INVITE-GET-PAID-BE what it costs', () => {
  const NOT_YET = { ...READY, payouts_enabled: false };

  it('an old saved row is read again from Stripe once, and the coach reads ready', async () => {
    const byLink = world({ account: NOT_YET, atStripe: READY });
    expect(await answers(byLink)).toEqual(all(false));
    expect(byLink.retrieveAccount).toHaveBeenCalledTimes(1);
    const byCodes = world({ account: NOT_YET, atStripe: READY });
    expect((await byCodes.tools.list(COACH)).codes.map(saysOf)).toEqual([false, false]);
    expect(byCodes.retrieveAccount).toHaveBeenCalledTimes(1);
  });

  it('still not ready: no second Stripe call inside the minute, one after it', async () => {
    const w = world({ account: NOT_YET });
    expect(await answers(w)).toEqual(all(true));
    jest.setSystemTime(NOW.getTime() + 59_000);
    expect(await answers(w)).toEqual(all(true));
    expect(w.retrieveAccount).toHaveBeenCalledTimes(1);
    jest.setSystemTime(NOW.getTime() + 60_000);
    expect(await answers(w)).toEqual(all(true));
    expect(w.retrieveAccount).toHaveBeenCalledTimes(2);
  });

  it('Stripe gives no answer: the saved row decides', async () => {
    const w = world({ account: NOT_YET });
    w.retrieveAccount.mockRejectedValue(new Error('no answer'));
    expect(await answers(w)).toEqual(all(true));
  });

  it('100 codes with three packages: one account read and one answer per different pick', async () => {
    const picks = [ONCE, MONTHLY, FREE].map((p) => ({ package_id: p.id }));
    const many = Array.from({ length: 99 }, (_, i) =>
      codeRow({ code: `TGP-N${String(i).padStart(6, '0')}`, ...picks[(i + 1) % 3] }),
    );
    for (const ready of [false, true]) {
      const w = world({
        account: ready ? READY : null,
        rows: [ONCE, MONTHLY, FREE],
        pick: picks[0],
      });
      w.codes.push(...many);
      const { codes } = await w.tools.list(COACH);
      expect(codes).toHaveLength(101);
      expect(codes.filter((c) => saysOf(c) === true)).toHaveLength(ready ? 0 : 68);
      expect(codes.filter((c) => saysOf(c) === false)).toHaveLength(ready ? 101 : 33);
      expect(w.db.connectAccount.findUnique).toHaveBeenCalledTimes(1);
      expect(w.db.coachPackage.findUnique).toHaveBeenCalledTimes(ready ? 0 : 3);
      expect(w.db.coachPackage.findFirst).not.toHaveBeenCalled();
      expect(w.retrieveAccount).not.toHaveBeenCalled();
    }
  });

  it.each([
    ['account', 'connectAccount'],
    ['package', 'coachPackage'],
  ])('the %s read fails: every answer as today, one line that names nobody', async (_n, table) => {
    const w = world({ account: { ...NOT_YET, deauthorized_at: NOW } });
    const broken = jest.fn(async () => {
      throw new Error(`cannot read ${COACH} ${ACCOUNT}`);
    });
    if (table === 'coachPackage') w.db.coachPackage.findFirst = broken;
    else w.db.connectAccount.findUnique = broken;
    const link = await w.link.getMyInviteLink(w.req);
    expect(Object.keys(JSON.parse(JSON.stringify(link)))).toEqual(['code', 'url']);
    expect(warn).toHaveBeenCalledTimes(1);
    const { codes } = JSON.parse(JSON.stringify(await w.tools.list(COACH)));
    expect(codes.map((c: Row) => c.code)).toEqual([LINK, ROW]);
    for (const c of codes) expect(c).not.toHaveProperty(FIELD);
    expect(warn).toHaveBeenCalledTimes(2);
    for (const [line] of warn.mock.calls) {
      expect(line).toContain(FIELD);
      for (const name of [COACH, ACCOUNT, LINK, ROW, 'Sam']) expect(line).not.toContain(name);
    }
  });

  it('built by hand without them, as older specs do: the link as today, codes by the saved row', async () => {
    const w = world({ account: NOT_YET });
    const byHand: InviteCodesController = Reflect.construct(InviteCodesController, [w.invites, {}]);
    const link = await byHand.getMyInviteLink(w.req);
    expect(Object.keys(JSON.parse(JSON.stringify(link)))).toEqual(['code', 'url']);
    const tools: CoachCodeToolsService = Reflect.construct(CoachCodeToolsService, [
      w.db,
      w.invites,
    ]);
    expect((await tools.list(COACH)).codes.map(saysOf)).toEqual([true, true]);
    expect(w.retrieveAccount).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('in the app both answers are given the connect service', () => {
    // Both are optional arguments, so a missing import would leave the field out without an error.
    expect(Reflect.getMetadata('imports', InviteCodesModule)).toContain(ConnectModule);
    const asked = (target: object) => Reflect.getMetadata('design:paramtypes', target);
    expect(asked(InviteCodesController).slice(2)).toEqual([PrismaService, ConnectService]);
    expect(asked(CoachCodeToolsService).slice(4)).toEqual([ConnectService]);
  });
});
