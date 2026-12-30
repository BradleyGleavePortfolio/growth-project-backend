// COMMUNITY-PUBLIC-SPACES-BE (203-D62, #203-E124): a public space takes people in by link, live on the replayed
// migration chain (20270502012400). The real routes (controller + service), the real space list, GET /community/me,
// the access service and the real PATCH and DELETE of a space; table rows read and written as role authenticated.
// Each refusal or "0" follows a control that passes.
// The three proofs the job names: a reset stops the old link; no token reaches a space that is not public; nothing
// of a private space or a member is shown. Owner rulings: #C6S2-PUBLIC-WHO op 1 (anyone signed in, 16 or older,
// joins and posts); #C6S2-COACHLESS-PUBLIC retracted ("There should be a way to join public spaces if your
// coachless"): people with no coach reach only the public spaces they joined; the 10-09 lock stays for the rest.
// Coach A: public chat "pub", public chat "pub2" (switched away from public and back), "cli" for all of A's
// clients, "mem" for chosen members, a public section "sec", a public archived space "arch", a public draft
// "draft". Coach B: public chat "bpub". C is A's client; X is B's client; S, T, K and R have no coach.
import { randomUUID } from 'crypto';
import { Prisma, PrismaClient, type User } from '@prisma/client';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityRepository } from '../../src/community/community.repository';
import { CommunityService } from '../../src/community/community.service';
import { CommunityCohortWriteRepository } from '../../src/community/cohorts/community-cohort-write.repository';
import { CommunityCohortWriteService } from '../../src/community/cohorts/community-cohort-write.service';
import { CommunityLeaveMuteService } from '../../src/community/leave-mute/community-leave-mute.service';
import { CommunityPublicInvitesController } from '../../src/community/public-spaces/community-public-invites.controller';
import {
  CommunityPublicInvitesService,
  INVITE_TOKEN_REGEX,
} from '../../src/community/public-spaces/community-public-invites.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'community-public-invites-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

type Key = 'A' | 'B' | 'C' | 'X' | 'S' | 'T' | 'K' | 'R';
type Space = 'pub' | 'pub2' | 'cli' | 'mem' | 'sec' | 'arch' | 'draft' | 'bpub';
const PEOPLE: Key[] = ['A', 'B', 'C', 'X', 'S', 'T', 'K', 'R'];
const COACH: Record<Key, 'A' | 'B' | null> = {
  A: null,
  B: null,
  C: 'A',
  X: 'B',
  S: null,
  T: null,
  K: null,
  R: null,
};
const ROLE = (k: Key) => (k === 'A' || k === 'B' ? 'coach' : 'student');
const DENIED = '42501';
const NOT_FOUND = { error: 'not_found', code: 'community.space.invite_not_found' };

(DB_URL ? describe : describe.skip)(
  'COMMUNITY-PUBLIC-SPACES-BE: a public space takes people in by link (routes, list, row security)',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const db = stub<PrismaService>(prisma);
    const access = new CommunityAccessService(db);
    const safety = new CommunitySafetyService(db);
    const realtime = stub<CommunityRealtimeService>({
      broadcastCommunityEvent: async () => undefined,
    });
    const leaveMute = new CommunityLeaveMuteService(db, access, safety, realtime);
    const routes = new CommunityPublicInvitesController(
      new CommunityPublicInvitesService(db, access, leaveMute),
    );
    const community = new CommunityService(db, new CommunityRepository(db), safety);
    const spaces = new CommunityCohortWriteService(
      access,
      new CommunityCohortWriteRepository(db),
      new CommunitySafetyService(db),
    );
    const ids = <K extends string>(list: readonly K[]) =>
      Object.fromEntries(list.map((k) => [k, randomUUID()])) as Record<K, string>;
    const id = ids(PEOPLE);
    const sub = ids(PEOPLE);
    const ws = ids(['A', 'B'] as const);
    const space = ids(['pub', 'pub2', 'cli', 'mem', 'sec', 'arch', 'draft', 'bpub'] as const);
    const run = randomUUID().slice(0, 8);
    const user = (k: Key) =>
      stub<User>({
        id: id[k],
        role: ROLE(k),
        coach_id: COACH[k] ? id[COACH[k] as 'A' | 'B'] : null,
      });
    const req = (k: Key) =>
      stub<Parameters<CommunityPublicInvitesController['join']>[0]>({ user: user(k) });
    const fail = (p: Promise<unknown>) =>
      p.then(
        () => ({ status: 200 }),
        (e: { status?: number; getResponse?: () => unknown }) => ({
          status: e.status ?? 500,
          body: e.getResponse?.(),
        }),
      );
    const code = async (p: Promise<unknown>) =>
      ((await fail(p)) as { body?: { code?: string } }).body?.code ?? 'ok';
    const link = (k: Key, s: Space) => routes.link(req(k), space[s]);
    const token = async (s: Space) => (await link(s === 'bpub' ? 'B' : 'A', s)).invite.token;
    const join = (k: Key, t: string) => routes.join(req(k), t);
    const listed = async (k: Key) =>
      (await community.getCohorts(user(k))).cohorts.map((c) => c.id).sort();
    const reads = (k: Key, s: Space) =>
      access.canAccessCohort({ id: space[s], workspace_id: s === 'bpub' ? ws.B : ws.A }, user(k));
    const rowOf = (k: Key, s: Space) =>
      prisma.communityMembership.findUnique({
        where: { cohort_id_user_id: { cohort_id: space[s], user_id: id[k] } },
      });
    const inviteRows = (s: Space) =>
      prisma.$queryRaw<{ n: number }[]>`
    SELECT count(*)::int AS "n" FROM "community_space_invites" WHERE "cohort_id" = ${space[s]}::uuid`.then(
        (r) => r[0].n,
      );
    const addUser = (
      k: Key,
    ) => prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
    VALUES (${id[k]}, ${sub[k]}, ${`public-${id[k]}`}, ${`Person ${k} Surname`}, ${ROLE(k)}::"Role", ${COACH[k] ? id[COACH[k] as 'A' | 'B'] : null})`;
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
    const pgCode = (e: { code?: string; meta?: { code?: string } }) =>
      String(e.code === 'P2010' ? e.meta?.code : e.code);
    const countAs = (k: Key, sql: string, ...args: unknown[]) =>
      as(k, (tx) => tx.$queryRawUnsafe<{ n: number }[]>(sql, ...args)).then((r) => r[0].n);
    const writeAs = (k: Key, sql: string, ...args: unknown[]) =>
      as(k, (tx) => tx.$executeRawUnsafe(sql, ...args)).then((n) => `wrote ${n}`, pgCode);

    beforeAll(async () => {
      process.env.FEATURE_COMMUNITY_API = 'true';
      for (const k of PEOPLE) await addUser(k);
      for (const c of ['A', 'B'] as const) {
        await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
        VALUES (${ws[c]}::uuid, ${id[c]}, 'Public workspace', ${`public-${run}-${c}`}, now())`;
      }
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "posting_policy", "visibility", "status", "archived_at", "updated_at")
      VALUES (${space.pub}::uuid, ${ws.A}::uuid, 'Open training talk', 'chat', 'all', 'public', 'active', NULL, now()),
             (${space.pub2}::uuid, ${ws.A}::uuid, 'Second public', 'chat', 'all', 'public', 'active', NULL, now()),
             (${space.cli}::uuid, ${ws.A}::uuid, 'Clients only', 'chat', 'all', 'clients', 'active', NULL, now()),
             (${space.mem}::uuid, ${ws.A}::uuid, 'Chosen members', 'chat', 'all', 'members', 'active', NULL, now()),
             (${space.sec}::uuid, ${ws.A}::uuid, 'Public heading', 'section', 'coach', 'public', 'active', NULL, now()),
             (${space.arch}::uuid, ${ws.A}::uuid, 'Old public', 'chat', 'all', 'public', 'archived', now(), now()),
             (${space.draft}::uuid, ${ws.A}::uuid, 'Draft public', 'chat', 'all', 'public', 'draft', NULL, now()),
             (${space.bpub}::uuid, ${ws.B}::uuid, 'B public', 'chat', 'all', 'public', 'active', NULL, now())`;
      await prisma.$executeRawUnsafe(
        `INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
      VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'student', 'active', now())`,
        randomUUID(),
        ws.A,
        space.mem,
        id.C,
      );
    });
    afterAll(async () => {
      delete process.env.FEATURE_COMMUNITY_API;
      await prisma.$disconnect();
    });

    it('runs as a role that does not bypass row security, on two new tables that force it', async () => {
      expect(
        await as(
          'S',
          (tx) => tx.$queryRaw<{ b: boolean }[]>`
      SELECT "rolbypassrls" AS "b" FROM pg_roles WHERE "rolname" = current_user`,
        ),
      ).toEqual([{ b: false }]);
      expect(
        await prisma.$queryRaw`SELECT "relname" AS "t", "relrowsecurity" AS "on", "relforcerowsecurity" AS "forced" FROM pg_class
      WHERE "oid" IN ('public.community_space_invites'::regclass, 'public.community_space_invite_joins'::regclass) ORDER BY "relname"`,
      ).toEqual([
        { t: 'community_space_invite_joins', on: true, forced: true },
        { t: 'community_space_invites', on: true, forced: true },
      ]);
    });

    it('the coach mints one link per public space and asking again returns the same link; nobody else may', async () => {
      const first = await link('A', 'pub');
      expect(Object.keys(first)).toEqual(['invite']);
      expect(Object.keys(first.invite).sort()).toEqual([
        'cohort_id',
        'created_at',
        'joined_count',
        'token',
      ]);
      expect(first.invite).toMatchObject({ cohort_id: space.pub, joined_count: 0 });
      expect(first.invite.token).toMatch(INVITE_TOKEN_REGEX);
      expect(await link('A', 'pub')).toEqual(first);
      expect(await inviteRows('pub')).toBe(1);
      expect((await fail(link('B', 'pub'))).status).toBe(404); // another coach: like a space that does not exist
      expect((await fail(link('C', 'pub'))).status).toBe(404); // A's client, not in the space
      expect((await fail(link('S', 'pub'))).status).toBe(404); // a stranger
      expect((await fail(routes.link(req('A'), randomUUID()))).status).toBe(404);
      expect((await fail(routes.reset(req('B'), space.pub))).status).toBe(404);
      expect((await link('B', 'bpub')).invite.token).not.toBe(first.invite.token); // control: B's own space
    });

    it('no token reaches a space that is not public: a private, section, archived or draft space takes no link', async () => {
      expect(await code(link('A', 'cli'))).toBe('community.space.not_public');
      expect(await code(link('A', 'mem'))).toBe('community.space.not_public');
      expect(await code(link('A', 'sec'))).toBe('community.space.not_public');
      expect(await code(link('A', 'draft'))).toBe('community.space.not_public');
      expect(await code(link('A', 'arch'))).toBe('community.cohort.archived');
      expect(await code(routes.reset(req('A'), space.cli))).toBe('community.space.not_public');
      for (const s of ['cli', 'mem', 'sec', 'draft', 'arch'] as const)
        expect(await inviteRows(s)).toBe(0);
      // A token planted by hand for a private space still opens nothing: the join asks the space itself.
      const planted =
        'P'.repeat(11) +
        run
          .replace(/[^A-Za-z0-9]/g, 'x')
          .padEnd(11, 'q')
          .slice(0, 11);
      await prisma.$executeRaw`INSERT INTO "community_space_invites" ("cohort_id", "token") VALUES (${space.cli}::uuid, ${planted})`;
      expect(await fail(join('S', planted))).toEqual({ status: 404, body: NOT_FOUND });
      expect(await rowOf('S', 'cli')).toBeNull();
      await prisma.$executeRaw`DELETE FROM "community_space_invites" WHERE "cohort_id" = ${space.cli}::uuid`;
    });

    it('a space that leaves public loses its link for good: the old token never comes back, by any path', async () => {
      const old = await token('pub2');
      expect((await join('T', old)).joined_now).toBe(true); // control: the link works
      await spaces.update(user('A'), space.pub2, { visibility: 'clients' });
      expect(await inviteRows('pub2')).toBe(0);
      expect(await fail(join('K', old))).toEqual({ status: 404, body: NOT_FOUND });
      // FIX-1285-1: PATCH no longer makes a space public (409, public from creation only), so a direct write.
      await prisma.$executeRaw`UPDATE "community_cohorts" SET "visibility" = 'public' WHERE "id" = ${space.pub2}::uuid`;
      expect(await fail(join('K', old))).toEqual({ status: 404, body: NOT_FOUND }); // back to public: still dead
      const fresh = await token('pub2');
      expect(fresh).not.toBe(old);
      // A draft and a section lose it too (a direct write, not only the PATCH route).
      await prisma.$executeRaw`UPDATE "community_cohorts" SET "status" = 'draft' WHERE "id" = ${space.pub2}::uuid`;
      expect(await inviteRows('pub2')).toBe(0);
      await prisma.$executeRaw`UPDATE "community_cohorts" SET "status" = 'active' WHERE "id" = ${space.pub2}::uuid`;
      const third = await token('pub2');
      await prisma.$executeRaw`UPDATE "community_cohorts" SET "kind" = 'section' WHERE "id" = ${space.pub2}::uuid`;
      expect(await inviteRows('pub2')).toBe(0);
      expect(await fail(join('K', third))).toEqual({ status: 404, body: NOT_FOUND });
      await prisma.$executeRaw`UPDATE "community_cohorts" SET "kind" = 'chat' WHERE "id" = ${space.pub2}::uuid`;
      const fourth = await token('pub2');
      await spaces.archive(user('A'), space.pub2);
      expect(await inviteRows('pub2')).toBe(0);
      expect(await fail(join('K', fourth))).toEqual({ status: 404, body: NOT_FOUND });
      expect(await code(link('A', 'pub2'))).toBe('community.cohort.archived');
      expect(await rowOf('K', 'pub2')).toBeNull();
      expect(await reads('T', 'pub2')).toBe(false); // the archived space closes to the person who joined it
    });

    it('a signed-in person with no coach joins by link and reads that space only; the 10-09 lock holds for the rest', async () => {
      const t = await token('pub');
      expect(await listed('S')).toEqual([]); // control: nothing before
      expect(await reads('S', 'pub')).toBe(false);
      const joined = await join('S', t);
      expect(Object.keys(joined).sort()).toEqual([
        'cohort_id',
        'joined_at',
        'joined_now',
        'workspace_id',
      ]);
      expect(joined).toEqual({
        cohort_id: space.pub,
        workspace_id: ws.A,
        joined_now: true,
        joined_at: expect.any(String),
      });
      expect(await rowOf('S', 'pub')).toMatchObject({
        role: 'student',
        status: 'active',
        workspace_id: ws.A,
      });
      expect(await listed('S')).toEqual([space.pub]);
      expect(await reads('S', 'pub')).toBe(true);
      for (const s of ['cli', 'mem', 'pub2', 'sec', 'draft'] as const)
        expect(await reads('S', s)).toBe(false);
      expect(await access.canAccessWorkspace(ws.A, user('S'))).toBe(false); // the Hall stays locked
      expect(await access.membershipInWorkspace(ws.A, id.S)).toBeNull(); // so do direct messages
      const me = await community.getMe(user('S'));
      expect(me).toMatchObject({ workspace_id: null, membership: null });
      // Joining again changes nothing and counts once.
      expect(await join('S', t)).toEqual({ ...joined, joined_now: false });
      expect((await link('A', 'pub')).invite.joined_count).toBe(1);
      // Reading the space is not managing it.
      expect(await code(link('S', 'pub'))).toBe('community.cohort.not_coach');
      expect(await code(routes.reset(req('S'), space.pub))).toBe('community.cohort.not_coach');
      // Another coach's client joins too (owner #C6S2-PUBLIC-WHO op 1) and reaches nothing else of A's.
      expect((await join('X', t)).joined_now).toBe(true);
      expect(await reads('X', 'cli')).toBe(false);
      expect(await reads('X', 'bpub')).toBe(false); // B's public space needs its own join
      expect((await link('A', 'pub')).invite.joined_count).toBe(2);
    });

    it('a reset gives a new link at once; the old link stops working; people already in stay in', async () => {
      const before = await link('A', 'pub');
      const after = await routes.reset(req('A'), space.pub);
      expect(after.invite.token).not.toBe(before.invite.token);
      expect(after.invite.token).toMatch(INVITE_TOKEN_REGEX);
      expect(after.invite.joined_count).toBe(0);
      expect(await link('A', 'pub')).toEqual(after); // the new link is the link now
      expect(await inviteRows('pub')).toBe(1);
      expect(await fail(join('R', before.invite.token))).toEqual({ status: 404, body: NOT_FOUND });
      expect(await rowOf('R', 'pub')).toBeNull();
      expect(await reads('S', 'pub')).toBe(true); // the reset removes nobody
      expect((await join('R', after.invite.token)).joined_now).toBe(true); // control: the new link works
      expect((await link('A', 'pub')).invite.joined_count).toBe(1);
    });

    it('every bad token answers the same 404, whatever it was', async () => {
      const dead = (await link('B', 'bpub')).invite.token;
      await routes.reset(req('B'), space.bpub);
      const answers = await Promise.all(
        [dead, 'A'.repeat(22), 'x', '../../etc', 'A'.repeat(21), `${'A'.repeat(21)}=`, ''].map(
          (t) => fail(join('T', t)),
        ),
      );
      for (const a of answers) expect(a).toEqual({ status: 404, body: NOT_FOUND });
    });

    it('a banned person cannot join; a removed member comes back by link as a client, never as team', async () => {
      const t = await token('pub');
      await prisma.$executeRaw`INSERT INTO "community_workspace_bans" ("id", "workspace_id", "user_id", "banned_by_id")
      VALUES (${randomUUID()}::uuid, ${ws.A}::uuid, ${id.K}, ${id.A})`;
      expect(await fail(join('K', t))).toEqual({
        status: 403,
        body: { error: 'forbidden', code: 'community.space.join_banned' },
      });
      expect(await rowOf('K', 'pub')).toBeNull();
      expect((await join('K', await token('bpub'))).joined_now).toBe(true); // control: a ban is one community's
      await prisma.$executeRaw`UPDATE "community_memberships" SET "status" = 'removed', "role" = 'assistant', "removed_at" = now()
      WHERE "cohort_id" = ${space.pub}::uuid AND "user_id" = ${id.R}`;
      expect(await reads('R', 'pub')).toBe(false);
      expect((await join('R', t)).joined_now).toBe(true);
      expect(await rowOf('R', 'pub')).toMatchObject({
        role: 'student',
        status: 'active',
        removed_at: null,
      });
      expect(await reads('R', 'pub')).toBe(true);
    });

    it('a person who left the space comes back by link; an active member taps it without losing anything', async () => {
      const t = await token('pub');
      await leaveMute.leave(user('S'), space.pub);
      expect(await listed('S')).toEqual([]);
      expect((await join('S', t)).joined_now).toBe(true);
      expect(await listed('S')).toEqual([space.pub]);
      const line = await prisma.communitySpaceRead.findUnique({
        where: { user_id_cohort_id: { user_id: id.S, cohort_id: space.pub } },
      });
      expect((await join('S', t)).joined_now).toBe(false);
      expect(
        await prisma.communitySpaceRead.findUnique({
          where: { user_id_cohort_id: { user_id: id.S, cohort_id: space.pub } },
        }),
      ).toEqual(line); // a second tap moves nothing
    });

    it('row security: the coach reads his link, nobody else does; a person reads only their own joins; nobody writes either table', async () => {
      const q = `SELECT count(*)::int AS "n" FROM "community_space_invites" WHERE "cohort_id" = $1::uuid`;
      expect(await countAs('A', q, space.pub)).toBe(1);
      expect(await countAs('B', q, space.pub)).toBe(0);
      expect(await countAs('S', q, space.pub)).toBe(0);
      expect(await countAs('C', q, space.pub)).toBe(0);
      const j = `SELECT count(*)::int AS "n" FROM "community_space_invite_joins" WHERE "cohort_id" = $1::uuid AND "user_id" = $2`;
      expect(await countAs('S', j, space.pub, id.S)).toBeGreaterThan(0);
      expect(await countAs('A', j, space.pub, id.S)).toBeGreaterThan(0); // the space's coach
      expect(await countAs('T', j, space.pub, id.S)).toBe(0);
      expect(await countAs('B', j, space.pub, id.S)).toBe(0);
      expect(
        await writeAs(
          'A',
          `UPDATE "community_space_invites" SET "token" = $2 WHERE "cohort_id" = $1::uuid`,
          space.pub,
          'Z'.repeat(22),
        ),
      ).toBe('wrote 0');
      expect(
        await writeAs(
          'A',
          `INSERT INTO "community_space_invites" ("cohort_id", "token") VALUES ($1::uuid, $2)`,
          space.cli,
          'Y'.repeat(22),
        ),
      ).toBe(DENIED);
      expect(
        await writeAs(
          'S',
          `INSERT INTO "community_space_invite_joins" ("cohort_id", "user_id") VALUES ($1::uuid, $2)`,
          space.cli,
          id.S,
        ),
      ).toBe(DENIED);
      expect(
        await writeAs('S', `DELETE FROM "community_space_invite_joins" WHERE "user_id" = $1`, id.S),
      ).toBe('wrote 0');
    });
  },
);
