// LOCKED-SECTIONS-BE (owner 203-D74, PICK #ALM-P4 "locked for you - style 3 chosen"): a member's GET /community/cohorts
// names, in a separate `locked` array, the live spaces and sections of her coach's community she cannot open, with only
// their id, name, kind, place and the reason (CONTRACT 7422710243 on growth-project-backend#1282). The real services run
// on Postgres with the real access rule (app.community_can_access, unchanged); nothing of a locked row reaches her by
// any other route (list, search, the badge, push, the Activity feed), and every way in still answers as for a space
// that does not exist.
// X, Y coaches. X's clients: I (no package), K (bought P1), J (a chosen member of calls), B (banned from X's
// community). F was X's client and is now Y's (an active row in X's calls stays). N is a client with no coach. Z is Y's.
// X's community: ann, all (the defaults, all clients), cut (section, package P1) > qa (package P1), open (all clients);
// spring (section, all clients) > calls (chosen members); mixed (package: P2 archived, P3 switched off, P4 unpublished,
// PY of coach Y, P5 live); dead (package: P2 only); draft (chosen, a draft); rem (chosen, I removed); inv (chosen, I
// invited); left (chosen, I left it); pub (public); arch (chosen, archived). Y's community: yann, yall, ycalls (chosen).
import { randomUUID } from 'crypto';
import { HttpException } from '@nestjs/common';
import { PrismaClient, type User } from '@prisma/client';
import type { AnalyticsService } from '../../src/analytics/analytics.service';
import {
  activitySpaces,
  CommunityActivityService,
} from '../../src/community/activity/community-activity.service';
import { CommunityCohortMembersRepository } from '../../src/community/cohorts/community-cohort-members.repository';
import { CommunityCohortMembersService } from '../../src/community/cohorts/community-cohort-members.service';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { readersNow } from '../../src/community/community-space-access';
import { CommunityRepository } from '../../src/community/community.repository';
import { CommunityService } from '../../src/community/community.service';
import { CommunityLeaveMuteService } from '../../src/community/leave-mute/community-leave-mute.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { CommunitySearchRepository } from '../../src/community/search/community-search.repository';
import { CommunitySearchService } from '../../src/community/search/community-search.service';
import { CommunitySpaceReadsService } from '../../src/community/space-reads/community-space-reads.service';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'community-locked-spaces-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

type Key = 'X' | 'Y' | 'I' | 'K' | 'J' | 'B' | 'F' | 'N' | 'Z';
const PEOPLE: Key[] = ['X', 'Y', 'I', 'K', 'J', 'B', 'F', 'N', 'Z']; // coaches first: clients reference them
const COACH: Record<Key, Key | null> = {
  X: null,
  Y: null,
  I: 'X',
  K: 'X',
  J: 'X',
  B: 'X',
  F: 'Y',
  N: null,
  Z: 'Y',
};
const ROLE = (k: Key) => (k === 'X' || k === 'Y' ? 'coach' : 'student');
const MADE = [
  'cut',
  'qa',
  'open',
  'spring',
  'calls',
  'mixed',
  'dead',
  'draft',
  'rem',
  'inv',
  'left',
  'pub',
  'arch',
  'ycalls',
] as const;
type Space = (typeof MADE)[number] | 'ann' | 'all' | 'yann' | 'yall';
const PACKAGES = ['P1', 'P2', 'P3', 'P4', 'P5', 'PY'] as const;
type Pkg = (typeof PACKAGES)[number];
const STUB_KEYS = ['id', 'kind', 'lock_reason', 'name', 'parent_id', 'sort_order'];
const WORD = 'zanzibarquartz'; // the one search word, only in a post of the locked space calls

type Stub = {
  id: string;
  name: string;
  kind: string;
  parent_id: string | null;
  sort_order: number;
  lock_reason: { kind: string; packages?: Array<{ id: string; name: string }> };
};
type Answer = {
  feature_flag_state: string;
  cohorts: Array<{ id: string; parent_id: string | null }>;
  locked?: Stub[];
};

(DB_URL ? describe : describe.skip)(
  'a member list names the spaces she cannot open, and nothing else of them (live)',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const db = stub<PrismaService>(prisma);
    const access = new CommunityAccessService(db);
    const safety = new CommunitySafetyService(db);
    const community = new CommunityService(db, new CommunityRepository(db), safety);
    const reads = new CommunitySpaceReadsService(db, access, safety);
    const leaveMute = new CommunityLeaveMuteService(
      db,
      access,
      safety,
      stub<CommunityRealtimeService>({}),
    );
    const members = new CommunityCohortMembersService(
      access,
      new CommunityCohortMembersRepository(db),
      safety,
    );
    const search = new CommunitySearchService(
      new CommunitySearchRepository(db),
      access,
      stub<AnalyticsService>({ capture: () => undefined }),
      safety,
    );
    const activity = new CommunityActivityService(db, safety);
    const run = randomUUID().slice(0, 8);
    const id = Object.fromEntries(PEOPLE.map((k) => [k, randomUUID()])) as Record<Key, string>;
    const sub = Object.fromEntries(PEOPLE.map((k) => [k, randomUUID()])) as Record<Key, string>;
    const space = Object.fromEntries(MADE.map((s) => [s, randomUUID()])) as Record<Space, string>;
    const pkg = Object.fromEntries(PACKAGES.map((p) => [p, `lsp-${run}-${p}`])) as Record<
      Pkg,
      string
    >;
    const ws = { X: '', Y: '' };
    const post = randomUUID();
    const user = (k: Key) =>
      stub<User>({ id: id[k], role: ROLE(k), coach_id: COACH[k] ? id[COACH[k] as Key] : null });
    const nameOf = (spaceId: string | null) =>
      spaceId === null
        ? null
        : ((Object.entries(space).find(([, v]) => v === spaceId)?.[0] as Space | undefined) ??
          'unknown');
    const list = (k: Key, includeLeft = false) =>
      community.getCohorts(user(k), includeLeft) as Promise<Answer>;
    /** The stubs as [space, parent space, reason], the reason a package one with its package keys. */
    const lockedOf = async (k: Key, includeLeft = false) =>
      ((await list(k, includeLeft)).locked ?? []).map((s) => [
        nameOf(s.id),
        nameOf(s.parent_id),
        s.lock_reason.kind === 'package'
          ? `package ${(s.lock_reason.packages ?? []).map((p) => PACKAGES.find((q) => pkg[q] === p.id) ?? p.id).join(',')}`
          : s.lock_reason.kind,
      ]);
    const outcome = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: unknown) => {
          const body = e instanceof HttpException ? e.getResponse() : null;
          if (body && typeof body === 'object' && 'code' in body)
            return `${(e as HttpException).getStatus()} ${String(body.code)}`;
          if (e instanceof HttpException) return `${e.getStatus()}`;
          throw e;
        },
      );

    beforeAll(async () => {
      for (const k of PEOPLE) {
        const coach = COACH[k];
        await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${id[k]}, ${sub[k]}, ${`locked-spaces-${id[k]}`}, 'RLS person', ${ROLE(k)}::"Role", ${coach ? id[coach] : null})`;
      }
      for (const c of ['X', 'Y'] as const) {
        ws[c] = (await new CommunityRepository(db).ensureWorkspaceForCoach(id[c]))?.id ?? '';
        const [ann, all] = await prisma.communityCohort.findMany({
          where: { workspace_id: ws[c] },
          orderBy: { sort_order: 'asc' },
        });
        space[c === 'X' ? 'ann' : 'yann'] = ann.id;
        space[c === 'X' ? 'all' : 'yall'] = all.id;
      }
      const add = (
        s: Space,
        kind: string,
        visibility: string,
        order: number,
        parent: Space | null,
        status = 'active',
      ) =>
        prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "visibility", "status", "sort_order", "parent_id", "archived_at", "updated_at")
        VALUES (${space[s]}::uuid, ${s === 'ycalls' ? ws.Y : ws.X}::uuid, ${`RLS ${s}`}, ${kind}::"CommunitySpaceKind",
                ${visibility}::"CommunitySpaceVisibility", ${status}::"CommunityCohortStatus", ${order},
                ${parent ? space[parent] : null}::uuid, ${status === 'archived' ? new Date() : null}, now())`;
      await add('cut', 'section', 'package', 2, null);
      await add('qa', 'chat', 'package', 0, 'cut');
      await add('open', 'chat', 'clients', 1, 'cut');
      await add('spring', 'section', 'clients', 3, null);
      await add('calls', 'chat', 'members', 0, 'spring');
      await add('mixed', 'chat', 'package', 4, null);
      await add('dead', 'chat', 'package', 5, null);
      await add('draft', 'chat', 'members', 6, null, 'draft');
      await add('rem', 'chat', 'members', 7, null);
      await add('inv', 'chat', 'members', 8, null);
      await add('left', 'chat', 'members', 9, null);
      await add('pub', 'chat', 'public', 10, null);
      await add('arch', 'chat', 'members', 11, null, 'archived');
      await add('ycalls', 'chat', 'members', 2, null);
      // P1 live; P2 archived; P3 switched off; P4 unpublished; P5 live; PY live but coach Y's.
      const live = `now() - interval '1 day'`;
      const packages: Array<[Pkg, Key, boolean, string, string]> = [
        ['P1', 'X', true, 'NULL', live],
        ['P2', 'X', true, 'now()', live],
        ['P3', 'X', false, 'NULL', live],
        ['P4', 'X', true, 'NULL', 'NULL'],
        ['P5', 'X', true, 'NULL', live],
        ['PY', 'Y', true, 'NULL', live],
      ];
      for (const [p, coach, on, archived, published] of packages) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO "CoachPackage" ("id", "coach_id", "name", "amount_cents", "is_active", "archived_at", "published_at", "created_at", "updated_at")
         VALUES ($1, $2, $3, 1000, $4, ${archived}, ${published}, now() + make_interval(secs => $5), now())`,
          pkg[p],
          id[coach],
          `Package ${p}`,
          on,
          PACKAGES.indexOf(p),
        );
      }
      const links: Array<[Space, Pkg]> = [
        ['cut', 'P1'],
        ['qa', 'P1'],
        ['mixed', 'P2'],
        ['mixed', 'P3'],
        ['mixed', 'P4'],
        ['mixed', 'PY'],
        ['mixed', 'P5'],
        ['dead', 'P2'],
      ];
      for (const [s, p] of links) {
        await prisma.$executeRaw`INSERT INTO "community_cohort_packages" ("cohort_id", "package_id") VALUES (${space[s]}::uuid, ${pkg[p]})`;
      }
      await prisma.$executeRawUnsafe(
        `INSERT INTO "ClientPurchase" ("id", "client_user_id", "coach_user_id", "package_id", "amount_cents", "stripe_checkout_session_id",
         "idempotency_key", "status", "entitlement_active", "updated_at")
       VALUES ($1, $2, $3, $4, 1000, $1, $1, 'active', true, now())`,
        `lsp-${run}-K`,
        id.K,
        id.X,
        pkg.P1,
      );
      const rows: Array<[Key, Space, string]> = [
        ['J', 'calls', 'active'],
        ['F', 'calls', 'active'],
        ['I', 'rem', 'removed'],
        ['I', 'inv', 'invited'],
      ];
      for (const [k, s, status] of rows) {
        await prisma.$executeRaw`INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
        VALUES (${randomUUID()}::uuid, ${ws.X}::uuid, ${space[s]}::uuid, ${id[k]}, 'student', ${status}::"CommunityMembershipStatus", now())`;
      }
      await prisma.$executeRaw`INSERT INTO "community_space_reads" ("user_id", "cohort_id", "left_at", "updated_at")
      VALUES (${id.I}, ${space.left}::uuid, now(), now())`;
      await prisma.$executeRaw`INSERT INTO "community_workspace_bans" ("id", "workspace_id", "user_id") VALUES (${randomUUID()}::uuid, ${ws.X}::uuid, ${id.B})`;
      // What lives inside the locked space calls: a chat message and a post, the post in the search index.
      await prisma.$executeRaw`INSERT INTO "community_messages" ("id", "workspace_id", "cohort_id", "scope", "sender_id", "body", "created_at", "updated_at")
      VALUES (${randomUUID()}::uuid, ${ws.X}::uuid, ${space.calls}::uuid, 'cohort', ${id.X}, 'RLS message', now() + interval '1 second', now())`;
      await prisma.$executeRaw`INSERT INTO "community_posts" ("id", "workspace_id", "cohort_id", "author_id", "scope", "updated_at")
      VALUES (${post}::uuid, ${ws.X}::uuid, ${space.calls}::uuid, ${id.X}, 'cohort', now())`;
      await prisma.$executeRaw`INSERT INTO "community_search_entries" ("id", "workspaceId", "cohortId", "kind", "targetId", "authorId", "excerpt", "visibleToRoles")
      VALUES (${`lsp-${run}`}, ${ws.X}::uuid, ${space.calls}::uuid, 'post'::"CommunitySearchKind", ${post}::uuid, ${id.X}::uuid,
              ${`calls ${WORD}`}, ARRAY['coach', 'assistant', 'student'])`;
    });
    afterAll(() => prisma.$disconnect());

    it('a client of X gets a stub for each space she cannot open, with its reason and its place', async () => {
      expect(await lockedOf('I')).toEqual([
        ['calls', 'spring', 'chosen'],
        ['cut', null, 'package P1'],
        ['mixed', null, 'package P5'],
        ['inv', null, 'chosen'],
      ]);
      // The same with ?include_left=1: the space she left does not come back as a stub.
      expect(await lockedOf('I', true)).toEqual(await lockedOf('I'));
    });

    it('every stub has exactly the six keys, a package exactly its id and name, and nothing of the row besides', async () => {
      const { locked = [] } = await list('I');
      expect(locked.length).toBeGreaterThan(0);
      for (const s of locked) {
        expect(Object.keys(s).sort()).toEqual(STUB_KEYS);
        for (const p of s.lock_reason.packages ?? [])
          expect(Object.keys(p).sort()).toEqual(['id', 'name']);
      }
      expect(locked.find((s) => s.id === space.mixed)).toEqual({
        id: space.mixed,
        name: 'RLS mixed',
        kind: 'chat',
        parent_id: null,
        sort_order: 4,
        lock_reason: { kind: 'package', packages: [{ id: pkg.P5, name: 'Package P5' }] },
      });
    });

    it('`cohorts` is unchanged: only what she reads, and a space she reads under a locked section sits at the top level', async () => {
      const { cohorts, locked = [] } = await list('I');
      expect(
        new Map(
          cohorts
            .filter((r) => nameOf(r.id) !== 'unknown')
            .map((r) => [nameOf(r.id), nameOf(r.parent_id)]),
        ),
      ).toEqual(
        new Map([
          ['ann', null],
          ['all', null],
          ['open', null],
          ['spring', null],
        ]),
      );
      const stubs = new Set(locked.map((s) => s.id));
      expect(
        [...cohorts, ...locked].filter((r) => r.parent_id !== null && stubs.has(r.parent_id)),
      ).toEqual([]);
    });

    it('a client who bought P1 reads cut and qa, so they are no stubs; mixed still names only P5', async () => {
      expect(await lockedOf('K')).toEqual([
        ['calls', 'spring', 'chosen'],
        ['mixed', null, 'package P5'],
        ['rem', null, 'chosen'],
        ['inv', null, 'chosen'],
        ['left', null, 'chosen'],
      ]);
      const { cohorts } = await list('K');
      expect(cohorts.find((r) => r.id === space.qa)?.parent_id).toBe(space.cut);
    });

    it("the coach's answer is unchanged: every live space, and no `locked` key", async () => {
      const answer = await list('X');
      expect(Object.keys(answer)).toEqual(['feature_flag_state', 'cohorts']);
      const mine = new Set(answer.cohorts.map((r) => nameOf(r.id)));
      for (const s of ['cut', 'qa', 'calls', 'mixed', 'dead', 'draft', 'rem', 'inv', 'left', 'pub'])
        expect(mine.has(s as Space)).toBe(true);
    });

    it("nothing for a person who is not a member of that coach's community", async () => {
      expect(await lockedOf('B')).toEqual([]); // banned from X's community
      expect(await lockedOf('N')).toEqual([]); // no coach
      // F moved to Y (her row in X's calls stays) and Z is Y's: only Y's space, never one of X's.
      expect(await lockedOf('F')).toEqual([['ycalls', null, 'chosen']]);
      expect(await lockedOf('Z')).toEqual([['ycalls', null, 'chosen']]);
      expect((await lockedOf('I')).some(([s]) => s === 'ycalls')).toBe(false);
    });

    it('a locked space still answers every way in as a space that does not exist', async () => {
      const none = randomUUID();
      const ways = (s: string) => [
        outcome(community.getCohort(user('I'), s)),
        outcome(reads.getRead(user('I'), s)),
        outcome(leaveMute.join(user('I'), s)),
        outcome(members.list(user('I'), s, {} as never)),
      ];
      const missing = await Promise.all(ways(none));
      expect(missing.every((o) => o.startsWith('404'))).toBe(true);
      for (const s of ['calls', 'cut', 'mixed', 'inv'] as const)
        expect(await Promise.all(ways(space[s]))).toEqual(missing);
      // J, a chosen member of calls, gets in: the same calls are not refused for everyone.
      expect(await outcome(community.getCohort(user('J'), space.calls))).toBe('ok');
    });

    it('search, the badge count and the push readers give her nothing of a locked space', async () => {
      const found = async (k: Key) =>
        (await search.search(user(k), ws.X, { q: WORD } as never)).results.map((r) => r.targetId);
      expect(await found('J')).toContain(post); // the post is in the index, and a member of calls finds it
      expect(await found('I')).toEqual([]);
      const was = process.env.FEATURE_COMMUNITY_API;
      process.env.FEATURE_COMMUNITY_API = 'true';
      try {
        expect((await community.getMe(user('J'))).unread.cohort_messages).toBe(1);
        expect((await community.getMe(user('I'))).unread.cohort_messages).toBe(0);
      } finally {
        process.env.FEATURE_COMMUNITY_API = was;
      }
      const readers = await readersNow(db, ws.X, space.calls);
      expect(readers).toContain(id.J);
      expect(readers).not.toContain(id.I);
    });

    it('the Activity feed gives her nothing of a locked space; a member of it gets the reply there', async () => {
      // J starts a thread in calls and X replies in it: a reply row for J. calls is locked for I, so never hers.
      const at = new Date(Date.now() + 2000);
      const root = await prisma.communityMessage.create({
        data: {
          workspace_id: ws.X,
          cohort_id: space.calls,
          scope: 'cohort',
          sender_id: id.J,
          body: 'RLS thread',
          created_at: at,
        },
      });
      await prisma.communityMessage.create({
        data: {
          workspace_id: ws.X,
          cohort_id: space.calls,
          scope: 'cohort',
          sender_id: id.X,
          body: 'RLS reply',
          created_at: new Date(at.getTime() + 1000),
          parent_message_id: root.id,
          parent_message_at: root.created_at,
        },
      });
      const feed = (k: Key) => activity.list(user(k), { limit: '50' });
      expect((await feed('J')).items.map((i) => [i.kind, nameOf(i.space.id)])).toContainEqual([
        'reply',
        'calls',
      ]);
      const stubs = ((await list('I')).locked ?? []).map((s) => s.id);
      expect(stubs).toContain(space.calls);
      const opened = (await activitySpaces(db, id.I, null)).map((s) => s.id);
      expect(opened.filter((s) => stubs.includes(s))).toEqual([]);
      const mine = await feed('I');
      expect(mine.items).toEqual([]);
      expect(mine.unread_count).toBe(0);
    });
  },
);
