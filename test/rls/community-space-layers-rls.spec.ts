// COMMUNITY-LAYERS-BE (203-D62, #203-E124): spaces sit inside sections, up to 3 levels deep (owner #C6S2-LAYERS-DEPTH
// "3 or 1 is fine"). The database holds the same rules as the server (trigger app.community_space_layout_check, checked
// at commit): a parent is a section of the same community, nothing sits inside itself, at most 3 levels. Rows run as
// role authenticated; server paths run the real services on Postgres.
// X, Y coach; I and J are X's clients (J is a chosen member of the section B); Z is Y's client.
// X's community: ann, all (the first open) and A (section, all clients) > B (section, chosen members) > C (chat);
// A > D (chat); P (chat, chosen members) at the top level. Y's community: yann, yall and YS (section).
import { randomUUID } from 'crypto';
import { HttpException } from '@nestjs/common';
import { Prisma, PrismaClient, type User } from '@prisma/client';
import { CommunityCohortWriteRepository } from '../../src/community/cohorts/community-cohort-write.repository';
import { CommunityCohortWriteService } from '../../src/community/cohorts/community-cohort-write.service';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityRepository } from '../../src/community/community.repository';
import { CommunityService } from '../../src/community/community.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'community-space-layers-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

type Key = 'X' | 'Y' | 'I' | 'J' | 'Z';
type Space = 'ann' | 'all' | 'A' | 'B' | 'C' | 'D' | 'P' | 'yann' | 'yall' | 'YS';
type Place = { id: string; parent_id: string | null; sort_order: number };
type Layouts = {
  saveLayout(
    user: User,
    workspaceId: string,
    body: { spaces: Place[] },
  ): Promise<{ spaces: Place[] }>;
};
const PEOPLE: Key[] = ['X', 'Y', 'I', 'J', 'Z']; // coaches first: clients reference them
const COACH: Record<Key, Key | null> = { X: null, Y: null, I: 'X', J: 'X', Z: 'Y' };
const ROLE = (k: Key) => (k === 'X' || k === 'Y' ? 'coach' : 'student');
const REFUSED = '23514'; // check_violation, raised by app.community_space_layout_check

(DB_URL ? describe : describe.skip)(
  'spaces sit inside sections, up to 3 levels, in the database and on the server',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const db = stub<PrismaService>(prisma);
    const access = new CommunityAccessService(db);
    const foundation = new CommunityRepository(db);
    const community = new CommunityService(db, foundation, stub<CommunitySafetyService>({}));
    const cohorts = new CommunityCohortWriteService(
      access,
      new CommunityCohortWriteRepository(db),
      new CommunitySafetyService(db),
    );
    const layouts = cohorts as unknown as Layouts;
    const uuids = <K extends string>(keys: readonly K[]) =>
      Object.fromEntries(keys.map((k) => [k, randomUUID()])) as Record<K, string>;
    const id = uuids(PEOPLE);
    const sub = uuids(PEOPLE);
    const space = uuids(['A', 'B', 'C', 'D', 'P', 'YS'] as const) as Record<Space, string>;
    const ws = { X: '', Y: '' };
    const user = (k: Key) => {
      const coach = COACH[k];
      return stub<User>({ id: id[k], role: ROLE(k), coach_id: coach ? id[coach] : null });
    };
    const as = <T>(k: Key, query: (tx: Prisma.TransactionClient) => Promise<T>, immediate = true) =>
      prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
        await tx.$executeRawUnsafe(
          `SELECT set_config('request.jwt.claims', $1, true)`,
          JSON.stringify({ sub: sub[k], role: 'authenticated' }),
        );
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, id[k]);
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', $1, true)`, ROLE(k));
        if (immediate) await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE');
        return query(tx);
      });
    // Rows changed, or the SQLSTATE of the refusal.
    const write = async (k: Key, sql: string, ...args: unknown[]): Promise<number | string> => {
      try {
        return await as(k, (tx) => tx.$executeRawUnsafe(sql, ...args));
      } catch (e) {
        const err = e as { code?: string; meta?: { code?: string } };
        return String(err.code === 'P2010' ? err.meta?.code : err.code);
      }
    };
    const move = (k: Key, s: Space, parent: string | null) =>
      write(
        k,
        'UPDATE "community_cohorts" SET "parent_id" = $2::uuid WHERE "id" = $1::uuid',
        space[s],
        parent,
      );
    const place = async (s: Space) => {
      const [r] = await prisma.$queryRaw<{ p: string | null; o: number }[]>`
      SELECT "parent_id"::text AS "p", "sort_order" AS "o" FROM "community_cohorts" WHERE "id" = ${space[s]}::uuid`;
      return [r.p, r.o] as const;
    };
    const outcome = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: unknown) => {
          const body = e instanceof HttpException ? e.getResponse() : null;
          if (body && typeof body === 'object' && 'code' in body)
            return `${(e as HttpException).getStatus()} ${String(body.code)}`;
          throw e;
        },
      );
    const listed = async (k: Key): Promise<Array<[string, string | null]>> => {
      const rows = (await community.getCohorts(user(k))).cohorts as Array<
        { id: string } & Record<string, unknown>
      >;
      // Every seeded space of both communities, so a space of the wrong community in anyone's list fails the case.
      const name = Object.fromEntries(Object.entries(space).map(([n, v]) => [v, n]));
      return rows
        .filter((r) => name[r.id])
        .map((r): [string, string | null] => [
          name[r.id],
          r.parent_id === null ? null : (name[String(r.parent_id)] ?? 'unknown'),
        ]);
    };

    beforeAll(async () => {
      for (const k of PEOPLE) {
        const coach = COACH[k];
        await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${id[k]}, ${sub[k]}, ${`space-layers-${id[k]}`}, 'RLS person', ${ROLE(k)}::"Role", ${coach ? id[coach] : null})`;
      }
      for (const c of ['X', 'Y'] as const) {
        ws[c] = (await foundation.ensureWorkspaceForCoach(id[c]))?.id ?? '';
        const [ann, all] = await prisma.communityCohort.findMany({
          where: { workspace_id: ws[c] },
          orderBy: { sort_order: 'asc' },
        });
        space[c === 'X' ? 'ann' : 'yann'] = ann.id;
        space[c === 'X' ? 'all' : 'yall'] = all.id;
      }
      const add = (
        s: Space,
        w: string,
        kind: string,
        visibility: string,
        order: number,
        parent: Space | null,
      ) =>
        prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "visibility", "sort_order", "parent_id", "updated_at")
        VALUES (${space[s]}::uuid, ${w}::uuid, ${`RLS ${s}`}, ${kind}::"CommunitySpaceKind", ${visibility}::"CommunitySpaceVisibility",
                ${order}, ${parent ? space[parent] : null}::uuid, now())`;
      await add('A', ws.X, 'section', 'clients', 2, null);
      await add('B', ws.X, 'section', 'members', 0, 'A');
      await add('C', ws.X, 'chat', 'clients', 0, 'B');
      await add('D', ws.X, 'chat', 'clients', 1, 'A');
      await add('P', ws.X, 'chat', 'members', 3, null);
      await add('YS', ws.Y, 'section', 'clients', 2, null);
      await prisma.$executeRaw`INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
      VALUES (${randomUUID()}::uuid, ${ws.X}::uuid, ${space.B}::uuid, ${id.J}, 'student', 'active', now())`;
    });
    afterAll(() => prisma.$disconnect());

    it('runs as a role that does not bypass row security', async () => {
      expect(
        await as(
          'I',
          (tx) => tx.$queryRaw<{ b: boolean }[]>`
      SELECT "rolbypassrls" AS "b" FROM pg_roles WHERE "rolname" = current_user`,
        ),
      ).toEqual([{ b: false }]);
    });

    it('each person reads the layout of the spaces they can read: a space inside a section they cannot read sits at the top level', async () => {
      expect(new Map(await listed('X'))).toEqual(
        new Map([
          ['ann', null],
          ['all', null],
          ['A', null],
          ['B', 'A'],
          ['C', 'B'],
          ['D', 'A'],
          ['P', null],
        ]),
      );
      expect(new Map(await listed('I'))).toEqual(
        new Map([
          ['ann', null],
          ['all', null],
          ['A', null],
          ['C', null],
          ['D', 'A'],
        ]),
      );
      expect(new Map(await listed('J'))).toEqual(
        new Map([
          ['ann', null],
          ['all', null],
          ['A', null],
          ['B', 'A'],
          ['C', 'B'],
          ['D', 'A'],
        ]),
      );
      // Z is Y's client: Y's three spaces are open to every client of Y (yann and yall are the default spaces,
      // visibility 'clients', from ensureWorkspaceForCoach; YS is seeded 'clients' above), and none of X's is listed.
      const ys = new Map<string, string | null>([
        ['yann', null],
        ['yall', null],
        ['YS', null],
      ]);
      expect(new Map(await listed('Z'))).toEqual(ys);
      expect(new Map(await listed('Y'))).toEqual(ys);
      // sort_order rides on every row.
      const rows = (await community.getCohorts(user('X'))).cohorts as Array<{
        id: string;
        sort_order?: unknown;
      }>;
      expect(rows.find((r) => r.id === space.D)?.sort_order).toBe(1);
    });

    it('the database refuses a parent in another community, a parent that is not a section, a cycle and a fourth level', async () => {
      expect(await move('X', 'D', space.YS)).toBe(REFUSED);
      expect(await move('X', 'D', space.all)).toBe(REFUSED);
      expect(await move('X', 'D', space.D)).toBe(REFUSED);
      expect(await move('X', 'A', space.B)).toBe(REFUSED);
      const E = randomUUID();
      const INSERT = `INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "visibility", "parent_id", "updated_at")
      VALUES ($1::uuid, $2::uuid, $3, $4::"CommunitySpaceKind", 'clients', $5::uuid, now())`;
      expect(await write('X', INSERT, E, ws.X, 'RLS E', 'section', space.B)).toBe(1);
      expect(await write('X', INSERT, randomUUID(), ws.X, 'RLS too deep', 'chat', E)).toBe(REFUSED);
      expect(
        await write(
          'X',
          'UPDATE "community_cohorts" SET "kind" = \'chat\' WHERE "id" = $1::uuid',
          space.B,
        ),
      ).toBe(REFUSED);
      expect([await place('D'), await place('A')]).toEqual([
        [space.A, 1],
        [null, 2],
      ]);
      await prisma.$executeRaw`DELETE FROM "community_cohorts" WHERE "id" = ${E}::uuid`;
    });

    it('it checks at commit, so a move that passes through a fourth level inside one transaction is kept when it ends valid', async () => {
      const E = randomUUID();
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "visibility", "parent_id", "updated_at")
      VALUES (${E}::uuid, ${ws.X}::uuid, 'RLS E2', 'chat', 'clients', ${space.B}::uuid, now())`;
      const T = randomUUID();
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "visibility", "updated_at")
      VALUES (${T}::uuid, ${ws.X}::uuid, 'RLS T', 'section', 'clients', now())`;
      // A goes under T (C and E would be level 4), then B comes up to the top level: valid at commit.
      const both = await as(
        'X',
        async (tx) => {
          await tx.$executeRawUnsafe(
            'UPDATE "community_cohorts" SET "parent_id" = $2::uuid WHERE "id" = $1::uuid',
            space.A,
            T,
          );
          return tx.$executeRawUnsafe(
            'UPDATE "community_cohorts" SET "parent_id" = NULL WHERE "id" = $1::uuid',
            space.B,
          );
        },
        false,
      );
      expect([both, await place('A'), await place('B')]).toEqual([1, [T, 2], [null, 0]]);
      await prisma.$executeRaw`UPDATE "community_cohorts" SET "parent_id" = NULL WHERE "id" = ${space.A}::uuid`;
      await prisma.$executeRaw`UPDATE "community_cohorts" SET "parent_id" = ${space.A}::uuid WHERE "id" = ${space.B}::uuid`;
      // The first step alone ends invalid: the commit is refused and nothing changes.
      await expect(
        as(
          'X',
          (tx) =>
            tx.$executeRawUnsafe(
              'UPDATE "community_cohorts" SET "parent_id" = $2::uuid WHERE "id" = $1::uuid',
              space.A,
              T,
            ),
          false,
        ),
      ).rejects.toBeDefined();
      expect([await place('A'), await place('B')]).toEqual([
        [null, 2],
        [space.A, 0],
      ]);
      await prisma.$executeRaw`DELETE FROM "community_cohorts" WHERE "id" IN (${E}::uuid, ${T}::uuid)`;
    });

    it("a client cannot write a layout row, and another coach's write reaches no row", async () => {
      expect(await move('I', 'C', null)).toBe(0);
      expect(await move('J', 'C', null)).toBe(0);
      expect(await move('Y', 'D', null)).toBe(0);
      expect(await move('Y', 'YS', space.A)).toBe(REFUSED);
      expect([await place('C'), await place('D')]).toEqual([
        [space.B, 0],
        [space.A, 1],
      ]);
    });

    it('the server creates a space inside a section of the same community only, at most 3 levels down', async () => {
      const make = (k: Key, name: string, kind: string, parent: string) =>
        outcome(
          cohorts.create(user(k), ws.X, {
            name,
            kind,
            visibility: 'clients',
            parent_id: parent,
          } as never),
        );
      expect(await make('X', 'RLS week 2', 'chat', space.B)).toBe('ok');
      expect(await make('X', 'RLS in chat', 'chat', space.D)).toBe(
        '400 community.layout.invalid_parent',
      );
      expect(await make('X', 'RLS in Y', 'chat', space.YS)).toBe(
        '400 community.layout.invalid_parent',
      );
      expect(await make('Y', 'RLS by Y', 'chat', space.A)).toBe('403 community.cohort.not_coach');
      const deep = await cohorts.create(user('X'), ws.X, {
        name: 'RLS deep',
        kind: 'section',
        visibility: 'clients',
        parent_id: space.B,
      } as never);
      expect(await make('X', 'RLS deeper', 'chat', deep.cohort.id)).toBe(
        '400 community.layout.too_deep',
      );
      const made = await prisma.communityCohort.findMany({
        where: { workspace_id: ws.X, name: { startsWith: 'RLS ' } },
        select: { name: true },
      });
      expect(
        made.map((r) => r.name).filter((n) => n.startsWith('RLS week') || n.startsWith('RLS deep')),
      ).toEqual(expect.arrayContaining(['RLS week 2', 'RLS deep']));
      await prisma.communityCohort.deleteMany({
        where: { workspace_id: ws.X, name: { in: ['RLS week 2', 'RLS deep'] } },
      });
    });

    it("the layout save: only the community's coach, all in one transaction, nothing kept when any row is refused", async () => {
      const before = [await place('A'), await place('B'), await place('C'), await place('D')];
      expect(
        await outcome(
          layouts.saveLayout(user('Y'), ws.X, {
            spaces: [{ id: space.D, parent_id: null, sort_order: 0 }],
          }),
        ),
      ).toBe('403 community.cohort.not_coach');
      expect(
        await outcome(
          layouts.saveLayout(user('X'), ws.X, {
            spaces: [
              { id: space.D, parent_id: null, sort_order: 0 },
              { id: space.A, parent_id: space.B, sort_order: 0 },
            ],
          }),
        ),
      ).toBe('400 community.layout.invalid_parent');
      expect(
        await outcome(
          layouts.saveLayout(user('X'), ws.X, {
            spaces: [{ id: space.YS, parent_id: null, sort_order: 0 }],
          }),
        ),
      ).toBe('400 community.layout.unknown_space');
      expect([await place('A'), await place('B'), await place('C'), await place('D')]).toEqual(
        before,
      );
      // Valid: D to the top level first, P into A, B up a level; C keeps its place inside B.
      const saved = await layouts.saveLayout(user('X'), ws.X, {
        spaces: [
          { id: space.D, parent_id: null, sort_order: 0 },
          { id: space.P, parent_id: space.A, sort_order: 0 },
          { id: space.B, parent_id: null, sort_order: 4 },
        ],
      });
      expect([await place('D'), await place('P'), await place('B'), await place('C')]).toEqual([
        [null, 0],
        [space.A, 0],
        [null, 4],
        [space.B, 0],
      ]);
      expect(saved.spaces.find((s) => s.id === space.P)).toEqual({
        id: space.P,
        parent_id: space.A,
        sort_order: 0,
      });
      expect(new Map(await listed('I'))).toEqual(
        new Map([
          ['ann', null],
          ['all', null],
          ['A', null],
          ['C', null],
          ['D', null],
        ]),
      );
    });

    it('a layout save never changes which space a new client joins first, and a section is never that space', async () => {
      const first = async () => (await foundation.findDefaultCohortForCoach(id.X))?.id;
      expect(await first()).toBe(space.ann);
      await layouts.saveLayout(user('X'), ws.X, {
        spaces: [
          { id: space.A, parent_id: null, sort_order: 0 },
          { id: space.P, parent_id: null, sort_order: 0 },
          { id: space.ann, parent_id: null, sort_order: 5 },
          { id: space.all, parent_id: null, sort_order: 6 },
        ],
      });
      expect(await first()).toBe(space.ann);
    });

    it('deleting a section moves the spaces inside it up into its place; nothing is left inside a deleted section', async () => {
      await layouts.saveLayout(user('X'), ws.X, {
        spaces: [
          { id: space.ann, parent_id: null, sort_order: 0 },
          { id: space.all, parent_id: null, sort_order: 1 },
          { id: space.A, parent_id: null, sort_order: 2 },
          { id: space.B, parent_id: space.A, sort_order: 0 },
          { id: space.D, parent_id: space.A, sort_order: 1 },
          { id: space.P, parent_id: null, sort_order: 3 },
        ],
      });
      await cohorts.archive(user('X'), space.A);
      expect([await place('B'), await place('D'), await place('P'), await place('C')]).toEqual([
        [null, 2],
        [null, 3],
        [null, 4],
        [space.B, 0],
      ]);
      const [inside] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS "n" FROM "community_cohorts" WHERE "parent_id" = ${space.A}::uuid`;
      expect(inside.n).toBe(0);
    });

    // A deleted space keeps its parent_id (archive sets status and archived_at only). The server's layout reads live
    // spaces only, and so does the trigger: a deleted space never blocks a layout the server accepts (b#1272 B1; the
    // B-TESTs of LS, btest/LS-COMMUNITY-LAYERS-BE-1-b1272, and LO, btest/LO-COMMUNITY-LAYERS-BE-1-b1272).
    const make = async (name: string, kind: string, parent: string | null) =>
      (
        await cohorts.create(user('X'), ws.X, {
          name: `RLS ${name}`,
          kind,
          visibility: 'clients',
          ...(parent ? { parent_id: parent } : {}),
        } as never)
      ).cohort.id;
    const parentOf = async (s: string) =>
      (
        await prisma.communityCohort.findUniqueOrThrow({
          where: { id: s },
          select: { parent_id: true },
        })
      ).parent_id;

    it('moving a section whose deleted chat would sit at level 4 is saved (the live layout is 3 levels)', async () => {
      const A = await make('B1 A', 'section', null);
      const B = await make('B1 B', 'section', A);
      const C = await make('B1 C', 'chat', B);
      await cohorts.archive(user('X'), C);
      const N = await make('B1 N', 'section', null);
      expect(
        await outcome(
          layouts.saveLayout(user('X'), ws.X, { spaces: [{ id: A, parent_id: N, sort_order: 0 }] }),
        ),
      ).toBe('ok');
      expect(await parentOf(A)).toBe(N);
    });

    it('a section emptied by deleting what was inside it can go inside another section', async () => {
      const X = await make('B1 X', 'section', null);
      const S = await make('B1 S', 'section', X);
      const C = await make('B1 C2', 'chat', S);
      await cohorts.archive(user('X'), C);
      await cohorts.archive(user('X'), S);
      const M = await make('B1 M', 'section', null);
      expect(
        await outcome(
          layouts.saveLayout(user('X'), ws.X, { spaces: [{ id: X, parent_id: M, sort_order: 0 }] }),
        ),
      ).toBe('ok');
      expect(await parentOf(X)).toBe(M);
    });

    it('the coach deletes the last space inside Week 1, then moves Program into Shelf: the save is kept', async () => {
      const program = await make('B1 Program', 'section', null);
      const week = await make('B1 Week 1', 'section', program);
      const day = await make('B1 Day 1', 'chat', week);
      const shelf = await make('B1 Shelf', 'section', null);
      await cohorts.archive(user('X'), day);
      expect(
        await outcome(
          layouts.saveLayout(user('X'), ws.X, {
            spaces: [{ id: program, parent_id: shelf, sort_order: 0 }],
          }),
        ),
      ).toBe('ok');
      expect([await parentOf(program), await parentOf(week)]).toEqual([shelf, program]);
    });

    it('a section holding only a deleted chat can go to level 3 (the deleted chat would be level 4)', async () => {
      const outer = await make('B1 Outer', 'section', null);
      const mid = await make('B1 Mid', 'section', outer);
      const box = await make('B1 Box', 'section', null);
      const gone = await make('B1 Gone', 'chat', box);
      await cohorts.archive(user('X'), gone);
      expect(
        await outcome(
          layouts.saveLayout(user('X'), ws.X, {
            spaces: [{ id: box, parent_id: mid, sort_order: 0 }],
          }),
        ),
      ).toBe('ok');
      expect([await parentOf(box), await parentOf(gone)]).toEqual([mid, box]);
    });

    it('a layout the trigger still refuses answers 400 community.layout.invalid_parent, and nothing is kept', async () => {
      // A space of Y's community inside X's section S, written with the triggers off (no server path can write it):
      // the server reads X's spaces only and lets S move into T; the trigger counts the stray and refuses (23514).
      const S = await make('N1 S', 'section', null);
      const T = await make('N1 T', 'section', null);
      const stray = randomUUID();
      await prisma.$transaction([
        prisma.$executeRaw`SET LOCAL session_replication_role = replica`,
        prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "visibility", "parent_id", "updated_at")
        VALUES (${stray}::uuid, ${ws.Y}::uuid, 'RLS N1 stray', 'chat', 'clients', ${S}::uuid, now())`,
      ]);
      expect(
        await outcome(
          layouts.saveLayout(user('X'), ws.X, { spaces: [{ id: S, parent_id: T, sort_order: 0 }] }),
        ),
      ).toBe('400 community.layout.invalid_parent');
      expect(await parentOf(S)).toBeNull();
      await prisma.$executeRaw`DELETE FROM "community_cohorts" WHERE "id" = ${stray}::uuid`;
    });
  },
);
