// COMMUNITY-MENTIONS-BE (agent 203; 203-D62, #203-E124; it feeds S2_c11_activity): whom a space message names, live on
// the replayed migration chain (20270502012500). The real send, reads, edit and delete (CommunityMessagesService with
// its repository, CommunityAccessService and CommunitySafetyService), the real Activity feed and the real space push
// planner (its delivery faked); row reads and writes of the new table run as role authenticated.
// Coach A: a members chat "mem" (O, R, V, K1, K2, Z, M, L, Q), a chat "open" for all of A's clients, a public chat
// "pub" (O, and X, a client of coach B). N is A's client in no members space. Coach B coaches X.
import { randomUUID } from 'crypto';
import { ValidationPipe } from '@nestjs/common';
import { Prisma, PrismaClient, type User } from '@prisma/client';
import { CommunityActivityService } from '../../src/community/activity/community-activity.service';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { COMMUNITY_BROADCAST_EVENTS } from '../../src/community/community-events';
import { CreateMessageDto } from '../../src/community/dto/community-message.dto';
import {
  mintImageKey,
  type CommunityImageStore,
} from '../../src/community/images/community-image-store';
import { CommunityMessagesRepository } from '../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../src/community/messages/community-messages.service';
import type { CommunityNotificationsService } from '../../src/community/notifications/community-notifications.service';
import type { PlanContextService } from '../../src/community/plan-context/plan-context.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { CommunitySpacePushService } from '../../src/community/space-push/community-space-push.service';
import type { NotificationsService } from '../../src/notifications/notifications.service';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('community-mentions-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

type Key = 'A' | 'B' | 'O' | 'R' | 'V' | 'K1' | 'K2' | 'Z' | 'M' | 'L' | 'Q' | 'N' | 'X';
type Space = 'mem' | 'open' | 'pub';
const PEOPLE: Key[] = ['A', 'B', 'O', 'R', 'V', 'K1', 'K2', 'Z', 'M', 'L', 'Q', 'N', 'X'];
const COACH = (k: Key): 'A' | 'B' | null => (k === 'A' || k === 'B' ? null : k === 'X' ? 'B' : 'A');
const NAME: Record<Key, string> = {
  A: 'Ada Coach',
  B: 'Bo Coach',
  O: 'Olive Stone',
  R: 'Rae Lund',
  V: 'Vera Moss',
  K1: 'Kit One',
  K2: 'Kai Two',
  Z: 'Zed Ban',
  M: 'Max Move',
  L: 'Lou Left',
  Q: 'Quin Block',
  N: 'Nell Hart',
  X: 'Xan Pike',
};
const ROLE = (k: Key) => (k === 'A' || k === 'B' ? 'coach' : 'student');
const DENIED = '42501';

interface Named {
  id: string;
  name: string;
}
interface Answer {
  message: { id: string; deleted: boolean; body?: string | null; mentions?: Named[] };
}
// R1: a place is { start, length } in UTF-16 code units of the body as stored.
interface Place {
  start: number;
  length: number;
}

(DB_URL ? describe : describe.skip)(
  'COMMUNITY-MENTIONS-BE: whom a space message names, stored, read, in Activity and pushed (live)',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const db = stub<PrismaService>(prisma);
    const safety = new CommunitySafetyService(db);
    const broadcast = jest.fn(async () => undefined);
    const chat = new CommunityMessagesService(
      new CommunityAccessService(db),
      new CommunityMessagesRepository(db),
      stub<CommunityRealtimeService>({ broadcastCommunityEvent: broadcast }),
      stub<PlanContextService>({}),
      safety,
      stub<CommunityNotificationsService>({ pushEnabled: () => false }),
    );
    const activity = new CommunityActivityService(db, safety);
    const sendPush = jest.fn(
      async (_push: {
        user_id: string;
        dedupe_key: string;
        context: { spacePush: { kind: string } };
      }) => null,
    );
    const push = new CommunitySpacePushService(
      db,
      stub<NotificationsService>({ sendPush }),
      stub<CommunityRealtimeService>({ onSpaceMessageStored: () => undefined }),
    );
    // R1 (g): a chat whose stored-message ping runs the space push, as CommunityRealtimeService does, so a push an
    // edit started would be seen; `rung` holds those runs.
    const rung: Promise<void>[] = [];
    const wired = new CommunityMessagesService(
      new CommunityAccessService(db),
      new CommunityMessagesRepository(db),
      stub<CommunityRealtimeService>({
        broadcastCommunityEvent: async (_to: unknown, event: string, payload: { id?: string }) => {
          if (event === COMMUNITY_BROADCAST_EVENTS.messageCreated && payload.id)
            rung.push(push.messageStored(payload.id));
        },
      }),
      stub<PlanContextService>({}),
      safety,
      stub<CommunityNotificationsService>({ pushEnabled: () => false }),
      undefined,
      push,
    );
    // R1 (f): a chat whose photo store takes any upload, so a photo's caption is sent and read.
    const photos = new CommunityMessagesService(
      new CommunityAccessService(db),
      new CommunityMessagesRepository(db),
      stub<CommunityRealtimeService>({ broadcastCommunityEvent: broadcast }),
      stub<PlanContextService>({}),
      safety,
      stub<CommunityNotificationsService>({ pushEnabled: () => false }),
      stub<CommunityImageStore>({
        check: async () => ({ result: 'ok', size: 2048 }),
        publish: async () => undefined,
        createSignedDownload: async () => null,
      }),
    );
    const ids = <K extends string>(list: readonly K[]) =>
      Object.fromEntries(list.map((k) => [k, randomUUID()])) as Record<K, string>;
    const id = ids(PEOPLE);
    const sub = ids(PEOPLE);
    const ws = ids(['A', 'B'] as const);
    const space = ids(['mem', 'open', 'pub'] as const);
    const run = randomUUID().slice(0, 8);
    const user = (k: Key) => {
      const coach = COACH(k);
      return stub<User>({ id: id[k], role: ROLE(k), coach_id: coach ? id[coach] : null });
    };
    const keyOf = (personId: string) => PEOPLE.find((k) => id[k] === personId) ?? personId;
    // The person's name as space `s` shows it to sender `by`: in the space open to all of A's clients A picks full
    // names from the list and is picked by the full name, else the first name.
    const label = (k: Key, s: Space, by: Key) =>
      `@${s === 'open' && (by === 'A' || k === 'A') ? NAME[k] : NAME[k].split(' ')[0]}`;
    // The send with its ninth argument, R1's places (Reflect.apply: this file compiles before the argument's type
    // changes). Every body ends with each person's "@name" in that space, so a body is the same whatever ids are
    // listed (an Idempotency-Key replay compares the body); each id listed is placed on its person's "@name", an id
    // of nobody here on the body's first unit (no "@" there).
    const send = async (
      k: Key,
      s: Space,
      mentioned: readonly string[],
      o: { key?: string; parent?: string; body?: string } = {},
    ): Promise<Answer> => {
      let body = o.body ?? `${k} says hi`;
      const at = new Map<string, Place>();
      for (const p of PEOPLE) {
        body += ' ';
        at.set(id[p], { start: body.length, length: label(p, s, k).length });
        body += label(p, s, k);
      }
      const places = mentioned.map((personId) => ({
        user_id: personId,
        ...(at.get(personId) ?? { start: 0, length: 1 }),
      }));
      return Reflect.apply(chat.send, chat, [
        user(k),
        space[s],
        body,
        undefined,
        o.parent,
        undefined,
        undefined,
        o.key ?? null,
        places,
      ]);
    };
    // Read without the type of the answer, so this file compiles before and after the key exists.
    const named = (a: { message: object }) =>
      ((Reflect.get(a.message, 'mentions') ?? []) as Named[])
        .map((m) => `${keyOf(m.id)}:${m.name}`)
        .sort();
    // R1's read: each person named with their places, by fixture key.
    const placed = (a: { message: object }) =>
      Object.fromEntries(
        ((Reflect.get(a.message, 'mentions') ?? []) as Array<Named & { places?: Place[] }>).map(
          (m) => [keyOf(m.id), m.places],
        ),
      );
    // The rows as stored, with their places (the column R1 adds).
    const storedPlaces = async (messageId: string) =>
      Object.fromEntries(
        (
          await prisma.$queryRawUnsafe<{ user_id: string; places: Place[] }[]>(
            `SELECT "user_id", "places" FROM "community_message_mentions" WHERE "message_id" = $1::uuid`,
            messageId,
          )
        ).map((r) => [keyOf(r.user_id), r.places]),
      );
    // A send or edit with a body and places as given (`places` left out: the edit of an older build).
    const sendAs = (
      via: CommunityMessagesService,
      k: Key,
      s: Space,
      body: string,
      places: unknown,
      parent?: string,
      image?: { key: string; width: number; height: number },
    ): Promise<Answer> =>
      Reflect.apply(via.send, via, [
        user(k),
        space[s],
        body,
        undefined,
        parent,
        image,
        undefined,
        null,
        places,
      ]);
    const editAs = (
      via: CommunityMessagesService,
      k: Key,
      messageId: string,
      body: string,
      ...places: unknown[]
    ): Promise<Answer> => Reflect.apply(via.edit, via, [user(k), messageId, body, ...places]);
    const stored = async (messageId: string) =>
      (
        await prisma.$queryRaw<{ user_id: string }[]>`
        SELECT "user_id" FROM "community_message_mentions" WHERE "message_id" = ${messageId}::uuid`
      )
        .map((r) => keyOf(r.user_id))
        .sort();
    const listed = async (k: Key, s: Space, messageId: string) =>
      (await chat.list(user(k), space[s], {})).messages.find((m) => m.id === messageId);
    const one = (k: Key, messageId: string) => chat.getOne(user(k), messageId);
    const feed = async (k: Key, filter = 'all') =>
      (await activity.list(user(k), { limit: '50', filter })).items.map((i) => `${i.id}:${i.kind}`);
    const as = <T>(
      k: Key,
      query: (tx: Prisma.TransactionClient) => Promise<T>,
      role = 'authenticated',
    ) =>
      prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
        await tx.$executeRawUnsafe(
          `SELECT set_config('request.jwt.claims', $1, true)`,
          JSON.stringify({ sub: sub[k], role }),
        );
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, id[k]);
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', $1, true)`, ROLE(k));
        return query(tx);
      });
    const pgCode = (e: { code?: string; meta?: { code?: string } }) =>
      String(e.code === 'P2010' ? e.meta?.code : e.code);
    const rowsAs = (k: Key, messageId: string) =>
      as(k, (tx) =>
        tx.$queryRawUnsafe<{ user_id: string }[]>(
          `SELECT "user_id" FROM "community_message_mentions" WHERE "message_id" = $1::uuid`,
          messageId,
        ),
      ).then((r) => r.map((x) => keyOf(x.user_id)).sort());
    // One ban row per person and workspace (its unique key): a second ban sets the lifted one again.
    const ban = (k: Key) =>
      prisma.$executeRaw`INSERT INTO "community_workspace_bans" ("id", "workspace_id", "user_id") VALUES (${randomUUID()}::uuid, ${ws.A}::uuid, ${id[k]})
      ON CONFLICT ("workspace_id", "user_id") DO UPDATE SET "lifted_at" = NULL`;
    const unban = (k: Key) =>
      prisma.$executeRaw`UPDATE "community_workspace_bans" SET "lifted_at" = now() WHERE "user_id" = ${id[k]} AND "lifted_at" IS NULL`;
    const leave = (k: Key, s: Space, left: Date | null) =>
      prisma.communitySpaceRead.upsert({
        where: { user_id_cohort_id: { user_id: id[k], cohort_id: space[s] } },
        create: { user_id: id[k], cohort_id: space[s], left_at: left },
        update: { left_at: left },
      });
    const mode = (k: Key, s: Space, notify_mode: 'all' | 'mute_low' | 'mute_all') =>
      prisma.communitySpaceRead.upsert({
        where: { user_id_cohort_id: { user_id: id[k], cohort_id: space[s] } },
        create: { user_id: id[k], cohort_id: space[s], notify_mode },
        update: { notify_mode },
      });

    beforeAll(async () => {
      process.env.FEATURE_COMMUNITY_API = 'true';
      process.env.FEATURE_COMMUNITY_MENTIONS = 'true';
      for (const k of PEOPLE) {
        const coach = COACH(k);
        await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${id[k]}, ${sub[k]}, ${`mentions-${id[k]}`}, ${NAME[k]}, ${ROLE(k)}::"Role", ${coach ? id[coach] : null})`;
      }
      for (const c of ['A', 'B'] as const) {
        await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
        VALUES (${ws[c]}::uuid, ${id[c]}, 'Mentions workspace', ${`mentions-${run}-${c}`}, now())`;
      }
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "posting_policy", "visibility", "updated_at")
      VALUES (${space.mem}::uuid, ${ws.A}::uuid, 'Men mem', 'chat', 'all', 'members', now()),
             (${space.open}::uuid, ${ws.A}::uuid, 'Everyone', 'chat', 'all', 'clients', now()),
             (${space.pub}::uuid, ${ws.A}::uuid, 'Men pub', 'chat', 'all', 'public', now())`;
      const rows: Array<[Space, Key]> = [
        ...(['O', 'R', 'V', 'K1', 'K2', 'Z', 'M', 'L', 'Q'] as const).map((k): [Space, Key] => [
          'mem',
          k,
        ]),
        ['pub', 'O'],
        ['pub', 'X'],
      ];
      for (const [s, k] of rows) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
          VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'student', 'active', now())`,
          randomUUID(),
          ws.A,
          space[s],
          id[k],
        );
      }
    });
    afterAll(async () => {
      delete process.env.FEATURE_COMMUNITY_API;
      delete process.env.FEATURE_COMMUNITY_MENTIONS;
      delete process.env.FEATURE_COMMUNITY_SPACE_PUSH;
      await prisma.$disconnect();
    });
    beforeEach(() => {
      process.env.FEATURE_COMMUNITY_MENTIONS = 'true';
      jest.clearAllMocks();
    });

    it('the new table forces row security, anon holds no right on it, and the test role does not bypass it', async () => {
      expect(
        await as(
          'O',
          (tx) => tx.$queryRaw<{ b: boolean }[]>`
      SELECT "rolbypassrls" AS "b" FROM pg_roles WHERE "rolname" = current_user`,
        ),
      ).toEqual([{ b: false }]);
      expect(
        await prisma.$queryRaw`SELECT "relrowsecurity" AS "on", "relforcerowsecurity" AS "forced" FROM pg_class
      WHERE "oid" = 'public.community_message_mentions'::regclass`,
      ).toEqual([{ on: true, forced: true }]);
      expect(
        await prisma.$queryRaw`SELECT count(*)::int AS "n" FROM information_schema.role_table_grants
      WHERE "table_name" = 'community_message_mentions' AND "grantee" = 'anon'`,
      ).toEqual([{ n: 0 }]);
    });

    it('tripwire, at send: only people who can read the space now are stored; a duplicate, the sender, an unknown id, a block with the sender either way, a ban, a move to another coach, no access and a left space are dropped without a 400', async () => {
      await prisma.userBlock.create({ data: { blocker_id: id.O, blocked_id: id.K1 } });
      await prisma.userBlock.create({ data: { blocker_id: id.K2, blocked_id: id.O } });
      await ban('Z');
      await prisma.user.update({ where: { id: id.M }, data: { coach_id: id.B } });
      await leave('L', 'mem', new Date());
      try {
        const list = ['R', 'R', 'O', 'K1', 'K2', 'Z', 'M', 'L', 'N', 'X', 'A'].map(
          (k) => id[k as Key],
        );
        const sent = await send('O', 'mem', [...list, 'no-such-person', randomUUID()]);
        expect(await stored(sent.message.id)).toEqual(['A', 'R']);
        expect(named(sent)).toEqual(['A:Ada', 'R:Rae']);
        // A space open to all of A's clients: N reads it, X (coach B's client) does not; clients by first name.
        const open = await send('O', 'open', [id.N, id.X, id.R]);
        expect(await stored(open.message.id)).toEqual(['N', 'R']);
        expect(named(open)).toEqual(['N:Nell', 'R:Rae']);
      } finally {
        await prisma.userBlock.deleteMany({ where: { blocker_id: { in: [id.O, id.K2] } } });
        await unban('Z');
        await prisma.user.update({ where: { id: id.M }, data: { coach_id: id.A } });
        await leave('L', 'mem', null);
      }
      // Undone, each is stored again.
      const again = await send(
        'O',
        'mem',
        ['K1', 'K2', 'Z', 'M', 'L'].map((k) => id[k as Key]),
      );
      expect(await stored(again.message.id)).toEqual(['K1', 'K2', 'L', 'M', 'Z']);
    });

    it('a thread reply stores and answers its mentions; a message naming nobody answers an empty list', async () => {
      const root = await send('V', 'mem', []);
      expect(named(root)).toEqual([]);
      expect(root.message.mentions).toEqual([]);
      const reply = await send('O', 'mem', [id.V, id.R], { parent: root.message.id });
      expect(await stored(reply.message.id)).toEqual(['R', 'V']);
      expect(named(reply)).toEqual(['R:Rae', 'V:Vera']);
    });

    it('an Idempotency-Key replay answers the stored mentions and never reads the body list again (no 409 over the list)', async () => {
      const key = randomUUID();
      const first = await send('O', 'mem', [id.R], { key, body: 'once' });
      const replay = await send('O', 'mem', [id.V, id.Q], { key, body: 'once' });
      expect(replay.message.id).toBe(first.message.id);
      expect(named(replay)).toEqual(['R:Rae']);
      expect(await stored(first.message.id)).toEqual(['R']);
    });

    it('every read carries the mentions with the name the app shows: the list (thread replies included), one message, the edit answer', async () => {
      const sent = await send('O', 'mem', [id.R, id.A]);
      for (const k of ['O', 'R', 'V', 'A'] as const) {
        expect(named({ message: (await listed(k, 'mem', sent.message.id)) ?? {} })).toEqual([
          'A:Ada',
          'R:Rae',
        ]);
        expect(named(await one(k, sent.message.id))).toEqual(['A:Ada', 'R:Rae']);
      }
      const edited = await chat.edit(user('O'), sent.message.id, 'O says hi again');
      expect(named(edited)).toEqual(['A:Ada', 'R:Rae']);
      expect(await stored(sent.message.id)).toEqual(['A', 'R']);
    });

    it('tripwire, at read: a person named who can no longer read the space (ban, move, left it) drops from every read; a reader in a block with them never sees them; undoing it shows them again', async () => {
      const sent = await send('O', 'mem', [id.R, id.V]);
      const seen = async (k: Key) => [
        named(await one(k, sent.message.id)),
        named({ message: (await listed(k, 'mem', sent.message.id)) ?? {} }),
      ];
      expect(await seen('Q')).toEqual([
        ['R:Rae', 'V:Vera'],
        ['R:Rae', 'V:Vera'],
      ]);
      await ban('R');
      expect(await seen('Q')).toEqual([['V:Vera'], ['V:Vera']]);
      expect(await seen('A')).toEqual([['V:Vera'], ['V:Vera']]);
      await unban('R');
      await prisma.user.update({ where: { id: id.R }, data: { coach_id: id.B } });
      expect(await seen('Q')).toEqual([['V:Vera'], ['V:Vera']]);
      await prisma.user.update({ where: { id: id.R }, data: { coach_id: id.A } });
      await leave('R', 'mem', new Date());
      expect(await seen('Q')).toEqual([['V:Vera'], ['V:Vera']]);
      await leave('R', 'mem', null);
      await prisma.userBlock.create({ data: { blocker_id: id.Q, blocked_id: id.R } });
      await prisma.userBlock.create({ data: { blocker_id: id.V, blocked_id: id.Q } });
      expect(await seen('Q')).toEqual([[], []]);
      expect(await seen('A')).toEqual([
        ['R:Rae', 'V:Vera'],
        ['R:Rae', 'V:Vera'],
      ]);
      await prisma.userBlock.deleteMany({ where: { blocker_id: { in: [id.Q, id.V] } } });
      expect(await seen('Q')).toEqual([
        ['R:Rae', 'V:Vera'],
        ['R:Rae', 'V:Vera'],
      ]);
    });

    it("tripwire: a public space's row read by the author's own coach from outside the space (Rule D) carries no mention", async () => {
      const sent = await send('X', 'pub', [id.O]);
      expect(await stored(sent.message.id)).toEqual(['O']);
      expect(named(await one('A', sent.message.id))).toEqual(['O:Olive']);
      const outside = await one('B', sent.message.id);
      expect(outside.message.id).toBe(sent.message.id);
      expect(named(outside)).toEqual([]);
    });

    it("a deleted or coach-removed message's mentions vanish from every read and answer", async () => {
      const mine = await send('O', 'mem', [id.R]);
      const gone = await chat.remove(user('O'), mine.message.id);
      expect(gone.message.deleted).toBe(true);
      expect(named(gone)).toEqual([]);
      expect(named(await one('R', mine.message.id))).toEqual([]);
      const theirs = await send('V', 'mem', [id.R]);
      const removed = await chat.remove(user('A'), theirs.message.id);
      expect(named(removed)).toEqual([]);
      expect(named({ message: (await listed('R', 'mem', theirs.message.id)) ?? {} })).toEqual([]);
      expect(named(await one('R', theirs.message.id))).toEqual([]);
      for (const m of [mine, theirs])
        expect(await feed('R')).not.toContain(`${m.message.id}:mention`);
    });

    it('the live stream carries ids only: no mention, name or words', async () => {
      await send('O', 'mem', [id.R], { body: 'stream check' });
      const payloads = JSON.stringify(broadcast.mock.calls);
      expect(payloads).not.toContain(id.R);
      expect(payloads).not.toContain('stream check');
    });

    it('Activity: a message naming the person is kind mention and wins over reply; the Mentions filter holds only mentions; the badge counts them', async () => {
      const root = await send('R', 'mem', []);
      const plain = await send('O', 'mem', [id.R]);
      const replyNaming = await send('V', 'mem', [id.R], { parent: root.message.id });
      const reply = await send('V', 'mem', [], { parent: root.message.id });
      const all = await feed('R');
      expect(all).toEqual(
        expect.arrayContaining([
          `${plain.message.id}:mention`,
          `${replyNaming.message.id}:mention`,
          `${reply.message.id}:reply`,
        ]),
      );
      expect(all).not.toContain(`${replyNaming.message.id}:reply`);
      const mentions = await feed('R', 'mentions');
      expect(mentions).toEqual(
        expect.arrayContaining([
          `${plain.message.id}:mention`,
          `${replyNaming.message.id}:mention`,
        ]),
      );
      expect(mentions.every((m) => m.endsWith(':mention'))).toBe(true);
      expect(mentions).not.toContain(`${reply.message.id}:reply`);
      // Replies holds replies: the reply that also names R is there as a reply.
      expect(await feed('R', 'replies')).toEqual(
        expect.arrayContaining([`${replyNaming.message.id}:reply`, `${reply.message.id}:reply`]),
      );
      const page = await activity.list(user('R'), { filter: 'mentions' });
      expect(page).toMatchObject({ filter: 'mentions', mentions: true });
      expect(page.unread_count).toBeGreaterThanOrEqual(3);
      // V is not named in `plain` (O names R only): it is no mention for V. (V is named in earlier cases' messages.)
      expect(await feed('V')).not.toContain(`${plain.message.id}:mention`);
    });

    it('tripwire, Activity: a mention by an author in a block either way, banned or moved away hides; a space the person left or lost hides; undone, it shows again', async () => {
      const m = await send('O', 'mem', [id.R]);
      const row = `${m.message.id}:mention`;
      expect(await feed('R', 'mentions')).toContain(row);
      await prisma.userBlock.create({ data: { blocker_id: id.R, blocked_id: id.O } });
      expect(await feed('R', 'mentions')).not.toContain(row);
      await prisma.userBlock.deleteMany({ where: { blocker_id: id.R } });
      await prisma.userBlock.create({ data: { blocker_id: id.O, blocked_id: id.R } });
      expect(await feed('R', 'mentions')).not.toContain(row);
      await prisma.userBlock.deleteMany({ where: { blocker_id: id.O } });
      await ban('O');
      expect(await feed('R', 'mentions')).not.toContain(row);
      await unban('O');
      await prisma.user.update({ where: { id: id.O }, data: { coach_id: id.B } });
      expect(await feed('R', 'mentions')).not.toContain(row);
      await prisma.user.update({ where: { id: id.O }, data: { coach_id: id.A } });
      await leave('R', 'mem', new Date());
      expect(await feed('R', 'mentions')).not.toContain(row);
      await leave('R', 'mem', null);
      await ban('R');
      expect(await feed('R', 'mentions')).not.toContain(row);
      await unban('R');
      expect(await feed('R', 'mentions')).toContain(row);
    });

    it('tripwire, push: one mention push to each person named who reads the space now, naming the sender as they see them; Mute all, a block since and a left space get none', async () => {
      process.env.FEATURE_COMMUNITY_SPACE_PUSH = 'true';
      try {
        await mode('V', 'mem', 'mute_all');
        const m = await send('O', 'mem', [id.R, id.V, id.Q, id.L]);
        await prisma.userBlock.create({ data: { blocker_id: id.Q, blocked_id: id.O } });
        await leave('L', 'mem', new Date());
        await push.messageStored(m.message.id);
        const calls = sendPush.mock.calls.map((c) => c[0]);
        const to = (k: Key) => calls.filter((c) => c.user_id === id[k]);
        expect(to('R')).toEqual([
          expect.objectContaining({
            dedupe_key: `space-push:${m.message.id}:${id.R}`,
            context: {
              spacePush: expect.objectContaining({
                kind: 'mention',
                space: 'Men mem',
                from: 'Olive',
              }),
            },
          }),
        ]);
        for (const k of ['V', 'Q', 'L', 'O'] as const) expect(to(k)).toEqual([]);
      } finally {
        delete process.env.FEATURE_COMMUNITY_SPACE_PUSH;
        await mode('V', 'mem', 'mute_low');
        await prisma.userBlock.deleteMany({ where: { blocker_id: id.Q } });
        await leave('L', 'mem', null);
      }
    });

    it('row security on community_message_mentions: the person named and the author read their own rows while they read the space; nobody else; no signed-in role writes', async () => {
      const m = await send('O', 'mem', [id.R]);
      expect(await rowsAs('R', m.message.id)).toEqual(['R']);
      expect(await rowsAs('O', m.message.id)).toEqual(['R']);
      expect(await rowsAs('V', m.message.id)).toEqual([]);
      expect(await rowsAs('X', m.message.id)).toEqual([]);
      await ban('R');
      expect(await rowsAs('R', m.message.id)).toEqual([]);
      await unban('R');
      await prisma.userBlock.create({ data: { blocker_id: id.R, blocked_id: id.O } });
      // Fix 1: a block between the person named and the author hides neither from their own row (W7).
      expect(await rowsAs('R', m.message.id)).toEqual(['R']);
      expect(await rowsAs('O', m.message.id)).toEqual(['R']);
      await prisma.userBlock.deleteMany({ where: { blocker_id: id.R } });
      const write = (k: Key, sql: string, ...args: unknown[]) =>
        as(k, (tx) => tx.$executeRawUnsafe(sql, ...args)).then(() => 'ok', pgCode);
      expect(
        await write(
          'O',
          `INSERT INTO "community_message_mentions" ("message_id", "user_id", "author_id", "cohort_id") VALUES ($1::uuid, $2, $3, $4::uuid)`,
          m.message.id,
          id.V,
          id.O,
          space.mem,
        ),
      ).toBe(DENIED);
      const changed = await as('O', (tx) =>
        tx.$executeRawUnsafe(
          `UPDATE "community_message_mentions" SET "user_id" = $1 WHERE "message_id" = $2::uuid`,
          id.V,
          m.message.id,
        ),
      ).catch(pgCode);
      expect([0, DENIED]).toContain(changed);
      const removed = await as('R', (tx) =>
        tx.$executeRawUnsafe(
          `DELETE FROM "community_message_mentions" WHERE "message_id" = $1::uuid`,
          m.message.id,
        ),
      ).catch(pgCode);
      expect([0, DENIED]).toContain(removed);
      expect(await stored(m.message.id)).toEqual(['R']);
      expect(await write('O', `SELECT 1 FROM "community_message_mentions"`)).toBe('ok');
      expect(
        await as(
          'O',
          (tx) => tx.$queryRawUnsafe(`SELECT 1 FROM "community_message_mentions"`),
          'anon',
        ).then(() => 'ok', pgCode),
      ).toBe(DENIED);
    });

    it('the switch off (the default): the field is accepted and ignored, nothing is stored, every answer carries `mentions: []`, no mention push, the Mentions filter is empty', async () => {
      delete process.env.FEATURE_COMMUNITY_MENTIONS;
      process.env.FEATURE_COMMUNITY_SPACE_PUSH = 'true';
      try {
        const m = await send('O', 'mem', [id.R]);
        expect(m.message.mentions).toEqual([]);
        expect(await stored(m.message.id)).toEqual([]);
        expect(await one('R', m.message.id)).toHaveProperty('message.mentions', []);
        await push.messageStored(m.message.id);
        expect(JSON.stringify(sendPush.mock.calls)).not.toContain('"mention"');
        const page = await activity.list(user('R'), { filter: 'mentions' });
        expect(page).toMatchObject({ filter: 'mentions', items: [], mentions: false });
        // Rows stored while it was on stay stored and return when it is on again.
        process.env.FEATURE_COMMUNITY_MENTIONS = 'true';
        const on = await send('O', 'mem', [id.R]);
        delete process.env.FEATURE_COMMUNITY_MENTIONS;
        expect(await one('R', on.message.id)).toHaveProperty('message.mentions', []);
        expect(await feed('R', 'all')).not.toContain(`${on.message.id}:mention`);
      } finally {
        delete process.env.FEATURE_COMMUNITY_SPACE_PUSH;
      }
    });

    it('R1 (d): each check drops only its own place, never a 400, and the words stay as sent; a person with no place left is not stored; at one start the first listed stays', async () => {
      const body = 'hi Rae, @Vera and @Nell @Rae';
      const v = body.indexOf('@Vera');
      const sent = await sendAs(chat, 'O', 'mem', body, [
        { user_id: id.R, start: body.lastIndexOf('@Rae'), length: 5 }, // 1: one unit past the end of the body
        { user_id: id.R, start: body.indexOf(' Rae'), length: 4 }, // 2: " Rae" does not start with "@"
        { user_id: id.V, start: v, length: 5 }, // kept
        { user_id: id.V, start: v, length: 5 }, // 3: overlaps the place kept before it
        { user_id: id.R, start: v, length: 5 }, // 4: the words there are "@Vera", not "@Rae"
        { user_id: id.N, start: body.indexOf('@Nell'), length: 5 }, // 5: N cannot read this space (mentionable())
      ]);
      expect(sent.message.body).toBe(body);
      expect(placed(sent)).toEqual({ V: [{ start: v, length: 5 }] });
      expect(await storedPlaces(sent.message.id)).toEqual({ V: [{ start: v, length: 5 }] });
      expect((await one('R', sent.message.id)).message.body).toBe(body);
      // Two people this space shows by the same name: the place listed first at a start stays.
      await prisma.user.update({ where: { id: id.V }, data: { name: 'Rae Moss' } });
      try {
        const both = await sendAs(chat, 'O', 'mem', '@Rae hi', [
          { user_id: id.V, start: 0, length: 4 },
          { user_id: id.R, start: 0, length: 4 },
        ]);
        expect(await storedPlaces(both.message.id)).toEqual({ V: [{ start: 0, length: 4 }] });
      } finally {
        await prisma.user.update({ where: { id: id.V }, data: { name: NAME.V } });
      }
    });

    it('names in the words: a full name the coach picked from the list is stored as the first name, on a send, a reply and an edit; each reader is given the words with the names they may see', async () => {
      const reads = async (k: Key, messageId: string) => {
        const { message } = await one(k, messageId);
        for (const m of message.mentions ?? [])
          for (const p of (m as unknown as { places: Array<{ start: number; length: number }> })
            .places)
            expect(message.body?.slice(p.start, p.start + p.length)).toBe(`@${m.name}`);
        return [message.body, ...named({ message })];
      };
      const nell = { user_id: id.N, start: 0, length: 10 };
      const root = await sendAs(chat, 'A', 'open', '@Nell Hart and @Rae Lund, well done', [
        nell,
        { user_id: id.R, start: 15, length: 9 },
      ]);
      expect(await storedPlaces(root.message.id)).toEqual({
        N: [{ start: 0, length: 5 }],
        R: [{ start: 10, length: 4 }],
      });
      expect(await reads('A', root.message.id)).toEqual([
        '@Nell Hart and @Rae Lund, well done',
        'N:Nell Hart',
        'R:Rae Lund',
      ]);
      expect(await reads('O', root.message.id)).toEqual([
        '@Nell and @Rae, well done',
        'N:Nell',
        'R:Rae',
      ]);
      const reply = await sendAs(chat, 'A', 'open', '@Nell Hart yes', [nell], root.message.id);
      expect(await reads('O', reply.message.id)).toEqual(['@Nell yes', 'N:Nell']);
      await editAs(chat, 'A', reply.message.id, '@Nell Hart no', [nell]);
      expect(await reads('O', reply.message.id)).toEqual(['@Nell no', 'N:Nell']);
      // Everybody reads the coach's full name, and a first name in the words is made full for who may read it.
      const up = await sendAs(chat, 'O', 'open', 'hi @Ada Coach', [
        { user_id: id.A, start: 3, length: 10 },
      ]);
      expect(await reads('N', up.message.id)).toEqual(['hi @Ada Coach', 'A:Ada Coach']);
    });

    it('R1 (e): places are UTF-16 code units of the body as stored: an emoji before the name counts two, and the route trims the body before the places are read (the phone counts after its own trim)', async () => {
      const pipe = new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      });
      const typed: { body: string; mentions?: unknown } = await pipe.transform(
        {
          body: '  💪 @Rae  ',
          mentions: [
            { user_id: id.R, start: 3, length: 4 }, // UTF-16: the emoji is two units, then a space
            { user_id: id.R, start: 2, length: 4 }, // code points: dropped
            { user_id: id.R, start: 5, length: 4 }, // counted before the trim: dropped
          ],
        },
        { type: 'body', metatype: CreateMessageDto },
      );
      expect(typed.body).toBe('💪 @Rae');
      const sent = await sendAs(chat, 'O', 'mem', typed.body, typed.mentions);
      expect(sent.message.body).toBe('💪 @Rae');
      expect(placed(sent)).toEqual({ R: [{ start: 3, length: 4 }] });
      expect(await storedPlaces(sent.message.id)).toEqual({ R: [{ start: 3, length: 4 }] });
      expect(placed(await one('V', sent.message.id))).toEqual({ R: [{ start: 3, length: 4 }] });
    });

    it('R1 (f): every read carries { id, name, places }: the send answer, the list, one message, a thread reply and a photo caption', async () => {
      const byName = (x: { message: object }) =>
        [...((Reflect.get(x.message, 'mentions') ?? []) as Named[])].sort((p, q) =>
          p.name.localeCompare(q.name),
        );
      const r = { start: 3, length: 4 };
      const a = { start: 12, length: 4 };
      const sent = await sendAs(chat, 'O', 'mem', 'hi @Rae and @Ada', [
        { user_id: id.R, ...r },
        { user_id: id.A, ...a },
      ]);
      const want = [
        { id: id.A, name: 'Ada', places: [a] },
        { id: id.R, name: 'Rae', places: [r] },
      ];
      expect(byName(sent)).toEqual(want);
      for (const k of ['O', 'R', 'V', 'A'] as const) {
        expect(byName({ message: (await listed(k, 'mem', sent.message.id)) ?? {} })).toEqual(want);
        expect(byName(await one(k, sent.message.id))).toEqual(want);
      }
      const o = [{ id: id.O, name: 'Olive', places: [{ start: 0, length: 6 }] }];
      const reply = await sendAs(
        chat,
        'R',
        'mem',
        '@Olive thanks',
        [{ user_id: id.O, start: 0, length: 6 }],
        sent.message.id,
      );
      expect(byName(reply)).toEqual(o);
      expect(byName(await one('V', reply.message.id))).toEqual(o);
      process.env.FEATURE_COMMUNITY_IMAGES = 'true';
      try {
        const photo = await sendAs(
          photos,
          'O',
          'mem',
          'look @Vera',
          [{ user_id: id.V, start: 5, length: 5 }],
          undefined,
          { key: mintImageKey(id.O, space.mem), width: 640, height: 480 },
        );
        const v = [{ id: id.V, name: 'Vera', places: [{ start: 5, length: 5 }] }];
        expect(photo.message).toMatchObject({ kind: 'image', body: 'look @Vera' });
        expect(byName(photo)).toEqual(v);
        expect(byName(await one('R', photo.message.id))).toEqual(v);
        expect(byName({ message: (await listed('V', 'mem', photo.message.id)) ?? {} })).toEqual(v);
      } finally {
        delete process.env.FEATURE_COMMUNITY_IMAGES;
      }
    });

    it('R1 (g): an edit carries the places for its new body: a person kept moves with the words, one left out loses the row, one added is stored and never pushed; an edit with no mentions field (an older build) leaves every place [] and the rows and Activity stay', async () => {
      process.env.FEATURE_COMMUNITY_SPACE_PUSH = 'true';
      try {
        const m = await sendAs(wired, 'O', 'mem', '@Rae @Vera', [
          { user_id: id.R, start: 0, length: 4 },
          { user_id: id.V, start: 5, length: 5 },
        ]);
        await Promise.all(rung.splice(0));
        const mentionPushes = sendPush.mock.calls
          .map((c) => c[0])
          .filter((c) => c.context.spacePush.kind === 'mention')
          .map((c) => keyOf(c.user_id));
        expect(mentionPushes).toContain('R');
        sendPush.mockClear();
        const edited = await editAs(wired, 'O', m.message.id, 'now @Quin and @Rae', [
          { user_id: id.Q, start: 4, length: 5 },
          { user_id: id.R, start: 14, length: 4 },
        ]);
        await Promise.all(rung.splice(0));
        const after = { Q: [{ start: 4, length: 5 }], R: [{ start: 14, length: 4 }] };
        expect(placed(edited)).toEqual(after);
        expect(await storedPlaces(m.message.id)).toEqual(after);
        expect(placed(await one('Q', m.message.id))).toEqual(after);
        expect(sendPush).not.toHaveBeenCalled();
        const older = await editAs(wired, 'O', m.message.id, 'now Quin and Rae');
        await Promise.all(rung.splice(0));
        expect(placed(older)).toEqual({ Q: [], R: [] });
        expect(await storedPlaces(m.message.id)).toEqual({ Q: [], R: [] });
        expect(await feed('Q', 'mentions')).toContain(`${m.message.id}:mention`);
        expect(sendPush).not.toHaveBeenCalled();
      } finally {
        delete process.env.FEATURE_COMMUNITY_SPACE_PUSH;
      }
    });

    it('R1 (h): with the switch off an edit ignores the field, every place on the message becomes [] and its rows stay; the answers carry mentions: []', async () => {
      const m = await sendAs(chat, 'O', 'mem', '@Rae hi', [{ user_id: id.R, start: 0, length: 4 }]);
      delete process.env.FEATURE_COMMUNITY_MENTIONS;
      const edited = await editAs(chat, 'O', m.message.id, '@Rae hi!', [
        { user_id: id.R, start: 0, length: 4 },
      ]);
      expect(edited.message.mentions).toEqual([]);
      expect(await one('R', m.message.id)).toHaveProperty('message.mentions', []);
      expect(await storedPlaces(m.message.id)).toEqual({ R: [] });
      process.env.FEATURE_COMMUNITY_MENTIONS = 'true';
      expect(placed(await one('R', m.message.id))).toEqual({ R: [] });
    });
  },
);
