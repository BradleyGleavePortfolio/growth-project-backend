// COMMUNITY-PUBLIC-PREVIEW-BE (203-D62, #203-E124; owner pick #ALM-P5 = Style 1 "Channel", #203-E139 "public link -
// style 1"): what a stranger sees from a public space link, live on the replayed migration chain. The real JSON route
// (GET /public/spaces/:token), the real web page (GET /s/:token) and b#1271's real link routes (mint, reset).
// The rule under test: the coach's own top-level posts only; no member field (a member's words, name, initial, photo
// or id) leaves the server for anyone who is not a member, signed in or not; the coach's own text (the posts, the
// space name and its description) is sent exactly as typed, names included (#ALM-E80); every token that opens
// nothing answers one 404 body.
// Coach A: public chat "pub" (21 posts of A's, members' posts and replies, reactions, a mention), public chat "quiet"
// (nothing posted), "cli" for A's clients, a public draft, a public section, a public archived space. Coach Z: a
// public chat in an archived community. R is A's client in "pub"; M joined "pub" with no coach; N is signed in and in
// no space, and banned from A's community (N's reply and reaction count for nothing, the app's count rule); B is
// another coach.
import { randomUUID } from 'crypto';
import { NotFoundException } from '@nestjs/common';
import { PrismaClient, type User } from '@prisma/client';
import type { JwksVerifierService } from '../../src/auth/jwks.service';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { membersNow } from '../../src/community/community-space-access';
import { CommunityLeaveMuteService } from '../../src/community/leave-mute/community-leave-mute.service';
import { CommunityPublicInvitesController } from '../../src/community/public-spaces/community-public-invites.controller';
import { CommunityPublicInvitesService } from '../../src/community/public-spaces/community-public-invites.service';
import { CommunityPublicPreviewController } from '../../src/community/public-spaces/community-public-preview.controller';
import {
  CommunityPublicPreviewService,
  PREVIEW_POSTS,
  type PublicSpacePreview,
} from '../../src/community/public-spaces/community-public-preview.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { escapeHtml } from '../../src/invite-landing/invite-landing.service';
import { SpaceLandingController } from '../../src/invite-landing/space-landing.controller';
import type { PrismaService } from '../../src/prisma.service';
import { LoginThrottleResetService } from '../../src/throttler/login-throttle-reset.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { withPictures } from '../utils/pictures-stub';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'community-public-preview-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

type Key = 'A' | 'B' | 'Z' | 'R' | 'M' | 'N';
type Space = 'pub' | 'quiet' | 'cli' | 'draft' | 'sec' | 'arch' | 'zpub';
const PEOPLE: Key[] = ['A', 'B', 'Z', 'R', 'M', 'N'];
const COACHES: Key[] = ['A', 'B', 'Z'];
const NOT_FOUND = { error: 'not_found', code: 'community.space.invite_not_found' };
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)';
const ANDROID = 'Mozilla/5.0 (Linux; Android 15; Pixel 9)';

(DB_URL ? describe : describe.skip)(
  'COMMUNITY-PUBLIC-PREVIEW-BE: what a stranger sees from a public space link (Style 1)',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const db = stub<PrismaService>(prisma);
    const access = new CommunityAccessService(db);
    const safety = new CommunitySafetyService(db);
    const realtime = stub<CommunityRealtimeService>({
      broadcastCommunityEvent: async () => undefined,
    });
    const invites = new CommunityPublicInvitesController(
      new CommunityPublicInvitesService(
        db,
        access,
        new CommunityLeaveMuteService(db, access, safety, realtime),
      ),
    );
    const run = randomUUID().slice(0, 8);
    const ids = <K extends string>(list: readonly K[]) =>
      Object.fromEntries(list.map((k) => [k, randomUUID()])) as Record<K, string>;
    const id = ids(PEOPLE);
    const sub = ids(PEOPLE);
    const ws = ids(['A', 'Z'] as const);
    const space = ids(['pub', 'quiet', 'cli', 'draft', 'sec', 'arch', 'zpub'] as const);
    // Every name is unusual on purpose: a test that finds any of these words in an answer found a leak.
    const NAME: Record<Key, string> = {
      A: `Avery${run} Coachman`,
      B: `Blake${run} Othercoach`,
      Z: `Zane${run} Archived`,
      R: `Riley${run} Quinlanova`,
      M: `Morgan${run} Pembertonish`,
      N: `Nadia${run} Outsiderly`,
    };
    const ROLE = (k: Key) => (COACHES.includes(k) ? 'coach' : 'student');
    // A valid session is a bearer token whose subject is a person; anything else is no session.
    const jwks = stub<JwksVerifierService>({
      verify: async (t: string) => {
        const k = PEOPLE.find((p) => t === `session-${p}`);
        if (!k) throw new Error('bad token');
        return { sub: sub[k] };
      },
    });
    const { service } = withPictures(
      new CommunityPublicPreviewService(db, jwks),
      Object.fromEntries(PEOPLE.map((k) => [id[k], `https://cdn.test/${k}-${run}.jpg`])),
    );
    const misses = new LoginThrottleResetService(undefined);
    const json = new CommunityPublicPreviewController(service, misses);
    const web = new SpaceLandingController(service, misses);
    const user = (k: Key) =>
      stub<User>({ id: id[k], role: ROLE(k), coach_id: k === 'R' ? id.A : null });
    const req = (k: Key) =>
      stub<Parameters<CommunityPublicInvitesController['join']>[0]>({ user: user(k) });
    const ip = { headers: { 'fly-client-ip': `203.0.113.${Math.floor(Math.random() * 200) + 1}` } };
    const get = (t: string, k?: Key | 'bad') =>
      json.get(t, k ? `Bearer session-${k}` : undefined, ip) as Promise<PublicSpacePreview>;
    const fail = (p: Promise<unknown>) =>
      p.then(
        () => ({ status: 200 as number, body: undefined as unknown }),
        (e: { status?: number; getResponse?: () => unknown }) => ({
          status: e.status ?? 500,
          body: e.getResponse?.(),
        }),
      );
    const page = async (t: string, ua = IPHONE) => {
      const headers: Record<string, string> = {};
      const out = { status: 0, body: '', headers };
      const res = {
        status(c: number) {
          out.status = c;
          return res;
        },
        setHeader(k: string, v: string) {
          headers[k] = v;
        },
        send(b: string) {
          out.body = b;
          return res;
        },
      };
      await web.page(t, stub<Parameters<SpaceLandingController['page']>[1]>(res), ua, ip);
      return out;
    };
    const tokenOf = async (s: Space) => (await invites.link(req('A'), space[s])).invite.token;
    // A token written by hand for a space that does not take people by link (the coach routes refuse to mint one).
    const plant = async (s: Space) => {
      const t = `${s.charAt(0).toUpperCase()}${randomUUID().replace(/-/g, '').slice(0, 21)}`;
      await prisma.$executeRaw`INSERT INTO "community_space_invites" ("cohort_id", "token") VALUES (${space[s]}::uuid, ${t})`;
      return t;
    };
    let clock = Date.now() - 3 * 60 * 60 * 1000;
    const at = () => new Date((clock += 60_000));
    const say = async (k: Key, s: Space, body: string, extra: Record<string, unknown> = {}) =>
      (
        await prisma.communityMessage.create({
          data: {
            workspace_id: s === 'zpub' ? ws.Z : ws.A,
            cohort_id: space[s],
            scope: 'cohort',
            sender_id: id[k],
            body,
            created_at: at(),
            ...extra,
          },
        })
      ).id;
    const reply = async (
      k: Key,
      root: string,
      body: string,
      extra: Record<string, unknown> = {},
    ) => {
      const r = await prisma.communityMessage.findFirstOrThrow({
        where: { id: root },
        select: { created_at: true },
      });
      return say(k, 'pub', body, {
        parent_message_id: root,
        parent_message_at: r.created_at,
        ...extra,
      });
    };
    const react = (k: Key, target: string, emoji: string) =>
      prisma.communityResponse.create({
        data: {
          workspace_id: ws.A,
          target_type: 'message',
          target_id: target,
          user_id: id[k],
          response_kind: emoji,
        },
      });

    // What no answer may carry (#ALM-P5 "What no member's name or private content may show").
    const MEMBER_WORDS = [
      `member-words-${run}`,
      `coach-reply-${run}`,
      `win-title-${run}`,
      `deleted-${run}`,
      `other-space-${run}`,
      `system-${run}`,
    ];
    const memberTrace = (k: Key) => [
      NAME[k].split(' ')[0],
      NAME[k].split(' ')[1],
      id[k],
      `https://cdn.test/${k}-${run}.jpg`,
    ];
    // Everything of R, M, N and B (B: another coach, in no space here), except the viewer's own first name, which
    // the viewer block gives back to the viewer alone.
    const leaks = (text: string, viewer?: Key) =>
      [...MEMBER_WORDS, ...(['R', 'M', 'N', 'B'] as const).flatMap(memberTrace)]
        .filter((w) => !(viewer && w === NAME[viewer].split(' ')[0]))
        .filter((w) => text.includes(w));
    // #ALM-E80: the coach's own text (posts[].text, space.name, space.description) is sent as typed and may name
    // people. The scan reads every other field: the JSON with those three emptied, the page with them cut out.
    const otherFields = (v: PublicSpacePreview) =>
      JSON.stringify({
        ...v,
        space: { ...v.space, name: '', description: '' },
        posts: v.posts.map((p) => ({ ...p, text: '' })),
      });
    const otherPage = (html: string, v: PublicSpacePreview) =>
      [v.space.name, v.space.description ?? '', ...v.posts.map((p) => p.text)]
        .filter((t) => t !== '')
        .reduce((rest, t) => rest.split(escapeHtml(t)).join(''), html);

    let posts: string[] = [];
    let latest = '';

    beforeAll(async () => {
      process.env.FEATURE_COMMUNITY_API = 'true';
      for (const k of PEOPLE) {
        await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${id[k]}, ${sub[k]}, ${`preview-${id[k]}`}, ${NAME[k]}, ${ROLE(k)}::"Role", ${k === 'R' ? id.A : null})`;
      }
      await prisma.coachProfile.create({
        data: {
          user_id: id.A,
          invite_code: `PRV${run}`,
          business_name: `Avery Strength ${run}`,
          headline: 'Strength coach',
        },
      });
      await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at", "archived_at")
      VALUES (${ws.A}::uuid, ${id.A}, 'Preview workspace', ${`preview-${run}-a`}, now(), NULL),
             (${ws.Z}::uuid, ${id.Z}, 'Closed workspace', ${`preview-${run}-z`}, now(), now())`;
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "description", "kind", "posting_policy", "visibility", "status", "archived_at", "updated_at")
      VALUES (${space.pub}::uuid, ${ws.A}::uuid, 'Morning Mobility', 'Ten minutes every weekday.', 'chat', 'all', 'public', 'active', NULL, now()),
             (${space.quiet}::uuid, ${ws.A}::uuid, 'Quiet public', NULL, 'chat', 'all', 'public', 'active', NULL, now()),
             (${space.cli}::uuid, ${ws.A}::uuid, 'Clients only', NULL, 'chat', 'all', 'clients', 'active', NULL, now()),
             (${space.draft}::uuid, ${ws.A}::uuid, 'Draft public', NULL, 'chat', 'all', 'public', 'draft', NULL, now()),
             (${space.sec}::uuid, ${ws.A}::uuid, 'Public heading', NULL, 'section', 'coach', 'public', 'active', NULL, now()),
             (${space.arch}::uuid, ${ws.A}::uuid, 'Old public', NULL, 'chat', 'all', 'public', 'archived', now(), now()),
             (${space.zpub}::uuid, ${ws.Z}::uuid, 'Z public', NULL, 'chat', 'all', 'public', 'active', NULL, now())`;
      for (const k of ['R', 'M'] as const) {
        await prisma.$executeRaw`INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "joined_at", "updated_at")
        VALUES (${randomUUID()}::uuid, ${ws.A}::uuid, ${space.pub}::uuid, ${id[k]}, 'student', 'active', now(), now())`;
      }
      // 21 posts of A's, oldest first; the newest names R with "@" and M in full, and has a thread.
      for (let i = 0; i < PREVIEW_POSTS; i += 1)
        posts.push(await say('A', 'pub', `Routine ${i + 1}`));
      await say('R', 'pub', `member-words-${run} from Riley`);
      await say('A', 'pub', `deleted-${run}`, { deleted_at: new Date(), visibility: 'hidden' });
      await say('A', 'pub', `system-${run}`, {
        kind: 'system',
        plan_context_type: 'community_challenge_optin',
        plan_context_id: randomUUID(),
      });
      await say('A', 'cli', `other-space-${run}`);
      latest = await say(
        'A',
        'pub',
        `Great form @${NAME.R.split(' ')[0]}, and thanks ${NAME.M} for the tip. Ask @someone_else too.`,
      );
      posts = [...posts, latest];
      await reply('R', latest, `member-words-${run} reply one`);
      await reply('M', latest, `member-words-${run} reply two`);
      await reply('A', latest, `coach-reply-${run} to ${NAME.R}`);
      await reply('M', latest, `deleted-${run} reply`, {
        deleted_at: new Date(),
        visibility: 'hidden',
      });
      await react('R', latest, '💪');
      await react('M', latest, '💪');
      await react('R', latest, '👏');
      // N is banned from A's community: N's reply and reaction add nothing to a count (common/count-rule.ts).
      await prisma.communityWorkspaceBan.create({
        data: { workspace_id: ws.A, user_id: id.N, banned_by_id: id.A },
      });
      await reply('N', latest, `member-words-${run} banned reply`);
      await react('N', latest, '💪');
      await prisma.communityWin.create({
        data: {
          user_id: id.R,
          coach_id: id.A,
          title: `win-title-${run}`,
          description: `win-title-${run} more`,
        },
      });
    });
    afterAll(async () => {
      delete process.env.FEATURE_COMMUNITY_API;
      await prisma.$disconnect();
    });

    it("a stranger reads the space, the coach card and the coach's own latest 20 top-level posts, newest first", async () => {
      const view = await get(await tokenOf('pub'));
      expect(Object.keys(view).sort()).toEqual(['coach', 'has_older', 'posts', 'space', 'viewer']);
      expect(view.space).toEqual({
        name: 'Morning Mobility',
        description: 'Ten minutes every weekday.',
        member_count: (await membersNow(db, { id: space.pub, workspace_id: ws.A })).length,
      });
      expect(view.coach).toEqual({
        first_name: NAME.A.split(' ')[0],
        business_name: `Avery Strength ${run}`,
        role_line: 'Strength coach',
        photo_url: `https://cdn.test/A-${run}.jpg`,
        initial: 'A',
      });
      expect(view.posts.map((p) => p.id)).toEqual([...posts].reverse().slice(0, PREVIEW_POSTS));
      expect(view.has_older).toBe(true);
      for (const p of view.posts) {
        expect(Object.keys(p).sort()).toEqual([
          'created_at',
          'id',
          'pinned',
          'reactions',
          'reply_count',
          'text',
          'title',
        ]);
        expect(p).toMatchObject({ title: null, pinned: false });
      }
      expect(view.posts[1]).toMatchObject({
        text: `Routine ${PREVIEW_POSTS}`,
        reply_count: 0,
        reactions: {},
      });
      expect(view.viewer).toBeNull();
    });

    it('a post carries its live replies and its reactions as counts, never who; a banned member adds nothing', async () => {
      const view = await get(await tokenOf('pub'));
      expect(view.posts[0]).toMatchObject({
        id: latest,
        reply_count: 3,
        reactions: { '💪': 2, '👏': 1 },
      });
    });

    it('the coach\'s post that names R with "@" and M in full is sent exactly as typed (#ALM-E80)', async () => {
      const view = await get(await tokenOf('pub'));
      expect(view.posts[0].text).toBe(
        `Great form @${NAME.R.split(' ')[0]}, and thanks ${NAME.M} for the tip. Ask @someone_else too.`,
      );
    });

    it("no member field reaches a stranger, a signed-in non-member or a member: every field but the coach's own text (JSON and page)", async () => {
      const t = await tokenOf('pub');
      const view = await get(t);
      expect(leaks(otherFields(view))).toEqual([]);
      for (const k of ['N', 'R', 'M', 'B', 'A'] as const)
        expect({ k, leaks: leaks(otherFields(await get(t, k)), k) }).toEqual({ k, leaks: [] });
      const html = await page(t);
      expect(html.status).toBe(200);
      expect(leaks(otherPage(html.body, view))).toEqual([]);
      expect(leaks(otherPage((await page(t, ANDROID)).body, view))).toEqual([]);
      // Control: the scan finds what is there, and keeps only the viewer's own first name.
      expect(leaks(`x ${NAME.R} y ${NAME.N}`, 'N')).toEqual([
        ...memberTrace('R').slice(0, 2),
        NAME.N.split(' ')[1],
      ]);
    });

    it("the coach's own text leaves the server byte for byte as stored: every post's text, the space name and its description", async () => {
      const view = await get(await tokenOf('pub'));
      const stored = await prisma.communityMessage.findMany({
        where: { id: { in: view.posts.map((p) => p.id) } },
        select: { id: true, body: true },
      });
      const body = new Map(stored.map((m) => [m.id, m.body]));
      expect({
        name: view.space.name,
        description: view.space.description,
        texts: view.posts.map((p) => p.text),
      }).toEqual({
        name: 'Morning Mobility',
        description: 'Ten minutes every weekday.',
        texts: view.posts.map((p) => body.get(p.id)),
      });
    });

    it("the viewer block: none without a valid session; with one, the person's own first name and whether they are in", async () => {
      const t = await tokenOf('pub');
      expect((await get(t)).viewer).toBeNull();
      expect((await get(t, 'bad')).viewer).toBeNull();
      expect((await get(t, 'N')).viewer).toEqual({
        is_member: false,
        is_coach: false,
        first_name: NAME.N.split(' ')[0],
      });
      expect((await get(t, 'R')).viewer).toEqual({
        is_member: true,
        is_coach: false,
        first_name: NAME.R.split(' ')[0],
      });
      expect((await get(t, 'A')).viewer).toMatchObject({
        is_coach: true,
        first_name: NAME.A.split(' ')[0],
      });
      expect((await get(t, 'B')).viewer).toEqual({
        is_member: false,
        is_coach: false,
        first_name: NAME.B.split(' ')[0],
      });
    });

    it('a public space with no posts yet answers an empty list', async () => {
      const view = await get(await tokenOf('quiet'));
      expect(view).toMatchObject({
        posts: [],
        has_older: false,
        space: { name: 'Quiet public', description: null },
      });
    });

    it('one 404 body for every token that opens nothing: malformed, unknown, reset, private, draft, section, archived, closed community', async () => {
      const live = await tokenOf('pub');
      const old = await tokenOf('quiet');
      const fresh = (await invites.reset(req('A'), space.quiet)).invite.token;
      expect(fresh).not.toBe(old);
      expect((await get(fresh)).space.name).toBe('Quiet public'); // control: the new link opens it
      const zpub = await plant('zpub');
      const bad: Record<string, string> = {
        malformed: 'abc',
        unknown: `U${randomUUID().replace(/-/g, '').slice(0, 21)}`,
        reset: old,
        private: await plant('cli'),
        draft: await plant('draft'),
        section: await plant('sec'),
        archived: await plant('arch'),
        closedCommunity: zpub,
      };
      expect((await get(live)).space.name).toBe('Morning Mobility'); // control
      const pages: string[] = [];
      for (const [why, t] of Object.entries(bad)) {
        const r = await fail(get(t));
        expect({ why, ...r }).toEqual({ why, status: 404, body: NOT_FOUND });
        const r2 = await fail(get(t, 'N'));
        expect({ why, ...r2 }).toEqual({ why, status: 404, body: NOT_FOUND });
        const html = await page(t);
        expect({ why, status: html.status }).toEqual({ why, status: 404 });
        pages.push(html.body.replace(/nonce="[^"]*"/g, 'nonce=""'));
      }
      expect(new Set(pages).size).toBe(1);
      expect(pages[0]).not.toContain('Quiet public');
      expect(await fail(get(old))).toEqual({ status: 404, body: NOT_FOUND });
      expect((await fail(get(old))).body).toEqual((await fail(get(bad.unknown))).body);
      expect(new NotFoundException(NOT_FOUND).getResponse()).toEqual(NOT_FOUND);
    });

    it("the web page: the space, the coach card, store first then Open in TGP, the coach's newest post with its count", async () => {
      const t = await tokenOf('pub');
      const ios = await page(t, IPHONE);
      expect(ios.status).toBe(200);
      expect(ios.headers['Cache-Control']).toBe('no-store, max-age=0');
      expect(ios.headers['Content-Security-Policy']).toContain("default-src 'none'");
      expect(ios.body).toContain('Morning Mobility');
      expect(ios.body).toContain(NAME.A.split(' ')[0]);
      expect(ios.body).toContain('Strength coach');
      expect(ios.body).toContain('Get TGP on the App Store');
      expect(ios.body.indexOf('Get TGP on the App Store')).toBeLessThan(
        ios.body.indexOf('Open in TGP'),
      );
      expect(ios.body).toContain(`href="tgp://s/${t}"`);
      expect(ios.body).toContain('Joining is free. Members see first names only.');
      expect(ios.body).toContain('3 replies. Join to read them.');
      expect(ios.body).toContain(`Great form @${NAME.R.split(' ')[0]}`);
      expect(ios.body).toContain('<meta name="robots" content="noindex,nofollow" />');
      const android = await page(t, ANDROID);
      expect(android.body.indexOf('Get TGP on Google Play')).toBeLessThan(
        android.body.indexOf('Open in TGP'),
      );
      expect(android.body).toContain(`intent://s/${t}#Intent;scheme=tgp;`);
    });
  },
);
