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
    const access = new CommunityAccessService(db);
    const safety = new CommunitySafetyService(db);
    const repo = new CommunityMessagesRepository(db);
    const pings = jest.fn(async () => undefined);
    const chat = new CommunityMessagesService(
      access,
      repo,
      stub<CommunityRealtimeService>({ broadcastCommunityEvent: pings }),
      stub<PlanContextService>({}),
      safety,
      stub<CommunityNotificationsService>({ pushEnabled: () => false }),
      stub<CommunityImageStore>({
        check: async () => ({ result: 'ok', size: 2048 }),
        publish: async () => undefined,
        createSignedDownload: async () => null,
      }),
    );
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
    afterAll(() => prisma.$disconnect());

    it('shows', async () => {
      const day = (d: string) => new Date(d);
      const a = await say('C', 'Bring your own bottle and a towel. Doors open at 6.', { at: 'ann', title: 'Week 3 starts Monday' });
      const put = await pin('C', a.id, 'ann');
      const list = await chat.list(user('V'), space.ann, {});
      const older = await chat.list(user('V'), space.ann, { before: new Date().toISOString() });
      const whole = await spaces.getCohort(user('V'), space.ann);
      const act = (await activity.list(user('V'), { limit: '50', filter: 'all' })).items;
      const off = await pins.unpin(user('C'), space.ann);
      const list2 = await chat.list(user('V'), space.ann, {});
      void day;
      require('fs').writeFileSync('/tmp/claude-0/s/805997230738/scratchpad/pin_show.json', JSON.stringify({ put, list, older, whole, act, off, list2 }, null, 1));
    });
  },
);
