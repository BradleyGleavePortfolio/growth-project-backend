/* LO round 1 attack test for NEEDS-ANSWER-BE. Not for merge. */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { type ExecutionContext, type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import {
  buildBriefPrompt,
  buildFallbackNarrative,
  CoachBriefService,
} from '../../src/coach/brief/coach-brief.service';
import type { BriefContext, BriefMode } from '../../src/coach/brief/coach-brief.types';
import { loadHomeDay } from '../../src/coach/command-center/coach-home-day';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { MessagesSafetyService } from '../../src/messages-safety/messages-safety.service';
import { MessagingModule } from '../../src/messaging/messaging.module';
import { MessageReceivedEmitter } from '../../src/notifications/emitters/message-received.emitter';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { SchedulingAccessService } from '../../src/scheduling/scheduling-access.service';
import { SchedulingOpenSlotsService } from '../../src/scheduling/scheduling-open-slots.service';
import { SchedulingSessionLifecycleService } from '../../src/scheduling/scheduling-session-lifecycle.service';
import { TimeOffersService } from '../../src/scheduling/time-offer';
import { SupabaseService } from '../../src/supabase/supabase.service';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { MessagingInboxService } from '../../src/messaging/messaging-inbox.service';
import { MessagingService } from '../../src/messaging/messaging.service';

jest.mock('jose', () => ({ createRemoteJWKSet: jest.fn(), jwtVerify: jest.fn(), errors: {} }));

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('lo-needs-answer: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

/** Minute 0 of every case. */
const T0 = Date.parse('2026-12-22T09:00:00.000Z');
const at = (minute: number) => new Date(T0 + minute * 60_000);
const iso = (minute: number) => at(minute).toISOString();

type Waits = { count: number; since: string; last_at: string; last_message_id: string };
type Waiting = Record<string, Waits>;
/**
 * One line of a chat, `<who or what>@<minute><marks>`. Marks: r read a minute later; x deleted; e edited an hour later.
 */
type Line = [by: string, minute: number, marks: string];
const linesOf = (chat: string): Line[] =>
  [...chat.matchAll(/(\w+)@(-?[\d.]+)([a-z]*)/g)].map((m) => [m[1], Number(m[2]), m[3]]);

(DB_URL ? describe : describe.skip)('LO round 1, NEEDS-ANSWER-BE: who still waits', () => {
  const db = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const prisma = cast<PrismaService>(db);
  const [H, S, N] = [randomUUID(), randomUUID(), randomUUID()];
  let app: INestApplication;
  let url = '';

  const person = async (role: 'coach' | 'student', coach_id: string | null, id = randomUUID()) => {
    await db.user.create({
      data: {
        id,
        supabase_id: id,
        email: `nab-${id}`,
        name: `Test ${id.slice(0, 4)}`,
        role,
        coach_id,
      },
    });
    return id;
  };
  /** A client of `coach`; with `team`, S works with them too. */
  const client = async (coach = H, team = false) => {
    const id = await person('student', coach);
    if (team) {
      await db.subCoachAssignment.create({
        data: { head_coach_id: coach, sub_coach_id: S, client_id: id },
      });
    }
    return id;
  };
  /** Writes one line in `who`'s thread with `coach`; the id of the message. */
  const say = async (who: string, line: string, coach = H) => {
    const [[by, minute, marks]] = linesOf(line);
    const sender_id = by === 'client' ? who : by === 'team' ? S : by === 'gone' ? null : coach;
    const has = (mark: string) => marks.includes(mark);
    const automated_by = { welcome: 'coach_welcome', package: 'package_message' }[by] ?? null;
    const { id } = await db.coachMessage.create({
      data: {
        coach_id: coach,
        client_id: who,
        sender_id,
        body: by === 'voice' || by === 'card' || has('x') ? null : line,
        created_at: at(minute),
        read_at: has('r') ? at(minute + 1) : null,
        automated_by,
        voice_url: by === 'voice' ? 'voice/a.m4a' : null,
        ai_draft_id: by === 'roman' ? randomUUID() : null,
        deleted_at: has('x') ? at(minute + 1) : null,
        edited_at: has('e') ? at(minute + 60) : null,
        ...(by === 'card' ? { card: { create: { card_type: 'workout', snapshot: {} } } } : {}),
      },
    });
    if (by === 'broadcast') {
      const words = { body: 'To everyone', segment: {} };
      const run = await db.coachBroadcast.create({
        data: {
          coach_id: coach,
          timezone: 'UTC',
          ...words,
          runs: { create: { run_key: id, scheduled_for: at(minute), ...words } },
        },
        select: { id: true, runs: { select: { id: true } } },
      });
      await db.coachBroadcastDelivery.create({
        data: { run_id: run.runs[0].id, broadcast_id: run.id, recipient_id: who, message_id: id },
      });
    }
    return id;
  };

  const call = async (who: string, role: 'coach' | 'student', path: string, body?: object) => {
    const res = await fetch(`${url}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-person': who, 'x-role': role, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: res.status, body: cast<Record<string, unknown>>(await res.json()) };
  };
  const unread = async (coach: string) =>
    (await call(coach, 'coach', '/coach/messages/unread-count')).body;
  const list = async (coach: string) => cast<Waiting>((await unread(coach)).unanswered_by_client);
  const read = (coach: string, who: string) =>
    call(coach, 'coach', `/coach/clients/${who}/messages/read`, {});
  const done = (coach: string, who: string, up_to_message_id: string) =>
    call(coach, 'coach', `/coach/clients/${who}/messages/done`, { up_to_message_id });
  const inbox = async (coach: string) => {
    const rows = cast<Array<{ client_id: string; unanswered?: Waits | null }>>(
      (await call(coach, 'coach', '/coach/messages/inbox?limit=100')).body.items,
    );
    return new Map(rows.map((r) => [r.client_id, r.unanswered]));
  };
  const brief = async (coach: string, ids: string[], mode: BriefMode = 'solo_coach') =>
    cast<{
      context: BriefContext;
      unreadThreads: Array<{ client_id: string; message_preview: string }>;
    }>(
      await Object.assign(Object.create(CoachBriefService.prototype), {
        prisma: db,
      }).aggregateSoloContext(coach, ids, 'UTC', '2026-12-23', mode),
    );
  const block = (blocker_id: string, blocked_id: string) =>
    db.userBlock.create({ data: { blocker_id, blocked_id } });

  beforeAll(async () => {
    process.env.FEATURE_MESSAGING_CORE_V2 = 'true';
    await person('coach', null, H);
    await person('coach', null, N);
    await person('coach', H, S);
    await db.teamSubCoachAssignment.create({ data: { head_coach_id: H, sub_coach_id: S } });
    const quiet = () =>
      new Proxy<Record<PropertyKey, unknown>>(
        {},
        { get: (t, k) => (k === 'then' ? undefined : (t[k] ??= jest.fn(async () => undefined))) },
      );
    const module = await Test.createTestingModule({
      controllers: Reflect.getMetadata('controllers', MessagingModule),
      providers: [
        ...Reflect.getMetadata('providers', MessagingModule),
        { provide: PrismaService, useValue: db },
        MessagesSafetyService,
        SubCoachScopeService,
        SchedulingAccessService,
        SchedulingOpenSlotsService,
        SchedulingSessionLifecycleService,
        TimeOffersService,
      ],
    })
      .useMocker(quiet)
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          const req = ctx.switchToHttp().getRequest();
          req.user = { id: req.headers['x-person'], role: req.headers['x-role'] };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
  }, 60_000);
  afterEach(() => {
    process.env.FEATURE_MESSAGING_CORE_V2 = 'true';
  });
  afterAll(async () => {
    delete process.env.FEATURE_MESSAGING_CORE_V2;
    await app?.close();
    await db.$disconnect();
  });


  const ringOf = async (coach: string, owner: string, ids: string[], now: Date) =>
    (
      await loadHomeDay(
        prisma,
        { coachId: coach, ownerCoachId: owner, clientIds: ids, habits: [], workouts: [], weighIns: [], needsYou: [] },
        'UTC',
        now,
      )
    ).rings.replies;

  // 1. The rule as a table of my own: what came last x read or not x where Done stands.
  const LAST: Array<[what: string, line: string, answers: boolean]> = [
    ['nothing', '', false],
    ['head coach, text', 'head@10', true],
    ['team member', 'team@10', true],
    ['approved Roman draft', 'roman@10', true],
    ['voice', 'voice@10', true],
    ['card', 'card@10', true],
    ['a gone account', 'gone@10', true],
    ['welcome', 'welcome@10', false],
    ['package message', 'package@10', false],
    ['broadcast copy', 'broadcast@10', false],
    ['deleted answer', 'head@10x', false],
  ];
  const DONE: Array<[what: string, on: number | null]> = [
    ['no Done', null],
    ['Done on an older message', 0],
    ['Done on the last message', 5],
  ];
  it('the table: 11 last events x read or unread x 3 places of Done', async () => {
    const coach = H;
    const cases: Array<{ name: string; who: string; waits: boolean; last: string }> = [];
    for (const [what, line, answers] of LAST)
      for (const readMark of ['', 'r'])
        for (const [doneName, on] of DONE) {
          const who = await client(coach, true);
          const first = await say(who, `client@0${readMark}`);
          const last = await say(who, `client@5${readMark}`);
          if (line) await say(who, line);
          if (on !== null) await done(coach, who, on === 0 ? first : last);
          cases.push({ name: `${what} / ${readMark || 'unread'} / ${doneName}`, who, last, waits: !answers && on !== 5 });
        }
    const seen = await list(coach);
    const rows = await inbox(coach);
    const said = await brief(coach, cases.map((c) => c.who));
    const inBrief = new Set(said.unreadThreads.map((t) => t.client_id));
    const wrong = cases.filter(
      (c) => c.who in seen !== c.waits || (rows.get(c.who) !== null) !== c.waits || inBrief.has(c.who) !== c.waits,
    );
    expect(wrong.map((c) => c.name)).toEqual([]);
    expect(cases).toHaveLength(66);
    expect(said.context.unread_messages).toBe(cases.filter((c) => c.waits).length);
    for (const c of cases) if (c.waits) expect(seen[c.who].last_message_id).toBe(c.last);
  }, 120_000);

  // 2. Random chats against an oracle written from the PR body's words, not from the SQL.
  it('200 random chats: the list, the inbox and the brief agree with an oracle, for both readers, with and without blocks', async () => {
    let seed = 20261224;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * n);
    };
    const kinds = ['client', 'client', 'client', 'client', 'client', 'client', 'client', 'client', 'client', 'head', 'team', 'gone', 'roman', 'voice', 'card', 'welcome', 'package', 'broadcast'];
    type Ev = { by: string; ms: number; x: boolean; id: string };
    const chats = new Map<string, { evs: Ev[]; done: number | null }>();
    const T1 = T0 + 200 * 60_000;
    for (let i = 0; i < 200; i += 1) {
      const who = await client(H, true);
      const evs: Ev[] = [];
      const n = rnd(9);
      for (let k = 0; k < n; k += 1) {
        const by = kinds[rnd(kinds.length)];
        const x = rnd(6) === 0;
        const minute = 200 + rnd(12) / 60_000; // twelve milliseconds: ties are common
        const id = await say(who, `${by}@${minute.toFixed(8)}${x ? 'x' : ''}${rnd(2) ? 'r' : ''}`);
        const row = await db.coachMessage.findUniqueOrThrow({ where: { id } });
        evs.push({ by, ms: row.created_at.getTime(), x, id });
      }
      let doneAt: number | null = null;
      for (let d = rnd(3); d > 0; d -= 1) {
        const mine = evs.filter((e) => e.by === 'client' && !e.x);
        if (!mine.length) break;
        const pick = mine[rnd(mine.length)];
        expect((await done(rnd(2) ? H : S, who, pick.id)).status).toBe(201);
        doneAt = Math.max(doneAt ?? 0, pick.ms);
      }
      chats.set(who, { evs, done: doneAt });
    }
    const human: Record<string, string | null> = { head: H, team: S, gone: null, roman: H, voice: H, card: H };
    const oracle = (reader: string, blocked: Array<[string, string]>) => {
      const hides = (id: string | null) =>
        blocked.some(([a, b]) => (a === reader && b === id) || (b === reader && a === id));
      const out: Record<string, { count: number; since: string; last_at: string; ids: string[] }> = {};
      for (const [who, { evs, done: d }] of chats) {
        if (hides(who)) continue;
        const answers = evs.filter((e) => e.by in human && !e.x && !hides(human[e.by])).map((e) => e.ms);
        const from = Math.max(-1, d ?? -1, ...answers);
        const waits = evs.filter((e) => e.by === 'client' && !e.x && e.ms > from).map((e) => e.ms).sort();
        if (!waits.length) continue;
        const top = waits[waits.length - 1];
        out[who] = {
          count: waits.length,
          since: new Date(waits[0]).toISOString(),
          last_at: new Date(top).toISOString(),
          ids: evs.filter((e) => e.by === 'client' && !e.x && e.ms === top).map((e) => e.id),
        };
      }
      return out;
    };
    const ids = [...chats.keys()];
    const compare = async (label: string, blocked: Array<[string, string]>) => {
      for (const [reader, mode] of [
        [H, 'solo_coach'],
        [S, 'sub_coach'],
      ] as Array<[string, BriefMode]>) {
        const want = oracle(reader, blocked);
        const got = await list(reader);
        const wrong = ids.filter((id) => {
          const [g, w] = [got[id], want[id]];
          if (!g || !w) return !!g !== !!w;
          return g.count !== w.count || g.since !== w.since || g.last_at !== w.last_at || !w.ids.includes(g.last_message_id);
        });
        expect([label, mode, wrong.map((id) => ({ got: got[id], want: want[id], evs: chats.get(id) }))]).toEqual([label, mode, []]);
        const words = await brief(reader, ids, mode);
        const wanted = ids.filter((id) => want[id]).sort();
        // At most 100 rows of a kind: compare the count up to the cap and the names within it.
        expect(words.context.unread_messages).toBe(Math.min(100, wanted.length));
        expect(words.unreadThreads.every((t) => t.client_id in want)).toBe(true);
        console.log(`LO oracle ${label} ${mode}: ${wanted.length} of ${ids.length} wait, brief ${words.context.unread_messages}`);
      }
    };
    await compare('no block', []);
    const pair = await block(H, S);
    await compare('head blocks team member', [[H, S]]);
    await db.userBlock.delete({ where: { id: pair.id } });
    const some = ids.slice(0, 40);
    const pairs = await Promise.all(some.map((id, i) => (i % 2 ? block(H, id) : block(id, S))));
    await compare('some clients in a block', some.map((id, i) => (i % 2 ? [H, id] : [id, S])));
    await db.userBlock.deleteMany({ where: { id: { in: pairs.map((p) => p.id) } } });
    expect(T1).toBeGreaterThan(T0);
  }, 240_000);

  // 3. The mixed day, over the real routes only.
  it('a coach with 30 clients and a mixed day: after each step the list, the inbox and the brief name the same people', async () => {
    const coach = await person('coach', null);
    const ids: string[] = [];
    for (let i = 0; i < 30; i += 1) ids.push(await client(coach));
    const write = async (i: number, body: string) =>
      String((await call(ids[i], 'student', '/messages', { body })).body.id);
    const send = (i: number, body: object) => call(coach, 'coach', `/coach/clients/${ids[i]}/messages`, body);
    const log: string[] = [];
    const after = async (step: string, waiting: number[]) => {
      const all = await unread(coach);
      const seen = cast<Waiting>(all.unanswered_by_client);
      const rows = await inbox(coach);
      const { context, unreadThreads } = await brief(coach, ids);
      const names = (keys: string[]) => keys.map((k) => ids.indexOf(k)).sort((a, b) => a - b);
      const ring = await ringOf(coach, coach, ids, new Date(Date.now() + 1000));
      log.push(`${step} | list ${names(Object.keys(seen))} | brief ${context.unread_messages} | badge ${all.total} | ring ${ring.answered}/${ring.received}`);
      expect([step, names(Object.keys(seen))]).toEqual([step, waiting]);
      expect([step, names([...rows].filter(([, u]) => u).map(([k]) => k))]).toEqual([step, waiting]);
      expect([step, names(unreadThreads.map((t) => t.client_id))]).toEqual([step, waiting]);
      expect(context.unread_messages).toBe(waiting.length);
      return { seen, context };
    };
    await after('empty morning', []);
    for (let i = 0; i < 8; i += 1) await write(i, `Question ${i}`);
    await after('eight wrote', [0, 1, 2, 3, 4, 5, 6, 7]);
    for (let i = 0; i < 6; i += 1) expect((await read(coach, ids[i])).status).toBe(201);
    await after('read six', [0, 1, 2, 3, 4, 5, 6, 7]);
    expect((await send(0, { body: 'Yes' })).status).toBe(201);
    expect((await send(1, { body: 'Friday' })).status).toBe(201);
    await after('answered two', [2, 3, 4, 5, 6, 7]);
    const voice = {
      url: `${(process.env.SUPABASE_URL ?? 'https://files.example.com').replace(/\/$/, '')}/storage/v1/object/public/${process.env.SUPABASE_VOICE_BUCKET ?? 'voice-notes'}/${coach}/a.m4a`,
      duration_sec: 4,
      size_bytes: 4000,
      content_type: 'audio/m4a',
    };
    const spoken = await send(2, { voice });
    expect([spoken.status, spoken.body]).toEqual([201, expect.anything()]);
    await after('one by voice', [3, 4, 5, 6, 7]);
    const kind = randomUUID();
    await db.sessionType.create({ data: { id: kind, coach_id: coach, name: 'Call', duration_minutes: 30 } });
    await db.coachAvailability.createMany({
      data: [0, 1, 2, 3, 4, 5, 6].map((day_of_week) => ({ coach_id: coach, day_of_week, start_minute: 0, end_minute: 1440 })),
    });
    const start = new Date(Math.ceil(Date.now() / 86_400_000 + 3) * 86_400_000 + 36_000_000);
    const offer = await call(coach, 'coach', `/coach/clients/${ids[3]}/time-offers`, {
      session_type_id: kind,
      starts: [start.toISOString()],
      client_message_id: randomUUID(),
    });
    expect(offer.status).toBe(201);
    await after('offered times to one', [4, 5, 6, 7]);
    const now = await list(coach);
    expect((await done(coach, ids[4], now[ids[4]].last_message_id)).body).toEqual({ unanswered: null });
    await after('Done on one', [5, 6, 7]);
    await write(0, 'And Saturday?');
    await after('one writes again', [0, 5, 6, 7]);
    await write(1, 'thanks');
    const { seen } = await after('one says thanks', [0, 1, 5, 6, 7]);
    expect((await done(coach, ids[1], seen[ids[1]].last_message_id)).body).toEqual({ unanswered: null });
    await after('Done on the thanks', [0, 5, 6, 7]);
    // The coach takes the offer back: client 3 asked and has no answer again.
    process.env.FEATURE_MESSAGING_CORE_V2 = 'true';
    const res = await fetch(`${url}/coach/clients/${ids[3]}/messages/${offer.body.id}`, {
      method: 'DELETE',
      headers: { 'x-person': coach, 'x-role': 'coach' },
    });
    expect(res.status).toBe(200);
    const end = await after('the offer is deleted', [0, 3, 5, 6, 7]);
    // Only read, never answered: 5. Not opened: 6 and 7. Nobody is forgotten.
    for (const i of [0, 1, 2, 3, 4, 5, 6, 7]) await read(coach, ids[i]);
    const last = await after('every chat opened', [0, 3, 5, 6, 7]);
    expect((await unread(coach)).total).toBe(0);
    console.log(`LO day\n${log.join('\n')}`);
    // What Roman is told to write from: nobody is unread, and the prompt says so with the word unread.
    const prompt = buildBriefPrompt(last.context);
    console.log(`LO prompt: ${prompt.split('\n').find((l) => l.startsWith('Unread messages'))} while the unread total is 0; the fixed text says: ${buildFallbackNarrative(last.context)}`);
    expect(end.context.unread_messages).toBe(5);
  }, 120_000);

  // 4. Where the Replies ring and the list part.
  it('the ring and the list: every case in which the two differ', async () => {
    const own = await client(S);
    const cases: Array<[name: string, lines: string[], tapDone: boolean]> = [
      ['answered by a gone account', ['client@0r', 'gone@2'], false],
      ['answer in the same millisecond', ['client@0r', 'head@0'], false],
      ['Done and no answer', ['client@0r'], true],
      ['two questions, answered between', ['client@0r', 'head@1', 'client@2'], false],
      ['asked yesterday, answered today', ['client@-900r', 'head@2'], false],
      ['asked yesterday, not answered', ['client@-900r'], false],
      ['answered yesterday, broadcast today', ['client@-900r', 'head@-890', 'broadcast@2'], false],
    ];
    const out: string[] = [];
    for (const [name, lines, tap] of cases) {
      const who = await client();
      let first = '';
      for (const line of lines) {
        const id = await say(who, line);
        first = first || id;
      }
      if (tap) await done(H, who, first);
      const ring = await ringOf(H, H, [who], at(10));
      out.push(`${name}: ring ${ring.answered} of ${ring.received} today, list ${who in (await list(H)) ? 'waits' : 'does not wait'}`);
    }
    await say(own, 'client@0r', S);
    const ring = await ringOf(S, H, [own], at(10));
    out.push(`a team member's own client: ring ${ring.answered} of ${ring.received}, list ${own in (await list(S)) ? 'waits' : 'does not wait'}, badge ${cast<Record<string, number>>((await unread(S)).by_client)[own] ?? 0}`);
    console.log(`LO ring\n${out.join('\n')}`);
    expect(out).toHaveLength(8);
  });

  // 5. Done.
  it('Done: 24 at once in any order end on the newest, in one row; mute and pin before and after stay apart', async () => {
    const who = await client(H, true);
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) ids.push(await say(who, `client@${i}`));
    const order = [...ids, ...ids].sort(() => Math.random() - 0.5);
    const answers = await Promise.all(order.map((id, i) => done(i % 2 ? H : S, who, id)));
    expect(new Set(answers.map((a) => a.status))).toEqual(new Set([201]));
    const rows = await db.coachThreadState.findMany({ where: { client_id: who } });
    expect(rows.map((r) => [r.user_id, r.done_up_to, r.muted_until, r.pinned_at])).toEqual([[H, at(11), null, null]]);
    expect(who in (await list(H))).toBe(false);
    const put = async (me: string, path: string, body: object) =>
      (
        await fetch(`${url}/coach/clients/${who}/messages/${path}`, {
          method: 'PUT',
          headers: { 'x-person': me, 'x-role': 'coach', 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      ).status;
    expect([await put(H, 'mute', { duration: '8h' }), await put(H, 'inbox-pin', { pinned: true })]).toEqual([200, 200]);
    const later = await say(who, 'client@20');
    expect(Object.keys(await list(H))).toContain(who); // a muted, pinned chat waits as well
    expect((await done(S, who, later)).body).toEqual({ unanswered: null });
    let row = await db.coachThreadState.findFirstOrThrow({ where: { client_id: who, user_id: H } });
    expect([row.done_up_to, row.muted_until !== null, row.pinned_at !== null]).toEqual([at(20), true, true]);
    expect([await put(H, 'mute', { duration: 'off' }), await put(H, 'inbox-pin', { pinned: false })]).toEqual([200, 200]);
    row = await db.coachThreadState.findFirstOrThrow({ where: { client_id: who, user_id: H } });
    expect([row.done_up_to, row.muted_until, row.pinned_at]).toEqual([at(20), null, null]);
    expect((await db.coachMessage.count({ where: { client_id: who, read_at: { not: null } } }))).toBe(0);
    expect(who in (await list(H))).toBe(false);
  }, 60_000);

  it('Done late: the coach saw the first message, the client wrote on, then deleted what the coach saw', async () => {
    const who = await client();
    const first = await say(who, 'client@0r');
    const second = await say(who, 'client@1');
    expect((await done(H, who, first)).body).toMatchObject({ unanswered: { count: 1, last_message_id: second } });
    await db.coachMessage.update({ where: { id: second }, data: { deleted_at: at(3), body: null } });
    const gone = await done(H, who, second);
    console.log(`LO done on a message deleted meanwhile: ${gone.status} ${String(gone.body.code)}; the list ${who in (await list(H)) ? 'keeps' : 'drops'} the client`);
    expect(who in (await list(H))).toBe(false);
    // A Done of long ago never hides a new question, and a late one after an answer hides nothing newer.
    await say(who, 'head@5');
    const third = await say(who, 'client@6');
    expect((await done(H, who, first)).body).toMatchObject({ unanswered: { count: 1, last_message_id: third } });
  });

  // 6. The earlier fields: the routes against the untouched services under them.
  it('every field of the two answers but the new one is what the untouched service says', async () => {
    const [svc, box] = [app.get(MessagingService), app.get(MessagingInboxService)];
    for (const coach of [H, S, N]) {
      const { unanswered_by_client, ...rest } = await unread(coach);
      expect(unanswered_by_client).toBeDefined();
      expect(rest).toEqual(JSON.parse(JSON.stringify(await svc.unreadCountForCoach(coach))));
      for (const query of ['', '?limit=3', '?filter=unread&limit=100']) {
        const { items, ...page } = (await call(coach, 'coach', `/coach/messages/inbox${query}`)).body;
        const q = query.includes('filter') ? { filter: 'unread' as const, limit: 100 } : query ? { limit: 3 } : {};
        const plain = JSON.parse(JSON.stringify(await box.inboxForCoach(coach, q)));
        const stripped = cast<Array<Record<string, unknown>>>(items).map(({ unanswered, ...r }) => {
          expect(unanswered === null || typeof unanswered === 'object').toBe(true);
          return r;
        });
        expect({ items: stripped, ...page }).toEqual(plain);
      }
    }
  }, 60_000);
});
