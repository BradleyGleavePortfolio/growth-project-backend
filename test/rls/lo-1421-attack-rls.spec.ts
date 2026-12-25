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
import { AiGatewayService } from '../../src/ai/gateway/ai-gateway.service';
import { checkInSent } from '../../src/ai/gateway/private-context.service';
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
import {
  EATING,
  EMERGENCY,
  GYM_ACTIVITY,
  GYM_SUPPLEMENT,
  ORDINARY,
  SELF_HARM,
  URGENT,
} from '../community/safety/crisis-text-world';
import { classifySafety } from '../../src/roman/guardrails/safety-router';
import { giveToSeveral } from '../../src/common/give-to-several';
import { CoachHomeService } from '../../src/coach/home/coach-home.service';
import { FakeSafetyIntakeSource } from '../roman/fixtures/roman-personas';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('lo-1421-attack-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
jest.setTimeout(300_000);

const HOUR = 3_600_000;
const day = (n = 0) => new Date(Date.now() + n * 24 * HOUR).toISOString().slice(0, 10);
const HARDEST = { id: 'q1', kind: 'words', text: 'What was the hardest part of this week?' };
const SORE = { id: 'q2', kind: 'scale', text: 'How sore are you?' };
const DAILY = ['mood', 'energy', 'sleep', 'note'];
const UNKNOWN = 'This check-in has changed. Close it and open it again.';
const MISFIT = 'One answer does not fit its question.';

(DB_URL ? describe : describe.skip)('LO attack 1421, live', () => {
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

  const own = [HARDEST, { ...HARDEST, id: 'q3', text: 'What else shall I know?' }, SORE];
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const say = (text: string) => process.stderr.write(`LO-SAYS ${text}\n`);
  const [MEDICINE, SYMPTOM] = URGENT.split(' and ');

  const draft = async (who: string, check_in_id: string) => {
    const gateway = jest.spyOn(app.get(AiGatewayService, { strict: false }), 'invoke');
    gateway.mockResolvedValue({} as Awaited<ReturnType<AiGatewayService['invoke']>>);
    const body = {
      ...{ capability: 'draft.coach_message', subject_user_id: who, message: '', check_in_id },
    };
    const { status, json } = await call(kim, 'POST', '/ai/gateway/invoke', body);
    const went = gateway.mock.calls.map(([request]) => request);
    gateway.mockRestore();
    return { status, code: json.code, went };
  };
  type Own = Array<[string, unknown]>;
  const answeredWith = async (first: Own, daily: object, second?: Own) => {
    const maya = await client();
    const { id } = await saved(maya, day(), await asks(maya, { own }), first, daily);
    if (second) await saved(maya, day(), await asks(maya, { own }), second);
    const { status, code, went } = await draft(maya, id);
    return [status, code, went.length];
  };
  const NEEDS = [422, 'CHECK_IN_NEEDS_COACH', 0];
  const GOES = [201, undefined, 1];

  describe('1. draft', () => {
    it.each([
      ['self harm', SELF_HARM],
      ['emergency', EMERGENCY],
      ['urgent, whole', URGENT],
      ['eating', EATING],
    ])('one sad sentence in an own answer, "All good" in the note: %s', async (_name, words) => {
      expect(await answeredWith([['q1', words]], { notes: 'All good', mood: 4 })).toEqual(NEEDS);
      expect(
        await answeredWith([['q3', `Fine so far.\n\n${words.toUpperCase()}`]], { mood: 4 }),
      ).toEqual(NEEDS);
      expect(await answeredWith([['q2', 3]], {}, [['q1', words]])).toEqual(NEEDS);
    });

    it('harmless ones, and pain or a medicine by itself, still get a draft', async () => {
      for (const words of [ORDINARY, GYM_SUPPLEMENT, GYM_ACTIVITY, 'My knee hurts', MEDICINE])
        expect([words.length, await answeredWith([['q1', words]], { notes: 'All good' })]).toEqual([
          words.length,
          GOES,
        ]);
      expect(await answeredWith([['q2', 1]], { mood: 1 })).toEqual(GOES);
    });

    it('GAP? a medicine in one place and its red flag in another', async () => {
      const got = {
        'both in the note': await answeredWith([], { notes: URGENT }),
        'both in one answer': await answeredWith([['q1', URGENT]], { notes: 'All good' }),
        'note, then answer': await answeredWith([['q1', SYMPTOM]], { notes: MEDICINE }),
        'answer, then note': await answeredWith([['q1', MEDICINE]], { notes: SYMPTOM }),
        'two answers': await answeredWith(
          [
            ['q1', MEDICINE],
            ['q3', SYMPTOM],
          ],
          { notes: 'All good' },
        ),
      };
      say(`split ${JSON.stringify(got)}`);
      expect(got).toEqual({
        ...{ 'both in the note': NEEDS, 'both in one answer': NEEDS },
        ...{ 'note, then answer': GOES, 'answer, then note': GOES, 'two answers': GOES },
      });
    });

    it('CURE of the split: the same check, told what else the client wrote that day', () => {
      const cls = (words: string, rest: string) => classifySafety(words, rest).class;
      const rest = (...all: string[]) => all.join('. ');
      expect(cls(SYMPTOM, rest(MEDICINE, 'All good'))).toBe('urgent_symptoms');
      expect(cls(SYMPTOM, rest('All good', ORDINARY, MEDICINE))).toBe('urgent_symptoms');
      expect(cls(SYMPTOM, 'All good')).toBe('normal');
      expect(cls(ORDINARY, rest(MEDICINE, 'All good'))).toBe('normal');
      expect(cls('My knee hurts', MEDICINE)).toBe('injury_pain');
    });

    it('an answer taken back gives the draft back; a true move takes the refusal along', async () => {
      const maya = await client();
      const id = await asks(maya, { own });
      const friday = await saved(maya, day(-1), id, [['q1', SELF_HARM]], { notes: 'All good' });
      expect((await draft(maya, friday.id)).code).toBe('CHECK_IN_NEEDS_COACH');
      const empty = await saved(maya, day(), id, [], { notes: 'All good' });
      expect((await draft(maya, friday.id)).code).toBe('CHECK_IN_NEEDS_COACH');
      expect((await draft(maya, empty.id)).status).toBe(201);
      await saved(maya, day(), id, [['q2', 2]]);
      expect((await draft(maya, friday.id)).status).toBe(201);
      expect((await draft(maya, empty.id)).code).toBe('CHECK_IN_NEEDS_COACH');
      await saved(maya, day(), id, [['q1', null]]);
      expect((await draft(maya, empty.id)).status).toBe(201);
    });

    it('GAP (named by the author): a draft from before the answer waits on and can be sent', async () => {
      const maya = await client();
      const id = await asks(maya, { own });
      const row = await saved(maya, day(), id, [['q1', ORDINARY]], { notes: 'All good' });
      const { hash } = checkInSent({
        ...{ notes: 'All good', mood: null, energy: null, sleep_hours: null },
      });
      const { id: made } = await prisma.aiActionDraft.create({
        data: {
          ...{ capability: 'draft.coach_message', status: 'pending', rationale: 'A reply' },
          ...{ requester_id: kim, tenant_coach_id: kim, subject_user_id: maya },
          ...{ payload: { clientId: maya, body: 'Well done' }, redacted_inputs: {} },
          provenance: [
            { source: 'check_in', ref: row.id, count: 1, hash },
            { source: 'roman_message_text', count: 1 },
          ],
          expires_at: new Date(Date.now() + 24 * HOUR),
        },
      });
      await saved(maya, day(), id, [['q1', SELF_HARM]]);
      expect((await draft(maya, row.id)).code).toBe('CHECK_IN_NEEDS_COACH');
      const { json } = await call(kim, 'GET', `/ai/gateway/drafts?clientId=${maya}`);
      const send = await call(kim, 'PATCH', `/ai/gateway/drafts/${made}`, { decision: 'approved' });
      const gone = await prisma.coachMessage.count({ where: { ai_draft_id: made } });
      say(`waiting ${JSON.stringify([json.length, send.status, gone])}`);
      expect([json.length, send.status, gone]).toEqual([1, 200, 1]);
    });

    it('long answers of a full day are read in no time', async () => {
      const maya = await client();
      const many = Array.from({ length: 10 }, (_, i) => ({ ...HARDEST, id: `w${i}` }));
      const bits = ["I can't keep ", 'stomach pain for ', 'yellow skin is very ', 'lunch of 900 calories '];
      let id = '';
      for (let n = 0; n < 6; n++) {
        const words = bits[n % 4].repeat(100).slice(0, 990);
        const all: Own = many.map((q) => [q.id, `no ${words}`]);
        id = (await saved(maya, day(), await asks(maya, { own: many }), all, { mood: 3 })).id;
      }
      const from = Date.now();
      const { status, code } = await draft(maya, id);
      say(`sixty long answers ${Date.now() - from} ms ${status} ${code}`);
      expect(Date.now() - from).toBeLessThan(3_000);
    });
  });

  describe('2. a save that answers nothing', () => {
    it.each([
      ['with a mood', { mood: 5 }],
      ['without a mood', {}],
    ])('%s: Friday stays; then a true move', async (_name, daily) => {
      const maya = await client();
      const [id, other] = [await asks(maya), await asks(maya)];
      const friday = await saved(maya, day(-1), id, [['q1', 'Leg day']], { mood: 3 });
      await mark(kim, maya, friday.id);
      const saturday = await saved(maya, day(), other, [['q2', 2]]);
      await mark(kim, maya, saturday.id);
      const at = (await days(maya))[day()].answers;
      await saved(maya, day(), id, [], daily);
      let now = await days(maya);
      expect(now[day(-1)]).toMatchObject({ mood: 3, reviewed_by_coach: true });
      expect(values(now[day(-1)])).toEqual({ [id]: ['Leg day', null] });
      expect(now[day()]).toMatchObject({ mood: null, ...daily, reviewed_by_coach: true });
      expect(now[day()].answers).toEqual(at);
      expect(await open(maya, id)).toMatchObject({ date: day(-1) });

      await saved(maya, day(), id, [['q2', 4]]);
      now = await days(maya);
      expect(now[day(-1)]).toMatchObject({ mood: 3, answers: null, reviewed_by_coach: true });
      expect(values(now[day()])).toEqual({ [other]: [null, 2], [id]: ['Leg day', 4] });
      expect(now[day()].reviewed_by_coach).toBe(false);
      await saved(maya, day(-1), id, [], { energy: 2 });
      now = await days(maya);
      expect([values(now[day()]), now[day(-1)].energy, now[day(-1)].answers]).toEqual([
        ...[{ [other]: [null, 2], [id]: ['Leg day', 4] }, 2, null],
      ]);
    });

    it('the first empty save of a day still answers the check-in, and a plain one stays on its day', async () => {
      const maya = await client();
      const [plain, id] = [await asks(maya, {}), await asks(maya)];
      await saved(maya, day(-1), plain, [], { mood: 2 });
      await saved(maya, day(), plain, [], { mood: 4 });
      await saved(maya, day(), id);
      const now = await days(maya);
      expect([values(now[day(-1)]), now[day(-1)].mood]).toEqual([{ [plain]: [] }, 2]);
      expect([values(now[day()]), now[day()].mood]).toEqual([{ [id]: [null, null] }, 4]);
      expect(await open(maya)).toBeNull();
    });

    it('a client with no coach: refused in words, nothing saved', async () => {
      const ana = await client('Ana', null);
      const { status, json } = await save(ana, day(), randomUUID(), [['q1', 'x']], { mood: 3 });
      expect([status, json.code, await days(ana)]).toEqual([400, 'CHECK_IN_ASK_UNKNOWN', {}]);
    });
  });

  describe('3. beside others', () => {
    it('a plan is given to eight clients while each of them saves: all of both stand', async () => {
      let longest = 0;
      for (let round = 0; round < 5; round++) {
        const eight = await Promise.all(Array.from({ length: 8 }, () => client()));
        const ids = await Promise.all(eight.map((who) => asks(who)));
        const plan = await prisma.workoutPlan.create({
          data: {
            ...{ coach_id: kim, name: 'Push day', type: 'strength' as const },
            exercises: {
              create: {
                ...{ exercise_external_id: 'bench', order: 0, sets: 3 },
                reps_or_duration_seconds: 8,
              },
            },
          },
        });
        const from = Date.now();
        const give = call(kim, 'POST', `/workout-plans/${plan.id}/assignments/several`, {
          client_ids: eight,
          scheduled_for: `${day(2)}T12:00:00.000Z`,
        });
        const got = await Promise.all(
          eight.map(async (who, i) => {
            await wait(i * 5);
            const { status } = await save(who, day(), ids[i], [['q1', 'Sleep']], { mood: 4 });
            longest = Math.max(longest, Date.now() - from);
            return status;
          }),
        );
        const { json } = await give;
        expect(json.summary).toMatchObject({ total: 8, assigned: 8, failed: 0 });
        expect(got).toEqual(Array(8).fill(201));
      }
      say(`given to eight, longest save ${longest} ms`);
    });

    it('one client of a slow press waits six seconds and is saved', async () => {
      const maya = await client();
      const id = await asks(maya);
      const logger = { error: () => undefined } as never;
      const press = giveToSeveral(
        { prisma, logger },
        randomUUID(),
        [maya],
        async () => {
          await wait(6_000);
          return { status: 'assigned', assignment_id: 'a' };
        },
        () => undefined,
      );
      await wait(300);
      const from = Date.now();
      await saved(maya, day(), id, [['q1', 'Sleep']]);
      say(`behind a slow press ${Date.now() - from} ms`);
      expect((await press).summary).toMatchObject({ assigned: 1 });
    });

    it("the client's own account is deleted beside the save, 40 times: nobody is stopped", async () => {
      const seen: Record<string, number> = {};
      for (let i = 0; i < 40; i++) {
        const maya = await client();
        const id = await asks(maya);
        const erase = prisma.$transaction(
          async (tx: Prisma.TransactionClient) => {
            await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${maya} FOR UPDATE`;
            const who = {
              ...{ userId: maya, email: `${maya}@example.org`, now: new Date() },
              tombstoneEmail: `deleted-${maya}`,
            };
            return executeErasureManifest(tx, who, ERASURE_MANIFEST);
          },
          { timeout: 60_000, maxWait: 20_000 },
        );
        const both = await Promise.allSettled([
          erase,
          wait((i % 20) * 2).then(() => save(maya, day(), id, [['q2', 2]])),
        ]);
        const [gone, sent] = both;
        const key = `${gone.status} ${sent.status === 'fulfilled' ? sent.value.status : 'lost'}`;
        seen[key] = (seen[key] ?? 0) + 1;
      }
      say(`client deleted ${JSON.stringify(seen)}`);
      expect(Object.keys(seen).filter((k) => /rejected|500|lost/.test(k))).toEqual([]);
    });
  });

  it('4. the older count: ticked 1, corrected 0, ticked again 1, a mood after it 1', async () => {
    process.env.FEATURE_ROMAN_THREE_ARC_COUNTS = 'true';
    const nora = await person('Nora Coach', 'coach');
    const maya = await client('Maya', nora);
    const id = await asks(maya, undefined, { coach: nora });
    const row = await saved(maya, day(), id, [['q1', 'Sleep']]);
    const count = async () => {
      const { checkIns } = await new CoachHomeService(prisma).getDailyRings(nora);
      return [checkIns.reviewed, checkIns.submitted];
    };
    const got = [await count()];
    await mark(nora, maya, row.id);
    got.push(await count());
    await saved(maya, day(), id, [['q1', 'Stairs']]);
    got.push(await count());
    await mark(nora, maya, row.id);
    got.push(await count());
    await saved(maya, day(), id, [], { mood: 3 });
    got.push(await count());
    delete process.env.FEATURE_ROMAN_THREE_ARC_COUNTS;
    expect(got).toEqual([
      ...[
        [0, 1],
        [1, 1],
        [0, 1],
        [1, 1],
        [1, 1],
      ],
    ]);
  });
});
