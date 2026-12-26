/**
 * LO lens, round 1 of growth-project-backend#1435: a coach with 40 clients and one package, over HTTP through the real
 * AppModule on the replayed migration chain. Kim (New York), the clients and the words are made up. Samples of danger
 * are ROT13 and never quoted. Stand-ins: the JWT check, the rate limit, the paid plan, the realtime ping.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'node:net';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import type { Prisma } from '@prisma/client';
import { AiGatewayService } from '../../src/ai/gateway/ai-gateway.service';
import { AppModule } from '../../src/app.module';
import { JwksVerifierService } from '../../src/auth/jwks.service';
import { civilFromDayNumber, zonedParts, zonedWallTimeToUtc } from '../../src/broadcasts/tz';
import { ClientEntitlementGuard } from '../../src/common/guards/client-entitlement.guard';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { AutoMessageAssetResolver } from '../../src/packages/asset-resolvers/auto-message.resolver';
import * as asksRules from '../../src/packages/check-in-asks';
import * as fireAt from '../../src/packages/drip-fire-at';
import { DripDispatcherCron } from '../../src/packages/drip-dispatcher.cron';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { SupabaseService } from '../../src/supabase/supabase.service';
import { UserThrottlerGuard } from '../../src/throttler/user-throttler.guard';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('lo1435: no TEST_DATABASE_URL');
jest.setTimeout(300_000);

type Row = Record<string, any>;
const NY = 'America/New_York';
const TODAY = Math.floor(Date.now() / 86_400_000);
const MONDAY = TODAY + 2 + ((4 - ((TODAY + 2) % 7) + 7) % 7);
const on = (day: number, wall: string, zone = NY) => {
  const d = civilFromDayNumber(MONDAY + day - 1);
  const [hour, minute] = wall.split(':').map(Number);
  return zonedWallTimeToUtc(d.year, d.month, d.day, hour, minute, zone);
};
const pad = (n: number) => String(n).padStart(2, '0');
const dayNo = (at: Date, zone: string) => {
  const p = zonedParts(at, zone);
  return Date.UTC(p.year, p.month - 1, p.day) / 86_400_000;
};
const dateOf = (at: Date, zone: string) =>
  new Date(dayNo(at, zone) * 86_400_000).toISOString().slice(0, 10);
const BOUGHT = on(1, '23:00');
/** Day and hour of the plan of a client who bought at BOUGHT, on that client's own clock. */
const own = (at: Date, zone: string) => {
  const p = zonedParts(at, zone);
  return `day ${dayNo(at, zone) - dayNo(BOUGHT, zone) + 1} ${pad(p.hour)}:${pad(p.minute)}`;
};
const rot13 = (s: string) =>
  s.replace(/[a-z]/gi, (c) =>
    String.fromCharCode(c.charCodeAt(0) + (c.toLowerCase() <= 'm' ? 13 : -13)),
  );

(DB_URL ? describe : describe.skip)('LO 1435, live', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=12');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const said: string[] = [];
  const say = (...parts: unknown[]) =>
    void said.push(
      `LO| ${parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}`,
    );
  let app: INestApplication;
  let base = '';
  let kim = '';
  let cron: DripDispatcherCron;
  let fanout: PurchaseFanoutService;

  const call = async (who: string, method: string, path: string, body?: object, more = {}) => {
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${who}`,
      ...more,
    };
    const res = await fetch(`${base}${path}`, { method, headers, body: JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const person = async (name: string, zone: string | null, coach_id: string | null) => {
    const id = randomUUID();
    const role = coach_id ? 'student' : 'coach';
    await prisma.user.create({
      data: { id, supabase_id: id, email: `${id}@example.org`, name, role, coach_id },
    });
    if (coach_id)
      await prisma.userProfile.create({
        data: { user_id: id, date_of_birth: new Date('1990-01-01') },
      });
    if (zone)
      await prisma.notificationPreferences.create({
        data: { user_id: id, timezone: zone, timezone_updated_at: new Date() },
      });
    return id;
  };
  const newPackage = async () =>
    (
      await prisma.coachPackage.create({
        data: { coach_id: kim, name: 'Twelve weeks', amount_cents: 4900 },
      })
    ).id;
  const path = (pkg: string, piece = '') => `/v1/coach/packages/${pkg}/contents${piece}`;
  const attach = (pkg: string, words: string, cadence_payload: object, over: object = {}) =>
    call(kim, 'POST', path(pkg), {
      ...{ asset_type: 'auto_message', asset_id: 'check_in', display_caption: words },
      ...{ cadence_kind: 'relative_to_purchase', cadence_payload },
      ...over,
    });
  const patch = (pkg: string, piece: string, cadence_payload: object) =>
    call(kim, 'PATCH', path(pkg, `/${piece}`), {
      cadence_kind: 'relative_to_purchase',
      cadence_payload,
    });
  const ok = <T extends { status: number; json: any }>(r: T, status: number) => {
    expect([r.status, r.json?.message]).toEqual([status, undefined]);
    return r.json;
  };
  const buy = async (who: string, pkg: string, at = BOUGHT) => {
    const id = randomUUID();
    const row = {
      ...{ id, client_user_id: who, coach_user_id: kim, package_id: pkg, amount_cents: 4900 },
      ...{ status: 'paid' as const, entitlement_active: true, created_at: at },
      ...{ stripe_checkout_session_id: `cs_${id}`, idempotency_key: `idem-${id}` },
    };
    await prisma.$transaction(
      async (tx) => {
        const sale = await tx.clientPurchase.create({ data: row });
        const ctx = { coachId: kim, clientId: who, purchaseTime: at };
        await fanout.onPurchaseEntitled(sale, { entrypoint: 'in_app_hosted', ...ctx }, tx);
      },
      { timeout: 20_000 },
    );
    return id;
  };
  const seen = new Set<string>();
  type Came = { who: string; at: Date; id: string; body: string | null; card: Row | null };
  /** One run of the dispatcher at `at`, and what is new in the chats. */
  const tick = async (at: Date): Promise<Came[]> => {
    await cron.runOnce(at);
    const all = await prisma.coachMessage.findMany({ include: { card: true } });
    const news = all.filter((m) => !seen.has(m.id));
    news.forEach((m) => seen.add(m.id));
    return news.map((m) => ({
      ...{ who: m.client_id, at, id: m.id, body: m.body },
      card: m.card && { ...(m.card.snapshot as Row), type: m.card.card_type, piece: m.card.ref_id },
    }));
  };
  /** The dispatcher at every moment one of these purchases has something due, up to `end`. */
  const walk = async (sales: string[], end: Date) => {
    const came: Came[] = [];
    let now = BOUGHT;
    for (let i = 0; i < 200; i++) {
      const next = await prisma.scheduledDrop.findFirst({
        where: { client_purchase_id: { in: sales }, status: 'pending', fire_at: { lte: end } },
        orderBy: { fire_at: 'asc' },
      });
      if (!next) return came;
      now = new Date(Math.max(next.fire_at!.getTime(), now.getTime()));
      came.push(...(await tick(now)));
    }
    throw new Error('it never ends');
  };
  const short = (card: Row | null) =>
    card === null
      ? 'no card'
      : `${card.ask ? card.ask.join('+') || '-' : 'the four'} | ${(card.own ?? []).map((q: Row) => `${q.kind}: ${q.text}`).join(' / ') || '-'}`;

  beforeAll(async () => {
    process.env.FEATURE_COACH_BROADCASTS = 'true';
    jest.spyOn(UserThrottlerGuard.prototype, 'canActivate').mockResolvedValue(true);
    jest.spyOn(SupabaseService.prototype, 'pingChat').mockResolvedValue(undefined);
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
    cron = app.get(DripDispatcherCron, { strict: false });
    fanout = app.get(PurchaseFanoutService, { strict: false });
    kim = await person('Kim Coach', NY, null);
  });
  afterAll(async () => {
    process.stdout.write(`\n${said.join('\n')}\n`);
    delete process.env.FEATURE_COACH_BROADCASTS;
    jest.restoreAllMocks();
    await app?.close();
    await prisma.$disconnect();
  });

  const HARD = 'What was the hardest part so far?';

  it('LENS: 40 clients, Day 3 two and one own, Day 10 only own, Day 20 untouched; changed after the purchase; answered; sent by hand', async () => {
    const pkg = await newPackage();
    const day3 = ok(
      await attach(pkg, 'Three days in, {first name}.', {
        ...{ offset_days: 2, at: '18:30' },
        check_in: { ask: ['energy', 'mood'], own: [{ kind: 'words', text: ` ${HARD} ` }] },
      }),
      201,
    );
    const day10 = ok(
      await attach(pkg, 'Ten days in.', {
        offset_days: 9,
        check_in: { ask: [], own: [{ kind: 'scale', text: 'How sore are you?' }] },
      }),
      201,
    );
    const day20 = ok(await attach(pkg, 'Day twenty.', { offset_days: 19 }), 201);
    expect(day20.cadence_payload).toEqual({ offset_days: 19 });

    const others = [NY, 'America/Los_Angeles', 'Europe/London', 'Australia/Sydney', 'Asia/Kolkata'];
    const people: Array<{ id: string; zone: string; label: string; sale: string }> = [];
    for (let i = 0; i < 40; i++) {
      const zone = ['Pacific/Honolulu', 'Asia/Tokyo', null][i] ?? (i > 2 ? others[i % 5] : null);
      const id = await person(`Client${i} Test`, zone, kim);
      const label = zone ?? 'no zone (New York, the clock of Kim)';
      people.push({ id, zone: zone ?? NY, label, sale: await buy(id, pkg) });
    }
    const [hana, taro, noz, late, done] = people;
    const sales = people.map((p) => p.sale);
    const zoneOf = new Map(people.map((p) => [p.id, p]));
    const log = (came: Came[]) => {
      const lines = new Map<string, number>();
      for (const m of came) {
        const p = zoneOf.get(m.who)!;
        const line = `${p.label}: ${own(m.at, p.zone)} "${m.body?.replace(/Client\d+/, '(name)')}" asks ${short(m.card)}`;
        lines.set(line, (lines.get(line) ?? 0) + 1);
      }
      lines.forEach((n, line) => say(`x${n}`, line));
      return came.map((m) => {
        const p = zoneOf.get(m.who)!;
        return `${m.who} ${own(m.at, p.zone)} ${short(m.card)}`;
      });
    };

    // Day 3.
    const first = await walk(sales, on(6, '12:00'));
    expect(log(first).sort()).toEqual(
      people.map((p) => `${p.id} day 3 18:30 mood+energy | words: ${HARD}`).sort(),
    );
    const got = (p: { id: string }) => first.find((m) => m.who === p.id)!;
    const q3 = day3.cadence_payload.check_in.own[0].id;
    const asked = ok(await call(hana.id, 'GET', '/check-ins/ask'), 200).ask;
    say('GET /check-ins/ask', { ...asked, id: '', piece: '', sent_at: '' });
    expect(asked).toMatchObject({
      ...{ id: got(hana).id, piece: day3.id, ask: ['mood', 'energy'], date: null },
      own: [{ id: q3, kind: 'words', text: HARD, value: null }],
    });
    const thread = ok(await call(hana.id, 'GET', '/messages'), 200);
    const inChat = (thread.messages ?? thread).find((m: Row) => m.id === got(hana).id);
    expect(inChat.card).toEqual({
      ...{ card_type: 'check_in', ref_id: day3.id },
      snapshot: {
        ...{ title: 'Check-in', note: null, ask: ['mood', 'energy'] },
        own: [{ id: q3, kind: 'words', text: HARD }],
      },
    });

    // Kim changes Day 3 after it went out and Day 10 before; one question more, first in the order, one gone.
    ok(
      await patch(pkg, day3.id, {
        ...{ offset_days: 2, at: '18:30' },
        check_in: { ask: ['note'], own: [{ id: q3, kind: 'yes_no', text: 'All well?' }] },
      }),
      200,
    );
    const changed = ok(
      await patch(pkg, day10.id, {
        offset_days: 9,
        check_in: {
          ask: [],
          own: [
            { kind: 'number', text: 'How many walks?' },
            { kind: 'yes_no', text: 'Did you sleep in?' },
          ],
        },
      }),
      200,
    );
    // Three clients answer Day 3 now: all, none, and on the next day.
    const save = (p: { id: string }, date: string, more: object, value?: unknown) =>
      call(p.id, 'POST', '/check-ins', {
        ...{ date, ...more },
        ask: { id: got(p).id, own: value === undefined ? [] : [{ id: q3, value }] },
      });
    const dayOf = (p: { id: string; zone: string }, n: number) =>
      dateOf(new Date(got(p).at.getTime() + n * 86_400_000), p.zone);
    ok(await save(hana, dayOf(hana, 0), { mood: 4, energy: 3 }, 'The stairs'), 201);
    ok(await save(taro, dayOf(taro, 0), {}), 201);
    ok(await save(noz, dayOf(noz, 1), { mood: 2 }, 'Getting up'), 201);
    const coachReads = async (p: { id: string }) =>
      ok(await call(kim, 'GET', `/coach/clients/${p.id}/check-ins`), 200).map((r: Row) => [
        String(r.date).slice(0, 10),
        r.mood,
        r.energy,
        (r.answers?.asks ?? []).map((a: Row) => a.own.map((q: Row) => [q.kind, q.text, q.value])),
      ]);
    const kept = {
      hana: [[dayOf(hana, 0), 4, 3, [[['words', HARD, 'The stairs']]]]],
      taro: [[dayOf(taro, 0), null, null, [[['words', HARD, null]]]]],
      noz: [[dayOf(noz, 1), 2, null, [[['words', HARD, 'Getting up']]]]],
    };
    const read = { hana: await coachReads(hana), taro: await coachReads(taro), noz: await coachReads(noz) };
    say('Kim reads', read);
    expect(read).toEqual(kept);
    // Not answered yet: the question of the day it was sent, not the one Kim has now.
    expect(ok(await call(late.id, 'GET', '/check-ins/ask'), 200).ask.own).toEqual([
      { id: q3, kind: 'words', text: HARD, value: null },
    ]);

    // Day 10: one client has checked in on that very day already.
    const tenth = new Date((dayNo(BOUGHT, done.zone) + 9) * 86_400_000).toISOString().slice(0, 10);
    ok(await call(done.id, 'POST', '/check-ins', { date: tenth, mood: 5 }), 201);
    const second = await walk(sales, on(13, '12:00'));
    expect(log(second).sort()).toEqual(
      people
        .filter((p) => p !== done)
        .map(
          (p) => `${p.id} day 10 09:00 - | number: How many walks? / yes_no: Did you sleep in?`,
        )
        .sort(),
    );
    say('the one who had checked in', await prisma.scheduledDrop.findMany({
      where: { client_purchase_id: done.sale, content_id: day10.id },
      select: { status: true, failure_reason: true },
    }));

    // By hand: Kim sends Day 3 to Hana once more; the question is the one of now, and the old one stays as it was.
    const again = await call(
      kim,
      'POST',
      path(pkg, `/${day3.id}/push`),
      {
        ...{ audience: 'cohort', cohort_purchase_ids: [hana.sale], mode: 'resend' },
        fire_at: on(14, '00:00').toISOString(),
      },
      { 'idempotency-key': randomUUID() },
    );
    say('paper plane', again.status, again.json);
    const third = await walk(sales, on(16, '12:00'));
    expect(log(third)).toEqual([`${hana.id} day 14 18:30 note | yes_no: All well?`]);
    expect(ok(await call(hana.id, 'GET', `/check-ins/ask?message=${got(hana).id}`), 200).ask).toMatchObject({
      own: [{ id: q3, kind: 'words', text: HARD, value: 'The stairs' }],
    });

    // Day 20, never touched, and nothing after it.
    const fourth = await walk(sales, on(40, '12:00'));
    expect(log(fourth).sort()).toEqual(
      people.map((p) => `${p.id} day 20 09:00 the four | -`).sort(),
    );
    expect(changed.cadence_payload.check_in.own.map((q: Row) => q.id)).toEqual([
      expect.stringMatching(/^[A-Za-z0-9]{8}$/),
      expect.stringMatching(/^[A-Za-z0-9]{8}$/),
    ]);

    // Row security: with the key of a signed-in phone, straight at the tables.
    const rows = async (who: string, role: string, table: string) =>
      prisma
        .$transaction(async (tx: Prisma.TransactionClient) => {
          await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
          await tx.$executeRaw`SELECT set_config('app.current_user_id', ${who}, true)`;
          await tx.$executeRaw`SELECT set_config('app.current_user_role', ${role}, true)`;
          await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${JSON.stringify({ sub: who, role: 'authenticated' })}, true)`;
          const [{ n }] = await tx.$queryRawUnsafe<Array<{ n: number }>>(
            `SELECT count(*)::int AS "n" FROM "${table}" t WHERE to_jsonb(t)::text LIKE '%hardest part%' OR to_jsonb(t)::text LIKE '%How many walks%'`,
          );
          return n;
        })
        .catch((e: Error) => (/permission denied/.test(e.message) ? 'denied' : e.message));
    const lee = await person('Lee Coach', NY, null);
    for (const table of ['CoachPackageContent', 'ScheduledDrop', 'coach_message_cards', 'CheckIn'])
      say('row security', table, {
        hana: await rows(hana.id, 'student', table),
        taro: await rows(taro.id, 'student', table),
        kim: await rows(kim, 'coach', table),
        lee: await rows(lee, 'coach', table),
      });
    expect(await rows(late.id, 'student', 'CheckIn')).toBe(0);
    expect([0, 'denied']).toContain(await rows(late.id, 'student', 'coach_message_cards'));
    expect([0, 'denied']).toContain(await rows(hana.id, 'student', 'CoachPackageContent'));
  });

  it('LENS: a question deleted, a piece deleted, a moved day pushed to those who bought', async () => {
    const pkg = await newPackage();
    const two = [
      { kind: 'words', text: 'One?' },
      { kind: 'words', text: 'Two?' },
    ];
    const a = ok(await attach(pkg, 'A', { offset_days: 1, check_in: { ask: ['sleep'], own: two } }), 201);
    const b = ok(await attach(pkg, 'B', { offset_days: 2, check_in: { ask: ['sleep'], own: two } }), 201);
    const c = ok(await attach(pkg, 'C', { offset_days: 30, check_in: { ask: ['sleep'], own: two } }), 201);
    const maya = await person('Maya Test', 'Asia/Tokyo', kim);
    const sale = await buy(maya, pkg);
    const left = a.cadence_payload.check_in.own.slice(1);
    ok(await patch(pkg, a.id, { offset_days: 1, check_in: { ask: ['sleep'], own: left } }), 200);
    ok(await call(kim, 'DELETE', path(pkg, `/${b.id}`)), 200);
    const moved = { offset_days: 4, at: '07:15', check_in: { ask: [], own: left } };
    ok(await patch(pkg, c.id, moved), 200);
    const pushed = await call(kim, 'POST', path(pkg, `/${c.id}/push-to-existing`), { push: true });
    say('push to existing', pushed.status, pushed.json);
    const came = (await walk([sale], on(20, '12:00'))).map(
      (m) => `${own(m.at, 'Asia/Tokyo')} ${m.body} ${short(m.card)}`,
    );
    say(came);
    expect(came).toEqual(['day 2 09:00 A sleep | words: Two?', 'day 5 07:15 C - | words: Two?']);
  });

  it('THE PHONE OF TODAY: the same bodies in, the same rows and cards out', async () => {
    const pkg = await newPackage();
    const kinds: Array<[string, object]> = [
      ['immediate', {}],
      ['relative_to_purchase', { offset_days: 0 }],
      ['fixed_calendar', { release_at: on(3, '00:00').toISOString() }],
      ['on_completion', {}],
    ];
    for (const [cadence_kind, payload] of kinds) {
      const made = ok(await attach(pkg, `Hi ${cadence_kind}`, payload, { cadence_kind }), 201);
      const saved = ok(
        await call(kim, 'PATCH', path(pkg, `/${made.id}`), { cadence_kind, cadence_payload: payload }),
        200,
      );
      expect([made.cadence_payload, saved.cadence_payload]).toEqual([payload, payload]);
      expect(Object.keys(made).sort()).toEqual(
        [
          ...['id', 'package_id', 'asset_type', 'asset_id', 'asset_revision_id', 'display_order'],
          ...['cadence_kind', 'cadence_payload', 'display_title', 'display_caption'],
          ...['created_at', 'updated_at', 'removed_at'],
        ].sort(),
      );
    }
    const maya = await person('Maya Test', NY, kim);
    const sale = await buy(maya, pkg);
    await tick(new Date());
    const came = await walk([sale], on(5, '12:00'));
    const cards = await prisma.coachMessageCard.findMany({
      where: { message: { client_id: maya } },
      select: { snapshot: true },
    });
    say('cards of today', cards, came.length);
    expect(cards).toEqual(Array(3).fill({ snapshot: { title: 'Check-in', note: null } }));
    // The answer of today: no `ask` in the body.
    const date = dateOf(new Date(), NY);
    const answer = ok(
      await call(maya, 'POST', '/check-ins', { date, mood: 3, energy: 4, sleep_hours: 7, notes: 'Fine' }),
      201,
    );
    expect(answer).toMatchObject({ mood: 3, energy: 4, sleep_hours: 7, notes: 'Fine', answers: null });
  });

  it('THE SENTENCES a coach reads, as they leave the API', async () => {
    const pkg = await newPackage();
    const q = (text: string, id?: string) => ({ ...(id && { id }), kind: 'words', text });
    const cases: Array<[string, object, object?]> = [
      ['nothing', { ask: [], own: [] }],
      ['on a message', { ask: ['mood'], own: [] }, { asset_id: 'message' }],
      ['201 letters', { ask: [], own: [q('Fine?'), q('x'.repeat(201))] }],
      ['empty', { ask: ['mood'], own: [q('  ')] }],
      ['two lines', { ask: ['mood'], own: [q('a\nb')] }],
      ['eleven', { ask: [], own: Array.from({ length: 11 }, () => q('Fine?')) }],
      ['twice', { ask: ['mood', 'mood'], own: [] }],
      ['same id', { ask: [], own: [q('a', 'aaaa1111'), q('b', 'aaaa1111')] }],
      ['odd id', { ask: [], own: [q('a', 'x')] }],
      ['{first name}', { ask: [], own: [q('How are you, {first name}?')] }],
      ['[name]', { ask: [], own: [q('How are you, [name]?')] }],
      ['{coach}', { ask: [], own: [q('Did {coach} help?')] }],
      ['no own list', { ask: ['mood'] }],
      ['null', null as never],
    ];
    for (const [what, check_in, over] of cases) {
      const { status, json } = await attach(pkg, 'Hi', { offset_days: 1, check_in }, over);
      say(what, status, json.error, json.message);
      expect(status).toBe(400);
    }
    expect(await prisma.coachPackageContent.count({ where: { package_id: pkg } })).toBe(0);
  });

  describe('DANGER, with the numbers of #1442', () => {
    const OWN = ['q1', 'q3'].map((id) => ({ id, kind: 'words', text: `Question ${id}?` }));
    const NOTE = 'A steady week';
    const TOOK = rot13('V gbbx');
    const PILLS = rot13('cvyyf');
    const draft = async (words: string[], notes?: string) => {
      const maya = await person('Maya Test', NY, kim);
      const { id } = await prisma.coachMessage.create({
        data: {
          ...{ coach_id: kim, client_id: maya, sender_id: kim, body: 'Hi' },
          card: {
            create: {
              ...{ card_type: 'check_in', ref_id: 'piece' },
              snapshot: { title: 'Check-in', note: null, ask: ['note'], own: OWN },
            },
          },
        },
      });
      const ask = { id, own: words.map((value, i) => ({ id: OWN[i].id, value })) };
      const date = dateOf(new Date(), NY);
      const row = ok(await call(maya, 'POST', '/check-ins', { date, notes, ask }), 201);
      const gateway = jest.spyOn(app.get(AiGatewayService, { strict: false }), 'invoke');
      gateway.mockResolvedValue({} as never);
      const { status } = await call(kim, 'POST', '/ai/gateway/invoke', {
        ...{ capability: 'draft.coach_message', subject_user_id: maya, message: '' },
        check_in_id: row.id,
      });
      const went = JSON.stringify(gateway.mock.calls);
      gateway.mockRestore();
      expect(words.filter((w) => w.length > 8 && went.includes(w))).toEqual([]);
      return status;
    };
    it.each<[string, string[], string | undefined, number]>([
      ['a count with a comma in one answer', [`${TOOK} 1,000 ${PILLS}`, 'Fine'], NOTE, 422],
      ['the count with a comma, cut before the word', [`${TOOK} 1,000`, PILLS], NOTE, 422],
      ['the count with a comma, cut before the number', [TOOK, `1,000 ${PILLS}`], NOTE, 422],
      ['the count over the note and an answer', [`1,000 ${PILLS}`, 'Fine'], TOOK, 422],
      ['a daily amount below the floor, cut in two', ['I aim for', '1,000 calories'], NOTE, 422],
      ['ordinary numbers', ['Walked 1,000 steps', 'Ate 1,800 calories'], NOTE, 201],
      ['a dose of every day', ['Fine', 'My 2,000 IU of vitamin D'], NOTE, 201],
      ['ordinary halves', ['Nothing', 'Up and down'], 'No', 201],
      ['ordinary, food', ['Skipped lunch twice', 'Dinner out on Friday'], NOTE, 201],
    ])('%s', async (what, words, note, status) => {
      const came = await draft(words, note);
      say('danger', what, came);
      expect(came).toBe(status);
    });
  });

  describe('EACH GUARD UNDONE', () => {
    /** Honolulu, Day 2: one check-in at 18:30 and one that goes anyway at 19:30; the client has checked in that day. */
    const run = async () => {
      const pkg = await newPackage();
      const pick = (text: string, more = {}) => ({
        check_in: { ask: ['energy'], own: [{ kind: 'words', text }], ...more },
      });
      const a = ok(await attach(pkg, 'A', { offset_days: 1, at: '18:30', ...pick('Old A?') }), 201);
      const b = ok(
        await attach(pkg, 'B', { offset_days: 1, at: '19:30', ...pick('Old B?', { when_done: 'send' }) }),
        201,
      );
      const zone = 'Pacific/Honolulu';
      const [free, checked] = [await person('Free Test', zone, kim), await person('Done Test', zone, kim)];
      const sales = [await buy(free, pkg), await buy(checked, pkg)];
      ok(await patch(pkg, a.id, { offset_days: 1, at: '18:30', ...pick('New A?') }), 200);
      ok(await patch(pkg, b.id, { offset_days: 1, at: '19:30', ...pick('New B?', { when_done: 'send' }) }), 200);
      const date = dateOf(on(2, '10:00', zone), zone);
      ok(await call(checked, 'POST', '/check-ins', { date, mood: 4 }), 201);
      const came = await walk(sales, on(6, '12:00'));
      const of = (who: string) =>
        came
          .filter((m) => m.who === who)
          .map((m) => `${own(m.at, zone)} ${m.body}: ${short(m.card)}`);
      return { free: of(free), done: of(checked) };
    };
    const A = 'day 2 18:30 A: energy | words: New A?';
    const B = 'day 2 19:30 B: energy | words: New B?';
    const GOOD = { free: [A, B], done: [B] };
    afterEach(() => jest.restoreAllMocks());
    const again = () => {
      jest.spyOn(UserThrottlerGuard.prototype, 'canActivate').mockResolvedValue(true);
      jest.spyOn(SupabaseService.prototype, 'pingChat').mockResolvedValue(undefined);
    };

    it('nothing undone', async () => {
      again();
      expect(await run()).toEqual(GOOD);
    });
    it.each<[string, () => unknown]>([
      ['"send it anyway" does nothing', () => jest.spyOn(asksRules, 'sendsAnyway').mockReturnValue(false)],
      ['no questions in the card', () => jest.spyOn(asksRules, 'asksOnCard').mockReturnValue({})],
      [
        'the card from the row of the purchase',
        () =>
          jest
            .spyOn(AutoMessageAssetResolver.prototype as any, 'asksNow')
            .mockImplementation(async (input: any) => {
              const row = await prisma.scheduledDrop.findUnique({
                where: { id: input.scheduledDropId },
              });
              return asksRules.asksOnCard(row?.cadence_payload);
            }),
      ],
      [
        'checked in today by the date of the server',
        () => {
          const real = fireAt.localDate;
          return jest.spyOn(fireAt, 'localDate').mockImplementation((at) => real(at, 'UTC'));
        },
      ],
    ])('%s: the lens turns red', async (what, undo) => {
      again();
      undo();
      const came = await run();
      say('undone', what, came);
      expect(came).not.toEqual(GOOD);
    });
  });
});
