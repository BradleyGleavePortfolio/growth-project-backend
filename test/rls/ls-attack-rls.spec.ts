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

    it('A. two halves of one check-in, sent for two days at the same moment: both halves stand, on one day', async () => {
      const seen = new Set<string>();
      for (let i = 0; i < 12; i++) {
        const maya = await client();
        const id = await asks(maya);
        const got = await Promise.all([
          save(maya, day(), id, [['q1', 'Stairs']]),
          save(maya, day(-1), id, [['q2', 4]]),
        ]);
        expect(got.map((r) => r.status)).toEqual([201, 201]);
        const now = await held(maya, id);
        expect(now.map(([, values]) => values)).toEqual([['Stairs', 4]]);
        seen.add(now[0][0] === day() ? 'today' : 'yesterday');
      }
      report('A held by', [...seen]);
    });

    it('B. a storm: three check-ins, thirty questions, three days, daily saves and the tick, all at once', async () => {
      for (let round = 0; round < 3; round++) {
        const maya = await client();
        const ids = [
          await asks(maya, { own: Q(10) }),
          await asks(maya, { own: Q(10) }, { piece: 'p2' }),
          await asks(maya, { own: Q(10) }, { piece: 'p3' }),
        ];
        const first = await saved(maya, day(), null, [], { mood: 1 });
        const sends = ids.flatMap((id, k) =>
          Q(10).map((q, i) => save(maya, day(-((i + k) % 3)), id, [[q.id, (i % 5) + 1]])),
        );
        const daily = [0, -1, -2].map((n) => save(maya, day(n), null, [], { energy: 3 }));
        const ticks = [0, 1, 2].map(() => call(kim, 'POST', `/coach/clients/${maya}/check-ins/${first.id}/reviewed`));
        const all = await Promise.all([...sends, ...daily, ...ticks]);
        report('B storm', tally(all));
        expect(all.filter((r) => r.status >= 300)).toEqual([]);
        for (const id of ids) {
          const now = await held(maya, id);
          expect(now).toHaveLength(1);
          expect(now[0][1]).toEqual([1, 2, 3, 4, 5, 1, 2, 3, 4, 5]);
        }
        const rows = await prisma.checkIn.findMany({ where: { user_id: maya } });
        expect(rows.map((r) => r.energy)).toEqual([3, 3, 3]);
        expect(rows.find((r) => r.id === first.id)?.mood).toBe(1);
      }
    });

    it('C. the table can hold any card: never a 500, and what GET gives, POST takes', async () => {
      const maya = await client();
      const raw: Array<[string, unknown]> = [
        ['null', null],
        ['a text', 'x'],
        ['true', true],
        ['own with nothing in it', { own: [null, 5, 'x', [], {}, { id: 1, kind: 'words', text: 'T' }] }],
        ['an id of 65', { own: [{ id: 'b'.repeat(65), kind: 'words', text: 'T' }] }],
        ['one id, two kinds', { own: [{ id: 'a', kind: 'words', text: 'T' }, { id: 'a', kind: 'scale', text: 'U' }] }],
        ['a text of 30,000', { own: [{ id: 'a', kind: 'words', text: 'T'.repeat(30_000) }] }],
        ['ids that need care', { own: ["'; --", '"}', '%_', 'é😀', 'hasOwnProperty'].map((id) => ({ id, kind: 'words', text: 'T' })) }],
        ['ask a text', { ask: 'mood' }],
        ['ask an object', { ask: { mood: true } }],
        ['ask nothing', { ask: [], own: [] }],
        ['a kind of the language', { own: [{ id: 'a', kind: 'constructor', text: 'T' }] }],
      ];
      for (const [what, snapshot] of raw) {
        const { id } = await prisma.coachMessage.create({
          data: { coach_id: kim, client_id: maya, sender_id: kim },
        });
        await prisma.$executeRaw`INSERT INTO "coach_message_cards" ("id","message_id","card_type","ref_id","snapshot")
          VALUES (${randomUUID()}, ${id}, 'check_in', 'p', ${JSON.stringify(snapshot)}::jsonb)`;
        const { status, json } = await call(maya, 'GET', `/check-ins/ask?message=${id}`);
        expect([what, status]).toEqual([what, 200]);
        const own = json.ask.own.map((q: any) => [q.id, q.kind === 'scale' ? 2 : 'Fine']);
        const got = await save(maya, day(), id, own);
        const now = await open(maya, id);
        report(`C ${what}`, [json.ask.ask, own.length, got.status, now.own.map((q: any) => q.value)]);
        expect([what, got.status, now.date]).toEqual([what, 201, day()]);
        expect(now.own.every((q: any) => q.value !== null)).toBe(true);
      }
      expect(await open(maya)).toBeNull();
    });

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
        expect((await call(who, 'GET', `/check-ins/ask?message=${id}`)).status).toBe(403);
        expect((await save(who, day(), id)).status).toBe(403);
      }
      const none = await fetch(`${base}/check-ins/ask?message=${id}`);
      expect(none.status).toBe(401);
      // The odd list in the list has no question to name.
      const odd = await call(maya, 'POST', '/check-ins', { date: day(), mood: 5, ask: { id, own: [[]] } });
      report('D a list in the list', [odd.status, odd.json]);
      expect(odd.status).toBe(400);
      expect(await days(maya)).toEqual({});
    });

    it('E. the row layer: no login, another client, a team coach, the earlier coach; reading and writing', async () => {
      const maya = await client();
      const ben = await client('Ben Ito');
      const sam = await person('Sam Team', 'coach', kim);
      const row = await saved(maya, day(), await asks(maya), [['q1', 'The pier']]);
      const forged = JSON.stringify({ asks: [] });
      const as = (dbRole: string, who: string | null, role: string) =>
        prisma
          .$transaction(async (tx: Prisma.TransactionClient) => {
            await tx.$executeRawUnsafe(`SET LOCAL ROLE ${dbRole}`);
            if (who) {
              await tx.$executeRaw`SELECT set_config('app.current_user_id', ${who}, true)`;
              await tx.$executeRaw`SELECT set_config('app.current_user_role', ${role}, true)`;
            }
            const read = await tx.$queryRaw<unknown[]>`SELECT "answers" FROM "CheckIn" WHERE "id" = ${row.id}`;
            await tx.$executeRawUnsafe('SAVEPOINT w');
            const wrote = await tx.$executeRaw`UPDATE "CheckIn" SET "answers" = ${forged}::jsonb WHERE "id" = ${row.id}`
              .catch(() => 'refused' as const);
            throw new Error(JSON.stringify([read.length, wrote]));
          })
          .catch((e: Error) => (/^\[/.test(e.message) ? JSON.parse(e.message) : ['refused', e.message.slice(0, 160).replace(/\s+/g, ' ')]));
      const seen = {
        'no login': await as('authenticated', null, ''),
        anon: await as('anon', null, ''),
        ben: await as('authenticated', ben, 'student'),
        sam: await as('authenticated', sam, 'coach'),
        lee: await as('authenticated', lee, 'coach'),
        kim: await as('authenticated', kim, 'coach'),
        maya: await as('authenticated', maya, 'student'),
      };
      report('E row layer [read, wrote]', seen);
      await move(maya, lee);
      const after = { kim: await as('authenticated', kim, 'coach'), lee: await as('authenticated', lee, 'coach') };
      report('E after the move', after);
      for (const none of [seen['no login'], seen.ben, seen.sam, seen.lee, after.kim]) {
        expect(none[0]).toBe(0);
        expect([0, 'refused']).toContain(none[1]);
      }
      expect([0, 'refused']).toContain(seen.anon[0]);
      expect([seen.kim[0], seen.maya[0], after.lee[0]]).toEqual([1, 1, 1]);
    });

    it('F. the message goes after the answer: the answer stays with both, and can not be changed by its id', async () => {
      const maya = await client();
      const id = await asks(maya);
      await saved(maya, day(), id, [['q1', 'The pier']], { mood: 2 });
      await prisma.coachMessageCard.deleteMany({ where: { message_id: id } });
      await prisma.coachMessage.update({ where: { id }, data: { deleted_at: new Date(), body: null } });
      expect([await open(maya), await open(maya, id)]).toEqual([null, [404, 'Check-in not found']]);
      const got = await save(maya, day(), id, [['q1', 'Else']], { mood: 5 });
      expect([got.status, got.json.code]).toEqual([400, 'CHECK_IN_ASK_UNKNOWN']);
      const row = (await days(maya))[day()];
      expect([row.mood, values(row)]).toEqual([2, { [id]: ['The pier', null] }]);
      const { json: file } = await call(kim, 'GET', `/coach/clients/${maya}/check-ins`);
      expect(values(file[0])).toEqual({ [id]: ['The pier', null] });
      // A daily save beside it leaves the answers and the tick.
      expect(await mark(kim, maya, row.id)).toBe(200);
      const next = await saved(maya, day(), null, [], { mood: 4 });
      expect([next.reviewed_by_coach, values(next)]).toEqual([true, { [id]: ['The pier', null] }]);
    });

    it('G. the tick: a move takes it back where the answers land and leaves it where they were', async () => {
      const maya = await client();
      const id = await asks(maya);
      const old = await saved(maya, day(-1), id, [['q2', 3]]);
      const now = await saved(maya, day(), null, [], { mood: 3 });
      expect([await mark(kim, maya, old.id), await mark(kim, maya, now.id)]).toEqual([200, 200]);
      await saved(maya, day(), id);
      const all = await days(maya);
      expect([all[day(-1)].reviewed_by_coach, all[day()].reviewed_by_coach]).toEqual([true, false]);
      expect([all[day(-1)].answers, values(all[day()])]).toEqual([null, { [id]: [null, 3] }]);
      // Refused saves leave the tick and the rest alone.
      expect(await mark(kim, maya, now.id)).toBe(200);
      expect((await save(maya, day(), id, [['q2', 9]], { mood: 1 })).status).toBe(400);
      expect((await days(maya))[day()]).toMatchObject({ reviewed_by_coach: true, mood: 3 });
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

    it('H. an account goes while its answers come in: nothing of them is left behind', async () => {
      const seen: unknown[] = [];
      for (let i = 0; i < 6; i++) {
        const maya = await client();
        const id = await asks(maya);
        const [gone, ...got] = await Promise.allSettled([
          erase(maya),
          ...[0, 1, 2].map(async (n) => {
            await new Promise((done) => setTimeout(done, i * 4 + n * 8));
            return (await save(maya, day(-n), id, [['q1', 'The lantern room']])).status;
          }),
        ]);
        seen.push([gone.status, ...got.map((g) => (g.status === 'fulfilled' ? g.value : 'lost'))]);
        expect(gone.status).toBe('fulfilled');
        expect(await prisma.checkIn.count({ where: { user_id: maya, NOT: { answers: { equals: PrismaNs.AnyNull } } } })).toBe(0);
      }
      report('H account gone while answering', seen);
    });

    it('I. the coach goes while a client answers: the answer stands or is refused, and no other answer is touched', async () => {
      const seen: unknown[] = [];
      for (let i = 0; i < 6; i++) {
        const nora = await person('Nora Coach', 'coach');
        const maya = await client('Maya Lopez', nora);
        const [id, before] = [await asks(maya, undefined, { coach: nora }), await asks(maya, undefined, { coach: nora })];
        await saved(maya, day(), before, [['q1', 'Kept']]);
        const [gone, ...got] = await Promise.allSettled([
          erase(nora),
          ...[0, 1, 2].map(async (n) => {
            await new Promise((done) => setTimeout(done, i * 5 + n * 10));
            return (await save(maya, day(), id, [['q2', n + 1]])).status;
          }),
        ]);
        seen.push([gone.status, ...got.map((g) => (g.status === 'fulfilled' ? g.value : 'lost'))]);
        expect((await held(maya, before))[0]?.[1]).toEqual(['Kept', null]);
      }
      report('I coach gone while answering', seen);
    });

    it('J. the whole of a big answer goes through, to the client and to the coach', async () => {
      const maya = await client();
      const own = Q(10, 'words').map((q) => ({ ...q, text: 'Q'.repeat(200) }));
      const id = await asks(maya, { own });
      const long = '\ud83d\ude00'.repeat(500);
      await saved(maya, day(), id, own.map((q) => [q.id, long] as [string, unknown]));
      const { json } = await call(kim, 'GET', `/coach/clients/${maya}/timeline`);
      expect(json.checkIns[0].answers.asks[0].own.map((q: any) => q.value)).toEqual(Array(10).fill(long));
      report('J size of one row', JSON.stringify(json.checkIns[0]).length);
    });

    it('K. what a hand in the table could leave: how the client and the coach fare', async () => {
      const maya = await client();
      const id = await asks(maya);
      const row = await saved(maya, day(), id, [['q1', 'The pier']]);
      const got: Record<string, unknown> = {};
      for (const [what, answers] of [
        ['a list', []],
        ['a text', 'x'],
        ['asks a number', { asks: 5 }],
        ['asks with nothing in it', { asks: [null, 5, { id: 5, own: [] }] }],
        ['this one with null for an answer', { asks: [{ id, piece: 'p', at: '', own: [null] }] }],
        ['this one with a value of another kind', { asks: [{ id, piece: 'p', at: '', own: [{ id: 'q2', value: 'x' }] }] }],
      ] as Array<[string, unknown]>) {
        await prisma.$executeRaw`UPDATE "CheckIn" SET "answers" = ${JSON.stringify(answers)}::jsonb WHERE "id" = ${row.id}`;
        got[what] = [
          (await call(maya, 'GET', '/check-ins/ask')).status,
          (await call(maya, 'GET', `/check-ins/ask?message=${id}`)).status,
          (await call(maya, 'GET', '/check-ins')).status,
          (await call(kim, 'GET', `/coach/clients/${maya}/check-ins`)).status,
          (await save(maya, day(), id, [['q2', 2]])).status,
        ];
      }
      report('K [open, one, list, coach, save]', got);
    });

    it('L. the database refuses in the middle: no word of the answer in the reply or in a log line, and nothing half saved', async () => {
      const maya = await client();
      const [id, other] = [await asks(maya), await asks(maya)];
      await saved(maya, day(-1), id, [['q1', 'The first words']], { mood: 2 });
      await prisma.$executeRawUnsafe(`ALTER TABLE "CheckIn" ADD CONSTRAINT ls_no_seven CHECK ("mood" IS DISTINCT FROM 5)`);
      const secret = 'The lantern room at night';
      const errors: string[] = [];
      const err = jest.spyOn(process.stderr, 'write').mockImplementation((line) => {
        errors.push(String(line));
        return true;
      });
      const from = lines.mock.calls.length;
      const got = await save(maya, day(), id, [['q1', secret]], { mood: 5 });
      const more = await save(maya, day(), other, [['q1', secret]], { mood: 5 });
      err.mockRestore();
      const logged = [...lines.mock.calls.slice(from).map(([line]) => String(line)), ...errors].join('');
      report('L', [got.status, got.json.message, more.status, logged.length > 0, logged.includes(secret), logged.includes('hardest')]);
      expect([got.status, more.status]).toEqual([500, 500]);
      expect(JSON.stringify([got.json, more.json])).not.toContain('lantern');
      expect([logged.includes(secret), logged.includes('hardest')]).toEqual([false, false]);
      // The move was undone with it: yesterday still holds the first words.
      expect(await held(maya, id)).toEqual([[day(-1), ['The first words', null]]]);
      expect(await prisma.checkIn.count({ where: { user_id: maya } })).toBe(1);
      await prisma.$executeRawUnsafe(`ALTER TABLE "CheckIn" DROP CONSTRAINT ls_no_seven`);
    });

    it('M. seven days, to the minute, and the newest of three', async () => {
      const maya = await client();
      await asks(maya, {}, { ago: 7 * 24 + 0.05 });
      expect(await open(maya)).toBeNull();
      const edge = await asks(maya, {}, { ago: 7 * 24 - 0.05 });
      expect(await open(maya)).toMatchObject({ id: edge });
      const mid = await asks(maya, {}, { ago: 30 });
      const top = await asks(maya, {}, { ago: 2 });
      expect(await open(maya)).toMatchObject({ id: top });
      await saved(maya, day(), top);
      expect(await open(maya)).toMatchObject({ id: mid });
      // Another client of the same coach never sees any of them, by any id.
      const ben = await client('Ben Ito');
      expect(await open(ben)).toBeNull();
      for (const id of [edge, mid, top]) expect(await open(ben, id)).toEqual([404, 'Check-in not found']);
    });
  });
});
