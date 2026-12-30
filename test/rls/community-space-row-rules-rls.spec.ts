// SPACE-ROW-RULES-BE: the database checks that a message's space and community belong together, and the same for a voice
// note. SPACE-ROW-RULES-2-BE: the same for every other row that names both (OTHERS below). Live on the replayed migration chain, at the row rules themselves: every write here runs as role authenticated,
// for the nine kinds of people a community knows, and is rolled back.
import { randomUUID } from 'crypto';
import { Prisma, PrismaClient, type Role } from '@prisma/client';
import { insertLiveUsers } from '../community/_support/community-live-seed';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'community-space-row-rules-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

/** The nine kinds of people, coaches first: clients reference them. */
const PEOPLE = {
  coach: ['coach', null],
  anotherCoach: ['coach', null],
  platformOwner: ['owner', null],
  teamMember: ['coach', null],
  client: ['student', 'coach'],
  movedClient: ['student', 'anotherCoach'],
  bannedClient: ['student', 'coach'],
  linkPerson: ['student', null],
  leftClient: ['student', 'coach'],
} as const satisfies Record<string, readonly [Role, string | null]>;
type Key = keyof typeof PEOPLE;
const KEYS = Object.keys(PEOPLE) as Key[];
const DENIED = '42501';
class RollBack extends Error {}

(DB_URL ? describe : describe.skip)('the space and the community of a row belong together', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const run = randomUUID().slice(0, 8);
  const id = Object.fromEntries(KEYS.map((k) => [k, randomUUID()])) as Record<Key, string>;
  /** Two communities, the coach's and another coach's, each with a space for its clients and an open one. */
  const home = { ws: randomUUID(), every: randomUUID(), open: randomUUID() };
  const other = { ws: randomUUID(), every: randomUUID(), open: randomUUID() };
  const TOGETHER = [
    [home.ws, home.every],
    [home.ws, home.open],
    [other.ws, other.every],
    [other.ws, other.open],
  ] as const;
  const APART = [
    [home.ws, other.every],
    [home.ws, other.open],
    [other.ws, home.every],
    [other.ws, home.open],
  ] as const;

  /** A client of the coach who sits in no space yet: the one a new membership is for. */
  const newcomer = randomUUID();

  type Tx = Prisma.TransactionClient;
  /** What one write by this person gives: the number of rows it wrote, or the code it is refused with. */
  const write = async (
    k: Key,
    work: (tx: Tx) => Promise<number>,
    before: (tx: Tx) => Promise<unknown> = async () => undefined,
  ): Promise<number | string> => {
    let wrote = 0;
    try {
      await prisma.$transaction(async (tx: Tx) => {
        await before(tx);
        await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, id[k]);
        wrote = await work(tx);
        throw new RollBack();
      });
    } catch (e) {
      if (e instanceof RollBack) return wrote;
      const err = e as { code?: string; meta?: { code?: string } };
      return String(err.code === 'P2010' ? err.meta?.code : err.code);
    }
    return wrote;
  };
  const say = (
    by: Key,
    ws: string,
    at: string | null,
    o: { title?: string; id?: string; plan?: string } = {},
  ) => Prisma.sql`
    INSERT INTO "community_messages" ("id", "workspace_id", "cohort_id", "scope", "sender_id", "body", "title", "plan_context_type", "plan_context_id", "updated_at")
    VALUES (${o.id ?? randomUUID()}::uuid, ${ws}::uuid, ${at}::uuid, 'cohort', ${id[by]}, 'Hello', ${o.title ?? null},
      ${o.plan ?? null}, ${o.plan ? randomUUID() : null}::uuid, now())`;
  const talk = (
    by: Key,
    ws: string,
    at: string | null,
    noteId: string = randomUUID(),
  ) => Prisma.sql`
    INSERT INTO "community_voice_notes" ("id", "workspace_id", "cohort_id", "author_id", "storage_key", "duration_ms", "bytes", "mime_type")
    VALUES (${noteId}::uuid, ${ws}::uuid, ${at}::uuid, ${id[by]}, ${`k-${noteId}`}, 1000, 1000, 'audio/mp4')`;
  /** One answer per pair for each of the nine. */
  const each = async (
    pairs: ReadonlyArray<readonly [string, string]>,
    ask: (k: Key, ws: string, at: string) => Promise<number | string>,
  ) => {
    const said: Partial<Record<Key, Array<number | string>>> = {};
    for (const k of KEYS) {
      const row: Array<number | string> = [];
      for (const [ws, at] of pairs) row.push(await ask(k, ws, at));
      said[k] = row;
    }
    return said;
  };
  const everybody = (row: Array<number | string>) => Object.fromEntries(KEYS.map((k) => [k, row]));
  const NO = everybody([DENIED, DENIED, DENIED, DENIED]);

  beforeAll(async () => {
    await insertLiveUsers(
      prisma,
      KEYS.map((k) => {
        const [role, coach] = PEOPLE[k];
        return [id[k], role, `Person ${k}`, coach && id[coach as Key]] as const;
      }),
    );
    await insertLiveUsers(prisma, [[newcomer, 'student', 'Person newcomer', id.coach]]);
    for (const [c, by, slug] of [
      [home, 'coach', `rows-${run}`],
      [other, 'anotherCoach', `rows-${run}-2`],
    ] as const) {
      await prisma.communityWorkspace.create({
        data: { id: c.ws, coach_id: id[by], name: 'Community', slug },
      });
      for (const [space, visibility] of [
        [c.every, 'clients'],
        [c.open, 'public'],
      ] as const) {
        await prisma.communityCohort.create({
          data: { id: space, workspace_id: c.ws, name: visibility, status: 'active', visibility },
        });
      }
    }
    const seat = (
      k: Key,
      c: typeof home,
      at: string,
      role: 'coach' | 'student' = 'student',
      status: 'active' | 'removed' = 'active',
    ) =>
      prisma.communityMembership.create({
        data: { workspace_id: c.ws, cohort_id: at, user_id: id[k], role, status },
      });
    await seat('teamMember', home, home.every, 'coach');
    await seat('client', home, home.every);
    await seat('movedClient', home, home.every);
    await seat('movedClient', other, other.every);
    await seat('bannedClient', home, home.every, 'student', 'removed');
    await seat('leftClient', home, home.every);
    for (const c of [home, other]) {
      await seat('client', c, c.open);
      await seat('linkPerson', c, c.open);
    }
    await prisma.communityWorkspaceBan.create({
      data: { workspace_id: home.ws, user_id: id.bannedClient, banned_by_id: id.coach },
    });
    await prisma.communitySpaceRead.create({
      data: { cohort_id: home.every, user_id: id.leftClient, left_at: new Date() },
    });
  }, 60_000);

  afterAll(async () => {
    const both = { in: [home.ws, other.ws] };
    await prisma.communityWorkspaceBan.deleteMany({ where: { workspace_id: both } });
    await prisma.communityWorkspace.deleteMany({ where: { id: both } });
    await prisma.user.deleteMany({ where: { id: newcomer } });
    await prisma.user.updateMany({
      where: { id: { in: Object.values(id) } },
      data: { coach_id: null },
    });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(id) } } });
    await prisma.$disconnect();
  });

  it('a message goes in for the same people as before when its space is one of its community', async () => {
    expect(
      await each(TOGETHER, (k, ws, at) => write(k, (tx) => tx.$executeRaw(say(k, ws, at)))),
    ).toEqual({
      coach: [1, 1, DENIED, DENIED],
      anotherCoach: [DENIED, DENIED, 1, 1],
      platformOwner: [DENIED, DENIED, DENIED, DENIED],
      teamMember: [1, DENIED, DENIED, DENIED],
      client: [1, 1, DENIED, 1],
      movedClient: [DENIED, DENIED, 1, DENIED],
      bannedClient: [DENIED, DENIED, DENIED, DENIED],
      linkPerson: [DENIED, 1, DENIED, 1],
      leftClient: [1, DENIED, DENIED, DENIED],
    });
  }, 60_000);

  it('a message does not go in when they do not belong together, for any of the nine', async () => {
    expect(
      await each(APART, (k, ws, at) => write(k, (tx) => tx.$executeRaw(say(k, ws, at)))),
    ).toEqual(NO);
    expect(
      await each(APART, (k, ws, at) =>
        write(k, (tx) => tx.$executeRaw(say(k, ws, at, { title: 'A title' }))),
      ),
    ).toEqual(NO);
  }, 60_000);

  it('a message is changed as before, and never into a row whose two do not belong together', async () => {
    const m = randomUUID();
    const change = (k: Key, set: Prisma.Sql) =>
      write(
        k,
        (tx) => tx.$executeRaw`UPDATE "community_messages" SET ${set} WHERE "id" = ${m}::uuid`,
        (tx) => tx.$executeRaw(say(k, home.ws, home.every, { id: m })),
      );
    const words: Partial<Record<Key, number | string>> = {};
    for (const k of KEYS) words[k] = await change(k, Prisma.sql`"body" = 'Other words'`);
    expect(words).toEqual({
      coach: 1,
      anotherCoach: 0,
      platformOwner: 0,
      teamMember: 1,
      client: 1,
      movedClient: 0,
      bannedClient: 0,
      linkPerson: 0,
      leftClient: 1,
    });
    // A person whose words stand is refused; a person who may not change the row changes none.
    const refused = Object.fromEntries(KEYS.map((k) => [k, words[k] === 1 ? DENIED : 0]));
    for (const set of [
      Prisma.sql`"cohort_id" = ${other.open}::uuid`,
      Prisma.sql`"cohort_id" = ${other.every}::uuid`,
      Prisma.sql`"workspace_id" = ${other.ws}::uuid`,
      Prisma.sql`"cohort_id" = ${other.open}::uuid, "title" = 'A title'`,
    ]) {
      const moved: Partial<Record<Key, number | string>> = {};
      for (const k of KEYS) moved[k] = await change(k, set);
      expect(moved).toEqual(refused);
    }
  }, 60_000);

  it('a voice note: the coach writes and changes it as before, and only with a space of that community', async () => {
    expect(
      await each(TOGETHER, (k, ws, at) => write(k, (tx) => tx.$executeRaw(talk(k, ws, at)))),
    ).toEqual({
      ...everybody([DENIED, DENIED, DENIED, DENIED]),
      coach: [1, 1, DENIED, DENIED],
      anotherCoach: [DENIED, DENIED, 1, 1],
    });
    expect(
      await each(APART, (k, ws, at) => write(k, (tx) => tx.$executeRaw(talk(k, ws, at)))),
    ).toEqual(NO);
    const n = randomUUID();
    const change = (set: Prisma.Sql) =>
      write(
        'coach',
        (tx) => tx.$executeRaw`UPDATE "community_voice_notes" SET ${set} WHERE "id" = ${n}::uuid`,
        (tx) => tx.$executeRaw(talk('coach', home.ws, home.every, n)),
      );
    expect(await change(Prisma.sql`"duration_ms" = 2000`)).toBe(1);
    expect(await change(Prisma.sql`"cohort_id" = ${home.open}::uuid`)).toBe(1);
    expect(await change(Prisma.sql`"cohort_id" = ${other.open}::uuid`)).toBe(DENIED);
  }, 60_000);

  /** The other rows that name a space and a community: how the coach of a community writes one, and a change of words. */
  const member = (_by: Key, ws: string, at: string | null, rowId: string) => Prisma.sql`
    INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "updated_at")
    VALUES (${rowId}::uuid, ${ws}::uuid, ${at}::uuid, ${newcomer}, now())`;
  const event = (by: Key, ws: string, at: string | null, rowId: string) => Prisma.sql`
    INSERT INTO "community_events" ("id", "workspace_id", "cohort_id", "created_by_id", "title", "starts_at", "updated_at")
    VALUES (${rowId}::uuid, ${ws}::uuid, ${at}::uuid, ${id[by]}, 'Call', now(), now())`;
  const challenge = (by: Key, ws: string, at: string | null, rowId: string) => Prisma.sql`
    INSERT INTO "community_challenges" ("id", "workspace_id", "cohort_id", "created_by_id", "title", "updated_at")
    VALUES (${rowId}::uuid, ${ws}::uuid, ${at}::uuid, ${id[by]}, 'Steps', now())`;
  const post = (by: Key, ws: string, at: string | null, rowId: string) => Prisma.sql`
    INSERT INTO "community_posts" ("id", "workspace_id", "cohort_id", "scope", "author_id", "body", "updated_at")
    VALUES (${rowId}::uuid, ${ws}::uuid, ${at}::uuid, ${at ? 'cohort' : 'hall'}::"CommunityPostScope", ${id[by]}, 'Hello', now())`;
  const lesson = (by: Key, ws: string, at: string | null, rowId: string) => Prisma.sql`
    INSERT INTO "community_classroom_posts" ("id", "workspace_id", "cohort_id", "coach_id", "title", "body_markdown", "updated_at")
    VALUES (${rowId}::uuid, ${ws}::uuid, ${at}::uuid, ${id[by]}, 'Week 1', 'Hello', now())`;
  const found = (_by: Key, ws: string, at: string | null, rowId: string) => Prisma.sql`
    INSERT INTO "community_search_entries" ("id", "workspaceId", "cohortId", "kind", "targetId", "excerpt", "visibleToRoles")
    VALUES (${rowId}, ${ws}::uuid, ${at}::uuid, 'post', ${rowId}::uuid, 'Hello', '{coach}')`;
  const OTHERS = [
    ['a membership', 'community_memberships', member, `"notify_level" = 'all'`],
    ['an event', 'community_events', event, `"title" = 'Other words'`],
    ['a challenge', 'community_challenges', challenge, `"title" = 'Other words'`],
    ['a post', 'community_posts', post, `"body" = 'Other words'`],
    ['a lesson', 'community_classroom_posts', lesson, `"title" = 'Other words'`],
    ['a search entry', 'community_search_entries', found, `"excerpt" = 'Other words'`],
  ] as const;
  const COACHES = {
    ...everybody([DENIED, DENIED, DENIED, DENIED]),
    coach: [1, 1, DENIED, DENIED],
    anotherCoach: [DENIED, DENIED, 1, 1],
  };

  it.each(OTHERS)(
    '%s goes in for the same people as before when its space is one of its community, and for nobody when it is not',
    async (_name, _table, row) => {
      const put = (k: Key, ws: string, at: string) =>
        write(k, (tx) => tx.$executeRaw(row(k, ws, at, randomUUID())));
      expect(await each(TOGETHER, put)).toEqual(COACHES);
      expect(await each(APART, put)).toEqual(NO);
    },
    60_000,
  );

  it.each(OTHERS)(
    '%s is changed as before, and never into a row whose two do not belong together',
    async (_name, table, row, words) => {
      const [ws, at] =
        table === 'community_search_entries'
          ? ['workspaceId', 'cohortId']
          : ['workspace_id', 'cohort_id'];
      // The one row of its kind in the two communities, so the change names the new words or place only.
      const change = async (set: string) => {
        const said: Partial<Record<Key, number | string>> = {};
        for (const k of KEYS)
          said[k] = await write(
            k,
            (tx) => tx.$executeRawUnsafe(`UPDATE "${table}" SET ${set}`),
            async (tx) => {
              await tx.$executeRawUnsafe(
                `DELETE FROM "${table}" WHERE "${ws}" IN ('${home.ws}', '${other.ws}')`,
              );
              await tx.$executeRaw(row('coach', home.ws, home.every, randomUUID()));
            },
          );
        return said;
      };
      const only = (coach: number | string) => ({
        ...Object.fromEntries(KEYS.map((k) => [k, 0])),
        coach,
      });
      expect(await change(words)).toEqual(only(1));
      expect(await change(`"${at}" = '${home.open}'`)).toEqual(only(1));
      expect(await change(`"${at}" = '${other.open}'`)).toEqual(only(DENIED));
      expect(await change(`"${at}" = '${other.every}'`)).toEqual(only(DENIED));
      expect(await change(`"${ws}" = '${other.ws}'`)).toEqual(only(DENIED));
    },
    60_000,
  );

  it('an event, a challenge, a post, a lesson and a search entry that name no space are written as before', async () => {
    for (const [, table, row] of OTHERS) {
      if (table === 'community_memberships') continue; // a membership always names its space
      const said: Partial<Record<Key, number | string>> = {};
      for (const k of KEYS)
        said[k] = await write(k, (tx) => tx.$executeRaw(row(k, home.ws, null, randomUUID())));
      expect(said).toEqual({ ...Object.fromEntries(KEYS.map((k) => [k, DENIED])), coach: 1 });
    }
  }, 60_000);

  it('a row that names no space is written as before: a comment in the Hall, a direct message, a voice note', async () => {
    expect([
      await write('coach', (tx) =>
        tx.$executeRaw(say('coach', home.ws, null, { plan: 'community_post_comment' })),
      ),
      await write('coach', (tx) => tx.$executeRaw(talk('coach', home.ws, null))),
      await write(
        'client',
        (tx) => tx.$executeRaw`
          INSERT INTO "community_messages" ("id", "workspace_id", "scope", "sender_id", "recipient_user_id", "dm_key", "body", "updated_at")
          VALUES (${randomUUID()}::uuid, ${home.ws}::uuid, 'dm', ${id.client}, ${id.coach}, ${[id.client, id.coach].sort().join(':')}, 'Hello', now())`,
      ),
    ]).toEqual([1, 1, 1]);
  });

  it('a reaction names the community of its message, and nobody writes a pin directly', async () => {
    const m = randomUUID();
    const react = (ws: string) =>
      write(
        'client',
        (tx) => tx.$executeRaw`
          INSERT INTO "community_responses" ("id", "workspace_id", "target_type", "target_id", "user_id", "response_kind")
          VALUES (${randomUUID()}::uuid, ${ws}::uuid, 'message', ${m}::uuid, ${id.client}, 'fire')`,
        (tx) => tx.$executeRaw(say('coach', home.ws, home.every, { id: m })),
      );
    expect([await react(home.ws), await react(other.ws)]).toEqual([1, DENIED]);
    for (const at of [home.every, other.every]) {
      expect(
        await write(
          'coach',
          (tx) => tx.$executeRaw`
            INSERT INTO "community_space_pins" ("cohort_id", "message_id", "message_created_at", "pinned_by_id")
            VALUES (${at}::uuid, ${m}::uuid, now(), ${id.coach})`,
        ),
      ).toBe(DENIED);
    }
  });

  it('the check answers signed-in people and the server only', async () => {
    const may = await prisma.$queryRaw`
      SELECT has_function_privilege('anon', f, 'EXECUTE') AS "anon",
        has_function_privilege('authenticated', f, 'EXECUTE') AS "authenticated",
        has_function_privilege('service_role', f, 'EXECUTE') AS "service_role"
      FROM (SELECT 'app.community_space_in_workspace(uuid, uuid)'::regprocedure::oid AS f) x`;
    expect(may).toEqual([{ anon: false, authenticated: true, service_role: true }]);
  });
});
