/** LO lens probe, live: the first friend, the next client, the friend who comes back by every door. */
import { randomUUID } from 'crypto';
import { AuthService } from '../../src/auth/auth.service';
import { CoachCodeLookupService } from '../../src/coachless/coach-code-lookup.service';
import { CoachCodeRedemptionService } from '../../src/coachless/coach-code-redemption.service';
import { ConsentService } from '../../src/consent/consent.service';
import { InviteCodesService, paidJoinAllowed } from '../../src/invite-codes/invite-codes.service';
import { InviteGrantService } from '../../src/invite-grant/invite-grant.service';
import { PackagesService } from '../../src/packages/packages.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { TrialCheckoutCapability } from '../../src/packages/trials/trial-checkout-capability';
import { TrialUsageService } from '../../src/packages/trials/trial-usage.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');

(DB_URL ? describe : describe.skip)('LO: three people and one link', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const run = randomUUID().slice(0, 8);
  const audit = { write: async () => undefined, writeTx: async () => undefined };
  const fanout = new PurchaseFanoutService(undefined, undefined, undefined, prisma);
  const consent: ConsentService = Reflect.construct(ConsentService, [prisma, audit]);
  const grants: InviteGrantService = Reflect.construct(InviteGrantService, [
    prisma,
    audit,
    fanout,
    undefined,
    consent,
  ]);
  grants.onModuleInit();
  const invites: InviteCodesService = Reflect.construct(InviteCodesService, [
    prisma,
    { capture: () => undefined },
    {},
    audit,
    grants,
    new TrialUsageService(prisma, new TrialCheckoutCapability()),
  ]);
  const packages = new PackagesService(prisma, new SubCoachScopeService(prisma));
  const redeem = new CoachCodeRedemptionService(
    prisma,
    invites,
    new CoachCodeLookupService(prisma),
    { get: async () => ({ configured: false }), activePackageOf: async () => null } as any,
    audit as any,
  );
  const authThis = { inviteCodes: invites, logger: { warn: () => undefined }, prisma, analytics: { capture: () => undefined } };
  const google = (who: string, code: string) =>
    Reflect.get(AuthService.prototype, 'tryAttachInviteCode').call(authThis, 'googleAuth', who, code);
  const roleStep = (who: string, code: string) =>
    Reflect.get(AuthService.prototype, 'selectRole').call(authThis, who, 'student', code);
  const sheet = (who: string, rawCode: string) =>
    redeem.redeem({ userId: who, rawCode, idempotencyKey: randomUUID() });

  const linkOf = (coach: string) => `GP-${coach.slice(3)}`.toUpperCase();
  const newCoach = async (name: string) => {
    const id = `lo-${name}-${run}`;
    const email = `${id}\u0040example.com`;
    await prisma.user.create({ data: { id, supabase_id: id, email, name: `${name} Live`, role: 'coach' } });
    await prisma.coachProfile.create({ data: { user_id: id, invite_code: linkOf(id) } });
    return id;
  };
  let n = 0;
  const newClient = async () => {
    const id = `lo-c${(n += 1)}-${run}`;
    const email = `${id}\u0040example.com`;
    await prisma.user.create({ data: { id, supabase_id: id, email, name: 'New Client', role: 'student' } });
    return id;
  };
  const enter = (who: string, coach: string) => invites.attachUserToCoachByCode(who, linkOf(coach));
  const sell = async (coach: string, name: string, cents: number, over = {}) =>
    packages.publish(coach, (await packages.create(coach, { name, amount_cents: cents, ...over })).id);
  const monthly = { billing_type: 'recurring', interval: 'month' };
  const rows = (who: string) =>
    prisma.clientPurchase.findMany({ where: { client_user_id: who }, orderBy: { created_at: 'asc' } });
  const buy = async (who: string, coach: string, pkg: { id: string }, over = {}) => {
    const p = await prisma.clientPurchase.create({
      data: {
        client_user_id: who,
        coach_user_id: coach,
        package_id: pkg.id,
        amount_cents: 19900,
        status: 'paid',
        entitlement_active: true,
        stripe_checkout_session_id: `cs_${randomUUID()}`,
        idempotency_key: randomUUID(),
        ...over,
      },
    });
    await prisma.$transaction((tx) =>
      fanout.onPurchaseEntitled({ id: p.id }, { entrypoint: 'in_app_ps', coachId: coach, clientId: who }, tx),
    );
    return p;
  };
  const env = (k: string, v: string | undefined) => (v === undefined ? delete process.env[k] : (process.env[k] = v));
  const before = { c: process.env.FEATURE_CONTRACTS_ENABLED, d: process.env.FEATURE_DUNNING_V2 };
  beforeAll(() => {
    env('FEATURE_CONTRACTS_ENABLED', 'false');
    env('FEATURE_DUNNING_V2', 'true');
  });
  afterAll(async () => {
    env('FEATURE_CONTRACTS_ENABLED', before.c);
    env('FEATURE_DUNNING_V2', before.d);
    await prisma.$disconnect();
  });

  it('L1 the friend comes back by Google, the role step and the code sheet: simply in at each', async () => {
    const kim = await newCoach('kim1');
    const friend = await newClient();
    await enter(friend, kim);
    await sell(kim, 'Monthly', 4900, monthly);
    await sell(kim, 'Once', 19900);
    const was = await rows(friend);
    expect(was).toHaveLength(1);
    const g = await google(friend, linkOf(kim));
    const r = await roleStep(friend, linkOf(kim).toLowerCase());
    const s = await sheet(friend, linkOf(kim).replace('GP-', 'GP'));
    const held = { status: 'granted', grant_mode: 'free', package: { name: 'Getting started', is_free: true } };
    expect(g).toMatchObject({ invite_attached: true, invite_grant: { status: 'already_active' }, invite_join: held });
    expect(r).toMatchObject({ coach_id: kim, invite_grant: { status: 'already_active' }, invite_join: held });
    expect(s).toMatchObject({ status: 'attached', already_attached: true, grant: { status: 'already_active' }, join: held });
    console.log('keys', Object.keys(g), Object.keys(r), Object.keys(s));
    expect(await rows(friend)).toEqual(was);
  });

  it('L2 the next client sees both, buys one, is in; later the plan is put away and repriced: never asked again', async () => {
    const kim = await newCoach('kim2');
    await enter(await newClient(), kim);
    const m = await sell(kim, 'Monthly', 4900, monthly);
    const once = await sell(kim, 'Once', 19900);
    const next = await newClient();
    const first = await enter(next, kim);
    expect(first).toMatchObject({ coach_id: null, already_attached: false, join: { status: 'checkout_required' } });
    expect(first.join?.options?.map((o) => o.name)).toEqual(['Monthly', 'Once']);
    expect(first.join?.options?.map((o) => o.quote?.due_today_cents)).toEqual([4900, 19900]);
    expect(await rows(next)).toEqual([]);
    await buy(next, kim, once);
    expect(await prisma.user.findUnique({ where: { id: next } })).toMatchObject({ coach_id: kim });
    const in1 = await enter(next, kim);
    expect(in1).toMatchObject({ already_attached: true, join: { status: 'granted', package: { id: once.id } } });
    await packages.update(kim, once.id, { amount_cents: 24900 });
    expect(await enter(next, kim)).toMatchObject({ join: { status: 'granted', package: { id: once.id } } });
    await packages.archive(kim, once.id);
    await packages.archive(kim, m.id);
    const in2 = await enter(next, kim); // only the automatic one is left to join
    expect(in2).toMatchObject({ grant: { status: 'already_active' }, join: { status: 'granted', package: { id: once.id } } });
    expect(await rows(next)).toHaveLength(1);
    expect(await prisma.coachPackage.count({ where: { coach_id: kim, name: 'Getting started' } })).toBe(1);
  });

  it('L3 day one, three taps of the same person at once: in, and one package held', async () => {
    const seen: number[][] = [];
    for (let i = 0; i < 6; i += 1) {
      const coach = await newCoach(`tap${i}`);
      const who = await newClient();
      const res = await Promise.all([enter(who, coach), enter(who, coach), enter(who, coach)]);
      for (const r of res) expect(r).toMatchObject({ coach_id: coach, join: { status: 'granted' } });
      const again = await enter(who, coach);
      expect(again).toMatchObject({ already_attached: true, grant: { status: 'already_active' } });
      const made = await prisma.coachPackage.count({ where: { coach_id: coach } });
      const mine = await rows(who);
      seen.push([made, mine.length]);
      expect(mine).toHaveLength(1);
    }
    console.log('packages made, packages held', JSON.stringify(seen));
  });

  it('L4 the coach prices the automatic one, or gives it a name: what link and friend then get', async () => {
    const kim = await newCoach('kim4');
    const friend = await newClient();
    await enter(friend, kim);
    const [auto] = await prisma.coachPackage.findMany({ where: { coach_id: kim } });
    await sell(kim, 'Once', 19900);
    await packages.update(kim, auto.id, { name: 'Say hello' });
    expect(await enter(await newClient(), kim)).toMatchObject({ join: { status: 'granted', package: { name: 'Say hello' } } });
    expect(await enter(friend, kim)).toMatchObject({ already_attached: true, join: { status: 'granted', package: { id: auto.id } } });
    await packages.update(kim, auto.id, { name: 'Getting started', amount_cents: 2900 });
    const paid = await enter(await newClient(), kim);
    expect(paid.join?.options?.map((o) => `${o.name} ${o.amount_cents}`)).toEqual(['Getting started 2900', 'Once 19900']);
    const was = await rows(friend);
    const f = await enter(friend, kim);
    expect(f).toMatchObject({ already_attached: true, join: { status: 'granted', package: { id: auto.id, amount_cents: 2900 } } });
    expect(f.join).not.toHaveProperty('options');
    expect(await rows(friend)).toEqual(was);
  });

  it('L5 a failed renewal of a plan that is no longer sold: in while the ten days run', async () => {
    const kim = await newCoach('kim5');
    await enter(await newClient(), kim);
    const old = await sell(kim, 'Old', 9900, monthly);
    await sell(kim, 'New', 14900, monthly);
    const who = await newClient();
    const p = await buy(who, kim, old, { status: 'past_due', access_expires_at: new Date(Date.now() - 1000) });
    await packages.archive(kim, old.id);
    const d = await prisma.dunningState.create({ data: { purchase_id: p.id, status: 'active' } });
    const res = await enter(who, kim);
    expect(res).toMatchObject({ already_attached: true, grant: { status: 'already_active' }, join: { status: 'granted', package: { id: old.id } } });
    expect(res.join).not.toHaveProperty('options');
    // The ten days are over: the answer of a new join, as the body says, also with the entitlement set back by a resync.
    await prisma.dunningState.update({ where: { id: d.id }, data: { locked_out_at: new Date() } });
    const locked = await enter(who, kim);
    expect(locked).toMatchObject({ already_attached: true, coach_id: kim, join: { status: 'checkout_required' } });
    expect(await rows(who)).toHaveLength(1);
  });

  it('L6 a free plan that waits for the agreement: agreeing turns it on; put away by the coach it waits', async () => {
    env('FEATURE_CONTRACTS_ENABLED', 'true');
    try {
      const said: string[] = [];
      for (const away of [false, true]) {
        const kim = await newCoach(`kim6${away ? 'b' : 'a'}`);
        const who = await newClient();
        expect(await enter(who, kim)).toMatchObject({ grant: { status: 'pending_consent' } });
        await sell(kim, 'Once', 19900);
        const [auto] = await prisma.coachPackage.findMany({ where: { coach_id: kim, name: 'Getting started' } });
        if (away) await packages.archive(kim, auto.id);
        await consent.grant(who, kim, 'onboarding.agreement');
        const res = await enter(who, kim);
        const [row] = await rows(who);
        said.push(`put away ${away}: ${res.join?.status} ${res.grant?.status} | row ${row.status} ${row.entitlement_active}`);
      }
      console.log(said.join('\n'));
      expect(said[0]).toBe('put away false: granted already_active | row active true');
    } finally {
      env('FEATURE_CONTRACTS_ENABLED', 'false');
    }
  });

  it('L7 listed is accepted, one by one, after each change of the coach', async () => {
    const kim = await newCoach('kim7');
    await enter(await newClient(), kim);
    const check = async () => {
      const { join } = await enter(await newClient(), kim);
      const listed = join?.status === 'checkout_required' ? (join.options ?? []).map((o) => o.id) : [];
      const all = await prisma.coachPackage.findMany({ where: { coach_id: kim } });
      for (const p of all)
        expect([p.name, await paidJoinAllowed(prisma, { email: null }, { id: p.id, coach_id: kim }, linkOf(kim))]).toEqual([p.name, listed.includes(p.id)]);
      return `${join?.status} ${join?.package.name} [${listed.length}]`;
    };
    const said = [await check()];
    const a = await sell(kim, 'A', 4900, monthly);
    said.push(await check());
    const b = await sell(kim, 'B', 19900);
    said.push(await check());
    await packages.create(kim, { name: 'Draft', amount_cents: 5900 });
    said.push(await check());
    await packages.archive(kim, a.id);
    said.push(await check());
    await sell(kim, 'Gift', 0);
    said.push(await check());
    await packages.archive(kim, b.id);
    said.push(await check());
    expect(said).toEqual([
      'granted Getting started [0]',
      'checkout_required A [1]',
      'checkout_required A [2]',
      'checkout_required A [2]',
      'checkout_required B [1]',
      'checkout_required B [1]',
      'granted Gift [0]',
    ]);
  });

  it('L8 the friend of one coach with the link of another: still told so, nothing written', async () => {
    const kim = await newCoach('kim8');
    const lee = await newCoach('lee8');
    const friend = await newClient();
    await enter(friend, kim);
    await sell(lee, 'Once', 19900);
    await expect(enter(friend, lee)).rejects.toMatchObject({ status: 409 });
    expect(await rows(friend)).toHaveLength(1);
    expect(await prisma.coachPackage.count({ where: { coach_id: lee } })).toBe(1);
  });
});
