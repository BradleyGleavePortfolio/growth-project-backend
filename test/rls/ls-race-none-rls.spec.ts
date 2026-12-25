process.env.LSM = 'none';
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
  const prisma = new PrismaService({ datasources: { db: { url: (DB_URL ?? '').replace('connection_limit=1', 'connection_limit=12') } } });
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
    void process.stderr.write(`LSOUT ${process.env.LSM} ${label}: ${JSON.stringify(what)}\n`);
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const make = (coach: string) =>
    prisma.inviteCode.create({ data: { code: `TGP-${randomUUID().slice(0, 7)}`.toUpperCase(), coach_id: coach, max_uses: 1 } });

  it('held: a join between the read and the write of a revoke is told, and the invite is not revoked', async () => {
    const coach = await person('coach', null, 'Kim Coach');
    const { id, code } = await make(coach);
    const client = await person('student');
    const table = prisma.inviteCode;
    const real = table.update.bind(table) as (...a: any[]) => any;
    const spy = jest.spyOn(table, 'update').mockImplementationOnce((async (...a: any[]) => {
      expect((await call(client, 'POST', '/auth/attach-coach-code', { code })).status).toBe(200);
      return real(...a);
    }) as any);
    const r = await refusal(coach, 'DELETE', `/coach/invite-codes/${id}`);
    spy.mockRestore();
    const row = await prisma.inviteCode.findUniqueOrThrow({ where: { id } });
    say('held', { r, revoked: row.revoked, used: row.used_count });
    expect([r, row.revoked]).toEqual([[409, 'invite_already_accepted', 'Somebody already joined with this invite.'], false]);
  });

  it('free: 300 times a join and a revoke at the same moment, on 12 connections', async () => {
    const coach = await person('coach', null, 'Kim Coach');
    const seen: Record<string, number> = {};
    for (let i = 0; i < 300; i += 1) {
      const { id, code } = await make(coach);
      const client = await person('student');
      const [j, r] = await Promise.all([
        call(client, 'POST', '/auth/attach-coach-code', { code }),
        wait(i % 30).then(() => call(coach, 'DELETE', `/coach/invite-codes/${id}`)),
      ]);
      const row = await prisma.inviteCode.findUniqueOrThrow({ where: { id } });
      const key = `join ${j.status} revoke ${r.status} revoked=${row.revoked} used=${row.used_count}`;
      seen[key] = (seen[key] ?? 0) + 1;
    }
    say('free', seen);
    expect(Object.keys(seen).filter((k) => /revoked=true used=1|revoke 5|join 5/.test(k))).toEqual([]);
  });

  it('free: 200 times the finish of the consultation and a new bio at the same moment, on 12 connections', async () => {
    const seen: Record<string, number> = {};
    for (let i = 0; i < 200; i += 1) {
      const coach = await person('coach', null, 'Kim Coach');
      await call(coach, 'PUT', '/coach/consultation', { bio: 'Older words' });
      const [a, b] = await Promise.all([
        call(coach, 'POST', '/coach/consultation/complete', { clients_today: '1_10' }),
        wait(i % 12).then(() => call(coach, 'PATCH', '/coach/card', { bio: 'Newer words' })),
      ]);
      const key = `${a.status}/${b.status}/${(await rowOf(coach)).bio}`;
      seen[key] = (seen[key] ?? 0) + 1;
    }
    say('free bio', seen);
    expect(Object.keys(seen).filter((k) => /5\d\d/.test(k))).toEqual([]);
  });
});
