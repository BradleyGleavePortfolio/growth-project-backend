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
import { AccountService } from '../../src/users/account.service';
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

(DB_URL ? describe : describe.skip)('LO attack, live', () => {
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
    process.env.FEATURE_ROMAN_THREE_ARC_COUNTS = 'true';
    delete process.env.FEATURE_COACH_BROADCASTS;
    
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

  const say = (name: string, what: unknown) => process.stderr.write(`LO ${name}: ${JSON.stringify(what)}\n`);
  const STEPS = { id: 'q3', kind: 'yes_no', text: 'Did you walk every day?' };
  const WAIST = { id: 'q4', kind: 'number', text: 'Your waist today' };

  it('LO1 the life of a check-in, read by everybody at every step', async () => {
    const mia = await person('Mia Coach', 'coach');
    const maya = await client('Maya Lopez', mia);
    const counters = async () => {
      const [sum, over, rings, list] = await Promise.all([
        call(mia, 'GET', '/coach/dashboard/summary'),
        call(mia, 'GET', '/coach/command-center/overview?include=home'),
        call(mia, 'GET', '/coach/home/daily-rings'),
        call(mia, 'GET', `/coach/clients/${maya}/check-ins`),
      ]);
      return {
        pending: sum.json?.stats?.pending_checkins ?? sum.json,
        overview: over.json?.home?.rings?.check_ins ?? over.json?.home ?? over.status,
        old: rings.json?.checkIns ?? rings.status,
        rows: (list.json as any[]).map((r) => [r.reviewed_by_coach, !!r.coach_reviewed_at]),
      };
    };
    const first = await asks(maya, { own: [HARDEST, SORE, STEPS] }, { coach: mia, ago: 2 });
    const row = await saved(maya, day(), first, [['q1', 'Leg day'], ['q2', 4], ['q3', false]], { mood: 4 });
    say('after first save', await counters());
    expect(await mark(mia, maya, row.id)).toBe(200);
    say('after tick', await counters());
    await saved(maya, day(), first, [['q2', 2]]);
    const after = await counters();
    say('after correction', after);
    expect(after.rows).toEqual([[false, true]]);

    // Another check-in on the same day, from another package.
    const second = await asks(maya, { ask: [], own: [WAIST] }, { coach: mia, piece: 'piece-2' });
    expect(await open(maya)).toMatchObject({ id: second, ask: [] });
    const both = await saved(maya, day(), second, [['q4', 80.5]]);
    expect(values(both)).toEqual({ [first]: ['Leg day', 2, false], [second]: [80.5] });
    expect(await prisma.checkIn.count({ where: { user_id: maya } })).toBe(1);

    // Next week the same question has other words (same id): a new message, a new day.
    const next = await asks(maya, { own: [{ ...HARDEST, text: 'What went well?' }] }, { coach: mia, ago: 0 });
    const later = await saved(maya, day(1), next, [['q1', 'Everything']]);
    expect(later.answers.asks[0].own).toEqual([{ ...HARDEST, text: 'What went well?', value: 'Everything' }]);
    const old = (await days(maya))[day()];
    expect(old.answers.asks[0].own[0]).toEqual({ ...HARDEST, value: 'Leg day' });
    const { json } = await call(mia, 'GET', `/coach/clients/${maya}/timeline`);
    const seen = (json.checkIns as any[]).map((r) => values(r));
    expect(seen).toEqual([{ [next]: ['Everything'] }, { [first]: ['Leg day', 2, false], [second]: [80.5] }]);
    // The second download of an account.
    const text = JSON.stringify(await (app.get(AccountService, { strict: false }) as any).assembleExport(maya));
    expect([text.includes('What went well?'), text.includes('Leg day')]).toEqual([true, true]);
  });

  it('LO2 a save that names no answer, sent for today, for a message answered yesterday', async () => {
    const maya = await client();
    const id = await asks(maya, undefined, { ago: 30 });
    const y = await saved(maya, day(-1), id, [['q1', 'Leg day'], ['q2', 4]], { mood: 4 });
    await mark(kim, maya, y.id);
    await saved(maya, day(), id, [], { mood: 2 });
    const now = await days(maya);
    say('own [] on a later day', { yesterday: values(now[day(-1)]) ?? null, today: values(now[day()]) ?? null, reviewed: [now[day(-1)].reviewed_by_coach, now[day()].reviewed_by_coach] });
  });

  it('LO3 a mood that comes after the tick, on a check-in that asks only the mood', async () => {
    const maya = await client();
    const id = await asks(maya, { ask: ['mood'], own: [] });
    const row = await saved(maya, day(), id);
    await mark(kim, maya, row.id);
    const again = await saved(maya, day(), id, [], { mood: 1 });
    say('mood after the tick', { reviewed: again.reviewed_by_coach, mood: again.mood });
  });

  it('LO4 the first save of a day: one with answers and one without, forty times', async () => {
    const got: number[] = [];
    for (let round = 0; round < 40; round++) {
      const maya = await client();
      const id = await asks(maya);
      const done = await Promise.all([
        save(maya, day(), id, [['q1', 'Sleep']], { energy: 2 }),
        save(maya, day(), null, [], { mood: 4 }),
      ]);
      got.push(...done.map((r) => r.status));
      const row = (await days(maya))[day()];
      expect([row.mood, row.energy, values(row)]).toEqual([4, 2, { [id]: ['Sleep', null] }]);
    }
    say('statuses', [...new Set(got)]);
    expect(new Set(got)).toEqual(new Set([201]));
  });

  it('LO5 the tick and a changed answer at one moment: the answer always stands', async () => {
    const ends: Record<string, number> = {};
    for (let round = 0; round < 25; round++) {
      const maya = await client();
      const id = await asks(maya);
      const row = await saved(maya, day(), id, [['q1', 'Old']]);
      const [m] = await Promise.all([mark(kim, maya, row.id), saved(maya, day(), id, [['q1', 'New']])]);
      expect(m).toBe(200);
      const now = (await days(maya))[day()];
      expect(values(now)).toEqual({ [id]: ['New', null] });
      ends[String(now.reviewed_by_coach)] = (ends[String(now.reviewed_by_coach)] ?? 0) + 1;
    }
    say('tick against change', ends);
  });

  it('LO6 the coach takes the message back after the answer, and the client moves on the same day', async () => {
    const maya = await client();
    const [id, other] = [await asks(maya, undefined, { ago: 3 }), await asks(maya, undefined, { ago: 4 })];
    await saved(maya, day(), id, [['q1', 'Leg day']]);
    await prisma.coachMessage.update({ where: { id }, data: { deleted_at: new Date() } });
    await prisma.coachMessageCard.deleteMany({ where: { message_id: id } });
    expect(await open(maya, id)).toEqual([404, 'Check-in not found']);
    expect((await save(maya, day(), id, [['q1', 'x']])).json.code).toBe('CHECK_IN_ASK_UNKNOWN');
    expect(values((await days(maya))[day()])).toEqual({ [id]: ['Leg day', null] });
    expect((await open(maya)).id).toBe(other);
    await move(maya, lee);
    const news = await asks(maya, { own: [SORE] }, { coach: lee });
    expect((await open(maya)).id).toBe(news);
    const row = await saved(maya, day(), news, [['q2', 3]]);
    expect(row.coach_id).toBe(kim);
    const { json } = await call(lee, 'GET', `/coach/clients/${maya}/check-ins`);
    expect(values(json[0])).toEqual({ [id]: ['Leg day', null], [news]: [3] });
    expect((await call(kim, 'GET', `/coach/clients/${maya}/check-ins`)).status).toBe(404);
    await move(maya, kim);
    expect((await open(maya)).id).toBe(other);
  });

  it('LO7 a correction days later stands on its own day and is not read yet; what the coach sees of it', async () => {
    const mia = await person('Mia Coach', 'coach');
    const maya = await client('Maya', mia);
    const id = await asks(maya, undefined, { coach: mia, ago: 5 * 24 });
    const row = await saved(maya, day(-4), id, [['q1', 'Old']]);
    await prisma.checkIn.update({ where: { id: row.id }, data: { logged_at: new Date(Date.now() - 4 * 24 * HOUR) } });
    await mark(mia, maya, row.id);
    const held = await open(maya, id);
    expect(held.date).toBe(day(-4));
    await saved(maya, held.date, id, [['q1', 'New']]);
    const now = await days(maya);
    expect(Object.keys(now)).toEqual([day(-4)]);
    expect([values(now[day(-4)]), now[day(-4)].reviewed_by_coach]).toEqual([{ [id]: ['New', null] }, false]);
    const { json } = await call(mia, 'GET', '/coach/dashboard/summary');
    say('days later', { pending: json?.stats?.pending_checkins, attention: json?.attention_needed });
  });

  it('LO8 a year of check-ins with three answered ones a day, and fifty open messages', async () => {
    const maya = await client();
    const own = Array.from({ length: 10 }, (_, i) => ({ ...SORE, id: `s${i}`, value: 3 }));
    const rows = Array.from({ length: 365 }, (_, n) => ({
      user_id: maya, coach_id: kim, date: new Date(`${day(-n - 1)}T00:00:00Z`), soreness: 0, mood: 3,
      answers: { asks: [1, 2, 3].map(() => ({ id: randomUUID(), piece: 'p', at: new Date().toISOString(), own })) },
    }));
    await prisma.checkIn.createMany({ data: rows });
    for (let i = 0; i < 55; i++) await asks(maya, { own: [SORE] }, { ago: 100 + i / 10 });
    const time = async (what: () => Promise<unknown>) => { const t = Date.now(); await what(); return Date.now() - t; };
    const gets = [await time(() => open(maya)), await time(() => open(maya)), await time(() => open(maya))];
    const { id } = await open(maya);
    const posts = [await time(() => saved(maya, day(), id, [['q2', 1]])), await time(() => saved(maya, day(), id, [['q2', 2]]))];
    say('a year', { gets, posts });
    expect(Math.max(...gets, ...posts)).toBeLessThan(2000);
  });

  it('LO9 odd dates and bodies', async () => {
    const maya = await client();
    const id = await asks(maya);
    const tries: Array<[string, object]> = [
      ['no date', { ask: { id, own: [] } }],
      ['date of words', { date: 'today', ask: { id, own: [] } }],
      ['year 0001', { date: '0001-01-01', ask: { id, own: [] } }],
      ['year 9999', { date: '9999-12-31', ask: { id, own: [] } }],
      ['week date', { date: '2026-W52-5', ask: { id, own: [] } }],
      ['no day 31', { date: '2027-02-31', ask: { id, own: [] } }],
      ['own null', { date: day(), ask: { id, own: null } }],
      ['id null', { date: day(), ask: { id: null, own: [] } }],
      ['answer null', { date: day(), ask: { id, own: [null] } }],
      ['deep value', { date: day(), ask: { id, own: [{ id: 'q1', value: { a: { b: [1, { c: 2 }] } } }] } }],
      ['ask false', { date: day(), ask: false }],
      ['ask empty text', { date: day(), ask: '' }],
      ['mood 9 beside good', { date: day(), mood: 9, ask: { id, own: [{ id: 'q2', value: 1 }] } }],
      ['zero in the note', { date: day(), notes: 'a\0b', ask: { id, own: [{ id: 'q2', value: 1 }] } }],
      ['zero in the note, no ask', { date: day(), notes: 'a\0b' }],
      ['half a pair in the note', { date: day(), notes: 'a\ud83d', ask: { id, own: [{ id: 'q2', value: 1 }] } }],
    ];
    const got: Record<string, unknown> = {};
    for (const [name, body] of tries) {
      const { status, json } = await call(maya, 'POST', '/check-ins', body);
      got[name] = [status, json.code ?? json.message ?? json.date];
    }
    say('odd', got);
    say('days left', Object.fromEntries(Object.entries(await days(maya)).map(([d, r]) => [d, values(r) ?? null])));
  });
});
