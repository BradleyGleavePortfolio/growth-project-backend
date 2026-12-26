// NAME-PAGES-BE - a page that sends a person to the app calls it by the name
// it has in the store and on the phone, "TGP Fitness". The old name stays in
// one place only: the foot line, beside the policies, where it is the maker.
import * as http from 'http';
import type { AddressInfo } from 'net';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { ConnectOnboardingReturnController } from '../src/connect/connect-onboarding-return.controller';
import type { InviteCodesService } from '../src/invite-codes/invite-codes.service';
import { InviteLandingController } from '../src/invite-landing/invite-landing.controller';
import { InviteLandingService } from '../src/invite-landing/invite-landing.service';
import {
  UNSUBSCRIBE_KINDS,
  signUnsubscribeToken,
  type UnsubscribeKind,
} from '../src/notifications/digest-links';
import { DigestUnsubscribeController } from '../src/notifications/digest-unsubscribe.controller';
import { NotificationsService } from '../src/notifications/notifications.service';
import { PublicPagesController } from '../src/public-pages/public-pages.controller';
import { LoginThrottleResetService } from '../src/throttler/login-throttle-reset.service';
import { stub } from './utils/trial-fakes';

const OLD_NAME = /The\s+Growth\s+Project/;
const CODE = 'GP-A1B2C3';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) Mobile/15E148';
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/129.0 Mobile Safari/537.36';
const COMPUTER = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15';

const ENV = {
  APP_STORE_URL: undefined,
  PLAY_STORE_URL: undefined,
  PUBLIC_INVITE_BASE_URL: undefined,
  ANDROID_PACKAGE_NAME: undefined,
  RECENT_AUTH_SECRET: 'r'.repeat(48),
};
const savedEnv = Object.keys(ENV).map((name) => [name, process.env[name]] as const);
const setEnv = (entries: ReadonlyArray<readonly [string, string | undefined]>) => {
  for (const [name, value] of entries) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
};

let app: INestApplication;
let port: number;
beforeAll(async () => {
  setEnv(Object.entries(ENV));
  const previewCode = async () => ({
    valid: true,
    coach_name: 'Lara Hayes',
    business_name: null,
    branding: { accent_color: null, logo_url: null },
  });
  const invites = new InviteLandingService(stub<InviteCodesService>({ previewCode }));
  const mod = await Test.createTestingModule({
    controllers: [
      InviteLandingController,
      ConnectOnboardingReturnController,
      PublicPagesController,
      DigestUnsubscribeController,
    ],
    providers: [
      { provide: InviteLandingService, useValue: invites },
      { provide: LoginThrottleResetService, useValue: new LoginThrottleResetService(undefined) },
      { provide: NotificationsService, useValue: { turnEmailOff: async () => true } },
    ],
  }).compile();
  app = mod.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  port = (app.getHttpServer().address() as AddressInfo).port;
});
afterAll(async () => {
  await app.close();
  setEnv(savedEnv);
});

/** One request, redirects not followed. */
function call(path: string, method = 'GET', userAgent = COMPUTER) {
  return new Promise<{ status?: number; location?: string; body: string }>((resolve, reject) => {
    http
      .request(
        { host: '127.0.0.1', port, path, method, headers: { 'user-agent': userAgent } },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (body += chunk));
          res.on('end', () =>
            resolve({ status: res.statusCode, location: res.headers.location, body }),
          );
        },
      )
      .on('error', reject)
      .end();
  });
}

/** What stands between the tags, as a reader sees it. */
const textOf = (html: string) =>
  html
    .split('<')
    .map((chunk, i) => (i === 0 ? chunk : chunk.slice(chunk.indexOf('>') + 1)))
    .join('');

describe('the page behind an invite', () => {
  it.each([
    [
      'an iPhone',
      IPHONE,
      '<a class="primary" href="https://app.trygrowthproject.com/download/ios" rel="noopener">Get the app on the App Store</a>',
      `After installing, open this invite link again, or enter code ${CODE} when you create your account.`,
    ],
    [
      'an Android phone',
      ANDROID,
      `<a class="primary" href="intent://join/${CODE}#Intent;scheme=tgp;package=com.growthproject.app;S.browser_fallback_url=https%3A%2F%2Fapp.trygrowthproject.com%2Fdownload%2Fandroid;end">Open in TGP Fitness</a>`,
      `After installing, open this invite link again, or enter code ${CODE} when you create your account.`,
    ],
    [
      'a computer',
      COMPUTER,
      '<a href="https://app.trygrowthproject.com/download/ios" rel="noopener">App Store</a>',
      `Open this invite on your phone to join. Install TGP Fitness, then enter code ${CODE} when you create your account.`,
    ],
  ])('on %s', async (_device, userAgent, button, sentence) => {
    for (const path of ['join', 'invite']) {
      const { status, body } = await call(`/${path}/${CODE}`, 'GET', userAgent);
      expect(status).toBe(200);
      expect(body).toContain(button);
      expect(textOf(body)).toContain(sentence);
      expect(body).not.toMatch(OLD_NAME);
    }
  });
});

it.each([
  ['return', 'Back to TGP Fitness'],
  ['refresh', 'This Stripe link has expired'],
])('the page Stripe sends a coach to: %s', async (step, heading) => {
  const { status, location, body } = await call(`/v1/connect/onboarding/${step}`);
  const appLink = `tgp://connect/onboarding/${step}`;
  expect([status, location]).toEqual([302, appLink]);
  expect(body).toContain('<title>TGP Fitness</title>');
  expect(body).toContain(`<h1>${heading}</h1>`);
  expect(body).toContain(`<a href="${appLink}">Open TGP Fitness</a>`);
  expect(body).not.toMatch(OLD_NAME);
});

describe('the pages behind the buttons of an email', () => {
  it.each([
    [
      '/open',
      'TGP Fitness — Open the app',
      'Open TGP Fitness',
      'Summaries, check-ins, messages and training all live in the TGP Fitness app. Open it on your phone to see the details.',
      'tgp://',
    ],
    [
      '/verified',
      'TGP Fitness — Email confirmed',
      'Email confirmed',
      'Open the TGP Fitness app on your phone and sign in with the email address and password used at sign-up.',
      'tgp://verified',
    ],
    [
      '/billing/update-card',
      'TGP Fitness — Update your card',
      'Update your card in the app',
      'Card updates happen inside the TGP Fitness app, so card details stay with the payment provider',
      'tgp://billing/update-card',
    ],
    [
      '/signup',
      'TGP Fitness — Sign up',
      'Create an account',
      'Open the TGP Fitness app to create a client or coach account.',
      'mailto:support@thegrowthproject.site?subject=Signup%20help',
    ],
    ...[`/signup?code=${CODE}`, `/signup/${CODE}`].map((path) => [
      path,
      'TGP Fitness — Sign up',
      'Your invite is ready',
      'Open the TGP Fitness app on your phone and enter the invite code below during setup to connect with your coach.',
      `mailto:support@thegrowthproject.site?subject=Invite%20${CODE}`,
    ]),
    [
      '/download/ios',
      'TGP Fitness for iPhone',
      'Coming to the App Store',
      'The iPhone app is not on the App Store yet.',
      'mailto:support@thegrowthproject.site?subject=iPhone%20app',
    ],
    [
      '/download/android',
      'TGP Fitness for Android',
      'Coming to Google Play',
      'The Android app is not on Google Play yet.',
      'mailto:support@thegrowthproject.site?subject=Android%20app',
    ],
  ])('%s', async (path, title, headline, sentence, href) => {
    const { status, body } = await call(path);
    expect(status).toBe(200);
    expectPublicPage(body, title, headline, sentence);
    expect(body).toContain(`<a class="cta" href="${href}">`);
  });

  it('/verified, when the link in the email no longer works', async () => {
    const { body } = await call('/verified');
    const script = body.split('<script>')[1].split('</script>')[0];
    const shown: Record<string, { textContent: string; setAttribute(): void }> = {};
    const document = {
      querySelector: (at: string) => (shown[at] ??= { textContent: '', setAttribute() {} }),
    };
    const location = { hash: '#error=access_denied&error_code=otp_expired', search: '' };
    new Function('window', 'document', script)({ location }, document);
    expect(shown['main > p'].textContent).toBe(
      'If the email address is already confirmed, open the TGP Fitness app and sign in. ' +
        'If sign-in still asks for confirmation, contact support for a new link.',
    );
  });

  // Each kind of email a link can turn off, as the page calls it.
  describe.each<[UnsubscribeKind, string]>([
    ['digest', 'summary emails'],
    ['nudge_missed_checkin', 'check-in reminder emails'],
    ['nudge_practice_paused', 'practice reminder emails'],
    ['nudge_onboarding_abandoned', 'setup reminder emails'],
    ['nudge_inactive', 'emails after a quiet week'],
  ])('the page that turns emails off: %s', (kind, emails) => {
    const named = emails.charAt(0).toUpperCase() + emails.slice(1);
    const token = (now?: Date) => encodeURIComponent(signUnsubscribeToken('user-1', kind, now));
    it.each([
      ['before the tap', 'GET', () => token(), 200, `Turn off ${emails}`],
      ['after the tap', 'POST', () => token(), 200, `${named} are off`],
      ['too old', 'GET', () => token(new Date('2026-01-01')), 400, 'This link has expired'],
      ['broken', 'GET', () => `${token()}broken`, 400, 'This link does not work'],
    ])('%s', async (_state, method, t, code, headline) => {
      const { status, body } = await call(`/email/unsubscribe?t=${t()}`, method);
      expect(status).toBe(code);
      expectPublicPage(body, `TGP Fitness — ${named}`, headline, '');
    });
  });

  it('a broken link that names no kind speaks of the summary emails; there is no sixth kind', async () => {
    const { status, body } = await call('/email/unsubscribe?t=broken');
    expect(status).toBe(400);
    expectPublicPage(body, 'TGP Fitness — Summary emails', 'This link does not work', '');
    expect(Object.keys(UNSUBSCRIBE_KINDS)).toHaveLength(5);
  });
});

/** Title, headline and words; the old name nowhere but at the start of the foot line. */
function expectPublicPage(html: string, title: string, headline: string, sentence: string) {
  expect(html).toContain(`<title>${title}</title>`);
  expect(html).toContain(`<h1>${headline}</h1>`);
  expect(textOf(html)).toContain(sentence);
  const [page, foot] = html.split('<footer>');
  expect(page).not.toMatch(OLD_NAME);
  expect(foot).toMatch(/^The Growth Project · </);
  expect(foot.slice('The Growth Project'.length)).not.toMatch(OLD_NAME);
}
