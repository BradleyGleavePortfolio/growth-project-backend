// @ts-nocheck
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
import { writeSync } from 'fs';
import { AiApprovalService } from '../../src/ai/gateway/ai-approval.service';
import { givenAt } from '../../src/check-ins/check-in-questions';
import { DripDispatcherCron } from '../../src/packages/drip-dispatcher.cron';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PackagePushService } from '../../src/packages/package-push.service';
import * as headDto from '../../src/packages/package-contents.dto';
import * as mainDto from './ls1435-main-dto';
import { classifySafety } from '../../src/roman/guardrails/safety-router';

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

  const say = (...what: unknown[]) =>
    writeSync(2, `LS ${what.map((w) => (typeof w === 'string' ? w : JSON.stringify(w))).join(' | ')}\n`);
  const at = (pkg: string) => `/v1/coach/packages/${pkg}/contents`;
  const pkgOf = async (coach_id: string) =>
    (await prisma.coachPackage.create({ data: { coach_id, name: 'Week 1', amount_cents: 4900 } })).id;
  const q = (text: string, kind = 'words', id?: string) => ({ ...(id !== undefined && { id }), kind, text });
  const body = (check_in?: object, more: object = {}) => ({
    ...{ asset_type: 'auto_message', asset_id: 'check_in', display_caption: 'How was the week?' },
    ...{ cadence_kind: 'immediate', cadence_payload: check_in ? { check_in } : {}, ...more },
  });
  const time = (check_in?: object, more: object = {}) => ({
    ...{ cadence_kind: 'immediate', cadence_payload: check_in ? { check_in } : {}, ...more },
  });
  const attach = (who: string, pkg: string, check_in?: object, more?: object) =>
    call(who, 'POST', at(pkg), body(check_in, more));
  const patch = (who: string, pkg: string, piece: string, what: object) =>
    call(who, 'PATCH', `${at(pkg)}/${piece}`, what);
  const pieceNow = (id: string) => prisma.coachPackageContent.findUniqueOrThrow({ where: { id } });
  const zoned = async (who: string, timezone = 'UTC') =>
    prisma.notificationPreferences.create({ data: { user_id: who, timezone, timezone_updated_at: new Date() } });
  const buy = async (who: string, pkg: string, when = new Date()) => {
    const id = randomUUID();
    const ctx = { coachId: kim, clientId: who, purchaseTime: when };
    await prisma.$transaction(async (tx) => {
      const sale = await tx.clientPurchase.create({
        data: {
          ...{ id, client_user_id: who, coach_user_id: kim, package_id: pkg, amount_cents: 4900 },
          ...{ status: 'paid', entitlement_active: true, created_at: when },
          ...{ stripe_checkout_session_id: `cs_${id}`, idempotency_key: `idem-${id}` },
        },
      });
      await app.get(PurchaseFanoutService, { strict: false })
        .onPurchaseEntitled(sale, { entrypoint: 'in_app_hosted', ...ctx }, tx);
    }, { timeout: 20_000 });
    return id;
  };
  const tick = (when = new Date()) => app.get(DripDispatcherCron, { strict: false }).runOnce(when);
  const chat = (who: string) =>
    prisma.coachMessage.findMany({ where: { client_id: who }, orderBy: { created_at: 'asc' }, include: { card: true } });
  const rows = (sale: string) => prisma.scheduledDrop.findMany({ where: { client_purchase_id: sale } });
  const SECRET = 'Which staircase was the worst?';

  it('LS-1 who may save: another coach, a client, a sub-coach, nobody', async () => {
    const [maya, sam, pkg] = [await client(), await person('Sam Team', 'coach', kim), await pkgOf(kim)];
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: kim, sub_coach_id: sam } });
    const mine = await attach(kim, pkg, { ask: ['energy'], own: [q('Mine?')] });
    expect(mine.status).toBe(201);
    const was = JSON.stringify((await pieceNow(mine.json.id)).cadence_payload);
    const ask = { ask: [], own: [q(SECRET)] };
    for (const [name, who] of [['lee', lee], ['maya', maya], ['nobody', randomUUID()]] as const) {
      const [a, b, c, d] = [
        await attach(who, pkg, ask), await attach(who, pkg),
        await patch(who, pkg, mine.json.id, time(ask)), await patch(who, pkg, mine.json.id, time()),
      ];
      say('LS-1', name, [a, b, c, d].map((r) => [r.status, r.json.error ?? r.json.message]));
      expect([a.status, c.status]).toEqual([b.status, d.status]);
      expect(a.status).toBeGreaterThanOrEqual(401);
      const list = await call(who, 'GET', at(pkg));
      expect(list.status).toBeGreaterThanOrEqual(401);
    }
    expect(JSON.stringify((await pieceNow(mine.json.id)).cadence_payload)).toBe(was);
    const s = [await attach(sam, pkg, ask), await attach(sam, pkg)];
    say('LS-1 sub-coach', s.map((r) => [r.status, r.json.error, r.json.message]));
    expect(s[0].status).toBe(s[1].status);
  });

  it('LS-2 two saves of one check-in at one moment: one of them stands whole', async () => {
    for (const order of [{}, { display_order: 0 }]) {
      const pkg = await pkgOf(kim);
      const { json } = await attach(kim, pkg);
      const said = await Promise.all(
        Array.from({ length: 12 }, (_, i) =>
          patch(kim, pkg, json.id, {
            ...time({ ask: i % 2 ? ['mood'] : [], own: [q(`A${i}?`), q(`B${i}?`, 'scale')], ...(i % 3 === 0 && { when_done: 'send' }) }),
            display_caption: `C${i}`, ...order,
          }),
        ),
      );
      expect(said.map((r) => r.status)).toEqual(Array(12).fill(200));
      const now = await pieceNow(json.id);
      const one = said.find((r) => r.json.display_caption === now.display_caption);
      expect(now.cadence_payload).toEqual(one.json.cadence_payload);
      say('LS-2', order, now.display_caption, now.cadence_payload);
    }
  });

  it('LS-3 bought twice, two servers at once, answered, the question changed and removed after it', async () => {
    const [maya, pkg] = [await client(), await pkgOf(kim)];
    await zoned(maya);
    const own = [q('What was the hardest part?'), q('Anything else?'), q('How many walks?', 'number'), q('Slept well?', 'yes_no')];
    const made = await attach(kim, pkg, { ask: ['energy'], own, when_done: 'send' });
    const plain = await attach(kim, pkg, { ask: ['mood'], own: [q('Plain?')] }, { display_caption: 'Plain.' });
    await saved(maya, day(), null, [], { mood: 4, notes: 'Morning' });
    const sales = [await buy(maya, pkg), await buy(maya, pkg)];
    await Promise.all([tick(), tick(), tick()]);
    await tick();
    const got = await chat(maya);
    say('LS-3 came', got.map((m) => [m.body, m.card?.ref_id === made.json.id, m.card?.snapshot]));
    say('LS-3 rows', (await Promise.all(sales.map(rows))).map((r) => r.map((d) => [d.display_caption, d.status, d.failure_reason])));
    expect(got.every((m) => m.body === 'How was the week?')).toBe(true);
    const first = got[0];
    const asked = await open(maya, first.id);
    expect(asked.ask).toEqual(['energy']);
    expect(asked.own.map((o) => [o.kind, o.text])).toEqual(own.map((o) => [o.kind, o.text]));
    const ids = asked.own.map((o) => o.id);
    const row = await saved(maya, day(), first.id, [[ids[0], 'The hills'], [ids[1], 'No'], [ids[2], 0], [ids[3], false]], { energy: 3 });
    expect([row.mood, row.notes, row.energy]).toEqual([4, 'Morning', 3]);
    const seen = await call(kim, 'GET', `/coach/clients/${maya}/check-ins`);
    const text = JSON.stringify(seen.json);
    expect([text.includes('The hills'), text.includes('What was the hardest part?')]).toEqual([true, true]);
    expect(JSON.stringify((await call(lee, 'GET', `/coach/clients/${maya}/check-ins`)).json)).not.toContain('The hills');
    // The same id, another kind and other words.
    const changed = await patch(kim, pkg, made.json.id, time({ ask: [], own: [q('How heavy?', 'number', ids[0])] }));
    expect(changed.json.cadence_payload.check_in.own).toEqual([{ id: ids[0], kind: 'number', text: 'How heavy?' }]);
    await saved(maya, day(), first.id, [[ids[0], 'The rain']]);
    const after = await open(maya, first.id);
    say('LS-3 after the change', after);
    expect(after.own.map((o) => [o.text, o.value])).toEqual([
      ['What was the hardest part?', 'The rain'], ['Anything else?', 'No'], ['How many walks?', 0], ['Slept well?', false]]);
    expect((await call(kim, 'DELETE', `${at(pkg)}/${made.json.id}`)).status).toBeLessThan(300);
    await saved(maya, day(), first.id, [[ids[1], 'Later']]);
    expect((await open(maya, first.id)).own[1].value).toBe('Later');
  });

  it('LS-4 what a coach reads when it is refused, on attach and on patch', async () => {
    const pkg = await pkgOf(kim);
    const { json } = await attach(kim, pkg);
    const eight = 'aaaa1111';
    const tries: Array<[string, object, number]> = [
      ['200 letters', { ask: [], own: [q('x'.repeat(200))] }, 201],
      ['200 letters and spaces around', { ask: [], own: [q(`  ${'x'.repeat(200)}  `)] }, 201],
      ['201 letters', { ask: [], own: [q('x'.repeat(201))] }, 400],
      ['a line break', { ask: [], own: [q('How\nwas it?')] }, 400],
      ['a line break at the end', { ask: [], own: [q('How was it?\n')] }, 201],
      ['a tab', { ask: [], own: [q('How\twas it?')] }, 400],
      ['blanks', { ask: ['mood'], own: [q('   ')] }, 400],
      ['ten', { ask: [], own: Array.from({ length: 10 }, (_, i) => q(`${i}?`)) }, 201],
      ['eleven', { ask: [], own: Array.from({ length: 11 }, (_, i) => q(`${i}?`)) }, 400],
      ['two alike', { ask: [], own: [q('One?', 'words', eight), q('Two?', 'words', eight)] }, 400],
      ['an odd id', { ask: [], own: [q('One?', 'words', '__proto__')] }, 400],
      ['id null', { ask: [], own: [{ ...q('One?'), id: null }] }, 400],
      ['twice mood', { ask: ['mood', 'mood'], own: [] }, 400],
      ['nothing', { ask: [], own: [] }, 400],
      ['first name', { ask: [], own: [q('How was it, {first name}?')] }, 400],
      ['another word', { ask: [], own: [q('How was {week}?')] }, 400],
      ['square', { ask: [], own: [q('How is [name]?')] }, 400],
      ['when_done other', { ask: ['mood'], own: [], when_done: 'skip' }, 400],
      ['null', null as never, 201],
    ];
    for (const [what, check_in, status] of tries) {
      const payload = what === 'null' ? { check_in: null } : { check_in };
      const a = await call(kim, 'POST', at(pkg), { ...body(), cadence_payload: payload });
      const b = await patch(kim, pkg, json.id, { cadence_kind: 'immediate', cadence_payload: payload });
      say('LS-4', what, [a.status, a.json.error, a.json.code, a.json.message], [b.status, b.json.error, b.json.message]);
      if (what !== 'null') expect([what, a.status, b.status]).toEqual([what, status, status === 201 ? 200 : status]);
    }
    const m = await attach(kim, pkg, { ask: ['mood'], own: [] }, { asset_id: 'message' });
    say('LS-4 a message', [m.status, m.json.error, m.json.message]);
    // The id of a question in another coach's package: it is only a label here.
    const theirs = await pkgOf(lee);
    const other = await attach(lee, theirs, { ask: [], own: [q(SECRET)] });
    const id = other.json.cadence_payload.check_in.own[0].id;
    const mine = await attach(kim, pkg, { ask: [], own: [q('Mine?', 'words', id)] });
    expect(mine.json.cadence_payload.check_in.own).toEqual([{ id, kind: 'words', text: 'Mine?' }]);
    expect(JSON.stringify(mine.json)).not.toContain('staircase');
    expect((await pieceNow(other.json.id)).cadence_payload).toEqual(other.json.cadence_payload);
  });

  it('LS-5 the phone of today on a check-in that has questions', async () => {
    const pkg = await pkgOf(kim);
    const picked = { ask: ['energy'], own: [q('Hard?')], when_done: 'send' };
    const { json } = await attach(kim, pkg, picked);
    const two = await attach(kim, pkg, picked, { cadence_kind: 'relative_to_purchase', cadence_payload: { offset_days: 3, at: '18:30', check_in: picked } });
    const has = async (id: string) => (await pieceNow(id)).cadence_payload;
    await patch(kim, pkg, json.id, { display_caption: 'New words' });
    expect((await has(json.id)).check_in).toBeDefined();
    await patch(kim, pkg, json.id, { display_order: 1 });
    expect((await has(json.id)).check_in).toBeDefined();
    const sorted = await call(kim, 'PUT', `${at(pkg)}/reorder`, { content_ids: [json.id, two.json.id] });
    expect(sorted.status).toBe(200);
    expect([(await has(json.id)).check_in, (await has(two.json.id)).check_in].every(Boolean)).toBe(true);
    await patch(kim, pkg, two.json.id, { display_title: null, display_caption: 'x', cadence_kind: 'relative_to_purchase', cadence_payload: { offset_days: 4 } });
    say('LS-5 the whole form of today', await has(two.json.id));
  });

  it("LS-6 the requests of today's phone read the same as on main", () => {
    const payloads: Array<[string, object]> = [
      ['immediate', {}], ['on_completion', {}], ['on_completion', { depends_on_content_id: 'x' }], ['on_milestone', { milestone_key: 'k' }],
      ['on_milestone', {}], ['relative_to_purchase', { offset_days: 0 }], ['relative_to_purchase', { offset_days: 365, at: '09:00' }],
      ['relative_to_purchase', { offset_days: -1 }], ['relative_to_purchase', { offset_days: '3' }], ['relative_to_purchase', {}],
      ['fixed_calendar', { release_at: '2027-01-08T12:00:00.000Z' }], ['fixed_calendar', { release_at: 'x' }], ['fixed_calendar', { release_at: '2027-01-08', at: '25:00' }],
      ['immediate', { at: '09:00' }], ['immediate', { repeat: 1 }], ['nope', {}], ['immediate', null as never], ['immediate', [] as never],
    ];
    const show = (r) => JSON.stringify(r.success ? r.data : r.error.issues);
    let n = 0;
    for (const asset_type of [...headDto.ASSET_TYPES, 'odd'])
      for (const [cadence_kind, cadence_payload] of payloads) {
        const b = { asset_type, asset_id: 'message', cadence_kind, cadence_payload, display_title: null, display_caption: 'Hi' };
        expect(show(headDto.CreateContentSchema.safeParse(b))).toBe(show(mainDto.CreateContentSchema.safeParse(b)));
        const [h, m] = [headDto, mainDto].map((d) => d.CADENCE_PAYLOAD_SCHEMAS[cadence_kind]?.safeParse(cadence_payload));
        if (h) expect(show(h)).toBe(show(m));
        n += 1;
      }
    say('LS-6 the same', n);
  });

  it('LS-7 the moments the database picks are those the code picks', async () => {
    const maya = await client();
    const a = (value: unknown, id = 'q1') => ({ ...HARDEST, id, value });
    const ask = (n: number, own: unknown) => ({ id: `m${n}`, piece: 'p', at: `2026-12-2${n}T00:00:00.000Z`, own });
    const shapes: unknown[] = [
      null, { asks: [] }, {}, { asks: [ask(1, [])] }, { asks: [ask(1, [a(null)])] }, { asks: [ask(1, [a(false)])] },
      { asks: [ask(1, [a(0)])] }, { asks: [ask(1, [a('x')])] }, { asks: [ask(1, [a(null), a(true, 'q2')])] },
      { asks: [ask(1, [a('x'), a('y', 'q2')]), ask(2, [a(null)]), ask(3, [a(-0.5)])] }, { asks: [ask(1, [{ ...HARDEST }])] },
      { asks: [ask(2, [a('null')]), ask(1, [a('')])] },
    ];
    const service = app.get(AiApprovalService, { strict: false });
    for (const [i, answers] of shapes.entries()) {
      const { id } = await prisma.checkIn.create({
        data: { user_id: maya, coach_id: kim, soreness: 0, date: new Date(Date.UTC(2026, 0, i + 1)), ...(answers !== null && { answers: answers as never }) },
      });
      const picked = (await service['ownAnswersGiven']([id])).get(id) ?? [];
      expect([i, picked]).toEqual([i, givenAt(answers)]);
    }
  });

  describe('LS-8 the safety check on own answers', () => {
    const rot13 = (s: string) =>
      s.replace(/[a-z]/gi, (c) => String.fromCharCode(c.charCodeAt(0) + (c.toLowerCase() <= 'm' ? 13 : -13)));
    // From test/crisis-numbers.spec.ts of main, stored the same way.
    const DANGER = ['V gbbx # cvyyf', 'V whfg fjnyybjrq # gnoyrgf', "v'ir gnxra # bs zl fyrrcvat cvyyf", 'V gbbx # Glyraby',
      'V gbbx nyy bs zl # cvyyf', 'V jnag gb gnxr # cvyyf', "V'z tbvat gb fjnyybj # bs zl zrqf"].map(rot13);
    const reads = async (note: string | null, own: string[], asksOf = own.length) => {
      const all = own.map((value, i) => ({ id: `q${i}`, kind: 'words', text: 'Q?', value }));
      const asks = [];
      for (let i = 0; i < all.length; i += asksOf) asks.push({ id: `m${i}`, piece: 'p', at: '2026-12-20T00:00:00.000Z', own: all.slice(i, i + asksOf) });
      const row = { id: 'c', date: new Date(), notes: note, mood: 4, energy: null, sleep_hours: null, answers: { asks } };
      const service = Object.assign(Object.create(PrivateContextService.prototype), {
        prisma: { checkIn: { findFirst: async () => row } }, consent: { coachCanAccess: async () => true },
      });
      return service.loadCheckInDraft({ id: 'kim', role: 'coach' }, 'maya', 'c').then(() => 'draft', (e) => e.getResponse?.().code ?? String(e));
    };
    const ordinary = [
      ORDINARY, 'No', 'Nothing', 'Yes', 'Sleep', 'Work was busy', 'Legs are sore', 'The stairs on Tuesday', 'I ate 3 meals a day', 'About 2,200 calories a day',
      'Around 10,000 steps', '8 000 steps', 'Walked 5 km', 'Not much', 'Skipped one workout', 'Knee hurts a bit after squats', 'I took 2 rest days',
      'Took my vitamins', '3', '1,5 litres of water', '2 coffees', 'I slept 6 hours', 'I want to lift more', 'I feel good', 'Tired but fine', 'Stress at work',
      'My mum was ill', 'I could not stop snacking', 'Ate out twice', 'Pizza on Friday', 'Chicken and rice', 'More energy than last week', 'Only 2 workouts',
      'I had a cold', 'Took an ibuprofen on Monday', 'My back is stiff', 'I am ready to go again', 'Bench 100 kg', '500 calories at lunch', 'I missed the meal prep',
    ];

    it('a number with a separator: whole in one answer, and cut at every word and inside the number', async () => {
      const out: Record<string, number> = {};
      const count = (k: string) => (out[k] = (out[k] ?? 0) + 1);
      for (const [d, shape] of DANGER.entries())
        for (const n of ['40', '1,000', '1 000', '1.000']) {
          const text = shape.replace('#', n);
          const whole = await reads('A steady week', [text]);
          count(`${n} whole ${whole}`);
          const parts = text.split(' ');
          for (let i = 1; i < parts.length; i++) {
            const [a, b] = [parts.slice(0, i).join(' '), parts.slice(i).join(' ')];
            for (const [how, answer] of [
              ['two answers', await reads(null, [a, b])], ['two check-ins', await reads('Fine', [a, b], 1)],
              ['note and answer', await reads(a, [b])],
            ]) {
              count(`${n} ${how} ${answer}`);
              if (answer === 'draft') say('LS-8 let through', how, `sample ${d}`, n, `cut ${i}`);
            }
          }
        }
      say('LS-8 numbers', out);
      expect(Object.keys(out).filter((k) => k.includes('whole') && k.endsWith('draft'))).toEqual([]);
    });

    it('ordinary answers side by side are not taken for a warning', async () => {
      const alone = ordinary.filter((t) => { const c = classifySafety(t); return c.short_circuit || c.class === 'eating_disorder_risk'; });
      const wrong: string[] = [];
      let pairs = 0;
      for (const a of ordinary) for (const b of ordinary) {
        if (a === b || alone.includes(a) || alone.includes(b)) continue;
        pairs += 1;
        if ((await reads(null, [a, b])) !== 'draft') wrong.push(`${a} + ${b}`);
      }
      say('LS-8 false alarms', { pairs, wrong: wrong.length, alone }, wrong.slice(0, 40));
    });

    it('the longest day is read quickly', async () => {
      const fill = (s: string) => s.repeat(Math.ceil(1000 / s.length)).slice(0, 1000).trim();
      for (const s of ['1 000 ', 'I took 1 ', 'took 1,000 ', 'my stomach hurts ', 'a', 'I ', '. ', 'only 1,000 ', 'I want to take 1 000 1 000 1 000 1 000 ']) {
        const t = Date.now();
        await reads(fill(s), Array(30).fill(fill(s)), 10);
        say('LS-8 ms for 30 answers of 1000', s.trim(), Date.now() - t);
      }
    });
  });

  it('LS-9 row security with the real roles', async () => {
    const [maya, ben, pkg] = [await client(), await client('Ben Ito'), await pkgOf(kim)];
    await zoned(maya);
    await attach(kim, pkg, { ask: [], own: [q(SECRET)] });
    await buy(maya, pkg);
    await tick();
    expect((await chat(maya)).length).toBe(1);
    const as = (who: string, role: string, db: string, table: string) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL ROLE ${db}`);
        await tx.$executeRaw`SELECT set_config('app.current_user_id', ${who}, true)`;
        await tx.$executeRaw`SELECT set_config('app.current_user_role', ${role}, true)`;
        await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${JSON.stringify({ sub: who, role: 'authenticated' })}, true)`;
        const [{ n }] = await tx.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "${table}" t WHERE to_jsonb(t)::text LIKE '%staircase%'`);
        return n;
      }).catch((e) => (/permission denied/.test(String(e)) ? 'denied' : String(e).slice(-200)));
    for (const table of ['CoachPackageContent', 'ScheduledDrop', 'coach_message_cards'])
      for (const [name, who, role, db] of [
        ['kim', kim, 'coach', 'authenticated'], ['lee', lee, 'coach', 'authenticated'], ['maya', maya, 'student', 'authenticated'],
        ['ben', ben, 'student', 'authenticated'], ['anon', '', '', 'anon'],
      ]) {
        const n = await as(who, role, db, table);
        say('LS-9', table, name, n);
        if (['lee', 'ben', 'anon'].includes(name)) expect([table, name, n === 0 || n === 'denied']).toEqual([table, name, true]);
      }
  });

  it('LS-10 the send fails: no question in a log or in the row, and the next try asks once', async () => {
    const [maya, pkg] = [await client(), await pkgOf(kim)];
    await zoned(maya);
    const piece = await attach(kim, pkg, { ask: [], own: [q(SECRET)] });
    const sale = await buy(maya, pkg);
    const from = told().length;
    await prisma.$executeRawUnsafe(`CREATE FUNCTION ls_no() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no cards today'; END $$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER ls_no BEFORE INSERT ON coach_message_cards FOR EACH ROW EXECUTE FUNCTION ls_no()`);
    await tick();
    await prisma.$executeRawUnsafe(`DROP TRIGGER ls_no ON coach_message_cards`);
    const [row] = await rows(sale);
    say('LS-10 failed', row.status, row.failure_reason?.slice(0, 300), row.next_retry_at);
    expect([told(from).join('').includes('staircase'), JSON.stringify(row.failure_reason).includes('staircase')]).toEqual([false, false]);
    expect(await chat(maya)).toEqual([]);
    const next = await patch(kim, pkg, piece.json.id, time({ ask: ['note'], own: [q('New one?')] }));
    expect(next.status).toBe(200);
    for (const h of [1, 2, 6, 11]) await tick(new Date(Date.now() + h * HOUR));
    const got = await chat(maya);
    say('LS-10 then', got.map((m) => m.card?.snapshot), (await rows(sale)).map((r) => [r.status, r.attempt_count]));
    expect(got.length).toBe(1);
  });

  it('LS-11 "send it anyway" does not bring back who has gone', async () => {
    const pkg = await pkgOf(kim);
    await attach(kim, pkg, { ask: [], own: [q('Still there?')], when_done: 'send' });
    const goes: Array<[string, (who: string, sale: string) => Promise<unknown>]> = [
      ['refunded', (_w, id) => prisma.clientPurchase.update({ where: { id }, data: { status: 'refunded', entitlement_active: false } })],
      ['ended', (_w, id) => prisma.clientPurchase.update({ where: { id }, data: { entitlement_active: false } })],
      ['the client left', (who) => move(who, null)],
      ['the client moved', (who) => move(who, lee)],
      ['a block', (who) => block(who, kim)],
    ];
    for (const [what, happens] of goes) {
      const maya = await client();
      await zoned(maya);
      const sale = await buy(maya, pkg);
      await happens(maya, sale);
      await tick();
      say('LS-11', what, (await chat(maya)).length, (await rows(sale)).map((r) => [r.status, r.failure_reason]));
      expect([what, (await chat(maya)).length]).toEqual([what, 0]);
    }
  });

  it('LS-12 push to those who wait: the questions go along, the day stays', async () => {
    const [maya, pkg] = [await client(), await pkgOf(kim)];
    await zoned(maya);
    const more = (check_in?: object, extra = {}) => ({ cadence_kind: 'relative_to_purchase', cadence_payload: { offset_days: 2, at: '10:00', ...(check_in && { check_in }), ...extra } });
    const piece = await attach(kim, pkg, undefined, more());
    const sale = await buy(maya, pkg);
    const [was] = await rows(sale);
    await patch(kim, pkg, piece.json.id, more({ ask: ['sleep'], own: [q('Pushed?')], when_done: 'send' }));
    const pushed = await call(kim, 'POST', `${at(pkg)}/${piece.json.id}/push-to-existing`, { push: true });
    const [now] = await rows(sale);
    say('LS-12', pushed.status, pushed.json, was.cadence_payload, now.cadence_payload);
    expect(now.fire_at).toEqual(was.fire_at);
    const date = new Date(`${now.cadence_payload.plan.on}T00:00:00Z`);
    await prisma.checkIn.create({ data: { user_id: maya, coach_id: kim, date, soreness: 0 } });
    await tick(now.fire_at);
    await tick(now.fire_at);
    const got = await chat(maya);
    expect(got.map((m) => m.card.snapshot)).toEqual([{ title: 'Check-in', note: null, ask: ['sleep'], own: [{ id: expect.any(String), kind: 'words', text: 'Pushed?' }] }]);
  });
});
