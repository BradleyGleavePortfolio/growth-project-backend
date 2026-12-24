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
import { execFileSync } from 'child_process';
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

  it('LS8 every answer a client gets, before and after Done, is the same to the letter', async () => {
    const who = await client(H, true);
    const id = await say(who, 'client@0r');
    await say(who, 'welcome@1');
    const paths = ['/messages', '/messages?limit=5', '/messages/inbox', '/messages/unread-count', '/messages/pins', '/messages/coach-review'];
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

  it('LS13 a client who was read and not answered, in what Roman is told for the brief', async () => {
    const coach = await person('coach', null);
    const who = await client(coach);
    await say(who, 'client@0r', coach);
    const wire = await unread(coach);
    const { context } = await brief(coach, [who]);
    const told = buildBriefPrompt(context).split('\n').filter((l) => /messages/i.test(l));
    console.log('LS13', { unread: wire.total, waits: Object.keys(cast<Waiting>(wire.unanswered_by_client)).length, told });
  });

  it('LS14 an answer sent without opening the chat takes off a client whose newest words nobody opened', async () => {
    const who = await client();
    await say(who, 'client@0r');
    const never = (await call(who, 'student', '/messages', { body: 'My knee hurts since yesterday' })).body;
    expect((await call(H, 'coach', `/coach/clients/${who}/messages`, { body: 'Friday is fine' })).status).toBe(201);
    const wire = await unread(H);
    const row = await db.coachMessage.findUniqueOrThrow({ where: { id: String(never.id) } });
    console.log('LS14', { read_at: row.read_at, by_client: cast<Record<string, number>>(wire.by_client)[who], onList: who in cast<Waiting>(wire.unanswered_by_client), brief: (await brief(H, [who])).context.unread_messages });
  });

  it('LS15 the account of the client goes: no Done stays; down and up again keep mute and pin', async () => {
    const [who, other] = [await client(), await client()];
    await done(H, who, await say(who, 'client@0'));
    await db.coachThreadState.create({ data: { user_id: H, coach_id: H, client_id: other, muted_until: at(9), pinned_at: at(8) } });
    await done(H, other, await say(other, 'client@0'));
    const me = await db.user.findUniqueOrThrow({ where: { id: who } });
    await db.$transaction((tx) => executeErasureManifest(tx, { userId: who, email: me.email, tombstoneEmail: `gone-${who}`, now: new Date() }), { timeout: 50_000 });
    expect(await db.coachThreadState.count({ where: { client_id: who } })).toBe(0);
    const plain = DB_URL.split('?')[0];
    const sql = (f: string) => execFileSync('psql', [plain, '-v', 'ON_ERROR_STOP=1', '-f', `prisma/migrations/20270502013100_coach_thread_done/${f}`], { encoding: 'utf8' });
    const columns = () => db.$queryRaw<unknown[]>`SELECT column_name, is_nullable, column_default, data_type FROM information_schema.columns WHERE table_name = 'CoachThreadState' AND column_name IN ('done_up_to', 'muted_until', 'pinned_at') ORDER BY 1`;
    const before = await columns();
    sql('down.sql');
    const gone = await columns();
    sql('migration.sql');
    const after = await columns();
    const [row] = await db.coachThreadState.findMany({ where: { client_id: other } });
    console.log('LS15', JSON.stringify({ before, gone, same: JSON.stringify(before) === JSON.stringify(after), row }));
    expect(row).toMatchObject({ muted_until: at(9), pinned_at: at(8), done_up_to: null });
    expect(other in (await list(H))).toBe(true);
  });
});
