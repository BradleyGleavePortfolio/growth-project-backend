/**
 * INVITE-GET-PAID-BE (ALM-D119, #ALM-E131, #DYN-E29): coach Kim's first days, live on the replayed
 * migration chain. Get paid is not started, half done, finished, then stopped by Stripe, while Kim has
 * no package, a free package, a free code and a $49 package. At every step the test reads the two answers of the
 * phone (the link, and the codes page) and sends new clients through both: they join as before, or reach
 * the payment that is refused as before. Only `share_needs_get_paid` follows Get paid, for Kim alone:
 * coach Lee, who never opened Get paid, stays true throughout. The clients, the chat, the packages and
 * the codes with their counts are the same before and after Stripe stops the account.
 *
 * The real link route, codes page, join, grant, checkout, roster and ConnectService run on the superuser
 * connection, as the API does; only Stripe is a double. Gate: TEST_DATABASE_URL; no URL -> skip, except
 * under CI=true (hard failure).
 */
import { randomUUID } from 'crypto';
import { CheckoutService } from '../../src/checkout/checkout.service';
import { CoachService } from '../../src/coach/coach.service';
import { ConnectService } from '../../src/connect/connect.service';
import { CoachCodeToolsService } from '../../src/invite-codes/coach-code-tools.service';
import { InviteCodesController } from '../../src/invite-codes/invite-codes.controller';
import { InviteCodesService } from '../../src/invite-codes/invite-codes.service';
import { InviteGrantService } from '../../src/invite-grant/invite-grant.service';
import { PackagesService } from '../../src/packages/packages.service';
import { TrialCheckoutCapability } from '../../src/packages/trials/trial-checkout-capability';
import { TrialUsageService } from '../../src/packages/trials/trial-usage.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('invite-get-paid-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
type Row = Record<string, unknown>;
const NEEDS = 'share_needs_get_paid';
const READY = { charges_enabled: true, payouts_enabled: true, details_submitted: true };

(DB_URL ? describe : describe.skip)(
  'INVITE-GET-PAID-BE: Kim shares once Get paid is finished',
  () => {
    const url = DB_URL.replace('connection_limit=1', 'connection_limit=5');
    const prisma = new PrismaService({ datasources: { db: { url } } });
    const run = randomUUID().slice(0, 8);
    const [KIM, LEE] = [`igp-kim-${run}`, `igp-lee-${run}`];
    const kim = { id: KIM, role: 'coach' };

    // Stripe: the account as Stripe holds it, and a payment that starts.
    let atStripe: Row = {};
    const stripe = {
      retrieveAccount: jest.fn(async () => ({
        country: 'US',
        default_currency: 'usd',
        ...atStripe,
      })),
      createCustomer: jest.fn(async () => ({ id: `cus_${randomUUID()}` })),
      createPaymentIntent: jest.fn(async () => ({
        id: `pi_${randomUUID()}`,
        client_secret: 'sec',
      })),
      createEphemeralKey: jest.fn(async () => ({ secret: 'ek' })),
    };
    const audit = { write: async () => undefined };
    const connect: ConnectService = Reflect.construct(ConnectService, [prisma, stripe]);
    const grants: InviteGrantService = Reflect.construct(InviteGrantService, [prisma, audit]);
    const invites: InviteCodesService = Reflect.construct(InviteCodesService, [
      prisma,
      { capture: () => undefined },
      {},
      audit,
      grants,
      new TrialUsageService(prisma, new TrialCheckoutCapability()),
    ]);
    const link: InviteCodesController = Reflect.construct(InviteCodesController, [
      invites,
      {},
      prisma,
      connect,
    ]);
    const tools: CoachCodeToolsService = Reflect.construct(CoachCodeToolsService, [
      prisma,
      invites,
      audit,
      grants,
      connect,
    ]);
    const scope = new SubCoachScopeService(prisma);
    const packages = new PackagesService(prisma, scope);
    const roster: CoachService = Reflect.construct(CoachService, [prisma, audit, undefined, scope]);
    const fees = { application_fee_cents: 98, head_coach_split_cents: 0, head_coach_id: null };
    const checkout: CheckoutService = Reflect.construct(CheckoutService, [
      prisma,
      stripe,
      packages,
      { ready: true },
      { planFor: async () => fees },
      { evaluate: async () => ({ ok: true }) },
      connect,
    ]);

    const linkOf = (coach: string) =>
      link.getMyInviteLink(
        stub<Parameters<InviteCodesController['getMyInviteLink']>[0]>({
          user: { id: coach, role: 'coach' },
        }),
      );
    let clients = 0;
    const newClient = async () => {
      const id = `igp-client-${++clients}-${run}`;
      const email = `${id}\u0040example.com`;
      await prisma.user.create({
        data: { id, supabase_id: id, email, name: 'New Client', role: 'student' },
      });
      return id;
    };
    /** What a NEW client meets on this code: joined, asked to pay and let through, or refused. */
    const meets = async (code: string) => {
      const who = await newClient();
      const { join } = await invites.attachUserToCoachByCode(who, code);
      if (join?.status !== 'checkout_required') return `joins with ${join?.package.name}`;
      const buy = { package_id: join.package.id, idempotency_key: randomUUID(), join_code: code };
      return checkout.createPaymentIntentForClient(who, buy).then(
        () => `pays for ${join.package.name}`,
        (e: { response?: { error?: string } }) => e.response?.error ?? String(e),
      );
    };
    const sell = async (name: string, cents: number) => {
      const pkg = await packages.create(KIM, { name, amount_cents: cents });
      return packages.publish(KIM, pkg.id);
    };
    const freeCode = async (package_id: string) =>
      (await tools.create(kim, { package_id, grant_mode: 'free' }, null)).code;
    /** One line of the PR's table: the two answers, then what the holder of the link and of the code meets. */
    const step = async (code?: string) => {
      const mine = await linkOf(KIM);
      const { codes } = await tools.list(KIM);
      expect(codes.find((c) => c.kind === 'coach_link')).toMatchObject({ code: mine.code });
      expect(codes[0][NEEDS]).toBe(mine[NEEDS]); // both pages say the same of the same link
      return [
        mine[NEEDS],
        code && codes.find((c) => c.code === code)?.[NEEDS],
        await meets(mine.code),
        code && (await meets(code)),
        (await linkOf(LEE))[NEEDS],
      ];
    };
    /** Everything Kim has besides the field. */
    const keeps = async () => ({
      clients: (await roster.getClients(KIM, 'active', 'coach', undefined, 100)).map((c) => c.id),
      chat: await prisma.coachMessage.findMany({ where: { coach_id: KIM } }),
      packages: await prisma.coachPackage.findMany({ where: { coach_id: KIM } }),
      codes: (await tools.list(KIM)).codes.map((c) => ({ ...c, [NEEDS]: 'left out' })),
    });
    /** The saved row is read again from Stripe at most once a minute: the next step is a minute later. */
    const clock = Date.now.bind(Date);
    let ahead = 0;
    const aMinuteLater = () => (ahead += 60_000);

    beforeAll(async () => {
      jest.spyOn(Date, 'now').mockImplementation(() => clock() + ahead);
      for (const [id, name] of [
        [KIM, 'Kim Live'],
        [LEE, 'Lee Live'],
      ]) {
        const email = `${id}\u0040example.com`;
        await prisma.user.create({ data: { id, supabase_id: id, email, name, role: 'coach' } });
      }
    });
    afterAll(async () => {
      jest.restoreAllMocks();
      await prisma.$disconnect();
    });

    let first = ''; // the free code of the free package
    let friend = ''; // the free code of the $49 package
    let plan = '';

    it('day one, no package and no Get paid: Get paid first; reading makes no package', async () => {
      expect((await linkOf(KIM))[NEEDS]).toBe(true);
      expect((await tools.list(KIM)).codes.map((c) => c[NEEDS])).toEqual([true]);
      expect(await prisma.coachPackage.count({ where: { coach_id: KIM } })).toBe(0);
      expect(await step()).toEqual([
        true,
        undefined,
        'joins with Getting started',
        undefined,
        true,
      ]);
    });

    it('a free package and a free code: still Get paid first; whoever holds one joins at once', async () => {
      const pkg = await sell('First week', 0);
      const code = await freeCode(pkg.id);
      expect(code[NEEDS]).toBe(true);
      first = code.code;
      const joins = ['joins with Getting started', 'joins with First week'];
      expect(await step(first)).toEqual([true, true, ...joins, true]);
    });

    it('a $49 package on the link: Get paid first, and the payment is refused as before', async () => {
      plan = (await sell('Monthly plan', 4900)).id;
      friend = (await freeCode(plan)).code;
      for (const p of await prisma.coachPackage.findMany({
        where: { coach_id: KIM, id: { not: plan } },
      }))
        await packages.archive(KIM, p.id);
      const joins = ['COACH_NOT_CONNECTED', 'joins with Monthly plan'];
      expect(await step(friend)).toEqual([true, true, ...joins, true]);
    });

    it('Get paid half done, three ways: Get paid first, the payment is refused as before', async () => {
      await prisma.connectAccount.create({
        data: { coach_user_id: KIM, stripe_account_id: `acct_igp_${run}` },
      });
      const joins = ['COACH_NOT_PAYOUT_READY', 'joins with Monthly plan'];
      for (const half of [
        { ...READY, payouts_enabled: false },
        { ...READY, details_submitted: false },
        { ...READY, requirements: { disabled_reason: 'requirements.past_due' } },
      ]) {
        atStripe = half;
        expect(await step(friend)).toEqual([true, true, ...joins, true]);
        aMinuteLater();
      }
    });

    it('Get paid finished: a minute later the link and all codes may be shared, and the sale starts', async () => {
      atStripe = READY; // nobody tells the saved row
      const reads = stripe.retrieveAccount.mock.calls.length;
      const joins = ['pays for Monthly plan', 'joins with Monthly plan'];
      expect(await step(friend)).toEqual([false, false, ...joins, true]);
      expect((await tools.list(KIM)).codes.map((c) => c[NEEDS])).toEqual([false, false, false]);
      expect(stripe.retrieveAccount).toHaveBeenCalledTimes(reads + 1); // once; a ready coach asks no more
    });

    it('Stripe stops the account: everything stays, only new sharing waits, and it comes back', async () => {
      const [ben] = (await keeps()).clients;
      await prisma.coachMessage.create({
        data: { coach_id: KIM, client_id: ben, sender_id: ben, body: 'See you on Monday' },
      });
      const before = await keeps();
      expect(before.clients.length).toBeGreaterThan(5);
      const stopped = { payouts_enabled: false, disabled_reason: 'requirements.past_due' };
      await prisma.connectAccount.update({ where: { coach_user_id: KIM }, data: stopped });
      atStripe = { ...READY, payouts_enabled: false };
      aMinuteLater();
      expect((await linkOf(KIM))[NEEDS]).toBe(true);
      expect(await keeps()).toEqual(before);
      const joins = ['COACH_NOT_PAYOUT_READY', 'joins with Monthly plan'];
      expect(await step(friend)).toEqual([true, true, ...joins, true]);
      expect((await keeps()).clients).toHaveLength(before.clients.length + 1);

      atStripe = READY;
      aMinuteLater();
      expect((await linkOf(KIM))[NEEDS]).toBe(false);
      expect((await tools.list(KIM)).codes.map((c) => c[NEEDS])).toEqual([false, false, false]);
    });

    it('a code that is turned off or used up is not marked, Get paid finished or not', async () => {
      await prisma.connectAccount.update({
        where: { coach_user_id: KIM },
        data: { deauthorized_at: new Date(), charges_enabled: false, payouts_enabled: false },
      });
      const off = await prisma.inviteCode.findUniqueOrThrow({ where: { code: first } });
      expect((await tools.revoke(kim, off.id)).code).toMatchObject({
        status: 'revoked',
        [NEEDS]: false,
      });
      await prisma.inviteCode.update({ where: { code: friend }, data: { max_uses: 1 } });
      const said = (await tools.list(KIM)).codes.map((c) => [c.status, c[NEEDS]]);
      expect(said).toEqual([
        ['active', true],
        ['used_up', false],
        ['revoked', false],
      ]);
    });
  },
);
