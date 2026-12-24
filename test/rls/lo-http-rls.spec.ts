// LO seat, throwaway: read the answers as the phone does, over HTTP through the whole app on the replayed migrations.
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'node:net';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../src/app.module';
import { JwksVerifierService } from '../../src/auth/jwks.service';
import { CheckoutService } from '../../src/checkout/checkout.service';
import { CoachConnectService } from '../../src/coach-connect/coach-connect.service';
import { ConnectService } from '../../src/connect/connect.service';
import { StripeConnectApiService } from '../../src/connect/stripe-connect-api.service';
import { CoachCodeToolsService } from '../../src/invite-codes/coach-code-tools.service';
import { InviteCodesController } from '../../src/invite-codes/invite-codes.controller';
import { PrismaService } from '../../src/prisma.service';
import { UserThrottlerGuard } from '../../src/throttler/user-throttler.guard';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');
jest.setTimeout(300_000);
const F = 'share_needs_get_paid';

describe('LO: the phone reads', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const run = randomUUID().slice(0, 8);
  const who = (n: string) => `lo-${n}-${run}`;
  let app: INestApplication;
  let base = '';
  let atStripe: object | null = null;
  const stripe = jest.spyOn(StripeConnectApiService.prototype, 'retrieveAccount').mockImplementation(async () => {
    if (!atStripe) throw new Error('no answer');
    return atStripe as never;
  });
  const call = async (as: string, method: string, path: string, body?: object) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${who(as)}` },
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, json: /^[[{]/.test(text) ? JSON.parse(text) : null };
  };
  const person = (n: string, role: 'coach' | 'student', extra: object = {}) =>
    prisma.user.create({ data: { id: who(n), supabase_id: who(n), email: `${who(n)}\u0040example.com`, name: n, role, ...extra } });

  beforeAll(async () => {
    process.env.FEATURE_COACH_CODE_TOOLS = 'true';
    delete process.env.STRIPE_SECRET_KEY;
    jest.spyOn(UserThrottlerGuard.prototype, 'canActivate').mockResolvedValue(true);
    const verify = async (sub: string) => ({ sub });
    const ref = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(JwksVerifierService)
      .useValue({ verify, verifyForDeletionReceipt: verify })
      .compile();
    app = ref.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const jobs = ref.get(SchedulerRegistry);
    jobs.getCronJobs().forEach((job) => void job.stop());
    jobs.getIntervals().forEach((name) => jobs.deleteInterval(name));
    jobs.getTimeouts().forEach((name) => jobs.deleteTimeout(name));
    for (const n of ['kim', 'mem', 'lee']) await person(n, 'coach');
    for (const n of ['ana', 'ben']) await person(n, 'student', { profile: { create: { date_of_birth: new Date('1990-05-05') } } });
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: who('kim'), sub_coach_id: who('mem') } });
  });
  afterAll(async () => {
    await app?.close();
    await prisma.$disconnect();
    jest.restoreAllMocks();
  });

  it('one connect service for link, codes, Get paid and the sale', () => {
    const connect = app.get(ConnectService, { strict: false });
    for (const t of [InviteCodesController, CoachCodeToolsService, CoachConnectService, CheckoutService])
      expect([t.name, Reflect.get(app.get(t as never, { strict: false }) as object, 'connect') === connect]).toEqual([t.name, true]);
  });

  it('day one, half way, ready, stopped: the exact answers on the wire', async () => {
    const link = await call('kim', 'GET', '/coaches/me/invite-link');
    expect([link.status, Object.keys(link.json), link.json[F]]).toEqual([200, ['code', 'url', F], true]);
    const made = await call('kim', 'POST', '/coach/codes', { label: 'Front desk' });
    expect([made.status, made.json.code[F]]).toEqual([201, true]);
    const list = await call('kim', 'GET', '/coach/codes');
    expect([list.status, list.json.codes.map((c: object) => Reflect.get(c, F))]).toEqual([200, [true, true]]);
    // The list the phone's "No clients yet. Share my link" reads has no such field.
    const old = await call('kim', 'GET', '/coach/invite-codes');
    console.log('OLD LIST', old.status, old.json?.length, F in (old.json?.[0] ?? {}));
    // Ana holds the link from before and joins.
    const joined = await call('ana', 'POST', '/auth/attach-coach-code', { code: link.json.code });
    console.log('ANA joins', joined.status, JSON.stringify(joined.json).slice(0, 200));
    expect(joined.status).toBeLessThan(300);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: who('ana') } })).coach_id).toBe(who('kim'));

    await prisma.connectAccount.create({ data: { coach_user_id: who('kim'), stripe_account_id: `acct_${run}`, charges_enabled: true, details_submitted: true } });
    const half = await call('kim', 'GET', '/coaches/me/invite-link');
    expect([half.status, half.json[F]]).toEqual([200, true]); // Stripe gives no answer: the saved row decides
    atStripe = { charges_enabled: true, payouts_enabled: true, details_submitted: true, requirements: {} };
    expect((await call('kim', 'GET', '/coaches/me/invite-link')).json[F]).toBe(true); // inside the minute
    const clock = Date.now.bind(Date);
    const later = jest.spyOn(Date, 'now').mockImplementation(() => clock() + 61_000);
    expect((await call('kim', 'GET', '/coaches/me/invite-link')).json[F]).toBe(false);
    later.mockRestore();
    expect((await call('kim', 'GET', '/coach/codes')).json.codes.map((c: object) => Reflect.get(c, F))).toEqual([false, false]);
    expect(stripe).toHaveBeenCalledTimes(2);
    expect((await call('lee', 'GET', '/coaches/me/invite-link')).json[F]).toBe(true);
    await prisma.connectAccount.update({ where: { coach_user_id: who('kim') }, data: { deauthorized_at: new Date(), charges_enabled: false, payouts_enabled: false } });
    const gone = await call('kim', 'POST', '/coaches/me/invite-link/regenerate');
    expect([gone.status, Object.keys(gone.json), gone.json[F]]).toEqual([200, ['code', 'url', F], true]);
    const late = await call('ben', 'POST', '/auth/attach-coach-code', { code: gone.json.code });
    expect(late.status).toBeLessThan(300);
  });

  it('a team member: true on the own link and codes, and Get paid is closed to the member', async () => {
    const link = await call('mem', 'GET', '/coaches/me/invite-link');
    const made = await call('mem', 'POST', '/coach/codes', { label: 'Mine' });
    const pay = await call('mem', 'GET', '/coach/connect/status');
    const door = await call('mem', 'POST', '/coach/connect/onboarding-link', {});
    console.log('MEMBER', link.json[F], made.json.code[F], pay.status, pay.json?.code, door.status, door.json?.code);
    expect([link.json[F], made.json.code[F], pay.status, door.status]).toEqual([true, true, 403, 403]);
  });

  it('a client gets no such answer', async () => {
    expect((await call('ana', 'GET', '/coaches/me/invite-link')).status).toBe(403);
    expect((await call('ana', 'GET', '/coach/codes')).status).toBe(403);
  });

  it('the help pages as served', async () => {
    const words = async (p: string) => (await call('ana', 'GET', p)).text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    expect(await words('/help/setup')).toContain('Finish Get paid setup before you share a package, a free one too.');
    expect(await words('/help/first-client')).toContain('invites can be shared once Get paid setup is finished.');
    for (const p of ['', '/setup', '/first-client', '/tour', '/faq', '/support', '/contact']) {
      const t = await words('/help' + p);
      expect(t.length).toBeGreaterThan(300);
      expect(t).not.toMatch(/without stripe|free packages work|for paid packages|if offering a paid/i);
    }
  });
});
