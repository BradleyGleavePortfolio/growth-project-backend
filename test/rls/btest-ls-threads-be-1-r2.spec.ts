// @ts-nocheck
// LS-THREADS-BE-1: attacks on growth-project-backend#1475. Never merged.
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { Prisma, PrismaClient } from '@prisma/client';
import { CommunityActivityService } from '../../src/community/activity/community-activity.service';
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

  const seeded = (a) => () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };

  const ago = (ms) => new Date(Date.now() - ms);
  const inRaw = async (rows) => { // times in microseconds
    for (const r of rows)
      await prisma.$executeRaw`INSERT INTO "community_messages" ("id","workspace_id","cohort_id","scope","sender_id","body","created_at","updated_at","parent_message_id","parent_message_at","in_space","deleted_at","removed_by_user_id")
        VALUES (${r.id}::uuid, ${ws}::uuid, ${r.at}::uuid, 'cohort', ${r.by}, ${r.body}, ${T(r.us)}::timestamptz, now(), ${r.to ?? null}::uuid, ${r.to ? T(r.toUs) : null}::timestamptz, ${r.space}, ${r.gone ? new Date() : null}, ${r.gone === 'coach' ? COACH : null})`;
  };
  const base = BigInt(Date.now() - 3600_000) * 1000n;
  const T = (us) => { const v = base + BigInt(us); return `${new Date(Number(v / 1000n)).toISOString().slice(0, -1)}${String(v % 1000n).padStart(3, '0')}Z`; };
  const usOf = async (u, t) => { const [r] = await prisma.$queryRaw`SELECT (extract(epoch FROM "last_read_at") * 1000000)::bigint AS us FROM "community_thread_reads" WHERE "user_id" = ${u} AND "thread_message_id" = ${t}::uuid`; return r ? Number(r.us - base) : null; };

  // R1: 400 random threads with every kind of person: the first mark never brings a read reply back but for the decided gap,
  // never reads an unread reply past the marked one, and Activity says the same as the list.
  it.each([101, 202, 303, 404])('R1 random first marks, seed %d', async (seed) => {
    const rnd = seeded(seed), pick = (a) => a[Math.floor(rnd() * a.length)];
    const [me, a, blockedByMe, blocksMe, banned, away] = P;
    await prisma.userBlock.createMany({ data: [{ blocker_id: me, blocked_id: blockedByMe }, { blocker_id: blocksMe, blocked_id: me }] });
    await prisma.communityWorkspaceBan.create({ data: { workspace_id: ws, user_id: banned, banned_by_id: COACH } });
    await prisma.user.update({ where: { id: away }, data: { coach_id: OTHER } });
    const hidden = [blockedByMe, blocksMe, banned, away];
    const tally = { threads: 0, moved: 0, gap: 0, blockedMark: 0 };
    for (let t = 0; t < 100; t++) {
      await prisma.communitySpaceRead.deleteMany({});
      const start = t * 30_000_000;
      const root = { id: randomUUID(), at: S.one, by: pick([me, a, COACH, a]), body: 'root', us: start, space: true };
      const n = 2 + Math.floor(rnd() * 12), R = [];
      let us = start;
      for (let i = 0; i < n; i++) {
        us += rnd() < 0.15 ? 0 : 1 + Math.floor(rnd() * (rnd() < 0.3 ? 900 : 1_500_000));
        R.push({ id: randomUUID(), at: S.one, by: pick([me, a, a, COACH, COACH, P[7], ...hidden]), body: `r${i}`, us, space: rnd() < 0.65, gone: rnd() < 0.08 ? 'self' : rnd() < 0.08 ? 'coach' : null, to: root.id, toUs: root.us });
      }
      await inRaw([root, ...R]);
      const state = rnd() < 0.3 ? pick(['followed', 'muted', 'left']) : null;
      const since = start + Math.floor(rnd() * (us - start + 1));
      if (state) await prisma.$executeRaw`INSERT INTO "community_thread_prefs" ("user_id","thread_message_id","cohort_id","state","since") VALUES (${me}, ${root.id}::uuid, ${S.one}::uuid, ${state}, ${T(since)}::timestamptz)`;
      const spaceAt = rnd() < 0.85 ? start + Math.floor(rnd() * (us - start) * 1.2) : null;
      if (spaceAt !== null) await prisma.$executeRaw`INSERT INTO "community_space_reads" ("user_id","cohort_id","last_read_at") VALUES (${me}, ${S.one}::uuid, ${T(spaceAt)}::timestamptz)`;
      const own = R.filter((r) => r.by === me);
      const from = state === 'muted' || state === 'left' ? null : state === 'followed' ? since : root.by === me ? -Infinity : own.length ? own[0].us : null;
      const counts = (r) => !r.gone && r.by !== me && !hidden.includes(r.by) && from !== null && r.us > from;
      const fresh = (line) => R.filter((r) => counts(r) && r.us > (line ?? (r.space ? spaceAt : null) ?? -Infinity)).map((r) => r.id);
      const can = [root, ...R].filter((r) => !r.gone && !hidden.includes(r.by));
      const m = pick(can);
      const before = fresh(null);
      await mark(me, root.id, m.id);
      const line = await usOf(me, root.id);
      const stop = Math.min(Infinity, ...R.filter((r) => counts(r) && !r.space && r.us > m.us).map((r) => r.us));
      const cover = Math.max(m.us, ...R.filter((r) => !r.gone && r.space && spaceAt !== null && r.us <= spaceAt && r.us > m.us && r.us < stop).map((r) => r.us));
      expect(line).toBe(cover);
      const after = fresh(line);
      // unread before and later than the marked message: still unread
      for (const r of R) if (before.includes(r.id) && r.us > m.us) expect(after).toContain(r.id);
      // read before and new now: only past the gap
      for (const id of after) if (!before.includes(id)) { expect(R.find((r) => r.id === id).us).toBeGreaterThanOrEqual(stop); tally.gap++; }
      const got = (await threads.list(user(me), { limit: '50' })).threads.find((x) => x.thread_message_id === root.id);
      if (got) expect([got.new_count, got.first_new_id]).toEqual([after.length, after.length ? got.first_new_id : null]);
      if (got && after.length) expect(after).toContain(got.first_new_id);
      if (from !== null && R.some((r) => !r.gone && !hidden.includes(r.by))) expect(got).toBeDefined();
      tally.threads++; if (line > m.us) tally.moved++;
      // a second mark never goes back and never jumps
      const m2 = pick(can); await mark(me, root.id, m2.id); expect(await usOf(me, root.id)).toBe(Math.max(line, m2.us));
      await prisma.communityMessage.deleteMany({ where: { workspace_id: ws } });
      await prisma.communityThreadPref.deleteMany({}); await prisma.communityThreadRead.deleteMany({});
    }
    say('R1', { seed, ...tally });
  });

  it('R2 marks at once, ten connections: the first line of a thread with other marks, a read of the space and new replies', async () => {
    const [kim, maya] = P;
    const out = [];
    for (let round = 0; round < 40; round++) {
      const ask = await put(kim, 'Q');
      const ids = [];
      for (let i = 0; i < 20; i++) ids.push(await put(maya, `r${i}`, { to: ask, alone: i === 12 && round % 2 === 1 }));
      await reads.markRead(user(kim), S.one, ids[round % 3 === 0 ? 8 : 19]);
      const picks = round % 4 === 0 ? [ids[0], ids[0]] : [ids[0], ids[3], ids[15], ids[1], ids[5], ids[2]];
      await Promise.all([...picks.map((m) => mark(kim, ask, m)), ...(round % 5 === 0 ? [reads.markRead(user(kim), S.one, ids[19])] : [])]);
      const top = Math.max(...picks.map((m) => ids.indexOf(m)));
      const r = await row(kim, ask);
      const at = r.first_new_id ? ids.indexOf(r.first_new_id) : 20;
      const [c] = await prisma.$queryRaw`SELECT count(*)::int AS n FROM "community_thread_reads" WHERE "thread_message_id" = ${ask}::uuid`;
      out.push([round, top, at, r.new_count, c.n]);
      expect(c.n).toBe(1);
      expect(at).toBeGreaterThan(top);
      const covered = round % 3 === 0 ? 8 : 19;
      const free = Math.max(top, round % 2 === 1 && top < 12 ? Math.min(covered, 11) : covered);
      // With a gap in between (odd rounds, a mark past it) the outcome is that of one order of the marks: the gap is held or passed.
      const orders = round % 2 === 1 && top >= 12 ? [top + 1, Math.min(20, free + 1)] : [Math.min(20, free + 1)];
      if (round % 5 !== 0) expect(orders).toContain(at); else expect(at).toBeGreaterThanOrEqual(orders[0]);
    }
    say('R2', out.map((x) => x.join('/')).join(' '));
  });

  it('R3 back by a link: twice removed, tapped five times at once, a muted, a left and a followed thread, others untouched', async () => {
    const [kim, maya] = P;
    const { CommunityPublicInvitesService } = require('../../src/community/public-spaces/community-public-invites.service');
    const link = new CommunityPublicInvitesService(db, access, quiet);
    const token = randomUUID().replace(/-/g, '').slice(0, 22);
    await prisma.communitySpaceInvite.create({ data: { cohort_id: S.pub, token } });
    const res = [];
    await Promise.all([1, 2, 3, 4, 5].map(() => link.join(user(kim), token)));
    const mine = await put(kim, 'mine', { at: S.pub });
    const answered = await put(maya, 'theirs', { at: S.pub }); await put(kim, 'I answer', { to: answered });
    const muted = await put(kim, 'muted', { at: S.pub }), left = await put(kim, 'left', { at: S.pub }), followed = await put(maya, 'followed', { at: S.pub });
    const elsewhere = await put(kim, 'elsewhere', { at: S.two }); await put(maya, 'not read there', { to: elsewhere });
    for (const t of [mine, answered, muted, left, followed]) await put(maya, 'before', { to: t });
    await quiet.setThread(user(kim), S.pub, muted, 'muted'); await quiet.setThread(user(kim), S.pub, left, 'left'); await quiet.setThread(user(kim), S.pub, followed, 'followed');
    for (let time = 0; time < 2; time++) {
      await prisma.$executeRaw`UPDATE "community_memberships" SET "status" = 'removed', "removed_at" = now() WHERE "cohort_id" = ${S.pub}::uuid AND "user_id" = ${kim}`;
      clock = Date.now() - 1000;
      for (const t of [mine, answered, muted, left, followed]) { await put(maya, 'away', { to: t, when: new Date() }); await put(maya, 'away alone', { to: t, alone: true, when: new Date() }); }
      const got = await Promise.all([1, 2, 3, 4, 5].map(() => link.join(user(kim), token)));
      expect(got.filter((g) => g.joined_now).length).toBe(1);
      const l = await threads.list(user(kim), {});
      res.push(l.threads.map((t) => t.new_count));
      expect((await spaceUnreadCounts(db, kim, [S.pub])).get(S.pub)).toBe(0);
      for (const t of l.threads) expect(t.new_count).toBe(t.thread_message_id === elsewhere ? 1 : 0);
      expect(l.new_threads).toBe(1);
    }
    await new Promise((r) => setTimeout(r, 20));
    await put(maya, 'welcome', { to: mine, alone: true, when: new Date() });
    expect((await row(kim, mine)).new_count).toBe(1);
    // the link once more while in: nothing moves
    expect((await link.join(user(kim), token)).joined_now).toBe(false);
    expect((await row(kim, mine)).new_count).toBe(1);
    // back in while the person had never read: a line of the other person is not touched
    say('R3', res, await prisma.communityThreadRead.count({ where: { user_id: maya } }));
    expect(await prisma.communityThreadRead.count({ where: { user_id: maya } })).toBe(0);
  });

  // R4: the channel page against plain code, for eight readers, and walks while first messages go and come back.
  it.each([7, 8, 9])('R4 the page of the channel, seed %d', async (seed) => {
    const rnd = seeded(seed), pick = (a) => a[Math.floor(rnd() * a.length)];
    const people = [COACH, ...P.slice(0, 9)], banned = P[7], away = P[8];
    const blocks = [[P[0], P[1]], [P[2], P[0]], [P[3], P[4]], [COACH, P[5]]];
    await prisma.userBlock.createMany({ data: blocks.map(([a, b]) => ({ blocker_id: a, blocked_id: b })) });
    await prisma.communityWorkspaceBan.create({ data: { workspace_id: ws, user_id: banned, banned_by_id: COACH } });
    await prisma.user.update({ where: { id: away }, data: { coach_id: OTHER } });
    const M = [];
    const t0 = Date.now() - 3600_000;
    for (let i = 0; i < 420; i++) {
      const roots = M.filter((m) => !m.parent_message_id);
      const root = roots.length > 4 && rnd() < 0.7 ? pick(roots.slice(-25)) : null, x = rnd();
      M.push({ id: randomUUID(), workspace_id: ws, cohort_id: root ? root.cohort_id : pick([S.one, S.one, S.two]), scope: 'cohort', sender_id: pick(people), body: `body-${i}-`, title: root ? null : `title-${i}-`,
        created_at: new Date(t0 + i * 2000 + Math.floor(rnd() * 900)), parent_message_id: root?.id ?? null, parent_message_at: root?.created_at ?? null, in_space: !(root && rnd() < 0.6),
        deleted_at: x < (root ? 0.12 : 0.3) ? new Date() : null, removed_by_user_id: x < (root ? 0.06 : 0.15) ? COACH : null });
    }
    await prisma.communityMessage.createMany({ data: M });
    const pair = (a, b) => blocks.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
    const shown = (v, a) => a === v || (!pair(v, a) && a !== banned && a !== away);
    const byId = new Map(M.map((m) => [m.id, m]));
    const stands = (v, m) => {
      if (m.cohort_id !== S.one || !shown(v, m.sender_id)) return false;
      if (m.in_space) return !m.deleted_at || !!m.removed_by_user_id;
      const f = byId.get(m.parent_message_id);
      return !m.deleted_at && (!!f.deleted_at || !shown(v, f.sender_id));
    };
    const walk = async (v, limit, between) => {
      const got = []; let before = null, i = 0;
      do { const p = await chat.list(user(v), S.one, { view: 'channel', limit: String(limit), ...(before ? { before } : {}) });
        got.push(...p.messages); if (between) await between(i++, p); before = p.next_before; } while (before);
      return got;
    };
    let rows = 0, alone = 0;
    const readers = people.filter((p) => p !== banned && p !== away);
    for (const v of readers)
      for (const limit of [1, 7, 50, 100]) {
        if (limit === 1 && v !== P[0]) continue;
        const got = await walk(v, limit);
        expect(got.map((m) => m.id)).toEqual(M.filter((m) => stands(v, m)).sort((a, b) => b.created_at - a.created_at).map((m) => m.id));
        rows += got.length; alone += got.filter((m) => m.also_to_space === false).length;
        const text = JSON.stringify(got);
        for (const m of M) if (!shown(v, m.sender_id) || m.deleted_at) for (const w of [m.body, m.title]) if (w && text.includes(w)) throw new Error(`${w} of a hidden row in the channel`);
      }
    // While P[0] scrolls, a first message goes between any two pages (deleted, removed, or its author blocked), or comes back.
    const v = P[0];
    let changes = 0, extra = 0;
    for (let round = 0; round < 12; round++) {
      const was = new Set(M.filter((m) => stands(v, m)).map((m) => m.id));
      const seen = new Set(); let twice = 0; const stayed = new Set(was);
      const marks = [];
      await walk(v, 7, async (i, p) => {
        for (const m of p.messages) { if (seen.has(m.id)) twice++; seen.add(m.id); }
        const kind = pick(['delete', 'remove', 'back', 'none']);
        const roots = M.filter((m) => !m.parent_message_id && m.cohort_id === S.one);
        const live = roots.filter((m) => !m.deleted_at), gone = roots.filter((m) => m.deleted_at);
        const r = kind === 'back' ? pick(gone) : pick(live);
        if (kind === 'none' || !r) return;
        const data = kind === 'back' ? { deleted_at: null, removed_by_user_id: null } : { deleted_at: new Date(), removed_by_user_id: kind === 'remove' ? COACH : null };
        await prisma.communityMessage.updateMany({ where: { id: r.id }, data });
        Object.assign(r, data); changes++;
        const now = new Set(M.filter((m) => stands(v, m)).map((m) => m.id));
        for (const id of [...stayed]) if (!now.has(id)) stayed.delete(id);
        marks.push({ at: p.next_before ? Date.parse(p.next_before) : 0, now });
      });
      expect(twice).toBe(0);
      for (const id of stayed) if (!seen.has(id)) throw new Error('a row that stood the whole time was on no page');
      // what came to stand below the place of the person, and stayed, is met further down
      const end = new Set(M.filter((m) => stands(v, m)).map((m) => m.id));
      marks.forEach(({ at, now }, i) => { for (const id of now) if (end.has(id) && marks.slice(i).every((x) => x.now.has(id)) && byId.get(id).created_at.getTime() < at && !seen.has(id)) throw new Error('a row further down was on no page');
        extra += [...now].filter((id) => !was.has(id)).length; });
    }
    say('R4', { seed, rows, alone, changes, extra });
    expect(alone).toBeGreaterThan(50);
  });

  // R5: the page is now two statements. What if a message of the page goes between them?
  it('R5 a message of the page is deleted by its author between the two statements', async () => {
    const [kim, maya] = P;
    const ids = [];
    for (let i = 0; i < 120; i++) ids.push(await put(i % 2 ? kim : maya, `m${i}`));
    const race = (view) => {
      const once = { done: false };
      const spy = new Proxy(prisma, { get: (t, k) => {
        if (k === '$queryRaw') return async (s, ...x) => { const got = await t.$queryRaw(s, ...x); if (!once.done && (s.strings ?? s).join('').includes('"alone"')) { once.done = true; await prisma.communityMessage.updateMany({ where: { id: ids[100] }, data: { deleted_at: new Date() } }); } return got; };
        return t[k]; } });
      const r = new CommunityMessagesRepository(spy);
      const c = new CommunityMessagesService(access, r, realtime, {}, safety, { pushEnabled: () => false }, { createSignedDownload: async () => null });
      return c.list(user(kim), S.one, view ? { view } : {});
    };
    const a = await race('channel');
    await prisma.communityMessage.updateMany({ where: { id: ids[100] }, data: { deleted_at: null } });
    const b = await race();
    say('R5', { channel: [a.messages.length, a.next_before], plain: [b.messages.length, b.next_before] });
    expect(b.next_before).not.toBeNull();
    expect(a.next_before).not.toBeNull();
  });
});
