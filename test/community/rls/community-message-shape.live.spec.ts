/**
 * B-610-7 (#610 fix round 5) live proof for community_messages_scope_shape_check
 * on a database migrated with the real chain (`prisma migrate deploy`, CI job
 * community-live-tests).
 *
 * Section 5 of 20270211000000 widened the check so comments on workspace-wide
 * posts / challenges (cohort_id NULL) can be stored. The first version let a
 * NULL discriminator turn the comment arm UNKNOWN, and a CHECK accepts
 * UNKNOWN, so a cohort-less UNTAGGED row slipped through. Every nullable
 * discriminator / id combination is inserted here as the migration owner
 * (constraints apply to every role) and must be refused with 23514 on this
 * exact constraint, while the legitimate shapes still insert.
 *
 * CHALLENGE-SHARE-FIX-BE: a person's yes to the board of a challenge for the
 * whole community is a cohort-less row too (community_challenge_optin). Its
 * migration is run here down and up again, each file as written, and the check
 * is read back from every partition.
 *
 * GATE: env-gated on COMMUNITY_TEST_DATABASE_URL (skips with a logged reason
 * when unset; never a silent pass).
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { Prisma, PrismaClient } from '@prisma/client';
import { liveDbUrl } from '../_support/community-db';
import { insertLiveUser } from '../_support/community-live-seed';

const itLive = liveDbUrl() ? describe : describe.skip;

if (!liveDbUrl()) {
  // eslint-disable-next-line no-console
  console.warn(
    '[community-message-shape] COMMUNITY_TEST_DATABASE_URL not set — live spec skipped.',
  );
}

const MIGRATIONS = join(__dirname, '..', '..', '..', 'prisma', 'migrations');
const CHECK = 'community_messages_scope_shape_check';
const SHARE = 'community_challenge_optin';

interface Shape {
  scope: 'cohort' | 'dm';
  cohort: boolean;
  dmKey: string | null;
  type: string | null;
  contextId: boolean;
}

itLive('community_messages scope-shape CHECK (live DB, B-610-7)', () => {
  let prisma: PrismaClient;
  const tag = randomUUID().slice(0, 8);
  const coachId = randomUUID();
  let wsId = '';
  let cohortId = '';

  async function insert(s: Shape): Promise<string> {
    const id = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO community_messages
        (id, workspace_id, cohort_id, scope, dm_key, sender_id, body,
         plan_context_type, plan_context_id, updated_at)
      VALUES
        (${id}::uuid, ${wsId}::uuid,
         ${s.cohort ? cohortId : null}::uuid,
         ${s.scope}::"CommunityMessageScope", ${s.dmKey}, ${coachId}, 'shape probe',
         ${s.type}, ${s.contextId ? randomUUID() : null}::uuid, now())`;
    return id;
  }

  async function expectRefused(s: Shape): Promise<void> {
    await expect(insert(s)).rejects.toThrow(new RegExp(`23514[^]*${CHECK}`));
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: liveDbUrl() as string } } });
    await prisma.$connect();
    await insertLiveUser(prisma, {
      id: coachId,
      role: 'coach',
      name: `Shape ${tag}`,
      coachId: null,
    });
    const ws = await prisma.communityWorkspace.create({
      data: { coach_id: coachId, name: `Shape ${tag}`, slug: `shape-${tag}` },
    });
    wsId = ws.id;
    const cohort = await prisma.communityCohort.create({
      data: { workspace_id: ws.id, name: `Shape cohort ${tag}` },
    });
    cohortId = cohort.id;
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.$executeRaw`DELETE FROM community_messages WHERE workspace_id = ${wsId}::uuid`;
    await prisma.$executeRaw`DELETE FROM community_cohorts WHERE workspace_id = ${wsId}::uuid`;
    await prisma.$executeRaw`DELETE FROM community_workspaces WHERE id = ${wsId}::uuid`;
    await prisma.$executeRaw`DELETE FROM "User" WHERE id = ${coachId}`;
    await prisma.$disconnect();
  });

  /** The check as Postgres holds it on the table and on each of its partitions. */
  function checks(db: Prisma.TransactionClient = prisma) {
    return db.$queryRaw<Array<{ part: string; def: string | null; proven: boolean | null }>>`
      SELECT t.oid::regclass::text AS part, pg_get_constraintdef(c.oid) AS def, c.convalidated AS proven
      FROM pg_class t LEFT JOIN pg_constraint c ON c.conrelid = t.oid AND c.conname = ${CHECK}
      WHERE t.oid = 'community_messages'::regclass
         OR t.oid IN (SELECT inhrelid FROM pg_inherits WHERE inhparent = 'community_messages'::regclass)
      ORDER BY 1`;
  }

  /** One file of the migration as written, in one transaction, as its BEGIN and COMMIT say. */
  async function run(file: 'migration.sql' | 'down.sql'): Promise<void> {
    const dir = readdirSync(MIGRATIONS).find((d) => d.endsWith('_challenge_share_shape'));
    const sql = readFileSync(
      join(MIGRATIONS, dir ?? 'missing_challenge_share_shape', file),
      'utf8',
    );
    const statements = sql
      .replace(/--.*$/gm, '')
      .split(';')
      .map((s) => s.trim())
      .filter((s) => s && !/^(BEGIN|COMMIT)$/.test(s));
    await prisma.$transaction(async (tx) => {
      for (const s of statements) await tx.$executeRawUnsafe(s);
    });
  }

  it('still stores every legitimate shape', async () => {
    // Plain cohort chat.
    await insert({ scope: 'cohort', cohort: true, dmKey: null, type: null, contextId: false });
    // Comment on a Hall post / workspace-wide challenge (no cohort).
    await insert({
      scope: 'cohort',
      cohort: false,
      dmKey: null,
      type: 'community_post_comment',
      contextId: true,
    });
    await insert({
      scope: 'cohort',
      cohort: false,
      dmKey: null,
      type: 'community_challenge_comment',
      contextId: true,
    });
    // DM.
    await insert({ scope: 'dm', cohort: false, dmKey: `dm:${tag}`, type: null, contextId: false });
  });

  it('SC-BE1: stores a plain text reply naming the first message of its thread', async () => {
    const root = await prisma.communityMessage.create({
      data: {
        workspace_id: wsId,
        cohort_id: cohortId,
        scope: 'cohort',
        sender_id: coachId,
        body: 'root',
      },
    });
    const reply = await prisma.communityMessage.create({
      data: {
        workspace_id: wsId,
        cohort_id: cohortId,
        scope: 'cohort',
        kind: 'text',
        sender_id: coachId,
        body: 'reply',
        parent_message_id: root.id,
        parent_message_at: root.created_at,
      },
    });
    expect(reply).toMatchObject({
      kind: 'text',
      plan_context_type: null,
      parent_message_id: root.id,
    });
    expect(reply.parent_message_at?.getTime()).toBe(root.created_at.getTime());
  });

  it('refuses the cohort-less untagged row the NULL discriminator used to admit', async () => {
    await expectRefused({
      scope: 'cohort',
      cohort: false,
      dmKey: null,
      type: null,
      contextId: true,
    });
  });

  it('refuses every other cohort-less shape that is not a tagged comment naming its parent', async () => {
    const refused: Shape[] = [
      { scope: 'cohort', cohort: false, dmKey: null, type: null, contextId: false },
      {
        scope: 'cohort',
        cohort: false,
        dmKey: null,
        type: 'community_post_comment',
        contextId: false,
      },
      { scope: 'cohort', cohort: false, dmKey: null, type: 'plan_week', contextId: true },
      { scope: 'cohort', cohort: false, dmKey: null, type: SHARE, contextId: false },
      { scope: 'cohort', cohort: false, dmKey: null, type: `${SHARE}_2`, contextId: true },
      { scope: 'cohort', cohort: false, dmKey: `dm:${tag}`, type: SHARE, contextId: true },
      { scope: 'dm', cohort: false, dmKey: null, type: SHARE, contextId: true },
      {
        scope: 'cohort',
        cohort: false,
        dmKey: `dm:${tag}`,
        type: 'community_post_comment',
        contextId: true,
      },
      { scope: 'cohort', cohort: true, dmKey: `dm:${tag}`, type: null, contextId: false },
      { scope: 'dm', cohort: true, dmKey: `dm:${tag}`, type: null, contextId: false },
      { scope: 'dm', cohort: false, dmKey: null, type: null, contextId: false },
      { scope: 'dm', cohort: false, dmKey: null, type: 'community_post_comment', contextId: true },
    ];
    for (const shape of refused) await expectRefused(shape);
  });

  it('stores a share on a challenge for everybody, on every partition, today and next year', async () => {
    await insert({ scope: 'cohort', cohort: false, dmKey: null, type: SHARE, contextId: true });

    const now = await checks();
    expect(now.length).toBeGreaterThan(1);
    expect(new Set(now.map((c) => c.def)).size).toBe(1);
    expect(now[0].def).toContain(`'${SHARE}'`);
    expect(now.every((c) => c.proven)).toBe(true);

    // A month that is made later takes the check from the table. Rolled back: the database stays as it was.
    const undo = new Error('undo');
    let later: Awaited<ReturnType<typeof checks>> = [];
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT community_messages_create_month_partition('2199-01-01'::date)`;
        later = await checks(tx);
        throw undo;
      }),
    ).rejects.toBe(undo);
    expect(later).toHaveLength(now.length + 1);
    expect(later).toContainEqual({ ...now[0], part: 'community_messages_2199_01' });
  });

  it('the migration goes down and up again on a database that holds shares', async () => {
    const share: Shape = {
      scope: 'cohort',
      cohort: false,
      dmKey: null,
      type: SHARE,
      contextId: true,
    };
    const forEverybody = await insert(share);
    const kept = [
      await insert({ ...share, cohort: true }),
      await insert({ ...share, type: 'community_challenge_comment' }),
      await insert({ scope: 'cohort', cohort: true, dmKey: null, type: null, contextId: false }),
      await insert({
        scope: 'dm',
        cohort: false,
        dmKey: `dm:${tag}`,
        type: null,
        contextId: false,
      }),
    ];
    const standing = async () =>
      (
        await prisma.communityMessage.findMany({
          where: { id: { in: [forEverybody, ...kept] } },
          select: { id: true },
        })
      ).map((m) => m.id);
    const up = await checks();

    await run('down.sql');
    // The check of before, word for word: the same one without the third word.
    const without = (def: string | null) =>
      def?.replace(`, '${SHARE}'::character varying`, '') ?? null;
    expect(without(up[0].def)).not.toBe(up[0].def);
    expect(await checks()).toEqual(up.map((c) => ({ ...c, def: without(c.def) })));
    expect((await standing()).sort()).toEqual([...kept].sort());
    await expectRefused(share);

    await run('migration.sql');
    expect(await checks()).toEqual(up);
    expect((await standing()).sort()).toEqual([...kept].sort());
    await insert(share);
  });
});
