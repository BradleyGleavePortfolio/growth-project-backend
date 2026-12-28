// LS-PIN-PUBLIC-BE-1: attack cases on the pinned post behind a public link. A review run, never merged.
import { randomUUID } from 'crypto';
import { Prisma, PrismaClient, type User } from '@prisma/client';
import { executeErasureManifest } from '../../src/account-deletion/account-deletion.manifest';
import type { JwksVerifierService } from '../../src/auth/jwks.service';
import { CommunityActivityService } from '../../src/community/activity/community-activity.service';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityRepository } from '../../src/community/community.repository';
import { CommunityService } from '../../src/community/community.service';
import {
  type CommunityImageStore,
  mintImageKey,
} from '../../src/community/images/community-image-store';
import { CommunityMessagesRepository } from '../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../src/community/messages/community-messages.service';
import { CommunitySpacePinService } from '../../src/community/messages/community-space-pin.service';
import type { CommunityNotificationsService } from '../../src/community/notifications/community-notifications.service';
import type { PlanContextService } from '../../src/community/plan-context/plan-context.service';
import { CommunityPublicPreviewService } from '../../src/community/public-spaces/community-public-preview.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { removeVoiceNoteRows } from '../../src/community/voice/community-voice.repository';
import { DataExportService } from '../../src/data-export/data-export.service';
import type { PrismaService } from '../../src/prisma.service';
import { z } from 'zod';
import { renderSpaceLanding } from '../../src/invite-landing/space-landing.html';
import { CommunityPublicPreviewService as OldPreview } from './ls-old-preview';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('ls-pin-public-be-1-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

type Key = 'C' | 'D' | 'O' | 'V' | 'K' | 'H' | 'X';
type Space = 'chat' | 'ann' | 'pub';
const PEOPLE: Key[] = ['C', 'D', 'O', 'V', 'K', 'H', 'X']; // coaches first: clients reference them
const COACH: Partial<Record<Key, Key>> = { V: 'C', K: 'C', H: 'C', X: 'D' };
const SPACES: Space[] = ['chat', 'ann', 'pub'];
const DENIED = '42501';
const MISSING = { response: { code: 'community.message.not_found' } };
const COACH_ONLY = { status: 403, response: { code: 'community.message.coach_only' } };

(DB_URL ? describe : describe.skip)('LS-PIN-PUBLIC-BE-1 (live)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const db = stub<PrismaService>(prisma);
  // The suite's address allows one connection for a client, so two things at once need a second client.
  const second = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const db2 = stub<PrismaService>(second);
  const access = new CommunityAccessService(db);
  const safety = new CommunitySafetyService(db);
  const repo = new CommunityMessagesRepository(db);
  const pings = jest.fn(async () => undefined);
  const chatOn = (on: PrismaService) =>
    new CommunityMessagesService(
      new CommunityAccessService(on),
      new CommunityMessagesRepository(on),
      stub<CommunityRealtimeService>({ broadcastCommunityEvent: pings }),
      stub<PlanContextService>({}),
      new CommunitySafetyService(on),
      stub<CommunityNotificationsService>({ pushEnabled: () => false }),
      stub<CommunityImageStore>({
        check: async () => ({ result: 'ok', size: 2048 }),
        publish: async () => undefined,
        createSignedDownload: async () => null,
      }),
    );
  const chat = chatOn(db);
  const pins = new CommunitySpacePinService(db, access, safety);
  const spaces = new CommunityService(db, new CommunityRepository(db), safety, access);
  const activity = new CommunityActivityService(db, safety);
  const preview = new CommunityPublicPreviewService(db, stub<JwksVerifierService>({}));

  const ids = <T extends string>(list: readonly T[]) =>
    Object.fromEntries(list.map((k) => [k, randomUUID()])) as Record<T, string>;
  const id = ids(PEOPLE);
  const sub = ids(PEOPLE);
  const space = ids(SPACES);
  const ws = randomUUID();
  const run = randomUUID().slice(0, 8);
  const token = randomUUID().replace(/-/g, '').slice(0, 22);
  const role = (k: Key) =>
    k === 'O' ? 'owner' : k === 'C' || k === 'D' ? 'coach' : ('student' as const);
  const coachOf = (k: Key) => (COACH[k] ? id[COACH[k] as Key] : null);
  const user = (k: Key) => stub<User>({ id: id[k], role: role(k), coach_id: coachOf(k) });

  const say = async (
    k: Key,
    words: string,
    o: { to?: string; at?: Space; key?: string; title?: string; pin?: boolean } = {},
  ) =>
    (
      await chat.send(
        user(k),
        space[o.at ?? 'chat'],
        words,
        undefined,
        o.to,
        undefined,
        undefined,
        o.key ?? null,
        undefined,
        { title: o.title, pin: o.pin },
      )
    ).message;
  const pin = (k: Key, m: string, at: Space = 'chat') => pins.pin(user(k), space[at], m);
  /** The pin as this person reads it, which the first page and the space always say alike. */
  const seen = async (k: Key, at: Space = 'chat') => {
    const page = await chat.list(user(k), space[at], {});
    const whole = await spaces.getCohort(user(k), space[at]);
    expect(whole.pinned).toEqual(page.pinned);
    return whole.pinned;
  };
  const stored = async (at: Space = 'chat') =>
    (
      await prisma.$queryRaw<{ m: string; by: string }[]>`
          SELECT "message_id"::text AS "m", "pinned_by_id" AS "by" FROM "community_space_pins"
          WHERE "cohort_id" = ${space[at]}::uuid`
    ).map((r) => [r.m, r.by]);
  const row = (m: string) =>
    prisma.communityMessage.findFirstOrThrow({
      where: { id: m },
      select: { title: true, body: true, deleted_at: true },
    });
  const as = <T>(
    k: Key,
    query: (tx: Prisma.TransactionClient) => Promise<T>,
    dbRole = 'authenticated',
  ) =>
    prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE ${dbRole}`);
      await tx.$executeRawUnsafe(
        `SELECT set_config('request.jwt.claims', $1, true)`,
        JSON.stringify({ sub: sub[k], role: dbRole }),
      );
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, id[k]);
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', $1, true)`, role(k));
      return query(tx);
    });
  const refusedBy = async (work: Promise<unknown>): Promise<string> =>
    work.then(
      () => 'no error',
      (e: { code?: string; meta?: { code?: string } }) =>
        String(e.code === 'P2010' ? e.meta?.code : e.code),
    );

  beforeAll(async () => {
    for (const k of PEOPLE) {
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
          VALUES (${id[k]}, ${sub[k]}, ${`pins-${id[k]}`}, ${`Pins ${k}`}, ${role(k)}::"Role", ${coachOf(k)})`;
    }
    await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
        VALUES (${ws}::uuid, ${id.C}, 'Pins workspace', ${`pins-${run}`}, now())`;
    for (const [s, kind, policy, visibility] of [
      ['chat', 'chat', 'all', 'members'],
      ['ann', 'announcement', 'coach', 'members'],
      ['pub', 'chat', 'all', 'public'],
    ] as const) {
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "posting_policy", "visibility", "status", "updated_at")
          VALUES (${space[s]}::uuid, ${ws}::uuid, ${`Pins ${s}`}, ${kind}::"CommunitySpaceKind", ${policy}::"CommunityPostingPolicy",
            ${visibility}::"CommunitySpaceVisibility", 'active', now())`;
      for (const k of ['V', 'K', 'H'] as const) {
        await prisma.$executeRaw`INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
            VALUES (${randomUUID()}::uuid, ${ws}::uuid, ${space[s]}::uuid, ${id[k]}, 'student', 'active', now())`;
      }
    }
    await prisma.$executeRaw`INSERT INTO "community_space_invites" ("cohort_id", "token") VALUES (${space.pub}::uuid, ${token})`;
  });
  beforeEach(async () => {
    await prisma.$executeRaw`DELETE FROM "community_space_pins"`;
    pings.mockClear();
  });
  afterAll(() => Promise.all([prisma.$disconnect(), second.$disconnect()]));

  const reader = new CommunityPublicPreviewService(db2, stub<JwksVerifierService>({}));
  const old = new OldPreview(db, stub<JwksVerifierService>({}));
  beforeEach(async () => {
    await prisma.$executeRaw`DELETE FROM "community_messages" WHERE "cohort_id" = ${space.pub}::uuid`;
  });
  const open = async (on: { find(t: string): Promise<unknown> } = preview) => {
    const view = (await on.find(token)) as Awaited<ReturnType<typeof preview.find>>;
    if (!view) throw new Error('the link opens nothing');
    return view;
  };
  const order = async () => (await open()).posts.map((p) => (p.pinned ? `* ${p.text}` : p.text));
  /** A row as the database can hold it, at a time with microseconds. */
  const raw = async (
    words: string | null,
    at: string,
    o: {
      by?: Key;
      in?: Space;
      id?: string;
      to?: { id: string; at: string };
      plan?: string;
      title?: string;
    } = {},
  ) => {
    const m = o.id ?? randomUUID();
    await prisma.$executeRaw`INSERT INTO "community_messages"
          ("id", "created_at", "workspace_id", "cohort_id", "scope", "sender_id", "kind", "title", "body",
           "parent_message_id", "parent_message_at", "plan_context_type", "updated_at")
        VALUES (${m}::uuid, ${at}::timestamptz, ${ws}::uuid, ${space[o.in ?? 'pub']}::uuid, 'cohort', ${id[o.by ?? 'C']}, 'text',
          ${o.title ?? null}, ${words}, ${o.to?.id ?? null}::uuid, ${o.to?.at ?? null}::timestamptz, ${o.plan ?? null}, now())`;
    return m;
  };
  /** A pin row written by hand, past the rule of the pin route. */
  const force = async (m: string, at: string) => {
    await prisma.$executeRaw`DELETE FROM "community_space_pins" WHERE "cohort_id" = ${space.pub}::uuid`;
    await prisma.$executeRaw`INSERT INTO "community_space_pins" ("cohort_id", "message_id", "message_created_at", "pinned_by_id")
        VALUES (${space.pub}::uuid, ${m}::uuid, ${at}::timestamptz, ${id.C})`;
  };
  const many = async (n: number, from = '2027-01-10 08:00:00.000001+00') => {
    await prisma.$executeRaw`INSERT INTO "community_messages" ("id", "created_at", "workspace_id", "cohort_id", "scope", "sender_id", "kind", "body", "updated_at")
        SELECT gen_random_uuid(), ${from}::timestamptz + make_interval(mins => g), ${ws}::uuid, ${space.pub}::uuid, 'cohort', ${id.C}, 'text', 'Post ' || g, now()
        FROM generate_series(1, ${n}::int) g`;
  };
  const last = (n: number, count: number) =>
    Array.from({ length: count }, (_, i) => `Post ${n - i}`);

  it.each([
    '2025-06-30 23:59:59.999999+00',
    '2026-12-31 23:59:59.999999+00',
    '2026-12-31 23:59:59.9995+00',
    '2027-01-01 00:00:00.000001+00',
    '2026-12-28 07:00:00.123999+00',
    '2026-12-28 07:00:00.123500+00',
    '2026-12-28 07:00:00+00',
  ])('A. a post of %s stands first with 25 newer ones, pinned by the route', async (at) => {
    const m = await raw('Top', at, { title: 'Welcome' });
    await many(25);
    await pin('C', m, 'pub');
    expect(await order()).toEqual(['* Top', ...last(25, 19)]);
    expect((await open()).has_older).toBe(true);
  });

  it('B. 25 posts of one moment: the pinned one first, the others by id, each once, none twice', async () => {
    const at = '2027-01-10 08:00:00.5+00';
    const all: string[] = [];
    for (let n = 0; n < 25; n += 1) all.push(await raw(`Same ${n}`, at));
    const sorted = [...all].sort().reverse();
    for (const top of [sorted[0], sorted[19], sorted[20], sorted[21], sorted[24]]) {
      await pin('C', top, 'pub');
      const view = await open();
      expect(view.posts.map((p) => p.id)).toEqual(
        [top, ...sorted.filter((m) => m !== top)].slice(0, 20),
      );
      expect(view.posts.filter((p) => p.pinned).map((p) => p.id)).toEqual([top]);
      expect(view.has_older).toBe(true);
    }
  });

  it('C. a pin row that points at anything else shows nothing of it and tells nothing', async () => {
    const at = '2026-12-20 08:00:00.123456+00';
    const first = await raw('First', '2027-01-05 08:00:00+00');
    const secret = {
      members: await raw('SECRET of the members space', at, { in: 'chat', title: 'SECRET' }),
      member: await raw('SECRET of a member', at, { by: 'K', title: 'SECRET' }),
      reply: await raw('SECRET reply', at, { to: { id: first, at: '2027-01-05 08:00:00+00' } }),
      plan: await raw('SECRET plan talk', at, { plan: 'exercise' }),
      none: randomUUID(),
    };
    const plain = JSON.stringify(await open());
    expect(plain).not.toContain('SECRET');
    for (const m of Object.values(secret)) {
      await force(m, at);
      expect(JSON.stringify(await open())).toBe(plain);
    }
    await prisma.$executeRaw`DELETE FROM "community_messages" WHERE "id" = ${secret.members}::uuid`;
  });

  it('D. the community goes to another coach: the pin of the one before is no pin, and none of that text goes out', async () => {
    const m = await raw('From the coach before', '2026-12-20 08:00:00+00', { title: 'Welcome' });
    await raw('From D', '2026-12-21 08:00:00+00', { by: 'D' });
    await pin('C', m, 'pub');
    await prisma.$executeRaw`UPDATE "community_workspaces" SET "coach_id" = ${id.D} WHERE "id" = ${ws}::uuid`;
    try {
      expect(await order()).toEqual(['From D']);
      expect(JSON.stringify(await open())).not.toMatch(/coach before|Welcome/);
    } finally {
      await prisma.$executeRaw`UPDATE "community_workspaces" SET "coach_id" = ${id.C} WHERE "id" = ${ws}::uuid`;
    }
  });

  it('E. taken away by the report queue: the pin goes and the next one stands there without a hole', async () => {
    const m = await raw('Top', '2026-12-20 08:00:00.999999+00');
    await many(21);
    await pin('C', m, 'pub');
    expect(await order()).toEqual(['* Top', ...last(21, 19)]);
    const found = await repo.findById(m);
    if (!found) throw new Error('no message');
    await prisma.$transaction((tx) => repo.removeByCoach(found, id.O, tx, false));
    expect(await stored('pub')).toEqual([]);
    expect(await order()).toEqual(last(21, 20));
    expect((await open()).has_older).toBe(true);
  });

  it('F. reads while the coach pins, unpins, posts and deletes: one pin at most, always first, nothing twice', async () => {
    await many(22);
    const pool = (
      await prisma.communityMessage.findMany({
        where: { cohort_id: space.pub },
        select: { id: true },
      })
    ).map((r) => r.id);
    let over = false;
    const writes = (async () => {
      for (let n = 0; n < 60; n += 1) {
        if (n % 4 === 0) pool.push((await say('C', `New ${n}`, { at: 'pub', pin: true })).id);
        else if (n % 4 === 1) await pin('C', pool[(n * 7) % pool.length], 'pub');
        else if (n % 4 === 2) {
          const [gone] = pool.splice((n * 5) % pool.length, 1);
          await chat.remove(user('C'), gone);
        } else await pins.unpin(user('C'), space.pub);
      }
    })().finally(() => (over = true));
    let reads = 0;
    let pinnedReads = 0;
    while (!over) {
      const { posts } = await open(reader);
      reads += 1;
      expect(new Set(posts.map((p) => p.id)).size).toBe(posts.length);
      expect(posts.length).toBe(20);
      const at = posts.findIndex((p) => p.pinned);
      if (at >= 0) pinnedReads += 1;
      expect(at).toBeLessThanOrEqual(0);
      expect(posts.filter((p) => p.pinned).length).toBeLessThanOrEqual(1);
      const rest = posts.slice(at + 1).map((p) => p.created_at);
      expect(rest).toEqual([...rest].sort().reverse());
    }
    await writes;
    expect(reads).toBeGreaterThan(10);
    expect(pinnedReads).toBeGreaterThan(0);
  }, 120_000);

  // The phone's own schema (publicSpacesApi.ts, the same in build 11 and on main), made strict here.
  const Phone = z.strictObject({
    space: z.strictObject({
      name: z.string(),
      description: z.string().nullable(),
      member_count: z.number().int().nonnegative(),
    }),
    coach: z.strictObject({
      first_name: z.string(),
      business_name: z.string().nullable(),
      role_line: z.string().nullable(),
      photo_url: z.string().nullable(),
      initial: z.string(),
    }),
    posts: z.array(
      z.strictObject({
        id: z.string(),
        title: z.string().nullable(),
        text: z.string(),
        created_at: z.string(),
        pinned: z.boolean(),
        reply_count: z.number().int().nonnegative(),
        reactions: z.record(z.string(), z.number().int().nonnegative()),
      }),
    ),
    has_older: z.boolean(),
    viewer: z.null(),
  });

  it('G. an old server beside the new one: the same without a pin; with one the same posts in another order', async () => {
    await many(12);
    expect(await open()).toEqual(await open(old));
    const oldest = await prisma.communityMessage.findFirstOrThrow({
      where: { cohort_id: space.pub },
      orderBy: { created_at: 'asc' },
    });
    await say('K', 'Me too', { at: 'pub', to: oldest.id });
    await pin('C', oldest.id, 'pub');
    const [now, before] = [await open(), await open(old)];
    Phone.parse(now);
    Phone.parse(before);
    expect(before.posts[11]).toEqual(now.posts[0]);
    expect(now.posts[0]).toMatchObject({ pinned: true, reply_count: 1 });
    expect(now.posts.slice(1)).toEqual(before.posts.slice(0, 11));
    expect({ ...now, posts: [] }).toEqual({ ...before, posts: [] });
    await many(30, '2027-02-10 08:00:00+00');
    const [late, lateOld] = [await open(), await open(old)];
    Phone.parse(late);
    expect(late.posts.slice(1)).toEqual(lateOld.posts.slice(0, 19));
    expect(late.has_older).toBe(lateOld.has_older);
  });

  it('H. the only post is the pinned one; a pinned row without words; markup in it stays text on the page', async () => {
    const m = await raw(null, '2026-12-20 08:00:00+00', {
      title: `<img src=x onerror=1> "R&D" $& $1 {n}`,
    });
    await pin('C', m, 'pub');
    const view = await open();
    Phone.parse(view);
    expect(view).toMatchObject({ has_older: false, posts: [{ id: m, text: '', pinned: true }] });
    const page = renderSpaceLanding(view, {
      token,
      app_store_url: 'https://a.example',
      play_store_url: 'https://p.example',
      android_package: 'x.y',
      platform: 'ios',
      nonce: 'n',
    });
    expect(page).not.toContain('<img src=x');
    expect(page).toContain('$&amp; $1 {n}');
    expect(page.match(/Pinned/g)).toHaveLength(1);
  });

  it('I. the read of the pinned post touches one partition, by an index, in a space of 40,000 posts', async () => {
    const m = await raw('Top', '2026-12-20 08:00:00.123456+00');
    await many(40_000, '2026-12-21 08:00:00+00');
    await pin('C', m, 'pub');
    await prisma.$executeRawUnsafe('ANALYZE "community_messages"');
    const plan = JSON.stringify(
      await prisma.$queryRaw`EXPLAIN (FORMAT JSON) SELECT "id" FROM "community_messages"
          WHERE "cohort_id" = ${space.pub}::uuid AND "scope" = 'cohort' AND "sender_id" = ${id.C} AND "parent_message_id" IS NULL
            AND "plan_context_type" IS NULL AND "kind" = 'text' AND "deleted_at" IS NULL AND "visibility" = 'active'
            AND "id" = ${m}::uuid AND "created_at" >= '2026-12-20 08:00:00.123+00' AND "created_at" < '2026-12-20 08:00:00.124+00' LIMIT 1`,
    );
    const tables = [...new Set(plan.match(/community_messages_(\d{4}_\d\d|default)"/g))];
    expect(tables).toHaveLength(1);
    expect(plan).toContain('Index');
    expect(plan).not.toContain('Seq Scan');
    const time = async (on: { find(t: string): Promise<unknown> }) => {
      const all: number[] = [];
      for (let n = 0; n < 15; n += 1) {
        const t = performance.now();
        await open(on);
        all.push(performance.now() - t);
      }
      return all.sort((a, b) => a - b)[7];
    };
    const [was, is] = [await time(old), await time(preview)];
    expect(is).toBeLessThan(was * 2 + 20);
    expect((await order())[0]).toBe('* Top');
  }, 180_000);
});
