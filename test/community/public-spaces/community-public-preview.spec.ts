/**
 * COMMUNITY-PUBLIC-PREVIEW-BE (203-D62, #203-E124; owner pick #ALM-P5 = Style 1 "Channel", #203-E139): the public
 * preview's route contract and its pure parts, read without a database:
 *  - GET /public/spaces/:token and GET /s/:token need no sign-in, are rate-limited as the invite landing is (60 a
 *    minute per address, and every bad token counts as an invite-code miss), and the JSON route sits behind the
 *    community switch;
 *  - the web page escapes what the coach typed and shows store buttons first, then Open in TGP;
 *  - /s/* is a universal link (AASA) and /s/:token is served outside /api.
 * What a stranger reads, the one 404 body and that no member field leaves the server are proved live in
 * test/rls/community-public-preview-rls.spec.ts.
 */
import 'reflect-metadata';
import { readFileSync } from 'fs';
import { join } from 'path';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { RequestMethod } from '@nestjs/common';
import type { Response } from 'express';
import type { JwksVerifierService } from '../../../src/auth/jwks.service';
import { IS_PUBLIC_KEY } from '../../../src/common/decorators/public.decorator';
import { CommunityFeatureFlagGuard } from '../../../src/community/community-feature-flag.guard';
import { CommunityPublicPreviewController } from '../../../src/community/public-spaces/community-public-preview.controller';
import { CommunityPublicPreviewModule } from '../../../src/community/public-spaces/community-public-preview.module';
import {
  CommunityPublicPreviewService,
  type PublicSpacePreview,
} from '../../../src/community/public-spaces/community-public-preview.service';
import { InviteLandingModule } from '../../../src/invite-landing/invite-landing.module';
import { SpaceLandingController } from '../../../src/invite-landing/space-landing.controller';
import { WellKnownController } from '../../../src/invite-landing/well-known.controller';
import type { PrismaService } from '../../../src/prisma.service';
import { LoginThrottleResetService } from '../../../src/throttler/login-throttle-reset.service';
import { stub } from '../../utils/trial-fakes';

type Handler = (...args: never[]) => unknown;
const handler = (c: { prototype: object }, name: string) =>
  (c.prototype as Record<string, Handler>)[name];
const TOKEN = 'Tok_en-0123456789abcdef';

const VIEW: PublicSpacePreview = {
  space: { name: 'Morning <Mobility>', description: 'Ten "minutes" & more', member_count: 212 },
  coach: {
    first_name: 'Sam',
    business_name: "Sam's Strength Club",
    role_line: 'Strength coach',
    photo_url: 'javascript:alert(1)',
    initial: 'S',
  },
  posts: [
    {
      id: '00000000-0000-4000-8000-000000000001',
      title: null,
      text: 'Every weekday <b>one</b> routine.',
      created_at: '2026-12-01T07:00:00.000Z',
      pinned: false,
      reply_count: 38,
      reactions: { '💪': 54 },
    },
  ],
  has_older: false,
  viewer: null,
};

function makeRes() {
  const out = { status: 0, body: '', headers: {} as Record<string, string> };
  const res = {
    status(c: number) {
      out.status = c;
      return res;
    },
    setHeader(k: string, v: string) {
      out.headers[k] = v;
    },
    send(b: string) {
      out.body = b;
      return res;
    },
  };
  return { res: stub<Response>(res), out };
}

/** A miss counter in place of the invite landing's per-address store: records what each lookup counted. */
function countingMisses() {
  const counted: boolean[] = [];
  const misses = stub<LoginThrottleResetService>({
    guardInviteCodeLookup: async <T>(
      _ip: string,
      lookup: () => Promise<T>,
      isMiss: (r: T) => boolean,
    ) => {
      const r = await lookup();
      counted.push(isMiss(r));
      return r;
    },
  });
  return { misses, counted };
}

describe('COMMUNITY-PUBLIC-PREVIEW-BE: the routes', () => {
  afterEach(() => {
    delete process.env.FEATURE_COMMUNITY_API;
  });

  it('GET /public/spaces/:token: no sign-in, 60 a minute per address, behind the community switch', () => {
    const h = handler(CommunityPublicPreviewController, 'get');
    expect(Reflect.getMetadata(PATH_METADATA, CommunityPublicPreviewController)).toBe(
      'public/spaces',
    );
    expect(Reflect.getMetadata(PATH_METADATA, h)).toBe(':token');
    expect(Reflect.getMetadata(METHOD_METADATA, h)).toBe(RequestMethod.GET);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, h)).toBe(true);
    expect(Reflect.getMetadata(GUARDS_METADATA, h)).toEqual([CommunityFeatureFlagGuard]);
    expect({
      limit: Reflect.getMetadata('THROTTLER:LIMITdefault', h),
      ttl: Reflect.getMetadata('THROTTLER:TTLdefault', h),
    }).toEqual({ limit: 60, ttl: 60_000 });
  });

  it("GET /s/:token: no sign-in, 60 a minute per address (the invite landing's limit), served outside /api", () => {
    const h = handler(SpaceLandingController, 'page');
    expect(Reflect.getMetadata(PATH_METADATA, h)).toBe('s/:token');
    expect(Reflect.getMetadata(METHOD_METADATA, h)).toBe(RequestMethod.GET);
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, h)).toBe(true);
    expect({
      limit: Reflect.getMetadata('THROTTLER:LIMITdefault', h),
      ttl: Reflect.getMetadata('THROTTLER:TTLdefault', h),
    }).toEqual({ limit: 60, ttl: 60_000 });
    const main = readFileSync(join(__dirname, '../../../src/main.ts'), 'utf8');
    expect(main).toMatch(/exclude: \[[^\]]*'s\/:token'/);
  });

  it('both routes are registered: the preview module in the invite landing module, beside /join/:code', () => {
    expect(Reflect.getMetadata('imports', InviteLandingModule)).toContain(
      CommunityPublicPreviewModule,
    );
    expect(Reflect.getMetadata('controllers', InviteLandingModule)).toContain(
      SpaceLandingController,
    );
    expect(Reflect.getMetadata('controllers', CommunityPublicPreviewModule)).toEqual([
      CommunityPublicPreviewController,
    ]);
    expect(Reflect.getMetadata('exports', CommunityPublicPreviewModule)).toContain(
      CommunityPublicPreviewService,
    );
  });

  it('a token that opens nothing counts as an invite-code miss on both routes; one that opens a space does not', async () => {
    process.env.FEATURE_COMMUNITY_API = 'true';
    const found = new Map<string, PublicSpacePreview | null>([
      [TOKEN, VIEW],
      ['nope', null],
    ]);
    const service = stub<CommunityPublicPreviewService>({
      find: async (t: string) => found.get(t) ?? null,
    });
    const { misses, counted } = countingMisses();
    const json = new CommunityPublicPreviewController(service, misses);
    const web = new SpaceLandingController(service, misses);
    await expect(json.get(TOKEN)).resolves.toEqual(VIEW);
    await expect(json.get('nope')).rejects.toMatchObject({
      status: 404,
      response: { error: 'not_found', code: 'community.space.invite_not_found' },
    });
    const ok = makeRes();
    await web.page(TOKEN, ok.res, 'iPhone');
    const bad = makeRes();
    await web.page('nope', bad.res, 'iPhone');
    expect([ok.out.status, bad.out.status]).toEqual([200, 404]);
    expect(counted).toEqual([false, true, false, true]);
  });

  it('the page escapes what the coach typed, never links a photo that is not https, and orders the buttons per phone', async () => {
    process.env.FEATURE_COMMUNITY_API = 'true';
    const service = stub<CommunityPublicPreviewService>({ find: async () => VIEW });
    const web = new SpaceLandingController(service, countingMisses().misses);
    const ios = makeRes();
    await web.page(TOKEN, ios.res, 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)');
    expect(ios.out.body).toContain('Morning &lt;Mobility&gt;');
    expect(ios.out.body).toContain('Ten &quot;minutes&quot; &amp; more');
    expect(ios.out.body).toContain('Every weekday &lt;b&gt;one&lt;/b&gt; routine.');
    expect(ios.out.body).not.toContain('javascript:');
    expect(ios.out.body).toContain('212 members');
    expect(ios.out.body).toContain('From Sam');
    expect(ios.out.body).toContain('38 replies. Join to read them.');
    expect(ios.out.body.indexOf('Get TGP on the App Store')).toBeLessThan(
      ios.out.body.indexOf('Open in TGP'),
    );
    expect(ios.out.body).toContain(`href="tgp://s/${TOKEN}"`);
    const droid = makeRes();
    await web.page(TOKEN, droid.res, 'Mozilla/5.0 (Linux; Android 15)');
    expect(droid.out.body.indexOf('Get TGP on Google Play')).toBeLessThan(
      droid.out.body.indexOf('Open in TGP'),
    );
    expect(droid.out.body).toContain(`intent://s/${TOKEN}#Intent;scheme=tgp;package=`);
  });

  it('PIN-PUBLIC-BE: the page says "Pinned" beside a pinned first post, and nothing beside another one', async () => {
    process.env.FEATURE_COMMUNITY_API = 'true';
    const shown = async (pinned: boolean) => {
      const view = { ...VIEW, posts: [{ ...VIEW.posts[0], title: 'Welcome', pinned }] };
      const web = new SpaceLandingController(
        stub<CommunityPublicPreviewService>({ find: async () => view }),
        countingMisses().misses,
      );
      const ios = makeRes();
      await web.page(TOKEN, ios.res, 'iPhone');
      return ios.out.body;
    };
    expect(await shown(true)).toMatch(
      /<span class="tag">Coach<\/span> <span class="when">Pinned<\/span><\/p>/,
    );
    expect(await shown(false)).not.toContain('Pinned');
  });

  it('with the community switch off, the page answers the one bad-link page and reads nothing', async () => {
    const find = jest.fn(async () => VIEW);
    const web = new SpaceLandingController(
      stub<CommunityPublicPreviewService>({ find }),
      countingMisses().misses,
    );
    const off = makeRes();
    await web.page(TOKEN, off.res, 'iPhone');
    expect(off.out.status).toBe(404);
    expect(off.out.body).toContain("This link doesn't work");
    expect(find).not.toHaveBeenCalled();
  });

  it('/s/* is a universal link in the AASA, beside /join/* and /invite/*', () => {
    const env = { ...process.env };
    process.env.NODE_ENV = 'production';
    process.env.APPLE_TEAM_ID = 'TEAMID1234';
    try {
      const { res, out } = makeRes();
      new WellKnownController().appleAppSiteAssociation(res);
      const detail = JSON.parse(out.body).applinks.details[0];
      expect(detail.paths).toEqual(expect.arrayContaining(['/join/*', '/invite/*', '/s/*']));
      expect(detail.components).toContainEqual(expect.objectContaining({ '/': '/s/*' }));
    } finally {
      process.env = env;
    }
  });
});

describe("COMMUNITY-PUBLIC-PREVIEW-BE: the coach's own text is sent exactly as typed (#ALM-E80)", () => {
  // 22 characters, a link's own form (INVITE_TOKEN_REGEX), so find() opens the space.
  const LINK = 'Tok_en-0123456789abcde';
  const PLAIN = { name: 'Morning Mobility', description: 'Ten minutes every weekday.' };
  // 2,000 characters: 6 + 14 x 142 + 6.
  const LONG = `@Dana ${'one more rep. '.repeat(142)}Great!`;

  /** find() over a double that answers every read it makes: the space, its members, the coach, the coach's one
   *  post, its counts, and two people the community knows ("Riley Quinn", "Dana Lee"). */
  function serviceOver(space: { name: string; description: string | null }, body: string) {
    const prisma = stub<PrismaService>({
      $queryRaw: async (sql: TemplateStringsArray) =>
        sql.join('').includes('community_space_invites')
          ? [
              {
                id: '00000000-0000-4000-8000-0000000000b1',
                workspace_id: '00000000-0000-4000-8000-0000000000a1',
                coach_id: 'coach-1',
                ...space,
              },
            ]
          : [],
      user: {
        findUniqueOrThrow: async () => ({ name: 'Sam Rivera', profile: null, coach_profile: null }),
        findUnique: async () => null,
        findMany: async () => [{ name: 'Riley Quinn' }, { name: 'Dana Lee' }],
      },
      communitySpaceRead: { findMany: async () => [] },
      communitySpacePin: { findUnique: async () => null }, // CHAT-PIN-BE: nothing on top
      communityMessage: {
        findMany: async () => [
          {
            id: '00000000-0000-4000-8000-000000000001',
            title: null,
            body,
            created_at: new Date(Date.UTC(2026, 11, 1, 7)),
          },
        ],
      },
    });
    return new CommunityPublicPreviewService(prisma, stub<JwksVerifierService>({}));
  }

  it.each([
    ['"@Dana Lee and Maria Garcia Lopez"', '@Dana Lee and Maria Garcia Lopez'],
    ['"(@Riley)"', '(@Riley)'],
    ['"@Zoë-Ann and @李雷"', '@Zoë-Ann and @李雷'],
    ['"Riley Quinn"', 'Riley Quinn'],
    ['"write to name@host stays"', 'write to name@host stays'],
    ['"" (an empty post)', ''],
    ['"Ten minutes, every weekday."', 'Ten minutes, every weekday.'],
    ['a 2,000-character line starting "@Dana "', LONG],
  ])('the post %s is sent byte for byte', async (_row, typed) => {
    const view = await serviceOver(PLAIN, typed).find(LINK);
    expect(view?.posts[0]?.text).toBe(typed);
  });

  it('the space name "Team @Riley" and the description "With @Riley Quinn" are sent byte for byte', async () => {
    const view = await serviceOver(
      { name: 'Team @Riley', description: 'With @Riley Quinn' },
      'See you Monday.',
    ).find(LINK);
    expect({ name: view?.space.name, description: view?.space.description }).toEqual({
      name: 'Team @Riley',
      description: 'With @Riley Quinn',
    });
  });
});
