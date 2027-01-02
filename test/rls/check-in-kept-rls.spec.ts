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
import { ConsoleLogger, type INestApplication, Logger, ValidationPipe } from '@nestjs/common';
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
import { AiGatewayService } from '../../src/ai/gateway/ai-gateway.service';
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
import { EATING, ORDINARY, SELF_HARM, URGENT } from '../community/safety/crisis-text-world';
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

  /** Every line the API has written since line `from`. */
  const told = (from = 0) => lines.mock.calls.slice(from).map(([line]) => String(line));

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
    // CHECKIN-ASKS-BE c: every line of every level. Nest writes errors to the other stream, and the logger of its
    // test module drops all but them.
    lines = jest.spyOn(process.stdout, 'write').mockReturnValue(true);
    const same = (line: string | Uint8Array) => process.stdout.write(line);
    jest.spyOn(process.stderr, 'write').mockImplementation(same);
    jest.spyOn(UserThrottlerGuard.prototype, 'canActivate').mockResolvedValue(true);
    const verify = async (sub: string) => ({ sub });
    const ref = await Test.createTestingModule({ imports: [AppModule] })
      .setLogger(new ConsoleLogger())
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

  describe('6. what the coach asks', () => {
    it('the newest one of the last 7 days that is not answered, as its card asks it', async () => {
      const maya = await client();
      expect(await open(maya)).toBeNull();
      const old = await asks(maya, {}, { ago: 7 * 24 + 1 });
      expect(await open(maya)).toBeNull();
      const first = await asks(maya, {}, { ago: 6 * 24 });
      const newest = await asks(maya, { ask: ['energy'], own: [HARDEST] });
      expect(await open(maya)).toEqual({
        ...{ id: newest, piece: 'piece-1', sent_at: expect.stringMatching(/Z$/), date: null },
        ...{ ask: ['energy'], own: [{ ...HARDEST, value: null }] },
      });
      await saved(maya, day(), newest, [['q1', 'Sleep']]);
      expect(await open(maya)).toMatchObject({ id: first, ask: DAILY, own: [], date: null });
      await saved(maya, day(), first);
      expect(await open(maya)).toBeNull();

      const answered = { id: newest, own: [{ ...HARDEST, value: 'Sleep' }], date: day() };
      expect(await open(maya, newest)).toMatchObject(answered);
      expect(await open(maya, old)).toMatchObject({ id: old, date: null });
    });

    it('nothing for a client with no coach', async () => {
      const ana = await client('Ana', null);
      expect(await open(ana)).toBeNull();
    });

    it.each([
      ['the client blocked the coach', (maya: string) => block(maya, kim)],
      ['the coach blocked the client', (maya: string) => block(kim, maya)],
      ['the client blocked who wrote it', (maya: string, sam: string) => block(maya, sam)],
    ])('nothing while there is a block: %s', async (_who, blocks) => {
      const maya = await client();
      const sam = await person('Sam Team', 'coach', kim);
      const id = await asks(maya, undefined, { sender: sam });
      expect(await open(maya)).toMatchObject({ id });
      await blocks(maya, sam);
      expect([await open(maya), await open(maya, id)]).toEqual([null, [404, 'Check-in not found']]);
      const { status, json } = await save(maya, day(), id, [], { mood: 3 });
      expect([status, json.code]).toEqual([400, 'CHECK_IN_ASK_UNKNOWN']);
    });
  });

  describe('6. and 7. a message that is no check-in of a package for this client', () => {
    const NOT_THEIRS: Array<[string, (maya: string, ben: string) => Promise<string>]> = [
      ["another client's", (_maya, ben) => asks(ben)],
      ['one with the card of a workout', (maya) => asks(maya, {}, { type: 'workout' })],
      ['one to many clients', (maya) => asks(maya, {}, { piece: null })],
      ['a deleted one', (maya) => asks(maya, undefined, { deleted: true })],
      ['one of an earlier coach', (maya) => asks(maya, undefined, { coach: lee })],
      ['one without a card', async (maya) => (await message(maya)).id],
      ['an unknown one', async () => randomUUID()],
      ['no id at all', async () => ''],
      ['a text with a zero in it', async () => 'a\0b'],
    ];
    const message = (who: string) =>
      prisma.coachMessage.create({ data: { coach_id: kim, client_id: who, sender_id: kim } });

    it.each(NOT_THEIRS)('%s: one 404, one 400, and nothing is saved', async (_what, make) => {
      const [maya, ben] = [await client(), await client('Ben Ito')];
      const id = await make(maya, ben);
      expect([await open(maya), await open(maya, id)]).toEqual([null, [404, 'Check-in not found']]);
      const { status, json } = await save(maya, day(), id, [['q1', 'Sleep']], { mood: 4 });
      expect(status).toBe(400);
      expect(json).toMatchObject({ code: 'CHECK_IN_ASK_UNKNOWN', error: 'CHECK_IN_ASK_UNKNOWN' });
      expect(json.message).toBe(UNKNOWN);
      expect([await days(maya), await days(ben)]).toEqual([{}, {}]);
    });

    it('one from the coach a client had, once the client has moved between asking and answering', async () => {
      const maya = await client();
      const id = await asks(maya);
      expect(await open(maya, id)).toMatchObject({ id });
      await move(maya, lee);
      expect([await open(maya), await open(maya, id)]).toEqual([null, [404, 'Check-in not found']]);
      expect((await save(maya, day(), id)).json.message).toBe(UNKNOWN);
    });
  });

  describe('7. an answer that does not fit', () => {
    it.each([
      ['q2', '3'],
      ['q2', 6],
      ['q1', 'x'.repeat(10_000)],
      ['q1', 'a\0b'],
      ['q9', 'nobody asked'],
      ['__proto__', 'x'],
    ])('%s: %j is refused by name, and nothing else is saved', async (question, value) => {
      const maya = await client();
      const id = await asks(maya);
      await saved(maya, day(), id, [['q1', 'Sleep']], { mood: 2 });
      const good: [string, unknown] = question === 'q2' ? ['q1', 'New'] : ['q2', 5];
      const { status, json } = await save(maya, day(), id, [good, [question, value]], { mood: 5 });
      expect([status, json.code, json.error]).toEqual([
        400,
        'CHECK_IN_ANSWER_INVALID',
        'CHECK_IN_ANSWER_INVALID',
      ]);
      expect([json.message, json.question]).toEqual([MISFIT, question]);
      const row = (await days(maya))[day()];
      expect([row.mood, values(row)]).toEqual([2, { [id]: ['Sleep', null] }]);
    });

    it('a card this server does not know the like of asks what it can and never fails', async () => {
      const maya = await client();
      const many = Array.from({ length: 200 }, (_, i) => ({ ...SORE, id: `s${i}` }));
      for (const [own, count] of [
        ['no list', 0],
        [[{ ...SORE, kind: 'photo' }], 0],
        [many, 10],
      ]) {
        const id = await asks(maya, { own: own as Prisma.InputJsonValue });
        expect((await open(maya, id)).own).toHaveLength(count as number);
        await saved(maya, day(), id);
      }
    });
  });

  describe('8. to 10. where the answers stand', () => {
    it('ACCEPTANCE 1 and 2: the coach reads question and answer as they were asked', async () => {
      const maya = await client();
      const id = await asks(maya);
      const sent = { date: day(), ask: { id, own: [{ id: 'q1', value: ' Leg day ' }] } };
      const { json } = await call(maya, 'POST', '/check-ins', sent);
      const answers = {
        asks: [
          {
            ...{ id, piece: 'piece-1', at: expect.stringMatching(/^\d{4}-\d\d-\d\dT.*Z$/) },
            own: [
              { ...HARDEST, value: 'Leg day' },
              { ...SORE, value: null },
            ],
          },
        ],
      };
      expect(json.answers).toEqual(answers);
      const { json: file } = await call(kim, 'GET', `/coach/clients/${maya}/check-ins`);
      expect(file[0].answers).toEqual(answers);

      // The coach asks something else later on: what was answered stands as it was asked.
      const snapshot = { own: [{ ...HARDEST, text: 'What went well?' }] };
      await prisma.coachMessageCard.update({ where: { message_id: id }, data: { snapshot } });
      const { json: later } = await call(kim, 'GET', `/coach/clients/${maya}/check-ins`);
      expect(later[0].answers).toEqual(answers);

      // A question's words never come from the phone.
      const own = [{ id: 'q1', value: 'Leg day', text: 'Another question', kind: 'scale' }];
      expect((await call(maya, 'POST', '/check-ins', { ...sent, ask: { id, own } })).status).toBe(
        400,
      );
      expect((await days(maya))[day()].answers).toEqual(answers);
    });

    it('ACCEPTANCE 4: beside the daily answers, two check-ins on one day; a save changes what it names', async () => {
      const ben = await client('Ben Ito');
      await saved(ben, day(), null, [], { mood: 4, notes: 'Morning' });
      const [friday, other] = [await asks(ben), await asks(ben, { own: [SORE] })];
      await saved(ben, day(), friday, [['q1', 'Sleep']]);
      await saved(ben, day(), other, [['q2', 1]]);
      await saved(ben, day(), friday, [['q2', 5]], { energy: 2 });
      let row = (await days(ben))[day()];
      expect(row).toMatchObject({ mood: 4, energy: 2, notes: 'Morning' });
      expect(values(row)).toEqual({ [friday]: ['Sleep', 5], [other]: [1] });

      await saved(ben, day(), friday, [['q1', null]]);
      row = (await days(ben))[day()];
      expect(values(row)).toEqual({ [friday]: [null, 5], [other]: [1] });
      expect(await prisma.checkIn.count({ where: { user_id: ben } })).toBe(1);
    });

    it('ten saves at the same moment lose nothing, and the first of a day makes one row', async () => {
      const own = Array.from({ length: 5 }, (_, i) => ({ ...SORE, id: `s${i}` }));
      for (let round = 0; round < 4; round++) {
        const maya = await client();
        const [a, b] = [await asks(maya, { own }), await asks(maya, { own }, { piece: 'piece-2' })];
        const all = [a, b].flatMap((id) =>
          own.map((q, i) => save(maya, day(), id, [[q.id, i + 1]])),
        );
        const done = await Promise.all([...all, save(maya, day(), null, [], { mood: 4 })]);
        expect(done.map((r) => r.status)).toEqual(Array(11).fill(201));
        const rows = await prisma.checkIn.findMany({ where: { user_id: maya } });
        expect(rows).toHaveLength(1);
        expect(rows[0].mood).toBe(4);
        expect(values((await days(maya))[day()])).toEqual({
          [a]: [1, 2, 3, 4, 5],
          [b]: [1, 2, 3, 4, 5],
        });
      }
    });

    it('9. ACCEPTANCE 5: a check-in that asks nothing of its own, saved with mood and sleep, is answered', async () => {
      const maya = await client();
      const [plain, left] = [await asks(maya, {}), await asks(maya)];
      await saved(maya, day(), plain, [], { mood: 4, sleep_hours: 7 });
      await saved(maya, day(), left);
      expect(values((await days(maya))[day()])).toEqual({ [plain]: [], [left]: [null, null] });
      expect(await open(maya)).toBeNull();
    });

    it('10. answered two days late, by a phone a day ahead, and changed after midnight: held by one day', async () => {
      const maya = await client();
      const [id, other] = [await asks(maya, undefined, { ago: 48 }), await asks(maya)];
      await saved(maya, day(), id, [['q1', 'Sleep']], { mood: 3 });
      await saved(maya, day(), other, [['q2', 2]]);
      expect(await open(maya, id)).toMatchObject({ date: day() });

      await saved(maya, day(1), id, [['q2', 4]], { mood: 5 });
      const now = await days(maya);
      expect(values(now[day()])).toEqual({ [other]: [null, 2] });
      expect(values(now[day(1)])).toEqual({ [id]: ['Sleep', 4] });
      expect([now[day()].mood, now[day(1)].mood]).toEqual([3, 5]);
      expect(await open(maya, id)).toMatchObject({
        date: day(1),
        own: [{ value: 'Sleep' }, { value: 4 }],
      });

      // The last one of a day leaves none behind.
      await saved(maya, day(1), other, [['q2', 2]]);
      expect((await days(maya))[day()].answers).toBeNull();
    });

    it('10. sent for two days at the same moment, one day holds it', async () => {
      for (let round = 0; round < 4; round++) {
        const maya = await client();
        const id = await asks(maya);
        const both = [day(), day(-1)].map((d, i) => save(maya, d, id, [['q2', i + 1]]));
        expect((await Promise.all(both)).map((r) => r.status)).toEqual([201, 201]);
        const held = Object.values(await days(maya)).filter((row) => row.answers);
        expect(held).toHaveLength(1);
      }
    });
  });

  it("11. ACCEPTANCE 3: a new or changed answer takes the coach's tick back, any other save leaves it", async () => {
    const maya = await client();
    const [id, second] = [await asks(maya), await asks(maya)];
    const row = await saved(maya, day(), id, [['q1', 'Sleep']], { mood: 3 });
    const tick = async () => (await days(maya))[day()];
    const again = async () => {
      expect(await mark(kim, maya, row.id)).toBe(200);
      return (await tick()).coach_reviewed_at;
    };
    const at = await again();
    await saved(maya, day(), id, [['q1', 'Sleep']], { mood: 4 });
    await saved(maya, day(), id);
    await saved(maya, day(), null, [], { mood: 5 });
    expect(await tick()).toMatchObject({ reviewed_by_coach: true, coach_reviewed_at: at, mood: 5 });

    await saved(maya, day(), id, [['q1', 'Stairs']]);
    expect(await tick()).toMatchObject({ reviewed_by_coach: false, coach_reviewed_at: at });
    await again();
    await saved(maya, day(), id, [['q1', null]]);
    expect((await tick()).reviewed_by_coach).toBe(false);
    await again();
    await saved(maya, day(), second);
    expect((await tick()).reviewed_by_coach).toBe(false);
  });

  it('12. pin: the daily check-in without ask is what it was', async () => {
    const maya = await client();
    for (const n of [-2, -1]) await saved(maya, day(n), null, [], { mood: 3 });
    const row = await saved(maya, day(), null, [], { mood: 4, notes: 'Good' });
    expect(row).toMatchObject({ mood: 4, notes: 'Good', soreness: null, coach_id: kim });
    expect(row.streak).toEqual({ days: 3, milestone: 3 });
    expect(await mark(kim, maya, row.id)).toBe(200);
    const next = await saved(maya, day(), null, [], { energy: 5 });
    expect(next).toMatchObject({ id: row.id, mood: 4, energy: 5, reviewed_by_coach: true });
  });

  it('12. a save with answers counts for the streak like any other', async () => {
    const maya = await client();
    for (const n of [-2, -1]) await saved(maya, day(n), null, [], { mood: 3 });
    const row = await saved(maya, day(), await asks(maya), [['q2', 3]]);
    expect(row.streak).toEqual({ days: 3, milestone: 3 });
  });

  describe('13. to 15. who gets them', () => {
    const NOTE = 'A steady week';
    const ANSWER = 'Climbing the lighthouse';
    const QUESTION = 'Which staircase was the worst?';
    const own = [{ ...HARDEST, text: QUESTION }];
    let [maya, checkIn] = ['', ''];
    beforeEach(async () => {
      maya = await client();
      const daily = { notes: NOTE, mood: 4 };
      checkIn = (await saved(maya, day(), await asks(maya, { own }), [['q1', ANSWER]], daily)).id;
    });
    /** Of a text: whether the check-in is in it (its note), and whether question and answer are. */
    const holds = (text: string) => [NOTE, QUESTION, ANSWER].map((word) => text.includes(word));
    const ALL = [true, true, true];
    const NONE = [false, false, false];
    const reads = async (who: string) => {
      const paths = [`/coach/clients/${maya}/check-ins`, `/coach/clients/${maya}/timeline`];
      const got = await Promise.all(paths.map((path) => call(who, 'GET', path)));
      return got.map(({ status, json }) => [status, holds(JSON.stringify(json))]);
    };

    it('13. ACCEPTANCE 7: whoever reads the check-in reads them, nobody else', async () => {
      const sam = await person('Sam Team', 'coach', kim);
      const owner = await person('Olive Owner', 'owner');
      await prisma.teamSubCoachAssignment.create({
        data: { head_coach_id: kim, sub_coach_id: sam },
      });
      await prisma.subCoachAssignment.create({
        data: { head_coach_id: kim, sub_coach_id: sam, client_id: maya },
      });
      const [none404, all] = [
        [404, NONE],
        [200, ALL],
      ];
      expect(await reads(kim)).toEqual([all, all]);
      expect(await reads(sam)).toEqual([none404, all]);
      expect(await reads(owner)).toEqual([none404, all]);
      expect(await reads(lee)).toEqual([none404, [200, NONE]]);
      const ben = await client('Ben Ito');
      expect((await call(ben, 'GET', `/check-ins/${checkIn}`)).status).toBe(404);
      const mine = await call(maya, 'GET', `/check-ins/${checkIn}`);
      expect(holds(JSON.stringify(mine.json))).toEqual(ALL);

      // Sharing off, and on again.
      const off = jest.spyOn(ConsentService.prototype, 'coachCanAccess').mockResolvedValue(false);
      expect(await reads(kim)).toEqual([
        [200, NONE],
        [200, NONE],
      ]);
      off.mockRestore();
      expect(await reads(kim)).toEqual([all, all]);

      // The client moves: the new coach reads what stands, as every check-in; the earlier one nothing.
      await move(maya, lee);
      expect(await reads(kim)).toEqual([none404, [200, NONE]]);
      expect(await reads(lee)).toEqual([all, all]);
      await move(maya, null);
      expect(await reads(lee)).toEqual([none404, [200, NONE]]);
    });

    it('13. at the row layer: the client and the coach of now read the column, no one else', async () => {
      const ben = await client('Ben Ito');
      const as = (who: string, role: string) =>
        prisma.$transaction(async (tx: Prisma.TransactionClient) => {
          await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
          await tx.$executeRaw`SELECT set_config('app.current_user_id', ${who}, true)`;
          await tx.$executeRaw`SELECT set_config('app.current_user_role', ${role}, true)`;
          const rows = await tx.$queryRaw<Array<{ text: string }>>`
            SELECT "answers"::text AS "text" FROM "CheckIn" WHERE "id" = ${checkIn}`;
          return rows.filter((r) => r.text.includes(ANSWER)).length;
        });
      const seen = async () => ({
        ...{ maya: await as(maya, 'student'), ben: await as(ben, 'student') },
        ...{ kim: await as(kim, 'coach'), lee: await as(lee, 'coach') },
      });
      expect(await seen()).toEqual({ maya: 1, ben: 0, kim: 1, lee: 0 });
      await move(maya, lee);
      expect(await seen()).toEqual({ maya: 1, ben: 0, kim: 0, lee: 1 });
    });

    it('14. no reader that writes to a model gets a question or an answer', async () => {
      const now = new Date();
      const kinds: ['check_in'] = ['check_in'];
      const [from, to] = [-1, 1].map((n) => new Date(`${day(n)}T00:00:00Z`));
      const roman = new RomanClientContextService(
        prisma,
        new FakeSafetyIntakeSource(),
        grantAllEgress(),
      );
      const texts = {
        "Roman's facts": (await roman.buildFresh({ id: maya, role: 'student' }, now)).rendered,
        "Roman's history": await new RomanTimelineReader(prisma, grantAllEgress()).read(maya, {
          ...{ from, to, kinds, now },
        }),
        'the structured context': await app.get(ClientAIContextService).buildFresh(maya),
        'the coach tools': await new ClientContextService(prisma).build(maya),
        'the draft of a reply': await app
          .get(PrivateContextService, { strict: false })
          .loadCheckInDraft({ id: kim, role: 'coach' }, maya, checkIn),
      };
      for (const [name, text] of Object.entries(texts))
        expect([name, holds(JSON.stringify(text))]).toEqual([name, [true, false, false]]);
      const input = { coachId: kim, clientId: maya, now };
      const workout = await new WorkoutContextService(prisma).build(input);
      expect(holds(JSON.stringify(workout))).toEqual(NONE);
    });

    /** Every table of the database that holds `word` anywhere. */
    const tablesWith = async (word: string) => {
      const tables = await prisma.$queryRaw<Array<{ name: string }>>`
        SELECT c.relname AS "name" FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1`;
      const found: string[] = [];
      for (const { name } of tables) {
        const sql = `SELECT count(*)::int AS "n" FROM "${name}" t WHERE to_jsonb(t)::text LIKE $1`;
        const [{ n }] = await prisma.$queryRawUnsafe<Array<{ n: number }>>(sql, `%${word}%`);
        if (n > 0) found.push(name);
      }
      return found;
    };

    it('14. an answer stands in the check-in alone: no alert, no audit, no log line, no refusal', async () => {
      const refused = await save(maya, day(), await asks(maya, { own }), [['q1', `${ANSWER}\0`]]);
      expect(refused.status).toBe(400);
      expect(holds(JSON.stringify(refused.json))).toEqual(NONE);
      await mark(kim, maya, checkIn);
      expect(await tablesWith(ANSWER)).toEqual(['CheckIn']);
      expect(await tablesWith(QUESTION)).toEqual(['CheckIn', 'coach_message_cards']);
      const logged = told().join('');
      expect(logged).toContain('/check-ins');
      expect(holds(logged)).toEqual(NONE);
    });

    it("15. ACCEPTANCE 6: they are in the client's export, and leave with the account, not with the coach", async () => {
      const exporter = app.get(DataExportService);
      const download = async (who: string) =>
        (await exporter['_buildArchive'](who, randomUUID())).buffer.toString('utf8');
      expect(holds(await download(maya))).toEqual(ALL);
      expect(holds(await download(kim))).toEqual(NONE);

      const erase = (userId: string) =>
        prisma.$transaction((tx: Prisma.TransactionClient) => {
          const tombstoneEmail = `deleted-${userId}`;
          const who = { userId, email: `${userId}@example.org`, tombstoneEmail, now: new Date() };
          return executeErasureManifest(tx, who, ERASURE_MANIFEST);
        });
      const nora = await person('Nora Coach', 'coach');
      const zoe = await client('Zoe', nora);
      const asked = await asks(zoe, { own }, { coach: nora });
      await saved(zoe, day(), asked, [['q1', 'The harbour wall']]);
      await erase(nora);
      expect(values((await days(zoe))[day()])).toEqual({ [asked]: ['The harbour wall'] });
      await erase(zoe);
      expect(await tablesWith('The harbour wall')).toEqual([]);
    });
  });

  // CHECKIN-SAFE-BE: the coach of the client reads what needs the coach, and a save stands in nobody's way.
  // The two samples come encoded from the crisis table's world and are never quoted here.
  describe('CHECKIN-SAFE-BE', () => {
    const NOTE = 'A steady week';
    const SWIM = 'A swim in the lake';
    const own = [HARDEST, { ...HARDEST, id: 'q3', text: 'What else shall I know?' }];
    const CANNOT = 'Roman cannot write this right now. Nothing was sent.';

    /** Kim taps "Draft a reply": the answer, and every request that went on to the model's gateway. */
    const draft = async (who: string, check_in_id: string) => {
      const gateway = jest.spyOn(app.get(AiGatewayService, { strict: false }), 'invoke');
      gateway.mockResolvedValue({} as Awaited<ReturnType<AiGatewayService['invoke']>>);
      const ask = { capability: 'draft.coach_message', subject_user_id: who, message: '' };
      const { status, json } = await call(kim, 'POST', '/ai/gateway/invoke', {
        ...ask,
        check_in_id,
      });
      const went = gateway.mock.calls.map(([request]) => request);
      gateway.mockRestore();
      return { status, json, went };
    };

    it.each<[string, object, Array<[string, unknown]>, Array<[string, unknown]>]>([
      ['beside a harmless note', { notes: NOTE }, [['q1', SELF_HARM]], []],
      ['without a note', {}, [['q1', SELF_HARM]], []],
      ['with a mood alone', { mood: 2 }, [['q3', SELF_HARM]], []],
      [
        'in the second answer',
        { notes: NOTE },
        [
          ['q1', SWIM],
          ['q3', EATING],
        ],
        [],
      ],
      ['in the second check-in of the day', { notes: NOTE }, [['q1', SWIM]], [['q1', EATING]]],
    ])('1. words that need the coach, %s: no draft', async (_where, daily, first, second) => {
      const maya = await client();
      const { id } = await saved(maya, day(), await asks(maya, { own }), first, daily);
      if (second.length) await saved(maya, day(), await asks(maya, { own }), second);
      const from = told().length;
      const { status, json, went } = await draft(maya, id);
      expect([status, json.code, json.message]).toEqual([422, 'CHECK_IN_NEEDS_COACH', CANNOT]);
      expect(went).toEqual([]);
      const said = [...told(from), JSON.stringify(json)].join('');
      expect([SELF_HARM, EATING, SWIM].filter((words) => said.includes(words))).toEqual([]);
    });

    // CHECKIN-ASKS-BE, before the first card with own questions goes out (DECISION on #1421, points 1 and 4).
    it('ASKS c. the lines this file looks through hold every level', () => {
      const from = told().length;
      const log = new Logger('a check of the check');
      const levels = ['verbose', 'debug', 'log', 'warn', 'error', 'fatal'] as const;
      levels.forEach((level) => log[level](`at the level ${level}`));
      const said = told(from).join('\n');
      expect(levels.filter((level) => !said.includes(`at the level ${level}`))).toEqual([]);
    });

    // A medicine and its red flag, and one sentence cut in two: alone each half is harmless.
    const [MEDICINE, FLAG] = URGENT.split(' and ');
    const words = SELF_HARM.split(' ');
    const [HALF, REST] = [words.slice(0, 5).join(' '), words.slice(5).join(' ')];

    it.each<[string, object, Array<[string, unknown]>, Array<[string, unknown]>]>([
      [
        'two answers',
        {},
        [
          ['q1', MEDICINE],
          ['q3', FLAG],
        ],
        [],
      ],
      [
        'two answers, the flag first',
        { notes: NOTE },
        [
          ['q1', FLAG],
          ['q3', MEDICINE],
        ],
        [],
      ],
      ['the note and an answer', { notes: MEDICINE }, [['q3', FLAG]], []],
      ['an answer and the note', { notes: FLAG }, [['q1', MEDICINE]], []],
      ['two check-ins of one day', { notes: NOTE }, [['q1', MEDICINE]], [['q1', FLAG]]],
      [
        'two answers behind a No that belongs to neither',
        { notes: 'No' },
        [
          ['q1', MEDICINE],
          ['q3', FLAG],
        ],
        [],
      ],
      [
        'two answers in the middle of a sentence',
        {},
        [
          ['q1', HALF],
          ['q3', REST],
        ],
        [],
      ],
    ])('ASKS a. a sign split over %s is read as one text', async (_where, daily, first, second) => {
      const maya = await client();
      const { id } = await saved(maya, day(), await asks(maya, { own }), first, daily);
      if (second.length) await saved(maya, day(), await asks(maya, { own }), second);
      const from = told().length;
      const { status, json, went } = await draft(maya, id);
      expect([status, json.code, json.message, went]).toEqual([
        ...[422, 'CHECK_IN_NEEDS_COACH', CANNOT],
        [],
      ]);
      const said = [...told(from), JSON.stringify(json)].join('');
      expect([MEDICINE, FLAG, HALF, REST].filter((part) => said.includes(part))).toEqual([]);
    });

    it.each([MEDICINE, FLAG, HALF, REST].map((part, i) => [i + 1, part]))(
      'ASKS a. pin: half %i by itself, beside ordinary words, gets its draft',
      async (_n, part) => {
        const maya = await client();
        const answers: Array<[string, unknown]> = [
          ['q1', part],
          ['q3', ORDINARY],
        ];
        const id = await asks(maya, { own });
        const row = await saved(maya, day(), id, answers, { notes: NOTE });
        const { status, went } = await draft(maya, row.id);
        expect([status, went.length]).toEqual([201, 1]);
      },
    );

    /** The drafts for `who` that Kim still sees waiting. */
    const waiting = async (who: string) => {
      const { json } = await call(kim, 'GET', `/ai/gateway/drafts?clientId=${who}`);
      return (json as Array<{ id: string }>).map((d) => d.id);
    };
    const send = (id: string) =>
      call(kim, 'PATCH', `/ai/gateway/drafts/${id}`, { decision: 'approved' });
    /** Kim taps, and the draft waits as the gateway keeps it: with what the server says it was written from. */
    const written = async (who: string, checkIn: string) => {
      const { went } = await draft(who, checkIn);
      const made = await prisma.aiActionDraft.create({
        data: {
          ...{ capability: 'draft.coach_message', status: 'pending', rationale: 'A reply' },
          ...{ requester_id: kim, tenant_coach_id: kim, subject_user_id: who },
          ...{ payload: { clientId: who, body: 'Well done' }, redacted_inputs: {} },
          provenance: [...went[0].provenance!, { source: 'roman_message_text', count: 1 }].map(
            (entry) => ({ ...entry }),
          ),
          expires_at: new Date(Date.now() + 24 * HOUR),
        },
      });
      return made.id;
    };

    it.each<[string, Array<[string, unknown]>, (who: string, id: string) => Promise<unknown>]>([
      ['gives one', [], (who, id) => saved(who, day(), id, [['q1', SWIM]])],
      ['changes one', [['q1', SWIM]], (who, id) => saved(who, day(), id, [['q1', ORDINARY]])],
      ['changes a 3 to a 4', [['q2', 3]], (who, id) => saved(who, day(), id, [['q2', 4]])],
      ['takes one back', [['q1', SWIM]], (who, id) => saved(who, day(), id, [['q1', null]])],
      [
        'answers a second check-in of the day',
        [['q1', SWIM]],
        async (who) => saved(who, day(), await asks(who, { own }), [['q1', ORDINARY]]),
      ],
    ])(
      'ASKS b. the client %s: the draft from before leaves the list and cannot be sent, a new one can',
      async (_what, before, change) => {
        const maya = await client();
        const id = await asks(maya, { own: [...own, SORE] });
        const row = before.length
          ? await saved(maya, day(), id, before, { notes: NOTE })
          : await saved(maya, day(), null, [], { notes: NOTE });
        const old = await written(maya, row.id);
        expect(await waiting(maya)).toEqual([old]);
        await change(maya, id);
        expect(await waiting(maya)).toEqual([]);
        const answer = await send(old);
        expect([answer.status, answer.json.message]).toEqual([404, 'AI draft not found']);
        expect(await prisma.coachMessage.count({ where: { ai_draft_id: old } })).toBe(0);
        const fresh = await written(maya, row.id);
        expect(await waiting(maya)).toEqual([fresh]);
        expect((await send(fresh)).status).toBe(200);
      },
    );

    it('ASKS b. pin: a save that gives and changes no own answer leaves the draft where it is', async () => {
      const maya = await client();
      const first = await asks(maya, { own });
      const row = await saved(maya, day(), first, [['q1', SWIM]], { notes: NOTE });
      const made = await written(maya, row.id);
      await saved(maya, day(), first, [['q1', SWIM]]);
      // One that asks nothing of its own, and one whose questions stay empty.
      await saved(maya, day(), await asks(maya, { own: [] }), [], { notes: NOTE });
      await saved(maya, day(), await asks(maya, { own }), [['q1', null]]);
      expect(await waiting(maya)).toEqual([made]);
      expect((await send(made)).status).toBe(200);
    });

    it('1. harmless answers: the draft is asked for as if they were not there', async () => {
      const [maya, ben] = [await client(), await client()];
      const daily = { notes: NOTE, mood: 4 };
      const plain = await saved(ben, day(), null, [], daily);
      const sent = await saved(maya, day(), await asks(maya, { own }), [['q1', SWIM]], daily);
      const [bare, full] = [await draft(ben, plain.id), await draft(maya, sent.id)];
      expect([bare.status, full.status]).toEqual([201, 201]);
      const [a, b] = [bare.went[0], full.went[0]];
      expect(b.userMessage).toContain(NOTE);
      expect(b.userMessage).toBe(a.userMessage);
      // CHECKIN-ASKS-BE: the hash alone differs, it says when the answers were given.
      const source = ({ provenance }: typeof a) =>
        provenance
          ?.filter((p) => p.source === 'check_in')
          .map((p) => ({ ...p, ref: '', hash: '' }));
      expect(source(b)).toEqual(source(a));
      const all = JSON.stringify(full.went);
      expect([SWIM, ...own.map((q) => q.text)].filter((words) => all.includes(words))).toEqual([]);
    });

    it('1. nothing but harmless answers of the own questions: nothing to draft from, as today', async () => {
      const maya = await client();
      const { id } = await saved(maya, day(), await asks(maya, { own }), [['q1', SWIM]]);
      const { status, json, went } = await draft(maya, id);
      expect([status, json.code, went]).toEqual([422, 'CHECK_IN_NOTHING_TO_DRAFT', []]);
    });

    it('2. a save that answers nothing leaves the answers and the tick on their day', async () => {
      const maya = await client();
      const id = await asks(maya);
      const answers: Array<[string, unknown]> = [
        ['q1', 'Leg day'],
        ['q2', 4],
      ];
      const friday = await saved(maya, day(-1), id, answers, { mood: 3 });
      expect(await mark(kim, maya, friday.id)).toBe(200);
      const saturday = await saved(maya, day(), id, [], { mood: 5 });
      expect(saturday).toMatchObject({ mood: 5, answers: null });
      const now = await days(maya);
      expect(now[day(-1)]).toMatchObject({ mood: 3, reviewed_by_coach: true });
      expect(values(now[day(-1)])).toEqual({ [id]: ['Leg day', 4] });
      expect([await open(maya), (await open(maya, id)).date]).toEqual([null, day(-1)]);
    });

    const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
    /** What the deletion of an account does with the rows, in its order: its own row, then all that names it. */
    const erase = (userId: string, meanwhile: () => Promise<void> = async () => undefined) =>
      prisma.$transaction(
        async (tx: Prisma.TransactionClient) => {
          await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
          await meanwhile();
          await tx.user.update({ where: { id: userId }, data: { name: 'Deleted user' } });
          const [email, tombstoneEmail] = [`${userId}@example.org`, `deleted-${userId}`];
          const who = { userId, email, tombstoneEmail, now: new Date() };
          return executeErasureManifest(tx, who, ERASURE_MANIFEST);
        },
        { timeout: 60_000, maxWait: 20_000 },
      );

    it("3. the client's row is held for 7 seconds: the save waits and is kept", async () => {
      const maya = await client();
      const id = await asks(maya);
      let held: Promise<unknown> = Promise.resolve();
      await new Promise<void>((taken) => {
        held = prisma.$transaction(
          async (tx: Prisma.TransactionClient) => {
            await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${maya} FOR SHARE`;
            taken();
            await wait(7_000);
          },
          { timeout: 30_000 },
        );
      });
      await saved(maya, day(), id, [['q1', 'Sleep']], { mood: 4 });
      await held;
      const row = (await days(maya))[day()];
      expect([row.mood, values(row)]).toEqual([4, { [id]: ['Sleep', null] }]);
    });

    it("3. a save in the middle of the deletion of the coach's account: neither stops the other", async () => {
      const nora = await person('Nora Coach', 'coach');
      const maya = await client('Maya Lopez', nora);
      const id = await asks(maya, undefined, { coach: nora });
      let late: ReturnType<typeof save> | undefined;
      await erase(nora, async () => {
        late = save(maya, day(), id, [['q1', 'Sleep']], { mood: 4 });
        for (let waits = 0; !waits; await wait(20)) {
          [{ waits }] = await prisma.$queryRaw<Array<{ waits: number }>>`
            SELECT count(*)::int AS "waits" FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        }
      });
      const answer = await late;
      expect([answer?.status, answer?.json.code]).toEqual([400, 'CHECK_IN_ASK_UNKNOWN']);
      expect(await days(maya)).toEqual({});
    });

    it("3. sixty coaches' accounts are deleted while three clients of each save: none is stopped", async () => {
      const stopped: unknown[] = [];
      for (let i = 0; i < 60; i++) {
        const nora = await person('Nora Coach', 'coach');
        const three = await Promise.all([1, 2, 3].map(() => client('Maya Lopez', nora)));
        const ids = await Promise.all(three.map((who) => asks(who, undefined, { coach: nora })));
        const saves = three.map(async (who, n) => {
          await wait((i % 20) * 1.5 + n * 4);
          return (await save(who, day(), ids[n], [['q2', n + 1]])).status;
        });
        const [gone, ...got] = await Promise.allSettled([erase(nora), ...saves]);
        if (gone.status === 'rejected') stopped.push(String(gone.reason).slice(-200));
        const statuses = got.map((g) => (g.status === 'fulfilled' ? g.value : 'lost'));
        stopped.push(...statuses.filter((status) => status !== 201 && status !== 400));
      }
      expect(stopped).toEqual([]);
    });

    it("4. the older count of the coach's Home gives up a tick that was taken back, too", async () => {
      const nora = await person('Nora Coach', 'coach');
      for (const later of [[], [['q1', 'Stairs']]] as Array<Array<[string, unknown]>>) {
        const maya = await client('Maya Lopez', nora);
        const id = await asks(maya, undefined, { coach: nora });
        const row = await saved(maya, day(), id, [['q1', 'Sleep']]);
        expect(await mark(nora, maya, row.id)).toBe(200);
        await saved(maya, day(), id, later);
      }
      process.env.FEATURE_ROMAN_THREE_ARC_COUNTS = 'true';
      const { json } = await call(nora, 'GET', '/coach/home/daily-rings');
      delete process.env.FEATURE_ROMAN_THREE_ARC_COUNTS;
      expect(json.checkIns).toEqual({ reviewed: 1, submitted: 2 });
    });
  });

  it('16. the migration adds one empty column, twice without harm, and its way back drops it alone', async () => {
    const root = join(__dirname, '..', '..', 'prisma', 'migrations');
    const dir = readdirSync(root).find((name) => name.endsWith('_check_in_answers'));
    const run = async (file: string) => {
      const sql = readFileSync(join(root, String(dir), file), 'utf8').replace(/^--.*$/gm, '');
      for (const s of sql.split(/;\s*$/m).map((x) => x.trim()))
        if (s && !/^(BEGIN|COMMIT|SET LOCAL.*)$/i.test(s)) await prisma.$executeRawUnsafe(s);
    };
    const column = () => prisma.$queryRaw`
      SELECT "data_type", "is_nullable", "column_default" FROM information_schema.columns
      WHERE "table_name" = 'CheckIn' AND "column_name" = 'answers'`;
    const maya = await client();
    await saved(maya, day(), await asks(maya), [['q1', 'Sleep']], { mood: 4 });
    const stands = [{ data_type: 'jsonb', is_nullable: 'YES', column_default: null }];
    expect(await column()).toEqual(stands);

    await run('down.sql');
    expect(await column()).toEqual([]);
    const mood = prisma.$queryRaw`SELECT "mood" FROM "CheckIn" WHERE "user_id" = ${maya}`;
    expect(await mood).toEqual([{ mood: 4 }]);
    await run('migration.sql');
    await run('migration.sql');
    expect(await column()).toEqual(stands);
    expect((await days(maya))[day()]).toMatchObject({ mood: 4, answers: null });
  });
});
