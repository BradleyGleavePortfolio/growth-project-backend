// ANDROID-INVITE-BE - PLAY_STORE_URL may hold Google's invite link of this app. Then /download/android is a page of
// our own with three steps and one button, and the invite page, the space page, the pay pages and the welcome emails
// lead an Android phone there. Nothing here says that the app is in Google Play for everybody.
import { readFileSync } from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { join } from 'path';
import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ThrottlerStorageService } from '@nestjs/throttler';
import type { CommunityPublicPreviewService } from '../src/community/public-spaces/community-public-preview.service';
import type { InviteCodesService } from '../src/invite-codes/invite-codes.service';
import { InviteLandingController } from '../src/invite-landing/invite-landing.controller';
import {
  InviteLandingService,
  landingPlatformFromUserAgent,
} from '../src/invite-landing/invite-landing.service';
import { SpaceLandingController } from '../src/invite-landing/space-landing.controller';
import { PublicPagesController } from '../src/public-pages/public-pages.controller';
import { renderDownloadPage } from '../src/public-pages/public-pages.html';
import { renderPayDonePage } from '../src/storefront/pay-done.html';
import { renderConfirmedPage, renderPayPage } from '../src/storefront/pay-page.html';
import type { PublicPackageData } from '../src/storefront/storefront.types';
import { LoginThrottleResetService } from '../src/throttler/login-throttle-reset.service';
import { BUTTON, DEVICES, IPHONE_ONLY, LISTING, wayToTheApp } from './support/app-buttons';
import { CONFIRM_LINK, sendGuestEmail } from './support/guest-email-harness';
import { stub } from './utils/trial-fakes';

const INTERNAL = 'https://play.google.com/apps/internaltest/4701234567890123456';
const CLOSED = 'https://play.google.com/apps/testing/com.growthproject.app';
const OURS = 'https://app.trygrowthproject.com/download/android';
const CODE = 'TGP-K7M2QX3';
const [, IPHONE] = DEVICES[0];
const [, SAMSUNG] = DEVICES[2];
const [, COMPUTER] = DEVICES[4];

const INVITES: Array<[string, string, string]> = [
  ['the internal test', INTERNAL, INTERNAL],
  ['the internal test and a slash', `${INTERNAL}/`, `${INTERNAL}/`],
  ['the internal test with a language', `${INTERNAL}?hl=en`, `${INTERNAL}?hl=en`],
  ['the internal test with spaces around it', `  ${INTERNAL}\n`, INTERNAL],
  ['the closed test', CLOSED, CLOSED],
  ['the closed test and a slash', `${CLOSED}/`, `${CLOSED}/`],
  ['the host in capitals', CLOSED.replace('play.google', 'PLAY.Google'), CLOSED],
];
const NO_INVITES: Array<[string, string]> = [
  ['no number', 'https://play.google.com/apps/internaltest/'],
  ['the number cut', INTERNAL.slice(0, -8)],
  ['letters in the number', INTERNAL.replace('4701', '47o1')],
  ['more after the number', `${INTERNAL}/join`],
  ['the package where the number stands', INTERNAL.replace(/\d+$/, 'com.growthproject.app')],
  ["another company's closed test", CLOSED.replace('growthproject', 'example')],
  ['the package cut', CLOSED.slice(0, -4)],
  ['the package in capitals', CLOSED.replace('com.growthproject', 'COM.GROWTHPROJECT')],
  ['the path in capitals', CLOSED.replace('/testing/', '/Testing/')],
  ['more after the package', `${CLOSED}/join`],
  ['the list of tests', 'https://play.google.com/apps/testing'],
  ['http', INTERNAL.replace('https:', 'http:')],
  ['another host', INTERNAL.replace('play.google.com', 'play.gogle.com')],
  ['the store in front of another host', CLOSED.replace('google.com', 'google.com.example.com')],
  ['a user name before the host', CLOSED.replace('https://', 'https://someone@')],
  ['another port', CLOSED.replace('.com/', '.com:8443/')],
];

const ENV = [
  'PLAY_STORE_URL',
  'APP_STORE_URL',
  'ANDROID_PACKAGE_NAME',
  'PUBLIC_INVITE_BASE_URL',
  'FEATURE_COMMUNITY_API',
];
const saved = ENV.map((name) => [name, process.env[name]] as const);
const COACH = {
  valid: true,
  coach_id: 'c1',
  coach_name: 'Maya Brooks',
  business_name: 'Brooks Strength' as string | null,
  branding: { accent_color: null, logo_url: null },
};
let coach = COACH;
const previewCode = jest.fn(async (code: string) => (code === CODE ? coach : { valid: false }));

let app: INestApplication;
let storage: ThrottlerStorageService;
let port = 0;
beforeEach(async () => {
  for (const name of ENV) delete process.env[name];
  coach = COACH;
  previewCode.mockClear();
  storage = new ThrottlerStorageService();
  const landing = new InviteLandingService(stub<InviteCodesService>({ previewCode }));
  const mod = await Test.createTestingModule({
    controllers: [InviteLandingController, PublicPagesController],
    providers: [
      { provide: InviteLandingService, useValue: landing },
      { provide: LoginThrottleResetService, useValue: new LoginThrottleResetService(storage) },
    ],
  }).compile();
  app = mod.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
});
afterEach(async () => {
  await app.close();
  storage.onApplicationShutdown();
});
afterAll(() => {
  for (const [name, value] of saved)
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
});

/** One request, redirects not followed. */
function get(path: string, userAgent?: string, method = 'GET') {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>(
    (resolve, reject) => {
      const headers = userAgent ? { 'user-agent': userAgent } : {};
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
const plain = (s: string) =>
  s
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
/** What a person reads, the tab's title left out. */
const read = (html: string) =>
  plain(
    html
      .replace(/<(head|script)\b[\s\S]*?<\/\1>/g, ' ')
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' '),
  ).trim();
/** Address and words of every link, in the order of the page. */
const links = (html: string) =>
  [...html.matchAll(/<a [^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map((m) => [plain(m[1]), m[2]]);
const withoutNonce = (html: string) => html.replace(/nonce="[^"]*"/g, 'nonce=""');

describe('/download/android with an invite link in the setting', () => {
  it.each(INVITES)(
    '%s: our page with one button to it, and no forwarding',
    async (_name, value, target) => {
      process.env.PLAY_STORE_URL = value;
      const res = await get('/download/android', SAMSUNG);
      const { location, refresh } = res.headers;
      expect([res.status, location, refresh]).toEqual([200, undefined, undefined]);
      expect(res.headers['content-type']).toBe('text/html; charset=utf-8');
      expect(res.headers['cache-control']).toBe('public, max-age=300');
      expect(res.body).not.toMatch(/<script|http-equiv/i);
      const google = links(res.body).filter(([href]) => /google/i.test(href));
      expect(google).toEqual([[target, "Open Google's invite page"]]);
      expect(res.body.match(/class="btn"/g)).toHaveLength(1);
      const head = await get('/download/android', SAMSUNG, 'HEAD');
      expect([head.status, head.headers.location, head.body]).toEqual([200, undefined, '']);
    },
  );

  it.each(NO_INVITES)(
    '%s: no invite, so the page of today stays letter for letter',
    async (_name, value) => {
      process.env.PLAY_STORE_URL = value;
      const res = await get('/download/android', SAMSUNG);
      expect([res.status, res.body]).toEqual([200, renderDownloadPage('android')]);
      const invite = await get(`/join/${CODE}`, SAMSUNG);
      expect(invite.body).toContain('Open in TGP Fitness');
      expect(invite.body).not.toContain(`/download/android/${CODE}`);
    },
  );

  it('says every word of the three steps, and what kind of version this is', async () => {
    process.env.PLAY_STORE_URL = INTERNAL;
    expect(read((await get('/download/android')).body)).toBe(
      [
        "TGP Fitness for Android You're invited Three steps to the app",
        "Use the right Google account It's the Google address your coach has on the list. Google Play on this phone has to use the same one.",
        "Tap Accept invite The button below opens Google's page. After you accept, follow its link to Google Play.",
        'Install TGP Fitness Then open it and sign in with the email you gave your coach.',
        "Open Google's invite page",
        "This is the early version, for invited members. Google's page calls it a test, and Google Play may show a temporary name for the app at first. Updates come by themselves.",
        "If Google's page doesn't show the invite, ask your coach to check the Google address on the list.",
        'Need help? Email support@thegrowthproject.site',
        'The Growth Project · Privacy Policy · Consumer Health Data Privacy Policy · Delete your account',
      ].join(' '),
    );
  });

  it("the closed test: Google's button has other words there", async () => {
    process.env.PLAY_STORE_URL = CLOSED;
    const text = read((await get('/download/android')).body);
    expect(text).toContain('Tap Become a tester');
    expect(text).not.toContain('Accept invite');
  });

  it('the package counted is the one the server is set to', async () => {
    process.env.PLAY_STORE_URL = CLOSED;
    process.env.ANDROID_PACKAGE_NAME = 'com.example.staging';
    expect((await get('/download/android')).body).toBe(renderDownloadPage('android'));
  });

  it('once the app is public the same address leads to the store', async () => {
    process.env.PLAY_STORE_URL = LISTING.android;
    const res = await get('/download/android');
    expect([res.status, res.headers.location]).toEqual([302, LISTING.android]);
  });

  it('promises no public listing, no review and no crowd, and never says we, us or our', async () => {
    for (const value of [INTERNAL, CLOSED]) {
      process.env.PLAY_STORE_URL = value;
      for (const path of ['/download/android', `/download/android/${CODE}`]) {
        const text = read((await get(path)).body);
        expect(text).toContain("You're invited");
        expect(text).not.toMatch(
          /available|get it on|rated|reviews?\b|stars|join \d|iphone|apple/i,
        );
        expect(text).not.toMatch(/\b(we|us|our|ours)\b|!/i);
      }
    }
  });
});

describe('/download/android/:code, where the invite page leads', () => {
  beforeEach(() => {
    process.env.PLAY_STORE_URL = INTERNAL;
  });

  it("keeps the coach's name and the code in sight, with Copy code", async () => {
    const res = await get(`/download/android/${CODE}`, SAMSUNG);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store, max-age=0');
    const nonce = plain(/<script nonce="([^"]+)">/.exec(res.body)?.[1] ?? 'none');
    const csp = String(res.headers['content-security-policy']);
    expect(csp).toContain(`script-src 'nonce-${nonce}'`);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('img-src data:;');
    expect(csp).not.toContain('unsafe');
    expect(res.body).toContain(`id="invite-code">${CODE}</p>`);
    expect(res.body).toContain('id="copy-code" data-done="Copied"');
    const text = read(res.body);
    expect(text).toContain(
      `You're invited to Maya Brooks's coaching Brooks Strength Your invite code ${CODE} Copy code Three steps`,
    );
    expect(text).toContain(
      'Install TGP Fitness Then open it, create your account with the email you gave your coach, and enter the code above.',
    );
    expect(links(res.body)[0]).toEqual([INTERNAL, "Open Google's invite page"]);
  });

  it("the coach's own words cannot leave their place", async () => {
    coach = { ...COACH, coach_name: '<img src=x>"', business_name: null };
    const { body } = await get(`/download/android/${CODE}`);
    expect(body).toContain('to &lt;img src=x&gt;&quot;&#39;s coaching');
    expect(body).not.toContain('<img src=x>');
    expect(body).not.toContain('class="biz"');
  });

  it.each([
    ['a code that opens nothing', INTERNAL, 'TGP-NOPE234', 1],
    ['a code that is too long', INTERNAL, 'A'.repeat(33), 0],
    ['no Android app', '', CODE, 0],
    ['the public listing', LISTING.android, CODE, 0],
  ])('%s: /download/android answers', async (_name, value, code, lookUps) => {
    process.env.PLAY_STORE_URL = value;
    const res = await get(`/download/android/${code}`);
    expect([res.status, res.headers.location]).toEqual([302, '/download/android']);
    expect(res.headers['cache-control']).toBe('no-store, max-age=0');
    expect(previewCode).toHaveBeenCalledTimes(lookUps);
  });

  it('wrong codes count in the one limit of the invite page', async () => {
    for (let i = 0; i < 60; i++) await get(`/${i % 2 ? 'join' : 'download/android'}/TGP-WRONG${i}`);
    expect((await get(`/download/android/${CODE}`)).status).toBe(429);
    expect((await get(`/join/${CODE}`)).status).toBe(429);
    expect((await get('/download/android')).status).toBe(200);
  });

  it('is served outside of /api', () => {
    const main = readFileSync(join(__dirname, '../src/main.ts'), 'utf8');
    const exclude = main.slice(main.indexOf("app.setGlobalPrefix('api', {"));
    expect(exclude).toContain("'download/android/:code',");
  });
});

describe('the pages that lead there', () => {
  it.each([INTERNAL, CLOSED])('the invite page (%s)', async (setting) => {
    const before = withoutNonce((await get(`/join/${CODE}`, IPHONE)).body);
    process.env.PLAY_STORE_URL = setting;
    const steps = `${OURS}/${CODE}`;
    const back = `S.browser_fallback_url=${encodeURIComponent(steps)}`;

    const phone = await get(`/invite/${CODE}`, SAMSUNG);
    expect(links(phone.body)).toEqual([
      [steps, 'Get the Android app'],
      [
        `intent://join/${CODE}#Intent;scheme=tgp;package=com.growthproject.app;${back};end`,
        'Already have the app? Open it',
      ],
    ]);
    expect(read(phone.body)).toContain(
      `The next page shows the steps. After installing, open this invite link again, or enter code ${CODE} when you create your account.`,
    );
    const computer = await get(`/join/${CODE}`, COMPUTER);
    expect(links(computer.body)[1]).toEqual([steps, 'Android app']);
    for (const { body } of [phone, computer]) expect(body).not.toMatch(/google/i);
    expect(withoutNonce((await get(`/join/${CODE}`, IPHONE)).body)).toBe(before);
  });

  it('the invite page keeps its own public host', async () => {
    process.env.PLAY_STORE_URL = INTERNAL;
    process.env.PUBLIC_INVITE_BASE_URL = 'https://staging.example.com/join';
    const [[steps]] = links((await get(`/join/${CODE}`, SAMSUNG)).body);
    expect(steps).toBe(`https://staging.example.com/download/android/${CODE}`);
  });

  it('the page of a public space', async () => {
    process.env.FEATURE_COMMUNITY_API = 'true';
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
    const controller = new SpaceLandingController(
      stub<CommunityPublicPreviewService>({ find: async () => space }),
      new LoginThrottleResetService(undefined),
    );
    const page = async (userAgent: string | undefined) => {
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
    };
    const iphone = withoutNonce(await page(IPHONE));
    process.env.PLAY_STORE_URL = INTERNAL;
    expect(links(await page(SAMSUNG))[0]).toEqual([OURS, 'Get TGP for Android']);
    expect(links(await page(COMPUTER))[1]).toEqual([OURS, 'Get TGP for Android']);
    expect(await page(SAMSUNG)).not.toMatch(/on google play/i);
    expect(withoutNonce(await page(IPHONE))).toBe(iphone);
  });

  // The Android button keeps its words of today. It leads to our page, never to Google.
  it.each(DEVICES)('the pages after a payment, on %s', (_device, userAgent, shown) => {
    const paid = {
      kind: 'paid',
      buyer: 'new',
      email: 'jo@example.com',
      coach: 'Maya Brooks',
      packageName: 'Plan',
      amountCents: 14900,
    } as const;
    const device = landingPlatformFromUserAgent(userAgent);
    const buttons = shown.map((p) => [p === 'ios' ? LISTING.ios : OURS, BUTTON[p]]);
    for (const setting of [INTERNAL, CLOSED]) {
      const done = renderPayDonePage(paid, 'n', LISTING.ios, setting, device);
      expect(wayToTheApp(done)).toEqual(buttons);
      const confirmed = renderConfirmedPage('n', LISTING.ios, setting, device);
      expect(wayToTheApp(confirmed)).toEqual([...buttons, ...buttons, ...buttons]);
      for (const html of [done, confirmed]) expect(html).not.toMatch(/google|for now/i);
    }
  });

  it('the pay page says before the payment that Android is by invitation, and nothing of an iPhone', () => {
    const plan: PublicPackageData = {
      package_id: 'p',
      package_name: 'Plan',
      description: null,
      price_cents: 14900,
      currency: 'usd',
      billing_cycle: 'one_time',
      trial_days: null,
      features: [],
      coach: { display_name: 'Maya', bio: null, avatar_url: null, verified: true },
      stripe_publishable_key: 'key',
      share_link_enabled: true,
      due_today_cents: 14900,
      recurring: null,
    };
    const page = (playStoreUrl: string | undefined) =>
      renderPayPage(plan, {
        token: 't',
        lp: null,
        onBehalfOf: 'a',
        nonce: 'n',
        returnUrl: 'https://example.com/p/t',
        playStoreUrl,
      });
    const line = 'On Android, TGP Fitness is by invitation for now. Your coach sends the invite.';
    expect(page(undefined).split(IPHONE_ONLY)).toHaveLength(2);
    for (const setting of [INTERNAL, CLOSED])
      expect(page(setting)).toBe(page(undefined).replace(IPHONE_ONLY, line));
    expect(page(LISTING.android)).not.toMatch(/for now/);
  });

  it.each(['guest-welcome-new', 'guest-welcome-existing'] as const)(
    'the email %s',
    async (email) => {
      for (const setting of [INTERNAL, CLOSED]) {
        const { mail } = await sendGuestEmail(email, { PLAY_STORE_URL: setting });
        expect(links(mail.html).filter(([href]) => href !== CONFIRM_LINK)).toEqual([
          ['https://app.trygrowthproject.com/download/ios', 'Download for iOS'],
          [OURS, 'Download for Android'],
        ]);
        expect(mail.html).not.toMatch(/google/i);
      }
    },
  );
});
