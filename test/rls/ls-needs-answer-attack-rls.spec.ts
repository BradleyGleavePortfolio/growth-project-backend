/**
 * NEEDS-ANSWER-BE (#DYN-D1 op 1): a client the coach has read and not answered stays on the coach's Needs you list
 * until a person on the coach's side answers or taps Done. The one rule is src/messaging/unanswered.ts; its readers are
 * GET /coach/messages/unread-count, GET /coach/messages/inbox, POST /coach/clients/:id/messages/done and the brief.
 *
 * The real coach and client chat routes run over real HTTP on a replayed Postgres, with the real services, scope and
 * block rules and the app's pipe and filter; only the sign-in, pushes, pings and analytics are replaced. Made-up people:
 * head coach H with team member S, coach N, and one client per case. Runs in rls-live-tests.
 * Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { type ExecutionContext, type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import {
  buildFallbackNarrative,
  CoachBriefService,
} from '../../src/coach/brief/coach-brief.service';
import type { BriefContext, BriefMode } from '../../src/coach/brief/coach-brief.types';
import { loadHomeDay } from '../../src/coach/command-center/coach-home-day';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { MessagesSafetyService } from '../../src/messages-safety/messages-safety.service';
import { MessagingModule } from '../../src/messaging/messaging.module';
import { MessagingService } from '../../src/messaging/messaging.service';
import { UnansweredService } from '../../src/messaging/unanswered';
import { MessagingInboxService } from '../../src/messaging/messaging-inbox.service';
import { executeErasureManifest } from '../../src/account-deletion/account-deletion.manifest';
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

jest.mock('jose', () => ({ createRemoteJWKSet: jest.fn(), jwtVerify: jest.fn(), errors: {} }));

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('unanswered-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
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

(DB_URL ? describe : describe.skip)('LS attack: who vanishes, who stays', () => {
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

  // ---------------------------------------------------------------- LS seat
  /** The rule written again in plain code from the PR's words, read from the rows. */
  type Row = { sender_id: string | null; created_at: Date; deleted_at: Date | null; automated_by: string | null; id: string; broadcast_delivery: { id: string } | null };
  const byHand = async (reader: string, who: string) => {
    const u = await db.user.findUniqueOrThrow({ where: { id: who } });
    const blocks = await db.userBlock.findMany({ where: { OR: [{ blocker_id: reader }, { blocked_id: reader }] } });
    const shut = new Set(blocks.map((b) => (b.blocker_id === reader ? b.blocked_id : b.blocker_id)));
    if (shut.has(who)) return undefined;
    const rows: Row[] = await db.coachMessage.findMany({
      where: { coach_id: u.coach_id, client_id: who },
      select: { id: true, sender_id: true, created_at: true, deleted_at: true, automated_by: true, broadcast_delivery: { select: { id: true } } },
    });
    const state = await db.coachThreadState.findFirst({ where: { user_id: u.coach_id!, coach_id: u.coach_id!, client_id: who } });
    let upTo = state?.done_up_to?.getTime() ?? -Infinity;
    for (const r of rows) {
      const person = r.sender_id !== who && !r.deleted_at && !r.automated_by && !r.broadcast_delivery && !(r.sender_id && shut.has(r.sender_id));
      if (person) upTo = Math.max(upTo, r.created_at.getTime());
    }
    const waits = rows.filter((r) => r.sender_id === who && !r.deleted_at && r.created_at.getTime() > upTo)
      .sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || (a.id < b.id ? -1 : 1));
    if (waits.length === 0) return undefined;
    const last = waits[waits.length - 1];
    return { count: waits.length, since: waits[0].created_at.toISOString(), last_at: last.created_at.toISOString(), last_message_id: last.id };
  };
  const ring = async (reader: string, who: string, now: Date) =>
    (await loadHomeDay(prisma, { coachId: reader, ownerCoachId: H, clientIds: [who], habits: [], workouts: [], weighIns: [], needsYou: [] }, 'UTC', now)).rings.replies;

  it('LS1 random chats: the list, the inbox, the brief and the rule written by hand say the same for both readers', async () => {
    let seed = 1369;
    const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
    const kinds = ['client', 'client', 'client', 'client', 'head', 'team', 'roman', 'voice', 'card', 'gone', 'welcome', 'package', 'broadcast'];
    const people: string[] = [];
    for (let i = 0; i < 120; i += 1) {
      const who = await client(H, true);
      people.push(who);
      const mine: string[] = [];
      for (let k = 0; k < 1 + rnd(8); k += 1) {
        const kind = kinds[rnd(kinds.length)];
        const marks = (rnd(2) ? 'r' : '') + (rnd(6) === 0 ? 'x' : '');
        const id = await say(who, `${kind}@${rnd(6)}${marks}`);
        if (kind === 'client' && !marks.includes('x')) mine.push(id);
      }
      if (mine.length && rnd(3) === 0) expect((await done(rnd(2) ? H : S, who, mine[rnd(mine.length)])).status).toBe(201);
    }
    const wrong: unknown[] = [];
    let waiting = 0;
    for (const shut of [false, true]) {
      const pair = shut ? await block(S, H) : null;
      for (const reader of [H, S]) {
        const seen = await list(reader);
        const rows = await inbox(reader);
        const b = await brief(reader, people, reader === S ? 'sub_coach' : 'solo_coach');
        const inBrief = new Set(b.unreadThreads.map((t) => t.client_id));
        for (const who of people) {
          const hand = await byHand(reader, who);
          if (hand) waiting += 1;
          if (JSON.stringify(seen[who]) !== JSON.stringify(hand)) wrong.push(['list', shut, reader === H, seen[who], hand]);
          if (rows.has(who) && JSON.stringify(rows.get(who) ?? undefined) !== JSON.stringify(hand)) wrong.push(['inbox', shut, rows.get(who), hand]);
          if (inBrief.has(who) !== (hand !== undefined)) wrong.push(['brief', shut, inBrief.has(who), hand]);
        }
        console.log('LS1', { shut, reader: reader === H ? 'head' : 'team', keys: Object.keys(seen).length, brief: b.context.unread_messages });
      }
      if (pair) await db.userBlock.delete({ where: { id: pair.id } });
    }
    console.log('LS1 waiting rows compared', waiting);
    expect(wrong).toEqual([]);
  });

  it('LS2 the ring and the list on the same chats: every case in which they differ', async () => {
    const cases = ['client@0r head@2', 'client@0r gone@2', 'client@0 head@0', 'client@0r head@2 client@4', 'client@-2000r head@2', 'client@0r head@-2000', 'client@0r card@2x', 'client@0r client@3 team@2'];
    const out: unknown[] = [];
    for (const chat of cases) {
      const who = await client(H, true);
      for (const [line] of chat.matchAll(/\S+/g)) await say(who, line);
      const r = await ring(H, who, at(30));
      const l = (await list(H))[who]?.count ?? 0;
      out.push({ chat, ringOpen: r.received - r.answered, listOpen: l });
    }
    const doneOne = await client();
    await done(H, doneOne, await say(doneOne, 'client@0r'));
    const r = await ring(H, doneOne, at(30));
    out.push({ chat: 'client@0r Done', ringOpen: r.received - r.answered, listOpen: (await list(H))[doneOne]?.count ?? 0 });
    console.log('LS2', JSON.stringify(out, null, 1));
  });

  it('LS3 two in the same millisecond', async () => {
    const [a, b] = [await client(), await client()];
    // The coach's answer and the client's words carry the same millisecond.
    await say(a, 'client@0');
    await say(a, 'head@0');
    // Done on the first of two with the same millisecond.
    const first = await say(b, 'client@0');
    const twin = await say(b, 'client@0');
    const before = (await list(H))[b];
    const { body } = await done(H, b, first);
    console.log('LS3', { answerSameMs: a in (await list(H)), before: before.count, newestIsLarger: before.last_message_id === [first, twin].sort()[1], doneOnFirst: body });
  });

  it('LS4 the author of a broadcast deletes the account: does a client who waits vanish?', async () => {
    const who = await client(H, true);
    const own = await person('coach', H);
    await db.teamSubCoachAssignment.create({ data: { head_coach_id: H, sub_coach_id: own } });
    await say(who, 'client@0r');
    // A copy of the team member's broadcast, as the dispatcher writes it.
    const words = { body: 'To everyone', segment: {} };
    const m = await db.coachMessage.create({ data: { coach_id: H, client_id: who, sender_id: own, body: 'To everyone', created_at: at(5) } });
    const bc = await db.coachBroadcast.create({
      data: { coach_id: H, author_user_id: own, timezone: 'UTC', ...words, runs: { create: { run_key: m.id, scheduled_for: at(5), ...words } } },
      select: { id: true, runs: { select: { id: true } } },
    });
    await db.coachBroadcastDelivery.create({ data: { run_id: bc.runs[0].id, broadcast_id: bc.id, recipient_id: who, message_id: m.id } });
    const before = who in (await list(H));
    const me = await db.user.findUniqueOrThrow({ where: { id: own } });
    await db.$transaction((tx) => executeErasureManifest(tx, { userId: own, email: me.email, tombstoneEmail: `gone-${own}`, now: new Date() }), { timeout: 50_000 });
    const copy = await db.coachMessage.findUnique({ where: { id: m.id }, select: { sender_id: true, deleted_at: true, automated_by: true, broadcast_delivery: { select: { id: true } } } });
    console.log('LS4', { before, after: who in (await list(H)), copy });
  });

  it('LS5 Done with an id the client has just deleted, while an older one waits', async () => {
    const who = await client();
    const old = await say(who, 'client@0r');
    const newest = await say(who, 'client@1');
    await db.coachMessage.update({ where: { id: newest }, data: { deleted_at: at(2), body: null } });
    const answer = await done(H, who, newest);
    console.log('LS5', { answer, still: (await list(H))[who]?.last_message_id === old });
    expect((await done(H, who, old)).body).toEqual({ unanswered: null });
  });

  it('LS6 thirty Dones at once on eight connections, and mute beside them: the newest stands', async () => {
    const wide = Array.from({ length: 8 }, () => new PrismaClient({ datasources: { db: { url: DB_URL } } }));
    const taps = wide.map((c) => new UnansweredService(cast<PrismaService>(c), app.get(SubCoachScopeService)));
    try {
      for (let round = 0; round < 5; round += 1) {
        const who = await client(H, true);
        const ids: string[] = [];
        for (let i = 0; i < 32; i += 1) ids.push(await say(who, `client@${i}`));
        const thread = (i: number) => ({ coachId: H, clientId: who, actorId: i % 2 ? H : S, actorSide: 'coach' as const, otherPartyId: who });
        const key = { user_id: H, coach_id: H, client_id: who };
        const answers = await Promise.allSettled([
          ...ids.map((id, i) => taps[i % 8].done(thread(i), ids[(i * 13) % 32] ?? id)),
          wide[7].coachThreadState.upsert({ where: { CoachThreadState_user_thread_key: key }, create: { ...key, muted_until: at(50) }, update: { muted_until: at(50) } }),
        ]);
        const rows = await db.coachThreadState.findMany({ where: { client_id: who } });
        const bad = answers.flatMap((a) => (a.status === 'rejected' ? [String(a.reason).slice(0, 300)] : []));
        console.log('LS6', { rows: rows.length, up: rows[0]?.done_up_to, muted: rows[0]?.muted_until, bad });
        expect(rows).toHaveLength(1);
        expect(rows[0].done_up_to).toEqual(at(31));
      }
    } finally {
      for (const c of wide) await c.$disconnect();
    }
  });

  it('LS7 the team: seat taken away, delegation closed, moved and moved back', async () => {
    const T = await person('coach', H);
    const seat = await db.teamSubCoachAssignment.create({ data: { head_coach_id: H, sub_coach_id: T } });
    const who = await client(H);
    const over = await db.subCoachAssignment.create({ data: { head_coach_id: H, sub_coach_id: T, client_id: who } });
    const id = await say(who, 'client@0r');
    const log: unknown[] = [who in (await list(T))];
    await db.subCoachAssignment.update({ where: { id: over.id }, data: { unassigned_at: new Date() } });
    log.push([who in (await list(T)), (await done(T, who, id)).status, who in (await list(H))]);
    await db.subCoachAssignment.update({ where: { id: over.id }, data: { unassigned_at: null } });
    await db.teamSubCoachAssignment.update({ where: { id: seat.id }, data: { archived_at: new Date() } });
    log.push([who in (await list(T)), (await done(T, who, id)).status, who in (await list(H))]);
    // Moved to N, Done there, and back to H: the words H never answered are there again.
    await db.user.update({ where: { id: who }, data: { coach_id: N } });
    const other = await say(who, 'client@5', N);
    log.push([who in (await list(H)), (await done(N, who, other)).body]);
    await db.user.update({ where: { id: who }, data: { coach_id: H } });
    log.push([(await list(H))[who]?.last_message_id === id, who in (await list(N))]);
    // Done of another coach's client with an id of one's own client, and the other way round.
    const mine = await client(N);
    const mineId = await say(mine, 'client@0', N);
    log.push([(await done(N, who, mineId)).status, (await done(N, mine, id)).status, (await done(H, who, mineId)).status]);
    log.push(await db.coachThreadState.count({ where: { client_id: mine } }));
    console.log('LS7', JSON.stringify(log));
    // A team member who is a client's own coach (a team move hands the client over).
    const direct = await client(S);
    const d = await say(direct, 'client@0r', S);
    const wire = await unread(S);
    const b = await brief(S, await Object.assign(Object.create(CoachBriefService.prototype), { prisma: db }).resolveClientScope(S, 'sub_coach'), 'sub_coach');
    console.log('LS7 own client of a team member', { list: direct in cast<Waiting>(wire.unanswered_by_client), brief: b.unreadThreads.some((t) => t.client_id === direct), done: (await done(S, direct, d)).status, after: direct in (await list(S)) });
  });

  it('LS8 every answer a client gets, before and after Done, is the same to the letter', async () => {
    const who = await client(H, true);
    const id = await say(who, 'client@0r');
    await say(who, 'welcome@1');
    const paths = ['/messages', '/messages?limit=5', '/messages/inbox', '/messages/unread-count', '/messages/pins', '/messages/coach-review', '/messages/state'];
    const all = async () => {
      const out: string[] = [];
      for (const p of paths) {
        const res = await fetch(`${url}${p}`, { headers: { 'x-person': who, 'x-role': 'student' } });
        const heads = [...res.headers].filter(([k]) => k !== 'date').sort();
        out.push(JSON.stringify([p, res.status, heads, await res.text()]));
      }
      return out;
    };
    const before = await all();
    const ping = jest.spyOn(app.get(SupabaseService), 'pingChat');
    ping.mockClear();
    expect((await done(S, who, id)).body).toEqual({ unanswered: null });
    expect(await all()).toEqual(before);
    expect(ping.mock.calls).toEqual([]);
    console.log('LS8', before.map((b) => b.slice(0, 160)));
    const words = JSON.stringify(before);
    expect(words).not.toMatch(/unanswered|done_up_to|"done"/i);
    // The coach routes are shut for the client, and rows of a client's own cannot move the coach's Done.
    for (const p of ['/coach/messages/unread-count', '/coach/messages/inbox']) expect((await call(who, 'student', p)).status).toBe(403);
  });

  it("LS9 a row a client or a team member could write themselves does not count as the coach's Done", async () => {
    const who = await client(H, true);
    await say(who, 'client@0r');
    for (const user_id of [who, S]) await db.coachThreadState.create({ data: { user_id, coach_id: H, client_id: who, done_up_to: at(99) } });
    expect(who in (await list(H))).toBe(true);
    expect(who in (await list(S))).toBe(true);
  });

  it('LS10 101 clients wait: the route and the brief', async () => {
    const coach = await person('coach', null);
    const ids: string[] = [];
    for (let i = 0; i < 101; i += 1) { const c = await client(coach); ids.push(c); await say(c, 'client@0r', coach); }
    const b = await brief(coach, ids);
    console.log('LS10', { route: Object.keys(await list(coach)).length, brief: b.context.unread_messages });
  });

  it('LS11 the three earlier answers: what the untouched services say, plus the one new field', async () => {
    const coach = await person('coach', null);
    for (const chat of ['client@0', 'client@1r', 'client@2 head@3', 'client@4 welcome@5', 'head@1']) {
      const who = await client(coach);
      for (const [line] of chat.matchAll(/\S+/g)) await say(who, line, coach);
    }
    const { unanswered_by_client, ...rest } = await unread(coach);
    expect(rest).toEqual(JSON.parse(JSON.stringify(await app.get(MessagingService).unreadCountForCoach(coach))));
    expect(Object.keys(cast<Waiting>(unanswered_by_client))).toHaveLength(3);
    const wire = (await call(coach, 'coach', '/coach/messages/inbox?limit=2')).body;
    const plain = JSON.parse(JSON.stringify(await app.get(MessagingInboxService).inboxForCoach(coach, { limit: 2 })));
    const items = cast<Array<Record<string, unknown>>>(wire.items).map(({ unanswered: _u, ...row }) => row);
    expect({ ...wire, items }).toEqual(plain);
    const two = (await call(coach, 'coach', `/coach/messages/inbox?limit=2&cursor=${String(wire.next_cursor)}`)).body;
    expect(cast<Array<Record<string, unknown>>>(two.items).every((r) => 'unanswered' in r)).toBe(true);
  });

  it('LS12 Done over a block, and unblocked; a deleted answer after Done; archived and deleted clients', async () => {
    const who = await client(H, true);
    const a = await say(who, 'client@0');
    const pair = await block(who, S);
    const log: unknown[] = [[who in (await list(H)), who in (await list(S))]];
    log.push((await done(S, who, a)).body);
    await db.userBlock.delete({ where: { id: pair.id } });
    log.push([who in (await list(H)), who in (await list(S))]);
    const x = await client();
    const q = await say(x, 'client@0');
    const ans = await say(x, 'head@1');
    log.push(x in (await list(H)));
    await db.coachMessage.update({ where: { id: ans }, data: { deleted_at: new Date() } });
    log.push((await list(H))[x]?.last_message_id === q);
    await db.user.update({ where: { id: x }, data: { archived_at: new Date() } });
    log.push(['archived', x in (await list(H))]);
    await db.user.update({ where: { id: x }, data: { archived_at: null, deleted_at: new Date() } });
    log.push(['deleted', x in (await list(H))]);
    console.log('LS12', JSON.stringify(log));
  });
});
