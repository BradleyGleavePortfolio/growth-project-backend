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

(DB_URL ? describe : describe.skip)('NEEDS-ANSWER-BE: read and not answered', () => {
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

  describe('who waits', () => {
    // The chat, then what waits: how many, since which minute, the newest minute. '' when nobody waits.
    const CHATS: Array<[name: string, chat: string, waits: string]> = [
      ['unread', 'client@0', '1 0 0'],
      ['read and not answered', 'client@0r', '1 0 0'],
      ['read weeks ago and not answered', 'client@-90000r', '1 -90000 -90000'],
      ['three, one of them read', 'client@0r client@2 client@4', '3 0 4'],
      ['answered by the head coach', 'client@0r head@2', ''],
      ['answered without being read', 'client@0 head@2', ''],
      ['answered by a team member', 'client@0r team@2', ''],
      ['answered by an approved Roman draft', 'client@0r roman@2', ''],
      ['answered by voice', 'client@0r voice@2', ''],
      ['answered with a card', 'client@0r card@2', ''],
      ['answered by a team member whose account is gone', 'client@0r gone@2', ''],
      ['the welcome is no answer', 'client@0r welcome@2', '1 0 0'],
      ["a package's message is no answer", 'client@0r package@2', '1 0 0'],
      ['a broadcast is no answer', 'client@0r broadcast@2', '1 0 0'],
      ['client, broadcast, head coach: nobody waits', 'client@0r broadcast@2 head@4', ''],
      ['a deleted answer is no answer', 'client@0r head@2x', '1 0 0'],
      ['an edit is no new answer', 'client@0r head@2e client@4r', '1 4 4'],
      ['the client writes again after an answer', 'client@0r head@2 client@4 client@5', '2 4 5'],
      ['answered twice: the last answer counts', 'client@0r head@2 client@4 head@6', ''],
      ['the client deleted the only message', 'client@0x', ''],
      ['the client deleted the newest of two', 'client@0r client@2x', '1 0 0'],
      ['two in one second, answered between', 'client@0 head@0.005 client@0.01', '1 0.01 0.01'],
      ['only the coach wrote', 'head@0', ''],
      ['nobody wrote', '', ''],
    ];

    it.each(CHATS)('%s', async (_name, chat, waits) => {
      const who = await client();
      const ids: Record<string, string> = {};
      for (const [line] of chat.matchAll(/\S+/g)) ids[linesOf(line)[0][1]] = await say(who, line);
      const [count, since, last] = waits.split(' ').map(Number);
      const expected = waits
        ? { count, since: iso(since), last_at: iso(last), last_message_id: ids[last] }
        : undefined;
      expect((await list(H))[who]).toEqual(expected);
      // The inbox row says the same; a client without a message has no row.
      expect((await inbox(H)).get(who)).toEqual(chat ? (expected ?? null) : undefined);
    });

    it("through the app's own routes: written, read, answered", async () => {
      const who = await client(H, true);
      const { id } = (await call(who, 'student', '/messages', { body: 'Can I swap Friday?' })).body;
      expect((await list(H))[who]?.last_message_id).toBe(id);
      expect((await read(H, who)).body).toEqual({ updated: 1 });
      expect([
        cast<Waiting>((await unread(H)).by_client)[who],
        (await list(H))[who]?.count,
      ]).toEqual([undefined, 1]);
      expect(
        (await call(S, 'coach', `/coach/clients/${who}/messages`, { body: 'Yes' })).status,
      ).toBe(201);
      expect([who in (await list(H)), who in (await list(S))]).toEqual([false, false]);
    });

    it('a nudge is no answer', async () => {
      const who = await client();
      await say(who, 'client@0r');
      await db.coachNudge.create({
        data: { coach_id: H, client_id: who, title: 'Hi', body: 'Hi', created_at: at(2) },
      });
      expect((await list(H))[who]?.count).toBe(1);
    });

    describe('an offer of times (OFFER-TIMES-BE)', () => {
      const start = new Date(Math.ceil(Date.now() / 86_400_000 + 2) * 86_400_000 + 36_000_000);
      const kind = { id: randomUUID(), duration_minutes: 30 };
      beforeAll(async () => {
        await db.sessionType.create({ data: { ...kind, coach_id: H, name: 'Video check-in' } });
        await db.coachAvailability.createMany({
          data: [0, 1, 2, 3, 4, 5, 6].map((day_of_week) => ({
            coach_id: H,
            day_of_week,
            start_minute: 0,
            end_minute: 1440,
          })),
        });
      });
      /** `who` asked, the coach read it and offers one open time through the real route. */
      const asked = async () => {
        const who = await client();
        await say(who, 'client@0r');
        expect(who in (await list(H))).toBe(true);
        const sent = await call(H, 'coach', `/coach/clients/${who}/time-offers`, {
          session_type_id: kind.id,
          starts: [start.toISOString()],
          client_message_id: randomUUID(),
        });
        expect(sent).toMatchObject({ status: 201, body: { card: { card_type: 'time_offer' } } });
        return { who, offer_message_id: String(sent.body.id) };
      };

      it('answers the client', async () => {
        const { who } = await asked();
        expect(who in (await list(H))).toBe(false);
        expect((await inbox(H)).get(who)).toBeNull();
      });

      it('and the client who books one of the times asks nothing: still off the list', async () => {
        const { who, offer_message_id } = await asked();
        const booked = await app.get(SchedulingSessionLifecycleService).requestSession(
          { id: who, role: 'student', email: null, coach_id: H },
          {
            coach_id: H,
            session_type_id: kind.id,
            title: 'Video check-in',
            start_at: start.toISOString(),
            end_at: new Date(start.getTime() + 30 * 60_000).toISOString(),
            offer_message_id,
          },
        );
        expect(booked).toMatchObject({ status: 'scheduled', client_id: who });
        // The tap marks the offer's card and writes no message.
        expect(await db.coachMessage.count({ where: { client_id: who } })).toBe(2);
        expect(who in (await list(H))).toBe(false);
        // Words of the client after it are a message like any other.
        const { id } = (await call(who, 'student', '/messages', { body: 'Which link?' })).body;
        expect((await list(H))[who]?.last_message_id).toBe(id);
      });
    });

    // The two readers of "what is an answer": the Home's Replies ring and this list.
    it.each([
      ...['head@2', 'team@2', 'roman@2', 'voice@2', 'card@2'].map((line) => [line, 1]),
      ...['welcome@2', 'package@2', 'broadcast@2', 'head@2x'].map((line) => [line, 0]),
    ])('the Replies ring and the list agree on %s: %d answered', async (line, answered) => {
      const who = await client();
      await say(who, 'client@0r');
      await say(who, String(line));
      const scope = {
        coachId: H,
        ownerCoachId: H,
        clientIds: [who],
        habits: [],
        workouts: [],
        weighIns: [],
        needsYou: [],
      };
      expect((await loadHomeDay(prisma, scope, 'UTC', at(10))).rings.replies).toEqual({
        answered,
        received: 1,
      });
      expect(who in (await list(H))).toBe(answered === 0);
    });

    it.each(['the coach blocked them', 'they blocked the coach'])(
      'a team member in a block with the coach answers for the team, not for that coach: %s',
      async (how) => {
        const who = await client(H, true);
        await say(who, 'client@0r');
        await say(who, 'team@2');
        const pair = await (how.startsWith('the coach') ? block(H, S) : block(S, H));
        const waitingFor = [who in (await list(H)), who in (await list(S))];
        await db.userBlock.delete({ where: { id: pair.id } });
        expect(waitingFor).toEqual([true, false]);
        expect(who in (await list(H))).toBe(false);
      },
    );
  });

  describe('Done', () => {
    it('takes the client off; a new message brings the client back; twice the same is fine', async () => {
      const who = await client();
      const first = await say(who, 'client@0r');
      expect(await done(H, who, first)).toEqual({ status: 201, body: { unanswered: null } });
      expect(await done(H, who, first)).toEqual({ status: 201, body: { unanswered: null } });
      expect(who in (await list(H))).toBe(false);
      expect((await inbox(H)).get(who)).toBeNull();
      const next = await say(who, 'client@5');
      const waits = { count: 1, since: iso(5), last_at: iso(5), last_message_id: next };
      expect((await list(H))[who]).toEqual(waits);
    });

    it('with an older id answers what came in the meantime, and never moves back', async () => {
      const who = await client();
      const first = await say(who, 'client@0');
      const second = await say(who, 'client@0.01');
      const waits = { count: 1, since: iso(0.01), last_at: iso(0.01), last_message_id: second };
      expect(await done(H, who, first)).toEqual({ status: 201, body: { unanswered: waits } });
      expect((await done(H, who, second)).body).toEqual({ unanswered: null });
      expect((await done(H, who, first)).body).toEqual({ unanswered: null }); // the late retry
      expect(who in (await list(H))).toBe(false);
    });

    it('and an answer in the same chat: the later of the two counts', async () => {
      const [a, b] = [await client(), await client()];
      await done(H, a, await say(a, 'client@0'));
      for (const line of ['client@5', 'head@6']) await say(a, line);
      for (const line of ['client@0', 'head@2']) await say(b, line);
      await done(H, b, await say(b, 'client@5'));
      const now = await list(H);
      expect([a in now, b in now]).toEqual([false, false]);
    });

    it("answers for the one who taps: the head coach's block hides nothing from the team", async () => {
      const who = await client(H, true);
      const first = await say(who, 'client@0');
      const second = await say(who, 'client@1');
      const pair = await block(H, who);
      const { body } = await done(S, who, first);
      await db.userBlock.delete({ where: { id: pair.id } });
      expect(body).toMatchObject({ unanswered: { count: 1, last_message_id: second } });
    });

    it('holds for the whole team, whoever taps, in one row that no client can read', async () => {
      for (const [taps, other] of [
        [S, H],
        [H, S],
      ]) {
        const who = await client(H, true);
        const id = await say(who, 'client@0');
        // The team member's own mute of the same chat is a row of its own.
        await db.coachThreadState.create({
          data: { user_id: S, coach_id: H, client_id: who, muted_until: at(9) },
        });
        expect([who in (await list(taps)), who in (await list(other))]).toEqual([true, true]);
        expect((await done(taps, who, id)).status).toBe(201);
        expect([who in (await list(taps)), who in (await list(other))]).toEqual([false, false]);
        const sees = (me: string) =>
          db.$transaction(async (tx) => {
            await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
            await tx.$executeRaw`SELECT set_config('app.current_user_id', ${me}, true)`;
            return tx.$queryRaw<Array<{ user_id: string; done_up_to: Date }>>`
              SELECT "user_id", "done_up_to" FROM "CoachThreadState" WHERE "client_id" = ${who}`;
          });
        expect(await sees(H)).toEqual([{ user_id: H, done_up_to: at(0) }]);
        expect(await sees(who)).toEqual([]);
        expect(await sees(N)).toEqual([]);
      }
    });

    it("keeps the coach's mute and pin, marks nothing read and tells nobody", async () => {
      const who = await client();
      const id = await say(who, 'client@0');
      const key = { user_id: H, coach_id: H, client_id: who };
      const kept = { muted_until: at(9), pinned_at: at(8) };
      await db.coachThreadState.create({ data: { ...key, ...kept, updated_at: at(0) } });
      const ping = jest.spyOn(app.get(SupabaseService), 'pingChat');
      const push = jest.spyOn(app.get(MessageReceivedEmitter), 'emit');
      ping.mockClear();
      push.mockClear();
      expect((await done(H, who, id)).status).toBe(201);
      expect([ping.mock.calls, push.mock.calls]).toEqual([[], []]);
      const rows = await db.coachThreadState.findMany({ where: { client_id: who } });
      expect(rows).toMatchObject([kept]);
      expect(rows[0].updated_at > at(0)).toBe(true);
      expect((await db.coachMessage.findUniqueOrThrow({ where: { id } })).read_at).toBeNull();
      expect(cast<Record<string, number>>((await unread(H)).by_client)[who]).toBe(1);
      expect(await db.notification.count({ where: { user_id: who } })).toBe(0);
    });

    it('refuses what is not a live message of this client in this thread, and changes nothing', async () => {
      const [who, other] = [await client(), await client()];
      const mine = await say(who, 'client@0');
      const ids = {
        'the coach wrote it': await say(who, 'head@-5'),
        'another client wrote it': await say(other, 'client@0'),
        'the client deleted it': await say(who, 'client@1x'),
        'nobody wrote it': randomUUID(),
      };
      for (const id of Object.values(ids)) {
        expect(await done(H, who, id)).toMatchObject({
          status: 404,
          body: { code: 'messaging.message_not_found' },
        });
      }
      expect((await done(H, who, 'not-an-id')).status).toBe(400);
      expect((await call(H, 'coach', `/coach/clients/${who}/messages/done`, {})).status).toBe(400);
      expect((await list(H))[who]?.last_message_id).toBe(mine);
      expect(await db.coachThreadState.count({ where: { client_id: { in: [who, other] } } })).toBe(
        0,
      );
    });

    it("is 404 for another coach's client, and 403 for a client", async () => {
      const who = await client();
      const id = await say(who, 'client@0');
      const foreign = await done(N, who, id);
      expect([foreign.status, foreign.body.message]).toEqual([404, 'Client not found']);
      expect((await done(S, who, id)).status).toBe(404); // on the team, not this client's coach
      expect(
        (
          await call(who, 'student', `/coach/clients/${who}/messages/done`, {
            up_to_message_id: id,
          })
        ).status,
      ).toBe(403);
      expect(who in (await list(H))).toBe(true);
    });
  });

  describe('who is left out', () => {
    it.each(['the coach blocked the client', 'the client blocked the coach'])(
      '%s: off the list, back on unblock',
      async (how) => {
        const who = await client();
        const id = await say(who, 'client@0r');
        const pair = await (how.startsWith('the coach') ? block(H, who) : block(who, H));
        expect(who in (await list(H))).toBe(false);
        expect((await brief(H, [who])).context.unread_messages).toBe(0);
        // Done is answered as read is: accepted, and nothing waits.
        expect((await read(H, who)).status).toBe(201);
        expect(await done(H, who, await say(who, 'client@-5r'))).toEqual({
          status: 201,
          body: { unanswered: null },
        });
        await db.userBlock.delete({ where: { id: pair.id } });
        expect((await list(H))[who]?.last_message_id).toBe(id);
      },
    );

    it('a client who moved: gone from the old team at once, and only the new thread counts', async () => {
      const who = await client(H, true);
      const old = await say(who, 'client@0r');
      expect([who in (await list(H)), who in (await list(S))]).toEqual([true, true]);
      await db.user.update({ where: { id: who }, data: { coach_id: N } });
      expect([who in (await list(H)), who in (await list(S)), who in (await list(N))]).toEqual([
        false,
        false,
        false,
      ]);
      expect((await done(H, who, old)).status).toBe(404);
      expect((await done(S, who, old)).status).toBe(404);
      expect((await done(N, who, old)).body.code).toBe('messaging.message_not_found');
      const hello = await say(who, 'client@5', N);
      // What the old thread holds counts for nobody: a later answer, its Done, the new coach's mute of it.
      await say(who, 'head@9');
      await db.coachThreadState.createMany({
        data: [H, N].map((user_id) => ({
          user_id,
          coach_id: H,
          client_id: who,
          muted_until: at(9),
        })),
      });
      await db.$executeRaw`
        UPDATE "CoachThreadState" SET "done_up_to" = ${iso(9)}::timestamp WHERE "client_id" = ${who} AND "user_id" = ${H}`;
      expect((await list(N))[who]?.last_message_id).toBe(hello);
      expect(who in (await list(H))).toBe(false);
      expect((await brief(N, [who])).unreadThreads.map((t) => t.message_preview)).toEqual([
        'client@5',
      ]);
      expect((await done(N, who, hello)).body).toEqual({ unanswered: null });
      expect(who in (await list(N))).toBe(false);
    });

    it('a team member sees their own clients only, and {} without clients', async () => {
      const [mine, notMine] = [await client(H, true), await client()];
      await say(mine, 'client@0');
      await say(notMine, 'client@0');
      const seen = await list(S);
      expect([mine in seen, notMine in seen]).toEqual([true, false]);
      const alone = await person('coach', N);
      await db.teamSubCoachAssignment.create({ data: { head_coach_id: N, sub_coach_id: alone } });
      expect(await unread(alone)).toEqual({
        total: 0,
        by_client: {},
        oldest_unread_at_by_client: {},
        closed_client_ids: [],
        unanswered_by_client: {},
      });
    });
  });

  describe('the answers', () => {
    it('unread stays unread: every earlier field keeps its value beside the new one', async () => {
      const coach = await person('coach', null);
      const [a, b, c] = [await client(coach), await client(coach), await client(coach)];
      await say(a, 'client@0', coach);
      const second = await say(a, 'client@3', coach);
      const seen = await say(b, 'client@1r', coach); // read, not answered
      await say(c, 'client@1', coach); // answered, never opened
      await say(c, 'head@2', coach);
      const earlier = {
        total: 3,
        by_client: { [a]: 2, [c]: 1 },
        oldest_unread_at_by_client: { [a]: iso(0), [c]: iso(1) },
        closed_client_ids: [],
      };
      const waits = {
        [a]: { count: 2, since: iso(0), last_at: iso(3), last_message_id: second },
        [b]: { count: 1, since: iso(1), last_at: iso(1), last_message_id: seen },
      };
      expect(await unread(coach)).toEqual({ ...earlier, unanswered_by_client: waits });
      const { body } = await call(coach, 'coach', '/coach/messages/inbox');
      const rows = cast<Array<Record<string, unknown>>>(body.items);
      expect({
        ...body,
        items: rows.map((r) => [r.client_id, r.unread_count, r.unanswered]),
      }).toEqual({
        items: [
          [a, 2, waits[a]],
          [c, 1, null],
          [b, 0, waits[b]],
        ],
        next_cursor: null,
        total_unread: 3,
        closed_client_ids: [],
      });
      expect(Object.keys(rows[0]).filter((k) => k !== 'unanswered')).toEqual([
        'thread_id',
        'kind',
        'coach_id',
        'client_id',
        'counterpart',
        'last_message',
        'unread_count',
        'muted',
        'muted_until',
        'pinned',
        'blocked_by_me',
        'closed',
        'last_activity_at',
      ]);
      // Without the v2 switch: the list and Done work, the inbox keeps its gate.
      delete process.env.FEATURE_MESSAGING_CORE_V2;
      expect(await unread(coach)).toEqual({ ...earlier, unanswered_by_client: waits });
      expect((await done(coach, b, seen)).body).toEqual({ unanswered: null });
      expect((await call(coach, 'coach', '/coach/messages/inbox')).status).toBe(503);
    });

    it('a client never learns of it: none of the client routes has the field', async () => {
      const who = await client();
      const id = await say(who, 'client@0r');
      await done(H, who, id);
      const answers = [];
      for (const path of [
        '/messages',
        '/messages/inbox',
        '/messages/unread-count',
        '/messages/pins',
        '/messages/coach-review',
      ]) {
        answers.push(await call(who, 'student', path));
      }
      expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 200, 200]);
      expect(answers[1].body).toMatchObject({ items: [{ client_id: who, unread_count: 0 }] });
      expect(answers[2].body).toEqual({ total: 0 });
      expect(JSON.stringify(answers)).not.toMatch(/unanswered|done/i);
    });
  });

  it("the brief says what the list says: 30 clients, the coach's day, after every step", async () => {
    const coach = await person('coach', null);
    const ids: string[] = [];
    for (let i = 0; i < 30; i += 1) ids.push(await client(coach));
    // Ten wrote today; two of the others were answered; the rest are quiet.
    const last: string[] = [];
    for (let i = 0; i < 10; i += 1) last.push(await say(ids[i], `client@${i}`, coach));
    for (const i of [13, 14]) {
      await say(ids[i], 'client@1', coach);
      await say(ids[i], 'head@2', coach);
    }
    const after = async (step: string, waiting: number[]) => {
      const keys = Object.keys((await list(coach)) ?? {});
      const { context, unreadThreads } = await brief(coach, ids);
      const line = buildFallbackNarrative(context).match(
        /\d+ client messages? waiting for a reply/,
      )?.[0];
      const listed = keys.map((k) => ids.indexOf(k)).sort((x, y) => x - y);
      expect([step, listed]).toEqual([step, waiting]);
      expect(unreadThreads.map((t) => t.client_id).sort()).toEqual([...keys].sort());
      expect(context.unread_messages).toBe(waiting.length);
      expect(line).toBe(`${waiting.length} client messages waiting for a reply`);
    };
    await after('morning: ten wrote', [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    for (let i = 0; i < 6; i += 1) await read(coach, ids[i]);
    await after('reads chats 1 to 6', [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await say(ids[0], 'head@30', coach);
    await after('answers client 1', [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    await say(ids[1], 'voice@31', coach);
    await after('answers client 2 by voice', [2, 3, 4, 5, 6, 7, 8, 9]);
    await done(coach, ids[2], last[2]);
    await after('taps Done on client 3', [3, 4, 5, 6, 7, 8, 9]);
    await say(ids[0], 'client@40', coach);
    await after('client 1 writes again', [0, 3, 4, 5, 6, 7, 8, 9]);
    await say(ids[2], 'client@41', coach);
    await after('client 3 writes again', [0, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect((await brief(coach, ids)).unreadThreads[0].message_preview).toBe('client@41');
  });

  it("a team member's brief says what their own list says; an archived client is on neither until they are back", async () => {
    const [mine, notMine, archived] = [
      await client(H, true),
      await client(),
      await client(H, true),
    ];
    for (const who of [mine, notMine, archived]) await say(who, 'client@0r');
    await db.user.update({ where: { id: archived }, data: { archived_at: at(1) } });
    const svc: CoachBriefService = Object.assign(Object.create(CoachBriefService.prototype), {
      prisma: db,
    });
    const { context, unreadThreads } = await brief(
      S,
      await svc.resolveClientScope(S, 'sub_coach'),
      'sub_coach',
    );
    const inBrief = unreadThreads.map((t) => t.client_id);
    const listed = Object.keys((await list(S)) ?? {});
    expect([mine, notMine, archived].map((who) => listed.includes(who))).toEqual([
      true,
      false,
      false,
    ]);
    expect(inBrief.sort()).toEqual(listed.sort());
    expect(context.unread_messages).toBe(inBrief.length);
    // What Roman reads to write the brief: people who wait, not messages that are unread.
    const told = buildBriefPrompt(context);
    expect(told).toContain(`Clients waiting for a reply: ${inBrief.length}`);
    expect(told).not.toMatch(/unread/i);
    await db.user.update({ where: { id: archived }, data: { archived_at: null } });
    expect((await list(S))[archived]?.count).toBe(1);
  });
});
