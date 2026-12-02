// COMMUNITY-ACTIVITY-BE (agent alm; 203-D62, #203-E124; it feeds S2_c11_activity): the Activity feed and its read
// marker, live on the replayed migration chain (20270502011771). The real routes (controller + service +
// CommunitySafetyService) and the real space read line (CommunitySpaceReadsService); row reads and writes of the new
// table run as role authenticated. Each "hidden" case of the class table follows its control, a row of the same
// shape that shows.
// Coach A: members-only chat "mem" (O, V, P, K1, K2, Z, M), Announcements "ann" and a chat "open" for all of A's
// clients, a members chat "gone" (O, V) and a members chat "arch" (O, V). Coach B: "bmem" with client X.
import { randomUUID } from 'crypto';
import { Prisma, PrismaClient, type User } from '@prisma/client';
import { CommunityActivityController } from '../../src/community/activity/community-activity.controller';
import { CommunityActivityService } from '../../src/community/activity/community-activity.service';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { CommunitySpaceReadsService } from '../../src/community/space-reads/community-space-reads.service';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('community-activity-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

type Key = 'A' | 'B' | 'O' | 'V' | 'P' | 'K1' | 'K2' | 'Z' | 'M' | 'N' | 'X';
type Space = 'mem' | 'ann' | 'open' | 'gone' | 'arch' | 'bmem';
const PEOPLE: Key[] = ['A', 'B', 'O', 'V', 'P', 'K1', 'K2', 'Z', 'M', 'N', 'X'];
const COACH: Record<Key, 'A' | 'B' | null> = {
  A: null,
  B: null,
  O: 'A',
  V: 'A',
  P: 'A',
  K1: 'A',
  K2: 'A',
  Z: 'A',
  M: 'A',
  N: 'A',
  X: 'B',
};
const NAME: Record<Key, string> = {
  A: 'Ada Coach',
  B: 'Bo Coach',
  O: 'Olive Stone',
  V: 'Vera Moss',
  P: 'Pia Lund',
  K1: 'Kit One',
  K2: 'Kai Two',
  Z: 'Zed Ban',
  M: 'Max Move',
  N: 'Nell Hart',
  X: 'Xan Pike',
};
const ROLE = (k: Key) => (k === 'A' || k === 'B' ? 'coach' : 'student');
const DENIED = '42501';

(DB_URL ? describe : describe.skip)(
  'COMMUNITY-ACTIVITY-BE: the Activity feed, its filters, pages and read marker (live)',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const db = stub<PrismaService>(prisma);
    const safety = new CommunitySafetyService(db);
    const routes = new CommunityActivityController(new CommunityActivityService(db, safety));
    const reads = new CommunitySpaceReadsService(db, new CommunityAccessService(db), safety);
    const ids = <K extends string>(list: readonly K[]) =>
      Object.fromEntries(list.map((k) => [k, randomUUID()])) as Record<K, string>;
    const id = ids(PEOPLE);
    const sub = ids(PEOPLE);
    const ws = ids(['A', 'B'] as const);
    const space = ids(['mem', 'ann', 'open', 'gone', 'arch', 'bmem'] as const);
    const run = randomUUID().slice(0, 8);
    const t0 = Date.now() - 3 * 3600_000; // every seeded message is in the past, so a mark at now() covers it
    let tick = 0;
    const at = () => new Date(t0 + 1000 * ++tick);
    const user = (k: Key) =>
      stub<User>({
        id: id[k],
        role: ROLE(k),
        coach_id: COACH[k] ? id[COACH[k] as 'A' | 'B'] : null,
      });
    const req = (k: Key) =>
      stub<Parameters<CommunityActivityController['list']>[0]>({ user: user(k) });
    const status = (p: Promise<unknown>) =>
      p.then(
        () => 200,
        (e: { status?: number }) => e.status ?? 500,
      );
    const code = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: { getResponse?: () => { code?: string } }) => e.getResponse?.().code ?? 'error',
      );
    const wsOf = (s: Space) => (s === 'bmem' ? ws.B : ws.A);
    const say = async (
      k: Key,
      s: Space,
      extra: Partial<Prisma.CommunityMessageUncheckedCreateInput> = {},
    ) =>
      (
        await prisma.communityMessage.create({
          data: {
            workspace_id: wsOf(s),
            cohort_id: space[s],
            scope: 'cohort',
            sender_id: id[k],
            body: `${k} says hi`,
            created_at: at(),
            ...extra,
          },
        })
      ).id;
    const reply = async (
      k: Key,
      s: Space,
      root: string,
      extra: Partial<Prisma.CommunityMessageUncheckedCreateInput> = {},
    ) => {
      const r = await prisma.communityMessage.findFirstOrThrow({
        where: { id: root },
        select: { created_at: true },
      });
      return say(k, s, { parent_message_id: root, parent_message_at: r.created_at, ...extra });
    };
    const page = (k: Key, q: Record<string, string> = {}) => routes.list(req(k), q);
    const feed = async (k: Key, q: Record<string, string> = {}) =>
      (await page(k, { limit: '50', ...q })).items;
    const feedIds = async (k: Key, q: Record<string, string> = {}) =>
      (await feed(k, q)).map((i) => i.id);
    const addUser = (
      k: Key,
    ) => prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
    VALUES (${id[k]}, ${sub[k]}, ${`activity-${id[k]}`}, ${NAME[k]}, ${ROLE(k)}::"Role", ${COACH[k] ? id[COACH[k] as 'A' | 'B'] : null})`;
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
    const addMarker = (k: Key, owner: Key, w: 'A' | 'B') =>
      as(k, (tx) =>
        tx.$executeRawUnsafe(
          `INSERT INTO "community_activity_reads" ("user_id", "workspace_id", "last_read_at") VALUES ($1, $2::uuid, now())`,
          id[owner],
          ws[w],
        ),
      ).then(() => 'ok', pgCode);
    const markers = (k: Key, owner: Key) =>
      as(k, (tx) =>
        tx.$queryRawUnsafe<{ n: number }[]>(
          `SELECT count(*)::int AS "n" FROM "community_activity_reads" WHERE "user_id" = $1`,
          id[owner],
        ),
      ).then((r) => r[0].n);

    // The seeded rows, by name (filled in beforeAll).
    const m: Record<string, string> = {};

    beforeAll(async () => {
      process.env.FEATURE_COMMUNITY_API = 'true';
      for (const k of PEOPLE) await addUser(k);
      for (const c of ['A', 'B'] as const) {
        await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
        VALUES (${ws[c]}::uuid, ${id[c]}, 'Activity workspace', ${`activity-${run}-${c}`}, now())`;
      }
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "posting_policy", "visibility", "updated_at")
      VALUES (${space.mem}::uuid, ${ws.A}::uuid, 'Act mem', 'chat', 'all', 'members', now()),
             (${space.ann}::uuid, ${ws.A}::uuid, 'Announcements', 'announcement', 'coach', 'clients', now()),
             (${space.open}::uuid, ${ws.A}::uuid, 'Act open', 'chat', 'all', 'clients', now()),
             (${space.gone}::uuid, ${ws.A}::uuid, 'Act gone', 'chat', 'all', 'members', now()),
             (${space.arch}::uuid, ${ws.A}::uuid, 'Act arch', 'chat', 'all', 'members', now()),
             (${space.bmem}::uuid, ${ws.B}::uuid, 'Act bmem', 'chat', 'all', 'members', now())`;
      const rows: Array<[Space, Key]> = [
        ['mem', 'O'],
        ['mem', 'V'],
        ['mem', 'P'],
        ['mem', 'K1'],
        ['mem', 'K2'],
        ['mem', 'Z'],
        ['mem', 'M'],
        ['gone', 'O'],
        ['gone', 'V'],
        ['arch', 'O'],
        ['arch', 'V'],
        ['bmem', 'X'],
      ];
      for (const [s, k] of rows) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
        VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'student', 'active', now())`,
          randomUUID(),
          wsOf(s),
          space[s],
          id[k],
        );
      }

      // t1: O starts a thread in mem.
      m.t1 = await say('O', 'mem');
      m.r1 = await reply('V', 'mem', m.t1, { body: 'v'.repeat(130) }); // shows: a reply in a thread O started
      m.r2 = await reply('A', 'mem', m.t1); // shows: the coach's reply
      m.r3 = await reply('O', 'mem', m.t1); // hidden: O's own
      m.r4 = await reply('V', 'mem', m.t1, { deleted_at: new Date() }); // hidden: deleted
      m.r5 = await reply('K1', 'mem', m.t1); // hidden once O blocks K1
      m.r6 = await reply('K2', 'mem', m.t1); // hidden once K2 blocks O
      m.r7 = await reply('Z', 'mem', m.t1); // hidden once Z is banned
      m.r8 = await reply('M', 'mem', m.t1); // hidden once M moves to coach B
      m.r9 = await reply('V', 'mem', m.t1, { plan_context_type: 'community_post_comment' }); // hidden: not a chat row
      m.r21 = await reply('V', 'mem', m.t1, { kind: 'voice', body: null, voice_duration_ms: 4000 }); // shows: a voice reply
      // t2: P starts; V answers before O joins (hidden), O replies, V answers again (shows: a thread O replied in).
      m.t2 = await say('P', 'mem');
      m.r10 = await reply('V', 'mem', m.t2);
      m.r11 = await reply('O', 'mem', m.t2);
      m.r12 = await reply('V', 'mem', m.t2);
      // t3: P starts; V answers (hidden); O follows it from `since` on; V answers again (shows).
      m.t3 = await say('P', 'mem');
      m.r13 = await reply('V', 'mem', m.t3);
      await prisma.communityThreadPref.create({
        data: {
          user_id: id.O,
          thread_message_id: m.t3,
          cohort_id: space.mem,
          state: 'followed',
          since: at(),
        },
      });
      m.r14 = await reply('V', 'mem', m.t3);
      // t4, t5: threads O replied in, then muted (t4) or left (t5): later replies are hidden.
      m.t4 = await say('P', 'mem');
      m.r4o = await reply('O', 'mem', m.t4);
      m.t5 = await say('P', 'mem');
      m.r5o = await reply('O', 'mem', m.t5);
      await prisma.communityThreadPref.create({
        data: {
          user_id: id.O,
          thread_message_id: m.t4,
          cohort_id: space.mem,
          state: 'muted',
          since: at(),
        },
      });
      await prisma.communityThreadPref.create({
        data: {
          user_id: id.O,
          thread_message_id: m.t5,
          cohort_id: space.mem,
          state: 'left',
          since: at(),
        },
      });
      m.r15 = await reply('V', 'mem', m.t4);
      m.r16 = await reply('V', 'mem', m.t5);
      // t6 in open (O leaves the space later), t7 in gone (O's row is removed later), t8 in arch (archived later).
      m.t6 = await say('O', 'open');
      m.r17 = await reply('V', 'open', m.t6);
      m.t7 = await say('O', 'gone');
      m.r18 = await reply('V', 'gone', m.t7);
      m.t8 = await say('O', 'arch');
      m.r19 = await reply('V', 'arch', m.t8);
      // Announcements: the coach's first message shows to O; a deleted one does not; a coach's first message in a
      // chat space is not an announcement; a reply in a thread O is not in does not show.
      m.a1 = await say('A', 'ann', { body: 'Week 3 starts Monday' });
      m.a3 = await say('A', 'ann', { deleted_at: new Date() });
      m.a2 = await say('A', 'open');
      m.r20 = await reply('V', 'ann', m.a1);
      // A direct message to O is not Activity.
      m.dm = (
        await prisma.communityMessage.create({
          data: {
            workspace_id: ws.A,
            scope: 'dm',
            dm_key: `${id.O}:${id.V}`,
            recipient_user_id: id.O,
            sender_id: id.V,
            body: 'dm',
            created_at: at(),
          },
        })
      ).id;
      // Coach B's community: B starts a thread, X answers.
      m.tb = await say('B', 'bmem');
      m.rb = await reply('X', 'bmem', m.tb);
      // Threads K1, Z and M start (blocked, banned, moved away later): O replied in each, then V answers (shows,
      // until the thread's own author is hidden from O).
      for (const [k, t, r] of [
        ['K1', 't10', 'r22'],
        ['Z', 't11', 'r23'],
        ['M', 't12', 'r24'],
      ] as const) {
        m[t] = await say(k, 'mem');
        await reply('O', 'mem', m[t]);
        m[r] = await reply('V', 'mem', m[t]);
      }
      // A member's own post in Announcements is not an announcement.
      m.a4 = await say('V', 'ann');
      // A reaction is never Activity.
      await prisma.communityResponse
        .create({
          data: {
            workspace_id: ws.A,
            target_type: 'message',
            target_id: m.t1,
            target_created_at: (
              await prisma.communityMessage.findFirstOrThrow({ where: { id: m.t1 } })
            ).created_at,
            user_id: id.V,
            response_kind: 'like',
          },
        })
        .catch(() => undefined);
    });
    afterAll(async () => {
      delete process.env.FEATURE_COMMUNITY_API;
      await prisma.$disconnect();
    });

    // Newest first: the shape the phone pages through.
    const SHOWN = () => [
      m.r24,
      m.r23,
      m.r22,
      m.a1,
      m.r19,
      m.r18,
      m.r17,
      m.r14,
      m.r12,
      m.r21,
      m.r8,
      m.r7,
      m.r6,
      m.r5,
      m.r2,
      m.r1,
    ];

    it('runs as a role that does not bypass row security, on a new table that forces it', async () => {
      expect(
        await as(
          'O',
          (tx) => tx.$queryRaw<{ b: boolean }[]>`
      SELECT "rolbypassrls" AS "b" FROM pg_roles WHERE "rolname" = current_user`,
        ),
      ).toEqual([{ b: false }]);
      expect(
        await prisma.$queryRaw`SELECT "relrowsecurity" AS "on", "relforcerowsecurity" AS "forced" FROM pg_class
      WHERE "oid" = 'public.community_activity_reads'::regclass`,
      ).toEqual([{ on: true, forced: true }]);
    });

    it('All activity: replies in threads O started, replied in or follows, and the coach posts in Announcements, newest first', async () => {
      expect(await feedIds('O')).toEqual(SHOWN());
      const items = await feed('O');
      const byId = new Map(items.map((i) => [i.id, i]));
      expect(byId.get(m.r1)).toEqual({
        id: m.r1,
        kind: 'reply',
        created_at: expect.any(String),
        unread: true,
        workspace_id: ws.A,
        space: { id: space.mem, name: 'Act mem', kind: 'chat' },
        message: { kind: 'text', excerpt: 'v'.repeat(120), voice_duration_ms: null },
        thread_message_id: m.t1,
        actor: { id: id.V, name: 'Vera', is_coach: false, avatar_url: null },
      });
      expect(byId.get(m.a1)).toMatchObject({
        kind: 'announcement',
        thread_message_id: null,
        space: { id: space.ann, name: 'Announcements', kind: 'announcement' },
        message: { kind: 'text', excerpt: 'Week 3 starts Monday', voice_duration_ms: null },
        actor: { id: id.A, name: 'Ada Coach', is_coach: true },
      }); // a space open to all clients: full names
      expect(byId.get(m.r2)?.actor).toMatchObject({ id: id.A, is_coach: true });
      expect(byId.get(m.r21)?.message).toEqual({
        kind: 'voice',
        excerpt: null,
        voice_duration_ms: 4000,
      });
      expect(items.every((i) => i.kind !== 'mention')).toBe(true);
    });

    it('class table: each rule hides its row and nothing else (own, deleted, not chat, before O joined, not followed yet, muted, left, a DM, a reaction, a thread O is not in, a coach post outside Announcements, a member post in Announcements)', async () => {
      const shown = new Set(await feedIds('O'));
      for (const hidden of [
        m.t1,
        m.r3,
        m.r4,
        m.r9,
        m.r10,
        m.r13,
        m.r15,
        m.r16,
        m.dm,
        m.r20,
        m.a2,
        m.a3,
        m.r4o,
        m.r5o,
        m.tb,
        m.rb,
        m.a4,
      ]) {
        expect(shown.has(hidden)).toBe(false);
      }
    });

    it('class table: an author in a block either way, banned, or moved away hides, with the replies in threads they started; undoing it shows the rows again', async () => {
      expect(await feedIds('O')).toEqual(expect.arrayContaining([m.r5, m.r6, m.r7, m.r8])); // control
      await prisma.userBlock.create({ data: { blocker_id: id.O, blocked_id: id.K1 } });
      await prisma.userBlock.create({ data: { blocker_id: id.K2, blocked_id: id.O } });
      await prisma.$executeRaw`INSERT INTO "community_workspace_bans" ("id", "workspace_id", "user_id") VALUES (${randomUUID()}::uuid, ${ws.A}::uuid, ${id.Z})`;
      await prisma.user.update({ where: { id: id.M }, data: { coach_id: id.B } });
      const gone = [m.r5, m.r6, m.r7, m.r8, m.r22, m.r23, m.r24]; // by them, or in a thread one of them started
      const now = await feedIds('O');
      for (const hidden of gone) expect(now).not.toContain(hidden);
      expect(now).toEqual(SHOWN().filter((x) => !gone.includes(x)));
      // The badge leaves them out too: it is counted in SQL alone, never through the shared block filter.
      expect((await page('O', { limit: '50' })).unread_count).toBe(now.length);
      await prisma.userBlock.deleteMany({
        where: {
          OR: [
            { blocker_id: id.O, blocked_id: id.K1 },
            { blocker_id: id.K2, blocked_id: id.O },
          ],
        },
      });
      await prisma.$executeRaw`UPDATE "community_workspace_bans" SET "lifted_at" = now() WHERE "user_id" = ${id.Z}`;
      await prisma.user.update({ where: { id: id.M }, data: { coach_id: id.A } });
      expect(await feedIds('O')).toEqual(SHOWN());
    });

    it('class table: a space O left, lost access to, or that was archived drops out; joining again brings it back', async () => {
      expect(await feedIds('O')).toEqual(expect.arrayContaining([m.r17, m.r18, m.r19])); // control
      await prisma.communitySpaceRead.create({
        data: { user_id: id.O, cohort_id: space.open, left_at: new Date() },
      });
      await prisma.communityMembership.updateMany({
        where: { cohort_id: space.gone, user_id: id.O },
        data: { status: 'removed' },
      });
      await prisma.communityCohort.update({
        where: { id: space.arch },
        data: { archived_at: new Date() },
      });
      const now = await feedIds('O');
      for (const hidden of [m.r17, m.r18, m.r19]) expect(now).not.toContain(hidden);
      expect(await feedIds('V')).not.toContain(m.r17); // V's own rows never show to V
      await prisma.communitySpaceRead.update({
        where: { user_id_cohort_id: { user_id: id.O, cohort_id: space.open } },
        data: { left_at: null },
      });
      await prisma.communityMembership.updateMany({
        where: { cohort_id: space.gone, user_id: id.O },
        data: { status: 'active' },
      });
      await prisma.communityCohort.update({
        where: { id: space.arch },
        data: { archived_at: null },
      });
      expect(await feedIds('O')).toEqual(SHOWN());
    });

    it('filters: Replies holds only replies; Mentions is empty until COMMUNITY-MENTIONS-BE; a bad filter, cursor, limit or key is 400', async () => {
      expect(await feedIds('O', { filter: 'replies' })).toEqual(SHOWN().filter((x) => x !== m.a1));
      const mentions = await page('O', { filter: 'mentions' });
      expect(mentions).toMatchObject({ filter: 'mentions', items: [], next_before: null });
      expect(mentions.unread_count).toBe((await page('O')).unread_count); // the badge counts all activity
      const bad: Record<string, string>[] = [
        { filter: 'bogus' },
        { limit: '0' },
        { limit: '51' },
        { limit: 'x' },
        { before: 'nope' },
        { before: `12:${randomUUID()}x` },
        { workspace_id: 'nope' },
        { colour: 'green' },
      ];
      for (const q of bad) {
        expect(await code(page('O', q))).toBe('community.activity.invalid_query');
        expect(await status(page('O', q))).toBe(400);
      }
    });

    it('pages: one row a page walks every row once, newest first (ties on the same instant included), then next_before is null', async () => {
      const same = new Date(t0 + 1000 * ++tick);
      m.tie1 = await reply('V', 'mem', m.t1, { created_at: same });
      m.tie2 = await reply('P', 'mem', m.t1, { created_at: same });
      const all = await feedIds('O');
      expect(all).toEqual(expect.arrayContaining([m.tie1, m.tie2]));
      const walked: string[] = [];
      let before: string | null = null;
      for (let i = 0; i < 40; i += 1) {
        const p = await page('O', { limit: '1', ...(before ? { before } : {}) });
        walked.push(...p.items.map((x) => x.id));
        before = p.next_before;
        if (!before) break;
      }
      expect(walked).toEqual(all);
      const two = await page('O', { limit: '2' });
      expect(two.items.map((x) => x.id)).toEqual(all.slice(0, 2));
      expect(two.next_before).toMatch(/^\d+:[0-9a-f-]{36}$/);
    });

    it('unread: the space read line and the Activity marker each mark rows read; Mute all keeps its dot out of the badge; the badge caps at 99', async () => {
      const start = await page('O', { limit: '50' });
      expect(start.items.every((i) => i.unread)).toBe(true); // no line and no marker yet
      expect(start.unread_count).toBe(start.items.length);
      // O reads mem up to r12: every mem row up to it is read, later ones stay unread.
      await reads.markRead(user('O'), space.mem, m.r12);
      const r12At = (await prisma.communityMessage.findFirstOrThrow({ where: { id: m.r12 } }))
        .created_at;
      const afterLine = await page('O', { limit: '50' });
      for (const i of afterLine.items) {
        const read =
          i.space.id === space.mem && new Date(i.created_at).getTime() <= r12At.getTime();
        expect([i.id, i.unread]).toEqual([i.id, !read]);
      }
      expect(afterLine.unread_count).toBe(afterLine.items.filter((i) => i.unread).length);
      // Mute all on Announcements: the row keeps its dot, the badge leaves it out (#168-16 MUTE-BADGE).
      await reads.setNotify(user('O'), space.ann, { notify_mode: 'mute_all' });
      const muted = await page('O', { limit: '50' });
      expect(muted.items.find((i) => i.id === m.a1)?.unread).toBe(true);
      expect(muted.unread_count).toBe(afterLine.unread_count - 1);
      await reads.setNotify(user('O'), space.ann, { notify_mode: 'all' });
      // Mark all as read: every row read, badge 0; a new reply after it is the one unread row.
      const marked = await routes.markRead(req('O'), {});
      expect(marked).toEqual({ read_at: expect.any(String), unread_count: 0 });
      expect((await page('O', { limit: '50' })).items.every((i) => !i.unread)).toBe(true);
      m.fresh = await reply('V', 'mem', m.t1, { created_at: new Date(Date.now() + 1000) }); // clear of the marker's now()
      const fresh = await page('O', { limit: '50' });
      expect(fresh.unread_count).toBe(1);
      expect(fresh.items.filter((i) => i.unread).map((i) => i.id)).toEqual([m.fresh]);
      // The marker never moves back, and is O's alone.
      const again = await routes.markRead(req('O'), {});
      expect(new Date(again.read_at).getTime()).toBeGreaterThanOrEqual(
        new Date(marked.read_at).getTime(),
      );
      expect((await page('A', { limit: '50' })).unread_count).toBeGreaterThan(0);
      // The badge stops at 99 (105 replies in a thread of O's own, which A is not in).
      m.t9 = await say('O', 'mem');
      const root = await prisma.communityMessage.findFirstOrThrow({ where: { id: m.t9 } });
      await prisma.communityMessage.createMany({
        data: Array.from({ length: 105 }, () => ({
          workspace_id: ws.A,
          cohort_id: space.mem,
          scope: 'cohort' as const,
          sender_id: id.V,
          body: 'more',
          parent_message_id: m.t9,
          parent_message_at: root.created_at,
          created_at: new Date(Date.now() + 2000),
        })),
      });
      expect((await page('O', { limit: '1' })).unread_count).toBe(99);
      await routes.markRead(req('O'), {});
    });

    it('the coach: replies to his announcement and in threads he replied in; never his own posts', async () => {
      const items = await feed('A');
      expect(items.map((i) => i.id)).toEqual(expect.arrayContaining([m.r20, m.r21]));
      expect(items.find((i) => i.id === m.r20)).toMatchObject({
        kind: 'reply',
        thread_message_id: m.a1,
        actor: { id: id.V, is_coach: false },
      });
      expect(items.some((i) => i.kind === 'announcement')).toBe(false);
      expect(items.some((i) => [m.a1, m.a2, m.r2].includes(i.id))).toBe(false);
    });

    it('tenancy: one community never shows another; workspace_id narrows to one the person reads, else 404', async () => {
      expect(await feedIds('X')).toEqual([]); // X is in no thread of B's
      expect(await feedIds('B')).toEqual([m.rb]);
      expect((await feedIds('O')).some((x) => [m.tb, m.rb].includes(x))).toBe(false);
      expect(await feedIds('O', { workspace_id: ws.A })).toEqual(await feedIds('O'));
      expect(await code(page('O', { workspace_id: ws.B }))).toBe('community.workspace.not_found');
      expect(await status(page('O', { workspace_id: randomUUID() }))).toBe(404);
      expect(await status(routes.markRead(req('O'), { workspace_id: ws.B }))).toBe(404);
      expect(await status(routes.markRead(req('O'), { workspace_id: ws.A }))).toBe(200);
      expect(await code(routes.markRead(req('O'), { colour: 'green' }))).toBe(
        'community.activity.invalid_query',
      );
      expect(await feedIds('N')).toEqual([m.a1]); // N reads Announcements and is in no thread
    });

    it('row security on community_activity_reads: own rows only, written only for a community the person reads now', async () => {
      expect(await markers('O', 'O')).toBe(1); // control: the route wrote O's row for community A
      expect(await markers('X', 'O')).toBe(0); // nobody else reads it
      expect(await addMarker('O', 'P', 'A')).toBe(DENIED); // not for someone else
      expect(await addMarker('O', 'O', 'B')).toBe(DENIED); // not for a community O cannot read
      expect(await addMarker('X', 'X', 'B')).toBe('ok'); // control: X reads B's space
      expect(
        await as('O', (tx) =>
          tx.$executeRawUnsafe(
            `UPDATE "community_activity_reads" SET "last_read_at" = now() WHERE "user_id" = $1`,
            id.X,
          ),
        ),
      ).toBe(0);
      expect(
        await as(
          'O',
          (tx) => tx.$executeRawUnsafe(`SELECT count(*) FROM "community_activity_reads"`),
          'anon',
        ).then(() => 'ok', pgCode),
      ).toBe(DENIED);
    });

    it('a banned person reads nothing of that community and cannot write its marker; their own row still reads', async () => {
      expect((await feedIds('O')).length).toBeGreaterThan(0); // control
      await prisma.$executeRaw`INSERT INTO "community_workspace_bans" ("id", "workspace_id", "user_id") VALUES (${randomUUID()}::uuid, ${ws.A}::uuid, ${id.O})`;
      expect(await feedIds('O')).toEqual([]);
      expect((await page('O')).unread_count).toBe(0);
      expect(await status(routes.markRead(req('O'), { workspace_id: ws.A }))).toBe(404);
      expect(
        await as('O', (tx) =>
          tx.$executeRawUnsafe(
            `UPDATE "community_activity_reads" SET "last_read_at" = now() WHERE "user_id" = $1`,
            id.O,
          ),
        ),
      ).toBe(0);
      expect(await markers('O', 'O')).toBe(1);
    });
  },
);
