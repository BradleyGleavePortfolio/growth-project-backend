// Review seat, round 1 of #1372. Lives on a throwaway branch only.
// The real controllers of server main (lobase/src) and of this change on top of main (src) answer the same requests.
import * as http from 'http';
import type { AddressInfo } from 'net';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';

const NOW_CONTROLLERS = {
  connect: require('../src/connect/connect-onboarding-return.controller').ConnectOnboardingReturnController,
  invite: require('../src/invite-landing/invite-landing.controller').InviteLandingController,
  inviteService: require('../src/invite-landing/invite-landing.service').InviteLandingService,
  pages: require('../src/public-pages/public-pages.controller').PublicPagesController,
  unsubscribe: require('../src/notifications/digest-unsubscribe.controller').DigestUnsubscribeController,
  notifications: require('../src/notifications/notifications.service').NotificationsService,
  throttle: require('../src/throttler/login-throttle-reset.service').LoginThrottleResetService,
  links: require('../src/notifications/digest-links'),
  push: require('../src/notifications/push/lock-screen-copy'),
  kinds: require('../src/notifications/notification-kind').NotificationKind,
};
const OLD_CONTROLLERS: typeof NOW_CONTROLLERS = {
  connect: require('../lobase/src/connect/connect-onboarding-return.controller').ConnectOnboardingReturnController,
  invite: require('../lobase/src/invite-landing/invite-landing.controller').InviteLandingController,
  inviteService: require('../lobase/src/invite-landing/invite-landing.service').InviteLandingService,
  pages: require('../lobase/src/public-pages/public-pages.controller').PublicPagesController,
  unsubscribe: require('../lobase/src/notifications/digest-unsubscribe.controller').DigestUnsubscribeController,
  notifications: require('../lobase/src/notifications/notifications.service').NotificationsService,
  throttle: require('../lobase/src/throttler/login-throttle-reset.service').LoginThrottleResetService,
  links: require('../lobase/src/notifications/digest-links'),
  push: require('../lobase/src/notifications/push/lock-screen-copy'),
  kinds: require('../lobase/src/notifications/notification-kind').NotificationKind,
};

const UA = {
  iphone: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
  ipad: 'Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
  android: 'Mozilla/5.0 (Linux; Android 15; SM-S921U) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36',
  computer: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36',
  none: '',
};
const saved = { ...process.env };
const apps: INestApplication[] = [];

async function start(c: typeof NOW_CONTROLLERS): Promise<number> {
  const previewCode = async (code: string) =>
    code === 'TGP-GONE000'
      ? { valid: false }
      : {
          valid: true,
          coach_name: "Lara O'Hayes & Co",
          business_name: 'The Growth Project Gym',
          branding: { accent_color: '#224466', logo_url: 'https://example.com/a.png' },
        };
  const mod = await Test.createTestingModule({
    controllers: [c.connect, c.invite, c.pages, c.unsubscribe],
    providers: [
      { provide: c.inviteService, useValue: new c.inviteService({ previewCode } as never) },
      { provide: c.throttle, useValue: new c.throttle(undefined) },
      { provide: c.notifications, useValue: { turnEmailOff: async () => true } },
    ],
  }).compile();
  const app = mod.createNestApplication({ logger: false });
  await app.listen(0, '127.0.0.1');
  apps.push(app);
  return (app.getHttpServer().address() as AddressInfo).port;
}

type Answer = { status?: number; headers: Record<string, unknown>; body: string };
function call(port: number, path: string, method: string, ua: string): Promise<Answer> {
  return new Promise((resolve, reject) => {
    http
      .request({ host: '127.0.0.1', port, path, method, headers: { 'user-agent': ua } }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d: string) => (body += d));
        res.on('end', () => {
          const headers: Record<string, unknown> = { ...res.headers };
          for (const h of ['date', 'etag', 'content-length']) delete headers[h];
          const nonce = /nonce="([^"]+)"/.exec(body)?.[1];
          const plain = (s: string) => (nonce ? s.split(nonce).join('NONCE') : s);
          resolve({ status: res.statusCode, headers: JSON.parse(plain(JSON.stringify(headers))), body: plain(body) });
        });
      })
      .on('error', reject)
      .end();
  });
}

const FOOT = '<footer>The Growth Project';
const GYM = 'The Growth Project Gym'; // a coach whose own business has the old name: it must stay
/** The one rule of the change, applied to an answer of today. */
const renamed = (html: string) =>
  html
    .split(FOOT).join('@@FOOT@@')
    .split(GYM).join('@@GYM@@')
    .split('The Growth Project app').join('the TGP Fitness app')
    .split('The Growth Project').join('TGP Fitness')
    .split('@@FOOT@@').join(FOOT)
    .split('@@GYM@@').join(GYM);

let before: number;
let after: number;
beforeAll(async () => {
  process.env.RECENT_AUTH_SECRET = 'r'.repeat(48);
  for (const k of ['APP_STORE_URL', 'PLAY_STORE_URL', 'PUBLIC_INVITE_BASE_URL', 'ANDROID_PACKAGE_NAME', 'PUBLIC_WEB_SIGNUP_URL']) delete process.env[k];
  before = await start(OLD_CONTROLLERS);
  after = await start(NOW_CONTROLLERS);
}, 60000);
afterAll(async () => {
  for (const a of apps) await a.close();
  process.env = saved;
});

const KINDS = ['digest', 'nudge_missed_checkin', 'nudge_practice_paused', 'nudge_onboarding_abandoned', 'nudge_inactive'];
const CHANGED = ['/open', '/verified', '/billing/update-card', '/signup', '/signup?code=TGP-K7M2QX3', '/signup/TGP-K7M2QX3', '/download/ios', '/download/android'];
const UNTOUCHED = ['/privacy', '/consumer-health-privacy', '/terms', '/security', '/status', '/help', '/help/setup', '/help/first-client', '/help/tour', '/help/faq', '/help/support', '/help/contact', '/help/delete-account'];

describe.each([
  ['no store address set', {}],
  ['the App Store address set, as in production', { APP_STORE_URL: 'https://apps.apple.com/us/app/tgp-fitness/id6765847915' }],
])('%s', (_name, env: Record<string, string>) => {
  beforeAll(() => Object.assign(process.env, env));
  afterAll(() => Object.keys(env).forEach((k) => delete process.env[k]));

  it('every page, old against new: only the name moved', async () => {
    const asks: Array<[string, string, string]> = [];
    for (const ua of Object.values(UA)) {
      for (const p of ['/join/TGP-K7M2QX3', '/invite/TGP-K7M2QX3', '/join/TGP-GONE000', '/join/ab']) asks.push(['GET', p, ua]);
    }
    for (const step of ['return', 'refresh']) for (const m of ['GET', 'HEAD']) asks.push([m, `/v1/connect/onboarding/${step}`, UA.iphone]);
    for (const p of CHANGED) asks.push(['GET', p, UA.computer]);
    for (const kind of KINDS) {
      const good = encodeURIComponent(NOW_CONTROLLERS.links.signUnsubscribeToken('user-1', kind));
      const old = encodeURIComponent(NOW_CONTROLLERS.links.signUnsubscribeToken('user-1', kind, new Date('2025-01-01')));
      asks.push(['GET', `/email/unsubscribe?t=${good}`, UA.computer], ['POST', `/email/unsubscribe?t=${good}`, UA.computer], ['GET', `/email/unsubscribe?t=${old}`, UA.computer]);
    }
    asks.push(['GET', '/email/unsubscribe?t=broken', UA.computer], ['GET', '/email/unsubscribe', UA.computer]);
    let moved = 0;
    for (const [method, path, ua] of asks) {
      const a = await call(before, path, method, ua);
      const b = await call(after, path, method, ua);
      expect([path, b.status, b.headers]).toEqual([path, a.status, a.headers]);
      expect(b.body).toBe(renamed(a.body));
      expect(b.body.split(GYM).join('').split(FOOT).join('')).not.toMatch(/Growth\s+Project/);
      if (a.body !== b.body) moved++;
      for (const at of [/(?:href|action|src|content)="([^"]*)"/g]) {
        expect([...b.body.matchAll(at)].map((m) => m[1])).toEqual([...a.body.matchAll(at)].map((m) => m[1]));
      }
    }
    console.log(`asked ${asks.length}, moved ${moved}`);
    expect(moved).toBeGreaterThan(25);
  }, 60000);

  it('an iPhone reads the same page as before; the policies and help pages did not move by a byte', async () => {
    for (const p of ['/join/TGP-K7M2QX3', '/invite/TGP-K7M2QX3']) {
      expect((await call(after, p, 'GET', UA.iphone)).body).toBe((await call(before, p, 'GET', UA.iphone)).body);
    }
    for (const p of UNTOUCHED) {
      const b = await call(after, p, 'GET', UA.computer);
      expect(b.status).toBe(200);
      expect(b).toEqual(await call(before, p, 'GET', UA.computer));
    }
  }, 60000);
});

it('push words: one title moved, for 21 of 44 kinds and any unknown one', () => {
  const kinds: string[] = [...Object.values<string>(NOW_CONTROLLERS.kinds), 'something_new'];
  const generic: string[] = [];
  for (const kind of kinds) {
    for (const ctx of [null, { moveRequested: true }, { safetyAlert: 'roman_crisis_reply' }, { safetyAlert: 'community_photo_safety', spaceAlert: true }, { scheduledAt: '2026-12-25T18:00:00Z', timeZone: 'America/New_York' }]) {
      const now = new Date('2026-12-24T18:00:00Z');
      const a = OLD_CONTROLLERS.push.lockScreenCopy(kind, 'x', ctx as never, now);
      const b = NOW_CONTROLLERS.push.lockScreenCopy(kind, 'x', ctx as never, now);
      if (a.title === 'The Growth Project') {
        expect(b).toEqual({ title: 'TGP Fitness', body: a.body });
        if (!ctx) generic.push(kind);
      } else expect(b).toEqual(a);
    }
  }
  console.log(`kinds ${kinds.length - 1}, generic ${generic.length - 1}: ${generic.join(' ')}`);
  expect([kinds.length - 1, generic.length - 1]).toEqual([44, 21]);
});
