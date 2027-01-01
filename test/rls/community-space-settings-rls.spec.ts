// COACH-SPACE-SETTINGS-BE (agent alm; 203-D62, #203-E124): live on the replayed migration chain
// (20270502011876_community_space_settings), with the real services; row writes run as role authenticated.
//  - the two columns land with their defaults (is_default_space false, replies_enabled true);
//  - the backfill, run on sample rows of every community shape production can hold, marks only the spaces setup
//    made, never a space a coach made himself (also after a layout save moved the spaces), never turns a true back to
//    false, and a second run changes nothing;
//  - a coach's first open makes both setup spaces default spaces; first_run is true until he makes a space or writes;
//  - Replies in threads off: the server refuses a reply (403) and so does the row layer (42501) for a direct insert,
//    while a top-level message and a reply in a space with replies on still go in;
//  - PATCH /community/cohorts/:id saves the replies switch;
//  - a coach's name for the community is stored in its one column and read by a client; the next open of the coach
//    makes no second community and no space (L-name);
//  - there is no coach switch for member DMs (owner 203-D80): in a fresh community a member messages another member
//    and the coach, and the coach a member, by default (L-dm); a member's own dm_enabled false still wins.
// Each refusal follows a control that succeeds.
import { readFileSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { Prisma, PrismaClient, type User } from '@prisma/client';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityRepository } from '../../src/community/community.repository';
import { CommunityService } from '../../src/community/community.service';
import { CommunityCohortWriteRepository } from '../../src/community/cohorts/community-cohort-write.repository';
import { CommunityCohortWriteService } from '../../src/community/cohorts/community-cohort-write.service';
import { CommunityDmsRepository } from '../../src/community/dms/community-dms.repository';
import { CommunityDmsService } from '../../src/community/dms/community-dms.service';
import { CreateCohortDto, UpdateCohortDto } from '../../src/community/cohorts/community-cohort.dto';
import { CommunityMessagesRepository } from '../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../src/community/messages/community-messages.service';
import type { CommunityNotificationsService } from '../../src/community/notifications/community-notifications.service';
import type { PlanContextService } from '../../src/community/plan-context/plan-context.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { plainToInstance } from 'class-transformer';
import { withPictures } from '../utils/pictures-stub';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'community-space-settings-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

const MIGRATION = join(
  __dirname,
  '../../prisma/migrations/20270502011876_community_space_settings/migration.sql',
);
/** The migration's backfill, exactly as it ships (between its BACKFILL BEGIN and BACKFILL END lines). */
function backfillSql(): string {
  const sql = readFileSync(MIGRATION, 'utf8');
  const m = /-- BACKFILL BEGIN[^\n]*\n([\s\S]*?)-- BACKFILL END/.exec(sql);
  if (!m) throw new Error('the migration has no BACKFILL BEGIN ... BACKFILL END block');
  return m[1];
}

type Key = 'A' | 'P' | 'S' | 'Q' | 'C' | 'D' | 'O' | 'M' | 'N';
const PEOPLE: Key[] = ['A', 'P', 'S', 'Q', 'C', 'D', 'O', 'M', 'N']; // coaches first: clients reference them
const COACH_OF: Partial<Record<Key, Key>> = { O: 'A', M: 'D', N: 'D' };
const ROLE = (k: Key) => (COACH_OF[k] ? 'student' : 'coach');
const DENIED = '42501';

// first_run is on the answer (true) only during the coach's first run; otherwise the key is absent.
const firstRun = (me: unknown) => {
  const fields = stub<Record<string, unknown>>(me);
  return 'first_run' in fields ? fields.first_run : 'absent';
};
const rows = (v: unknown) => stub<Array<Record<string, unknown>>>(v);
const cohortPatch = (body: object) => plainToInstance(UpdateCohortDto, body);

(DB_URL ? describe : describe.skip)(
  'COACH-SPACE-SETTINGS-BE: default spaces, replies switch, first run, DMs open by default',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const db = stub<PrismaService>(prisma);
    const repo = new CommunityRepository(db);
    const community = new CommunityService(db, repo, new CommunitySafetyService(db));
    const writes = new CommunityCohortWriteService(
      new CommunityAccessService(db),
      new CommunityCohortWriteRepository(db),
      new CommunitySafetyService(db),
    );
    const chat = new CommunityMessagesService(
      new CommunityAccessService(db),
      new CommunityMessagesRepository(db),
      stub<CommunityRealtimeService>({ broadcastCommunityEvent: async () => undefined }),
      stub<PlanContextService>({}),
      new CommunitySafetyService(db),
      stub<CommunityNotificationsService>({ pushEnabled: () => false }),
    );
    const id = Object.fromEntries(PEOPLE.map((k) => [k, randomUUID()])) as Record<Key, string>;
    const sub = Object.fromEntries(PEOPLE.map((k) => [k, randomUUID()])) as Record<Key, string>;
    const coachIdOf = (k: Key) => {
      const c = COACH_OF[k];
      return c ? id[c] : null;
    };
    const user = (k: Key) => stub<User>({ id: id[k], role: ROLE(k), coach_id: coachIdOf(k) });
    const dms = new CommunityDmsService(
      new CommunityAccessService(db),
      new CommunityDmsRepository(db),
      stub<CommunityRealtimeService>({
        channels: {
          cohort: () => 'cohort',
          workspace: () => 'workspace',
          user: () => 'user',
          moderation: () => 'moderation',
        },
        cohortShard: () => 0,
        broadcastCommunityEvent: async () => undefined,
      }),
      stub<CommunityNotificationsService>({
        pushEnabled: () => false,
        sendCommunityPush: async () => undefined,
      }),
      new CommunitySafetyService(db),
    );
    const status = (p: Promise<unknown>) =>
      p.then(
        () => 200,
        (e: { status?: number }) => e.status ?? 500,
      );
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
    const TEXT_ROW = `INSERT INTO "community_messages" ("id", "workspace_id", "cohort_id", "scope", "kind", "sender_id", "body",
    "parent_message_id", "parent_message_at", "updated_at") VALUES ($1::uuid, $2::uuid, $3::uuid, 'cohort', 'text', $4, 'row reply', $5::uuid, $6::timestamptz, now())`;
    const rowIn = (k: Key, ws: string, space: string, parent: { id: string; at: Date } | null) =>
      as(k, (tx) =>
        tx.$executeRawUnsafe(
          TEXT_ROW,
          randomUUID(),
          ws,
          space,
          id[k],
          parent?.id ?? null,
          parent?.at ?? null,
        ),
      ).catch((e: { code?: string; meta?: { code?: string } }) =>
        String(e.code === 'P2010' ? e.meta?.code : e.code),
      );

    // Sample communities, one per shape production can hold, written with is_default_space false as every row is
    // before the backfill runs.
    const ws = {
      b1: randomUUID(),
      renamed: randomUUID(),
      e2e: randomUUID(),
      seed: randomUUID(),
      late: randomUUID(),
      moved: randomUUID(),
    };
    const sp: Record<string, string> = {};
    const SETUP_AT = new Date('2026-10-20T09:00:00.000Z');
    const spaceRow = async (
      key: string,
      wsId: string,
      name: string,
      kind: string,
      policy: string,
      sort: number,
      createdAt: Date,
      extra: { archived?: boolean; isDefault?: boolean } = {},
    ) => {
      sp[key] = randomUUID();
      await prisma.$executeRawUnsafe(
        `INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "posting_policy",
      "visibility", "sort_order", "created_at", "updated_at", "archived_at", "status", "is_default_space")
      VALUES ($1::uuid, $2::uuid, $3, $4::"CommunitySpaceKind", $5::"CommunityPostingPolicy", 'clients', $6, $7::timestamptz, now(),
        $8::timestamptz, $9::"CommunityCohortStatus", $10)`,
        sp[key],
        wsId,
        name,
        kind,
        policy,
        sort,
        createdAt,
        extra.archived ? createdAt : null,
        extra.archived ? 'archived' : 'active',
        extra.isDefault ?? false,
      );
    };
    const flags = async (keys: string[]) =>
      Object.fromEntries(
        await Promise.all(
          keys.map(
            async (k) =>
              [
                k,
                (
                  await prisma.$queryRawUnsafe<{ d: boolean }[]>(
                    `SELECT "is_default_space" AS "d" FROM "community_cohorts" WHERE "id" = $1::uuid`,
                    sp[k],
                  )
                )[0].d,
              ] as const,
          ),
        ),
      );
    const setDefault = (key: string, on: boolean) =>
      prisma.$executeRawUnsafe(
        `UPDATE "community_cohorts" SET "is_default_space" = $2 WHERE "id" = $1::uuid`,
        sp[key],
        on,
      );

    beforeAll(async () => {
      process.env.FEATURE_COMMUNITY_API = 'true';
      for (const k of PEOPLE) {
        await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${id[k]}, ${sub[k]}, ${`space-settings-${id[k]}`}, ${`Person ${k}`}, ${ROLE(k)}::"Role", ${coachIdOf(k)})`;
      }
      const wsRow = (
        wsId: string,
        coach: Key,
        slug: string,
      ) => prisma.$executeRaw`INSERT INTO "community_workspaces"
      ("id", "coach_id", "name", "slug", "updated_at") VALUES (${wsId}::uuid, ${id[coach]}, 'Community', ${slug}, now())`;
      await wsRow(ws.b1, 'A', `coach-${id.A}`); // made by ensureWorkspaceForCoach after C6-B1
      await wsRow(ws.renamed, 'P', `coach-${id.P}`); // the same, both spaces renamed since
      await wsRow(ws.e2e, 'S', `coach-${id.S}`); // made by ensureWorkspaceForCoach before C6-B1 (one space)
      await wsRow(ws.seed, 'Q', `demo-${id.Q}-v1`); // the demo seed script's shape
      await wsRow(ws.late, 'C', `coach-${id.C}-old`); // not ensureWorkspaceForCoach's slug
      await wsRow(ws.moved, 'Q', `coach-${id.Q}`); // after C6-B1, then a layout save reordered the spaces
      const later = new Date('2026-10-22T12:00:00.000Z');
      await spaceRow('ann', ws.b1, 'Announcements', 'announcement', 'coach', 0, SETUP_AT);
      await spaceRow('every', ws.b1, 'Everyone', 'chat', 'all', 1, SETUP_AT);
      await spaceRow('lifting', ws.b1, 'Lifting', 'chat', 'all', 2, later);
      await spaceRow('news', ws.renamed, 'News', 'announcement', 'coach', 0, SETUP_AT);
      await spaceRow(
        'lobby',
        ws.renamed,
        'Lobby',
        'chat',
        'all',
        1,
        new Date(SETUP_AT.getTime() + 15),
      );
      await spaceRow('all', ws.e2e, 'All members', 'chat', 'all', 0, SETUP_AT);
      await spaceRow('groupb', ws.e2e, 'Group B', 'chat', 'all', 1, later);
      await spaceRow('seedall', ws.seed, 'All members', 'chat', 'all', 0, SETUP_AT);
      await spaceRow('program', ws.seed, 'Program', 'chat', 'all', 1, SETUP_AT);
      await spaceRow('lateann', ws.late, 'Announcements', 'announcement', 'coach', 0, SETUP_AT);
      await spaceRow('latechat', ws.late, 'Everyone', 'chat', 'all', 1, SETUP_AT);
      await spaceRow('movedann', ws.moved, 'Announcements', 'announcement', 'coach', 2, SETUP_AT);
      await spaceRow('movedevery', ws.moved, 'Everyone', 'chat', 'all', 1, SETUP_AT);
      await spaceRow('movedown', ws.moved, 'Q&A', 'chat', 'all', 0, later);
    });
    afterAll(() => prisma.$disconnect());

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
      WHERE "oid" = 'public.community_messages'::regclass`,
      ).toEqual([{ on: true, forced: true }]);
    });

    it('adds is_default_space (NOT NULL, default false) and replies_enabled (NOT NULL, default true)', async () => {
      expect(
        await prisma.$queryRaw`SELECT "column_name" AS "c", "is_nullable" AS "n", "column_default" AS "d", "data_type" AS "t"
      FROM information_schema.columns WHERE "table_schema" = 'public' AND "table_name" = 'community_cohorts'
        AND "column_name" IN ('is_default_space', 'replies_enabled') ORDER BY 1`,
      ).toEqual([
        { c: 'is_default_space', n: 'NO', d: 'false', t: 'boolean' },
        { c: 'replies_enabled', n: 'NO', d: 'true', t: 'boolean' },
      ]);
    });

    it('the backfill marks only the spaces setup made, and a second run changes nothing', async () => {
      const keys = [
        'ann',
        'every',
        'lifting',
        'news',
        'lobby',
        'all',
        'groupb',
        'seedall',
        'program',
        'lateann',
        'latechat',
        'movedann',
        'movedevery',
        'movedown',
      ];
      const expected = {
        ann: true,
        every: true,
        lifting: false, // after C6-B1: both setup spaces, not the coach's own
        news: true,
        lobby: true, // renamed defaults are still defaults
        all: true,
        groupb: false, // before C6-B1: setup made one space; the second is the coach's own
        seedall: true,
        program: false, // the demo seed: its first space only
        lateann: true,
        latechat: false, // not ensureWorkspaceForCoach's slug: its first space only
        // a layout save (COMMUNITY-LAYERS-BE) rewrites sort_order: the setup spaces keep the flag wherever they sit,
        // and the coach's own space moved to the top does not gain it
        movedann: true,
        movedevery: true,
        movedown: false,
      };
      expect(Object.values(await flags(keys)).every((v) => v === false)).toBe(true);
      const first = await prisma.$executeRawUnsafe(backfillSql());
      expect(await flags(keys)).toEqual(expected);
      expect(first).toBeGreaterThanOrEqual(Object.values(expected).filter(Boolean).length);
      expect(await prisma.$executeRawUnsafe(backfillSql())).toBe(0);
      expect(await flags(keys)).toEqual(expected);
    });

    it('the backfill never turns a stored true back to false', async () => {
      await setDefault('lifting', true);
      await prisma.$executeRawUnsafe(backfillSql());
      expect((await flags(['lifting'])).lifting).toBe(true);
      await setDefault('lifting', false);
    });

    it("a coach's first open makes both setup spaces default spaces; is_default still marks the first only", async () => {
      const coachC = user('C');
      await prisma.communityWorkspace.update({
        where: { id: ws.late },
        data: { archived_at: new Date() },
      });
      const me = await community.getMe(coachC);
      expect(me.workspace_id).not.toBeNull();
      const made = await prisma.$queryRawUnsafe<
        { id: string; name: string; d: boolean; r: boolean }[]
      >(
        `SELECT "id"::text AS "id", "name",
      "is_default_space" AS "d", "replies_enabled" AS "r" FROM "community_cohorts" WHERE "workspace_id" = $1::uuid ORDER BY "sort_order"`,
        me.workspace_id,
      );
      expect(made.map((c) => [c.name, c.d, c.r])).toEqual([
        ['Announcements', true, true],
        ['Everyone', true, true],
      ]);
      const listed = rows((await community.getCohorts(coachC)).cohorts);
      expect(
        listed.map((c) => [c.name, c.is_default, c.is_default_space, c.replies_enabled]),
      ).toEqual([
        ['Announcements', true, true, true],
        ['Everyone', false, true, true],
      ]);
      expect(await community.getCohort(coachC, made[1].id)).toMatchObject({
        is_default_space: true,
        replies_enabled: true,
      });
    });

    it('first_run is true for a new coach until he makes a space or writes in his community', async () => {
      const coachC = user('C');
      const wsId = (await community.getMe(coachC)).workspace_id as string;
      expect(firstRun(await community.getMe(coachC))).toBe(true);
      expect(firstRun(await community.getMe(user('O')))).toBe('absent');
      const ann = await prisma.communityCohort.findFirstOrThrow({
        where: { workspace_id: wsId, sort_order: 0 },
      });
      const own = await writes.create(
        coachC,
        wsId,
        plainToInstance(CreateCohortDto, {
          name: 'Lifting club',
          kind: 'chat',
          visibility: 'clients',
        }),
      );
      expect(firstRun(await community.getMe(coachC))).toBe('absent');
      await writes.archive(coachC, own.cohort.id);
      expect(firstRun(await community.getMe(coachC))).toBe(true);
      await chat.send(coachC, ann.id, 'Welcome, everyone');
      expect(firstRun(await community.getMe(coachC))).toBe('absent');
    });

    describe('Replies in threads', () => {
      const parents: Record<'on' | 'off', { id: string; at: Date }> = {
        on: { id: '', at: new Date() },
        off: { id: '', at: new Date() },
      };
      beforeAll(async () => {
        await spaceRow('on', ws.b1, 'Replies on', 'chat', 'all', 3, new Date());
        await spaceRow('off', ws.b1, 'Replies off', 'chat', 'all', 4, new Date());
        // The coach switches replies off on one space through PATCH /community/cohorts/:id.
        const saved = await writes.update(
          user('A'),
          sp.off,
          cohortPatch({ replies_enabled: false }),
        );
        expect(saved.cohort).toMatchObject({ replies_enabled: false, is_default_space: false });
        for (const s of ['on', 'off'] as const) {
          const m = await prisma.communityMessage.create({
            data: {
              workspace_id: ws.b1,
              cohort_id: sp[s],
              scope: 'cohort',
              sender_id: id.A,
              body: `Plan for ${s}`,
            },
          });
          parents[s] = { id: m.id, at: m.created_at };
        }
      });

      it('the server takes a reply where replies are on and refuses one where they are off (403 community.space.replies_off)', async () => {
        expect(await status(chat.send(user('O'), sp.on, 'On it', undefined, parents.on.id))).toBe(
          200,
        );
        const off = await chat
          .send(user('O'), sp.off, 'On it', undefined, parents.off.id)
          .catch((e: { status: number; getResponse: () => unknown }) => e);
        expect((off as { status: number }).status).toBe(403);
        expect((off as { getResponse: () => unknown }).getResponse()).toEqual({
          error: 'forbidden',
          code: 'community.space.replies_off',
        });
        expect(
          await status(chat.send(user('A'), sp.off, 'Coach reply', undefined, parents.off.id)),
        ).toBe(403);
        expect(await status(chat.send(user('O'), sp.off, 'A new message'))).toBe(200);
        expect(
          await prisma.communityMessage.count({
            where: { cohort_id: sp.off, parent_message_id: { not: null } },
          }),
        ).toBe(0);
      });

      it('the row layer refuses a direct reply insert where replies are off (after a control where they are on)', async () => {
        expect(await rowIn('O', ws.b1, sp.on, parents.on)).toBe(1);
        expect(await rowIn('O', ws.b1, sp.off, parents.off)).toBe(DENIED);
        expect(await rowIn('O', ws.b1, sp.off, null)).toBe(1);
      });

      it('turning replies back on lets replies in again, at both layers', async () => {
        await writes.update(user('A'), sp.off, cohortPatch({ replies_enabled: true }));
        expect(
          await status(chat.send(user('O'), sp.off, 'Now I can', undefined, parents.off.id)),
        ).toBe(200);
        expect(await rowIn('O', ws.b1, sp.off, parents.off)).toBe(1);
      });

      it('the row-layer check runs SECURITY DEFINER with a fixed search_path, for authenticated and service_role only', async () => {
        expect(
          await prisma.$queryRaw`SELECT p."prosecdef" AS "definer", array_to_string(p."proconfig", ',') AS "config",
          has_function_privilege('anon', p."oid", 'EXECUTE') AS "anon",
          has_function_privilege('authenticated', p."oid", 'EXECUTE') AS "authed"
        FROM pg_proc p JOIN pg_namespace n ON n."oid" = p."pronamespace"
        WHERE n."nspname" = 'app' AND p."proname" = 'community_space_takes_replies'`,
        ).toEqual([
          { definer: true, config: 'search_path=pg_catalog, public', anon: false, authed: true },
        ]);
        expect(
          await prisma.$queryRaw`SELECT "permissive" AS "p", "cmd" AS "c" FROM pg_policies
        WHERE "tablename" = 'community_messages' AND "policyname" = 'community_messages_space_replies_on'`,
        ).toEqual([{ p: 'RESTRICTIVE', c: 'INSERT' }]);
      });
    });

    it('L-dm (owner 203-D80): in a fresh community DMs are open by default, member to member, member to coach and coach to member', async () => {
      const coachD = user('D');
      const wsId = (await community.getMe(coachD)).workspace_id as string;
      // the default the replayed chain gives a community the app makes; nothing in the app writes it
      expect(
        (await prisma.communityWorkspace.findUniqueOrThrow({ where: { id: wsId } }))
          .dm_enabled_default,
      ).toBe(true);
      const everyone = await prisma.communityCohort.findFirstOrThrow({
        where: { workspace_id: wsId, name: 'Everyone' },
      });
      for (const k of ['M', 'N'] as const) {
        await prisma.communityMembership.create({
          data: { workspace_id: wsId, cohort_id: everyone.id, user_id: id[k] },
        });
      }
      // no member has set their own dm_enabled
      expect(
        (
          await prisma.communityMembership.findMany({
            where: { workspace_id: wsId },
            select: { dm_enabled: true },
          })
        ).map((r) => r.dm_enabled),
      ).toEqual([null, null]);
      const pairs: Array<[Key, Key]> = [
        ['M', 'N'],
        ['N', 'M'],
        ['M', 'D'],
        ['D', 'M'],
      ];
      for (const [a, b] of pairs) {
        expect((await dms.openThread(user(a), wsId, id[b])).thread.thread_id).toBeTruthy();
        const sent = await dms.send(user(a), wsId, id[b], `Hello from ${a}`);
        const read = await dms.listThread(user(b), wsId, id[a], {});
        expect(read.messages.map((m) => m.id)).toContain(sent.message.id);
      }
      // control (main's rule, unchanged): a member's own dm_enabled false still wins
      await prisma.communityMembership.updateMany({
        where: { workspace_id: wsId, user_id: id.N },
        data: { dm_enabled: false },
      });
      expect(await status(dms.send(user('M'), wsId, id.N, 'Still there?'))).toBe(403);
      await prisma.communityMembership.updateMany({
        where: { workspace_id: wsId, user_id: id.N },
        data: { dm_enabled: null },
      });
      expect(await status(dms.send(user('M'), wsId, id.N, 'Still there?'))).toBe(200);
    });

    it('L-name (COMMUNITY-NAME-BE): the coach names the community, a client reads the name, and the next open makes nothing new', async () => {
      const [coachP, clientOfA] = [user('P'), user('O')];
      const rowOf = (wsId: string) =>
        prisma.communityWorkspace.findUniqueOrThrow({ where: { id: wsId } });
      const spacesOf = (wsId: string) =>
        prisma.communityCohort.findMany({
          where: { workspace_id: wsId },
          select: { id: true, name: true },
          orderBy: { id: 'asc' },
        });
      await prisma.coachProfile.create({
        data: {
          user_id: id.A,
          business_name: ' Strength   House ',
          invite_code: `GP-${randomUUID()}`,
        },
      });
      withPictures(community, { [id.A]: 'https://example.test/a' });
      const coach = { id: id.A, first_name: 'Person', photo_url: 'https://example.test/a' };
      expect(await community.getWorkspace(user('A'), ws.b1)).toMatchObject({
        name: 'Community',
        named: false,
        coach,
        suggested_name: 'Strength House',
      });

      // 60 characters of four bytes each: the longest name the route takes fits its column.
      const name = '\u{1F4AA}'.repeat(60);
      const [before, other, spaces] = [
        await rowOf(ws.b1),
        await rowOf(ws.renamed),
        await spacesOf(ws.b1),
      ];
      const saved = await community.renameWorkspace(user('A'), ws.b1, name);
      expect(saved).toMatchObject({ name, named: true, access: 'owner' });
      const seen = await community.getWorkspace(clientOfA, ws.b1);
      expect(seen).toMatchObject({ name, named: true, access: 'member', coach });
      expect(seen).not.toHaveProperty('suggested_name');
      expect(await status(community.renameWorkspace(clientOfA, ws.b1, 'Mine'))).toBe(403);
      expect(await status(community.renameWorkspace(coachP, ws.b1, 'Mine'))).toBe(403);

      // One column of one row moved, and the coach's next open finds the same community and the same spaces.
      const after = await rowOf(ws.b1);
      expect(after).toEqual({ ...before, name, updated_at: after.updated_at });
      expect(await rowOf(ws.renamed)).toEqual(other);
      expect((await community.getMe(user('A'))).workspace_id).toBe(ws.b1);
      expect(await rowOf(ws.b1)).toEqual(after);
      expect(await spacesOf(ws.b1)).toEqual(spaces);
    });
  },
);
