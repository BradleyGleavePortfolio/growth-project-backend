// CHAT-PIN-BE (S2_c02_space, S2_k07_announce, S2_d2_announce), live on the replayed migration chain (20270502015300):
// the message a coach pins on top of a space, and an announcement's title. The real services on the real SQL: who may
// pin and who may read it, the pin and the message written together, the pin that goes with its message whoever hides
// it, Activity, the public link, the export, the account deletion, and the row security of the new table and column.
// Coach C: a members chat "chat" (V reads, K and H talk), an Announcements space "ann", a public space "pub". Coach D
// coaches X. O is the platform's owner role.
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { CommunityFeatureFlagGuard } from '../../src/community/community-feature-flag.guard';
import { CommunityMessagesController } from '../../src/community/messages/community-messages.controller';
import { CommunitySpacePinController } from '../../src/community/messages/community-space-pin.controller';
import { CommunityModerationRepository } from '../../src/community/moderation/community-moderation.repository';
import { CommunityModerationService } from '../../src/community/moderation/community-moderation.service';
import { CommunityPostsRepository } from '../../src/community/posts/community-posts.repository';
import type { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import { renderSpaceLanding } from '../../src/invite-landing/space-landing.html';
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
  'LO-CHAT-PIN-BE-1: the paths a person walks (live)',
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


    const queue = new CommunityModerationService(
      access,
      new CommunityModerationRepository(db),
      repo,
      new CommunityPostsRepository(db),
      stub<CommunityRealtimeService>({
        channels: { cohort: () => 'c', workspace: () => 'w', moderation: () => 'm' },
        cohortShard: () => 0,
        broadcastCommunityEvent: async () => undefined,
      }),
      stub<CommunityNotificationsService>({ sendCommunityPush: async () => undefined, pushEnabled: () => false }),
      db,
      stub<VoiceUploadProvider>({ createSignedDownload: async () => null }),
    );

    it('O1 the real Hide of the report queue takes the pin and the title of the row', async () => {
      const m = await say('K', 'On top and reported');
      await pin('C', m.id);
      const item = await queue.report(user('V'), 'message', m.id, 'spam', undefined);
      const itemId = (item as unknown as { item: { id: string } }).item?.id ?? (item as unknown as { id: string }).id;
      await queue.act(user('C'), itemId, 'hide', undefined);
      expect(await stored()).toEqual([]);
      expect(await seen('V')).toBeNull();
      expect(await seen('C')).toBeNull();
    });

    it('O2 a space that is deleted goes with its pinned message, no error', async () => {
      const at = randomUUID();
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "visibility", "status", "updated_at")
        VALUES (${at}::uuid, ${ws}::uuid, 'Short lived', 'members'::"CommunitySpaceVisibility", 'active', now())`;
      await chat.send(user('C'), at, 'Bye', undefined, undefined, undefined, undefined, null, undefined, { title: 'Bye all', pin: true });
      expect(await prisma.communitySpacePin.count({ where: { cohort_id: at } })).toBe(1);
      await prisma.$executeRaw`DELETE FROM "community_cohorts" WHERE "id" = ${at}::uuid`;
      expect(await prisma.communitySpacePin.count({ where: { cohort_id: at } })).toBe(0);
    });

    it('O3 a message whose time has microseconds can be pinned and read, also at the end of a month', async () => {
      for (const t of ['2027-01-31 23:59:59.999999+00', '2026-12-20 10:00:00.123987+00', '2025-01-01 00:00:00.000001+00']) {
        const m = randomUUID();
        await prisma.$executeRawUnsafe(
          `INSERT INTO "community_messages" ("id","created_at","updated_at","workspace_id","cohort_id","scope","sender_id","body")
           VALUES ('${m}','${t}',now(),'${ws}','${space.chat}','cohort','${id.K}','Old one')`,
        );
        await pin('C', m);
        expect(await seen('V')).toMatchObject({ message_id: m, excerpt: 'Old one' });
        await prisma.$executeRawUnsafe(`DELETE FROM "community_messages" WHERE "id"='${m}'`);
        expect(await stored()).toEqual([]);
      }
    });

    it('O4 two phones pin, replace, send with a pin and take down at once: no error, one pin or none, and a live one', async () => {
      const a = await say('C', 'A');
      const b = await say('K', 'B');
      const pins2 = new CommunitySpacePinService(db2, new CommunityAccessService(db2), new CommunitySafetyService(db2));
      const chat2 = chatOn(db2);
      for (let i = 0; i < 25; i += 1) {
        const all = await Promise.allSettled([
          pins.pin(user('C'), space.chat, a.id),
          i % 2
            ? pins2.pin(user('C'), space.chat, b.id)
            : chat2.send(user('C'), space.chat, `S${i}`, undefined, undefined, undefined, undefined, randomUUID(), undefined, { title: `T${i} x`, pin: true }),
          i % 3 === 0 ? pins.unpin(user('C'), space.chat) : Promise.resolve(null),
        ]);
        expect(all.filter((r) => r.status === 'rejected')).toEqual([]);
        expect((await stored()).length).toBeLessThanOrEqual(1);
        const top = await seen('V');
        if (top) expect((await row(top.message_id)).deleted_at).toBeNull();
      }
    });

    it('O5 pin and delete of the same message at once, 25 times: never a pin whose message is gone', async () => {
      const pins2 = new CommunitySpacePinService(db2, new CommunityAccessService(db2), new CommunitySafetyService(db2));
      for (let i = 0; i < 25; i += 1) {
        const m = await say('K', `Race ${i}`);
        await Promise.allSettled([pins2.pin(user('C'), space.chat, m.id), chat.remove(user(i % 2 ? 'K' : 'C'), m.id)]);
        expect((await row(m.id)).deleted_at).not.toBeNull();
        expect(await stored()).toEqual([]);
      }
    });

    it('O6 the public link: where a pinned post of the coach stands when newer ones come after it', async () => {
      await prisma.$executeRaw`DELETE FROM "community_messages" WHERE "cohort_id" = ${space.pub}::uuid`;
      const welcome = await say('C', 'Every weekday I post one routine', { at: 'pub', title: 'Welcome', pin: true });
      for (let i = 0; i < 3; i += 1) await say('C', `Routine ${i}`, { at: 'pub' });
      const place = async () => {
        const view = await preview.find(token);
        return { at: view?.posts.findIndex((p) => p.id === welcome.id), pinned: view?.posts.filter((p) => p.pinned).length, view };
      };
      const three = await place();
      const html = renderSpaceLanding(three.view as never, {
        token, app_store_url: 'https://a.example', play_store_url: 'https://b.example', android_package: 'x', platform: 'ios', nonce: 'n',
      });
      for (let i = 3; i < 20; i += 1) await say('C', `Routine ${i}`, { at: 'pub' });
      const twenty = await place();
      console.log('O6', JSON.stringify({ after3: [three.at, three.pinned], htmlShows: /Routine 2/.test(html) ? 'newest' : 'pinned', htmlSaysPinned: /Pinned/.test(html), after20: [twenty.at, twenty.pinned] }));
      expect(three.at).toBeGreaterThanOrEqual(0);
    });

    it('O7 a reply to a titled notice: what the quote carries', async () => {
      const top = await say('C', 'New block starts Monday.', { at: 'ann', title: 'Week 3 starts Monday' });
      await say('K', 'Got it', { at: 'ann', to: top.id });
      const page = await chat.list(user('V'), space.ann, {});
      const reply = page.messages.find((m) => m.parent_message_id === top.id);
      console.log('O7', JSON.stringify(Reflect.get(reply ?? {}, 'parent')));
      expect(reply).toBeDefined();
    });

    it('O8 a photo announcement without words shows its title in Activity; a member reads title null on their own', async () => {
      process.env.FEATURE_COMMUNITY_IMAGES = 'true';
      try {
        const image = { key: mintImageKey(id.C, space.ann), width: 10, height: 10 };
        const { message } = await chat.send(user('C'), space.ann, '', undefined, undefined, image, undefined, null, undefined, { title: 'The new room' });
        const items = (await activity.list(user('V'), { limit: '50', filter: 'all' })).items;
        expect(items.find((i) => i.id === message.id)?.message).toMatchObject({ kind: 'image', excerpt: 'The new room' });
      } finally {
        delete process.env.FEATURE_COMMUNITY_IMAGES;
      }
    });

    it('O9 an old server hides a message (no title in its write): the pin goes, and no read shows the title', async () => {
      const m = await say('C', 'Old server deletes me', { title: 'Old title', pin: true });
      await prisma.$executeRaw`UPDATE "community_messages" SET "deleted_at" = now(), "visibility" = 'hidden' WHERE "id" = ${m.id}::uuid`;
      expect(await stored()).toEqual([]);
      expect(JSON.stringify(await chat.list(user('V'), space.chat, {}))).not.toContain('Old title');
    });

    describe('over HTTP, with the pipes of main.ts', () => {
      let app: INestApplication;
      let who: Key = 'C';
      const wasApi = process.env.FEATURE_COMMUNITY_API;
      const wasMsg = process.env.FEATURE_COMMUNITY_MESSAGES;
      beforeAll(async () => {
        process.env.FEATURE_COMMUNITY_API = 'true';
        process.env.FEATURE_COMMUNITY_MESSAGES = 'true';
        const mod = await Test.createTestingModule({
          controllers: [CommunityMessagesController, CommunitySpacePinController],
          providers: [
            CommunityFeatureFlagGuard,
            { provide: CommunityMessagesService, useValue: chat },
            { provide: CommunitySpacePinService, useValue: pins },
          ],
        })
          .overrideGuard(JwtAuthGuard)
          .useValue({
            canActivate: (c: { switchToHttp: () => { getRequest: () => Record<string, unknown> } }) => {
              c.switchToHttp().getRequest().user = user(who);
              return true;
            },
          })
          .compile();
        app = mod.createNestApplication();
        app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
        await app.listen(0, '127.0.0.1');
      });
      afterAll(async () => {
        await app.close();
        process.env.FEATURE_COMMUNITY_API = wasApi;
        process.env.FEATURE_COMMUNITY_MESSAGES = wasMsg;
      });
      type Answer = { status: number; body: Record<string, any> };
      const send = async (method: string, path: string, body?: object, headers: Record<string, string> = {}): Promise<Answer> => {
        const r = await fetch(`${await app.getUrl()}${path}`, {
          method,
          headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...headers },
          ...(body ? { body: JSON.stringify(body) } : {}),
        });
        return { status: r.status, body: JSON.parse((await r.text()) || '{}') };
      };
      const base = () => `/community/cohorts/${space.chat}`;

      it('H1 the way of the two phone pages: post with title and pin, read, replace, take down', async () => {
        who = 'C';
        const sent = await send('POST', `${base()}/messages`, { body: 'New block starts Monday.', title: ' Week 3 starts Monday ', pin: true }, { 'Idempotency-Key': randomUUID() });
        expect([sent.status, sent.body.message.title]).toEqual([201, 'Week 3 starts Monday']);
        who = 'V';
        const page = await send('GET', `${base()}/messages?limit=30`);
        expect(page.body.pinned).toMatchObject({ message_id: sent.body.message.id, title: 'Week 3 starts Monday' });
        who = 'K';
        const other = await send('POST', `${base()}/messages`, { body: 'Me too' });
        expect([other.status, other.body.message.title]).toEqual([201, null]);
        who = 'C';
        const put = await send('PUT', `${base()}/pin`, { message_id: other.body.message.id });
        expect([put.status, put.body.pinned.message_id]).toEqual([200, other.body.message.id]);
        const off = await send('DELETE', `${base()}/pin`);
        expect([off.status, off.body]).toEqual([200, { pinned: null }]);
        const again = await send('DELETE', `${base()}/pin`);
        expect([again.status, again.body]).toEqual([200, { pinned: null }]);
      });

      it('H2 refusals: member 403, stranger 404, wrong bodies 400', async () => {
        const m = await say('C', 'Mine');
        const code = async (k: Key, r: () => Promise<Answer>) => {
          who = k;
          const a = await r();
          return [a.status, a.body.code];
        };
        const put = (b: object) => () => send('PUT', `${base()}/pin`, b);
        expect(await code('V', put({ message_id: m.id }))).toEqual([403, 'community.message.coach_only']);
        expect(await code('V', () => send('DELETE', `${base()}/pin`))).toEqual([403, 'community.message.coach_only']);
        expect(await code('X', put({ message_id: m.id }))).toEqual([404, 'community.message.not_found']);
        expect(await code('D', put({ message_id: m.id }))).toEqual([404, 'community.message.not_found']);
        for (const b of [{}, { message_id: 'x' }, { message_id: m.id, pin: true }, { message_id: null }])
          expect((await code('C', put(b)))[0]).toBe(400);
        expect(await code('V', () => send('POST', `${base()}/messages`, { body: 'Hi', title: 'Mine' }))).toEqual([403, 'community.message.coach_only']);
        expect(await code('V', () => send('POST', `${base()}/messages`, { body: 'Hi', pin: true }))).toEqual([403, 'community.message.coach_only']);
        const blank = await code('C', () => send('POST', `${base()}/messages`, { body: 'Hi', title: '' }));
        console.log('H2 blank title', JSON.stringify(blank));
        expect(await stored()).toEqual([]);
      });

      it('H3 an edit from a phone that knows no title keeps it; one that knows it changes it', async () => {
        who = 'C';
        const m = await say('C', 'Words', { title: 'Week 3', pin: true });
        const old = await send('PATCH', `/community/messages/${m.id}`, { body: 'Other words' });
        expect(old.body.message).toMatchObject({ title: 'Week 3', body: 'Other words' });
        const now = await send('PATCH', `/community/messages/${m.id}`, { body: 'Other words', title: 'Week 4' });
        expect(now.body.message.title).toBe('Week 4');
        expect(await seen('V')).toMatchObject({ title: 'Week 4', excerpt: 'Other words' });
      });
    });
  },
);
