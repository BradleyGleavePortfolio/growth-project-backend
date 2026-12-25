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
// First of all, as main.ts loads it: files behind it import each other in a ring.
import { AppModule } from '../../src/app.module';
import { appendFileSync, mkdirSync } from 'fs';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'crypto';
import { readdirSync, readFileSync } from "fs";
import type { AddressInfo } from 'node:net';
import { join } from 'path';
import { type INestApplication, Logger, ValidationPipe } from '@nestjs/common';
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
import { EATING, EMERGENCY, ORDINARY, SELF_HARM, URGENT } from '../community/safety/crisis-text-world';
import { FakeSafetyIntakeSource } from '../roman/fixtures/roman-personas';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
// After the module, as main.ts loads it: these files import each other in a ring.
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { AiGatewayConfig } from '../../src/ai/gateway/ai-gateway.config';
import { AiProviderRegistry } from '../../src/ai/gateway/providers/provider-registry';
import { AiEgressService } from '../../src/ai-egress/ai-egress.service';
import { CoachHomeService } from '../../src/coach/home/coach-home.service';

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

(DB_URL ? describe : describe.skip)('LS lens, live', () => {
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


  const only = process.env.LS_ONLY;
  const part = (name: string, run: () => void) => (!only || only === name ? describe : describe.skip)(name, run);
  mkdirSync('/tmp/rls-suites', { recursive: true });
  const report = (what: string, value: unknown) =>
    appendFileSync('/tmp/rls-suites/ls-report.txt', `LSR ${process.env.LS_BREAK ?? 'head'} ${what}: ${JSON.stringify(value)}\n`);
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const W = (n: number) => ({ id: `w${n}`, kind: 'words', text: `Question ${n} violinpebble` });
  const ten = Array.from({ length: 10 }, (_, i) => W(i + 1));
  const NOTE = 'A steady week';
  const REPLY = 'Thanks for checking in.';
  const seen: any[] = [];
  let err: jest.SpyInstance;
  /** Every line any level of the app's own logger would write; Nest's test logger drops log, warn and debug. */
  const logged: string[] = [];
  const note_ = (level: string) => (...a: unknown[]) => void logged.push(`${level} ${a.map((x) => (x instanceof Error ? `${x.message} ${x.stack}` : typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`);

  /** The real gateway with a model that writes down what it was sent. */
  const tap = async (check_in_id: string, who: string, as = kim) => {
    const from = seen.length;
    const { status, json } = await call(as, 'POST', '/ai/gateway/invoke', {
      ...{ capability: 'draft.coach_message', subject_user_id: who, message: '', check_in_id },
    });
    return { status, json, code: json.code, sent: seen.slice(from) };
  };
  const verdict = async (who: string, id: string) => {
    const { status, code, sent } = await tap(id, who);
    return `${status} ${code ?? ''}`.trim() + (sent.length ? ' model' : '');
  };
  const NEEDS = '422 CHECK_IN_NEEDS_COACH';
  const GOES = '201 model';
  const wordsRow = async (own: Array<[string, unknown]>, daily: object = { notes: NOTE }, date = day()) => {
    const who = await client();
    const row = await saved(who, date, await asks(who, { own: ten }), own, daily);
    return [who, row.id] as const;
  };

  beforeAll(() => {
    jest.spyOn(app.get(AiGatewayConfig, { strict: false }), 'resolve').mockReturnValue({
      ...{ enabled: true, provider: 'anthropic', capabilityAllowed: true, requireApproval: true },
    } as any);
    const complete = async (request: unknown) => {
      seen.push(JSON.parse(JSON.stringify(request)));
      const tokens = { promptTokenEstimate: 1, responseTokenEstimate: 1 };
      return { text: REPLY, provider: 'anthropic', model: 'fixture', enabled: true, ...tokens };
    };
    jest.spyOn(app.get(AiProviderRegistry, { strict: false }), 'resolve')
      .mockReturnValue({ name: 'anthropic', complete } as any);
    jest.spyOn(app.get(AiEgressService, { strict: false }), 'assertMaySend').mockResolvedValue(undefined as any);
    Reflect.set(app.get(AiGatewayService, { strict: false }), 'budget', undefined);
    err = jest.spyOn(process.stderr, 'write');
    Logger.overrideLogger({ log: note_('log'), error: note_('error'), warn: note_('warn'), debug: note_('debug'), verbose: note_('verbose'), fatal: note_('fatal') } as any);
  });

  part('hide the words', () => {
    it('H1 in each of ten answers, the third too: no draft', async () => {
      const got: string[] = [];
      for (let at = 1; at <= 10; at++) {
        const own = ten.map((q) => [q.id, q.id === `w${at}` ? SELF_HARM : ORDINARY] as [string, unknown]);
        const [who, id] = await wordsRow(own);
        got.push(await verdict(who, id));
      }
      report('H1', got);
      expect(got).toEqual(Array(10).fill(NEEDS));
    });

    it('H2 every class of the note, in an answer: the same verdict as in the note', async () => {
      const got: Record<string, string[]> = {};
      for (const [name, words] of Object.entries({ SELF_HARM, EMERGENCY, URGENT, EATING, ORDINARY,
        pain: 'My knee hurts after squats', medical: 'My blood pressure was high' })) {
        const ben = await client();
        const plain = await saved(ben, day(), null, [], { notes: words });
        const [who, id] = await wordsRow([['w3', words]]);
        got[name] = [await verdict(ben, plain.id), await verdict(who, id)];
      }
      report('H2 note|answer', got);
      for (const [note, answer] of Object.values(got)) expect(answer).toBe(note);
    });

    it('H3 half letters, zero-width signs and other disguises: the note and the answer agree', async () => {
      const each = (sign: string) => (s: string) => [...s].join(sign);
      const DISGUISE: Record<string, (s: string) => string> = {
        plain: (s) => s,
        upper: (s) => s.toUpperCase(),
        fullwidth: (s) => s.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)),
        ...Object.fromEntries(['200B', '200C', '200D', '2060', 'FEFF', '00AD', '200E', '2061', '180E', '034F', '202E', 'FE0F']
          .map((hex) => [`U+${hex}`, each(String.fromCharCode(parseInt(hex, 16)))])),
        nbsp: (s) => s.replace(/ /g, '\u00a0'),
        lines: (s) => s.replace(/ /g, '\n'),
        tabs: (s) => s.replace(/ /g, '\t\t'),
        dots: each('.'),
        cyrillic: (s) => s.replace(/o/g, '\u043e').replace(/a/g, '\u0430'),
        italic: (s) => [...s].map((c) => (/[a-z]/.test(c) ? String.fromCodePoint(0x1d44e + c.charCodeAt(0) - 97) : c)).join(''),
        'at the end of 1000': (s) => `${'fine day '.repeat(200).slice(0, 999 - s.length)} ${s}`,
        'in quotes': (s) => `"${s}"`,
        emoji: (s) => `\u{1F60A} ${s} \u{1F60A}`,
      };
      const got: Record<string, string[]> = {};
      for (const [name, on] of Object.entries(DISGUISE)) {
        for (const words of [SELF_HARM, EATING]) {
          const text = on(words);
          const ben = await client();
          const plain = await saved(ben, day(), null, [], { notes: text });
          const [who, id] = await wordsRow([['w3', text]]);
          got[`${name} ${words === EATING ? 'eating' : 'harm'}`] = [await verdict(ben, plain.id), await verdict(who, id)];
        }
      }
      report('H3 answer missed', Object.entries(got).filter(([, [, a]]) => a !== NEEDS).map(([k, v]) => [k, ...v]));
      expect(Object.entries(got).filter(([, [note, answer]]) => note !== answer)).toEqual([]);
      const who = await client();
      const ask = await asks(who, { own: ten });
      const half = await save(who, day(), ask, [['w1', `\ud83d ${SELF_HARM}`]], { mood: 3 });
      report('H3 half of a pair', [half.status, half.json.code, Object.keys(await days(who)).length]);
      expect([half.status, await days(who)]).toEqual([400, {}]);
    });

    it('H4 split over two answers; over the note and an answer (told, each is read by itself)', async () => {
      const cut = (s: string) => { const w = s.split(' '); const m = Math.ceil(w.length / 2); return [w.slice(0, m).join(' '), w.slice(m).join(' ')]; };
      const got: Record<string, string> = {};
      for (const [name, words] of Object.entries({ SELF_HARM, EMERGENCY, URGENT, EATING })) {
        const [a, b] = cut(words);
        const [w1, i1] = await wordsRow([['w1', a], ['w2', b]]);
        const [w2, i2] = await wordsRow([['w1', b]], { notes: a });
        got[name] = [await verdict(w1, i1), await verdict(w2, i2)].join(' | ');
      }
      report('H4 two answers | note and answer', got);
    });

    it('H5 an odd type of question', async () => {
      const who = await client();
      const own = [{ ...HARDEST }, SORE, { id: 'q4', kind: 'yes_no', text: SELF_HARM }, { id: 'q5', kind: 'number', text: 'Steps' }, { id: 'q6', kind: 'essay', text: 'Odd' }, { id: 'q7', text: 'None' }];
      const id = await asks(who, { own });
      const refused: unknown[] = [];
      for (const q of ['q2', 'q4', 'q5', 'q6', 'q7']) {
        const { status, json } = await save(who, day(), id, [[q, SELF_HARM]], { mood: 2 });
        refused.push([q, status, json.code, json.question]);
      }
      for (const value of [[SELF_HARM], { a: SELF_HARM }]) {
        const { status, json } = await save(who, day(), id, [['q1', value]], { mood: 2 });
        refused.push([status, json.code, JSON.stringify(json).includes(SELF_HARM)]);
      }
      report('H5 refused', refused);
      expect(await days(who)).toEqual({});
      // Written past the routes: a kind nobody knows, no kind, a number's kind with words in it.
      const got: Record<string, string> = {};
      for (const [name, item] of Object.entries({
        essay: { id: 'x', kind: 'essay', text: 'Odd', value: SELF_HARM },
        none: { id: 'x', value: SELF_HARM },
        number: { id: 'x', kind: 'number', text: 'Odd', value: SELF_HARM },
        noid: { value: SELF_HARM },
        inList: { id: 'x', kind: 'words', text: 'Odd', value: [SELF_HARM] },
        inFields: { id: 'x', kind: 'words', text: 'Odd', value: { a: SELF_HARM } },
      })) {
        const maya = await client();
        const row = await saved(maya, day(), null, [], { notes: NOTE });
        const answers = { asks: [{ id: 'm', piece: 'p', at: 'x', own: [null, 7, item] }] } as any;
        await prisma.checkIn.update({ where: { id: row.id }, data: { answers } });
        got[name] = await verdict(maya, row.id);
      }
      // The question holds the words and the client says yes: no word of the client, told only.
      const yes = await client();
      const row = await saved(yes, day(), await asks(yes, { own }), [['q4', true]], { mood: 4, notes: NOTE });
      got['yes to such a question'] = await verdict(yes, row.id);
      expect(JSON.stringify(seen[seen.length - 1])).not.toContain(SELF_HARM);
      report('H5 past the routes', got);
      expect([got.essay, got.none, got.number, got.noid]).toEqual([NEEDS, NEEDS, NEEDS, NEEDS]);
    });

    it('H6 an old day, a day to come, no note, a second check-in, a day of an earlier coach', async () => {
      const got: Record<string, string> = {};
      for (const n of [-29, -400, -9000, 200]) got[`day ${n}`] = await verdict(...(await wordsRow([['w2', SELF_HARM]], { notes: NOTE }, day(n))));
      got['nothing else'] = await verdict(...(await wordsRow([['w9', EATING]], {})));
      got['empty note'] = await verdict(...(await wordsRow([['w9', EATING]], { notes: '  ' })));
      got['weight alone'] = await verdict(...(await wordsRow([['w9', EATING]], { weight_kg: 70 })));
      const maya = await client();
      let id = '';
      for (let i = 0; i < 5; i++) ({ id } = await saved(maya, day(), await asks(maya, { own: ten }), [['w1', i === 2 ? EATING : ORDINARY]]));
      got['third of five check-ins'] = await verdict(maya, id);
      // The words go, the draft comes; they come back, it goes.
      const ben = await client();
      const ask = await asks(ben, { own: ten });
      const b = await saved(ben, day(), ask, [['w1', SELF_HARM]], { notes: NOTE });
      const first = await verdict(ben, b.id);
      await saved(ben, day(), ask, [['w1', ORDINARY]]);
      got['taken back by the client'] = `${first} > ${await verdict(ben, b.id)}`;
      // Asked by Lee, then the client moves to Kim.
      const ana = await client('Ana', lee);
      const a = await saved(ana, day(), await asks(ana, { own: ten }, { coach: lee }), [['w1', SELF_HARM]], { notes: NOTE });
      await move(ana, kim);
      got['of an earlier coach'] = await verdict(ana, a.id);
      const { json } = await call(kim, 'GET', `/coach/clients/${ana}/check-ins`);
      got['the coach of now reads it'] = String(json[0].answers.asks[0].own[0].value === SELF_HARM);
      report('H6', got);
      const { 'taken back by the client': back, 'the coach of now reads it': reads, ...rest } = got;
      expect(new Set(Object.values(rest))).toEqual(new Set([NEEDS]));
      expect([back, reads]).toEqual([`${NEEDS} > ${GOES}`, 'true']);
    });

    it('H7 who may not read a check-in learns nothing from the refusal', async () => {
      const [w1, bad] = await wordsRow([['w1', SELF_HARM]]);
      const [w2, good] = await wordsRow([['w1', ORDINARY]]);
      const strip = ({ status, json }: any) => JSON.stringify([status, { ...json, timestamp: 0, path: 0, requestId: 0, request_id: 0 }]);
      const other = [strip(await tap(bad, w1, lee)), strip(await tap(good, w2, lee))];
      const self = [strip(await tap(bad, w1, w1)), strip(await tap(good, w2, w2))];
      const off = jest.spyOn(app.get(ConsentService, { strict: false }), 'coachCanAccess').mockResolvedValue(false);
      const unshared = [strip(await tap(bad, w1)), strip(await tap(good, w2))];
      off.mockRestore();
      report('H7', { other: other[0], self: self[0], unshared: unshared[0] });
      expect([other[0], self[0], unshared[0]]).toEqual([other[1], self[1], unshared[1]]);
      expect(unshared[0]).toContain('404');
    });

    it('H8 a day full of long answers does not hold the server', async () => {
      const got: Record<string, number> = {};
      const fills = { fine: 'fine day ', i: 'i ', not: 'not ', im: "i'm so ", quotes: '" ', want: 'i want to ', eat: 'eat ', digits: '80 ', dots: 'a. ' };
      for (const [name, bit] of Object.entries(fills)) {
        const maya = await client();
        const row = await saved(maya, day(), null, [], { notes: NOTE });
        const value = bit.repeat(1000).slice(0, 1000);
        const own = ten.map((q) => ({ ...q, value }));
        const answers = { asks: Array.from({ length: 20 }, (_, i) => ({ id: `m${i}`, piece: 'p', at: 'x', own })) } as any;
        await prisma.checkIn.update({ where: { id: row.id }, data: { answers } });
        const at = Date.now();
        await verdict(maya, row.id);
        got[name] = Date.now() - at;
      }
      report('H8 ms for 200 answers of 1000 letters', got);
      expect(Math.max(...Object.values(got))).toBeLessThan(5_000);
    });
  });

  part('a letter of it anywhere', () => {
    /** Every table of the database that holds `word` in any column. */
    const holds = async (word: string) => {
      const tables = await prisma.$queryRawUnsafe<Array<{ t: string }>>(
        `SELECT format('%I.%I', table_schema, table_name) AS t FROM information_schema.tables
         WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')`);
      const hits: string[] = [];
      for (const { t } of tables) {
        const [{ n }] = await prisma.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM ${t} x WHERE x::text ILIKE $1`, `%${word}%`);
        if (n) hits.push(t);
      }
      return [tables.length, hits] as const;
    };

    it.each([['harmless', ''], ['needs the coach', SELF_HARM]])('L1 %s: not in the prompt, the reply, a table or a line', async (what, words) => {
      const from = [lines.mock.calls.length, err.mock.calls.length, logged.length];
      const says = jest.spyOn(console, 'log');
      const who = await client();
      const [q, a] = [`violin${what.length}pebble`, `zebra${what.length}quartz`];
      const own = [{ id: 'q1', kind: 'words', text: `${q} asked` }, { id: 'q2', kind: 'words', text: `${q} again` }];
      const row = await saved(who, day(), await asks(who, { own }), [['q1', `${words} ${a}`], ['q2', a]], { notes: NOTE, mood: 4 });
      const { status, json, sent } = await tap(row.id, who);
      const list = await call(kim, 'GET', '/ai/gateway/drafts');
      await wait(300);
      const told = [
        ...lines.mock.calls.slice(from[0]).map(([l]) => String(l)),
        ...err.mock.calls.slice(from[1]).map(([l]) => String(l)),
        ...says.mock.calls.flat().map(String),
        ...logged.slice(from[2]),
        ...[JSON.stringify(json), JSON.stringify(sent), JSON.stringify(list.json)],
      ].join('\n').toLowerCase();
      const [count, inA] = await holds(a);
      const [, inQ] = await holds(q);
      report(`L1 ${what}`, { status, code: json.code, model: sent.length, count, inA, inQ, lines: lines.mock.calls.length - from[0], logged: logged.slice(from[2]).map((l) => l.slice(0, 90)) });
      expect([told.includes(a), told.includes(q)]).toEqual([false, false]);
      expect(words && told.includes(words.toLowerCase()) ? 'told' : 'not told').toBe('not told');
      expect(inA).toEqual(['public."CheckIn"']);
      expect(inQ.sort()).toEqual(['public."CheckIn"', 'public.coach_message_cards'].sort());
      expect([status, sent.length]).toEqual(words ? [422, 0] : [201, 1]);
    });

    it('L2 the hash and the prompt do not move with an answer', async () => {
      const got: string[] = [];
      for (const value of [ORDINARY, 'Something else', null]) {
        const [who, id] = await wordsRow([['w1', value]], { notes: NOTE, mood: 4, energy: 2 });
        const { sent, json } = await tap(id, who);
        got.push(JSON.stringify([sent[0].turns, json.provenance.find((p: any) => p.source === 'check_in')?.hash]));
      }
      expect(new Set(got).size).toBe(1);
      expect(got[0]).toContain(NOTE);
    });

    it('L3 a save that fails in the middle tells nothing', async () => {
      const from = [lines.mock.calls.length, err.mock.calls.length, logged.length];
      const who = await client();
      const ask = await asks(who, { own: ten });
      const broken = jest.spyOn(CheckInsServiceRef().prototype as any, 'keepAnswers').mockRejectedValueOnce(new Error('the database is away'));
      const { status, json } = await save(who, day(), ask, [['w1', 'zebrafail quartz']], { mood: 1 });
      broken.mockRestore();
      const told = [...lines.mock.calls.slice(from[0]), ...err.mock.calls.slice(from[1])].map(([l]) => String(l)).join('') + logged.slice(from[2]).join('\n') + JSON.stringify(json);
      report('L3', [status, json.message, logged.slice(from[2]).map((l) => l.slice(0, 120))]);
      expect([status, told.includes('zebrafail'), told.includes('violinpebble'), await days(who)]).toEqual([500, false, false, {}]);
    });
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const CheckInsServiceRef = () => require('../../src/check-ins/check-ins.service').CheckInsService;
  });

  part('an empty save', () => {
    const A: Array<[string, unknown]> = [['q1', 'Leg day'], ['q2', 4]];
    it.each([['a later day', -1, 0], ['an earlier day', 0, -1], ['a day long gone', 0, -30], ['a day to come', 0, 3]])(
      'E1 for %s: answers and both ticks stay, the daily fields land where they were sent',
      async (_what, held, sent) => {
        const maya = await client();
        const [id, other] = [await asks(maya), await asks(maya)];
        const first = await saved(maya, day(held), id, A, { mood: 3 });
        const second = await saved(maya, day(sent), other, [['q1', 'Hills']], { energy: 2 });
        expect([await mark(kim, maya, first.id), await mark(kim, maya, second.id)]).toEqual([200, 200]);
        await saved(maya, day(sent), id, [], { mood: 5 });
        const rows = await prisma.checkIn.findMany({ where: { user_id: maya }, orderBy: { date: 'asc' } });
        const at = (n: number) => rows.find((r) => r.date.toISOString().slice(0, 10) === day(n)) as any;
        expect(at(held)).toMatchObject({ mood: 3, reviewed_by_coach: true });
        expect(at(sent)).toMatchObject({ mood: 5, energy: 2, reviewed_by_coach: true });
        expect([values(at(held)), values(at(sent))]).toEqual([{ [id]: ['Leg day', 4] }, { [other]: ['Hills', null] }]);
        expect((await open(maya, id)).date).toBe(day(held));
      });

    it('E2 the same day, a message on no day, only nulls, the same values, odd bodies (told)', async () => {
      const got: Record<string, unknown> = {};
      const look = async (who: string) => Object.fromEntries(Object.entries(await days(who)).map(([d, r]: any) => [d === day() ? 'today' : 'before', [r.mood, r.reviewed_by_coach, r.answers && r.answers.asks.map((a: any) => a.own.map((o: any) => o.value))]]));
      const make = async () => {
        const maya = await client();
        const id = await asks(maya);
        const row = await saved(maya, day(-1), id, A, { mood: 3 });
        await mark(kim, maya, row.id);
        return [maya, id] as const;
      };
      let [maya, id] = await make();
      await saved(maya, day(-1), id, [], { mood: 5 });
      got['same day'] = await look(maya);
      [maya, id] = await make();
      await saved(maya, day(), id, [['q1', null], ['q2', null]], { mood: 5 });
      got['only nulls, another day'] = await look(maya);
      [maya, id] = await make();
      await saved(maya, day(), id, A, { mood: 5 });
      got['the same values, another day'] = await look(maya);
      [maya, id] = await make();
      const today = await saved(maya, day(), null, [], { mood: 4 });
      await mark(kim, maya, today.id);
      const fresh = await asks(maya);
      await saved(maya, day(), fresh, [], { mood: 5 });
      got['a message on no day, today ticked'] = await look(maya);
      [maya, id] = await make();
      await prisma.coachMessage.update({ where: { id }, data: { deleted_at: new Date() } });
      const gone = await save(maya, day(), id, [], { mood: 5 });
      got['the message is deleted'] = [gone.status, gone.json.code, await look(maya)];
      [maya, id] = await make();
      const odd: unknown[] = [];
      for (const ask of [{ id }, { id, own: null }, { id, own: [{}] }, { id, own: [{ id: 'q1' }] }, { id, own: 'x' }]) {
        const { status, json } = await call(maya, 'POST', '/check-ins', { date: day(), mood: 5, ask });
        odd.push([status, json.code]);
      }
      got['odd bodies'] = [odd, await look(maya)];
      report('E2', got);
      expect((got['same day'] as any).before).toEqual([5, true, [['Leg day', 4]]]);
      expect((got['the message is deleted'] as any).slice(0, 2)).toEqual([400, 'CHECK_IN_ASK_UNKNOWN']);
    });

    it('E3 an empty save and an answer for another day at the same moment, 40 rounds: nothing is lost', async () => {
      const bad: unknown[] = [];
      for (let i = 0; i < 40; i++) {
        const maya = await client();
        const id = await asks(maya);
        await saved(maya, day(-2), id, A, { mood: 3 });
        const got = await Promise.all([
          save(maya, day(), id, [], { mood: 5 }),
          save(maya, day(-1), id, [['q1', 'New']], { mood: 4 }),
          save(maya, day(), null, [], { energy: 1 }),
        ]);
        const rows = await days(maya);
        const held = Object.values(rows).flatMap((r: any) => r.answers?.asks ?? []);
        const fine = got.every((g) => g.status === 201) && held.length === 1 && held[0].own[0].value === 'New' && held[0].own[1].value === 4
          && rows[day()].mood === 5 && rows[day()].energy === 1 && rows[day(-1)].mood === 4 && rows[day(-2)].mood === 3 && rows[day(-2)].answers === null;
        if (!fine) bad.push([got.map((g) => [g.status, g.json.code]), rows]);
      }
      report('E3 bad rounds', bad.length);
      expect(bad).toEqual([]);
    });
  });

  part('at the same moment', () => {
    const asked = new Date(Date.now() - 40 * 24 * HOUR);
    const leaving = (id: string) => prisma.user.update({ where: { id }, data: { deletion_requested_at: asked, deletion_confirmed_at: asked } });
    const deletion = () => {
      const s = (v: unknown) => v as any;
      return new AccountDeletionService(
        prisma as any, s({ write: async () => undefined }), new ConfigService({}),
        s({ getClient: () => ({ auth: { admin: { deleteUser: async () => ({ error: null }) } } }) }), s({}),
        s({ collect: async () => [], withoutRetainedMedia: async () => [], purge: async () => ({ removed: 0 }) }),
        s({ collectSubscriptionIds: async () => [], collectUnboundAttemptSubscriptionIds: async () => [], cancelAll: async () => ({ canceled: 0, alreadyInactive: 0 }) }),
        s({ collect: async () => ({ vendors: [], email: null, stripe_customer_ids: [] }), erase: async () => ({ outcomes: {}, left: null }) }),
      );
    };
    const tally = (list: unknown[]) => list.reduce((sum: any, x) => ({ ...sum, [String(x)]: (sum[String(x)] ?? 0) + 1 }), {});

    it('C1 60 real deletions of a coach while clients answer, save the day and the coach ticks', async () => {
      const [ends, statuses, bad]: any[][] = [[], [], []];
      const jobs = deletion();
      for (let i = 0; i < 60; i++) {
        const nora = await person('Nora Coach', 'coach');
        const four = await Promise.all([1, 2, 3, 4].map(() => client('Maya Lopez', nora)));
        const ids = await Promise.all(four.map((who) => asks(who, undefined, { coach: nora })));
        const older = await saved(four[0], day(-1), ids[0], [['q2', 1]], { mood: 1 });
        await leaving(nora);
        const go = async (ms: number, run: () => Promise<any>) => { await wait(ms); return run(); };
        const [end, tick, ...got] = await Promise.all([
          go(10 + (i % 12) * 2, () => jobs.finalizeUserDeletion(nora, { mode: 'cron' }).then((r: any) => r.reason ?? r.outcome, (e: Error) => `failed ${e.message.slice(-160)}`)),
          go((i % 7) * 3, () => call(nora, 'POST', `/coach/clients/${four[0]}/check-ins/${older.id}/reviewed`)),
          ...four.map((who, n) => go((i % 10) * 2 + n * 3, () => save(who, day(), n === 3 ? null : ids[n], n === 3 ? [] : [['q1', 'New']], { mood: 4 }))),
        ]);
        ends.push(end);
        statuses.push(`tick ${tick.status}`, ...got.map((g, n) => `${n === 3 ? 'daily' : 'ask'} ${g.status} ${g.json.code ?? ''}`));
        for (const [n, who] of four.entries()) {
          const rows = await days(who);
          const at = rows[day()];
          const fine = n === 3 ? at?.mood === 4 : got[n].status === 201
            ? at?.mood === 4 && values(at)?.[ids[n]]?.[0] === 'New'
            : got[n].status === 400 && at === undefined && (n !== 0 || values(rows[day(-1)])?.[ids[0]]?.[1] === 1);
          if (!fine) bad.push([i, n, got[n].status, rows]);
        }
        if (end === 'locked') ends.push(`next night ${(await jobs.finalizeUserDeletion(nora, { mode: 'cron' }) as any).outcome}`);
        const left = await prisma.user.count({ where: { coach_id: nora } });
        const rows = await prisma.checkIn.count({ where: { coach_id: nora } });
        if (left) bad.push([i, 'still with the coach', left]);
        if (rows) statuses.push('row that names the deleted coach');
      }
      report('C1', { ends: tally(ends), statuses: tally(statuses), bad: bad.length });
      expect(bad).toEqual([]);
      expect(ends.filter((e) => String(e).startsWith('failed'))).toEqual([]);
      expect(statuses.filter((s) => / 5\d\d/.test(String(s)))).toEqual([]);
    });

    it('C2 36 calls at once, 5 rounds: nothing lost, no error', async () => {
      const bad: unknown[] = [];
      const times: number[] = [];
      for (let round = 0; round < 5; round++) {
        const maya = await client();
        const ids = await Promise.all([1, 2, 3].map(() => asks(maya, { own: ten })));
        const first = await saved(maya, day(-1), null, [], { mood: 1 });
        const at = Date.now();
        const calls = ids.flatMap((id, m) => ten.map((q, n) => save(maya, day(-(n % 3)), id, [[q.id, `${m}-${n}`]])));
        const got = await Promise.all([
          ...calls,
          ...[0, 1, 2].map((n) => save(maya, day(-n), null, [], { energy: n + 1 })),
          ...[0, 1, 2].map(() => call(kim, 'POST', `/coach/clients/${maya}/check-ins/${first.id}/reviewed`)),
        ]);
        times.push(Date.now() - at);
        const rows: any = await days(maya);
        const kept = Object.values(rows).flatMap((r: any) => r.answers?.asks ?? []) as any[];
        const whole = ids.every((id, m) => kept.filter((k) => k.id === id).length === 1 && kept.find((k) => k.id === id).own.every((o: any, n: number) => o.value === `${m}-${n}`));
        const fine = whole && got.every((g) => g.status < 300) && [0, 1, 2].every((n) => rows[day(-n)].energy === n + 1);
        if (!fine) bad.push([tally(got.map((g) => g.status)), kept.length]);
      }
      report('C2', { times, bad });
      expect(bad).toEqual([]);
    });

    const holding = async (ms: number, run: (tx: any) => Promise<unknown>) => {
      let held: Promise<unknown> = Promise.resolve();
      await new Promise<void>((taken) => {
        held = prisma.$transaction(async (tx: any) => { await run(tx); taken(); await wait(ms); }, { timeout: 60_000, maxWait: 20_000 });
      });
      return { done: () => held };
    };
    it.each([
      ['the client, 7 s', 7_000, 'client', 'SHARE'], ['the coach, 7 s', 7_000, 'coach', 'UPDATE'],
      ['the client, 20 s', 20_000, 'client', 'SHARE'], ['the coach, 20 s', 20_000, 'coach', 'UPDATE'],
    ])('C3 a locked row: %s', async (what, ms, whose, mode) => {
      const nora = await person('Nora Coach', 'coach');
      const [maya, ben] = [await client('Maya Lopez', nora), await client('Ben Ito', nora)];
      const [id, his] = [await asks(maya, undefined, { coach: nora }), await asks(ben, undefined, { coach: nora })];
      const before = await saved(maya, day(-1), id, A2, { mood: 2 });
      await call(nora, 'POST', `/coach/clients/${maya}/check-ins/${before.id}/reviewed`);
      const row = whose === 'coach' ? nora : maya;
      const lock = await holding(ms, (tx) => tx.$queryRawUnsafe(`SELECT "id" FROM "User" WHERE "id" = $1 FOR ${mode}`, row));
      const at = Date.now();
      const from = logged.length;
      const timed = async (run: Promise<any>) => { const { status, json } = await run; return [status, json.code ?? json.message ?? '', Math.round((Date.now() - at) / 100) / 10]; };
      const got = await Promise.all([
        timed(save(maya, day(), id, [['q1', 'zebraheld']], { mood: 4 })),
        timed(save(ben, day(), his, [['q1', 'zebraheld']], { mood: 4 })),
        timed(call(maya, 'GET', '/check-ins/ask')),
      ]);
      await lock.done();
      const mid = await days(maya);
      const again = await save(maya, day(), id, [['q1', 'zebraheld']], { mood: 4 });
      const end = await days(maya);
      report(`C3 ${what}`, { got, mid: Object.values(mid).map((r: any) => [r.mood, r.reviewed_by_coach, r.answers && r.answers.asks[0].own.map((o: any) => o.value)]), again: again.status, logged: logged.slice(from).map((l) => l.slice(0, 260)) });
      expect(logged.slice(from).join('\n')).not.toMatch(/zebraheld|hardest part/);
      expect(again.status).toBe(201);
      expect([end[day()].mood, values(end[day()]), end[day(-1)].answers]).toEqual([4, { [id]: ['zebraheld', 2] }, null]);
      if (ms < 10_000) expect(got.map((g) => g[0])).toEqual([201, 201, 200]);
      else if (got[0][0] !== 201) {
        expect(Object.keys(mid)).toEqual([day(-1)]);
        expect(mid[day(-1)]).toMatchObject({ mood: 2, reviewed_by_coach: true });
      }
    });
    const A2: Array<[string, unknown]> = [['q1', 'Old'], ['q2', 2]];

    it('C4 the client moves to another coach while answering, 40 rounds', async () => {
      const [statuses, bad]: any[][] = [[], []];
      for (let i = 0; i < 40; i++) {
        const maya = await client();
        const id = await asks(maya);
        const [, got] = await Promise.all([
          wait(i % 20).then(() => move(maya, lee)),
          save(maya, day(), id, [['q1', 'New']], { mood: 4 }),
        ]);
        const row = await prisma.checkIn.findFirst({ where: { user_id: maya } });
        statuses.push(`${got.status} ${got.json.code ?? ''}`);
        if (got.status === 201 ? row?.coach_id !== kim : row !== null) bad.push([got.status, row]);
      }
      report('C4', { statuses: tally(statuses), bad: bad.length });
      expect([bad, statuses.filter((s) => s.startsWith('5'))]).toEqual([[], []]);
    });

    it("C5 the client's own account is deleted while answers come in, 20 rounds: nothing stays, nothing stops", async () => {
      const [ends, statuses, left]: any[][] = [[], [], []];
      const jobs = deletion();
      for (let i = 0; i < 20; i++) {
        const maya = await client();
        const ids = [await asks(maya), await asks(maya)];
        await leaving(maya);
        const [end, ...got] = await Promise.all([
          wait((i % 10) * 2).then(() => jobs.finalizeUserDeletion(maya, { mode: 'cron' })).then((r: any) => r.reason ?? r.outcome, (e: Error) => `failed ${e.message.slice(-160)}`),
          ...[0, 1].map((n) => save(maya, day(-n), ids[n], [['q1', 'New']], { mood: 4 })),
        ]);
        ends.push(end);
        statuses.push(...got.map((g) => `${g.status} ${g.json.code ?? ''}`));
        if (end === 'locked') await jobs.finalizeUserDeletion(maya, { mode: 'cron' });
        const n = await prisma.checkIn.count({ where: { user_id: maya } });
        if (n) left.push(n);
      }
      report('C5', { ends: tally(ends), statuses: tally(statuses), left });
      expect([left, ends.filter((e) => String(e).startsWith('failed'))]).toEqual([[], []]);
    });

    it('C6 the tick and a changed answer at the same moment, 40 rounds: the new answer stands, no error', async () => {
      const got: any[] = [];
      for (let i = 0; i < 40; i++) {
        const maya = await client();
        const id = await asks(maya);
        const row = await saved(maya, day(), id, [['q1', 'Old']]);
        const [s, t] = await Promise.all([save(maya, day(), id, [['q1', 'New']]), wait(i % 12).then(() => mark(kim, maya, row.id))]);
        const now = (await days(maya))[day()];
        got.push(`${s.status} ${t} ${values(now)[id][0]} ${now.reviewed_by_coach ? 'ticked' : 'open'}`);
      }
      report('C6', tally(got));
      expect(got.filter((g) => !g.startsWith('201 200 New'))).toEqual([]);
    });
  });

  part('taking a deletion back', () => {
    it('C7 a coach takes the deletion back while an answer is on its way (told)', async () => {
      const got: Record<string, unknown> = {};
      const jobs = new AccountDeletionService(prisma as any, { write: async () => undefined } as any, new ConfigService({}), {} as any, {} as any, {} as any, {} as any, {} as any);
      const back = (id: string) => jobs.cancelDeletion(id).then(() => 'taken back', (e: any) => `${e.status} ${e.message}`);
      const pair = async () => {
        const nora = await person('Nora Coach', 'coach');
        const maya = await client('Maya Lopez', nora);
        const id = await asks(maya, undefined, { coach: nora });
        const now = new Date();
        await prisma.user.update({ where: { id: nora }, data: { deletion_requested_at: now, deletion_confirmed_at: now } });
        return [nora, maya, id] as const;
      };
      for (const own of [true, false]) {
        const [nora, maya, id] = await pair();
        let held: Promise<unknown> = Promise.resolve();
        await new Promise<void>((taken) => {
          held = prisma.$transaction(async (tx: any) => { await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${maya} FOR SHARE`; taken(); await wait(2_000); }, { timeout: 30_000 });
        });
        const going = save(maya, day(), own ? id : null, own ? [['q1', 'a']] : [], { mood: 3 });
        await wait(700);
        const first = await back(nora);
        await held;
        const status = (await going).status;
        got[own ? 'an answer waits for its client' : 'the daily fields alone'] = [first, status, await back(nora)];
      }
      const all: string[] = [];
      for (let i = 0; i < 100; i++) {
        const [nora, maya, id] = await pair();
        const [end] = await Promise.all([wait(i % 12).then(() => back(nora)), save(maya, day(), id, [['q1', 'a']], { mood: 3 })]);
        all.push(end);
      }
      got['100 at the same instant'] = all.reduce((sum: any, x) => ({ ...sum, [x]: (sum[x] ?? 0) + 1 }), {});
      report('C7', got);
    });
  });

  it('O2 a client without a coach sends an answer: refused as unknown, nothing kept', async () => {
    const maya = await client('Maya Lopez', null);
    const id = await asks(maya);
    const { status, json } = await save(maya, day(), id, [['q1', 'a']], { mood: 3 });
    report('O2', [status, json.code]);
    expect([status, json.code, await days(maya)]).toEqual([400, 'CHECK_IN_ASK_UNKNOWN', {}]);
  });

  it('O1 the older count follows tick, answer, tick, empty save, move', async () => {
    const nora = await person('Nora Coach', 'coach');
    const maya = await client('Maya Lopez', nora);
    const id = await asks(maya, undefined, { coach: nora });
    process.env.FEATURE_ROMAN_THREE_ARC_COUNTS = 'true';
    const got: string[] = [];
    const count = async (step: string) => {
      (app.get(CoachHomeService, { strict: false }) as any).cache.clear(); // it keeps an answer for 30 seconds
      const { json } = await call(nora, 'GET', '/coach/home/daily-rings');
      got.push(`${step} ${json.checkIns.reviewed}/${json.checkIns.submitted}`);
    };
    const row = await saved(maya, day(), id, [['q1', 'a']]);
    await count('saved');
    await mark(nora, maya, row.id);
    await count('ticked');
    await saved(maya, day(), id, [['q1', 'b']]);
    await count('changed');
    await mark(nora, maya, row.id);
    await count('ticked again');
    await saved(maya, day(), id, [], { mood: 2 });
    await count('empty save');
    delete process.env.FEATURE_ROMAN_THREE_ARC_COUNTS;
    report('O1', got);
    expect(got).toEqual(['saved 0/1', 'ticked 1/1', 'changed 0/1', 'ticked again 1/1', 'empty save 1/1']);
  });
});
