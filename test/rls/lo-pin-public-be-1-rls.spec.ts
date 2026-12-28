// Review seat LO-PIN-PUBLIC-BE-1: attacks on the outcome, live. Throwaway, never merged.
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type { JwksVerifierService } from '../../src/auth/jwks.service';
import { CommunityPublicPreviewService } from '../../src/community/public-spaces/community-public-preview.service';
import { CommunityPublicPreviewService as MainPreview } from '../../src/community/public-spaces/zz-main-preview.service';
import { SpaceLandingController } from '../../src/invite-landing/space-landing.controller';
import type { LoginThrottleResetService } from '../../src/throttler/login-throttle-reset.service';
import type { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();

// The phone's own schema (src/api/publicSpacesApi.ts, the same file at build 11 and on phone main), made strict.
const Phone = z
  .object({
    space: z.object({ name: z.string(), description: z.string().nullable(), member_count: z.number().int().nonnegative() }).strict(),
    coach: z.object({ first_name: z.string(), business_name: z.string().nullable(), role_line: z.string().nullable(), photo_url: z.string().nullable(), initial: z.string() }).strict(),
    posts: z.array(
      z.object({
        id: z.string(), title: z.string().nullable(), text: z.string(), created_at: z.string(), pinned: z.boolean(),
        reply_count: z.number().int().nonnegative(), reactions: z.record(z.string(), z.number().int().nonnegative()),
      }).strict(),
    ),
    has_older: z.boolean(),
    viewer: z.object({ is_member: z.boolean(), is_coach: z.boolean(), first_name: z.string() }).nullable(),
  })
  .strict();

(DB_URL ? describe : describe.skip)('LO-PIN-PUBLIC-BE-1 (live)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const second = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const svc = new CommunityPublicPreviewService(stub<PrismaService>(prisma), stub<JwksVerifierService>({}));
  const main = new MainPreview(stub<PrismaService>(prisma), stub<JwksVerifierService>({}));
  const ids = { C: randomUUID(), D: randomUUID(), K: randomUUID(), H: randomUUID() };
  const ws = randomUUID();
  const wsD = randomUUID();
  const pub = randomUUID();
  const inner = randomUUID();
  const theirs = randomUUID();
  const run = randomUUID().slice(0, 8);
  const token = randomUUID().replace(/-/g, '').slice(0, 22);

  /** A row with a time to the microsecond, as the database's own now() writes it. */
  const put = async (
    words: string,
    at: string,
    o: Partial<{ by: string; cohort: string; w: string; title: string; parent: string; parentAt: string; ctx: boolean; scope: string }> = {},
  ) => {
    const id = randomUUID();
    await prisma.$executeRawUnsafe(
      `INSERT INTO "community_messages" ("id","workspace_id","cohort_id","scope","sender_id","body","title","created_at","updated_at","parent_message_id","parent_message_at","plan_context_type","plan_context_id")
       VALUES ($1::uuid,$2::uuid,$3::uuid,'cohort',$4,$5,$6,$7::text::timestamptz,now(),$8::uuid,$9::text::timestamptz,$10,$11::uuid)`,
      id, o.w ?? ws, o.cohort ?? pub, o.by ?? ids.C, words, o.title ?? null, at, o.parent ?? null, o.parentAt ?? null,
      o.ctx ? 'community_challenge_optin' : null, o.ctx ? randomUUID() : null,
    );
    return id;
  };
  const pinRow = (m: string, cohort = pub, on: PrismaClient = prisma) =>
    on.$executeRaw`INSERT INTO "community_space_pins" ("cohort_id","message_id","message_created_at","pinned_by_id")
      SELECT ${cohort}::uuid, m."id", m."created_at", ${ids.C} FROM "community_messages" m WHERE m."id" = ${m}::uuid
      ON CONFLICT ("cohort_id") DO UPDATE SET "message_id" = EXCLUDED."message_id", "message_created_at" = EXCLUDED."message_created_at"`;
  const view = async () => {
    const v = await svc.find(token);
    if (!v) throw new Error('opens nothing');
    Phone.parse(JSON.parse(JSON.stringify(v)));
    return v;
  };
  const marks = async () => (await view()).posts.map((p) => (p.pinned ? `*${p.text}` : p.text));

  beforeAll(async () => {
    for (const [k, role, coach] of [['C', 'coach', null], ['D', 'coach', null], ['K', 'student', ids.C], ['H', 'student', ids.C]] as const)
      await prisma.$executeRaw`INSERT INTO "User" ("id","supabase_id","email","name","role","coach_id")
        VALUES (${ids[k]}, ${randomUUID()}, ${`lo1480-${ids[k]}`}, ${`Lo ${k}`}, ${role}::"Role", ${coach})`;
    for (const [w, c] of [[ws, ids.C], [wsD, ids.D]] as const)
      await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id","coach_id","name","slug","updated_at") VALUES (${w}::uuid, ${c}, 'W', ${`lo-${w}`}, now())`;
    for (const [s, w, vis] of [[pub, ws, 'public'], [inner, ws, 'members'], [theirs, wsD, 'members']] as const)
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id","workspace_id","name","kind","posting_policy","visibility","status","updated_at")
        VALUES (${s}::uuid, ${w}::uuid, ${`S ${run} ${vis}`}, 'chat', 'all', ${vis}::"CommunitySpaceVisibility", 'active', now())`;
    for (const k of ['K', 'H'] as const)
      await prisma.$executeRaw`INSERT INTO "community_memberships" ("id","workspace_id","cohort_id","user_id","role","status","updated_at")
        VALUES (${randomUUID()}::uuid, ${ws}::uuid, ${pub}::uuid, ${ids[k]}, 'student', 'active', now())`;
    await prisma.$executeRaw`INSERT INTO "community_space_invites" ("cohort_id","token") VALUES (${pub}::uuid, ${token})`;
  });
  beforeEach(async () => {
    await prisma.$executeRaw`DELETE FROM "community_space_pins" WHERE "cohort_id" IN (${pub}::uuid, ${inner}::uuid)`;
    await prisma.$executeRaw`DELETE FROM "community_messages" WHERE "workspace_id" IN (${ws}::uuid, ${wsD}::uuid)`;
  });
  afterAll(() => Promise.all([prisma.$disconnect(), second.$disconnect()]));

  it.each(['.000001', '.123000', '.123499', '.123500', '.123501', '.123999', '.999500', '.999999'])(
    'a pinned post whose time ends in %s is found, first, once',
    async (us) => {
      const top = await put('Top', `2026-12-20T10:00:00${us}Z`, { title: 'Welcome' });
      for (let n = 1; n <= 22; n += 1) await put(`R${n}`, `2026-12-21T10:00:${String(n).padStart(2, '0')}.5Z`);
      await pinRow(top);
      expect(await marks()).toEqual(['*Top', ...Array.from({ length: 19 }, (_, i) => `R${22 - i}`)]);
    },
  );

  it('a pin row that points at anything but a live text post of the coach in this very space shows nothing and tells nothing', async () => {
    const a = await put('A', '2026-12-20T10:00:00.1Z');
    await put('B', '2026-12-20T10:00:01.1Z');
    const plain = await view();
    expect(plain.posts.map((p) => p.text)).toEqual(['B', 'A']);
    const wrong = {
      'another space of the coach, members only': await put('SECRET inner', '2026-12-19T10:00:00Z', { cohort: inner }),
      'another community': await put('SECRET other', '2026-12-19T10:00:00Z', { cohort: theirs, w: wsD, by: ids.D }),
      'a reply of the coach': await put('SECRET reply', '2026-12-20T11:00:00Z', { parent: a, parentAt: '2026-12-20T10:00:00.1Z' }),
      'a challenge message': await put('SECRET ctx', '2026-12-19T10:00:00Z', { ctx: true }),
      'a member': await put('SECRET member', '2026-12-19T10:00:00Z', { by: ids.K }),
    };
    const before = JSON.stringify(await view());
    for (const [what, m] of Object.entries(wrong)) {
      await pinRow(m);
      const after = JSON.stringify(await view());
      expect({ what, same: after === before, leak: after.includes('SECRET') || after.includes(m) }).toEqual({ what, same: true, leak: false });
    }
  });

  it('an old post in the default partition, 30 newer: first, with its replies and reactions as counts by the one rule', async () => {
    const when = '2025-03-04T05:06:07.891234Z';
    const top = await put('Old and pinned', when, { title: 'Welcome' });
    await pinRow(top);
    for (let n = 1; n <= 30; n += 1) await put(`R${n}`, `2026-12-21T10:00:${String(n).padStart(2, '0')}Z`);
    await put('yes', '2025-03-05T05:06:07Z', { by: ids.K, parent: top, parentAt: when });
    await put('banned', '2026-12-22T05:06:07Z', { by: ids.H, parent: top, parentAt: when });
    for (const k of ['K', 'H'] as const)
      await prisma.communityResponse.create({ data: { workspace_id: ws, target_type: 'message', target_id: top, user_id: ids[k], response_kind: '💪' } });
    await prisma.communityWorkspaceBan.create({ data: { workspace_id: ws, user_id: ids.H, banned_by_id: ids.C } });
    try {
      const v = await view();
      expect(v.posts[0]).toMatchObject({ id: top, title: 'Welcome', pinned: true, reply_count: 1, reactions: { '💪': 1 }, created_at: '2025-03-04T05:06:07.891Z' });
      expect(v.posts).toHaveLength(20);
      expect(new Set(v.posts.map((p) => p.id)).size).toBe(20);
      expect(v.has_older).toBe(true);
      expect(v.posts.slice(1).map((p) => p.text)).toEqual(Array.from({ length: 19 }, (_, i) => `R${30 - i}`));
    } finally {
      await prisma.communityWorkspaceBan.deleteMany({ where: { workspace_id: ws } });
    }
  });

  it('beside main: nothing pinned is the same answer; with a pin the rest keeps every value and only the place moves', async () => {
    const all: string[] = [];
    for (let n = 1; n <= 12; n += 1) all.push(await put(`R${n}`, `2026-12-21T10:00:${String(n).padStart(2, '0')}Z`, { title: n % 3 ? undefined : `T${n}` }));
    expect(await view()).toEqual(await main.find(token));
    for (const m of [all[0], all[5], all[11]]) {
      await pinRow(m);
      const now = await view();
      const was = await main.find(token);
      const sort = (v: typeof now) => ({ ...v, posts: [...v.posts].sort((x, y) => (x.id < y.id ? -1 : 1)) });
      expect(sort(now)).toEqual(sort(was as typeof now));
      expect(now.posts[0].id).toBe(m);
    }
  });

  it('25 posts of one moment, one of them pinned: first, once, 20 in all', async () => {
    const same = [];
    for (let n = 1; n <= 25; n += 1) same.push(await put(`R${n}`, '2026-12-21T10:00:00.5Z'));
    for (const m of [same[0], same[12], same[24]]) {
      await pinRow(m);
      const v = await view();
      expect([v.posts[0].id, v.posts.length, new Set(v.posts.map((p) => p.id)).size, v.posts.filter((p) => p.pinned).length, v.has_older]).toEqual([m, 20, 20, 1, true]);
    }
  });

  it('two pins can not be, and the pin moves while people read: every answer holds together', async () => {
    const a = await put('A', '2026-12-20T10:00:00.1Z');
    const b = await put('B', '2026-12-20T10:00:01.1Z');
    for (let n = 1; n <= 25; n += 1) await put(`R${n}`, `2026-12-21T10:00:${String(n).padStart(2, '0')}Z`);
    await pinRow(a);
    await expect(
      prisma.$executeRaw`INSERT INTO "community_space_pins" ("cohort_id","message_id","message_created_at","pinned_by_id")
        SELECT ${pub}::uuid, m."id", m."created_at", ${ids.C} FROM "community_messages" m WHERE m."id" = ${b}::uuid`,
    ).rejects.toThrow();
    let on = true;
    const mover = (async () => {
      for (let i = 0; on; i += 1) {
        if (i % 3 === 2) await second.$executeRaw`DELETE FROM "community_space_pins" WHERE "cohort_id" = ${pub}::uuid`;
        else await pinRow(i % 3 ? a : b, pub, second);
      }
      return true;
    })();
    const seen = new Set<string>();
    for (let i = 0; i < 80; i += 1) {
      const v = await view();
      const pinned = v.posts.filter((p) => p.pinned);
      seen.add(v.posts[0].text);
      expect(v.posts).toHaveLength(20);
      expect(new Set(v.posts.map((p) => p.id)).size).toBe(20);
      expect(pinned.length).toBeLessThanOrEqual(1);
      if (pinned.length) expect(v.posts[0].pinned).toBe(true);
      expect(v.has_older).toBe(true);
    }
    on = false;
    await mover;
    expect(seen.size).toBeGreaterThan(1);
    expect([...seen].every((t) => ['A', 'B', 'R25'].includes(t))).toBe(true);
  });

  it('the community gets another coach: the pin of the coach before is no pin, and none of that coach\'s posts stands there', async () => {
    const m = await put('From C', '2026-12-20T10:00:00.1Z');
    await pinRow(m);
    expect(await marks()).toEqual(['*From C']);
    await prisma.$executeRaw`UPDATE "community_workspaces" SET "coach_id" = ${ids.K} WHERE "id" = ${ws}::uuid`;
    try {
      expect(await marks()).toEqual([]);
    } finally {
      await prisma.$executeRaw`UPDATE "community_workspaces" SET "coach_id" = ${ids.C} WHERE "id" = ${ws}::uuid`;
    }
  });

  it('the web page from the same rows: one post, the pinned one, "Pinned" once; taken down, the newest without the word', async () => {
    process.env.FEATURE_COMMUNITY_API = 'true';
    const web = new SpaceLandingController(svc, stub<LoginThrottleResetService>({ guardInviteCodeLookup: async (_ip: unknown, find: () => Promise<unknown>) => find() }));
    const page = async () => {
      let body = '';
      const res = { status: () => res, setHeader: () => undefined, send: (b: string) => ((body = b), res) };
      await web.page(token, stub<Parameters<SpaceLandingController['page']>[1]>(res), 'iPhone');
      return body;
    };
    const top = await put('Do it <b>now</b> & "tell"', '2026-12-20T10:00:00.123999Z', { title: 'Hi <i>all</i>' });
    for (let n = 1; n <= 24; n += 1) await put(`Routine ${n}.`, `2026-12-21T10:00:${String(n).padStart(2, '0')}Z`);
    await pinRow(top);
    const html = await page();
    expect(html.match(/<article/g)).toHaveLength(1);
    expect(html.match(/Pinned/g)).toHaveLength(1);
    expect(html).toContain('Hi &lt;i&gt;all&lt;/i&gt;');
    expect(html).not.toContain('Routine');
    await prisma.$executeRaw`UPDATE "community_messages" SET "deleted_at" = now(), "visibility" = 'hidden' WHERE "id" = ${top}::uuid`;
    expect(await prisma.communitySpacePin.count({ where: { cohort_id: pub } })).toBe(0);
    const after = await page();
    expect(after).toContain('Routine 24.');
    expect(after).not.toContain('Pinned');
    expect(after).not.toContain('Do it');
  });
});
