/**
 * SAVES-TRUE-BE: three saves of the phone app, over HTTP through the real AppModule (guards, body checks, services,
 * error shape) on the replayed migration chain, on the superuser connection as the API runs. So every answer read here
 * is the server's own. Stand-ins: the JWT check (the bearer token is the user's id), the rate limit and the client's
 * paid plan. Fictional people, fresh ids per run.
 *
 * Runs in the rls-live-tests job on a superuser copy of rls_replay.
 * Gate: TEST_DATABASE_URL. No URL -> skip, except under CI=true (hard failure).
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { gunzipSync } from 'zlib';
import type { AddressInfo } from 'node:net';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import type { Prisma, Role } from '@prisma/client';
import { AppModule } from '../../src/app.module';
import { JwksVerifierService } from '../../src/auth/jwks.service';
import { CoachCardController } from '../../src/coach/consultation/coach-card.controller';
import { CoachConsultationController } from '../../src/coach/consultation/coach-consultation.controller';
import { CacheControlInterceptor } from '../../src/common/cache-control.interceptor';
import { ClientEntitlementGuard } from '../../src/common/guards/client-entitlement.guard';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { PrismaService } from '../../src/prisma.service';
import { InviteCodesService } from '../../src/invite-codes/invite-codes.service';
import { CoachConsultationService } from '../../src/coach/consultation/coach-consultation.service';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { UserThrottlerGuard } from '../../src/throttler/user-throttler.guard';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('saves-true: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
jest.setTimeout(300_000);

/** As production has them (.github/fly-env-desired-state.json); the key is no key. */
const SWITCHES = {
  FEATURE_COACHLESS_HOME: 'true',
  GUEST_PAY_PAGE_ENABLED: 'true',
  STRIPE_PUBLISHABLE_KEY: 'a-public-key-of-the-tests',
};

(DB_URL ? describe : describe.skip)('LO attack 1403', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const before = Object.fromEntries(Object.keys(SWITCHES).map((k) => [k, process.env[k]]));
  let app: INestApplication;
  let base = '';

  const call = async (who: string | null, method: string, path: string, body?: object) => {
    const headers = {
      'content-type': 'application/json',
      authorization: who ? `Bearer ${who}` : '',
    };
    const init = { method, headers, body: body && JSON.stringify(body) };
    const res = await fetch(`${base}${path}`, init);
    const text = await res.text();
    const json = text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : null;
    return { status: res.status, text, json, cache: res.headers.get('cache-control') };
  };
  /** The status, the code and the message a refusal really carries (src/filters/http-exception.filter.ts). */
  const refusal = async (...args: Parameters<typeof call>) => {
    const { status, json } = await call(...args);
    return [status, json?.code ?? null, json?.message ?? null];
  };
  const person = async (role: Role, coach_id: string | null = null, name = 'Live Person') => {
    const id = randomUUID();
    const email = `${id}\u0040example.org`;
    await prisma.user.create({ data: { id, supabase_id: id, email, name, role, coach_id } });
    if (role === 'student') {
      const date_of_birth = new Date('1990-01-01');
      await prisma.userProfile.create({ data: { user_id: id, date_of_birth } });
    }
    return id;
  };
  const rowOf = (user_id: string) => prisma.coachProfile.findUniqueOrThrow({ where: { user_id } });

  beforeAll(async () => {
    Object.assign(process.env, SWITCHES);
    jest.spyOn(process.stdout, 'write').mockReturnValue(true);
    jest.spyOn(UserThrottlerGuard.prototype, 'canActivate').mockResolvedValue(true);
    const verify = async (sub: string) => ({ sub });
    const ref = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(JwksVerifierService)
      .useValue({ verify, verifyForDeletionReceipt: verify })
      .overrideGuard(ClientEntitlementGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = ref.createNestApplication({ logger: false });
    // As src/main.ts sets them.
    const checks = { whitelist: true, forbidNonWhitelisted: true, transform: true };
    app.useGlobalPipes(new ValidationPipe(checks));
    app.useGlobalFilters(new HttpExceptionFilter());
    app.useGlobalInterceptors(new CacheControlInterceptor());
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const jobs = ref.get(SchedulerRegistry);
    jobs.getCronJobs().forEach((job) => void job.stop());
    jobs.getIntervals().forEach((name) => jobs.deleteInterval(name));
    jobs.getTimeouts().forEach((name) => jobs.deleteTimeout(name));
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await app?.close();
    await prisma.$disconnect();
  });


  const seen: string[] = [];
  const note = (what: string, v: unknown) => seen.push(`LO> ${what}: ${JSON.stringify(v)}`);
  afterAll(() => void process.stderr.write(`\n${seen.join('\n')}\n`));
  const save = (who: string, bio: unknown) => call(who, 'PATCH', '/coach/card', { bio });
  const raw = async (who: string, method: string, path: string, body: string) => {
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${who}` };
    const res = await fetch(`${base}${path}`, { method, headers, body });
    return [res.status, (await res.text()).slice(0, 160)];
  };
  const coachWithDraft = async (bio: string | null) => {
    const coach = await person('coach', null, 'Kim Coach');
    const res = await call(coach, 'PUT', '/coach/consultation', { bio, step: 'K2' });
    expect(res.status).toBe(200);
    return coach;
  };
  const finish = (who: string) =>
    call(who, 'POST', '/coach/consultation/complete', { clients_today: '1_10' });

  describe('card', () => {
    it.each([
      ['quotes', `It's "strong"; DROP TABLE "User"; -- \\ {answers,bio} $1 \${x}`],
      ['separators', 'a\u2028b\u2029c\ttab'],
      ['family emoji', '\u{1F468}\u200D\u{1F469}\u200D\u{1F467} ok'],
      ['html', '<script>alert(1)</script> & co'],
    ])('open setup, %s: the same words in the draft, the row and after the finish', async (_n, words) => {
      const coach = await coachWithDraft('Old');
      const res = await save(coach, words);
      expect([res.status, res.json]).toEqual([200, { bio: words }]);
      expect((await call(coach, 'GET', '/coach/consultation')).json.answers.bio).toBe(words);
      expect((await finish(coach)).json.answers.bio).toBe(words);
      expect((await rowOf(coach)).bio).toBe(words);
    });

    it('odd characters: what each route answers', async () => {
      for (const [name, text] of [['NUL', '"a\\u0000b"'], ['lone surrogate', '"cut \\ud83d"']]) {
        const coach = await coachWithDraft('Old');
        note(`${name} PATCH card`, await raw(coach, 'PATCH', '/coach/card', `{"bio":${text}}`));
        note(`${name} row after`, (await rowOf(coach)).bio);
        note(`${name} PUT consultation (stands on main)`, await raw(coach, 'PUT', '/coach/consultation', `{"bio":${text}}`));
      }
    });

    it('bodies that are no card', async () => {
      const coach = await coachWithDraft('Old');
      await save(coach, 'Kept');
      for (const b of ['[]', '{"bio":["x"]}', '{"bio":{"a":1}}', '{"bio":true}', '{"bio', '', '{"Bio":"x"}']) {
        const [status, text] = await raw(coach, 'PATCH', '/coach/card', b);
        note(`body ${b}`, [status, text]);
        expect(status).toBe(400);
      }
      expect((await rowOf(coach)).bio).toBe('Kept');
      note('280 letters and two spaces', (await save(coach, `${'x'.repeat(280)}  `)).status);
      const cons = await call(coach, 'PUT', '/coach/consultation', { bio: `${'x'.repeat(280)}  ` });
      note('the same in the consultation', cons.status);
    });

    it('drafts of odd shape', async () => {
      for (const [name, draft] of [['json null', 'null'], ['empty', '{}'], ['no bio key', '{"answers":{"display_name":"K"}}']]) {
        const coach = await coachWithDraft('Old');
        await prisma.$executeRawUnsafe(`UPDATE "CoachOnboardingProgress" SET consultation_draft = '${draft}'::jsonb WHERE coach_id = '${coach}'`);
        const res = await save(coach, 'New');
        note(`draft ${name}`, [res.status, (await rowOf(coach)).bio, (await call(coach, 'GET', '/coach/consultation')).json?.answers?.bio]);
      }
    });

    it('an owner account, and twice at once', async () => {
      const owner = await person('owner');
      note('owner without a row', (await call(owner, 'GET', '/coach/card')).status);
      const coach = await coachWithDraft('Old');
      const both = await Promise.all([save(coach, 'One'), save(coach, 'Two')]);
      expect(both.map((r) => r.status)).toEqual([200, 200]);
      const kept = (await rowOf(coach)).bio;
      expect((await call(coach, 'GET', '/coach/consultation')).json.answers.bio).toBe(kept);
    });

    it('a draft save that was under way when the bio changed', async () => {
      const coach = await coachWithDraft('Old');
      const load = (CoachConsultationService.prototype as any).load;
      const spy = jest.spyOn(CoachConsultationService.prototype as any, 'load').mockImplementationOnce(async function (this: unknown, id: string) {
        const ctx = await load.call(this, id);
        expect((await save(coach, 'New')).status).toBe(200);
        return ctx;
      } as never);
      expect((await call(coach, 'PUT', '/coach/consultation', { step: 'K3' })).status).toBe(200);
      spy.mockRestore();
      await finish(coach);
      note('bio after the finish (New was saved between read and write of a draft save)', (await rowOf(coach)).bio);
    });
  });

  describe('invites', () => {
    let coach = '';
    const invite = (over: Partial<Prisma.InviteCodeUncheckedCreateInput> = {}) =>
      prisma.inviteCode.create({ data: { code: `TGP-${randomUUID().slice(0, 7)}`.toUpperCase(), coach_id: coach, max_uses: 1, ...over } });
    const join = async (code: string, email?: string) => {
      const client = await person('student');
      if (email) await prisma.user.update({ where: { id: client }, data: { email } });
      const res = await call(client, 'POST', '/auth/attach-coach-code', { code });
      expect(res.status).toBe(200);
      return client;
    };
    const revoke = (id: string) => refusal(coach, 'DELETE', `/coach/invite-codes/${id}`);
    const GONE = [409, 'invite_already_accepted', 'Somebody already joined with this invite.'];
    beforeEach(async () => { coach = await person('coach', null, 'Kim Coach'); });

    it('made and sent as the app does it: single, then joined, then revoked', async () => {
      const email = `${randomUUID()}\u0040example.org`;
      const made = await call(coach, 'POST', '/coach/invite-codes/bulk', { rows: [{ email }] });
      note('bulk invite', [made.status, Object.keys(made.json ?? {})]);
      const row = await prisma.inviteCode.findFirstOrThrow({ where: { coach_id: coach } });
      note('emailed row', [row.max_uses, row.used_count, !!row.intended_email]);
      const client = await join(row.code, email);
      expect(await revoke(row.id)).toEqual(GONE);
      const after = await prisma.inviteCode.findUniqueOrThrow({ where: { id: row.id } });
      expect([after.revoked, after.revoked_at, after.accepted_by_user_id]).toEqual([false, null, client]);
    });

    it('two places, both taken; full and expired; full and the client moved away', async () => {
      const two = await invite({ max_uses: 2 });
      await join(two.code);
      const [first] = [await call(coach, 'GET', '/coach/invite-codes')];
      note('one of two taken, listed', first.json.map((c: any) => [c.used_count, c.max_uses, c.revoked]));
      await join(two.code);
      expect(await revoke(two.id)).toEqual(GONE);
      const old = await invite();
      await join(old.code);
      await prisma.inviteCode.update({ where: { id: old.id }, data: { expires_at: new Date('2026-01-01') } });
      expect(await revoke(old.id)).toEqual(GONE);
      const gone = await invite();
      const client = await join(gone.code);
      const other = await person('coach');
      await prisma.user.update({ where: { id: client }, data: { coach_id: other } });
      expect(await revoke(gone.id)).toEqual(GONE);
      const email = `${randomUUID()}\u0040example.org`;
      const mailed = await invite({ intended_email: email });
      const moved = await join(mailed.code, email);
      await prisma.user.update({ where: { id: moved }, data: { coach_id: other } });
      note('emailed, the client moved away', await revoke(mailed.id));
    });

    it('somebody joins between the read and the write of a revoke', async () => {
      const email = `${randomUUID()}\u0040example.org`;
      const { id, code } = await invite({ intended_email: email });
      const rule = (InviteCodesService.prototype as any).withoutFormerClients;
      const spy = jest.spyOn(InviteCodesService.prototype as any, 'withoutFormerClients').mockImplementationOnce(async function (this: unknown, ...a: unknown[]) {
        const shown = await rule.apply(this, a);
        await join(code, email);
        return shown;
      } as never);
      const res = await call(coach, 'DELETE', `/coach/invite-codes/${id}`);
      spy.mockRestore();
      const row = await prisma.inviteCode.findUniqueOrThrow({ where: { id } });
      note('join inside a revoke', [res.status, row.revoked, row.used_count, !!row.accepted_by_user_id]);
    });

    it('fifty taps of Revoke against fifty joins at the same moment', async () => {
      const count: Record<string, number> = {};
      for (let i = 0; i < 50; i += 1) {
        const { id, code } = await invite();
        const client = await person('student');
        const [j, r] = await Promise.all([
          call(client, 'POST', '/auth/attach-coach-code', { code }),
          call(coach, 'DELETE', `/coach/invite-codes/${id}`),
        ]);
        const key = `join ${j.status} revoke ${r.status}`;
        count[key] = (count[key] ?? 0) + 1;
      }
      note('at the same moment', count);
    });
  });

  describe('food', () => {
    it('one leaf of peppermint, an edit of the meal only, the coach board, Roman, the day after a delete', async () => {
      const coach = await person('coach', null, 'Kim Coach');
      const client = await person('student', coach);
      const food = (await prisma.foodItem.create({ data: { name: 'Leaf', serving_description: '2 leaves', serving_size_grams: 0.1, calories: 100, protein_g: 4, carbs_g: 12, fat_g: 4 } })).id;
      const roman = app.get(RomanClientContextService, { strict: false });
      const day = (await roman.build({ id: client, role: 'student' })).context.identity.local_date;
      const log = (q: number, n: number) => call(client, 'POST', '/log/food', { date: day, meal_type: 'dinner', food_item_id: food, quantity_multiplier: q, original_quantity: n, original_unit: 'serving' });
      const one = await log(0.001, 1);
      expect(one.status).toBe(201);
      note('half a serving of a 0.1 g food', [(await log(0.0005, 0.5)).status, (await log(0.0005, 0.5)).json.message]);
      const moved = await call(client, 'PUT', `/log/food/${one.json.id}`, { meal_type: 'lunch' });
      expect([moved.status, moved.json.quantity_multiplier, moved.json.meal_type]).toEqual([200, 0.001, 'lunch']);
      note('the day', (await call(client, 'GET', `/log/daily?date=${day}`)).json.entries.map((e: any) => [e.quantity_multiplier, e.original_quantity, e.original_unit]));
      const board = await call(coach, 'GET', '/coach/dashboard');
      note('coach dashboard', [board.status, board.json]);
      const week = await call(client, 'GET', `/log/weekly?week_start=${day}`);
      note('week', week.json);
      const ctx = (await roman.build({ id: client, role: 'student' })).context;
      note('roman', [ctx.today.meals_logged, ctx.today.kcal, ctx.today.entries]);
      expect(ctx.today.entries).toHaveLength(1);
    });
  });
});
