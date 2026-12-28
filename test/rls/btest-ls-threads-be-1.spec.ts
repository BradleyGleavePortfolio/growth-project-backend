// @ts-nocheck
// LS-THREADS-BE-1: attacks on growth-project-backend#1475. Never merged.
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { Prisma, PrismaClient } from '@prisma/client';
import { CommunityActivityService } from '../../src/community/activity/community-activity.service';
import { CommunityActivityService as OldActivityService } from './ls-old-activity';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityLeaveMuteService } from '../../src/community/leave-mute/community-leave-mute.service';
import { CommunityMessagesRepository } from '../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../src/community/messages/community-messages.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { CommunitySpaceReadsService, spaceUnreadCounts } from '../../src/community/space-reads/community-space-reads.service';
import { CommunityThreadsService } from '../../src/community/threads/community-threads.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no database');
const say = (...a) => process.stderr.write(`LSOUT ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`);

jest.setTimeout(600_000);
(DB_URL ? describe : describe.skip)('LS-THREADS-BE-1', () => {
  const statements = [];
  // Ten connections, so that what runs at once really runs at once; one connection for the counting case, as the runner gives.
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=10') } } });
  const single = new PrismaClient({ datasources: { db: { url: DB_URL } }, log: [{ emit: 'event', level: 'query' }] });
  let keep = false;
  single.$on('query', (e) => void (keep && statements.push(e.query)));
  const db = prisma;
  const access = new CommunityAccessService(db);
  const safety = new CommunitySafetyService(db);
  const repo = new CommunityMessagesRepository(db);
  const realtime = { broadcastCommunityEvent: async () => undefined, onSpaceMessageStored: () => undefined };
  const chat = new CommunityMessagesService(access, repo, realtime, {}, safety, { pushEnabled: () => false }, {
    check: async () => ({ result: 'ok', size: 2048 }), publish: async () => undefined, createSignedDownload: async () => null });
  const threadsOn = (d) => new CommunityThreadsService(d, access, safety, chat, repo);
  const threads = threadsOn(db);
  const s1 = new CommunitySafetyService(single);
  const r1 = new CommunityMessagesRepository(single);
  const counted = new CommunityThreadsService(single, new CommunityAccessService(single), s1, chat, r1);
  const activity = new CommunityActivityService(db, safety);
  const old = new OldActivityService(db, safety);
  const reads = new CommunitySpaceReadsService(db, access, safety);
  const quiet = new CommunityLeaveMuteService(db, access, safety, realtime);

  const ws = randomUUID();
  const run = randomUUID().slice(0, 8);
  const COACH = randomUUID();
  const OTHER = randomUUID();
  const P = Array.from({ length: 45 }, () => randomUUID());
  const S = { one: randomUUID(), two: randomUUID(), big: randomUUID(), pub: randomUUID() };
  const roleOf = (u) => (u === COACH || u === OTHER ? 'coach' : 'student');
  const user = (u) => ({ id: u, role: roleOf(u), coach_id: roleOf(u) === 'coach' ? null : COACH });

  beforeAll(async () => {
    process.env.FEATURE_COMMUNITY_MENTIONS = 'true';
    for (const [u, c] of [[COACH, null], [OTHER, null], ...P.map((p) => [p, COACH])])
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${u}, ${randomUUID()}, ${`ls-${u}`}, ${`Name ${u.slice(0, 4)}`}, ${roleOf(u)}::"Role", ${c})`;
    await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
      VALUES (${ws}::uuid, ${COACH}, 'LS', ${`ls-${run}`}, now())`;
    for (const [k, s] of Object.entries(S)) {
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "visibility", "status", "updated_at")
        VALUES (${s}::uuid, ${ws}::uuid, ${`LS ${k}`}, ${k === 'pub' ? 'public' : 'members'}::"CommunitySpaceVisibility", 'active', now())`;
      if (k !== 'pub')
        for (const p of P)
          await prisma.$executeRaw`INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
            VALUES (${randomUUID()}::uuid, ${ws}::uuid, ${s}::uuid, ${p}, 'student', 'active', now())`;
    }
  });
  const wipe = async () => {
    await prisma.$executeRaw`DELETE FROM "community_message_mentions"`;
    await prisma.$executeRaw`DELETE FROM "community_messages" WHERE "workspace_id" = ${ws}::uuid`;
    for (const t of ['community_thread_reads', 'community_thread_prefs', 'community_space_reads', 'community_activity_reads', 'UserBlock', 'community_workspace_bans'])
      await prisma.$executeRawUnsafe(`DELETE FROM "${t}"`);
    await prisma.user.updateMany({ where: { id: { in: P } }, data: { coach_id: COACH } });
  };
  beforeEach(wipe);
  afterAll(async () => { await prisma.$disconnect(); await single.$disconnect(); });

  let clock = Date.now() - 6 * 3600_000;
  const put = async (u, body, o = {}) => {
    const root = o.to ? await prisma.communityMessage.findFirstOrThrow({ where: { id: o.to } }) : null;
    const m = await prisma.communityMessage.create({
      data: {
        workspace_id: ws, cohort_id: root?.cohort_id ?? o.at ?? S.one, scope: 'cohort', sender_id: u, body,
        created_at: o.when ?? new Date((clock += 1000)),
        ...(root ? { parent_message_id: root.id, parent_message_at: root.created_at } : {}),
        ...(o.alone ? { in_space: false } : {}),
        ...(o.deleted ? { deleted_at: new Date() } : {}),
        ...(o.removed ? { deleted_at: new Date(), removed_by_user_id: COACH } : {}),
      },
    });
    return m.id;
  };
  const mark = (u, t, m) => threads.markRead(user(u), t, { message_id: m });
  const row = async (u, t) => (await threads.list(user(u), {})).threads.find((x) => x.thread_message_id === t);

  it('A1 an old thread of 60 replies, all read in the space: the first page read on the thread page brings nothing back', async () => {
    const [kim, maya] = P;
    const ask = await put(kim, 'The weekly thread');
    let last;
    for (let i = 0; i < 60; i++) last = await put(P[1 + (i % 40)], `reply ${i}`, { to: ask });
    await reads.markRead(user(kim), S.one, last);
    const before = await threads.list(user(kim), {});
    const page = await threads.page(user(kim), ask, {});
    const answer = await mark(kim, ask, page.replies[page.replies.length - 1].id);
    const after = await threads.list(user(kim), {});
    say('A1', { before: [before.new_threads, before.threads[0].new_count], rows: page.replies.length, after: [after.new_threads, after.threads[0].new_count], answer,
      activity: (await activity.list(user(kim), {})).unread_count, space: (await spaceUnreadCounts(db, kim, [S.one])).get(S.one) });
    expect([before.new_threads, before.threads[0].new_count]).toEqual([0, 0]);
    expect([after.new_threads, after.threads[0].new_count]).toEqual([0, 0]);
  });

  it('A2 the smallest form: two replies read in the space, the first of them marked in the thread', async () => {
    const ask = await put(P[0], 'Q');
    const one = await put(P[1], '1', { to: ask });
    const two = await put(P[2], '2', { to: ask });
    await reads.markRead(user(P[0]), S.one, two);
    expect((await row(P[0], ask)).new_count).toBe(0);
    await mark(P[0], ask, one);
    expect((await row(P[0], ask)).new_count).toBe(0);
  });

  it('A3 removed by the coach, back by a link: the replies of the time away are as read as in the space', async () => {
    const kim = P[0];
    await prisma.$executeRaw`INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
      VALUES (${randomUUID()}::uuid, ${ws}::uuid, ${S.pub}::uuid, ${kim}, 'student', 'active', now()) ON CONFLICT DO NOTHING`;
    const ask = await put(kim, 'Before', { at: S.pub });
    const first = await put(COACH, 'yes', { to: ask });
    await reads.markRead(user(kim), S.pub, first);
    await mark(kim, ask, first);
    await prisma.$executeRaw`UPDATE "community_memberships" SET "status" = 'removed', "removed_at" = now() WHERE "cohort_id" = ${S.pub}::uuid AND "user_id" = ${kim}`;
    await put(COACH, 'while away', { to: ask });
    await put(COACH, 'again', { to: ask });
    await prisma.$executeRaw`UPDATE "community_memberships" SET "status" = 'active', "removed_at" = NULL, "joined_at" = now() WHERE "cohort_id" = ${S.pub}::uuid AND "user_id" = ${kim}`;
    await quiet.join(user(kim), S.pub); // what acceptInvite runs after the row
    const n = { space: (await spaceUnreadCounts(db, kim, [S.pub])).get(S.pub), thread: (await row(kim, ask)).new_count };
    say('A3', n);
    expect(n).toEqual({ space: 0, thread: 0 });
  });

  it('A4 the newest row is a reply the coach removed: what the line answers', async () => {
    const ask = await put(P[0], 'Q');
    const one = await put(P[1], '1', { to: ask });
    const gone = await put(P[2], '2', { to: ask, removed: true });
    const page = await threads.page(user(P[0]), ask, {});
    expect(page.replies.map((r) => r.id)).toEqual([one, gone]);
    const thread = await mark(P[0], ask, gone).then(() => 200, (e) => e.status);
    const spaceLine = await reads.markRead(user(P[0]), S.one, gone).then(() => 200, (e) => e.status);
    say('A4', { thread, spaceLine, new_count: (await row(P[0], ask)).new_count });
    expect(thread).toBe(spaceLine);
  });

  it('A5 a page whose replies are all by a blocked person: empty, and the walk goes on', async () => {
    const ask = await put(P[0], 'Q');
    for (let i = 0; i < 3; i++) await put(P[1], `x${i}`, { to: ask });
    const seen = await put(P[2], 'seen', { to: ask });
    await prisma.userBlock.create({ data: { blocker_id: P[0], blocked_id: P[1] } });
    const got = [];
    let after = null;
    let n = 0;
    do {
      const p = await threads.page(user(P[0]), ask, { limit: '2', ...(after ? { after } : {}) });
      got.push(p.replies.map((r) => r.id));
      after = p.next_after;
      expect(p.reply_count).toBe(1);
    } while (after && ++n < 9);
    expect(got.flat()).toEqual([seen]);
  });

  it('A6 many marks at once end at the newest; many sends at once with one key and two boxes write one row', async () => {
    const ask = await put(P[0], 'Q');
    const ids = [];
    for (let i = 0; i < 12; i++) ids.push(await put(P[1], `r${i}`, { to: ask }));
    for (let round = 0; round < 5; round++) {
      await prisma.$executeRaw`DELETE FROM "community_thread_reads"`;
      await Promise.all([...ids].sort(() => Math.random() - 0.5).map((m) => mark(P[0], ask, m)));
      expect((await row(P[0], ask)).new_count).toBe(0);
      expect(await prisma.communityThreadRead.count()).toBe(1);
    }
    for (let round = 0; round < 5; round++) {
      const key = randomUUID();
      const res = await Promise.all([true, false, undefined, false, true, false].map((also) =>
        chat.send(user(P[1]), S.one, `once ${round}`, undefined, ask, undefined, undefined, key, undefined, { also_to_space: also }).then((r) => [200, also, r.message.id, r.message.also_to_space], (e) => [e.status, also])));
      const rows = await prisma.communityMessage.findMany({ where: { body: `once ${round}` } });
      expect(rows).toHaveLength(1);
      for (const [st, also, mid, box] of res) {
        const same = (also === false) === (rows[0].in_space === false);
        expect(st).toBe(same ? 200 : 409);
        if (same) expect([mid, box]).toEqual([rows[0].id, rows[0].in_space ? undefined : false]);
      }
    }
  });

  it('A7 odd input: 400, or a right answer, never a 500', async () => {
    const ask = await put(P[0], 'Q');
    const r = await put(P[1], '1', { to: ask });
    const st = (w) => w.then(() => 200, (e) => e.status ?? `threw ${e.message?.slice(0, 60)}`);
    const u = user(P[0]);
    const zero = '00000000-0000-0000-0000-000000000000';
    const out = {
      hugeCursor: await st(threads.list(u, { before: `99999999999999999:${zero}` })),
      zeroCursor: await st(threads.list(u, { before: `0:${zero}` })),
      upperId: await st(threads.list(u, { before: `99999999999999999:${zero.toUpperCase()}` })),
      longCursor: await st(threads.list(u, { before: `999999999999999999:${zero}` })),
      arrayBefore: await st(threads.list(u, { before: ['a', 'b'] })),
      limitWord: await st(threads.list(u, { limit: 'NaN' })),
      limitEmpty: await st(threads.list(u, { limit: '' })),
      limitFraction: await st(threads.list(u, { limit: '1.5' })),
      wsArray: await st(threads.list(u, { workspace_id: [ws, ws] })),
      otherWs: await st(threads.list(u, { workspace_id: randomUUID() })),
      pageHuge: await st(threads.page(u, ask, { after: `99999999999999999:${zero}` })),
      bodyNull: await st(threads.markRead(u, ask, null)),
      bodyArray: await st(threads.markRead(u, ask, [])),
      bodyIdUpper: await st(threads.markRead(u, ask, { message_id: r.toUpperCase() })),
      nulInId: await st(threads.markRead(u, ask, { message_id: `${r}\u0000` })),
      dmLike: await st(threads.page(user(OTHER), ask, {})),
      emoji: 0,
    };
    const e = await put(P[0], '👩‍👩‍👧‍👦'.repeat(300));
    await put(P[1], 'x', { to: e });
    out.emoji = Array.from((await row(P[0], e)).excerpt).length;
    say('A7', out);
    for (const v of Object.values(out)) expect(String(v)).not.toMatch(/threw/);
  });

  // ── random data against an oracle in plain code, and the old Activity ─────────────────────────────────────────
  const seeded = (a) => () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  it.each([11, 22, 33])('B random data %d: Activity as before; the list and the pages as plain code counts them', async (seed) => {
    const rnd = seeded(seed);
    const pick = (a) => a[Math.floor(rnd() * a.length)];
    const people = [COACH, ...P.slice(0, 11)];
    const banned = P[8];
    const away = P[9];
    await prisma.communityWorkspaceBan.create({ data: { workspace_id: ws, user_id: banned, banned_by_id: COACH } });
    const blocks = [[P[0], P[1]], [P[2], P[0]], [P[3], P[4]], [COACH, P[5]]];
    for (const [a, b] of blocks) await prisma.userBlock.create({ data: { blocker_id: a, blocked_id: b } });
    const t0 = Date.now() - 3600_000;
    const M = [];
    const n = 500;
    for (let i = 0; i < n; i++) {
      const roots = M.filter((m) => !m.parent_message_id);
      const root = roots.length > 5 && rnd() < 0.75 ? pick(roots.slice(-60)) : null;
      const same = rnd() < 0.08 && M.length ? M[M.length - 1].created_at : new Date(t0 + i * 3000 + Math.floor(rnd() * 900));
      const x = rnd();
      M.push({
        id: randomUUID(), workspace_id: ws, cohort_id: root ? root.cohort_id : pick([S.one, S.two]), scope: 'cohort', sender_id: pick(people),
        body: `m${i}`, created_at: same, parent_message_id: root?.id ?? null, parent_message_at: root?.created_at ?? null, in_space: true,
        deleted_at: x < 0.08 ? new Date() : null, removed_by_user_id: x < 0.04 ? COACH : null,
      });
    }
    await prisma.communityMessage.createMany({ data: M });
    const mentions = M.filter(() => rnd() < 0.1).map((m) => ({ message_id: m.id, user_id: pick(people), author_id: m.sender_id, cohort_id: m.cohort_id }));
    await prisma.communityMessageMention.createMany({ data: mentions, skipDuplicates: true });
    const roots = M.filter((m) => !m.parent_message_id);
    const prefs = new Map(), lines = new Map(), spaceLines = new Map();
    for (const u of people) {
      for (const r of roots) {
        if (rnd() < 0.12) prefs.set(`${u}:${r.id}`, { user_id: u, thread_message_id: r.id, cohort_id: r.cohort_id, state: pick(['muted', 'left', 'followed']), since: new Date(t0 + rnd() * n * 3000) });
        if (rnd() < 0.2) lines.set(`${u}:${r.id}`, { user_id: u, thread_message_id: r.id, cohort_id: r.cohort_id, last_read_at: pick([r, ...M.filter((m) => m.parent_message_id === r.id)]).created_at });
      }
      for (const s of [S.one, S.two])
        if (rnd() < 0.7) spaceLines.set(`${u}:${s}`, { user_id: u, cohort_id: s, last_read_at: rnd() < 0.8 ? pick(M).created_at : null,
          notify_mode: pick([null, 'all', 'mute_low', 'mute_all']), left_at: u !== COACH && rnd() < 0.15 ? new Date() : null });
      if (rnd() < 0.4) await prisma.communityActivityRead.create({ data: { user_id: u, workspace_id: ws, last_read_at: pick(M).created_at } });
    }
    await prisma.communityThreadPref.createMany({ data: [...prefs.values()] });
    await prisma.communitySpaceRead.createMany({ data: [...spaceLines.values()] });
    await prisma.user.update({ where: { id: away }, data: { coach_id: OTHER } });
    const me = (u) => ({ ...user(u), coach_id: u === away ? OTHER : user(u).coach_id });
    // 1. Activity, old code beside new code, before any thread line and with every reply in its space
    let rows = 0;
    for (const u of people)
      for (const filter of ['all', 'replies', 'mentions']) {
        let before = null;
        do {
          const q = { filter, limit: '20', ...(before ? { before } : {}) };
          const [a, b] = [await activity.list(me(u), q), await old.list(me(u), q)];
          expect(a).toEqual(b);
          rows += a.items.length;
          before = a.next_before;
        } while (before);
      }
    // 2. the list and the pages against plain code, with lines and with replies that stand in their thread alone
    await prisma.communityThreadRead.createMany({ data: [...lines.values()] });
    for (const m of M) if (m.parent_message_id && rnd() < 0.3) m.in_space = false;
    await prisma.communityMessage.updateMany({ where: { id: { in: M.filter((m) => !m.in_space).map((m) => m.id) } }, data: { in_space: false } });
    const hiddenPair = (a, b) => blocks.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
    const shown = (v, a) => a === v || (!hiddenPair(v, a) && a !== banned && a !== away);
    const cmp = (a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1);
    let compared = 0;
    for (const v of people) {
      const open = v === banned || v === away ? [] : [S.one, S.two].filter((s) => !spaceLines.get(`${v}:${s}`)?.left_at);
      const want = [];
      let newThreads = 0;
      for (const r of roots) {
        if (r.deleted_at || !open.includes(r.cohort_id) || !shown(v, r.sender_id)) continue;
        const pref = prefs.get(`${v}:${r.id}`);
        if (pref?.state === 'left') continue;
        const all = M.filter((m) => m.parent_message_id === r.id).sort(cmp);
        const own = all.filter((m) => m.sender_id === v);
        if (!(r.sender_id === v || own.length || pref?.state === 'followed')) continue;
        const live = all.filter((m) => !m.deleted_at && shown(v, m.sender_id));
        if (!live.length) continue;
        const from = pref?.state === 'muted' ? null : pref ? pref.since.getTime() : r.sender_id === v ? -Infinity : own[0].created_at.getTime();
        const line = lines.get(`${v}:${r.id}`)?.last_read_at.getTime();
        const sp = spaceLines.get(`${v}:${r.cohort_id}`);
        const fresh = live.filter((m) => m.sender_id !== v && from !== null && m.created_at.getTime() > from &&
          m.created_at.getTime() > (line ?? (m.in_space ? sp?.last_read_at?.getTime() : undefined) ?? -Infinity));
        const last = live[live.length - 1];
        want.push({ id: r.id, n: live.length, last: last.sender_id, at: last.created_at.getTime(), fresh: fresh.length, first: fresh[0]?.id ?? null, muted: pref?.state === 'muted' });
        if (fresh.length && (sp?.notify_mode ?? 'mute_low') !== 'mute_all') newThreads++;
      }
      want.sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1));
      const got = [];
      let before = null;
      do {
        const p = await threads.list(me(v), { limit: '7', ...(before ? { before } : {}) });
        expect(p.new_threads).toBe(newThreads);
        got.push(...p.threads.map((t) => ({ id: t.thread_message_id, n: t.reply_count, last: t.last_reply_author.id, at: Date.parse(t.last_reply_at), fresh: t.new_count, first: t.first_new_id, muted: t.muted })));
        before = p.next_before;
      } while (before);
      expect(got).toEqual(want);
      compared += got.length;
      if (v === banned || v === away) continue;
      for (const r of roots.slice(0, 40)) {
        const standing = M.filter((m) => m.parent_message_id === r.id && shown(v, m.sender_id) && (!m.deleted_at || m.removed_by_user_id)).sort(cmp);
        const count = standing.filter((m) => !m.deleted_at).length;
        const rootShown = !r.deleted_at && shown(v, r.sender_id);
        const p = await threads.page(me(v), r.id, { limit: '100' }).catch((e) => e.status);
        if (!rootShown && count === 0) expect(p).toBe(404);
        else {
          expect([p.root?.id ?? null, p.reply_count, p.replies.map((x) => x.id)]).toEqual([rootShown ? r.id : null, count, standing.map((m) => m.id)]);
          const ch = JSON.stringify(p);
          for (const m of M) if (!shown(v, m.sender_id)) expect(ch.includes(`"${m.body}"`)).toBe(false);
        }
      }
    }
    say('B', { seed, activityRows: rows, threads: compared });
    expect(rows).toBeGreaterThan(200);
    expect(compared).toBeGreaterThan(100);
  });

  it('C2 the count of statements with nine connections and a busy machine', async () => {
    const { spawn } = require('child_process');
    const many = new PrismaClient({ datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=9') } }, log: [{ emit: 'event', level: 'query' }] });
    const told = [];
    many.$on('query', (e) => void told.push(e.query));
    const ms = new CommunitySafetyService(many);
    const list = new CommunityThreadsService(many, new CommunityAccessService(many), ms, chat, new CommunityMessagesRepository(many));
    await prisma.$executeRaw`
      WITH t AS (INSERT INTO "community_messages" ("id", "workspace_id", "cohort_id", "scope", "sender_id", "body", "created_at", "updated_at")
        SELECT gen_random_uuid(), ${ws}::uuid, ${S.one}::uuid, 'cohort', CASE WHEN n % 2 = 0 THEN ${P[0]} ELSE ${P[1]} END, 'T' || n, now() - interval '50 minutes' + n * interval '1 second', now()
        FROM generate_series(1, 200) n RETURNING "id", "created_at")
      INSERT INTO "community_messages" ("id", "workspace_id", "cohort_id", "scope", "sender_id", "body", "created_at", "updated_at", "parent_message_id", "parent_message_at")
      SELECT gen_random_uuid(), ${ws}::uuid, ${S.one}::uuid, 'cohort', (ARRAY[${P[0]}, ${P[1]}, ${P[2]}, ${P[3]}])[1 + n % 4], 'R' || n, t."created_at" + n * interval '1 minute', now(), t."id", t."created_at"
      FROM t CROSS JOIN generate_series(0, 9) n`;
    const hogs = Array.from({ length: 12 }, () => spawn(process.execPath, ['-e', 'for(;;);']));
    const oldWay = async (limit) => { told.length = 0; await list.list(user(P[0]), { limit: String(limit) }); return told.length; };
    const newWay = async (limit) => {
      told.length = 0;
      await list.list(user(P[0]), { limit: String(limit) });
      await many.$queryRaw`SELECT 'end of list'`;
      while (!told.some((s) => s.includes('end of list'))) await new Promise((r) => setTimeout(r, 5));
      return told.length;
    };
    const tally = async (f) => { const c = {}; let slow = 0; for (let i = 0; i < 100; i++) { const s = Date.now(); const k = `${i % 2 ? 50 : 5}:${await f(i % 2 ? 50 : 5)}`; slow = Math.max(slow, Date.now() - s); c[k] = (c[k] ?? 0) + 1; } return { ...c, slowestMs: slow }; };
    try {
      await newWay(5);
      say('C2', { oldWay: await tally(oldWay), newWay: await tally(newWay) });
    } finally {
      for (const h of hogs) h.kill('SIGKILL');
      await many.$disconnect();
    }
  });
});
