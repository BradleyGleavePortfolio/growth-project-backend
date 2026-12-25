/**
 * CHECKIN-KEPT-BE: a client answers the coach's own questions and the answers stay with the check-in of that day.
 * Over HTTP through the real AppModule (guards, body checks, services, error shape) on the replayed migration chain,
 * as the API runs. Coach Kim has clients Maya and Ben, coach Lee is another coach; all are made up. A check-in
 * message with its card is a row written here, as the dispatcher writes it: the piece itself is in no table, so the
 * card alone counts. Stand-ins: the JWT check (the bearer token is the user's id), the rate limit and the paid plan.
 * The numbers are those of the job. "pin:" cases are green on main and must stay green; the others are red there.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import type { AddressInfo } from 'node:net';
import { join } from 'path';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { Prisma as PrismaNs, type Prisma, type Role } from '@prisma/client';
import {
  ERASURE_MANIFEST,
  executeErasureManifest,
} from '../../src/account-deletion/account-deletion.manifest';
import { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import { ClientContextService } from '../../src/ai/context/client-context.service';
import { WorkoutContextService } from '../../src/ai/context/workout-context.service';
import { PrivateContextService } from '../../src/ai/gateway/private-context.service';
import { AppModule } from '../../src/app.module';
import { JwksVerifierService } from '../../src/auth/jwks.service';
import { ClientEntitlementGuard } from '../../src/common/guards/client-entitlement.guard';
import { ConsentService } from '../../src/consent/consent.service';
import { DataExportService } from '../../src/data-export/data-export.service';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { PrismaService } from '../../src/prisma.service';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { RomanTimelineReader } from '../../src/roman/memory/roman-timeline.reader';
import { UserThrottlerGuard } from '../../src/throttler/user-throttler.guard';
import { grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { FakeSafetyIntakeSource } from '../roman/fixtures/roman-personas';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('check-in-kept-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
jest.setTimeout(300_000);

const HOUR = 3_600_000;
const day = (n = 0) => new Date(Date.now() + n * 24 * HOUR).toISOString().slice(0, 10);
const HARDEST = { id: 'q1', kind: 'words', text: 'What was the hardest part of this week?' };
const SORE = { id: 'q2', kind: 'scale', text: 'How sore are you?' };
const DAILY = ['mood', 'energy', 'sleep', 'note'];
const UNKNOWN = 'This check-in has changed. Close it and open it again.';
const MISFIT = 'One answer does not fit its question.';

(DB_URL ? describe : describe.skip)('CHECKIN-KEPT-BE, live', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=12');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  let app: INestApplication;
  let base = '';
  let lines: jest.SpyInstance;
  let [kim, lee] = ['', ''];

  const call = async (who: string, method: string, path: string, body?: object) => {
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${who}` };
    const res = await fetch(`${base}${path}`, { method, headers, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  const person = async (name: string, role: Role, coach_id: string | null = null) => {
    const id = randomUUID();
    await prisma.user.create({
      data: { id, supabase_id: id, email: `${id}@example.org`, name, role, coach_id },
    });
    // A client gets in only with a confirmed age.
    const date_of_birth = new Date('1990-01-01');
    if (role === 'student')
      await prisma.userProfile.create({ data: { user_id: id, date_of_birth } });
    return id;
  };
  const client = (name = 'Maya Lopez', coach: string | null = kim) =>
    person(name, 'student', coach);

  /** A chat message of `coach` to `who`, `ago` hours old, with the card of a package's check-in. */
  const asks = async (
    who: string,
    card: Prisma.InputJsonObject = { own: [HARDEST, SORE] },
    more: {
      ago?: number;
      coach?: string;
      sender?: string;
      type?: string;
      piece?: string | null;
      deleted?: boolean;
    } = {},
  ) => {
    const { ago = 1, coach = kim, type = 'check_in', piece = 'piece-1', deleted } = more;
    const snapshot = { title: 'Check-in', note: null, ...card };
    const row = await prisma.coachMessage.create({
      data: {
        ...{
          coach_id: coach,
          client_id: who,
          sender_id: more.sender ?? coach,
          body: 'How was the week?',
        },
        ...{ automated_by: 'package_message', created_at: new Date(Date.now() - ago * HOUR) },
        ...(deleted && { deleted_at: new Date() }),
        card: { create: { card_type: type, ref_id: piece, snapshot } },
      },
    });
    return row.id;
  };
  /** What the phone gets when it asks for the open check-in, or for the one of a message. */
  const open = async (who: string, message?: string) => {
    const query = message === undefined ? '' : `?message=${encodeURIComponent(message)}`;
    const { status, json } = await call(who, 'GET', `/check-ins/ask${query}`);
    return status === 200 ? json.ask : [status, json.message];
  };
  /** One save as the phone sends it; `own` as [question, value] pairs. */
  const save = (
    who: string,
    date: string,
    id: string | null,
    own: Array<[string, unknown]> = [],
    daily: object = {},
  ) => {
    const ask = id !== null && { ask: { id, own: own.map(([q, value]) => ({ id: q, value })) } };
    return call(who, 'POST', '/check-ins', { date, ...daily, ...ask });
  };
  const saved = async (...args: Parameters<typeof save>) => {
    const { status, json } = await save(...args);
    expect([status, json.message]).toEqual([201, undefined]);
    return json;
  };
  /** The check-ins of `who` as the app reads them, by day. */
  const days = async (who: string) => {
    const { json } = await call(who, 'GET', `/check-ins?from=${day(-30)}`);
    const rows = json as Array<Record<string, any>>;
    return Object.fromEntries(rows.map((row) => [String(row.date).slice(0, 10), row]));
  };
  /** The answers of a day in short: message -> the values in the order of the questions. */
  const values = (row?: { answers?: any }) =>
    row?.answers &&
    Object.fromEntries(
      row.answers.asks.map((a: any) => [a.id, a.own.map((q: { value: unknown }) => q.value)]),
    );
  const mark = async (coach: string, who: string, id: string) =>
    (await call(coach, 'POST', `/coach/clients/${who}/check-ins/${id}/reviewed`)).status;
  const block = (blocker_id: string, blocked_id: string) =>
    prisma.userBlock.create({ data: { blocker_id, blocked_id } });
  const move = (who: string, coach_id: string | null) =>
    prisma.user.update({ where: { id: who }, data: { coach_id } });

  beforeAll(async () => {
    process.env.FEATURE_ROMAN_COACH_REVIEWED_AT = 'true';
    delete process.env.FEATURE_COACH_BROADCASTS;
    lines = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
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
    app = ref.createNestApplication();
    const checks = { whitelist: true, forbidNonWhitelisted: true, transform: true };
    app.useGlobalPipes(new ValidationPipe(checks));
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const jobs = ref.get(SchedulerRegistry);
    jobs.getCronJobs().forEach((job) => void job.stop());
    jobs.getIntervals().forEach((name) => jobs.deleteInterval(name));
    jobs.getTimeouts().forEach((name) => jobs.deleteTimeout(name));
    kim = await person('Kim Coach', 'coach');
    lee = await person('Lee Coach', 'coach');
  });
  afterAll(async () => {
    delete process.env.FEATURE_ROMAN_COACH_REVIEWED_AT;
    jest.restoreAllMocks();
    await app?.close();
    await prisma.$disconnect();
  });

  describe('seat LS', () => {
    const report = (what: string, got: unknown) => {
      lines.mockRestore();
      process.stderr.write(`LS ${what}: ${JSON.stringify(got)}\n`);
      lines = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
    };
    const tally = (all: Array<{ status: number }>) =>
      all.reduce<Record<number, number>>((n, r) => ({ ...n, [r.status]: (n[r.status] ?? 0) + 1 }), {});
    const Q = (n: number, kind = 'scale') =>
      Array.from({ length: n }, (_, i) => ({ id: `s${i}`, kind, text: `Question ${i}` }));
    /** Every place that holds a message, straight from the table: [day, values]. */
    const held = async (who: string, id: string) => {
      const rows = await prisma.checkIn.findMany({ where: { user_id: who }, orderBy: { date: 'asc' } });
      return rows.flatMap((row) =>
        ((row.answers as any)?.asks ?? [])
          .filter((a: any) => a.id === id)
          .map((a: any) => [row.date.toISOString().slice(0, 10), a.own.map((q: any) => q.value)]),
      );
    };

    it('D. the shapes of the question in the address, and who may ask', async () => {
      const maya = await client();
      const id = await asks(maya);
      const got: Record<string, unknown> = {};
      for (const query of ['message=', 'message[]=x', 'message[a]=b', 'message=a&message=b', 'foo=1', `message=${id}%00`,
        `message=${id}%0a`, `message=${id.toUpperCase()}`, `message=%20${id}`, `message=${'x'.repeat(6000)}`, 'message=%25', 'message=null', 'message=undefined']) {
        const { status, json } = await call(maya, 'GET', `/check-ins/ask?${query}`);
        got[query.slice(0, 40)] = [status, json.message];
        expect([400, 404]).toContain(status);
      }
      report('D', got);
      const sam = await person('Sam Team', 'coach', kim);
      const owner = await person('Olive Owner', 'owner');
      for (const who of [kim, sam, owner]) {
        const [asked, sent] = [await call(who, 'GET', `/check-ins/ask?message=${id}`), await save(who, day(), id, [['q1', 'x']])];
        expect([asked.status, asked.json.message, (await call(who, 'GET', '/check-ins/ask')).json]).toEqual([404, 'Check-in not found', { ask: null }]);
        expect([sent.status, sent.json.code]).toEqual([400, 'CHECK_IN_ASK_UNKNOWN']);
      }
      const none = await fetch(`${base}/check-ins/ask?message=${id}`);
      expect(none.status).toBe(401);
      // The odd list in the list has no question to name.
      const odd = await call(maya, 'POST', '/check-ins', { date: day(), mood: 5, ask: { id, own: [[]] } });
      report('D a list in the list', [odd.status, odd.json]);
      expect(odd.status).toBe(400);
      expect(await days(maya)).toEqual({});
    });

    const erase = (userId: string) =>
      prisma.$transaction(
        async (tx: Prisma.TransactionClient) => {
          await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
          await tx.user.update({ where: { id: userId }, data: { coach_id: null, name: 'Deleted user' } });
          const who = { userId, email: `${userId}@example.org`, tombstoneEmail: `deleted-${userId}`, now: new Date() };
          return executeErasureManifest(tx, who, ERASURE_MANIFEST);
        },
        { timeout: 60_000, maxWait: 20_000 },
      );


    it('N. the coach goes at the very moment of the first save of a day (no row yet)', async () => {
      const seen: Record<string, number> = {};
      for (let i = 0; i < 24; i++) {
        const nora = await person('Nora Coach', 'coach');
        const mayas = await Promise.all([1, 2, 3].map(() => client('Maya Lopez', nora)));
        const ids = await Promise.all(mayas.map((m) => asks(m, undefined, { coach: nora })));
        const [gone, ...got] = await Promise.allSettled([
          erase(nora),
          ...mayas.map(async (m, n) => {
            await new Promise((done) => setTimeout(done, (i % 12) * 3 + n * 5));
            return (await save(m, day(), ids[n], [['q2', n + 1]])).status;
          }),
        ]);
        const what = [gone.status, ...got.map((g) => (g.status === 'fulfilled' ? g.value : 'lost'))].join(' ');
        seen[what] = (seen[what] ?? 0) + 1;
      }
      report('N coach gone at the first save', seen);
    });

    it('O. how long the open check-in takes after three years of answers', async () => {
      const maya = await client();
      const own = Q(10, 'words').map((q) => ({ ...q, text: 'How was the training this week, all in all?' }));
      for (const [what, words, count] of [['short answers', 40, 21], ['ten answers of 1,000 letters a day', 1000, 50]] as const) {
        await prisma.checkIn.deleteMany({ where: { user_id: maya } });
        await prisma.coachMessage.deleteMany({ where: { client_id: maya } });
        await prisma.checkIn.createMany({
          data: Array.from({ length: 1095 }, (_, i) => ({
            user_id: maya,
            coach_id: kim,
            soreness: 0,
            date: new Date(`${day(-i - 1)}T00:00:00Z`),
            answers: { asks: [{ id: randomUUID(), piece: 'p', at: new Date().toISOString(), own: own.map((q) => ({ ...q, value: `${randomUUID()} `.repeat(28).slice(0, words) })) }] },
          })),
        });
        const ids: string[] = [];
        for (let i = 0; i < count; i++) ids.push(await asks(maya, { own }, { ago: 1 + i }));
        const time = async (run: () => Promise<unknown>) => {
          const from = Date.now();
          for (let i = 0; i < 5; i++) await run();
          return Math.round((Date.now() - from) / 5);
        };
        const getOpen = await time(() => open(maya));
        const getOne = await time(() => open(maya, ids[0]));
        let n = 0;
        const post = await time(() => saved(maya, day(), ids[n++], [['s0', 'x']]));
        report(`O ${what}, ${count} check-ins in 7 days [open, one, save] ms`, [getOpen, getOne, post]);
      }
    });
  });
});
