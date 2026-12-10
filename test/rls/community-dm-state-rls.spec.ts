// DM-PARITY-READ-BE (owner 203-D67, #ALM-E56): the read line of a one-to-one chat (community_dm_state), live on the
// replayed migration chain. The real routes (controller + service + repository + CommunitySafetyService), the real DM
// list and GET /community/me; row reads and writes run as role authenticated. Each "0" or refusal follows a control.
// Coach A: space "mem" with clients O, V, T, P, Q and W (W has DMs off). Coach B: space "bmem" with client X.
// Threads: O-V, T-V, A-O; P-Q for the block.
import { randomUUID } from 'crypto';
import { Prisma, PrismaClient, type User } from '@prisma/client';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityRepository } from '../../src/community/community.repository';
import { CommunityService } from '../../src/community/community.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { CommunityDmsController } from '../../src/community/dms/community-dms.controller';
import { CommunityDmsRepository } from '../../src/community/dms/community-dms.repository';
import { CommunityDmsService } from '../../src/community/dms/community-dms.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import type { CommunityNotificationsService } from '../../src/community/notifications/community-notifications.service';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('community-dm-state-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

type Key = 'A' | 'B' | 'O' | 'V' | 'T' | 'P' | 'Q' | 'W' | 'X';
const PEOPLE: Key[] = ['A', 'B', 'O', 'V', 'T', 'P', 'Q', 'W', 'X'];
const COACH: Record<Key, 'A' | 'B' | null> = {
  A: null,
  B: null,
  O: 'A',
  V: 'A',
  T: 'A',
  P: 'A',
  Q: 'A',
  W: 'A',
  X: 'B',
};
const ROLE = (k: Key) => (k === 'A' || k === 'B' ? 'coach' : 'student');
const DENIED = '42501';
type Line = { last_read_at: string | null; last_read_message_id: string | null };
type Thread = { thread_id: string; other_user_id: string; unread_count?: number };

(DB_URL ? describe : describe.skip)(
  'DM-PARITY-READ-BE: DM read line and unread counts (routes, list, /me, row security)',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const db = stub<PrismaService>(prisma);
    const safety = new CommunitySafetyService(db);
    const realtime = stub<CommunityRealtimeService>({
      broadcastCommunityEvent: async () => undefined,
    });
    const push = stub<CommunityNotificationsService>({ sendCommunityPush: async () => undefined });
    const svc = new CommunityDmsService(
      new CommunityAccessService(db),
      new CommunityDmsRepository(db),
      realtime,
      push,
      safety,
    );
    const routes = stub<Record<string, (...a: unknown[]) => Promise<Line>>>(
      new CommunityDmsController(svc),
    );
    const community = new CommunityService(db, new CommunityRepository(db), safety);
    const ids = <K extends string>(list: readonly K[]) =>
      Object.fromEntries(list.map((k) => [k, randomUUID()])) as Record<K, string>;
    const id = ids(PEOPLE);
    const sub = ids(PEOPLE);
    const ws = ids(['A', 'B'] as const);
    const space = ids(['mem', 'bmem'] as const);
    const run = randomUUID().slice(0, 8);
    const t0 = Date.now() + 60_000;
    let tick = 0;
    const user = (k: Key) =>
      stub<User>({
        id: id[k],
        role: ROLE(k),
        coach_id: COACH[k] ? id[COACH[k] as 'A' | 'B'] : null,
      });
    const req = (k: Key) => ({ user: user(k) });
    const wsOf = (k: Key) => (k === 'B' || k === 'X' ? ws.B : ws.A);
    const key = (a: Key, b: Key) => CommunityDmsRepository.dmKey(wsOf(a), id[a], id[b]);
    const status = (p: Promise<unknown>) =>
      p.then(
        () => 200,
        (e: { status?: number; getStatus?: () => number }) => e.getStatus?.() ?? e.status ?? 500,
      );
    const getRead = (k: Key, other: Key) => routes.getRead(req(k), wsOf(k), id[other]);
    const markRead = (k: Key, other: Key, messageId: string) =>
      routes.markRead(req(k), wsOf(k), id[other], { message_id: messageId });
    // A DM message stored with sub-millisecond digits, as the database's own clock stores them.
    const dm = async (from: Key, to: Key, body = 'see you at six') => {
      const mid = randomUUID();
      await prisma.$executeRawUnsafe(
        `INSERT INTO "community_messages" ("id", "created_at", "workspace_id", "scope", "dm_key", "recipient_user_id", "sender_id", "body", "updated_at")
       VALUES ($1::uuid, $2::timestamptz + interval '123 microseconds', $3::uuid, 'dm', $4, $5, $6, $7, now())`,
        mid,
        new Date(t0 + 1000 * ++tick).toISOString(),
        wsOf(from),
        key(from, to),
        id[to],
        id[from],
        body,
      );
      return mid;
    };
    const del = (mid: string) =>
      prisma.$executeRaw`UPDATE "community_messages" SET "deleted_at" = now(), "visibility" = 'hidden' WHERE "id" = ${mid}::uuid`;
    const list = async (k: Key): Promise<Thread[]> =>
      stub<{ threads: Thread[] }>(await svc.listThreads(user(k), wsOf(k), { limit: '100' }))
        .threads;
    const unread = async (k: Key, other: Key) =>
      (await list(k)).find((t) => t.other_user_id === id[other])?.unread_count;
    const addUser = (
      k: Key,
    ) => prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
    VALUES (${id[k]}, ${sub[k]}, ${`dmstate-${id[k]}`}, ${`Dm ${k}`}, ${ROLE(k)}::"Role", ${COACH[k] ? id[COACH[k] as 'A' | 'B'] : null})`;
    const as = <T>(k: Key, query: (tx: Prisma.TransactionClient) => Promise<T>) =>
      prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
        await tx.$executeRawUnsafe(
          `SELECT set_config('request.jwt.claims', $1, true)`,
          JSON.stringify({ sub: sub[k], role: 'authenticated' }),
        );
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, id[k]);
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', $1, true)`, ROLE(k));
        return query(tx);
      });
    const code = (e: { code?: string; meta?: { code?: string } }) =>
      String(e.code === 'P2010' ? e.meta?.code : e.code);
    const rows = (k: Key, owner: Key, dmKey: string) =>
      as(k, (tx) =>
        tx.$queryRawUnsafe<{ n: number }[]>(
          `SELECT count(*)::int AS "n" FROM "community_dm_state" WHERE "user_id" = $1 AND "dm_key" = $2`,
          id[owner],
          dmKey,
        ),
      ).then((r) => r[0].n);
    const insert = (k: Key, owner: Key, dmKey: string) =>
      as(k, (tx) =>
        tx.$executeRawUnsafe(
          `INSERT INTO "community_dm_state" ("user_id", "dm_key", "last_read_at") VALUES ($1, $2, now())`,
          id[owner],
          dmKey,
        ),
      ).then((n) => n, code);
    const update = (k: Key, owner: Key, dmKey: string) =>
      as(k, (tx) =>
        tx.$executeRawUnsafe(
          `UPDATE "community_dm_state" SET "last_read_at" = now() WHERE "user_id" = $1 AND "dm_key" = $2`,
          id[owner],
          dmKey,
        ),
      ).then((n) => n, code);
    const remove = (k: Key, owner: Key, dmKey: string) =>
      as(k, (tx) =>
        tx.$executeRawUnsafe(
          `DELETE FROM "community_dm_state" WHERE "user_id" = $1 AND "dm_key" = $2`,
          id[owner],
          dmKey,
        ),
      ).then((n) => n, code);

    beforeAll(async () => {
      process.env.FEATURE_COMMUNITY_API = 'true';
      process.env.FEATURE_COMMUNITY_DM = 'true';
      for (const k of PEOPLE) await addUser(k);
      for (const c of ['A', 'B'] as const) {
        await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "dm_enabled_default", "updated_at")
        VALUES (${ws[c]}::uuid, ${id[c]}, 'RLS workspace', ${`dmstate-${run}-${c}`}, true, now())`;
      }
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "posting_policy", "visibility", "updated_at")
      VALUES (${space.mem}::uuid, ${ws.A}::uuid, 'RLS mem', 'chat', 'all', 'members', now()),
             (${space.bmem}::uuid, ${ws.B}::uuid, 'RLS bmem', 'chat', 'all', 'members', now())`;
      for (const k of ['O', 'V', 'T', 'P', 'Q', 'W', 'X'] as const) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "dm_enabled", "updated_at")
        VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'student', 'active', $5, now())`,
          randomUUID(),
          k === 'X' ? ws.B : ws.A,
          k === 'X' ? space.bmem : space.mem,
          id[k],
          k === 'W' ? false : null,
        );
      }
    });
    afterAll(async () => {
      delete process.env.FEATURE_COMMUNITY_API;
      delete process.env.FEATURE_COMMUNITY_DM;
      await prisma.$disconnect();
    });

    it('runs as a role that does not bypass row security, on a table that forces it', async () => {
      expect(
        await as(
          'O',
          (tx) => tx.$queryRaw<{ b: boolean }[]>`
      SELECT "rolbypassrls" AS "b" FROM pg_roles WHERE "rolname" = current_user`,
        ),
      ).toEqual([{ b: false }]);
      expect(
        await prisma.$queryRaw`SELECT "relrowsecurity" AS "on", "relforcerowsecurity" AS "forced" FROM pg_class
      WHERE "oid" = 'public.community_dm_state'::regclass`,
      ).toEqual([{ on: true, forced: true }]);
    });

    it('routes: both people of a DM read their own line; another community, DMs off and an unknown pair are refused', async () => {
      expect(await getRead('O', 'V')).toEqual({ last_read_at: null, last_read_message_id: null });
      expect(await getRead('V', 'O')).toEqual({ last_read_at: null, last_read_message_id: null });
      expect(await getRead('A', 'O')).toEqual({ last_read_at: null, last_read_message_id: null }); // the coach and a client
      expect(await status(routes.getRead(req('X'), ws.A, id.O))).toBe(404); // another coach's client
      expect(await status(routes.getRead(req('O'), ws.A, randomUUID()))).toBe(404);
      expect(await status(getRead('W', 'O'))).toBe(403); // W's DMs are off
      expect(await status(getRead('O', 'W'))).toBe(403); // and so is a DM with W
    });

    it('the read line only moves forward, only to a live message of this DM, and is each person’s own', async () => {
      const [m1, m2, m3] = [await dm('V', 'O'), await dm('O', 'V'), await dm('V', 'O')];
      const at = await markRead('O', 'V', m2);
      expect(at.last_read_message_id).toBe(m2);
      expect(Date.parse(at.last_read_at ?? '')).toBeGreaterThan(0);
      expect(await markRead('O', 'V', m1)).toEqual(at); // never backwards
      expect(await getRead('O', 'V')).toEqual(at);
      const later = await markRead('O', 'V', m3);
      expect(later.last_read_message_id).toBe(m3);
      expect(Date.parse(later.last_read_at ?? '')).toBeGreaterThan(
        Date.parse(at.last_read_at ?? ''),
      );
      expect(await status(markRead('O', 'V', await dm('T', 'V')))).toBe(404); // another DM's message
      const gone = await dm('V', 'O');
      await del(gone);
      expect(await status(markRead('O', 'V', gone))).toBe(404); // a deleted one
      expect(await status(markRead('O', 'V', randomUUID()))).toBe(404);
      expect(await getRead('O', 'V')).toEqual(later); // none of them moved it
      expect(await getRead('V', 'O')).toEqual({ last_read_at: null, last_read_message_id: null }); // O's line is O's alone
    });

    it('unread_count: the other person’s live messages after the line; never your own or a deleted one; drops on read', async () => {
      expect(await unread('O', 'A')).toBeUndefined(); // control: before any message the pair has no thread to count
      const a1 = await dm('A', 'O');
      await dm('O', 'A');
      const a2 = await dm('A', 'O');
      expect(await unread('O', 'A')).toBe(2); // A's two
      expect(await unread('A', 'O')).toBe(1); // O's one, on the coach's list
      await dm('O', 'A');
      expect(await unread('O', 'A')).toBe(2); // your own message never counts
      expect(await unread('A', 'O')).toBe(2);
      await del(a1);
      expect(await unread('O', 'A')).toBe(1); // a deleted message leaves the count
      await markRead('O', 'A', a2); // the message's own stored time, microseconds included
      expect(await unread('O', 'A')).toBe(0);
      expect(await unread('A', 'O')).toBe(2); // O's line does not move A's
      await dm('A', 'O');
      expect(await unread('O', 'A')).toBe(1);
    });

    it('unread_count stops at 99', async () => {
      await prisma.$executeRawUnsafe(
        `INSERT INTO "community_messages" ("id", "created_at", "workspace_id", "scope", "dm_key", "recipient_user_id", "sender_id", "body", "updated_at")
       SELECT gen_random_uuid(), $1::timestamptz + make_interval(secs => g), $2::uuid, 'dm', $3, $4, $5, 'n' || g, now()
       FROM generate_series(1, 101) AS g`,
        new Date(t0 + 1000 * ++tick).toISOString(),
        ws.A,
        key('T', 'V'),
        id.T,
        id.V,
      );
      tick += 200;
      expect(await unread('T', 'V')).toBe(99);
    });

    it('GET /community/me: dm_messages is the sum of the DM list’s unread counts; 0 with DMs off', async () => {
      const me = async (k: Key) => (await community.getMe(user(k))).unread.dm_messages;
      const sum = async (k: Key) => (await list(k)).reduce((n, t) => n + (t.unread_count ?? 0), 0);
      await dm('V', 'O');
      const total = await sum('O');
      expect(total).toBeGreaterThanOrEqual(2); // V's new one and A's last one
      expect(await me('O')).toBe(total);
      expect(await me('A')).toBe(await sum('A')); // the coach's own community
      expect(await me('A')).toBeGreaterThanOrEqual(2);
      delete process.env.FEATURE_COMMUNITY_DM;
      try {
        expect(await me('O')).toBe(0); // DMs off: no DM count, as every DM read is silenced
      } finally {
        process.env.FEATURE_COMMUNITY_DM = 'true';
      }
      expect(await me('W')).toBe(0); // W's own DMs are off
    });

    it('a block either way drops the thread and its count from the list and from /me, and refuses both routes', async () => {
      const p1 = await dm('Q', 'P');
      expect(await unread('P', 'Q')).toBe(1); // control
      const before = (await community.getMe(user('P'))).unread.dm_messages;
      await prisma.userBlock.create({ data: { blocker_id: id.Q, blocked_id: id.P } });
      expect(await unread('P', 'Q')).toBeUndefined();
      expect((await community.getMe(user('P'))).unread.dm_messages).toBe(before - 1);
      expect(await status(getRead('P', 'Q'))).toBe(403);
      expect(await status(markRead('P', 'Q', p1))).toBe(403);
      await prisma.userBlock.deleteMany({ where: { blocker_id: id.Q, blocked_id: id.P } });
    });

    it('row security: the owner reads and writes their own row; the other person and a third person cannot', async () => {
      const k = key('O', 'V');
      expect(await rows('O', 'O', k)).toBe(1); // control: O's row from the routes
      expect(await update('O', 'O', k)).toBe(1); // O changes it
      expect(await rows('V', 'O', k)).toBe(0); // the other person in the DM cannot read it
      expect(await update('V', 'O', k)).toBe(0); // nor change it
      expect(await insert('V', 'O', key('O', 'T'))).toBe(DENIED); // nor write one for O
      expect(await rows('T', 'O', k)).toBe(0); // a third person cannot read it
      expect(await update('T', 'O', k)).toBe(0);
      expect(await insert('T', 'T', k)).toBe(DENIED); // nor hold a line in a DM they are not in
      expect(await rows('X', 'O', k)).toBe(0); // another coach's client
      expect(await remove('O', 'O', k)).toBe(0); // no one deletes through the API roles (the server's erasure does)
      expect(await rows('O', 'O', k)).toBe(1);
      expect(await insert('T', 'T', key('T', 'V'))).toBe(1); // control: T writes their own line in their own DM
      expect(await rows('T', 'T', key('T', 'V'))).toBe(1);
      expect(await insert('O', 'O', `${k}:${id.T}`)).toBe(DENIED); // a key that is not exactly two people matches no one
    });

    it('row security: a blocked pair cannot write a line in their DM (either way), and the owner still reads their own row', async () => {
      const k = key('P', 'Q');
      expect(await insert('P', 'P', k)).toBe(1); // control before the block
      expect(await update('P', 'P', k)).toBe(1);
      await prisma.userBlock.create({ data: { blocker_id: id.P, blocked_id: id.Q } });
      expect(await update('P', 'P', k)).toBe(0); // the blocker
      expect(await insert('Q', 'Q', k)).toBe(DENIED); // and the one blocked
      expect(await rows('P', 'P', k)).toBe(1); // their own row stays theirs to read, as a space read row
      await prisma.userBlock.deleteMany({ where: { blocker_id: id.P, blocked_id: id.Q } });
      await prisma.userBlock.create({ data: { blocker_id: id.Q, blocked_id: id.P } });
      expect(await update('P', 'P', k)).toBe(0); // the other way
      await prisma.userBlock.deleteMany({ where: { blocker_id: id.Q, blocked_id: id.P } });
      expect(await update('P', 'P', k)).toBe(1); // unblocked: writes again
    });
  },
);
