/**
 * LEADERBOARD-PRIVATE-BE: the board's answers carry the chosen name, and sharing starts off with a new coach. Through
 * the real routes, on a real database with every migration in it.
 *
 * GATE: COMMUNITY_TEST_DATABASE_URL, set by the CI job community-live-tests. Unset: skipped with a logged reason.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { executeErasureManifest } from '../../../src/account-deletion/account-deletion.manifest';
import { AuditService } from '../../../src/audit/audit.service';
import { JwtAuthGuard } from '../../../src/auth/auth.guard';
import { RolesGuard } from '../../../src/auth/roles.guard';
import { ClientEntitlementGuard } from '../../../src/common/guards/client-entitlement.guard';
import { CommunityAccessService } from '../../../src/community/community-access.service';
import { CommunityController } from '../../../src/community/community.controller';
import { CommunityRepository } from '../../../src/community/community.repository';
import { CommunityService } from '../../../src/community/community.service';
import { CommunityRealtimeService } from '../../../src/community/realtime/community-realtime.service';
import { CommunitySafetyController } from '../../../src/community/safety/community-safety.controller';
import { CommunitySafetyService } from '../../../src/community/safety/community-safety.service';
import { DataExportService } from '../../../src/data-export/data-export.service';
import { attachPaidJoinTx } from '../../../src/invite-codes/join-package';
import { LeaderboardController } from '../../../src/leaderboard/leaderboard.controller';
import { LeaderboardService } from '../../../src/leaderboard/leaderboard.service';
import { MessagesSafetyController } from '../../../src/messages-safety/messages-safety.controller';
import { MessagesSafetyService } from '../../../src/messages-safety/messages-safety.service';
import { PrismaService } from '../../../src/prisma.service';
import { SubCoachesService } from '../../../src/sub-coaches/sub-coaches.service';
import { liveDbUrl } from '../_support/community-db';
import { insertLiveUsers } from '../_support/community-live-seed';
import { stub } from '../safety/crisis-text-world';

const describeLive = liveDbUrl() ? describe : describe.skip;

if (!liveDbUrl()) {
  // eslint-disable-next-line no-console
  console.warn('[leaderboard-chosen-name] COMMUNITY_TEST_DATABASE_URL not set: skipped.');
}

const H_USER = 'x-test-user-id';
const VIEW = { 'x-client-challenge-view': '2' };

interface Entry {
  rank: number;
  userId: string;
  displayName: string;
  isRequester: boolean;
}

describeLive(
  'the board: chosen names, one key for each row, private with a new coach (live DB)',
  () => {
    let app: INestApplication;
    let prisma: PrismaService;
    let baseUrl: string;

    // Sam and Lee coach; Pat is on Sam's team. Jordan shares as "JB", Kim and Ana without a chosen name, Ola not.
    const [sam, lee, pat] = Array.from({ length: 3 }, () => randomUUID());
    const [kim, jordan, ana, ola, zoe, nobody] = Array.from({ length: 6 }, () => randomUUID());
    const clients = [kim, jordan, ana, ola, zoe, nobody];
    const people = [sam, lee, pat, ...clients];
    let ws: string;
    let everyone: string;

    class HeaderAuthGuard implements CanActivate {
      async canActivate(ctx: ExecutionContext): Promise<boolean> {
        const req = ctx.switchToHttp().getRequest();
        const user = await prisma.user.findUnique({ where: { id: req.headers[H_USER] ?? '' } });
        if (!user) throw new UnauthorizedException();
        req.user = user;
        return true;
      }
    }

    beforeAll(async () => {
      process.env.DATABASE_URL = liveDbUrl() ?? '';
      process.env.FEATURE_COMMUNITY_API = 'true';
      delete process.env.FEATURE_COMMUNITY_API_ALLOWLIST;
      delete process.env.LEADERBOARD_ENABLED;

      prisma = new PrismaService();
      await prisma.$connect();
      const moduleRef = await Test.createTestingModule({
        controllers: [
          CommunityController,
          CommunitySafetyController,
          LeaderboardController,
          MessagesSafetyController,
        ],
        providers: [
          CommunityService,
          CommunityRepository,
          CommunityAccessService,
          CommunitySafetyService,
          LeaderboardService,
          RolesGuard,
          {
            provide: MessagesSafetyService,
            useFactory: () =>
              new MessagesSafetyService(
                prisma,
                stub({ write: async () => undefined }),
                stub({ capture: () => undefined }),
              ),
          },
          { provide: PrismaService, useValue: prisma },
          { provide: CommunityRealtimeService, useValue: { broadcastCommunityEvent: jest.fn() } },
        ],
      })
        .overrideGuard(JwtAuthGuard)
        .useValue({ canActivate: () => true })
        .overrideGuard(ClientEntitlementGuard)
        .useValue({ canActivate: () => true })
        .compile();
      app = moduleRef.createNestApplication();
      app.useGlobalGuards(new HeaderAuthGuard());
      app.useGlobalPipes(
        new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
      );
      await app.listen(0, '127.0.0.1');
      baseUrl = await app.getUrl();
    });

    // Every case starts with the same people.
    beforeEach(async () => {
      await insertLiveUsers(prisma, [
        [sam, 'coach', 'Sam Harlow', null],
        [lee, 'coach', 'Lee Varga', null],
        [pat, 'coach', 'Pat Quill', sam],
        [kim, 'student', 'Kim Ostrom', sam],
        [jordan, 'student', 'Jordan Blake', sam],
        [ana, 'student', 'Ana Prieto', sam],
        [ola, 'student', 'Ola Brandt', sam],
        [zoe, 'student', 'Zoe Lindqvist', lee],
        [nobody, 'student', 'Nico Reyes', null],
      ]);
      await prisma.teamSubCoachAssignment.create({
        data: { head_coach_id: sam, sub_coach_id: pat },
      });
      await share(jordan, 'JB');
      for (const id of [kim, ana, zoe]) await share(id);
      ws = (
        await prisma.communityWorkspace.create({
          data: { coach_id: sam, name: 'WS', slug: `ws-${randomUUID().slice(0, 8)}` },
        })
      ).id;
      everyone = (
        await prisma.communityCohort.create({
          data: { workspace_id: ws, name: 'Everyone', visibility: 'clients', status: 'active' },
        })
      ).id;
    });

    afterEach(async () => {
      await prisma.communityWorkspace.deleteMany({ where: { coach_id: { in: people } } });
      await prisma.teamAuditEvent.deleteMany({ where: { head_coach_id: { in: people } } });
      await prisma.teamSubCoachAssignment.deleteMany({ where: { head_coach_id: { in: people } } });
      await prisma.user.deleteMany({ where: { id: { in: clients } } });
      await prisma.user.deleteMany({ where: { id: pat } });
      await prisma.user.deleteMany({ where: { id: { in: people } } });
    });

    afterAll(async () => {
      await app.close();
      await prisma.$disconnect();
    });

    async function call(
      who: string,
      method: 'GET' | 'POST' | 'DELETE',
      path: string,
      sent?: object,
      headers = {},
    ) {
      const res = await fetch(`${baseUrl}${path}`, {
        method,
        headers: { [H_USER]: who, 'content-type': 'application/json', ...headers },
        body: sent ? JSON.stringify(sent) : undefined,
      });
      const text = await res.text();
      return { status: res.status, text, body: JSON.parse(text) };
    }

    async function share(who: string, displayName?: string) {
      const res = await call(who, 'POST', '/me/leaderboard/opt-in', { enabled: true, displayName });
      expect(res.status).toBe(200);
    }

    async function board(who: string, headers = {}) {
      const res = await call(who, 'GET', '/me/leaderboard', undefined, headers);
      expect(res.status).toBe(200);
      return { ...res, entries: res.body.entries as Entry[] };
    }

    const names = async (who: string) =>
      (await board(who)).entries.map((e) => e.displayName).sort();
    const keyOf = async (who: string, name: string) =>
      (await board(who)).entries.find((e) => e.displayName === name)?.userId ?? '';
    const sharing = async (who: string) => {
      const { show_on_leaderboard, leaderboard_display_name } = await prisma.user.findUniqueOrThrow(
        {
          where: { id: who },
        },
      );
      return [show_on_leaderboard, leaderboard_display_name];
    };
    const setCoach = (
      who: string,
      coach_id: string | null,
      db: Prisma.TransactionClient = prisma,
    ) => db.user.update({ where: { id: who }, data: { coach_id } });

    // ── 1. The older route ──────────────────────────────────────────────────────────────────────────────────────────

    it.each([
      ['a client who shares', kim],
      ['a client who does not', ola],
      ['a client without a coach', nobody],
    ])('GET /community/leaderboard answers an empty list: %s', async (_who, id) => {
      for (const path of ['/community/leaderboard', '/community/leaderboard?period=month']) {
        expect(await call(id, 'GET', path)).toMatchObject({ status: 200, body: [] });
      }
    });

    // ── 2. The rows ─────────────────────────────────────────────────────────────────────────────────────────────────

    it.each([
      ['as the version in the store asks', {}],
      ['as the new page asks', VIEW],
    ])('the board carries the chosen name and the shape of today, %s', async (_as, headers) => {
      const mine = await board(kim, headers);

      expect(mine.entries.map((e) => e.displayName).sort()).toEqual(['Ana P.', 'JB', 'Kim O.']);
      for (const e of mine.entries) {
        expect(Object.keys(e).sort()).toEqual(
          ['combinedScore', 'displayName', 'isRequester', 'rank', 'userId', 'weekDelta'].sort(),
        );
        // The phone keys its rows by this field: a text, never empty, each row its own.
        expect(typeof e.userId === 'string' && e.userId.length > 0).toBe(true);
      }
      expect(new Set(mine.entries.map((e) => e.userId)).size).toBe(3);
      expect(mine.entries.filter((e) => e.isRequester).map((e) => e.userId)).toEqual([kim]);
      expect(mine.body).toMatchObject({ selfRank: 1, viewer: { is_opted_in: true, rank: 1 } });
      for (const other of [jordan, ana, ola, sam, 'Jordan', 'Blake', 'Prieto']) {
        expect(mine.text).not.toContain(other);
      }
    });

    it('a row keeps its key from read to read, and each reader has keys of their own', async () => {
      const [first, again, forAna] = [
        await keyOf(kim, 'JB'),
        await keyOf(kim, 'JB'),
        await keyOf(ana, 'JB'),
      ];
      expect(first).toBe(again);
      expect(forAna).not.toBe(first);
      expect([first, forAna]).not.toContain(jordan);
    });

    // ── 3. Block from a row ─────────────────────────────────────────────────────────────────────────────────────────

    describe('POST /community/blocks with the key of a row', () => {
      const block = (who: string, user_id: string) =>
        call(who, 'POST', '/community/blocks', { user_id });
      const blocks = () =>
        prisma.userBlock.findMany({
          where: { blocker_id: { in: people } },
          select: { blocker_id: true, blocked_id: true },
        });

      it('places the block, answers with that key, and both are gone from the board of the other', async () => {
        const key = await keyOf(kim, 'JB');

        const res = await block(kim, key);

        expect(res).toMatchObject({ status: 200, body: { blocked_user_id: key, blocked: true } });
        expect(await blocks()).toEqual([{ blocker_id: kim, blocked_id: jordan }]);
        expect(await names(kim)).toEqual(['Ana P.', 'Kim O.']);
        expect(await names(jordan)).toEqual(['Ana P.', 'JB']);
        expect((await block(kim, key)).status).toBe(200); // sent again after a lost answer
        expect(await blocks()).toHaveLength(1);
      });

      it('a key that is not of this board answers as an unknown id does', async () => {
        const unknown = await block(kim, randomUUID());
        expect(unknown).toMatchObject({ status: 404 });
        const [forAna, atSam] = [await keyOf(ana, 'JB'), await keyOf(kim, 'JB')];
        expect((await block(kim, forAna)).text).toBe(unknown.text); // made for another reader
        await setCoach(kim, lee);
        expect((await block(kim, atSam)).text).toBe(unknown.text); // of the board of an earlier coach
        await setCoach(jordan, lee); // both have the same new coach: the key is of the other board
        await prisma.communityWorkspace.create({
          data: { coach_id: lee, name: 'Lee', slug: `ws-${randomUUID().slice(0, 8)}` },
        });
        expect((await block(kim, atSam)).text).toBe(unknown.text);
        expect((await block(nobody, forAna)).text).toBe(unknown.text);
        expect(await blocks()).toEqual([]);
      });

      it('a user id works as before', async () => {
        expect(await block(kim, ana)).toMatchObject({
          status: 200,
          body: { blocked_user_id: ana, blocked: true },
        });
        expect(await blocks()).toEqual([{ blocker_id: kim, blocked_id: ana }]);
      });
    });

    // ── 4. A block made from the board, in the two lists and on the two routes that lift it ─────────────────────────

    describe('a block made from the board', () => {
      // Three cases of the review (LO).
      it('both lists tell the row as the board showed it', async () => {
        const key = await keyOf(kim, 'JB');
        expect((await call(kim, 'POST', '/community/blocks', { user_id: key })).status).toBe(200);
        for (const path of ['/community/blocks', '/users/blocks']) {
          const { text } = await call(kim, 'GET', path);
          for (const real of ['Jordan', 'Blake', jordan])
            expect({ path, real, found: text.includes(real) }).toEqual({
              path,
              real,
              found: false,
            });
        }
      });

      it('an unblock by the same key lifts the block, or says that it did not', async () => {
        const key = await keyOf(kim, 'JB');
        await call(kim, 'POST', '/community/blocks', { user_id: key });
        const res = await call(kim, 'DELETE', `/community/blocks/${key}`);
        const stands = await prisma.userBlock.count({
          where: { blocker_id: kim, blocked_id: jordan },
        });
        expect(res.body.blocked === false && stands === 1).toBe(false);
      });

      it('an unblock by the key that placed the block lifts it', async () => {
        const key = (await board(kim)).entries.find((e) => e.displayName === 'JB')?.userId ?? '';
        const placed = await call(kim, 'POST', '/community/blocks', { user_id: key });
        expect(placed.body).toEqual({ blocked_user_id: key, blocked: true });

        const lifted = await call(kim, 'DELETE', `/community/blocks/${key}`);

        expect(lifted).toMatchObject({ status: 200, body: { blocked: false } });
        expect(await prisma.userBlock.count({ where: { blocker_id: kim } })).toBe(0);
      });

      type Placed = (id: string) => ReturnType<typeof call>;
      const fromCommunity: Placed = (user_id) =>
        call(kim, 'POST', '/community/blocks', { user_id });
      const fromChat: Placed = (id) => call(kim, 'POST', `/users/${id}/block`);
      const LIFTS: Array<[string, Placed]> = [
        ['Community safety', (id) => call(kim, 'DELETE', `/community/blocks/${id}`)],
        ['Blocked users', (id) => call(kim, 'DELETE', `/users/${id}/block`)],
      ];
      /** Both lists of Kim, whole: every key the two versions of the app read, and no other. */
      const lists = async () => {
        const [community, users] = [
          await call(kim, 'GET', '/community/blocks'),
          await call(kim, 'GET', '/users/blocks'),
        ];
        return [community.body, users.body];
      };
      const at = expect.stringMatching(/^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
      const listed = (...rows: Array<[string, string]>) => [
        { blocks: rows.map(([user_id, name]) => ({ user_id, name, blocked_at: at })) },
        rows.map(([blockedId, displayName]) => ({ blockedId, displayName, blockedAt: at })),
      ];
      const stands = () => prisma.userBlock.count({ where: { blocker_id: kim } });

      it('is listed with the key and the name of the row; one by a user id as before', async () => {
        const [jb, anaRow] = [await keyOf(kim, 'JB'), await keyOf(kim, 'Ana P.')];
        await fromCommunity(jb);
        expect(await lists()).toEqual(listed([jb, 'JB']));
        await fromCommunity(anaRow); // without a chosen name
        expect(await lists()).toEqual(listed([anaRow, 'Ana P.'], [jb, 'JB']));
        await fromChat(ola);
        expect(await lists()).toEqual(listed([ola, 'Ola'], [anaRow, 'Ana P.'], [jb, 'JB']));
      });

      describe.each(LIFTS)('lifted on %s', (_page, lift) => {
        it('by the key, in capitals too, and by the user id', async () => {
          const key = await keyOf(kim, 'JB');
          for (const sent of [key, key.toUpperCase(), jordan]) {
            await fromCommunity(key);
            const res = await lift(sent);
            expect(res.status).toBe(200);
            expect(Object.values(res.body)).toContain(sent);
            expect([await stands(), await lists()]).toEqual([0, listed()]);
            expect(await names(kim)).toEqual(['Ana P.', 'JB', 'Kim O.']);
            expect((await lift(sent)).status).toBe(200); // sent again after a lost answer
          }
        });

        it('by the key the list says, also when a coach has changed since and in capitals', async () => {
          const key = await keyOf(kim, 'JB');
          for (const [placed, sent] of [
            [key, key.toUpperCase()],
            [key.toUpperCase(), key],
          ]) {
            await setCoach(kim, sam);
            await fromCommunity(placed);
            await setCoach(kim, lee);
            expect(await lists()).toEqual(listed([key, 'JB']));
            expect((await lift(sent)).status).toBe(200);
            expect(await stands()).toBe(0);
          }
        });

        it('by the key when it was placed by the user id', async () => {
          const key = await keyOf(kim, 'JB');
          await fromChat(jordan);
          expect((await lift(key)).status).toBe(200);
          expect(await stands()).toBe(0);
        });

        it('a key of another reader, or a made-up one, lifts nothing, like an unknown id', async () => {
          await fromCommunity(await keyOf(kim, 'JB'));
          const unknown = await lift(randomUUID());
          const [anas, another] = [await keyOf(ana, 'JB'), await keyOf(ana, 'Kim O.')];
          await call(ana, 'POST', '/community/blocks', { user_id: anas }); // a block of Ana's own holds it
          for (const sent of [anas, another]) {
            const res = await lift(sent);
            expect(res.status).toBe(unknown.status);
            expect(Object.keys(res.body)).toEqual(Object.keys(unknown.body));
          }
          expect(await stands()).toBe(1);
        });
      });

      describe.each([
        ['the community', fromCommunity],
        ['a chat', fromChat],
      ] as Array<[string, Placed]>)('and one by the user id from %s', (_place, byId) => {
        it('first by the id: the row stays as it is', async () => {
          const key = await keyOf(kim, 'JB');
          await byId(jordan);
          const before = await prisma.userBlock.findMany({ where: { blocker_id: kim } });
          expect((await fromCommunity(key)).status).toBe(200);
          expect(await prisma.userBlock.findMany({ where: { blocker_id: kim } })).toEqual(before);
          expect(await lists()).toEqual(listed([jordan, 'Jordan']));
        });

        it('first from the board: it becomes one by the id, and its key still lifts it', async () => {
          const key = await keyOf(kim, 'JB');
          await fromCommunity(key);
          expect((await byId(jordan)).status).toBeLessThan(300);
          expect(await lists()).toEqual(listed([jordan, 'Jordan']));
          expect(await stands()).toBe(1);
          await setCoach(kim, lee);
          await call(kim, 'DELETE', `/community/blocks/${key}`);
          expect(await stands()).toBe(0);
        });

        it('two at the same moment: both answer yes, one row, and the id is what counts', async () => {
          const key = await keyOf(kim, 'JB');
          const PAIRS: Array<
            [() => ReturnType<typeof call>, () => ReturnType<typeof call>, string]
          > = [
            [() => fromCommunity(key), () => fromCommunity(key), 'JB'],
            [() => byId(jordan), () => byId(jordan), 'Jordan'],
            [() => fromCommunity(key), () => byId(jordan), 'Jordan'],
            [() => byId(jordan), () => fromCommunity(key), 'Jordan'],
          ];
          for (const [one, two, name] of PAIRS) {
            for (let i = 0; i < 8; i += 1) {
              const answers = await Promise.all([one(), two()]);
              expect(answers.map((a) => a.status < 300)).toEqual([true, true]);
              expect(await lists()).toEqual(listed([name === 'JB' ? key : jordan, name]));
              await prisma.userBlock.deleteMany({ where: { blocker_id: kim } });
            }
          }
        });
      });

      it('the name is the one of that day: a new one, none, a stop and a new coach change nothing', async () => {
        const key = await keyOf(kim, 'JB');
        await fromCommunity(key);
        const same = async () => expect(await lists()).toEqual(listed([key, 'JB']));
        await share(jordan, 'Jay');
        await same();
        await fromCommunity(key); // sent again: the row keeps its name
        await same();
        await share(jordan); // cleared
        await same();
        await call(jordan, 'POST', '/me/leaderboard/opt-in', { enabled: false });
        await same();
        await setCoach(jordan, lee);
        await same();
      });

      it('its key and its name are read by the blocker alone (row security)', async () => {
        const key = await keyOf(kim, 'JB');
        await fromCommunity(key);
        const readBy = async (who: string) => {
          let read: unknown;
          const undone = prisma.$transaction(async (tx) => {
            // The grants a Supabase project gives this role; this database has none.
            await tx.$executeRaw`GRANT USAGE ON SCHEMA public TO authenticated`;
            await tx.$executeRaw`GRANT SELECT ON "UserBlock" TO authenticated`;
            await tx.$executeRaw`SET LOCAL ROLE authenticated`;
            await tx.$executeRaw`SELECT set_config('app.current_user_id', ${who}, true),
              set_config('app.current_user_role', ${who === sam ? 'coach' : 'student'}, true)`;
            read = await tx.$queryRaw`SELECT "board_key", "board_name" FROM "UserBlock"`;
            throw new Error('taken back');
          });
          await expect(undone).rejects.toThrow('taken back');
          return read;
        };
        expect(await readBy(kim)).toEqual([{ board_key: key, board_name: 'JB' }]);
        for (const who of [jordan, ana, sam]) expect(await readBy(who)).toEqual([]);
      });

      it('"Member" when the word filter refuses the name since, or the row had left the board', async () => {
        const [jb, anaRow] = [await keyOf(kim, 'JB'), await keyOf(kim, 'Ana P.')];
        await fromCommunity(jb);
        await prisma.$executeRaw`UPDATE "UserBlock" SET "board_name" = 'fuck you' WHERE "blocker_id" = ${kim}`;
        expect(await lists()).toEqual(listed([jb, 'Member']));
        await call(ana, 'POST', '/me/leaderboard/opt-in', { enabled: false });
        expect((await fromCommunity(anaRow)).status).toBe(200); // tapped on a page opened before
        expect(await lists()).toEqual(listed([anaRow, 'Member'], [jb, 'Member']));
      });

      it('a block stays silent everywhere, also in the data export', async () => {
        const audit = new AuditService(prisma);
        const written: Promise<void>[] = [];
        const write: AuditService['write'] = (row) => {
          written.push(audit.write(row));
          return written[written.length - 1];
        };
        const safety = new MessagesSafetyService(
          prisma,
          stub({ write }),
          stub({ capture: () => undefined }),
        );
        const { id: messageId } = await prisma.coachMessage.create({
          data: { coach_id: sam, client_id: jordan, sender_id: jordan, body: 'Hello' },
        });
        try {
          await safety.blockUser(kim, jordan);
          await safety.unblockUser(kim, jordan);
          await safety.reportMessage(sam, { messageId, reason: 'harassment' });
          await write({ action: 'coach.client_archived', actorId: sam, targetUserId: jordan });
          await Promise.all(written);
          const rows = await prisma.auditLog.findMany({ where: { target_user_id: jordan } });
          expect(rows.map((row) => row.action).sort()).toEqual([
            'coach.client_archived',
            'safety.message_reported',
            'safety.user_blocked',
            'safety.user_unblocked',
          ]);
          const exporter = new DataExportService(prisma);
          const build: (user: string, id: string) => Promise<{ buffer: Buffer }> = Reflect.get(
            exporter,
            '_buildArchive',
          ).bind(exporter);
          const copy = JSON.parse((await build(jordan, randomUUID())).buffer.toString('utf8'));
          expect(
            copy.audit_log_entries_about_user.map((row: { action: string }) => row.action),
          ).toEqual(['coach.client_archived']);
          expect(JSON.stringify(copy)).not.toMatch(new RegExp(`safety\\.|${kim}`));
        } finally {
          await prisma.auditLog.deleteMany({ where: { target_user_id: jordan } });
          await prisma.coachMessage.deleteMany({ where: { id: messageId } });
        }
      });
    });

    // ── 5. Who is on the board, and who reads it ────────────────────────────────────────────────────────────────────

    describe('rights', () => {
      it('an archived client is on no board and in no count, reads the own row alone, and is back when active', async () => {
        await prisma.user.update({ where: { id: jordan }, data: { archived_at: new Date() } });

        expect(await names(kim)).toEqual(['Ana P.', 'Kim O.']);
        expect((await board(kim, VIEW)).body.sharing_count).toBe(2);
        expect(await names(jordan)).toEqual(['JB']);
        expect((await board(jordan, VIEW)).body.sharing_count).toBe(1);

        await prisma.user.update({ where: { id: jordan }, data: { archived_at: null } });
        expect(await names(kim)).toEqual(['Ana P.', 'JB', 'Kim O.']);
        expect(await names(jordan)).toEqual(['Ana P.', 'JB', 'Kim O.']);
      });

      it.each(['banned from', 'removed from'])(
        'a client %s the community reads the own row alone and is on nobody else’s board',
        async (how) => {
          const place = { workspace_id: ws, user_id: jordan };
          if (how === 'banned from') await prisma.communityWorkspaceBan.create({ data: place });
          else {
            await prisma.communityMembership.create({
              data: { ...place, cohort_id: everyone, role: 'student', status: 'removed' },
            });
          }
          expect(await names(jordan)).toEqual(['JB']);
          expect((await board(jordan, VIEW)).body).toMatchObject({ selfRank: 1, sharing_count: 1 });
          expect(await names(kim)).toEqual(['Ana P.', 'Kim O.']);
        },
      );

      it('a block, either way, takes both off the board of the other', async () => {
        await prisma.userBlock.create({ data: { blocker_id: jordan, blocked_id: kim } });
        expect(await names(kim)).toEqual(['Ana P.', 'Kim O.']);
        expect(await names(jordan)).toEqual(['Ana P.', 'JB']);
        expect(await names(ana)).toEqual(['Ana P.', 'JB', 'Kim O.']);
      });

      it('a client without a coach, and a coach, read an empty board', async () => {
        await share(nobody, 'Nic');
        for (const who of [nobody, sam]) {
          expect((await board(who, VIEW)).body).toMatchObject({
            entries: [],
            selfRank: null,
            sharing_count: 0,
          });
        }
      });

      it('who does not share gets the number, and no row', async () => {
        expect((await board(ola, VIEW)).body).toMatchObject({ entries: [], sharing_count: 3 });
      });
    });

    // ── 6. A new coach ──────────────────────────────────────────────────────────────────────────────────────────────

    describe('sharing starts off with a new coach, and the chosen name is kept', () => {
      const isOffAndKept = async () => {
        expect(await sharing(jordan)).toEqual([false, 'JB']);
        expect((await board(jordan)).body.viewer).toMatchObject({ is_opted_in: false, rank: null });
      };

      it('given to another coach of the team', async () => {
        const team = new SubCoachesService(
          prisma,
          stub({ refreshCounters: async () => undefined }),
          stub({}),
          stub({}),
        );
        await team.reassignClient(sam, pat, { clientId: jordan });
        await isOffAndKept();
        expect(await names(kim)).toEqual(['Ana P.', 'Kim O.']);
      });

      it('all clients of a coach moved at once', async () => {
        await prisma.user.updateMany({
          where: { id: { in: [jordan, kim, ola] } },
          data: { coach_id: lee },
        });
        await isOffAndKept();
        expect(await names(zoe)).toEqual(['Zoe L.']);
        expect(await sharing(kim)).toEqual([false, null]);
      });

      it('left, and joined another coach', async () => {
        await setCoach(jordan, null);
        await isOffAndKept();
        expect(await prisma.$transaction((tx) => attachPaidJoinTx(tx, jordan, lee))).toBe(true);
        await isOffAndKept();
        expect(await names(zoe)).toEqual(['Zoe L.']);
      });

      it('left, and later came back to the same coach', async () => {
        await setCoach(jordan, null);
        await setCoach(jordan, sam);
        await isOffAndKept();
      });

      it('shared while without a coach, then joined one', async () => {
        await share(nobody, 'Nic');
        expect(await prisma.$transaction((tx) => attachPaidJoinTx(tx, nobody, lee))).toBe(true);
        expect(await sharing(nobody)).toEqual([false, 'Nic']);
      });

      it('the coach closed the account', async () => {
        await prisma.$transaction((tx) =>
          executeErasureManifest(tx, {
            userId: sam,
            email: `community-live-${sam}@example.test`,
            tombstoneEmail: `gone-${sam}@example.test`,
            now: new Date(),
          }),
        );
        expect(
          (await prisma.user.findUniqueOrThrow({ where: { id: jordan } })).coach_id,
        ).toBeNull();
        await isOffAndKept();
      });

      it('the row of the coach is gone', async () => {
        await prisma.user.delete({ where: { id: lee } });
        expect(await sharing(zoe)).toEqual([false, null]);
      });

      it('shares again under the kept name; a new name takes its place; a cleared one gives the usual', async () => {
        await setCoach(jordan, lee);
        await share(jordan);
        expect(await names(zoe)).toEqual(['JB', 'Zoe L.']);
        await share(jordan, 'Jay');
        expect(await names(zoe)).toEqual(['Jay', 'Zoe L.']);
        await share(jordan);
        expect(await names(zoe)).toEqual(['Jordan B.', 'Zoe L.']);
      });

      // A case of the review (LO).
      it('a start sent twice without a name (a lost answer) keeps the kept name', async () => {
        await setCoach(jordan, lee);
        await share(jordan);
        expect(await names(zoe)).toEqual(['JB', 'Zoe L.']);
        await share(jordan);
        expect(await names(zoe)).toEqual(['JB', 'Zoe L.']);
      });

      it('two starts at the same moment keep it too; a stop, or a name chosen since, clears as before', async () => {
        for (let i = 0; i < 8; i += 1) {
          await setCoach(jordan, i % 2 ? sam : lee);
          await Promise.all([share(jordan), share(jordan)]);
          expect(await sharing(jordan)).toEqual([true, 'JB']);
        }
        await setCoach(jordan, lee);
        await share(jordan, 'Jay');
        await share(jordan);
        expect(await sharing(jordan)).toEqual([true, null]);
        await share(jordan, 'JB');
        await setCoach(jordan, sam);
        await share(jordan, ' '); // a blank name is no name
        await call(jordan, 'POST', '/me/leaderboard/opt-in', { enabled: false });
        await share(jordan);
        expect(await sharing(jordan)).toEqual([true, null]);
      });

      it('a stop by the client clears the name, as before', async () => {
        await call(jordan, 'POST', '/me/leaderboard/opt-in', { enabled: false });
        expect(await sharing(jordan)).toEqual([false, null]);
      });
    });

    // ── 7. The database's own rule ──────────────────────────────────────────────────────────────────────────────────

    describe('the rule on the coach field', () => {
      it('does nothing when the same coach is written again, or another field', async () => {
        await setCoach(jordan, sam);
        await prisma.user.updateMany({ where: { coach_id: sam }, data: { coach_id: sam } });
        await prisma.user.update({ where: { id: jordan }, data: { name: 'Jordan Blake II' } });
        expect(await sharing(jordan)).toEqual([true, 'JB']);
      });

      it('left for nobody and back to the same coach in one step: nothing changes', async () => {
        await prisma.$transaction(async (tx) => {
          await setCoach(jordan, null, tx);
          await setCoach(ola, null, tx); // did not share, and does not after
          await setCoach(jordan, sam, tx);
          await setCoach(ola, sam, tx);
        });
        expect([await sharing(jordan), await sharing(ola)]).toEqual([
          [true, 'JB'],
          [false, null],
        ]);
        await share(jordan); // the name was chosen with this coach: without one it is cleared, as before
        expect(await sharing(jordan)).toEqual([true, null]);
        await share(jordan, 'JB');
        // The step is over: the next one starts anew, on the same connection too.
        await setCoach(jordan, null);
        await setCoach(jordan, sam);
        expect(await sharing(jordan)).toEqual([false, 'JB']);
      });

      it('a kept name is still a kept one after such a step, and without a coach', async () => {
        await setCoach(jordan, lee);
        await share(jordan);
        await prisma.$transaction(async (tx) => {
          await setCoach(jordan, null, tx);
          await setCoach(jordan, lee, tx);
        });
        expect(await sharing(jordan)).toEqual([true, 'JB']);
        await share(jordan);
        expect(await sharing(jordan)).toEqual([true, 'JB']);
        await setCoach(jordan, null);
        await share(jordan);
        await share(jordan);
        expect(await sharing(jordan)).toEqual([true, 'JB']);
      });

      it('left for nobody and to another coach in one step: off', async () => {
        await prisma.$transaction(async (tx) => {
          await setCoach(jordan, null, tx);
          await setCoach(jordan, lee, tx);
        });
        expect(await sharing(jordan)).toEqual([false, 'JB']);
      });

      it('left and came back in one step that was taken back: as it was', async () => {
        await expect(
          prisma.$transaction(async (tx) => {
            await setCoach(jordan, null, tx);
            throw new Error('taken back');
          }),
        ).rejects.toThrow('taken back');
        expect(await sharing(jordan)).toEqual([true, 'JB']);
      });

      it('never fails the write: words of any kind in its setting, and a new switch in the same write', async () => {
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.board_sharer_left', '{"%_][>', true)`;
          await setCoach(jordan, lee, tx);
        });
        expect(await sharing(jordan)).toEqual([false, 'JB']);
        const { coach_id } = await prisma.user.update({
          where: { id: jordan },
          data: { coach_id: sam, show_on_leaderboard: true },
        });
        expect(coach_id).toBe(sam);
        expect(await sharing(jordan)).toEqual([false, 'JB']);
      });
    });
  },
);
