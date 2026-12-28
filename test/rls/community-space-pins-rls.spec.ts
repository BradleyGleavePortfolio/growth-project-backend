// CHAT-PIN-BE (S2_c02_space, S2_k07_announce, S2_d2_announce), live on the replayed migration chain (20270502015300):
// the message a coach pins on top of a space, and an announcement's title. The real services on the real SQL: who may
// pin and who may read it, the pin and the message written together, the pin that goes with its message whoever hides
// it, Activity, the public link, the export, the account deletion, and the row security of the new table and column.
// Coach C: a members chat "chat" (V reads, K and H talk), an Announcements space "ann", a public space "pub". Coach D
// coaches X. O is the platform's owner role.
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
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('community-space-pins-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

type Key = 'C' | 'D' | 'O' | 'V' | 'K' | 'H' | 'X';
type Space = 'chat' | 'ann' | 'pub';
const PEOPLE: Key[] = ['C', 'D', 'O', 'V', 'K', 'H', 'X']; // coaches first: clients reference them
const COACH: Partial<Record<Key, Key>> = { V: 'C', K: 'C', H: 'C', X: 'D' };
const SPACES: Space[] = ['chat', 'ann', 'pub'];
const DENIED = '42501';
const MISSING = { response: { code: 'community.message.not_found' } };
const COACH_ONLY = { status: 403, response: { code: 'community.message.coach_only' } };

(DB_URL ? describe : describe.skip)(
  "CHAT-PIN-BE: the pin of a space and an announcement's title (live)",
  () => {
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

    // ── the pin ───────────────────────────────────────────────────────────

    it('the coach pins a message, a client reads it on the first page and on the space, and a second pin replaces it', async () => {
      const first = await say('C', 'Week 3 starts Monday', { title: 'Week 3' });
      const second = await say('K', 'Who is in?');
      expect(await seen('V')).toBeNull();
      const { pinned } = await pin('C', first.id);
      expect(pinned).toEqual({
        message_id: first.id,
        title: 'Week 3',
        excerpt: 'Week 3 starts Monday',
        kind: 'text',
        pinned_at: expect.any(String),
      });
      expect(await seen('V')).toEqual(pinned);
      const older = await chat.list(user('V'), space.chat, { before: new Date().toISOString() });
      expect(older).not.toHaveProperty('pinned');
      expect((await pin('C', second.id)).pinned).toMatchObject({
        message_id: second.id,
        title: null,
        excerpt: 'Who is in?',
      });
      expect(await seen('V')).toMatchObject({ message_id: second.id });
      expect(await stored()).toEqual([[second.id, id.C]]);
      expect(await pins.unpin(user('C'), space.chat)).toEqual({ pinned: null });
      expect(await pins.unpin(user('C'), space.chat)).toEqual({ pinned: null });
      expect(await seen('V')).toBeNull();
    });

    it('a pin and an unpin ring nobody, and the order and the pages of the chat stay', async () => {
      const m = await say('C', 'Bring a towel');
      const before = (await chat.list(user('V'), space.chat, {})).messages.map((r) => r.id);
      pings.mockClear();
      await pin('C', m.id);
      const after = await chat.list(user('V'), space.chat, {});
      expect(after.messages.map((r) => r.id)).toEqual(before);
      await pins.unpin(user('C'), space.chat);
      expect(pings).not.toHaveBeenCalled();
    });

    it('nobody but the coach of the space pins or takes a pin down', async () => {
      const kept = await say('C', 'Kept on top', { pin: true });
      const other = await say('K', 'Mine');
      await prisma.communityWorkspaceBan.create({
        data: { workspace_id: ws, user_id: id.H, banned_by_id: id.C },
      });
      try {
        for (const k of ['V', 'K', 'O'] as const) {
          await expect(pin(k, other.id)).rejects.toMatchObject(COACH_ONLY);
          await expect(pins.unpin(user(k), space.chat)).rejects.toMatchObject(COACH_ONLY);
        }
        for (const k of ['D', 'X', 'H'] as const) {
          await expect(pin(k, other.id)).rejects.toMatchObject({ status: 404, ...MISSING });
          await expect(pins.unpin(user(k), space.chat)).rejects.toMatchObject({
            status: 404,
            ...MISSING,
          });
        }
        expect(await stored()).toEqual([[kept.id, id.C]]);
      } finally {
        await prisma.communityWorkspaceBan.deleteMany({ where: { workspace_id: ws } });
      }
    });

    it('a reply, a deleted message, a message of another space, one of a person the coach blocked, an unknown id: 404', async () => {
      const kept = await say('C', 'Kept on top', { pin: true });
      const reply = await say('K', 'Me', { to: kept.id });
      const gone = await say('K', 'Never mind');
      await chat.remove(user('K'), gone.id);
      const elsewhere = await say('C', 'Elsewhere', { at: 'ann' });
      const hidden = await say('H', 'Hello');
      await prisma.userBlock.create({ data: { blocker_id: id.C, blocked_id: id.H } });
      try {
        for (const m of [reply.id, gone.id, elsewhere.id, hidden.id, randomUUID()])
          await expect(pin('C', m)).rejects.toMatchObject({ status: 404, ...MISSING });
      } finally {
        await prisma.userBlock.deleteMany({ where: { blocker_id: id.C } });
      }
      expect(await stored()).toEqual([[kept.id, id.C]]);
    });

    // ── a title, and message and pin together ─────────────────────────────

    it('a post with a title and pin: true is there with both, and a resend with its key makes no second one', async () => {
      const key = randomUUID();
      const ask = { at: 'ann', key, title: 'Week 3 starts Monday', pin: true } as const;
      const sent = await say('C', 'Bring your own bottle', ask);
      expect(sent).toMatchObject({ title: 'Week 3 starts Monday', body: 'Bring your own bottle' });
      expect(await seen('V', 'ann')).toMatchObject({
        message_id: sent.id,
        title: 'Week 3 starts Monday',
        excerpt: 'Bring your own bottle',
      });
      const next = await say('C', 'A newer one', { at: 'ann', pin: true });
      expect((await say('C', 'Bring your own bottle', ask)).id).toBe(sent.id);
      expect(await stored('ann')).toEqual([[next.id, id.C]]); // the resend takes no pin back
      await expect(
        say('C', 'Bring your own bottle', { ...ask, title: 'Week 4' }),
      ).rejects.toMatchObject({
        status: 409,
        response: { code: 'community.message.idempotency_key_reused' },
      });
      const page = (await chat.list(user('V'), space.ann, {})).messages;
      expect(page.map((m) => [m.id, m.title])).toEqual([
        [next.id, null],
        [sent.id, 'Week 3 starts Monday'],
        ...page.slice(2).map((m) => [m.id, m.title]),
      ]);
    });

    it('two first sends of one key at once: one message and one pin', async () => {
      const key = randomUUID();
      const both = await Promise.all(
        [db, db2].map((on) =>
          chatOn(on).send(
            user('C'),
            space.chat,
            'Once',
            undefined,
            undefined,
            undefined,
            undefined,
            key,
            undefined,
            {
              title: 'Only once',
              pin: true,
            },
          ),
        ),
      );
      expect(new Set(both.map((m) => m.message.id)).size).toBe(1);
      expect(await prisma.communityMessage.count({ where: { title: 'Only once' } })).toBe(1);
      expect(await stored()).toEqual([[both[0].message.id, id.C]]);
    });

    it('a photo takes a title and the pin in its own transaction', async () => {
      process.env.FEATURE_COMMUNITY_IMAGES = 'true';
      try {
        const image = { key: mintImageKey(id.C, space.chat), width: 10, height: 10 };
        const { message } = await chat.send(
          user('C'),
          space.chat,
          '',
          undefined,
          undefined,
          image,
          undefined,
          null,
          undefined,
          { title: 'The new room', pin: true },
        );
        expect(await seen('V')).toMatchObject({
          message_id: message.id,
          title: 'The new room',
          excerpt: null,
          kind: 'image',
        });
      } finally {
        delete process.env.FEATURE_COMMUNITY_IMAGES;
      }
    });

    it('a pin that cannot be written leaves no message behind', async () => {
      const words = `Together or not at all ${run}`;
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "community_space_pins" ADD CONSTRAINT "pins_test_none" CHECK (false) NOT VALID`,
      );
      try {
        for (const key of [undefined, randomUUID()])
          await expect(say('C', words, { key, pin: true })).rejects.toThrow();
      } finally {
        await prisma.$executeRawUnsafe(
          `ALTER TABLE "community_space_pins" DROP CONSTRAINT "pins_test_none"`,
        );
      }
      expect(await prisma.communityMessage.count({ where: { body: words } })).toBe(0);
    });

    // ── the pin follows its message ───────────────────────────────────────

    const HIDES: Array<[string, (m: string) => Promise<unknown>]> = [
      ['its author deletes it', (m) => chat.remove(user('K'), m)],
      ['the coach removes it', (m) => chat.remove(user('C'), m)],
      [
        'the report queue hides it, in the transaction of the action',
        async (m) => {
          const found = await repo.findById(m);
          if (!found) throw new Error('no message');
          await prisma.$transaction((tx) => repo.removeByCoach(found, id.C, tx, false));
        },
      ],
      [
        'its row is deleted',
        (m) => prisma.$executeRaw`DELETE FROM "community_messages" WHERE "id" = ${m}::uuid`,
      ],
    ];
    it.each(HIDES)('when %s, its pin goes with it', async (_how, hide) => {
      const m = await say('K', 'On top for now');
      await pin('C', m.id);
      expect(await seen('V')).toMatchObject({ message_id: m.id });
      await hide(m.id);
      expect(await stored()).toEqual([]);
      expect(await seen('V')).toBeNull();
    });

    it('a pinned voice message goes from the top with its voice note', async () => {
      const m = await prisma.communityMessage.create({
        data: {
          workspace_id: ws,
          cohort_id: space.chat,
          scope: 'cohort',
          kind: 'voice',
          sender_id: id.K,
          voice_duration_ms: 900,
        },
      });
      await pin('C', m.id);
      expect(await seen('V')).toMatchObject({ message_id: m.id, kind: 'voice', excerpt: null });
      await prisma.$transaction((tx) => removeVoiceNoteRows(tx, m.id, new Date(), null));
      expect(await stored()).toEqual([]);
    });

    it('a hide that is rolled back leaves the pin, and another message leaves it too', async () => {
      const m = await say('C', 'Still here', { title: 'Stay', pin: true });
      const found = await repo.findById(m.id);
      if (!found) throw new Error('no message');
      await expect(
        prisma.$transaction(async (tx) => {
          await repo.softDelete(found, tx);
          throw new Error('roll back');
        }),
      ).rejects.toThrow('roll back');
      await chat.remove(user('K'), (await say('K', 'Another')).id);
      expect(await stored()).toEqual([[m.id, id.C]]);
      expect(await row(m.id)).toMatchObject({ title: 'Stay', deleted_at: null });
    });

    it('a delete and a removal take the title at once', async () => {
      const own = await say('C', 'Words', { title: 'A title' });
      expect((await chat.remove(user('C'), own.id)).message.title).toBeNull();
      expect((await row(own.id)).title).toBeNull();
      const other = await say('C', 'Words', { title: 'A title' });
      expect((await chat.remove(user('O'), other.id)).message).toMatchObject({
        title: null,
        body: null,
      });
      expect(await row(other.id)).toMatchObject({ title: null, body: null });
    });

    it('a message deleted while it is being pinned is not pinned', async () => {
      const m = await say('K', 'Quick');
      const found = await repo.findById(m.id);
      if (!found) throw new Error('no message');
      const pinsOn2 = new CommunitySpacePinService(
        db2,
        new CommunityAccessService(db2),
        new CommunitySafetyService(db2),
      );
      let pinning: Promise<unknown> = Promise.resolve();
      const race = async (tx: Prisma.TransactionClient) => {
        await repo.softDelete(found, tx);
        // The delete is not committed yet: the pin still finds the message, then waits for its row. The delete goes on
        // only when the database shows that wait (or when the pin is over, which is what must not happen).
        let over = false;
        pinning = pinsOn2
          .pin(user('C'), space.chat, m.id)
          .catch((e: { status?: number }) => e.status)
          .finally(() => (over = true));
        const waits = async () =>
          (
            await tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS "n" FROM pg_locks
              WHERE NOT "granted" AND pg_backend_pid() = ANY(pg_blocking_pids("pid"))`
          )[0].n > 0;
        while (!over && !(await waits())) await new Promise((next) => setTimeout(next, 20));
        expect(over).toBe(false);
      };
      await prisma.$transaction(race, { timeout: 30_000 });
      expect(await pinning).toBe(404);
      expect(await stored()).toEqual([]);
    });

    // ── who may see it ────────────────────────────────────────────────────

    const RULES: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
      [
        'whom the reader has blocked',
        () => prisma.userBlock.create({ data: { blocker_id: id.V, blocked_id: id.H } }),
        () => prisma.userBlock.deleteMany({ where: { blocker_id: id.V } }),
      ],
      [
        'who has blocked the reader',
        () => prisma.userBlock.create({ data: { blocker_id: id.H, blocked_id: id.V } }),
        () => prisma.userBlock.deleteMany({ where: { blocker_id: id.H } }),
      ],
      [
        'banned from the community',
        () =>
          prisma.communityWorkspaceBan.create({
            data: { workspace_id: ws, user_id: id.H, banned_by_id: id.C },
          }),
        () => prisma.communityWorkspaceBan.deleteMany({ where: { workspace_id: ws } }),
      ],
      [
        'who left for another coach',
        () => prisma.user.update({ where: { id: id.H }, data: { coach_id: id.D } }),
        () => prisma.user.update({ where: { id: id.H }, data: { coach_id: id.C } }),
      ],
    ];
    it.each(RULES)(
      'a pinned message by someone %s reads as no pin; undone, it is back',
      async (_who, hide, undo) => {
        const m = await say('H', 'From H');
        await pin('C', m.id);
        expect(await seen('V')).toMatchObject({ message_id: m.id });
        await hide();
        try {
          expect(await seen('V')).toBeNull();
        } finally {
          await undo();
        }
        expect(await seen('V')).toMatchObject({ message_id: m.id });
      },
    );

    // ── Activity, the public link, the export, the account deletion ───────

    it('an announcement in Activity shows its title, and its words when it has none', async () => {
      const plain = await say('C', 'No title here', { at: 'ann' });
      const titled = await say('C', 'The words below', {
        at: 'ann',
        title: 'Week 3 starts Monday',
      });
      const items = (await activity.list(user('V'), { limit: '50', filter: 'all' })).items;
      const excerpt = (m: string) => items.find((i) => i.id === m)?.message.excerpt;
      expect(excerpt(titled.id)).toBe('Week 3 starts Monday');
      expect(excerpt(plain.id)).toBe('No title here');
    });

    it("the public link shows the coach's title and pin, and never that a member's message is pinned", async () => {
      const post = await say('C', 'Open to all', { at: 'pub', title: 'Welcome' });
      const words = await say('K', 'A member talks', { at: 'pub' });
      await pin('C', post.id, 'pub');
      const shown = async () =>
        (await preview.find(token))?.posts.map((p) => [p.id, p.title, p.pinned]);
      expect(await shown()).toEqual([[post.id, 'Welcome', true]]);
      await pin('C', words.id, 'pub');
      expect(await shown()).toEqual([[post.id, 'Welcome', false]]);
    });

    describe('PIN-PUBLIC-BE: behind the public link the pinned post stands first', () => {
      beforeEach(async () => {
        await prisma.$executeRaw`DELETE FROM "community_messages" WHERE "cohort_id" = ${space.pub}::uuid`;
      });
      const link = async () => {
        const view = await preview.find(token);
        if (!view) throw new Error('the link opens nothing');
        return view;
      };
      /** The words of each post in the order of the answer, the pinned one marked. */
      const order = async () =>
        (await link()).posts.map((p) => (p.pinned ? `* ${p.text}` : p.text));
      const routines = async (from: number, to: number) => {
        for (let n = from; n <= to; n += 1) await say('C', `Routine ${n}`, { at: 'pub' });
      };
      const newestFirst = (from: number, to: number) =>
        Array.from({ length: to - from + 1 }, (_, i) => `Routine ${to - i}`);

      it('with 3 newer posts it is first and the others follow, newest first, each once', async () => {
        const top = await say('C', 'Do it, then tell', { at: 'pub', title: 'Welcome', pin: true });
        await say('K', 'Count me in', { at: 'pub', to: top.id });
        await routines(1, 3);
        expect(await order()).toEqual(['* Do it, then tell', ...newestFirst(1, 3)]);
        expect(await link()).toMatchObject({ has_older: false });
        expect((await link()).posts[0]).toMatchObject({
          id: top.id,
          title: 'Welcome',
          reply_count: 1,
        });
      });

      it('with 20 newer posts it is in the answer still, which stays at 20 and says there are older ones', async () => {
        const top = await say('C', 'Do it, then tell', { at: 'pub', title: 'Welcome', pin: true });
        await say('K', 'Count me in', { at: 'pub', to: top.id });
        await routines(1, 19);
        expect(await order()).toEqual(['* Do it, then tell', ...newestFirst(1, 19)]);
        expect((await link()).has_older).toBe(false);
        await routines(20, 20);
        expect(await order()).toEqual(['* Do it, then tell', ...newestFirst(2, 20)]);
        await routines(21, 24);
        expect(await order()).toEqual(['* Do it, then tell', ...newestFirst(6, 24)]);
        const view = await link();
        expect(view.has_older).toBe(true);
        expect(view.posts[0]).toMatchObject({ id: top.id, reply_count: 1 });
      });

      it('pinned and newest at once: first, once; nothing pinned: newest first', async () => {
        await routines(1, 20);
        expect(await order()).toEqual(newestFirst(1, 20));
        expect((await link()).has_older).toBe(false);
        await say('C', 'Do it, then tell', { at: 'pub', pin: true });
        expect(await order()).toEqual(['* Do it, then tell', ...newestFirst(2, 20)]);
        expect((await link()).has_older).toBe(true);
        await pins.unpin(user('C'), space.pub);
        expect(await order()).toEqual(['Do it, then tell', ...newestFirst(2, 20)]);
      });

      it('a pinned post that is deleted, or whose row says it is hidden or gone, is no pin and is not shown', async () => {
        const top = await say('C', 'Do it, then tell', { at: 'pub', pin: true });
        await routines(1, 2);
        await chat.remove(user('C'), top.id);
        expect(await order()).toEqual(newestFirst(1, 2));
        for (const gone of [{ deleted_at: new Date() }, { visibility: 'hidden' as const }]) {
          const again = await say('C', 'Once more', { at: 'pub', pin: true });
          expect(await order()).toEqual(['* Once more', ...newestFirst(1, 2)]);
          // The database takes the pin along; here it stays, so the reader has to know by itself.
          await prisma.$transaction(async (tx: Prisma.TransactionClient) => {
            await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
            await tx.communityMessage.updateMany({ where: { id: again.id }, data: gone });
          });
          expect(await stored('pub')).toEqual([[again.id, id.C]]);
          expect(await order()).toEqual(newestFirst(1, 2));
          await prisma.$executeRaw`DELETE FROM "community_space_pins"`;
        }
      });

      it('a pin on a message of a member, or on a photo of the coach, changes nothing and is not told', async () => {
        await routines(1, 2);
        const theirs = await say('K', 'A member talks', { at: 'pub' });
        await pin('C', theirs.id, 'pub');
        expect(await order()).toEqual(newestFirst(1, 2));
        const photo = await prisma.communityMessage.create({
          data: {
            workspace_id: ws,
            cohort_id: space.pub,
            scope: 'cohort',
            kind: 'image',
            sender_id: id.C,
          },
        });
        await pin('C', photo.id, 'pub');
        expect(await order()).toEqual(newestFirst(1, 2));
      });
    });

    it('the export holds the title and the pins, and the account deletion takes both', async () => {
      const gone = randomUUID();
      const last = randomUUID();
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role")
        VALUES (${gone}, ${randomUUID()}, ${`pins-gone-${run}`}, 'Pins Gone', 'coach'::"Role")`;
      await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
        VALUES (${last}::uuid, ${gone}, 'Gone', ${`pins-gone-${run}`}, now())`;
      const at = randomUUID();
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "visibility", "status", "updated_at")
        VALUES (${at}::uuid, ${last}::uuid, 'Gone space', 'members'::"CommunitySpaceVisibility", 'active', now())`;
      const { message } = await chat.send(
        stub<User>({ id: gone, role: 'coach', coach_id: null }),
        at,
        'My words',
        undefined,
        undefined,
        undefined,
        undefined,
        null,
        undefined,
        { title: 'My title', pin: true },
      );
      const exporter = new DataExportService(db);
      const build = Reflect.get(exporter, '_buildArchive') as (
        u: string,
        e: string,
      ) => Promise<{ buffer: Buffer }>;
      const { buffer } = await build.call(exporter, gone, randomUUID());
      const archive = JSON.parse(String(buffer)) as Record<string, Record<string, unknown>[]>;
      expect(archive.community_messages).toEqual([
        expect.objectContaining({ id: message.id, title: 'My title', body: 'My words' }),
      ]);
      expect(archive.community_space_pins).toEqual([
        { cohort_id: at, message_id: message.id, pinned_at: expect.any(String) },
      ]);
      // On top when the account goes: a member's message, which stays (their own message would take its pin along).
      const theirs = await prisma.communityMessage.create({
        data: { workspace_id: last, cohort_id: at, scope: 'cohort', sender_id: id.K, body: 'Mine' },
      });
      await prisma.$executeRaw`UPDATE "community_space_pins" SET "message_id" = ${theirs.id}::uuid,
        "message_created_at" = ${theirs.created_at} WHERE "cohort_id" = ${at}::uuid`;
      await prisma.$transaction((tx) =>
        executeErasureManifest(tx, {
          userId: gone,
          email: `pins-gone-${run}`,
          tombstoneEmail: `deleted-${gone}`,
          now: new Date(),
        }),
      );
      expect(await row(message.id)).toMatchObject({ title: null, body: null });
      expect(await prisma.communitySpacePin.count({ where: { cohort_id: at } })).toBe(0);
    });

    it("a deleted account's pinned message leaves no pin, though the coach had pinned it", async () => {
      const k = randomUUID();
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${k}, ${randomUUID()}, ${`pins-k-${run}`}, 'Pins Leaving', 'student'::"Role", ${id.C})`;
      const m = await prisma.communityMessage.create({
        data: {
          workspace_id: ws,
          cohort_id: space.chat,
          scope: 'cohort',
          sender_id: k,
          body: 'Bye',
        },
      });
      await pin('C', m.id);
      await prisma.$transaction((tx) =>
        executeErasureManifest(tx, {
          userId: k,
          email: `pins-k-${run}`,
          tombstoneEmail: `deleted-${k}`,
          now: new Date(),
        }),
      );
      expect(await stored()).toEqual([]);
    });

    // ── row security ──────────────────────────────────────────────────────

    describe('row security', () => {
      const PINS = `SELECT "message_id"::text AS "m" FROM "community_space_pins" WHERE "cohort_id" = $1::uuid`;
      const read = (k: Key, dbRole?: string) =>
        as(k, (tx) => tx.$queryRawUnsafe<{ m: string }[]>(PINS, space.chat), dbRole);

      it('whoever the space opens to reads its pin; a person outside and a banned one read none, and anon has no rights', async () => {
        const m = await say('C', 'On top', { pin: true });
        for (const k of ['C', 'V'] as const) expect(await read(k)).toEqual([{ m: m.id }]);
        for (const k of ['D', 'X'] as const) expect(await read(k)).toEqual([]);
        await prisma.communityWorkspaceBan.create({
          data: { workspace_id: ws, user_id: id.H, banned_by_id: id.C },
        });
        try {
          expect(await read('H')).toEqual([]);
        } finally {
          await prisma.communityWorkspaceBan.deleteMany({ where: { workspace_id: ws } });
        }
        expect(await refusedBy(read('V', 'anon'))).toBe(DENIED);
      });

      it('nobody writes a pin row directly, the coach neither', async () => {
        const m = await say('C', 'On top', { pin: true });
        const next = await say('K', 'Not on top');
        for (const k of ['V', 'C'] as const) {
          expect(
            await refusedBy(
              as(
                k,
                (
                  tx,
                ) => tx.$executeRaw`INSERT INTO "community_space_pins" ("cohort_id", "message_id", "message_created_at", "pinned_by_id")
                VALUES (${space.ann}::uuid, ${next.id}::uuid, now(), ${id[k]})`,
              ),
            ),
          ).toBe(DENIED);
          expect(
            await as(
              k,
              (tx) =>
                tx.$executeRaw`UPDATE "community_space_pins" SET "message_id" = ${next.id}::uuid`,
            ),
          ).toBe(0);
          expect(await as(k, (tx) => tx.$executeRaw`DELETE FROM "community_space_pins"`)).toBe(0);
        }
        expect(await stored()).toEqual([[m.id, id.C]]);
      });

      it('a member writes no title directly, new or on a message of theirs; the coach does', async () => {
        const insert = (k: Key, title: string | null) =>
          as(
            k,
            (
              tx,
            ) => tx.$executeRaw`INSERT INTO "community_messages" ("workspace_id", "cohort_id", "scope", "sender_id", "title", "body", "id", "updated_at")
            VALUES (${ws}::uuid, ${space.chat}::uuid, 'cohort', ${id[k]}, ${title}, 'Direct', ${randomUUID()}::uuid, now())`,
          );
        expect(await refusedBy(insert('K', 'Mine'))).toBe(DENIED);
        expect(await insert('K', null)).toBe(1);
        expect(await insert('C', 'From the coach')).toBe(1);
        const own = await say('K', 'Mine');
        const set = (title: string | null) =>
          as(
            'K',
            (tx) =>
              tx.$executeRaw`UPDATE "community_messages" SET "body" = 'Changed', "title" = ${title} WHERE "id" = ${own.id}::uuid`,
          );
        expect(await refusedBy(set('Mine'))).toBe(DENIED);
        expect(await set(null)).toBe(1);
        expect(await row(own.id)).toMatchObject({ title: null, body: 'Changed' });
      });

      it('a message its author hides directly takes its pin too', async () => {
        const m = await say('K', 'Mine');
        await pin('C', m.id);
        await as(
          'K',
          (tx) =>
            tx.$executeRaw`UPDATE "community_messages" SET "deleted_at" = now() WHERE "id" = ${m.id}::uuid`,
        );
        expect(await stored()).toEqual([]);
      });
    });
  },
);
