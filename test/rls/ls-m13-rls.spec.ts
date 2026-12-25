process.env.LSM = 'm13';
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

(DB_URL ? describe : describe.skip)('SAVES-TRUE-BE', () => {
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

  describe("GET and PATCH /coach/card: the coach's bio that clients read", () => {
    const card = async (who: string) => (await call(who, 'GET', '/coach/card')).json;
    const save = (who: string, bio: unknown) => call(who, 'PATCH', '/coach/card', { bio });
    const draft = async (who: string, body: object) => {
      const res = await call(who, 'PUT', '/coach/consultation', body);
      expect(res.status).toBe(200);
    };
    const finish = async (who: string, body: object = {}) => {
      const all = { clients_today: '1_10', ...body };
      const res = await call(who, 'POST', '/coach/consultation/complete', all);
      expect([res.status, res.json.status]).toEqual([200, 'complete']);
      return res.json;
    };
    const setUp = async (bio: string | null) => {
      const coach = await person('coach', null, 'Kim Coach');
      await finish(coach, { bio });
      return coach;
    };

    /** The three places a client reads it, and that no one of them is kept for a next read. */
    const seen = async (coach: string, token: string) => {
      const { invite_code: code } = await rowOf(coach);
      const client = await person('student');
      const join = await call(client, 'POST', '/coachless/coach-code/check', { code });
      const preview = await call(null, 'GET', `/invite/${code}/preview`);
      const shop = await call(null, 'GET', `/v1/packages/public/join/${token}`);
      const page = await call(null, 'GET', `/p/${token}`);
      expect([join, preview, shop, page].map((r) => r.status)).toEqual([200, 200, 200, 200]);
      for (const { cache } of [join, preview, shop, page]) expect(cache).toContain('no-store');
      return {
        join: join.json.coach.bio,
        preview: preview.json.headline,
        storefront: shop.json.coach.bio,
        pay_page: /<blockquote>([^<]*)</.exec(page.text)?.[1] ?? null,
      };
    };
    const everywhere = (bio: string | null) => ({
      ...{ join: bio, preview: bio, storefront: bio, pay_page: bio },
    });

    it('a coach who set up last week changes it: the join lookup, the storefront and the pay page show it at the next read', async () => {
      const [coach, other] = [await setUp('Strength for busy people.'), await setUp('My own bio.')];
      const share_token = randomUUID().replace(/-/g, '').slice(0, 21);
      const sale = { coach_id: coach, name: 'Twelve weeks', amount_cents: 19900 };
      await prisma.coachPackage.create({
        data: { ...sale, published_at: new Date(), share_token, share_link_enabled: true },
      });
      const ready = { charges_enabled: true, payouts_enabled: true, details_submitted: true };
      await prisma.connectAccount.create({
        data: { coach_user_id: coach, stripe_account_id: `acct_${coach}`, ...ready },
      });
      expect(await seen(coach, share_token)).toEqual(everywhere('Strength for busy people.'));
      expect(await card(coach)).toEqual({ bio: 'Strength for busy people.' });

      const row = await rowOf(coach);
      const words = 'Strong after forty.\n\nTwo short sessions a week \u{1F4AA}';
      const res = await save(coach, `  ${words}\n `);
      expect([res.status, res.json]).toEqual([200, { bio: words }]);
      expect(await card(coach)).toEqual({ bio: words });
      expect(await seen(coach, share_token)).toEqual(everywhere(words));

      // Nothing else of the card moved, and nobody else's.
      const { updated_at } = await rowOf(coach);
      expect(await rowOf(coach)).toEqual({ ...row, bio: words, updated_at });
      expect(await card(other)).toEqual({ bio: 'My own bio.' });

      // The consultation stays finished, reads the new words, and a late second finish puts nothing back.
      const late = await call(coach, 'PUT', '/coach/consultation', { bio: 'Old words' });
      expect([late.status, late.json.error]).toEqual([409, 'CONSULTATION_COMPLETED']);
      expect((await finish(coach, { bio: 'Old words' })).answers.bio).toBe(words);
      expect(await card(coach)).toEqual({ bio: words });

      await save(coach, null);
      expect(await seen(coach, share_token)).toEqual(everywhere(null));
    });

    it('in the middle of the consultation: the draft takes the new words, so finishing puts no older ones back', async () => {
      const [coach, other] = [await person('coach', null, 'Kim Coach'), await person('coach')];
      await draft(other, { bio: 'Not finished either' });
      const first = { display_name: 'Kim Coach', headline: 'Strength', specialties: ['strength'] };
      await draft(coach, { ...first, bio: 'First words', step: 'K2' });
      const was = (await call(coach, 'GET', '/coach/consultation')).json;
      expect(await card(coach)).toEqual({ bio: null }); // clients read nothing yet

      expect((await save(coach, 'Newer words')).json).toEqual({ bio: 'Newer words' });
      expect((await rowOf(coach)).bio).toBe('Newer words');
      const now = (await call(coach, 'GET', '/coach/consultation')).json;
      expect(now).toEqual({ ...was, answers: { ...was.answers, bio: 'Newer words' } });
      const theirs = (await call(other, 'GET', '/coach/consultation')).json;
      expect(theirs.answers.bio).toBe('Not finished either');
      await draft(coach, { coaching_touch: 'close', step: 'K5' });
      expect((await finish(coach)).answers).toMatchObject({ ...first, bio: 'Newer words' });
      expect(await rowOf(coach)).toMatchObject({ bio: 'Newer words', headline: 'Strength' });
    });

    it('taken away in the middle of the consultation, it stays away', async () => {
      const coach = await person('coach', null, 'Kim Coach');
      await draft(coach, { bio: 'First words' });
      expect((await save(coach, '')).json).toEqual({ bio: null });
      expect((await finish(coach)).answers.bio).toBeNull();
      expect(await card(coach)).toEqual({ bio: null });
    });

    it('before the first answer: the consultation opens with it and is not begun by it', async () => {
      const coach = await person('coach', null, 'Kim Coach');
      await call(coach, 'GET', '/coach/consultation'); // makes the profile, as the app's first page does
      await save(coach, 'Said early');
      const { json } = await call(coach, 'GET', '/coach/consultation');
      expect([json.status, json.answers.bio]).toEqual(['not_started', 'Said early']);
      expect((await finish(coach)).answers.bio).toBe('Said early');
    });

    // The refused body field is a LIST in `message` (class-validator, through the ValidationPipe of src/main.ts).
    const LONG = 'bio must be shorter than or equal to 280 characters';
    const TEXT = 'bio must be a string';
    it.each<[string, unknown, string | null]>([
      ['280 characters', 'x'.repeat(280), 'x'.repeat(280)],
      ['280 with an emoji', `${'x'.repeat(279)}\u{1F4AA}`, `${'x'.repeat(279)}\u{1F4AA}`],
      ['line breaks inside, spaces around', ' One.\r\n\nTwo. \n', 'One.\r\n\nTwo.'],
      ['an empty text', '', null],
      ['only spaces and breaks', ' \n ', null],
      ['null', null, null],
    ])('takes %s', async (_name, sent, kept) => {
      const coach = await setUp('Old words');
      const res = await save(coach, sent);
      expect([res.status, res.json]).toEqual([200, { bio: kept }]);
      expect((await rowOf(coach)).bio).toBe(kept);
    });
    it.each<[string, object, string[]]>([
      ['281 characters', { bio: 'x'.repeat(281) }, [LONG]],
      ['a number', { bio: 7 }, [TEXT, LONG]],
      ['a body without it', {}, [TEXT, LONG]],
      [
        "another column or another coach's id",
        { bio: 'x', headline: 'y', user_id: 'z' },
        ['property headline should not exist', 'property user_id should not exist'],
      ],
    ])('refuses %s and keeps the old words', async (_name, body, message) => {
      const coach = await setUp('Old words');
      const [status, , said] = await refusal(coach, 'PATCH', '/coach/card', body);
      expect([status, said.sort()]).toEqual([400, message]);
      expect(await card(coach)).toEqual({ bio: 'Old words' });
    });

    it('the coach alone, by the rule of the consultation routes: no client, no assistant account, nobody signed out', async () => {
      const head = await setUp('The head coach.');
      const who = {
        client: await person('student', head),
        assistant: await person('sub_coach', head),
      };
      for (const [name, token] of Object.entries({ ...who, nobody: null })) {
        const [get, patch, rule] = [
          await refusal(token, 'GET', '/coach/card'),
          await refusal(token, 'PATCH', '/coach/card', { bio: 'Not mine' }),
          await refusal(token, 'GET', '/coach/consultation'),
        ];
        expect([name, get[0]]).toEqual([name, token ? 403 : 401]);
        expect([get, patch]).toEqual([rule, rule]);
      }
      const guards = (route: object) => Reflect.getMetadata(GUARDS_METADATA, route);
      expect(guards(CoachCardController)).toEqual(guards(CoachConsultationController));
      // A coach with a seat in the head coach's team has a card of its own.
      const seat = await setUp('A coach in the team.');
      const team = { head_coach_id: head, sub_coach_id: seat };
      await prisma.teamSubCoachAssignment.create({ data: team });
      expect((await save(seat, 'Still my own.')).json).toEqual({ bio: 'Still my own.' });
      expect(await card(head)).toEqual({ bio: 'The head coach.' });
    });

    it('a coach without a profile row is told so by a code, and no row is made', async () => {
      const coach = await person('coach');
      const missing = [404, 'coach_profile_missing', 'Coach profile not found'];
      const get = await refusal(coach, 'GET', '/coach/card');
      const patch = await refusal(coach, 'PATCH', '/coach/card', { bio: 'Words' });
      expect([get, patch]).toEqual([missing, missing]);
      expect(await prisma.coachProfile.count({ where: { user_id: coach } })).toBe(0);
    });

    it("PUT /profile still refuses a coach's bio and writes it nowhere", async () => {
      const coach = await setUp('Old words');
      const said = await refusal(coach, 'PUT', '/profile', { bio: 'New words' });
      expect(said.slice(0, 2)).toEqual([409, 'consultation_incomplete']);
      expect(await prisma.userProfile.count({ where: { user_id: coach } })).toBe(0);
      expect(await card(coach)).toEqual({ bio: 'Old words' });
    });
  });

  describe('a small amount of a food', () => {
    let coach = '';
    let client = '';
    let food = '';
    let day = '';
    const log = (quantity_multiplier: number, food_item_id = food) =>
      call(client, 'POST', '/log/food', {
        ...{ date: day, meal_type: 'dinner', food_item_id, quantity_multiplier },
        ...{ original_quantity: 1, original_unit: 'serving' },
      });
    const daily = async () => (await call(client, 'GET', `/log/daily?date=${day}`)).json;
    beforeEach(async () => {
      coach = await person('coach', null, 'Kim Coach');
      client = await person('student', coach);
      const numbers = { calories: 100, protein_g: 4, carbs_g: 12, fat_g: 4 };
      const serving = { serving_description: '1 tsp', serving_size_grams: 0.3 };
      const data = { name: 'A made up herb', ...serving, ...numbers };
      food = (await prisma.foodItem.create({ data })).id;
      const roman = app.get(RomanClientContextService, { strict: false });
      day = (await roman.build({ id: client, role: 'student' })).context.identity.local_date;
    });

    // The refused body field is a LIST in `message` (class-validator, through the ValidationPipe of src/main.ts).
    const LOW = ['quantity_multiplier must not be less than 0.001'];
    const HIGH = ['quantity_multiplier must not be greater than 50'];
    const amounts: Array<[number, string[] | null]> = [
      ...([0.001, 0.003, 0.0999, 1, 50].map((n) => [n, null]) as Array<[number, null]>),
      ...([0.0009, 0, -1].map((n) => [n, LOW]) as Array<[number, string[]]>),
      [50.1, HIGH],
    ];
    it.each(amounts)('%d: written and changed alike, refused with %j', async (amount, message) => {
      const made = await log(amount);
      const { json: one } = await log(1);
      const changed = await call(client, 'PUT', `/log/food/${one.id}`, {
        quantity_multiplier: amount,
      });
      const kept = await prisma.loggedFoodEntry.findMany({
        where: { user_id: client },
        orderBy: { logged_at: 'asc' },
      });
      if (message) {
        expect([made.status, made.json.message]).toEqual([400, message]);
        expect([changed.status, changed.json.message]).toEqual([400, message]);
        expect(kept.map((e) => e.quantity_multiplier)).toEqual([1]);
      } else {
        expect([made.status, changed.status]).toEqual([201, 200]);
        expect(kept.map((e) => e.quantity_multiplier)).toEqual([amount, amount]);
      }
    });

    it('one serving of every food of our own catalogue is taken, the amount the app fills in', async () => {
      const lines = gunzipSync(readFileSync('prisma/data/usda-foods.jsonl.gz'))
        .toString()
        .split('\n');
      const foods = lines.slice(1).flatMap((l) => (l ? [JSON.parse(l).serving_size_grams] : []));
      const small = foods.filter((grams: number | null) => grams !== null && grams < 1);
      expect([foods.length, small.length]).toEqual([7980, 28]);
      for (const grams of new Set<number>(small)) {
        expect([grams, (await log(grams / 100)).status]).toEqual([grams, 201]);
      }
    });

    it("four pinches: each stands in the day, and the day's sum, the week's, the coach's and Roman's count them", async () => {
      // 0.3 kcal each: 0 when each is rounded, 1 when the day is.
      for (let i = 0; i < 4; i += 1) expect((await log(0.003)).status).toBe(201);
      const mine = await daily();
      expect(
        mine.entries.map((e: { quantity_multiplier: number }) => e.quantity_multiplier),
      ).toEqual([0.003, 0.003, 0.003, 0.003]);
      expect(mine.total_calories).toBe(1);
      const [week] = (await call(client, 'GET', `/log/weekly?week_start=${day}`)).json;
      expect(week.calories).toBeCloseTo(1.2, 9);
      const { today } = (await call(coach, 'GET', `/coach/clients/${client}/summary?date=${day}`))
        .json;
      expect([today.entries.length, today.total_calories]).toEqual([4, 1]);
      const roman = app.get(RomanClientContextService, { strict: false });
      const { context } = await roman.build({ id: client, role: 'student' });
      expect(context.today).toMatchObject({ meals_logged: 4, kcal: 1 });
      expect(context.today.entries.map((e) => e.name)).toEqual(Array(4).fill('A made up herb'));
    });

    it('a day with a pinch can be kept as a meal and logged again (the app sends the entry as it is stored)', async () => {
      const item = { food_item_id: food, quantity_multiplier: 0.003 };
      const meal = { name: 'Dinner', items: [item] };
      const saved = await call(client, 'POST', '/me/foods/saved-meals', meal);
      expect([saved.status, saved.json.items?.[0].quantity_multiplier]).toEqual([201, 0.003]);
      const again = { date: day, meal_type: 'lunch' };
      const logged = await call(
        client,
        'POST',
        `/me/foods/saved-meals/${saved.json.id}/log`,
        again,
      );
      expect([logged.status, logged.json[0].quantity_multiplier]).toEqual([201, 0.003]);
      const less = { ...meal, items: [{ ...item, quantity_multiplier: 0.0009 }] };
      const refused = await refusal(client, 'POST', '/me/foods/saved-meals', less);
      expect(refused).toEqual([400, null, [`items.0.${LOW[0]}`]]);
    });
  });

  describe('DELETE /coach/invite-codes/:id: revoking an invite', () => {
    let coach = '';
    type Invite = Partial<Prisma.InviteCodeUncheckedCreateInput>;
    const invite = (over: Invite = {}) => {
      const code = `TGP-${randomUUID().slice(0, 7)}`.toUpperCase();
      return prisma.inviteCode.create({ data: { code, coach_id: coach, max_uses: 1, ...over } });
    };
    const join = async (code: string, intended_email?: string) => {
      const client = await person('student');
      if (intended_email) {
        await prisma.user.update({ where: { id: client }, data: { email: intended_email } });
      }
      const res = await call(client, 'POST', '/auth/attach-coach-code', { code });
      expect([res.status, res.json.coach_id]).toEqual([200, coach]);
      return client;
    };
    const revoke = (id: string, who = coach) => call(who, 'DELETE', `/coach/invite-codes/${id}`);
    const stored = (id: string) => prisma.inviteCode.findUniqueOrThrow({ where: { id } });
    const listed = async (id: string) =>
      (await call(coach, 'GET', '/coach/invite-codes')).json.find(
        (c: { id: string }) => c.id === id,
      );
    const address = () => `${randomUUID()}\u0040example.org`;
    beforeEach(async () => {
      coach = await person('coach', null, 'Kim Coach');
    });

    it.each([
      ['an emailed invite', true],
      ['a code for one person', false],
    ])(
      '%s that somebody joined with: 409, and the list still says who joined',
      async (_name, mailed) => {
        const intended_email = mailed ? address() : undefined;
        const { id, code } = await invite({ intended_email });
        const client = await join(code, intended_email);
        const [row, shown] = [await stored(id), await listed(id)];
        expect(shown).toMatchObject({ revoked: false, accepted_by_user_id: client });
        // src/invite-codes/invite-codes.service.ts, revokeForCoach
        const said = [409, 'invite_already_accepted', 'Somebody already joined with this invite.'];
        expect(await refusal(coach, 'DELETE', `/coach/invite-codes/${id}`)).toEqual(said);
        expect(await stored(id)).toEqual(row);
        expect(await listed(id)).toEqual(shown);
        const { json } = await call(coach, 'GET', `/coach/invite-codes/${id}/redeemers`);
        expect(json.redeemers.map((r: { user_id: string }) => r.user_id)).toEqual([client]);
      },
    );

    it.each<[string, Invite]>([
      ['an open one', {}],
      ['an open emailed one', { intended_email: 'someone' }],
      ['an expired one', { expires_at: new Date('2026-01-01') }],
    ])('%s is revoked as before, and a second revoke answers the same', async (_name, over) => {
      const { id } = await invite(over);
      const first = await revoke(id);
      expect([first.status, first.json.revoked]).toEqual([200, true]);
      const second = await revoke(id);
      expect([second.status, second.json]).toEqual([200, first.json]);
      expect(await listed(id)).toMatchObject({ revoked: true, accepted_by_user_id: null });
    });

    it.each([
      ['of ten places', 10],
      ['without a limit', null],
    ])('a shared code %s can still be turned off, and whoever joined stays', async (_name, max) => {
      const { id, code } = await invite({ max_uses: max });
      const client = await join(code);
      expect((await revoke(id)).status).toBe(200);
      expect(await stored(id)).toMatchObject({ revoked: true, accepted_by_user_id: client });
      const late = await call(await person('student'), 'POST', '/auth/attach-coach-code', { code });
      expect([late.status, late.json.code]).toEqual([400, 'code_revoked']);
      const { coach_id } = await prisma.user.findUniqueOrThrow({ where: { id: client } });
      expect(coach_id).toBe(coach);
    });

    it('one that was revoked after somebody joined answers a second revoke as before', async () => {
      const { id, code } = await invite();
      await join(code);
      const revoked_at = new Date('2026-12-01T10:00:00Z');
      await prisma.inviteCode.update({ where: { id }, data: { revoked: true, revoked_at } });
      const res = await revoke(id);
      expect([res.status, res.json.revoked_at]).toEqual([200, revoked_at.toISOString()]);
    });

    it('another coach learns nothing about it: 403, as before', async () => {
      const { id, code } = await invite();
      await join(code);
      expect((await revoke(id, await person('coach'))).status).toBe(403);
    });
  });
});
