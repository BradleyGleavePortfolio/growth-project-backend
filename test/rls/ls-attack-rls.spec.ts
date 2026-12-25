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

  const say = (label: string, what: unknown) =>
    void process.stderr.write(`LSOUT ${label}: ${JSON.stringify(what)}\n`);
  const raw = async (who: string | null, method: string, path: string, body?: string, type = 'application/json') => {
    const headers: Record<string, string> = {};
    if (type) headers['content-type'] = type;
    if (who) headers.authorization = `Bearer ${who}`;
    const res = await fetch(`${base}${path}`, { method, headers, body });
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, text, json };
  };
  const finish = (who: string, body: object = {}) =>
    call(who, 'POST', '/coach/consultation/complete', { clients_today: '1_10', ...body });
  const setUp = async (bio: string | null) => {
    const coach = await person('coach', null, 'Kim Coach');
    expect((await finish(coach, { bio })).status).toBe(200);
    return coach;
  };

  describe('LS card', () => {
    it('whose card: ids in the query, the path, a header or the body never reach another row', async () => {
      const [mine, theirs] = [await setUp('Mine'), await setUp('Theirs')];
      const client = await person('student', theirs);
      const assistant = await person('sub_coach', theirs);
      const got: unknown[] = [];
      for (const [name, who] of [['client', client], ['assistant', assistant], ['nobody', null], ['coach', mine]] as const) {
        for (const [path, body] of [
          [`/coach/card?user_id=${theirs}&coach_id=${theirs}&id=${theirs}`, { bio: 'LS' }],
          [`/coach/card/${theirs}`, { bio: 'LS' }],
          ['/coach/card', { bio: 'LS', user_id: theirs }],
          ['/coach/card', { bio: 'LS', coach_id: theirs, business_name: 'LS' }],
        ] as const) {
          for (const method of ['PATCH', 'PUT', 'POST', 'DELETE']) {
            const r = await raw(who, method, path, JSON.stringify(body));
            got.push([name, method, path.replaceAll(theirs, 'T'), r.status]);
          }
        }
      }
      say('who', got);
      expect((await rowOf(theirs)).bio).toBe('Theirs');
      expect((await rowOf(theirs)).business_name).toBeNull();
      expect((await rowOf(mine)).business_name).toBeNull();
      const ok = got.filter((g) => ((g as unknown[])[3] as number) < 300);
      expect(ok).toEqual([['coach', 'PATCH', '/coach/card?user_id=T&coach_id=T&id=T', 200]]);
      const read = await raw(mine, 'GET', `/coach/card?user_id=${theirs}`);
      expect(read.json).toEqual({ bio: 'LS' });
    });

    it('an owner reaches only the own card', async () => {
      const owner = await person('owner');
      const r = [await raw(owner, 'GET', '/coach/card'), await raw(owner, 'PATCH', '/coach/card', '{"bio":"x"}')];
      say('owner', r.map((x) => [x.status, x.json?.code]));
      expect(r.map((x) => x.status)).toEqual([404, 404]);
    });

    it('odd bodies: never a 500, never a changed bio', async () => {
      const coach = await setUp('Old words');
      const big = JSON.stringify({ bio: 'x'.repeat(100_000) });
      const bodies: Array<[string, string | undefined, string?]> = [
        ['100000 characters', big],
        ['90000 selectors', JSON.stringify({ bio: '\uFE0F'.repeat(30_000) })],
        ['list', '{"bio":["x"]}'],
        ['object', '{"bio":{"set":"x"}}'],
        ['true', '{"bio":true}'],
        ['proto', '{"__proto__":{"bio":"x"}}'],
        ['constructor', '{"bio":"x","constructor":{"prototype":{"a":1}}}'],
        ['a list body', '[{"bio":"x"}]'],
        ['null body', 'null'],
        ['text body', '"x"'],
        ['no body', undefined],
        ['no body, no type', undefined, ''],
        ['form', 'bio=x&user_id=y', 'application/x-www-form-urlencoded'],
        ['text type', '{"bio":"x"}', 'text/plain'],
        ['broken', '{"bio":'],
      ];
      const got: unknown[] = [];
      for (const [name, body, type] of bodies) {
        const r = await raw(coach, 'PATCH', '/coach/card', body, type ?? 'application/json');
        got.push([name, r.status, r.json?.message]);
        if ((await rowOf(coach)).bio !== 'Old words') {
          got.push([name, 'CHANGED', (await rowOf(coach)).bio?.length]);
          await prisma.coachProfile.update({ where: { user_id: coach }, data: { bio: 'Old words' } });
        }
      }
      say('odd', got);
      expect(got.filter((g) => ((g as unknown[])[1] as number) >= 500 || (g as unknown[])[1] === 'CHANGED')).toEqual([]);
    });

    it('letters Postgres refuses: a NUL and half an emoji', async () => {
      const got: unknown[] = [];
      for (const [name, body] of [
        ['NUL', '{"bio":"a\\u0000b"}'],
        ['half first', '{"bio":"a\\ud83d"}'],
        ['half second', '{"bio":"\\udcaaa"}'],
        ['zero width', '{"bio":"\\u200b"}'],
        ['no-break space', '{"bio":"\\u00a0"}'],
        ['quotes', '{"bio":"\\"\\\\ \' {} $1 %s \\u2028"}'],
      ]) {
        const [done, open] = [await setUp('Old words'), await person('coach', null, 'Kim Coach')];
        await call(open, 'PUT', '/coach/consultation', { bio: 'Draft words' });
        const a = await raw(done, 'PATCH', '/coach/card', body);
        const b = await raw(open, 'PATCH', '/coach/card', body);
        const c = await raw(open, 'PUT', '/coach/consultation', body);
        got.push([name, [a.status, a.json?.bio], [b.status, b.json?.bio, (await rowOf(open)).bio], ['the consultation', c.status, c.json?.answers?.bio]]);
      }
      say('letters', got);
      expect(JSON.stringify(got)).not.toContain('[500');
    });

    it('spaces around 280 characters', async () => {
      const coach = await setUp('Old words');
      const r = await raw(coach, 'PATCH', '/coach/card', JSON.stringify({ bio: `${'x'.repeat(280)}\n` }));
      const c = await raw(await person('coach'), 'PUT', '/coach/consultation', JSON.stringify({ bio: `${'x'.repeat(280)}\n` }));
      say('280 and a break', [r.status, r.json?.message, 'consultation', c.status, c.json?.message]);
      expect(r.status).toBe(c.status);
    });

    it('a bio with markup is shown as words on the pay page', async () => {
      const coach = await setUp('Old');
      const share_token = randomUUID().replace(/-/g, '').slice(0, 21);
      await prisma.coachPackage.create({
        data: { coach_id: coach, name: 'P', amount_cents: 19900, published_at: new Date(), share_token, share_link_enabled: true },
      });
      await prisma.connectAccount.create({
        data: { coach_user_id: coach, stripe_account_id: `acct_${coach}`, charges_enabled: true, payouts_enabled: true, details_submitted: true },
      });
      const bio = '</blockquote><script>alert(1)</script><img src=x onerror=alert(1)>';
      expect((await call(coach, 'PATCH', '/coach/card', { bio })).status).toBe(200);
      const page = await call(null, 'GET', `/p/${share_token}`);
      expect(page.status).toBe(200);
      expect(page.text).not.toContain('<script>alert');
      expect(page.text).not.toContain('<img src=x');
      expect(page.text).toContain('&lt;script&gt;alert(1)');
    });

    it('RACE A: the consultation is being finished while the new bio is saved (the draft was read before)', async () => {
      const coach = await person('coach', null, 'Kim Coach');
      await call(coach, 'PUT', '/coach/consultation', { bio: 'Older words' });
      const real = prisma.$transaction.bind(prisma) as (...a: any[]) => any;
      let patched = 0;
      const spy = jest.spyOn(prisma, '$transaction').mockImplementationOnce((async (...a: any[]) => {
        patched = (await call(coach, 'PATCH', '/coach/card', { bio: 'Newer words' })).status;
        return real(...a);
      }) as any);
      const done = await finish(coach);
      spy.mockRestore();
      const kept = (await rowOf(coach)).bio;
      say('race A', { patched, finished: done.status, kept });
      expect([patched, done.status, kept]).toEqual([200, 200, 'Newer words']);
    });

    it('RACE B: an answer of the consultation is being saved while the new bio is saved, then it is finished', async () => {
      const coach = await person('coach', null, 'Kim Coach');
      await call(coach, 'PUT', '/coach/consultation', { bio: 'Older words' });
      const table = prisma.coachOnboardingProgress;
      const real = table.upsert.bind(table) as (...a: any[]) => any;
      const spy = jest.spyOn(table, 'upsert').mockImplementationOnce((async (...a: any[]) => {
        await call(coach, 'PATCH', '/coach/card', { bio: 'Newer words' });
        return real(...a);
      }) as any);
      await call(coach, 'PUT', '/coach/consultation', { coaching_touch: 'close', step: 'K5' });
      spy.mockRestore();
      const between = (await rowOf(coach)).bio;
      await finish(coach);
      const kept = (await rowOf(coach)).bio;
      say('race B', { between, kept });
      expect(kept).toBe('Newer words');
    });

    it('the two at once, 40 times, with nothing held: no deadlock, no 500', async () => {
      const seen: Record<string, number> = {};
      for (let i = 0; i < 40; i += 1) {
        const coach = await person('coach', null, 'Kim Coach');
        await call(coach, 'PUT', '/coach/consultation', { bio: 'Older words' });
        const [a, b] = await Promise.all([finish(coach), call(coach, 'PATCH', '/coach/card', { bio: 'Newer words' })]);
        const key = `${a.status}/${b.status}/${(await rowOf(coach)).bio}`;
        seen[key] = (seen[key] ?? 0) + 1;
      }
      say('at once, finish and bio', seen);
      expect(Object.keys(seen).filter((k) => !k.startsWith('200/200'))).toEqual([]);
    });
  });

  describe('LS food', () => {
    it('odd amounts: written, changed and in a saved meal', async () => {
      const coach = await person('coach', null, 'Kim Coach');
      const client = await person('student', coach);
      const food = (await prisma.foodItem.create({
        data: { name: 'Herb', serving_description: '1 tsp', serving_size_grams: 0.3, calories: 100, protein_g: 4, carbs_g: 12, fat_g: 4 },
      })).id;
      const one = await call(client, 'POST', '/log/food', { date: '2026-12-20', meal_type: 'dinner', food_item_id: food, quantity_multiplier: 1 });
      const got: unknown[] = [];
      for (const v of ['1e-9', '0.00099999999', '0.001', '1e-3', '-0', '-0.001', 'null', '"0.003"', '"NaN"', 'NaN', '1e400', 'true', '[0.003]', '{}', '50.0000001', '0.0010000000000000002']) {
        const a = await raw(client, 'POST', '/log/food', `{"date":"2026-12-20","meal_type":"dinner","food_item_id":"${food}","quantity_multiplier":${v}}`);
        const b = await raw(client, 'PUT', `/log/food/${one.json.id}`, `{"quantity_multiplier":${v}}`);
        const c = await raw(client, 'POST', '/me/foods/saved-meals', `{"name":"M","items":[{"food_item_id":"${food}","quantity_multiplier":${v}}]}`);
        got.push([v, a.status, b.status, c.status]);
      }
      say('amounts', got);
      const kept = await prisma.loggedFoodEntry.findMany({ where: { user_id: client }, select: { quantity_multiplier: true } });
      say('kept', kept.map((e) => e.quantity_multiplier));
      expect(kept.filter((e) => !(e.quantity_multiplier >= 0.001 && e.quantity_multiplier <= 50))).toEqual([]);
    });
  });

  describe('LS invites', () => {
    const joinWith = async (code: string) => {
      const client = await person('student');
      const r = await call(client, 'POST', '/auth/attach-coach-code', { code });
      return { client, status: r.status, code: r.json?.code };
    };
    const make = (coach: string, over: Partial<Prisma.InviteCodeUncheckedCreateInput> = {}) =>
      prisma.inviteCode.create({ data: { code: `TGP-${randomUUID().slice(0, 7)}`.toUpperCase(), coach_id: coach, max_uses: 1, ...over } });

    it('RACE C: somebody joins while the coach revokes (the invite was read before the join)', async () => {
      const coach = await person('coach', null, 'Kim Coach');
      const { id, code } = await make(coach);
      const table = prisma.inviteCode;
      const real = table.update.bind(table) as (...a: any[]) => any;
      let joined: unknown = null;
      const spy = jest.spyOn(table, 'update').mockImplementationOnce((async (...a: any[]) => {
        joined = await joinWith(code);
        return real(...a);
      }) as any);
      const r = await call(coach, 'DELETE', `/coach/invite-codes/${id}`);
      spy.mockRestore();
      const row = await prisma.inviteCode.findUniqueOrThrow({ where: { id } });
      say('race C', { joined, revoke: r.status, revoked: row.revoked, used: row.used_count, by: !!row.accepted_by_user_id });
      expect([r.status, row.revoked]).toEqual([409, false]);
    });

    it('the two at once, 40 times, with nothing held', async () => {
      const coach = await person('coach', null, 'Kim Coach');
      const seen: Record<string, number> = {};
      for (let i = 0; i < 40; i += 1) {
        const { id, code } = await make(coach);
        const client = await person('student');
        const [j, r] = await Promise.all([
          call(client, 'POST', '/auth/attach-coach-code', { code }),
          call(coach, 'DELETE', `/coach/invite-codes/${id}`),
        ]);
        const row = await prisma.inviteCode.findUniqueOrThrow({ where: { id } });
        const key = `join ${j.status} ${j.json?.code ?? ''} revoke ${r.status} revoked=${row.revoked} used=${row.used_count}`;
        seen[key] = (seen[key] ?? 0) + 1;
      }
      say('at once, join and revoke', seen);
      expect(Object.keys(seen).filter((k) => / 5\d\d/.test(k))).toEqual([]);
    });

    it('an invite the app really sends (bulk) that its person joined with, expired since, then the person leaves', async () => {
      const coach = await person('coach', null, 'Kim Coach');
      const email = `${randomUUID()}\u0040example.org`;
      const sent = await call(coach, 'POST', '/coach/invite-codes/bulk', { rows: [{ email }] });
      const made = sent.json?.created?.[0];
      const row = await prisma.inviteCode.findUniqueOrThrow({ where: { id: made.invite_code_id } });
      const client = await person('student');
      await prisma.user.update({ where: { id: client }, data: { email } });
      const j = await call(client, 'POST', '/auth/attach-coach-code', { code: made.code });
      const first = await refusal(coach, 'DELETE', `/coach/invite-codes/${row.id}`);
      await prisma.inviteCode.update({ where: { id: row.id }, data: { expires_at: new Date('2026-01-01') } });
      const expired = await refusal(coach, 'DELETE', `/coach/invite-codes/${row.id}`);
      await prisma.user.update({ where: { id: client }, data: { coach_id: null } });
      const left = await refusal(coach, 'DELETE', `/coach/invite-codes/${row.id}`);
      const gone = (await call(coach, 'GET', '/coach/invite-codes')).json.some((c: { id: string }) => c.id === row.id);
      await prisma.inviteCode.update({ where: { id: row.id }, data: { accepted_by_user_id: null } });
      const deleted = await refusal(coach, 'DELETE', `/coach/invite-codes/${row.id}`);
      say('sent invite', { places: row.max_uses, join: j.status, first, expired, left, listed_after_leaving: gone, account_deleted: deleted });
      expect([row.max_uses, j.status, first[0], expired[0], left[0], gone]).toEqual([1, 200, 409, 409, 404, false]);
    });

    it('nobody but the coach of the invite: client, assistant, owner, nobody', async () => {
      const coach = await person('coach', null, 'Kim Coach');
      const { id, code } = await make(coach);
      const { client } = await joinWith(code);
      const got: unknown[] = [];
      for (const [name, who] of [['client', client], ['assistant', await person('sub_coach', coach)], ['owner', await person('owner')], ['nobody', null]] as const) {
        got.push([name, ...(await refusal(who, 'DELETE', `/coach/invite-codes/${id}`))]);
      }
      say('who revokes', got);
      expect(got.map((g) => (g as unknown[])[1])).toEqual([403, 403, 403, 401]);
    });
  });
});
