// LO seat, #1464: throwaway live walk. The approved chat page on real SQL, a year of partitions, plans and times.
import { randomUUID } from 'crypto';
import { PrismaClient, type User } from '@prisma/client';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityMessagesRepository } from '../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../src/community/messages/community-messages.service';
import { CommunityPostsRepository } from '../../src/community/posts/community-posts.repository';
import { CommunityReactionsRepository } from '../../src/community/reactions/community-reactions.repository';
import { CommunityReactionsService } from '../../src/community/reactions/community-reactions.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
const LIKE = '👍', STRONG = '💪', PARTY = '🎉';

(DB_URL ? describe : describe.skip)('LO 1464 live walk', () => {
  const log: Array<{ q: string; p: string; ms: number }> = [];
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } }, log: [{ emit: 'event', level: 'query' }] });
  prisma.$on('query', (e: any) => void log.push({ q: e.query, p: e.params, ms: e.duration }));
  const db = stub<any>(prisma);
  const access = new CommunityAccessService(db);
  const safety = new CommunitySafetyService(db);
  const repo = new CommunityMessagesRepository(db);
  const rt = stub<any>({ broadcastCommunityEvent: async () => undefined });
  const mk = (r: any) => new CommunityMessagesService(access, r, rt, stub<any>({}), safety, stub<any>({ pushEnabled: () => false }));
  const chat = mk(repo);
  const taps = new CommunityReactionsService(access, new CommunityReactionsRepository(db), repo, new CommunityPostsRepository(db), rt, safety);
  const coach = randomUUID(), other = randomUUID();
  const kids = Array.from({ length: 45 }, () => randomUUID());
  const ws = randomUUID();
  const spaces = Array.from({ length: 10 }, () => randomUUID());
  const S = spaces[0];
  const U = (id: string) => stub<User>({ id, role: id === coach || id === other ? 'coach' : 'student', coach_id: id === coach || id === other ? null : coach });
  const lines: string[] = [];
  const note = (s: string) => lines.push(s);
  const say = async (u: string, b: string, to?: string) => (await chat.send(U(u), S, b, undefined, to)).message;

  beforeAll(async () => {
    const add = (id: string, role: string, c: string | null, n: string) => prisma.$executeRaw`INSERT INTO "User" ("id","supabase_id","email","name","role","coach_id")
      VALUES (${id}, ${randomUUID()}, ${`lo-${id}`}, ${n}, ${role}::"Role", ${c})`;
    await add(coach, 'coach', null, 'Sam Rivera');
    await add(other, 'coach', null, 'Coach Two');
    for (const [i, k] of kids.entries()) await add(k, 'student', coach, `Client ${i}`);
    await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id","coach_id","name","slug","updated_at") VALUES (${ws}::uuid, ${coach}, 'LO', ${`lo-${ws.slice(0, 8)}`}, now())`;
    for (const s of spaces) {
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id","workspace_id","name","visibility","status","updated_at") VALUES (${s}::uuid, ${ws}::uuid, ${`Space ${s.slice(0, 8)}`}, 'members'::"CommunitySpaceVisibility", 'active', now())`;
      for (const k of kids) await prisma.$executeRaw`INSERT INTO "community_memberships" ("id","workspace_id","cohort_id","user_id","role","status","updated_at") VALUES (${randomUUID()}::uuid, ${ws}::uuid, ${s}::uuid, ${k}, 'student', 'active', now())`;
    }
  }, 120000);
  afterAll(async () => { console.log(`LO-NOTES\n${lines.join('\n')}`); await prisma.$disconnect(); });

  it('the approved chat page, client and coach, on real SQL; a voice reply; who left only the space; a deleted account', async () => {
    const [avery, jordan, riley, maya, noah, a, b, c] = kids;
    const q = await say(avery, 'high-protein breakfast?');
    const o = await say(jordan, 'Overnight oats');
    const r = [await say(maya, 'Cottage cheese', q.id), await say(noah, 'Salmon', q.id), await say(coach, 'Both good', q.id), await say(jordan, 'Trying', q.id)];
    const g = await say(coach, 'Good call');
    const v = await say(riley, 'Finally got there.');
    for (const u of [jordan, maya, noah]) await taps.react(U(u), 'message', o.id, LIKE);
    for (const u of [avery, maya, noah, a, b]) await taps.react(U(u), 'message', g.id, STRONG);
    for (const u of [jordan, a]) await taps.react(U(u), 'message', g.id, LIKE);
    for (const u of [avery, maya, noah, a, b, c, coach]) await taps.react(U(u), 'message', v.id, PARTY);
    const get = async (u: string, id: string) => { const m = (await chat.list(U(u), S, {})).messages.find((x) => x.id === id)!; return [m.reactions, m.reply_count, m.last_reply_at]; };
    expect(await get(jordan, q.id)).toEqual([[], 4, r[3].created_at]);
    expect(await get(jordan, o.id)).toEqual([[{ emoji: LIKE, count: 3, reacted_by_me: true }], 0, null]);
    expect(await get(jordan, g.id)).toEqual([[{ emoji: STRONG, count: 5, reacted_by_me: false }, { emoji: LIKE, count: 2, reacted_by_me: true }], 0, null]);
    expect(await get(coach, v.id)).toEqual([[{ emoji: PARTY, count: 7, reacted_by_me: true }], 0, null]);
    // A voice reply, written as the voice note route writes it.
    const at = new Date(Date.now() + 5000);
    await prisma.communityMessage.create({ data: { id: randomUUID(), created_at: at, workspace_id: ws, cohort_id: S, scope: 'cohort', kind: 'voice', sender_id: riley, voice_duration_ms: 1000, parent_message_id: q.id, parent_message_at: new Date(q.created_at) } });
    expect(await get(jordan, q.id)).toEqual([[], 5, at.toISOString()]);
    // Left only this space: the tap and the page both still count.
    await prisma.communitySpaceRead.upsert({ where: { user_id_cohort_id: { user_id: maya, cohort_id: S } }, create: { user_id: maya, cohort_id: S, left_at: new Date() }, update: { left_at: new Date() } });
    const tap = await taps.react(U(jordan), 'message', o.id, LIKE);
    expect(tap.reactions).toEqual([{ emoji: LIKE, count: 3, reacted_by_me: true }]);
    expect(await get(jordan, o.id)).toEqual([tap.reactions, 0, null]);
    expect((await get(jordan, q.id))[1]).toBe(5);
    // A deleted account, as the deletion manifest does it: rows deleted, reactions gone, no coach.
    await prisma.$executeRaw`UPDATE "community_messages" SET "body" = NULL, "visibility" = 'removed', "deleted_at" = now() WHERE "sender_id" = ${noah}`;
    await prisma.communityResponse.deleteMany({ where: { user_id: noah } });
    await prisma.user.update({ where: { id: noah }, data: { coach_id: null } });
    expect(await get(jordan, q.id)).toEqual([[], 4, at.toISOString()]);
    expect((await get(jordan, g.id))[0]).toEqual([{ emoji: STRONG, count: 4, reacted_by_me: false }, { emoji: LIKE, count: 2, reacted_by_me: true }]);
    await prisma.user.update({ where: { id: noah }, data: { coach_id: coach } });
  }, 60000);

  it('a year of partitions, a busy space: plans, statements and times', async () => {
    const now = new Date();
    for (let i = 12; i >= 1; i -= 1) {
      const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1));
      await prisma.$executeRawUnsafe(`SELECT community_messages_create_month_partition('${d.toISOString().slice(0, 10)}'::date)`);
    }
    // 120,000 messages in 10 spaces over 12 months; the busy space has 60,000 of them. One in three is a reply.
    await prisma.$executeRawUnsafe(`
      WITH base AS (
        SELECT n, gen_random_uuid() AS id, now() - ((120000 - n) * interval '4 minutes 20 seconds') AS at,
          CASE WHEN n % 2 = 0 THEN 1 ELSE 2 + (n % 9) END AS sp FROM generate_series(1, 120000) n)
      INSERT INTO "community_messages" ("id","created_at","workspace_id","cohort_id","scope","kind","sender_id","body","updated_at")
      SELECT id, at, '${ws}'::uuid, (ARRAY[${spaces.map((s) => `'${s}'`).join(',')}]::uuid[])[sp], 'cohort', 'text',
        (ARRAY[${kids.map((k) => `'${k}'`).join(',')}]::text[])[1 + (n % 45)], 'words', at FROM base`);
    await prisma.$executeRawUnsafe(`
      WITH r AS (SELECT id, created_at, cohort_id, row_number() OVER (PARTITION BY cohort_id ORDER BY created_at) AS k FROM "community_messages" WHERE "body" = 'words'),
      p AS (SELECT a.id AS kid, a.created_at AS kat, b.id AS pid, b.created_at AS pat FROM r a JOIN r b ON b.cohort_id = a.cohort_id AND b.k = a.k - 1 - (a.k % 3) WHERE a.k % 3 <> 0 AND a.k % 3 = 1 AND b.k % 3 <> 1)
      UPDATE "community_messages" m SET "parent_message_id" = p.pid, "parent_message_at" = p.pat FROM p WHERE m.id = p.kid AND m.created_at = p.kat`);
    const top = (await prisma.communityMessage.findMany({ where: { cohort_id: S, parent_message_id: null, body: 'words' }, orderBy: { created_at: 'desc' }, take: 50 }));
    // 200 replies under one of the newest first messages, and every client reacts twice to each of the newest 50.
    await prisma.communityMessage.createMany({ data: Array.from({ length: 200 }, (_, i) => ({ workspace_id: ws, cohort_id: S, scope: 'cohort' as const, sender_id: kids[i % 45], body: 'answer', parent_message_id: top[10].id, parent_message_at: top[10].created_at, created_at: new Date(top[10].created_at.getTime() + 1000 + i) })) });
    const react = async (ms: Array<{ id: string }>) => prisma.communityResponse.createMany({ data: ms.flatMap((m) => kids.flatMap((k) => [LIKE, STRONG].map((e) => ({ workspace_id: ws, target_type: 'message' as const, target_id: m.id, user_id: k, response_kind: e })))) });
    await react(top);
    // 60,000 more reactions over the year.
    await prisma.$executeRawUnsafe(`INSERT INTO "community_responses" ("id","workspace_id","target_type","target_id","user_id","response_kind")
      SELECT gen_random_uuid(), '${ws}'::uuid, 'message', id, '${kids[0]}', '${PARTY}' FROM "community_messages" WHERE "body" = 'words' ORDER BY random() LIMIT 60000`);
    await prisma.$executeRawUnsafe('ANALYZE "community_messages"');
    await prisma.$executeRawUnsafe('ANALYZE "community_responses"');

    const viewer = U(kids[1]);
    const bare = mk(Object.assign(Object.create(repo), { reactionsFor: async () => [], repliesTo: async () => [] }));
    const timed = async (svc: CommunityMessagesService, q: object) => {
      const ts: number[] = []; let n = 0;
      for (let i = 0; i < 9; i += 1) { log.length = 0; const t = process.hrtime.bigint(); await svc.list(viewer, S, q); ts.push(Number(process.hrtime.bigint() - t) / 1e6); n = log.length; }
      return `${ts.sort((x, y) => x - y)[4].toFixed(1)} ms, ${n} statements`;
    };
    const oldest = (await prisma.communityMessage.findMany({ where: { cohort_id: S, body: 'words' }, orderBy: { created_at: 'asc' }, take: 60 }))[59].created_at.toISOString();
    for (const [name, q] of [['newest 30', { limit: '30' }], ['newest 50', { limit: '50' }], ['newest 100', { limit: '100' }], ['the oldest page of the year', { limit: '50', before: oldest }]] as const)
      note(`${name}: with the numbers ${await timed(chat, q)}; without ${await timed(bare, q)}`);
    const big = (await chat.getOne(viewer, top[10].id)).message;
    expect(big.reply_count).toBeGreaterThanOrEqual(200);
    expect(big.reactions!.find((r) => r.emoji === LIKE)).toEqual({ emoji: LIKE, count: 45, reacted_by_me: true });
    // On chance pages: the count is what a plain count of the live replies says, wherever the replies stand.
    for (const before of [undefined, oldest, new Date(Date.now() - 100 * 86400000).toISOString()]) {
      const page = (await chat.list(viewer, S, { limit: '50', ...(before ? { before } : {}) })).messages;
      for (const m of page.filter((x) => !x.deleted)) {
        const rows = m.parent_message_id ? [] : await prisma.communityMessage.findMany({ where: { parent_message_id: m.id, deleted_at: null }, orderBy: { created_at: 'desc' }, select: { created_at: true } });
        expect([m.reply_count, m.last_reply_at]).toEqual([rows.length, rows[0]?.created_at.toISOString() ?? null]);
      }
    }
    // The plans of the two reads, for the newest and the oldest page.
    for (const [name, q] of [['newest', { limit: '50' }], ['oldest', { limit: '50', before: oldest }]] as const) {
      log.length = 0;
      await chat.list(viewer, S, q);
      for (const e of [log.find((x) => /GROUP BY/.test(x.q) && /community_messages/.test(x.q)), log.find((x) => /community_responses/.test(x.q))]) {
        // The logged values: "text", numbers, null and bare "2026-01-01 00:00:00.123 UTC" times.
        const ps = [...e!.p.matchAll(/"((?:[^"\\]|\\.)*)"|(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)? UTC)|(-?\d+)|null/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? null);
        let i = 0;
        const sql = e!.q.replace(/\$(\d+)/g, (_m, d) => { i += 1; const x = ps[Number(d) - 1]; return x === null || x === undefined ? 'NULL' : /^\d+$/.test(x) ? x : `'${x}'`; });
        if (i !== ps.length) note(`values ${ps.length}, places ${i}: ${e!.p.slice(0, 160)}`);
        const plan = await prisma.$queryRawUnsafe<Array<Record<string, string>>>(`EXPLAIN (ANALYZE, BUFFERS, SUMMARY) ${sql}`);
        const text = plan.map((p) => p['QUERY PLAN']);
        note(`${name} ${/GROUP BY/.test(e!.q) ? 'replies' : 'reactions'} (${i} values):`);
        for (const l of text.filter((l) => /Scan|Execution|Planning Time|Subplans|Aggregate/.test(l) && !/never executed/.test(l)).slice(0, 24)) note(`   ${l.trim().slice(0, 190)}`);
        expect(text.join('\n')).not.toMatch(/Seq Scan on community_responses/);
      }
    }
  }, 280000);
});
