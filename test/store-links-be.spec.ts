// STORE-LINKS-BE - after launch the owner changes APP_STORE_URL and
// PLAY_STORE_URL and nothing else: every email already sent and every page
// that links to /download must then lead to the store. Also: an old email link
// of a deleted account writes nothing, and two first taps at the same instant
// both get the calm page.
import { randomUUID } from 'crypto';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { INestApplication, Logger, Provider, Type } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import type { AuditService } from '../src/audit/audit.service';
import { appDownloadUrl, storeListing } from '../src/common/store-links';
import type { CommunityPublicPreviewService } from '../src/community/public-spaces/community-public-preview.service';
import { EmailService } from '../src/email/email.service';
import type { InviteCodesService } from '../src/invite-codes/invite-codes.service';
import { InviteLandingController } from '../src/invite-landing/invite-landing.controller';
import { InviteLandingService } from '../src/invite-landing/invite-landing.service';
import { SpaceLandingController } from '../src/invite-landing/space-landing.controller';
import {
  DIGEST_PUBLIC_ORIGIN,
  UNSUBSCRIBE_KINDS,
  digestLinksFor,
  signUnsubscribeToken,
  verifyUnsubscribeToken,
  type UnsubscribeKind,
} from '../src/notifications/digest-links';
import { DigestUnsubscribeController } from '../src/notifications/digest-unsubscribe.controller';
import { NotificationsService } from '../src/notifications/notifications.service';
import { PrismaService } from '../src/prisma.service';
import { PublicPagesController } from '../src/public-pages/public-pages.controller';
import {
  renderDigestUnsubscribePage,
  renderDownloadPage,
} from '../src/public-pages/public-pages.html';
import { PAY_PAGE_COPY } from '../src/storefront/pay-page.html';
import { LoginThrottleResetService } from '../src/throttler/login-throttle-reset.service';
import { answerAccountLock } from './support/account-lock';
import { NO_ANDROID_APP } from './support/app-buttons';
import { CONFIRM_LINK, sendGuestEmail } from './support/guest-email-harness';
import { nudgeEmailHarness } from './support/nudge-email-harness';
import { StatefulPrisma } from './support/stateful-prisma';
import { stub } from './utils/trial-fakes';

const OURS = 'https://app.trygrowthproject.com/download';
const STORES = {
  ios: {
    name: 'APP_STORE_URL',
    path: '/download/ios',
    real: 'https://apps.apple.com/us/app/the-growth-project/id6765847915',
    host: 'apps.apple.com',
    rest: '/us/app/the-growth-project/id6765847915',
    ci: 'https://apps.apple.com/app/id0',
    notAListing: 'https://apps.apple.com/us/developer/the-growth-project/id6765847915',
  },
  android: {
    name: 'PLAY_STORE_URL',
    path: '/download/android',
    real: 'https://play.google.com/store/apps/details?id=com.growthproject.app',
    host: 'play.google.com',
    rest: '/store/apps/details?id=com.growthproject.app',
    ci: 'https://play.google.com/store/apps/details?id=ci',
    notAListing: 'https://play.google.com/store/apps/details?hl=en',
  },
} as const;
type Platform = keyof typeof STORES;
const PLATFORMS = Object.keys(STORES) as Platform[];

// STORE-LINKS-2-BE: [what it is, the setting, where the person lands]
const LISTINGS: Record<Platform, Array<[string, string, string]>> = {
  ios: [
    [
      'no country in front',
      'https://apps.apple.com/app/id6765847915',
      'https://apps.apple.com/app/id6765847915',
    ],
    ['a slash at the end', `${STORES.ios.real}/`, `${STORES.ios.real}/`],
    [
      'the country in capitals',
      STORES.ios.real.replace('/us/', '/US/'),
      STORES.ios.real.replace('/us/', '/US/'),
    ],
    [
      'the host in capitals: the parsed address is sent',
      STORES.ios.real.replace('apps.apple.com', 'APPS.Apple.com'),
      STORES.ios.real,
    ],
    [
      'a line break inside: the parsed address is sent',
      STORES.ios.real.replace('/app/', '/app\r\n/'),
      STORES.ios.real,
    ],
  ],
  android: [
    [
      'the name of the app in the path',
      'https://play.google.com/store/apps/details/TGP_Fitness?id=com.growthproject.app',
      'https://play.google.com/store/apps/details/TGP_Fitness?id=com.growthproject.app',
    ],
    [
      'the name of the app and a slash',
      'https://play.google.com/store/apps/details/TGP_Fitness/?id=com.growthproject.app',
      'https://play.google.com/store/apps/details/TGP_Fitness/?id=com.growthproject.app',
    ],
    [
      'a slash before the id',
      'https://play.google.com/store/apps/details/?id=com.growthproject.app',
      'https://play.google.com/store/apps/details/?id=com.growthproject.app',
    ],
    [
      'the host in capitals: the parsed address is sent',
      STORES.android.real.replace('play.google.com', 'PLAY.Google.com'),
      STORES.android.real,
    ],
    [
      'a line break inside: the parsed address is sent',
      STORES.android.real.replace('/apps/', '/apps\r\n/'),
      STORES.android.real,
    ],
  ],
};

/** [what it is, the setting]: a store's own host, but not this app's page on it. */
const NO_LISTINGS: Record<Platform, Array<[string, string]>> = {
  ios: [
    ['the ci value', STORES.ios.ci],
    ['cut in the name', 'https://apps.apple.com/us/app/the-gro'],
    ['cut before the number', 'https://apps.apple.com/us/app/the-growth-project/id'],
    ["another company's app", 'https://apps.apple.com/us/app/another-app/id310633997'],
    ['a digit missing at the end', STORES.ios.real.slice(0, -1)],
    ['a digit too many', `${STORES.ios.real}0`],
    ['a digit too many in front', STORES.ios.real.replace('/id', '/id1')],
    ['two digits swapped', STORES.ios.real.replace('6765847915', '6765847951')],
    ['more after the number', `${STORES.ios.real}/anything`],
    ['the start page of the store', 'https://apps.apple.com/'],
    ['a developer page', STORES.ios.notAListing],
    ['another port', STORES.ios.real.replace('.com/', '.com:8443/')],
    ['a dot after the host', STORES.ios.real.replace('.com/', '.com./')],
    ['the older store host, cut', 'https://itunes.apple.com/us/app/the-gro'],
    ['the other store', STORES.android.real],
  ],
  android: [
    ['the ci value', STORES.android.ci],
    ['cut in the id', 'https://play.google.com/store/apps/details?id=com.growthproject'],
    ["another company's app", 'https://play.google.com/store/apps/details?id=com.example.other'],
    ['the id in capitals', 'https://play.google.com/store/apps/details?id=COM.GROWTHPROJECT.APP'],
    ['the path in capitals', STORES.android.real.replace('/apps/details', '/Apps/Details')],
    ['two ids', `${STORES.android.real}&id=com.example.other`],
    ['no id', STORES.android.notAListing],
    [
      'another page of the store, with the id',
      'https://play.google.com/store/apps/dev?id=com.growthproject.app',
    ],
    [
      'more after the name',
      'https://play.google.com/store/apps/details/a/b?id=com.growthproject.app',
    ],
    // The invite link of this app itself: test/android-invite-be.spec.ts.
    ["another company's test program", 'https://play.google.com/apps/testing/com.example.other'],
    ['another port', STORES.android.real.replace('.com/', '.com:8443/')],
    ['the other store', STORES.ios.real],
  ],
};

/** STORE-LINKS-2-BE: [what it is, the setting for the iPhone, for Android]: an https address on another host. */
const OTHER_HOSTS: Array<[string, string, string]> = [
  [
    'a typing error in the host',
    STORES.ios.real.replace('apps.apple.com', 'apps.aple.com'),
    STORES.android.real.replace('play.google.com', 'play.gogle.com'),
  ],
  [
    'www in front of the store',
    STORES.ios.real.replace('https://', 'https://www.'),
    STORES.android.real.replace('https://', 'https://www.'),
  ],
  [
    'the store in front of another host',
    STORES.ios.real.replace('.com/', '.com.example.com/'),
    STORES.android.real.replace('.com/', '.com.example.com/'),
  ],
  [
    'a test program and a short link',
    'https://testflight.apple.com/join/AbCd1234',
    'https://example.com/a',
  ],
  ['another site', 'https://get.example.com/ios', 'https://get.example.com/android'],
  [
    'our page on another host of ours',
    'https://staging.example.com/download/ios',
    'https://staging.example.com/download/android',
  ],
  ['our own page with a query', `${OURS}/ios?a=1`, `${OURS}/android?a=1`],
];

const ENV_NAMES = [
  'APP_STORE_URL',
  'PLAY_STORE_URL',
  'PUBLIC_INVITE_BASE_URL',
  'ANDROID_PACKAGE_NAME',
  'FEATURE_COMMUNITY_API',
  'RECENT_AUTH_SECRET',
];
const savedEnv = Object.fromEntries(ENV_NAMES.map((n) => [n, process.env[n]]));
const setEnv = (name: string, value: string | undefined) => {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
};

let app: INestApplication | null = null;
beforeEach(() => {
  for (const name of ENV_NAMES) delete process.env[name];
  process.env.RECENT_AUTH_SECRET = 'r'.repeat(48);
});
afterEach(async () => {
  if (app) await app.close();
  app = null;
});
afterAll(() => {
  for (const name of ENV_NAMES) setEnv(name, savedEnv[name]);
});

async function serve(controller: Type<unknown>, providers: Provider[] = []): Promise<number> {
  if (app) await app.close();
  const mod = await Test.createTestingModule({ controllers: [controller], providers }).compile();
  app = mod.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  return (app.getHttpServer().address() as AddressInfo).port;
}

/** One request, redirects not followed. */
function call(port: number, path: string, method = 'GET', headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
    (resolve, reject) => {
      http
        .request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c: string) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        })
        .on('error', reject)
        .end();
    },
  );
}

describe.each(PLATFORMS)('GET /download/%s', (platform) => {
  const store = STORES[platform];
  const page = renderDownloadPage(platform);
  const query = platform === 'ios' ? '?pt=1&mt=8' : '&hl=en';

  it.each([
    ['a real listing', store.real, store.real],
    ['a real listing with a query', store.real + query, store.real + query],
    ['a real listing with spaces around it', `  ${store.real}\n`, store.real],
  ])('%s: sends the person straight to the store', async (_name, value, target) => {
    process.env[store.name] = value;
    const port = await serve(PublicPagesController);
    for (const method of ['GET', 'HEAD']) {
      const res = await call(port, store.path, method);
      expect(res.status).toBe(302);
      expect(res.headers.location).toBe(target);
      expect(res.headers['cache-control']).toBe('public, max-age=300');
    }
  });

  it.each([
    ['not set', undefined],
    ['empty', ''],
    ['spaces', '   '],
    ['http', store.real.replace('https:', 'http:')],
    ['our own page', OURS + store.path.slice('/download'.length)],
    ['our own page with a slash', `${OURS}${store.path.slice('/download'.length)}/`],
    ['our own page with a query', `${OURS}${store.path.slice('/download'.length)}?a=${store.real}`],
    ['another host', `https://example.com${store.rest}`],
    ['another host with the listing in its query', `https://example.com/?to=${store.real}`],
    ['a host that starts like the store', `https://${store.host}.example${store.rest}`],
    ['a host that ends like the store', `https://not${store.host}${store.rest}`],
    ['the store as a user name', `https://${store.host}@example.com${store.rest}`],
    ['a user name before the store', `https://someone@${store.host}${store.rest}`],
    ['another port', `https://${store.host}:8443${store.rest}`],
    ['the other store', STORES[platform === 'ios' ? 'android' : 'ios'].real],
    ['a page of the store that is no listing', store.notAListing],
    ['broken text', 'https://%%%'],
    ['the ci value', store.ci],
    ['a very long text', 'x'.repeat(20_000)],
    ['a very long address', `${store.real}${query}&x=${'x'.repeat(20_000)}`],
  ])('%s: the page stays letter for letter', async (_name, value) => {
    setEnv(store.name, value);
    const port = await serve(PublicPagesController);
    const get = await call(port, store.path);
    expect(get.status).toBe(200);
    expect(get.headers.location).toBeUndefined();
    expect(get.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(get.headers['cache-control']).toBe('public, max-age=300');
    expect(get.body).toBe(page);
    const head = await call(port, store.path, 'HEAD');
    expect([head.status, head.headers.location, head.body]).toEqual([200, undefined, '']);
  });

  // STORE-LINKS-2-BE: the forms in which the stores themselves name the app's page.
  it.each(LISTINGS[platform])('%s: is a listing too', async (_name, value, target) => {
    process.env[store.name] = value;
    const port = await serve(PublicPagesController);
    const res = await call(port, store.path);
    expect([res.status, res.headers.location]).toEqual([302, target]);
    expect(storeListing(platform, value)).toBe(target);
    expect(appDownloadUrl(platform, value)).toBe(value.trim());
  });

  // STORE-LINKS-2-BE: the store's own host, but not this app's page on it (a typing error, a test program).
  it.each(NO_LISTINGS[platform])(
    '%s: no listing, so our own page stands there, everywhere',
    async (_name, value) => {
      process.env[store.name] = value;
      const port = await serve(PublicPagesController);
      const res = await call(port, store.path);
      expect([res.status, res.headers.location]).toEqual([200, undefined]);
      expect(res.body).toBe(page);
      expect(appDownloadUrl(platform, value)).toBe(`${OURS}/${platform}`);
      expect(appDownloadUrl(platform, value, 'https://staging.example.com')).toBe(
        `https://staging.example.com/download/${platform}`,
      );
    },
  );

  // STORE-LINKS-2-BE: a setting is this app's listing or our own page stands there, whatever host it names.
  it.each(OTHER_HOSTS)('%s: our own page stands there', async (_name, ios, android) => {
    const value = platform === 'ios' ? ios : android;
    process.env[store.name] = value;
    const port = await serve(PublicPagesController);
    const res = await call(port, store.path);
    expect([res.status, res.headers.location, res.body]).toEqual([200, undefined, page]);
    expect(storeListing(platform, value)).toBeNull();
    expect(appDownloadUrl(platform, value)).toBe(`${OURS}/${platform}`);
    expect(appDownloadUrl(platform, value, 'https://staging.example.com')).toBe(
      `https://staging.example.com/download/${platform}`,
    );
  });

  it('reads the setting at each request, and nothing of the request reaches the address', async () => {
    const port = await serve(PublicPagesController);
    expect((await call(port, store.path)).status).toBe(200);
    process.env[store.name] = store.real;
    const spoofed = await call(
      port,
      `${store.path}?id=com.other.app&next=https://example.com`,
      'GET',
      { host: 'example.com', 'x-forwarded-host': 'example.com', referer: 'https://example.com/' },
    );
    expect(spoofed.headers.location).toBe(store.real);
    delete process.env[store.name];
    expect((await call(port, store.path)).status).toBe(200);
  });
});

describe('a missing or broken store setting leads to our download page, everywhere', () => {
  const preview = {
    valid: true,
    coach_id: 'c1',
    coach_name: 'Lara Hayes',
    business_name: null,
    branding: { accent_color: null, logo_url: null },
  };
  const space = {
    space: { name: 'Mobility', description: null, member_count: 2 },
    coach: {
      first_name: 'Sam',
      business_name: null,
      role_line: null,
      photo_url: null,
      initial: 'S',
    },
    posts: [],
    has_older: false,
    viewer: null,
  };
  const misses = new LoginThrottleResetService(undefined);
  const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/129.0 Mobile Safari/537.36';

  const PLACES: Array<[string, (userAgent?: string) => Promise<string>]> = [
    [
      'the invite page',
      async (userAgent = '') => {
        const landing = new InviteLandingService(
          stub<InviteCodesService>({ previewCode: async () => preview }),
        );
        const port = await serve(InviteLandingController, [
          { provide: InviteLandingService, useValue: landing },
          { provide: LoginThrottleResetService, useValue: misses },
        ]);
        return (await call(port, '/join/GP-A1B2C3', 'GET', { 'user-agent': userAgent })).body;
      },
    ],
    [
      'the page of a public space',
      async (userAgent = '') => {
        process.env.FEATURE_COMMUNITY_API = 'true';
        const controller = new SpaceLandingController(
          stub<CommunityPublicPreviewService>({ find: async () => space }),
          misses,
        );
        let html = '';
        const res = {
          status: () => res,
          setHeader: () => undefined,
          send: (body: string) => {
            html = body;
          },
        };
        await controller.page('Tok_en-0123456789abcdef', stub(res), userAgent);
        return html;
      },
    ],
  ];

  describe.each(PLACES)('%s', (_place, render) => {
    it.each([
      ['not set', undefined, undefined],
      ['empty', '', ''],
      ['spaces', '  ', '  '],
      ['http', 'http://apps.apple.com/app/id1', 'http://play.google.com/store'],
      ['not an address', 'javascript:alert(1)', 'soon'],
    ])('%s: both links are our own pages', async (_name, ios, android) => {
      setEnv('APP_STORE_URL', ios);
      setEnv('PLAY_STORE_URL', android);
      const html = await render();
      expect(html).toContain(`href="${OURS}/ios"`);
      expect(html).toContain(`href="${OURS}/android"`);
      expect(html).not.toMatch(/apps\.apple\.com|play\.google\.com|javascript:|soon"/);
    });

    // STORE-LINKS-2-BE: a cut or a mistyped store address reaches no page and no email.
    it.each([
      ['the ci values', STORES.ios.ci, STORES.android.ci],
      ['cut', NO_LISTINGS.ios[1][1], NO_LISTINGS.android[1][1]],
      ['the two swapped', STORES.android.real, STORES.ios.real],
      ["another company's two apps", NO_LISTINGS.ios[3][1], NO_LISTINGS.android[2][1]],
      ...OTHER_HOSTS,
    ])('%s: both links are our own pages', async (_name, ios, android) => {
      process.env.APP_STORE_URL = ios;
      process.env.PLAY_STORE_URL = android;
      const html = await render();
      expect(html).toContain(`href="${OURS}/ios"`);
      expect(html).toContain(`href="${OURS}/android"`);
      for (const host of [new URL(ios).host, new URL(android).host])
        if (host !== new URL(OURS).host) expect(html).not.toContain(host);
      expect(html).not.toContain('?a=1');
    });

    it('a setting that holds an address is used as it is', async () => {
      process.env.APP_STORE_URL = STORES.ios.real;
      process.env.PLAY_STORE_URL = STORES.android.real;
      const html = await render();
      expect(html).toContain(`href="${STORES.ios.real}"`);
      expect(html).toContain(`href="${STORES.android.real}"`);
      expect(html).not.toContain('/download/');
    });

    it('spaces around the setting do not reach the link', async () => {
      process.env.APP_STORE_URL = `  ${STORES.ios.real} `;
      process.env.PLAY_STORE_URL = ` ${STORES.android.real}  `;
      const html = await render();
      expect(html).toContain(`href="${STORES.ios.real}"`);
      expect(html).toContain(`href="${STORES.android.real}"`);
    });
  });

  // STORE-LINKS-2-BE: an email cannot be corrected once it is sent. Our pages lead on to the store, so it
  // carries them and never the setting, and a setting that is put right later reaches it too. The Android button
  // hangs on a real listing in Google Play, as on the pages.
  describe.each(['guest-welcome-new', 'guest-welcome-existing'] as const)(
    'the email %s',
    (email) => {
      const IOS = [`${DIGEST_PUBLIC_ORIGIN}/download/ios`, 'Download for iOS'];
      const ANDROID_TOO = [`${DIGEST_PUBLIC_ORIGIN}/download/android`, 'Download for Android'];
      const sent = async (ios: string | undefined, android: string | undefined) => {
        const settings: Record<string, string> = {};
        if (ios !== undefined) settings.APP_STORE_URL = ios;
        if (android !== undefined) settings.PLAY_STORE_URL = android;
        const { html } = (await sendGuestEmail(email, settings)).mail;
        return {
          html,
          ways: [...html.matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g)]
            .map((m) => [m[1], m[2]])
            .filter(([href]) => href !== CONFIRM_LINK),
        };
      };

      it('with a real listing in Google Play: both buttons, to our own two pages', async () => {
        for (const ios of [undefined, STORES.ios.real, NO_LISTINGS.ios[1][1]]) {
          const { html, ways } = await sent(ios, STORES.android.real);
          expect(ways).toEqual([IOS, ANDROID_TOO]);
          for (const store of PLATFORMS) expect(html).not.toContain(STORES[store].host);
        }
      });

      it.each([
        ...NO_ANDROID_APP,
        ['empty', ''],
        ['spaces', '  '],
        ['http', STORES.android.real.replace('https:', 'http:')],
        ['not an address', 'soon'],
        ['the ci value', STORES.android.ci],
        ['the other store', STORES.ios.real],
        ['our page on another host', OTHER_HOSTS[5][2]],
      ])(
        'Google Play %s: the iPhone button alone, and not a word of Android',
        async (_n, android) => {
          for (const ios of [
            undefined,
            STORES.ios.real,
            NO_LISTINGS.ios[1][1],
            OTHER_HOSTS[0][1],
          ]) {
            const { html, ways } = await sent(ios, android);
            expect(ways).toEqual([IOS]);
            expect(html).not.toMatch(/android|google|gogle|apps\.ap/i);
          }
        },
      );
    },
  );

  it('a welcome email sent under two wrong settings leads to the App Store once they are right', async () => {
    const { links } = await sendGuestEmail('guest-welcome-new', {
      APP_STORE_URL: NO_LISTINGS.ios[1][1],
      PLAY_STORE_URL: NO_LISTINGS.android[1][1],
    });
    process.env.APP_STORE_URL = STORES.ios.real;
    process.env.PLAY_STORE_URL = STORES.android.real;
    const port = await serve(PublicPagesController);
    const ends = await Promise.all(
      links
        .filter((l) => l !== CONFIRM_LINK)
        .map(async (l) => (await call(port, new URL(l).pathname)).headers.location),
    );
    expect(ends).toEqual([STORES.ios.real]);
  });

  it('the app counted on Google Play is the one the server is set to', async () => {
    const other = 'https://play.google.com/store/apps/details?id=com.example.staging';
    expect(storeListing('android', other)).toBeNull();
    process.env.ANDROID_PACKAGE_NAME = ' com.example.staging ';
    expect(storeListing('android', other)).toBe(other);
    expect(storeListing('android', STORES.android.real)).toBeNull();
  });

  it('the Android button of the pages after paying has the words of the welcome email', async () => {
    const { mail } = await sendGuestEmail('guest-welcome-new', {
      PLAY_STORE_URL: STORES.android.real,
    });
    const words = /\/download\/android"[^>]*>([^<]+)<\/a>/.exec(mail.html)?.[1];
    expect(words).toBe('Download for Android');
    expect(PAY_PAGE_COPY).toMatchObject({ playStore: words });
  });

  it.each(PLACES)(
    '%s: an Android phone without the app falls back to our page too',
    async (_place, render) => {
      const html = await render(ANDROID);
      expect(html).toContain(`S.browser_fallback_url=${encodeURIComponent(`${OURS}/android`)};end`);
    },
  );

  it('the invite page keeps its own public host for both', async () => {
    process.env.PUBLIC_INVITE_BASE_URL = 'https://staging.example.com/join';
    const html = await PLACES[0][1]();
    expect(html).toContain('href="https://staging.example.com/download/ios"');
    expect(html).toContain('href="https://staging.example.com/download/android"');
  });
});

const KINDS = Object.keys(UNSUBSCRIBE_KINDS) as UnsubscribeKind[];
const DAY = new Date('2026-12-20T00:00:00Z');

async function unsubscribeServer() {
  const db = new StatefulPrisma();
  db.model('user');
  db.model('notificationPreferences', [['id'], ['user_id']]);
  // The tap reads the account under a lock, in one transaction with the save. Transactions run side by side
  // here, as in Postgres.
  const { lockAccount, sql } = answerAccountLock(db);
  db.$transaction = async (fn: (tx: StatefulPrisma) => Promise<unknown>) => fn(db);
  const audit = jest.fn(async (_entry: { metadata?: { is_create?: boolean } }) => undefined);
  const prisma: PrismaService = Object.assign(Object.create(PrismaService.prototype), db);
  const notifications = new NotificationsService(prisma, stub<AuditService>({ write: audit }));
  const port = await serve(DigestUnsubscribeController, [
    { provide: NotificationsService, useValue: notifications },
  ]);
  const tap = (
    userId: string,
    kind: UnsubscribeKind,
    method = 'POST',
    headers: Record<string, string> = {},
  ) =>
    call(
      port,
      `/email/unsubscribe?t=${encodeURIComponent(signUnsubscribeToken(userId, kind))}`,
      method,
      headers,
    );
  const rows = () => db.notificationPreferences.rows;
  return { db, prisma, audit, notifications, tap, rows, lockAccount, sql };
}

/** Everything a stranger can see of an answer; the date and the connection say nothing. */
const visible = (res: Awaited<ReturnType<typeof call>>) => {
  const { date: _date, ...headers } = res.headers;
  return { status: res.status, headers, body: res.body };
};

describe('an old email link of a deleted account', () => {
  it.each(KINDS)('%s: the same calm page, and nothing is written', async (kind) => {
    const s = await unsubscribeServer();
    await s.db.user.create({ data: { id: 'living', deleted_at: null } });
    await s.db.user.create({ data: { id: 'deleted', deleted_at: DAY } });
    const living = visible(await s.tap('living', kind));
    expect(living.status).toBe(200);
    expect(living.body).toBe(renderDigestUnsubscribePage('done', undefined, kind));
    expect(s.rows()).toHaveLength(1);
    expect(s.audit).toHaveBeenCalledTimes(1);

    for (const id of ['deleted', 'row-gone']) {
      expect(visible(await s.tap(id, kind))).toEqual(living);
      expect(visible(await s.tap(id, kind))).toEqual(living);
    }
    expect(s.rows().map((r: { user_id: string }) => r.user_id)).toEqual(['living']);
    expect(s.audit).toHaveBeenCalledTimes(1);
  });

  it('a preferences row that is still there is not changed', async () => {
    const s = await unsubscribeServer();
    await s.db.user.create({ data: { id: 'deleted', deleted_at: DAY } });
    await s.db.notificationPreferences.create({ data: { user_id: 'deleted', digest_email: true } });
    expect((await s.tap('deleted', 'digest')).status).toBe(200);
    expect(s.rows()[0].digest_email).toBe(true);
    expect(s.audit).not.toHaveBeenCalled();
  });

  // STORE-LINKS-2-BE: what the two reviews found unpinned.
  it('no log line names a deleted account; a living one gets its line', async () => {
    const lines = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    try {
      const s = await unsubscribeServer();
      await s.db.user.create({ data: { id: 'living', deleted_at: null } });
      await s.db.user.create({ data: { id: 'deleted', deleted_at: DAY } });
      for (const id of ['deleted', 'row-gone', 'living']) await s.tap(id, 'digest');
      const text = lines.mock.calls.map((args) => args.map(String).join(' '));
      expect(text.filter((l) => /deleted|row-gone/.test(l))).toEqual([]);
      expect(text).toContain('email unsubscribe: user=living kind=digest');
      expect(warned).not.toHaveBeenCalled();
    } finally {
      lines.mockRestore();
      warned.mockRestore();
    }
  });

  it('the choice is saved in the transaction that holds the lock', async () => {
    const s = await unsubscribeServer();
    await s.db.user.create({ data: { id: 'living', deleted_at: null } });
    const tx = {
      $executeRaw: async () => 0,
      $queryRaw: s.lockAccount,
      notificationPreferences: s.db.notificationPreferences,
    };
    // Outside of the transaction there is no way to the preferences.
    Object.assign(s.prisma, {
      notificationPreferences: undefined,
      $transaction: async (fn: (db: typeof tx) => Promise<unknown>) => fn(tx),
    });
    expect((await s.tap('living', 'digest')).status).toBe(200);
    expect(s.rows()).toMatchObject([{ user_id: 'living', digest_email: false }]);
  });

  it('the second try of two first taps is saved in a transaction that holds the lock too', async () => {
    const s = await unsubscribeServer();
    await s.db.user.create({ data: { id: 'living', deleted_at: null } });
    const preferences = s.db.notificationPreferences;
    let creates = 0;
    const tx = {
      $executeRaw: s.db.$executeRaw,
      $queryRaw: s.lockAccount,
      notificationPreferences: {
        ...preferences,
        // The other tap was a moment faster: its row is there, ours is refused.
        create: async () => {
          creates += 1;
          await preferences.create({ data: { user_id: 'living', digest_email: true } });
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
            code: 'P2002',
            clientVersion: 'test',
          });
        },
      },
    };
    // Outside of a transaction there is no way to the preferences.
    Object.assign(s.prisma, {
      notificationPreferences: undefined,
      $transaction: async (fn: (db: typeof tx) => Promise<unknown>) => fn(tx),
    });
    expect((await s.tap('living', 'digest')).status).toBe(200);
    expect(creates).toBe(1);
    expect(s.lockAccount).toHaveBeenCalledTimes(2);
    expect(s.rows()).toMatchObject([{ user_id: 'living', digest_email: false }]);
  });

  it('the wait limit covers the read of the account alone: it is set back before the save', async () => {
    const s = await unsubscribeServer();
    await s.db.user.create({ data: { id: 'living', deleted_at: null } });
    const read = s.db.notificationPreferences.findUnique;
    s.db.notificationPreferences.findUnique = async (args: unknown) => {
      s.sql.push('the save begins');
      return read(args);
    };
    expect((await s.tap('living', 'digest')).status).toBe(200);
    expect(s.sql).toEqual([
      "SET LOCAL lock_timeout = '2s'",
      'SELECT "deleted_at" FROM "User" WHERE "id" = ? FOR KEY SHARE',
      'SET LOCAL lock_timeout = DEFAULT',
      'the save begins',
    ]);
  });

  it('the audit row of a living person says where the tap came from', async () => {
    const s = await unsubscribeServer();
    await s.db.user.create({ data: { id: 'living', deleted_at: null } });
    await s.tap('living', 'digest', 'POST', { 'user-agent': 'a mail app' });
    expect(s.audit).toHaveBeenCalledTimes(1);
    expect(s.audit.mock.calls[0][0]).toMatchObject({
      actorId: 'living',
      targetId: 'living',
      actorRole: 'email_unsubscribe_link',
      ip: expect.stringContaining('127.0.0.1'),
      userAgent: 'a mail app',
      metadata: { changed_keys: ['digest_email'], is_create: true },
    });
  });

  describe('the account row is held by the deletion that is being finished', () => {
    const answer = (code: string) =>
      new Prisma.PrismaClientKnownRequestError('Raw query failed.', {
        code: 'P2010',
        clientVersion: 'test',
        meta: { code, message: 'the database said no' },
      });

    it.each([
      ['no preferences row', false],
      ['a preferences row', true],
    ])('%s: the same calm page, and nothing is written', async (_name, withRow) => {
      const s = await unsubscribeServer();
      await s.db.user.create({ data: { id: 'going', deleted_at: null } });
      if (withRow) {
        await s.db.notificationPreferences.create({
          data: { user_id: 'going', digest_email: true },
        });
      }
      s.lockAccount.mockRejectedValue(answer('55P03'));
      const warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      try {
        const res = await s.tap('going', 'digest');
        expect(res.status).toBe(200);
        expect(res.body).toBe(renderDigestUnsubscribePage('done'));
        // The person may still live: the deletion can fail. One line says that a choice was not saved, not whose.
        const lines = warned.mock.calls.map((args) => args.map(String).join(' '));
        expect(lines).toEqual([
          'email unsubscribe: the account was held for longer than 2 seconds, digest_email was not saved',
        ]);
      } finally {
        warned.mockRestore();
      }
      expect(s.rows()).toHaveLength(withRow ? 1 : 0);
      expect(s.rows().filter((r: { digest_email: boolean }) => !r.digest_email)).toEqual([]);
      expect(s.audit).not.toHaveBeenCalled();
    });

    it('any other error of that read is not taken for a deletion', async () => {
      const s = await unsubscribeServer();
      await s.db.user.create({ data: { id: 'living', deleted_at: null } });
      s.lockAccount.mockRejectedValue(answer('57P01'));
      expect((await s.tap('living', 'digest')).status).toBe(500);
      expect(s.rows()).toHaveLength(0);
    });
  });

  it('an account whose deletion is asked for but not done still gets its choice saved', async () => {
    const s = await unsubscribeServer();
    await s.db.user.create({
      data: {
        id: 'leaving',
        deletion_requested_at: DAY,
        deletion_confirmed_at: DAY,
        deleted_at: null,
      },
    });
    for (const kind of KINDS) expect((await s.tap('leaving', kind)).status).toBe(200);
    expect(s.rows()).toHaveLength(1);
    expect(s.rows()[0]).toMatchObject(
      Object.fromEntries(Object.values(UNSUBSCRIBE_KINDS).map((column) => [column, false])),
    );
  });
});

describe('two first saves at the same instant', () => {
  /** Holds the first two reads of the preferences row until both have read. */
  function holdFirstTwoReads(db: StatefulPrisma) {
    const read = db.notificationPreferences.findUnique;
    let waiting = 0;
    let open: () => void = () => undefined;
    const both = new Promise<void>((resolve) => (open = resolve));
    db.notificationPreferences.findUnique = async (args: unknown) => {
      const row = await read(args);
      waiting += 1;
      if (waiting === 2) open();
      if (waiting <= 2) await both;
      return row;
    };
  }

  it('two taps on one link: both get the calm page, one row, the switch off', async () => {
    const s = await unsubscribeServer();
    await s.db.user.create({ data: { id: 'u1', deleted_at: null } });
    holdFirstTwoReads(s.db);
    const taps = await Promise.all([s.tap('u1', 'digest'), s.tap('u1', 'digest')]);
    expect(taps.map((t) => t.status)).toEqual([200, 200]);
    expect(taps[0].body).toBe(taps[1].body);
    expect(s.rows()).toHaveLength(1);
    expect(s.rows()[0].digest_email).toBe(false);
  });

  it('two different switches: both are saved, each caller gets the saved row, one create is recorded', async () => {
    const s = await unsubscribeServer();
    holdFirstTwoReads(s.db);
    const [one, two] = await Promise.all([
      s.notifications.updatePreferences('u1', { digest_email: false }),
      s.notifications.updatePreferences('u1', { message_push: false }),
    ]);
    expect(s.rows()).toHaveLength(1);
    expect(s.rows()[0]).toMatchObject({
      user_id: 'u1',
      digest_email: false,
      message_push: false,
    });
    expect(one).toMatchObject({ user_id: 'u1', digest_email: false });
    expect(two).toMatchObject({ user_id: 'u1', message_push: false });
    const created = s.audit.mock.calls.map(([entry]) => entry.metadata?.is_create);
    expect(created.sort()).toEqual([false, true]);
  });

  it('any other database error still reaches the caller, and nothing is tried again', async () => {
    const s = await unsubscribeServer();
    const create = jest.fn(async () => {
      throw Object.assign(new Error('the database is away'), { code: 'P1001' });
    });
    s.db.notificationPreferences.create = create;
    await expect(s.notifications.updatePreferences('u1', { digest_email: false })).rejects.toThrow(
      'the database is away',
    );
    expect(create).toHaveBeenCalledTimes(1);
  });
});

describe('what the two reviews of the reminder links asked to pin', () => {
  it('an email without extra headers carries no headers field', async () => {
    const h = await nudgeEmailHarness(null);
    try {
      const db: PrismaService = Object.assign(Object.create(PrismaService.prototype), h.db);
      const email = new EmailService(
        db,
        new ConfigService({
          EMAIL_TRANSPORT: 'resend',
          RESEND_API_KEY: 'test-key',
          EMAIL_FROM_ADDRESS: 'team@example.com',
        }),
      );
      await email.send({
        to: 'jane@example.com',
        template: 'report-alert',
        data: {},
        idempotencyKey: 'no-headers',
      });
      expect(h.mails).toHaveLength(1);
      expect(Object.keys(h.mails[0])).not.toContain('headers');
    } finally {
      h.restore();
    }
  });

  it.each(KINDS)("%s: a token as long as a real member's is accepted", (kind) => {
    const userId = randomUUID();
    const token = signUnsubscribeToken(userId, kind);
    expect(token.length).toBeGreaterThan(kind === 'digest' ? 100 : 120);
    expect(verifyUnsubscribeToken(token)).toEqual({ ok: true, userId, kind });
    const link = new URL(digestLinksFor(userId).unsubscribeUrl);
    expect(verifyUnsubscribeToken(link.searchParams.get('t')).ok).toBe(true);
  });

  it('the digest page keeps "Daily and weekly summary emails"', () => {
    expect(renderDigestUnsubscribePage('confirm', '/email/unsubscribe?t=x')).toContain(
      'Daily and weekly summary emails stop for this account.',
    );
    expect(renderDigestUnsubscribePage('done')).toContain(
      'Daily and weekly summary emails are now off for this account.',
    );
  });
});
