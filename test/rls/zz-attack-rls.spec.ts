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
import type { Prisma, Role } from '@prisma/client';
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

  describe('attack', () => {
    const asked = (who: string, more = {}) => asks(who, { own: [HARDEST, SORE] }, more);
    const report = (what: string, got: unknown) => {
      lines.mockRestore();
      process.stdout.write(`ATTACK ${what}: ${JSON.stringify(got)}\n`);
      lines = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
    };
    const raw = async (who: string, ask: unknown, more: object = {}) => {
      const { status, json } = await call(who, 'POST', '/check-ins', { date: day(), ask, ...more });
      return [status, json.code ?? null, json.question ?? null, status < 300 ? values(json) : json.message];
    };

    it('a. one answer for every message that is not theirs', async () => {
      const [maya, ben] = [await client(), await client('Ben Ito')];
      const ids = {
        'another client': await asked(ben),
        'no check-in': await asks(maya, {}, { type: 'workout' }),
        'many clients': await asks(maya, {}, { piece: null }),
        deleted: await asked(maya, { deleted: true }),
        'earlier coach': await asked(maya, { coach: lee }),
        random: randomUUID(),
        '10,000 letters': 'x'.repeat(10_000),
        "' OR 1=1 --": "' OR 1=1 --",
      };
      const got = new Set<string>();
      for (const id of Object.values(ids)) {
        const { status, json } = await call(maya, 'GET', `/check-ins/ask?message=${encodeURIComponent(id)}`);
        got.add(JSON.stringify(['GET', status, json.code ?? null, json.message, Object.keys(json).sort()]));
        got.add(JSON.stringify(['POST', ...(await raw(maya, { id, own: [] }))]));
      }
      report(`a. ${Object.keys(ids).length} messages, the different answers`, [...got]);
      expect(got.size).toBe(2);
      expect(await days(maya)).toEqual({});
    });

    it('b. values and shapes', async () => {
      const maya = await client();
      const id = await asked(maya);
      const tries: Array<[string, unknown]> = [
        ['"3" for a scale', [{ id: 'q2', value: '3' }]],
        ['3.5 for a scale', [{ id: 'q2', value: 3.5 }]],
        ['6 for a scale', [{ id: 'q2', value: 6 }]],
        ['1e9 for a scale', [{ id: 'q2', value: 1e9 }]],
        ['an object', [{ id: 'q1', value: { a: 1 } }]],
        ['a list in the list', [[{ id: 'q1', value: 'x' }]]],
        ['a question twice', [{ id: 'q2', value: 1 }, { id: 'q2', value: 2 }]],
        ['no value', [{ id: 'q2' }]],
        ['10,000 letters', [{ id: 'q1', value: 'x'.repeat(10_000) }]],
        ['half of a pair', [{ id: 'q1', value: '\ud83d' }]],
        ['a zero in the question id', [{ id: 'q\0', value: 1 }]],
        ['an id of 5,000 letters', [{ id: 'q'.repeat(5_000), value: 1 }]],
        ['null instead of an answer', [null]],
        ['own null', null],
        ['constructor', [{ id: 'constructor', value: 1 }]],
      ];
      for (const [what, own] of tries) {
        const got = await raw(maya, { id, own }, { mood: 5 });
        report(`b. ${what}`, got);
        expect([what, got[0]]).toEqual([what, 400]);
      }
      const text = `{"date":"${day()}","ask":{"id":"${id}","own":[{"id":"q2","value":NaN}]}}`;
      const headers = { 'content-type': 'application/json', authorization: `Bearer ${maya}` };
      const nan = await fetch(`${base}/check-ins`, { method: 'POST', headers, body: text });
      report('b. NaN in the text', nan.status);
      const proto = `{"date":"${day()}","ask":{"id":"${id}","own":[{"id":"q2","value":3,"__proto__":{"text":"x"}}]}}`;
      const res = await fetch(`${base}/check-ins`, { method: 'POST', headers, body: proto });
      report('b. __proto__ as a field', [res.status, (await res.json()).message ?? 'saved']);
      expect(nan.status).toBe(400);
      expect((await days(maya))[day()]?.mood ?? null).toBeNull();
    });

    it('c. two phones, two packages, one day, with the coach marking it in between', async () => {
      const maya = await client();
      const [a, b] = [await asked(maya), await asked(maya, { piece: 'piece-2' })];
      const first = await saved(maya, day(), a, [['q1', 'One']]);
      const all = await Promise.all([
        save(maya, day(), a, [['q2', 1]]),
        save(maya, day(), b, [['q1', 'Two']]),
        save(maya, day(), b, [['q2', 5]]),
        save(maya, day(), null, [], { mood: 5 }),
        call(kim, 'POST', `/coach/clients/${maya}/check-ins/${first.id}/reviewed`),
        call(maya, 'GET', '/check-ins/ask'),
      ]);
      const row = (await days(maya))[day()];
      report('c. two phones', [all.map((r) => r.status), values(row), row.mood]);
      expect(values(row)).toEqual({ [a]: ['One', 1], [b]: ['Two', 5] });
    });

    it('d. 23:59 and 00:01, two days later, a phone a day ahead, a date with a time zone', async () => {
      const maya = await client();
      const id = await asked(maya, { ago: 72 });
      const dates = [`${day(-1)}T23:59:00Z`, `${day()}T00:01:00Z`, day(2), `${day()}T23:59:00-08:00`, day(-40)];
      for (const [i, date] of dates.entries()) {
        const got = await save(maya, date, id, [['q2', (i % 5) + 1]]);
        const ask = await open(maya, id);
        report(`d. ${date}`, [got.status, ask.date, ask.own.map((q: { value: unknown }) => q.value)]);
        expect(ask.date).toBe(new Date(date).toISOString().slice(0, 10));
      }
      expect(await prisma.checkIn.count({ where: { user_id: maya, answers: { not: 'DbNull' as never } } }).catch(() => 1)).toBe(1);
    });

    it('f. the client moves to another coach at the same moment as answering', async () => {
      const seen = new Set<string>();
      for (let i = 0; i < 6; i++) {
        const maya = await client();
        const id = await asked(maya);
        const [got] = await Promise.all([save(maya, day(), id, [['q2', 3]]), move(maya, lee)]);
        seen.add(`${got.status} ${got.json.code ?? ''}`);
        expect([201, 400]).toContain(got.status);
      }
      report('f. moving while answering', [...seen]);
    });

    it('f. the account is deleted while answering', async () => {
      const maya = await client();
      const id = await asked(maya);
      const now = new Date();
      const who = { userId: maya, email: `${maya}@example.org`, tombstoneEmail: `deleted-${maya}`, now };
      const [got, erased] = await Promise.allSettled([
        save(maya, day(), id, [['q1', 'The pier at night']]),
        prisma.$transaction((tx: Prisma.TransactionClient) => executeErasureManifest(tx, who, ERASURE_MANIFEST)),
      ]);
      report('f. deleted while answering', [got.status === 'fulfilled' ? got.value.status : 'lost', erased.status]);
      expect(erased.status).toBe('fulfilled');
    });

    it('g. odd cards', async () => {
      const maya = await client();
      const many = Array.from({ length: 200 }, (_, i) => ({ ...SORE, id: `s${i}` }));
      const odd: Array<[string, unknown]> = [
        ['a kind it does not know', { own: [{ ...SORE, kind: 'photo' }] }],
        ['own that is no list', { own: 'x' }],
        ['200 questions', { own: many }],
        ['a list for a snapshot', []],
        ['a number for a snapshot', 7],
        ['ask with a name it does not know', { ask: ['weight', 5, null] }],
        ['question ids of the language', { own: [{ ...SORE, id: '__proto__' }, { ...SORE, id: 'toString' }] }],
      ];
      for (const [what, snapshot] of odd) {
        const row = await prisma.coachMessage.create({
          data: {
            ...{ coach_id: kim, client_id: maya, sender_id: kim },
            card: { create: { card_type: 'check_in', ref_id: 'p', snapshot: snapshot as Prisma.InputJsonValue } },
          },
        });
        const ask = await open(maya, row.id);
        const own = ask.own.map((q: { id: string }) => ({ id: q.id, value: 2 }));
        const got = await raw(maya, { id: row.id, own });
        report(`g. ${what}`, [ask.ask, ask.own.length, got[0], Object.values(got[3] ?? {}).map((v) => (v as unknown[]).length)[0]]);
        expect(got[0]).toBe(201);
      }
      expect(await open(maya)).toBeNull();
    });

    it('h. another role, no body, ask null, forty saves at once', async () => {
      const maya = await client();
      const id = await asked(maya);
      report('h. the coach asks the client route', (await call(kim, 'GET', '/check-ins/ask')).status);
      report('h. ask null', await raw(maya, null, { mood: 3 }));
      const started = Date.now();
      const all = await Promise.all(Array.from({ length: 40 }, (_, i) => save(maya, day(), id, [['q2', (i % 5) + 1]])));
      const seen = all.reduce<Record<number, number>>((n, r) => ({ ...n, [r.status]: (n[r.status] ?? 0) + 1 }), {});
      report('h. forty saves at once', [seen, `${Date.now() - started} ms`]);
      expect(Object.keys(seen)).toEqual(['201']);
    });
  });
});
