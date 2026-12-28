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

  const ago = (ms) => new Date(Date.now() - ms);

  // 50 spaces in one community, 100,000 replies sent to their thread alone.
  const RO = 'ls_server';
  it('P the page of the channel with 50 spaces and 100,000 thread-only replies: times, plans, row rules on', async () => {
    const spaces = Array.from({ length: 50 }, () => randomUUID());
    await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "visibility", "status", "updated_at")
      SELECT s::uuid, ${ws}::uuid, 'Load ' || s, 'members'::"CommunitySpaceVisibility", 'active', now() FROM unnest(${spaces}::text[]) s`;
    await prisma.$executeRaw`INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
      SELECT gen_random_uuid(), ${ws}::uuid, s::uuid, p, 'student', 'active', now() FROM unnest(${spaces}::text[]) s CROSS JOIN unnest(${P}::text[]) p`;
    const fill = (space, firsts, replies, chat, from, step) => prisma.$executeRaw`
      WITH t AS (INSERT INTO "community_messages" ("id","workspace_id","cohort_id","scope","sender_id","body","created_at","updated_at","deleted_at")
        SELECT gen_random_uuid(), ${ws}::uuid, ${space}::uuid, 'cohort', (${P}::text[])[1 + n % 45], 'First ' || n, now() - ${from}::interval + n * ${step}::interval, now(), CASE WHEN n % 40 = 0 THEN now() END
        FROM generate_series(1, ${firsts}::int) n RETURNING "id", "created_at"),
      c AS (INSERT INTO "community_messages" ("id","workspace_id","cohort_id","scope","sender_id","body","created_at","updated_at")
        SELECT gen_random_uuid(), ${ws}::uuid, ${space}::uuid, 'cohort', (${P}::text[])[1 + n % 45], 'Chat ' || n, now() - ${from}::interval + n * ${step}::interval, now() FROM generate_series(1, ${chat}::int) n)
      INSERT INTO "community_messages" ("id","workspace_id","cohort_id","scope","sender_id","body","created_at","updated_at","parent_message_id","parent_message_at","in_space")
      SELECT gen_random_uuid(), ${ws}::uuid, ${space}::uuid, 'cohort', (${P}::text[])[1 + (n * 7) % 45], 'Reply ' || n, t."created_at" + n * interval '61 seconds', now(), t."id", t."created_at", false
      FROM t CROSS JOIN generate_series(1, ${replies}::int) n`;
    // A: 100,000 spread evenly, 2,000 in each of the 50 spaces, beside 1,500 others in each.
    for (const s of spaces) await fill(s, 200, 10, 1300, '100 days', '90 minutes');
    // B: one space where 100,000 more stand above the newest message of the space (the worst case of the builder).
    await fill(spaces[0], 2000, 50, 0, '3 days', '20 milliseconds');
    await prisma.userBlock.create({ data: { blocker_id: P[0], blocked_id: P[3] } });
    const [n] = await prisma.$queryRaw`SELECT count(*)::int AS all, count(*) FILTER (WHERE NOT "in_space")::int AS alone, count(DISTINCT "cohort_id")::int AS spaces FROM "community_messages"`;
    say('P rows', n);
    // The server's role as in the live project: not a superuser, row rules forced on the tables, may pass them.
    await prisma.$executeRawUnsafe(`DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${RO}') THEN CREATE ROLE ${RO} LOGIN PASSWORD 'x' BYPASSRLS; END IF; END $$`);
    for (const q of [`GRANT USAGE ON SCHEMA public, app TO ${RO}`, `GRANT ALL ON ALL TABLES IN SCHEMA public TO ${RO}`, `GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA app TO ${RO}`]) await prisma.$executeRawUnsafe(q);
    const u = new URL(DB_URL); u.username = RO; u.password = 'x';
    const live = new PrismaClient({ datasources: { db: { url: u.toString() } } }); // one connection: SET holds
    const [who] = await live.$queryRaw`SELECT current_user::text AS u, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS super, (SELECT relforcerowsecurity FROM pg_class WHERE relname = 'community_messages') AS forced`;
    say('P role', who);
    const captured = [];
    const spy = new Proxy(live, { get: (t, k) => (k === '$queryRaw' ? (s, ...v) => { captured.push(s.strings ? s : Prisma.sql(s, ...v)); return t.$queryRaw(s, ...v); } : t[k]) });
    const r = new CommunityMessagesRepository(spy);
    const service = new CommunityMessagesService(new CommunityAccessService(live), r, realtime, {}, new CommunitySafetyService(live), { pushEnabled: () => false }, { createSignedDownload: async () => null });
    const times = async (f, k) => { const t = []; for (let i = 0; i < k; i++) { const s = process.hrtime.bigint(); await f(); t.push(Math.round(Number(process.hrtime.bigint() - s) / 1e6)); } return t; };
    const [mid] = await prisma.$queryRaw`SELECT "created_at" FROM "community_messages" WHERE "cohort_id" = ${spaces[7]}::uuid AND "in_space" ORDER BY "created_at" OFFSET 700 LIMIT 1`;
    const cases = [['ordinary newest', spaces[7], null, 50], ['ordinary middle', spaces[7], mid.created_at, 50], ['ordinary oldest', spaces[7], ago(86400_000 * 99.9), 50], ['worst newest', spaces[0], null, 50], ['worst newest 100', spaces[0], null, 100], ['empty space', S.two, null, 50]];
    const me = P[0];
    const shape = (plan) => plan.map((l) => l['QUERY PLAN']).filter((l) => /Seq Scan on (community_messages|"User")|Nested Loop|Hash Join|Merge Join|SubPlan|Execution Time|Index .*Scan/.test(l) && !/never executed/.test(l));
    for (const stats of ['no statistics', 'after ANALYZE'])  {
      if (stats === 'after ANALYZE') await prisma.$executeRawUnsafe('ANALYZE');
      for (const mode of ['auto', 'force_custom_plan', 'force_generic_plan']) {
        await live.$executeRawUnsafe(`SET plan_cache_mode = ${mode}`);
        for (const [name, space, before, limit] of cases) {
          const t = await times(() => r.listCohortMessages({ cohortId: space, before, limit, channelFor: me }), 9);
          say('P', stats, mode, name, t);
        }
      }
      await live.$executeRawUnsafe('SET plan_cache_mode = auto');
      for (const [name, space, before, limit] of cases.slice(0, 5)) {
        captured.length = 0; await r.listCohortMessages({ cohortId: space, before, limit, channelFor: me });
        const q = captured[0];
        for (const generic of [false, true]) {
          let plan;
          if (!generic) plan = await live.$queryRawUnsafe(`EXPLAIN (ANALYZE, BUFFERS) ${q.text}`, ...q.values);
          else {
            const lit = (v) => v === null ? 'NULL' : v instanceof Date ? `'${v.toISOString()}'` : Array.isArray(v) ? `'{${v.join(',')}}'` : typeof v === 'number' ? String(v) : `'${v}'`;
            await live.$executeRawUnsafe('SET plan_cache_mode = force_generic_plan');
            await live.$executeRawUnsafe(`PREPARE lsq AS ${q.text}`);
            plan = await live.$queryRawUnsafe(`EXPLAIN (ANALYZE, BUFFERS) EXECUTE lsq(${q.values.map(lit).join(', ')})`);
            await live.$executeRawUnsafe('DEALLOCATE lsq'); await live.$executeRawUnsafe('SET plan_cache_mode = auto');
          }
          say('PLAN', stats, name, generic ? 'generic' : 'custom', plan[plan.length - 1]['QUERY PLAN']);
          for (const l of plan) process.stderr.write(`PL|${stats}|${name}|${generic ? 'generic' : 'custom'}|${l['QUERY PLAN']}\n`);
        }
      }
    }
    const whole = await times(() => service.list(user(me), spaces[0], { view: 'channel' }), 7), plain = await times(() => service.list(user(me), spaces[0], {}), 7);
    const mine = await times(() => service.list(user(me), spaces[7], { view: 'channel' }), 7), minePlain = await times(() => service.list(user(me), spaces[7], {}), 7);
    say('P whole answer', { worst: whole, worstPlain: plain, ordinary: mine, ordinaryPlain: minePlain });
    // Twenty people open the worst space at once.
    const s20 = Date.now(); await Promise.all(P.slice(4, 24).map((p) => chat.list(user(p), spaces[0], { view: 'channel' }))); say('P twenty at once, worst space', Date.now() - s20, 'ms');
    // The first mark in the longest thread, and the join, at this size.
    const [th] = await prisma.$queryRaw`SELECT f."id"::text AS id, (SELECT x."id"::text FROM "community_messages" x WHERE x."parent_message_id" = f."id" ORDER BY x."created_at" LIMIT 1) AS one FROM "community_messages" f WHERE f."cohort_id" = ${spaces[0]}::uuid AND f."deleted_at" IS NULL AND f."parent_message_id" IS NULL AND f."body" = 'First 1801' LIMIT 1`;
    const lt = new CommunityThreadsService(live, new CommunityAccessService(live), new CommunitySafetyService(live), service, r);
    const tm = [];
    for (let i = 0; i < 7; i++) { await prisma.communityThreadRead.deleteMany({}); tm.push(...(await times(() => lt.markRead(user(P[1]), th.id, { message_id: th.one }), 1))); }
    say('P first mark, thread of 50', tm);
    say('P join', await times(() => quiet.join(user(P[1]), spaces[0]), 3));
    await live.$disconnect();
  });
});
