// COMMUNITY-SEARCH-BE (203-D62): GET /community/workspaces/:id/search?view=groups returns only what the person
// may read now. Live, on the replayed migration chain, through the real controller, service and repository.
// One class-first table walks every path of the three groups (SPACES, PEOPLE, MESSAGES) against every rule that
// can close a row (the access rule app.community_can_access: membership, removal, a draft space, an archived
// space; a section; a space the person left; app.community_author_stays: a client who moved to another coach;
// app.community_author_unbanned: a ban; app.users_in_block: a block; a deleted row; a DM; a post comment;
// another community), for a client, the coach, a former member (moved away; removed) and a member of another
// community. Each rule is then opened and closed again (every 0 follows a 1), every row that comes back is read
// again through the read path it opens (the space, the message, the member list), and the text index is checked
// to hold live space chat words only.
import { randomUUID } from 'crypto';
import { PrismaClient, type User } from '@prisma/client';
import type { AnalyticsService } from '../../src/analytics/analytics.service';
import type { AuthedRequest } from '../../src/auth/auth-request';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { membersNow } from '../../src/community/community-space-access';
import { COMMENT_CONTEXT_TYPE } from '../../src/community/messages/community-messages.repository';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { CommunitySearchController } from '../../src/community/search/community-search.controller';
import { CommunitySearchRepository } from '../../src/community/search/community-search.repository';
import { CommunitySearchService } from '../../src/community/search/community-search.service';
import { SearchIndexerService } from '../../src/community/search/search-indexer.service';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'community-search-groups-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

// A, B: coaches (A runs W, B runs W2). C: the client who searches. D, G, H, L: A's clients. E: A's client, banned
// from W. F: was A's client, moved to B, still holds a row in W. R: A's client, removed from her only space.
// X: B's client, a member of W2 only.
type Key = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'L' | 'R' | 'X';
const PEOPLE: Key[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'L', 'R', 'X']; // the coaches first
const NAME: Record<Key, string> = {
  A: 'Sam Archer',
  B: 'Bo Brennan',
  C: 'Avery Carter',
  D: 'Dana Kale',
  E: 'Eli Easton',
  F: 'Finn Foster',
  G: 'Gia Grant',
  H: 'Hana Hughes',
  L: 'Lou Lane',
  R: 'Rae Rowe',
  X: 'Xena Xu',
};
const COACH_OF = (k: Key): Key | null =>
  k === 'A' || k === 'B' ? null : k === 'F' || k === 'X' ? 'B' : 'A';

// The spaces of W, in list order, and the one of W2.
type Space = 'EV' | 'FQ' | 'MO' | 'LR' | 'DR' | 'SE' | 'AR' | 'W2';
const SPACE: Record<
  Space,
  { name: string; extra?: string; rows: Array<[Key, 'active' | 'removed']> }
> = {
  EV: {
    name: 'Everyone',
    rows: [
      ['C', 'active'],
      ['D', 'active'],
      ['E', 'active'],
      ['G', 'active'],
    ],
  },
  FQ: {
    name: 'Breakfast questions',
    rows: [
      ['C', 'active'],
      ['D', 'active'],
      ['F', 'active'],
      ['R', 'removed'],
    ],
  },
  MO: {
    name: 'Breakfast mobility',
    rows: [
      ['D', 'active'],
      ['H', 'active'],
    ],
  },
  LR: {
    name: 'Breakfast leavers',
    rows: [
      ['C', 'active'],
      ['D', 'active'],
      ['L', 'active'],
    ],
  },
  DR: {
    name: 'Breakfast drafts',
    extra: 'draft',
    rows: [
      ['C', 'active'],
      ['D', 'active'],
    ],
  },
  SE: {
    name: 'Breakfast section',
    extra: 'section',
    rows: [
      ['C', 'active'],
      ['D', 'active'],
    ],
  },
  AR: {
    name: 'Breakfast archive',
    extra: 'archived',
    rows: [
      ['C', 'active'],
      ['D', 'active'],
    ],
  },
  W2: {
    name: 'Breakfast elsewhere',
    rows: [
      ['X', 'active'],
      ['F', 'active'],
    ],
  },
};

// Every message of the world, newest first. `in`: where it was written; `body`: its words.
type Msg =
  | 'm1'
  | 'm2'
  | 'm3'
  | 'm16'
  | 'm4'
  | 'm5'
  | 'm6'
  | 'm7'
  | 'm8'
  | 'm9'
  | 'm10'
  | 'm11'
  | 'm12'
  | 'm13'
  | 'm14';
const MSG: Record<
  Msg,
  { by: Key; in: Space | 'DM'; body: string; deleted?: true; comment?: true; reply?: Msg }
> = {
  m1: { by: 'D', in: 'EV', body: 'Oats for breakfast every day' },
  m2: { by: 'C', in: 'FQ', body: 'My breakfast is eggs' },
  m16: { by: 'D', in: 'FQ', body: 'Thanks, a bigger breakfast it is', reply: 'm3' },
  m3: { by: 'A', in: 'FQ', body: 'Coach tip: protein at breakfast' },
  m4: { by: 'F', in: 'FQ', body: 'Finn breakfast note' }, // F moved to B: app.community_author_stays
  m5: { by: 'E', in: 'EV', body: 'Eli breakfast note' }, // E is banned: app.community_author_unbanned
  m6: { by: 'G', in: 'EV', body: 'Gia breakfast note' }, // C blocked G: app.users_in_block
  m7: { by: 'H', in: 'MO', body: 'Hana breakfast stretch' }, // C is not in MO
  m8: { by: 'L', in: 'LR', body: 'Lou breakfast leaving' }, // C left LR
  m9: { by: 'D', in: 'EV', body: 'Deleted breakfast words', deleted: true },
  m10: { by: 'D', in: 'DM', body: 'Private breakfast plans' }, // a DM to C
  m11: { by: 'D', in: 'EV', body: 'Comment about breakfast', comment: true }, // a post comment
  m12: { by: 'A', in: 'DR', body: 'Draft breakfast plan' }, // a draft space: its coach only
  m13: { by: 'X', in: 'W2', body: 'Elsewhere breakfast' }, // another community
  m14: { by: 'D', in: 'EV', body: 'Lunch only' }, // no match
};
const ORDER = Object.keys(MSG) as Msg[];

interface Named {
  id: string;
  name: string;
  isCoach: boolean;
}
interface Groups {
  version: number;
  spaces: Array<{
    id: string;
    name: string;
    kind: string;
    visibility: string;
    memberCount: number;
  }>;
  people: Array<Named & { spaceId: string; spaceName: string }>;
  messages: Array<{
    id: string;
    spaceId: string;
    spaceName: string;
    kind: string;
    author: Named;
    text: string;
    highlights: Array<[number, number]>;
    parentMessageId: string | null;
    createdAt: string;
  }>;
  nextCursor: string | null;
}

(DB_URL ? describe : describe.skip)(
  'COMMUNITY-SEARCH-BE: search groups return only what the person may read now (live)',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const db = stub<PrismaService>(prisma);
    const access = new CommunityAccessService(db);
    const safety = new CommunitySafetyService(db);
    const repo = new CommunitySearchRepository(db);
    const search = new CommunitySearchController(
      new CommunitySearchService(
        repo,
        access,
        stub<AnalyticsService>({ capture: () => undefined }),
        safety,
      ),
      new SearchIndexerService(repo),
      access,
      db,
    );
    const id = Object.fromEntries(PEOPLE.map((k) => [k, randomUUID()])) as Record<Key, string>;
    const sp = Object.fromEntries(
      (Object.keys(SPACE) as Space[]).map((s) => [s, randomUUID()]),
    ) as Record<Space, string>;
    const mid = Object.fromEntries(ORDER.map((m) => [m, randomUUID()])) as Record<Msg, string>;
    const ws = randomUUID();
    const ws2 = randomUUID();
    const run = randomUUID().slice(0, 8);
    const user = (k: Key) =>
      stub<User>({ id: id[k], role: k === 'A' || k === 'B' ? 'coach' : 'student' });
    const groups = async (k: Key, q: string, more: Record<string, unknown> = {}) =>
      (await search.query(stub<AuthedRequest>({ user: user(k) }), ws, {
        q,
        view: 'groups',
        ...more,
      })) as unknown as Groups;
    const keyOf = (v: string) => (Object.keys(id) as Key[]).find((k) => id[k] === v) ?? v;
    const spaceOf = (v: string) => (Object.keys(sp) as Space[]).find((s) => sp[s] === v) ?? v;
    const msgOf = (v: string) => ORDER.find((m) => mid[m] === v) ?? v;
    // What a search finds, in names a reader can check: spaces and messages in order, people by key.
    const finds = async (k: Key, q: string) => {
      const g = await groups(k, q);
      return {
        spaces: g.spaces.map((s) => spaceOf(s.id)),
        people: g.people.map((p) => keyOf(p.id)),
        messages: g.messages.map((m) => msgOf(m.id)),
      };
    };
    const status = async (k: Key, q = 'breakfast') =>
      groups(k, q).then(
        () => 200,
        (e: { status?: number }) => e.status,
      );
    const sql = (text: string, ...values: unknown[]) => prisma.$executeRawUnsafe(text, ...values);

    beforeAll(async () => {
      for (const k of PEOPLE) {
        const coach = COACH_OF(k);
        await sql(
          `INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id") VALUES ($1, $2, $3, $4, $5::"Role", $6)`,
          id[k],
          randomUUID(),
          `search-groups-${id[k]}`,
          NAME[k],
          coach ? 'student' : 'coach',
          coach ? id[coach] : null,
        );
      }
      for (const [w, coach] of [
        [ws, 'A'],
        [ws2, 'B'],
      ] as const) {
        await sql(
          `INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at") VALUES ($1::uuid, $2, $3, $4, now())`,
          w,
          id[coach],
          `Search groups ${coach}`,
          `search-groups-${coach}-${run}`,
        );
      }
      for (const [order, s] of (Object.keys(SPACE) as Space[]).entries()) {
        const { name, extra, rows } = SPACE[s];
        await sql(
          `INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "visibility", "status", "kind", "sort_order",
          "archived_at", "updated_at")
        VALUES ($1::uuid, $2::uuid, $3, 'members', $4::"CommunityCohortStatus", $5::"CommunitySpaceKind", $6, $7::timestamptz, now())`,
          sp[s],
          s === 'W2' ? ws2 : ws,
          name,
          extra === 'draft' ? 'draft' : 'active',
          extra === 'section' ? 'section' : 'chat',
          order,
          extra === 'archived' ? new Date() : null,
        );
        for (const [k, st] of rows) {
          await sql(
            `INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
          VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'student', $5::"CommunityMembershipStatus", now())`,
            randomUUID(),
            s === 'W2' ? ws2 : ws,
            sp[s],
            id[k],
            st,
          );
        }
      }
      const base = Date.now();
      const AT = (m: Msg) => new Date(base - (ORDER.indexOf(m) + 1) * 60_000); // newest first, a minute apart
      for (const m of ORDER) {
        const { by, in: where, body, deleted, comment, reply } = MSG[m];
        const at = AT(m);
        const dm = where === 'DM';
        await sql(
          `INSERT INTO "community_messages" ("id", "created_at", "workspace_id", "cohort_id", "scope", "dm_key",
          "recipient_user_id", "sender_id", "body", "deleted_at", "plan_context_type", "plan_context_id", "parent_message_id",
          "parent_message_at", "updated_at")
        VALUES ($1::uuid, $2::timestamptz, $3::uuid, $4::uuid, $5::"CommunityMessageScope", $6, $7, $8, $9, $10::timestamptz, $11, $12::uuid,
          $13::uuid, $14::timestamptz, now())`,
          mid[m],
          at,
          where === 'W2' ? ws2 : ws,
          dm ? null : sp[where as Space],
          dm ? 'dm' : 'cohort',
          dm ? `dm:${run}` : null,
          dm ? id.C : null,
          id[by],
          body,
          deleted ? at : null,
          comment ? COMMENT_CONTEXT_TYPE : null,
          comment ? randomUUID() : null,
          reply ? mid[reply] : null,
          reply ? AT(reply) : null,
        );
      }
      await sql(
        `INSERT INTO "community_workspace_bans" ("id", "workspace_id", "user_id") VALUES ($1::uuid, $2::uuid, $3)`,
        randomUUID(),
        ws,
        id.E,
      );
      await sql(
        `INSERT INTO "UserBlock" ("id", "blocker_id", "blocked_id") VALUES ($1, $2, $3)`,
        randomUUID(),
        id.C,
        id.G,
      );
      await sql(
        `INSERT INTO "community_space_reads" ("user_id", "cohort_id", "left_at", "updated_at") VALUES ($1, $2::uuid, now(), now())`,
        id.C,
        sp.LR,
      );
    }, 60_000);
    afterAll(() => prisma.$disconnect());

    // ── The class-first table: every path of every group against every rule, per viewer ───────────────────────
    it.each([
      // [who, what they search, what they find]
      [
        'C (client)',
        'C',
        'breakfast',
        { spaces: ['FQ'], people: [], messages: ['m1', 'm2', 'm16', 'm3'] },
      ],
      [
        'A (coach)',
        'A',
        'breakfast',
        {
          spaces: ['FQ', 'MO', 'LR', 'DR'],
          people: [],
          messages: ['m1', 'm2', 'm16', 'm3', 'm6', 'm7', 'm8', 'm12'],
        },
      ],
      ['C: a first name', 'C', 'dana', { spaces: [], people: ['D'], messages: [] }],
      ['A: the full name', 'A', 'kale', { spaces: [], people: ['D'], messages: [] }],
      [
        'C: never a surname she is not shown',
        'C',
        'kale',
        { spaces: [], people: [], messages: [] },
      ],
      ['C: the coach', 'C', 'sam', { spaces: [], people: ['A'], messages: [] }],
      ['C: never herself', 'C', 'avery', { spaces: [], people: [], messages: [] }],
      ['A: his client', 'A', 'avery', { spaces: [], people: ['C'], messages: [] }],
      ['C: never a person she blocked', 'C', 'gia', { spaces: [], people: [], messages: [] }],
      [
        'A: his whole roster, and the words of a person C blocked',
        'A',
        'gia',
        { spaces: [], people: ['G'], messages: ['m6'] },
      ],
      [
        'C: never someone only in a space she cannot read',
        'C',
        'hana',
        { spaces: [], people: [], messages: [] },
      ],
      ['A: Hana and her words', 'A', 'hana', { spaces: [], people: ['H'], messages: ['m7'] }],
      [
        'C: never someone only in a space she left',
        'C',
        'lou',
        { spaces: [], people: [], messages: [] },
      ],
      ['A: Lou and his words', 'A', 'lou', { spaces: [], people: ['L'], messages: ['m8'] }],
      ['nobody finds the banned member (C)', 'C', 'eli', { spaces: [], people: [], messages: [] }],
      ['nobody finds the banned member (A)', 'A', 'eli', { spaces: [], people: [], messages: [] }],
      [
        'nobody finds the member who moved away (C)',
        'C',
        'finn',
        { spaces: [], people: [], messages: [] },
      ],
      [
        'nobody finds the member who moved away (A)',
        'A',
        'finn',
        { spaces: [], people: [], messages: [] },
      ],
      [
        'nobody finds the member removed from her only space (A)',
        'A',
        'rae',
        { spaces: [], people: [], messages: [] },
      ],
      [
        "nobody finds another community's people (A)",
        'A',
        'xena',
        { spaces: [], people: [], messages: [] },
      ],
      [
        "nobody finds another community's coach (C)",
        'C',
        'bo',
        { spaces: [], people: [], messages: [] },
      ],
      ['A: never himself', 'A', 'sam', { spaces: [], people: [], messages: [] }],
      [
        'C: another word finds only its own message',
        'C',
        'lunch',
        { spaces: [], people: [], messages: ['m14'] },
      ],
      ['C: a word nobody wrote', 'C', 'pancake', { spaces: [], people: [], messages: [] }],
    ] as Array<[string, Key, string, Record<string, string[]>]>)(
      '%s (viewer %s searches "%s")',
      async (_who, k, q, expected) => {
        expect(await finds(k, q)).toEqual(expected);
      },
      60_000,
    );

    it.each([
      ['F, a former member who moved to another coach', 'F'],
      ['R, a former member removed from her only space', 'R'],
      ['E, a member banned from the community', 'E'],
      ['X, a member of another community', 'X'],
      ['B, the coach of another community', 'B'],
    ] as Array<[string, Key]>)(
      '%s gets the 404 and nothing else',
      async (_who, k) => {
        expect(await status(k)).toBe(404);
        expect(await status(k, 'dana')).toBe(404);
      },
      60_000,
    );

    // ── Every row that comes back is one the read paths open to that person now ─────────────────────────────
    it.each([['C'], ['A']] as Array<[Key]>)(
      '%s: every space, person and message is readable through its own path',
      async (k) => {
        for (const q of ['breakfast', 'dana', 'sam', 'gia', 'avery', 'hana', 'lou']) {
          const g = await groups(k, q);
          for (const s of g.spaces) {
            expect({
              q,
              s: spaceOf(s.id),
              open: await access.canAccessCohort({ id: s.id, workspace_id: ws }, user(k)),
            }).toEqual({ q, s: spaceOf(s.id), open: true });
            expect(s.memberCount).toBe(
              (await membersNow(db, { id: s.id, workspace_id: ws })).length,
            );
          }
          for (const p of g.people) {
            expect(await access.canAccessCohort({ id: p.spaceId, workspace_id: ws }, user(k))).toBe(
              true,
            );
            expect(await membersNow(db, { id: p.spaceId, workspace_id: ws }, true)).toContain(p.id);
          }
          for (const m of g.messages) {
            expect(await access.canAccessCohort({ id: m.spaceId, workspace_id: ws }, user(k))).toBe(
              true,
            );
            await expect(
              safety.assertVisibleTo(id[k], m.author.id, {}, [ws, m.spaceId]),
            ).resolves.toBeUndefined();
          }
        }
      },
      120_000,
    );

    // ── Each rule opened, then closed again: every 0 follows a 1 ─────────────────────────────────────────────
    it.each([
      [
        'the block (app.users_in_block)',
        'gia',
        'm6',
        'G',
        () =>
          sql(`DELETE FROM "UserBlock" WHERE "blocker_id" = $1 AND "blocked_id" = $2`, id.C, id.G),
        () =>
          sql(
            `INSERT INTO "UserBlock" ("id", "blocker_id", "blocked_id") VALUES ($1, $2, $3)`,
            randomUUID(),
            id.C,
            id.G,
          ),
      ],
      [
        'the left space (b#1168 gap)',
        'lou',
        'm8',
        'L',
        () =>
          sql(
            `UPDATE "community_space_reads" SET "left_at" = NULL WHERE "user_id" = $1 AND "cohort_id" = $2::uuid`,
            id.C,
            sp.LR,
          ),
        () =>
          sql(
            `UPDATE "community_space_reads" SET "left_at" = now() WHERE "user_id" = $1 AND "cohort_id" = $2::uuid`,
            id.C,
            sp.LR,
          ),
      ],
      [
        'the ban (app.community_author_unbanned)',
        'eli',
        'm5',
        'E',
        () =>
          sql(
            `UPDATE "community_workspace_bans" SET "lifted_at" = now() WHERE "user_id" = $1`,
            id.E,
          ),
        () =>
          sql(
            `UPDATE "community_workspace_bans" SET "lifted_at" = NULL WHERE "user_id" = $1`,
            id.E,
          ),
      ],
      [
        'the move to another coach (app.community_author_stays)',
        'finn',
        'm4',
        'F',
        () => sql(`UPDATE "User" SET "coach_id" = $1 WHERE "id" = $2`, id.A, id.F),
        () => sql(`UPDATE "User" SET "coach_id" = $1 WHERE "id" = $2`, id.B, id.F),
      ],
    ] as Array<[string, string, Msg, Key, () => Promise<number>, () => Promise<number>]>)(
      'C: %s opens and closes the person and the message',
      async (_rule, name, m, k, open, close) => {
        const seen = async () => {
          const [byName, byWord] = [await finds('C', name), await finds('C', 'breakfast')];
          return { person: byName.people.includes(k), message: byWord.messages.includes(m) };
        };
        expect(await seen()).toEqual({ person: false, message: false });
        await open();
        try {
          expect(await seen()).toEqual({ person: true, message: true });
        } finally {
          await close();
        }
        expect(await seen()).toEqual({ person: false, message: false });
      },
      120_000,
    );

    it('the left space itself comes back to C when she joins again, and goes when she leaves', async () => {
      expect((await finds('C', 'leavers')).spaces).toEqual([]);
      await sql(
        `UPDATE "community_space_reads" SET "left_at" = NULL WHERE "user_id" = $1 AND "cohort_id" = $2::uuid`,
        id.C,
        sp.LR,
      );
      try {
        expect((await finds('C', 'leavers')).spaces).toEqual(['LR']);
      } finally {
        await sql(
          `UPDATE "community_space_reads" SET "left_at" = now() WHERE "user_id" = $1 AND "cohort_id" = $2::uuid`,
          id.C,
          sp.LR,
        );
      }
      expect((await finds('C', 'leavers')).spaces).toEqual([]);
    }, 60_000);

    it("a space open to all the coach's clients: C is shown D by first name and finds nobody by a last name; A, their coach, does", async () => {
      expect((await finds('C', 'kale')).people).toEqual([]);
      const hall = randomUUID();
      await sql(
        `INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "visibility", "status", "updated_at")
      VALUES ($1::uuid, $2::uuid, 'All clients', 'clients', 'active', now())`,
        hall,
        ws,
      );
      try {
        const people = async (k: Key, q: string) =>
          (await groups(k, q)).people.map((p) => [keyOf(p.id), p.name]);
        expect(await people('C', 'dana')).toEqual([['D', 'Dana']]);
        expect(await people('C', 'kale')).toEqual([]);
        expect(await people('A', 'kale')).toEqual([['D', 'Dana Kale']]);
      } finally {
        await sql(`DELETE FROM "community_cohorts" WHERE "id" = $1::uuid`, hall);
      }
      expect((await finds('C', 'kale')).people).toEqual([]);
    }, 60_000);

    it('a message row: its words, the match, the space, the author as the chat names them, the thread it answers', async () => {
      const g = await groups('C', 'breakfast');
      const row = (m: Msg) => g.messages.find((x) => x.id === mid[m])!;
      expect(row('m2')).toMatchObject({
        spaceId: sp.FQ,
        spaceName: 'Breakfast questions',
        kind: 'text',
        text: 'My breakfast is eggs',
        highlights: [[3, 12]],
        parentMessageId: null,
        author: { id: id.C, name: 'Avery', isCoach: false },
      });
      expect(row('m3')).toMatchObject({ author: { id: id.A, name: 'Sam', isCoach: true } });
      expect(row('m16')).toMatchObject({
        parentMessageId: mid.m3,
        author: { id: id.D, name: 'Dana', isCoach: false },
      });
      for (const m of g.messages)
        expect(m.highlights.map(([s, e]) => m.text.slice(s, e).toLowerCase())).toContain(
          'breakfast',
        );
      expect(g.spaces).toEqual([
        {
          id: sp.FQ,
          name: 'Breakfast questions',
          kind: 'chat',
          visibility: 'members',
          memberCount: 3,
        },
      ]);
    }, 60_000);

    it('messages page newest first by the cursor; spaces and people come with the first page only', async () => {
      const all = (await groups('A', 'breakfast')).messages.map((m) => m.id);
      const seen: string[] = [];
      let cursor: string | null | undefined;
      let pages = 0;
      do {
        const page = await groups('A', 'breakfast', { limit: 3, ...(cursor ? { cursor } : {}) });
        if (pages > 0) expect([page.spaces, page.people]).toEqual([[], []]);
        else expect(page.spaces.length).toBe(4);
        seen.push(...page.messages.map((m) => m.id));
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor && pages < 10);
      expect(pages).toBe(3);
      expect(seen).toEqual(all);
    }, 60_000);

    it('the text index holds live space chat words only: no DM, no deleted row, no post comment', async () => {
      const [ix] = await prisma.$queryRaw<Array<{ def: string }>>`
      SELECT pg_get_indexdef(i."indexrelid") AS "def" FROM pg_index i
      WHERE i."indrelid" = 'community_messages'::regclass
        AND i."indexrelid"::regclass::text = 'community_messages_space_body_search_idx'`;
      expect(ix?.def).toContain("to_tsvector('english'::regconfig");
      expect(ix?.def).toContain(
        'WHERE ((scope = \'cohort\'::"CommunityMessageScope") AND (deleted_at IS NULL) AND (plan_context_type IS NULL))',
      );
    });
  },
);
