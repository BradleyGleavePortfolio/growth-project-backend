// Review seat LO, growth-project-backend#1475 round 1: a day of answers, live. Not for merging.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'crypto';
import { Prisma, PrismaClient, type User } from '@prisma/client';
import { CommunityActivityService } from '../../src/community/activity/community-activity.service';
import { CommunityAccessService } from '../../src/community/community-access.service';
import type { CommunityImageStore } from '../../src/community/images/community-image-store';
import { CommunityLeaveMuteService } from '../../src/community/leave-mute/community-leave-mute.service';
import { CommunityMessagesRepository } from '../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../src/community/messages/community-messages.service';
import type { CommunityNotificationsService } from '../../src/community/notifications/community-notifications.service';
import type { PlanContextService } from '../../src/community/plan-context/plan-context.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { CommunitySpacePushService } from '../../src/community/space-push/community-space-push.service';
import {
  communityTabUnread,
  CommunitySpaceReadsService,
  spaceUnreadCounts,
} from '../../src/community/space-reads/community-space-reads.service';
import { CommunityThreadsService } from '../../src/community/threads/community-threads.service';
import type { NotificationsService } from '../../src/notifications/notifications.service';
import type { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';
import { CommunityActivityService as OldActivityService } from './lo-old-activity';

const DB_URL = liveTestDatabaseUrl();
jest.setTimeout(600_000);

(DB_URL ? describe : describe.skip)('LO: a day of answers (live)', () => {
  const statements: string[] = [];
  const raw: Prisma.Sql[] = [];
  const prisma = new PrismaClient({
    datasources: { db: { url: DB_URL } },
    log: [{ emit: 'event', level: 'query' }],
  });
  prisma.$on('query', (e: { query: string }) => void statements.push(e.query));
  const db = stub<PrismaService>(prisma);
  // The same client, keeping each raw read so its plan can be asked for afterwards.
  const kept = new Proxy(prisma, {
    get(t, k) {
      if (k === '$queryRaw')
        return (s: TemplateStringsArray, ...v: unknown[]) => {
          const q = Prisma.sql(s, ...(v as Prisma.Sql[]));
          raw.push(q);
          return t.$queryRaw(q);
        };
      return Reflect.get(t, k);
    },
  });
  const access = new CommunityAccessService(db);
  const safety = new CommunitySafetyService(db);
  const repo = new CommunityMessagesRepository(db);
  const realtime = stub<CommunityRealtimeService>({
    broadcastCommunityEvent: async () => undefined,
    onSpaceMessageStored: () => undefined,
  });
  const chat = new CommunityMessagesService(
    access, repo, realtime, stub<PlanContextService>({}), safety,
    stub<CommunityNotificationsService>({ pushEnabled: () => false }),
    stub<CommunityImageStore>({}),
  );
  const threads = new CommunityThreadsService(db, access, safety, chat, repo);
  const threadsKept = new CommunityThreadsService(stub<PrismaService>(kept), access, safety, chat, repo);
  const activity = new CommunityActivityService(db, safety);
  const activityKept = new CommunityActivityService(stub<PrismaService>(kept), safety);
  const before = new OldActivityService(db, safety);
  const reads = new CommunitySpaceReadsService(db, access, safety);
  const quiet = new CommunityLeaveMuteService(db, access, safety, realtime);
  const rung = jest.fn((_p: { user_id: string }) => undefined);
  const push = new CommunitySpacePushService(
    db,
    stub<NotificationsService>({ sendPush: async (p: { user_id: string }) => rung(p) }),
    realtime,
  );

  const KEYS = ['C', 'D', 'K', 'M', 'B', 'J', 'H', 'E', 'F', 'G'] as const;
  type Key = (typeof KEYS)[number];
  const names = ['Cora Coach', 'Dan Coach', 'Kim Lund', 'Maya Moss', 'Ben Stone', 'Jordan Hart', 'Hal Pike', 'Eve Ash', 'Fay Oak', 'Gus Elm'];
  const id = Object.fromEntries(KEYS.map((k) => [k, randomUUID()])) as Record<Key, string>;
  const role = (k: Key) => (k === 'C' || k === 'D' ? 'coach' : 'student');
  const coachOf = (k: Key) => (role(k) === 'coach' ? null : id.C);
  const user = (k: Key) => stub<User>({ id: id[k], role: role(k), coach_id: coachOf(k) });
  const ws = randomUUID();
  const all = randomUUID();
  const two = randomUUID();
  const news = randomUUID();
  const log: string[] = [];
  const told = (s: string) => void log.push(s);

  const send = (k: Key, space: string, words: string, to?: string, box?: boolean) =>
    chat
      .send(user(k), space, words, undefined, to, undefined, undefined, undefined, undefined,
        box === undefined ? undefined : { also_to_space: box })
      .then((r) => r.message.id);
  const list = (k: Key, q: object = {}) => threads.list(user(k), q);
  const newOf = async (k: Key, t: string) =>
    (await list(k)).threads.find((x) => x.thread_message_id === t)?.new_count;
  const channel = async (k: Key, s: string) =>
    (await chat.list(user(k), s, { view: 'channel' })).messages;
  const plain = async (k: Key, s: string) => (await chat.list(user(k), s, {})).messages;
  const act = (k: Key) => activity.list(user(k), { limit: '50' });
  const ringing = async (m: string) => {
    rung.mockClear();
    await push.messageStored(m);
    return rung.mock.calls.map(([p]) => KEYS.find((k) => id[k] === p.user_id)).sort();
  };
  const tab = (k: Key) =>
    communityTabUnread(db, id[k], [{ id: all, kind: 'chat' }, { id: news, kind: 'announcement' }]);
  const number = async (k: Key, s: string) => (await spaceUnreadCounts(db, id[k], [s])).get(s);

  beforeAll(async () => {
    process.env.FEATURE_COMMUNITY_SPACE_PUSH = 'true';
    process.env.FEATURE_COMMUNITY_MENTIONS = 'true';
    for (const [i, k] of KEYS.entries())
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${id[k]}, ${randomUUID()}, ${`lo-${id[k]}`}, ${names[i]}, ${role(k)}::"Role", ${coachOf(k)})`;
    await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
      VALUES (${ws}::uuid, ${id.C}, 'LO workspace', ${`lo-${ws.slice(0, 8)}`}, now())`;
    for (const [s, name, kind] of [[all, 'Everyone', 'chat'], [two, 'Runners', 'chat'], [news, 'Announcements', 'announcement']] as const) {
      await prisma.communityCohort.create({
        data: { id: s, workspace_id: ws, name, kind, visibility: 'members', status: 'active', ...(kind === 'announcement' ? { posting_policy: 'coach' } : {}) },
      });
      for (const k of KEYS)
        if (role(k) === 'student')
          await prisma.communityMembership.create({
            data: { workspace_id: ws, cohort_id: s, user_id: id[k], role: 'student', status: 'active' },
          });
    }
  });
  beforeEach(async () => {
    await prisma.$executeRaw`DELETE FROM "community_messages"`;
    for (const t of ['community_thread_reads', 'community_thread_prefs', 'community_space_reads', 'community_activity_reads'])
      await prisma.$executeRawUnsafe(`DELETE FROM "${t}"`);
  });
  afterAll(async () => {
    process.stdout.write(`\nLO-LOG\n${log.join('\n')}\nLO-END\n`);
    await prisma.$disconnect();
  });

  it('1. two clients and the coach on new phones: ask, answer, read, answer again', async () => {
    const post = await send('C', news, 'Send your check in by Friday');
    expect(await number('K', news)).toBe(1);
    await reads.markRead(user('K'), news, post);
    const ask = await send('K', news, 'Is Saturday fine too?', post, false);
    expect(await ringing(ask)).toEqual(['C']);
    expect(await list('C')).toMatchObject({ new_threads: 1, threads: [{ thread_message_id: post, new_count: 1, reply_count: 1, space: { kind: 'announcement' }, last_reply_author: { name: 'Kim' } }] });
    expect(await number('M', news)).toBe(1); // the post alone, not the question
    const open = await threads.page(user('C'), post, {});
    expect(open.replies.map((r) => r.id)).toEqual([ask]);
    await threads.markRead(user('C'), post, { message_id: ask });
    expect((await list('C')).new_threads).toBe(0);
    // The coach answers Kim, box off and then on.
    const quietly = await send('C', news, 'Yes, until noon', ask, false);
    told(`coach answers in the own announcement, box off: rings ${JSON.stringify(await ringing(quietly))}, Kim: number ${await number('K', news)}, tab ${await tab('K')}, threads ${(await list('K')).new_threads}, activity ${(await act('K')).unread_count}`);
    const loud = await send('C', news, 'And Sunday by ten', ask, true);
    told(`the same, box on: rings ${JSON.stringify(await ringing(loud))}, Kim: number ${await number('K', news)}, tab ${await tab('K')}, threads ${(await list('K')).new_threads}, activity ${(await act('K')).unread_count}`);
    expect(await newOf('K', post)).toBe(2);
    await threads.markRead(user('K'), post, { message_id: loud });
    expect(await newOf('K', post)).toBe(0);
    expect((await act('K')).items.filter((i) => i.unread)).toEqual([]);
    // Maya, not in it: never in Maya's list; the space shows the post and the reply that was also sent.
    expect((await list('M')).threads).toEqual([]);
    expect((await channel('M', news)).map((m) => m.id)).toEqual([loud, post]);
    // Everyone: Kim asks, Maya answers, Kim answers Maya, default settings.
    const sunday = await send('K', all, 'Who trains on Sunday?');
    const me = await send('M', all, 'Me', sunday, false);
    expect(await ringing(me)).toEqual(['K']);
    const when = await send('K', all, 'Which time?', me, false);
    told(`Kim answers Maya in Kim's thread, box off, default setting: rings ${JSON.stringify(await ringing(when))}, Maya: number ${await number('M', all)}, tab ${await tab('M')}, threads ${(await list('M')).new_threads}`);
    await reads.setNotify(user('M'), all, { notify_mode: 'all' });
    told(`the same with Maya on All messages: rings ${JSON.stringify(await ringing(when))}; sent to the space as well: ${JSON.stringify(await ringing(await send('K', all, 'At nine?', me, true)))}`);
  });

  it('2. the asker on a phone that is out today, the coach on a new one', async () => {
    const ask = await send('K', all, 'Can I swap leg day?');
    await reads.markRead(user('K'), all, ask);
    const answer = await send('C', all, 'Yes, take Thursday', ask, false);
    // What the old phone draws and asks for.
    const rows = await plain('K', all);
    expect(rows[0]).toMatchObject({ id: answer, parent: { id: ask, gone: false } });
    told(`old phone, answer in the thread alone: on its page ${rows.some((r) => r.id === answer)}, space number ${await number('K', all)}, tab ${await tab('K')}, rings ${JSON.stringify(await ringing(answer))}`);
    await reads.markRead(user('K'), all, rows[0].id); // it marks the newest row it drew
    const after = await act('K');
    told(`old phone after reading that row in the chat: Activity ${after.unread_count} unread, row unread ${after.items[0]?.unread}; later on the new phone: Threads ${(await list('K')).new_threads} new`);
    const also = await send('C', all, 'Or Friday', ask, true);
    await reads.markRead(user('K'), all, also);
    told(`the same for a reply that also stands in the space: new in the thread ${await newOf('K', ask)}`);
  });

  it('3. the first message goes, its replies stood in the thread alone', async () => {
    for (const by of ['K', 'C'] as const) {
      const ask = await send('K', all, 'Who has a spare mat?');
      const m = await send('M', all, 'I have two', ask, false);
      const b = await send('B', all, 'Me as well', ask, false);
      await chat.remove(user(by), ask);
      const ch = await channel('M', all);
      const root = ch.find((r) => r.id === ask);
      told(`first message ${by === 'K' ? 'deleted by its author' : 'removed by the coach'}: channel has it ${!!root} (reply_count ${root?.reply_count ?? '-'}), channel has the answers ${ch.some((r) => r.id === m || r.id === b)}, Threads of Maya ${(await list('M')).threads.length}, Activity of Maya ${(await act('M')).items.filter((i) => i.thread_message_id === ask).length}, plain page ${(await plain('M', all)).filter((r) => r.id === m || r.id === b).length}, page of the thread ${(await threads.page(user('M'), ask, {})).replies.length}`);
      await prisma.$executeRaw`DELETE FROM "community_messages"`;
    }
  });

  it('4. left and came back; read here, seen there; a deleted reply', async () => {
    const ask = await send('K', two, 'Sunday run?');
    const a = await send('M', two, 'Yes', ask, false);
    expect(await newOf('K', ask)).toBe(1);
    await threads.markRead(user('K'), a, { message_id: a }); // phone one
    expect((await list('K')).new_threads).toBe(0); // phone two asks
    const b = await send('B', two, 'Wrong thread', ask, false);
    expect(await newOf('K', ask)).toBe(1);
    await chat.remove(user('B'), b);
    expect(await newOf('K', ask)).toBe(0);
    await expect(threads.markRead(user('K'), ask, { message_id: b })).rejects.toMatchObject({ status: 404 });
    await quiet.leave(user('K'), two);
    expect((await list('K')).threads).toEqual([]);
    const away = await send('M', two, 'While Kim is away', ask, false);
    expect(await ringing(away)).toEqual([]);
    await quiet.join(user('K'), two);
    expect(await list('K')).toMatchObject({ new_threads: 0, threads: [{ reply_count: 2, new_count: 0 }] });
    await prisma.communityWorkspaceBan.create({ data: { workspace_id: ws, user_id: id.K, banned_by_id: id.C } });
    expect((await list('K')).threads).toEqual([]);
    await expect(threads.page(user('K'), ask, {})).rejects.toMatchObject({ status: 404 });
    expect((await list('M')).threads).toEqual([]); // Kim's words are gone for the others
    const rest = await threads.page(user('M'), ask, {});
    expect([rest.root, rest.replies.length, JSON.stringify(rest).includes('Sunday run'), JSON.stringify(rest).includes('Kim Lund')]).toEqual([null, 2, false, false]);
    await prisma.communityWorkspaceBan.deleteMany({});
    expect((await list('M')).threads).toHaveLength(1);
  });

  it('5. Activity before and after: every page, mark and badge the same over random talk', async () => {
    let seed = 20271475;
    const rnd = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(l: readonly T[]) => l[Math.floor(rnd() * l.length)];
    const crowd = KEYS.filter((k) => k !== 'D');
    let compared = 0;
    let marks = 0;
    for (let round = 0; round < 3; round++) {
      await prisma.$executeRaw`DELETE FROM "community_messages"`;
      const t0 = Date.now() - 40 * 86400_000;
      const firsts: { id: string; at: Date; space: string }[] = [];
      const data: Prisma.CommunityMessageCreateManyInput[] = [];
      for (let i = 0; i < 1500; i++) {
        const at = new Date(t0 + i * 2300_000);
        const root = rnd() < 0.65 && firsts.length ? pick(firsts.slice(-60)) : null;
        const mid = randomUUID();
        const space = root?.space ?? pick([all, two, news]);
        data.push({
          id: mid, workspace_id: ws, cohort_id: space, scope: 'cohort',
          sender_id: id[!root && space === news ? 'C' : pick(crowd)], body: `words ${i}`, created_at: at,
          ...(rnd() < 0.06 ? { deleted_at: at } : {}),
          ...(root ? { parent_message_id: root.id, parent_message_at: root.at } : {}),
        });
        if (!root) firsts.push({ id: mid, at, space });
      }
      await prisma.communityMessage.createMany({ data });
      for (const k of crowd) {
        for (const f of firsts)
          if (rnd() < 0.05)
            await prisma.communityThreadPref.create({
              data: { user_id: id[k], thread_message_id: f.id, cohort_id: f.space, state: pick(['muted', 'left', 'followed']), since: new Date(f.at.getTime() + rnd() * 86400_000 * 4) },
            });
        for (const s of [all, two, news])
          if (rnd() < 0.7)
            await prisma.communitySpaceRead.create({
              data: { user_id: id[k], cohort_id: s, last_read_at: new Date(t0 + rnd() * 40 * 86400_000), ...(k !== 'C' && rnd() < 0.15 ? { notify_mode: 'mute_all' } : {}), ...(k !== 'C' && s !== news && rnd() < 0.1 ? { left_at: new Date() } : {}) },
            });
        if (rnd() < 0.4)
          await prisma.communityActivityRead.create({ data: { user_id: id[k], workspace_id: ws, last_read_at: new Date(t0 + rnd() * 30 * 86400_000) } });
      }
      await prisma.userBlock.create({ data: { blocker_id: id.M, blocked_id: id.H } });
      await prisma.userBlock.create({ data: { blocker_id: id.E, blocked_id: id.K } });
      await prisma.communityWorkspaceBan.create({ data: { workspace_id: ws, user_id: id.F, banned_by_id: id.C } });
      await prisma.user.update({ where: { id: id.G }, data: { coach_id: id.D } });
      for (const k of crowd)
        for (const filter of ['all', 'replies', 'mentions']) {
          let cursor: string | null = null;
          do {
            const q = { filter, limit: '50', ...(cursor ? { before: cursor } : {}) };
            const [was, is]: Awaited<ReturnType<typeof activity.list>>[] = [await before.list(user(k), q), await activity.list(user(k), q)];
            expect(is).toEqual(was);
            compared += is.items.length;
            marks += is.items.filter((i) => i.unread).length;
            cursor = is.next_before;
          } while (cursor);
        }
      await prisma.userBlock.deleteMany({});
      await prisma.communityWorkspaceBan.deleteMany({});
      await prisma.user.update({ where: { id: id.G }, data: { coach_id: id.C } });
      for (const t of ['community_thread_prefs', 'community_space_reads', 'community_activity_reads'])
        await prisma.$executeRawUnsafe(`DELETE FROM "${t}"`);
    }
    told(`Activity old and new: ${compared} rows equal, ${marks} of them unread`);
    expect(compared).toBeGreaterThan(1000);
  });

  it('6. a space of 100,000 messages, a person in 200 threads: times, plans, the count of statements, down and up', async () => {
    await prisma.$executeRaw`
      WITH t AS (
        INSERT INTO "community_messages" ("id", "workspace_id", "cohort_id", "scope", "sender_id", "body", "created_at", "updated_at")
        SELECT gen_random_uuid(), ${ws}::uuid, ${all}::uuid, 'cohort',
          CASE WHEN n % 500 = 0 THEN (ARRAY[${id.K}, ${id.M}])[1 + (n / 500) % 2] ELSE (ARRAY[${id.C}, ${id.M}, ${id.B}, ${id.J}, ${id.H}])[1 + n % 5] END,
          'First ' || n, now() - interval '88 days' + n * interval '76 seconds', now()
        FROM generate_series(1, 100000) n WHERE n % 500 = 0 OR n % 2 = 0 RETURNING "id", "created_at", "body")
      INSERT INTO "community_messages" ("id", "workspace_id", "cohort_id", "scope", "sender_id", "body", "created_at", "updated_at", "parent_message_id", "parent_message_at")
      SELECT gen_random_uuid(), ${ws}::uuid, ${all}::uuid, 'cohort',
        CASE WHEN substr(t."body", 7)::int % 500 = 0 THEN (ARRAY[${id.K}, ${id.M}, ${id.B}, ${id.J}])[1 + n % 4] ELSE (ARRAY[${id.M}, ${id.B}, ${id.J}, ${id.H}])[1 + n % 4] END,
        'Reply ' || n, t."created_at" + n * interval '1 minute', now(), t."id", t."created_at"
      FROM t CROSS JOIN generate_series(0, 9) n
      WHERE substr(t."body", 7)::int % 500 = 0 OR (substr(t."body", 7)::int % 10 = 0 AND n < 5)`;
    await prisma.$executeRawUnsafe('ANALYZE "community_messages"');
    const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "community_messages"`;
    const first = (await list('K', { limit: '1' })).threads[0];
    const time = async (what: string, work: () => Promise<unknown>, times = 12) => {
      const ms: number[] = [];
      for (let i = 0; i < times; i++) {
        const t = performance.now();
        await work();
        ms.push(performance.now() - t);
      }
      ms.sort((a, b) => a - b);
      told(`${what}: middle ${ms[times >> 1].toFixed(0)} ms, most ${ms[times - 1].toFixed(0)} ms`);
    };
    told(`messages in the space ${n}; threads new to Kim ${(await list('K')).new_threads}`);
    await time('list 30', () => list('K'));
    await time('list 50', () => list('K', { limit: '50' }));
    await time('one thread', () => threads.page(user('K'), first.thread_message_id, {}));
    await time('mark', () => threads.markRead(user('K'), first.thread_message_id, { message_id: first.thread_message_id }));
    await time('channel page', () => chat.list(user('K'), all, { view: 'channel' }));
    await time('Activity now', () => act('K'));
    await time('Activity before', () => before.list(user('K'), { limit: '50' }), 5);
    await time('list 30 for the coach, who wrote a tenth of all first messages', () => list('C'));
    raw.length = 0;
    await threadsKept.list(user('K'), {});
    await activityKept.list(user('K'), {});
    for (const q of raw) {
      const plan = await prisma.$queryRaw<{ 'QUERY PLAN': string }[]>(Prisma.sql`EXPLAIN (ANALYZE, BUFFERS) ${q}`);
      const text = plan.map((p) => p['QUERY PLAN']);
      told(`PLAN ${q.strings.join('?').replace(/\s+/g, ' ').slice(0, 90)}`);
      for (const l of text)
        if (/Execution Time|Seq Scan on community_messages|Seq Scan on "?community_m|Index .*community_messages/.test(l) || Number(/actual time=[\d.]+\.\.([\d.]+)/.exec(l)?.[1] ?? 0) > 25) told(l.slice(0, 170));
    }
    // The unexplained red: the count of statements with and without the wait for the last one.
    const seen: Record<string, Record<number, number>> = { asked: {}, waited: {} };
    for (let i = 0; i < 60; i++)
      for (const how of ['asked', 'waited'] as const) {
        statements.length = 0;
        await list('K', { limit: String(i % 2 ? 5 : 50) });
        if (how === 'waited') {
          await prisma.$queryRaw`SELECT 'end of list'`;
          while (!statements.some((s) => s.includes('end of list'))) await new Promise((r) => setTimeout(r, 5));
        }
        const c = statements.length;
        seen[how][c] = (seen[how][c] ?? 0) + 1;
        await new Promise((r) => setTimeout(r, 20));
      }
    told(`statements of one list, count: times ${JSON.stringify(seen)}`);
    // Down and up again on these rows.
    const alone = await send('M', all, 'In the thread alone', first.thread_message_id, false);
    const dir = 'prisma/migrations/20270502015400_community_thread_reads';
    const run = (f: string) => {
      const t = performance.now();
      const out = execFileSync('psql', [String(DB_URL), '-Xq', '-v', 'ON_ERROR_STOP=1', '-f', `${dir}/${f}`], { encoding: 'utf8', stdio: 'pipe' });
      return `${(performance.now() - t).toFixed(0)} ms${out ? ` ${out}` : ''}`;
    };
    const wasList = await list('K', { limit: '50' });
    told(`down: ${run('down.sql')}`);
    const left = await prisma.$queryRaw<{ n: number }[]>`SELECT (SELECT count(*) FROM information_schema.columns WHERE table_name = 'community_messages' AND column_name = 'in_space')::int
      + (SELECT count(*) FROM pg_class WHERE relname IN ('community_thread_reads', 'community_messages_parent_message_id_created_at_idx'))::int AS n`;
    expect(left[0].n).toBe(0);
    told(`up again: ${run('migration.sql')}`);
    let twice = 'taken';
    try { run('migration.sql'); } catch { twice = 'refused, nothing changed'; }
    told(`up a second time: ${twice}`);
    const row = await prisma.communityMessage.findFirstOrThrow({ where: { id: alone } });
    expect(row.in_space).toBe(true);
    const isList = await list('K', { limit: '50' });
    expect(isList.threads.map((t) => [t.thread_message_id, t.reply_count])).toEqual(wasList.threads.map((t) => [t.thread_message_id, t.reply_count]));
    expect(await prisma.communityThreadRead.count()).toBe(0);
  });
});
