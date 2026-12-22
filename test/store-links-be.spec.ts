// STORE-LINKS-BE - after launch the owner changes APP_STORE_URL and
// PLAY_STORE_URL and nothing else: every email already sent and every page
// that links to /download must then lead to the store. Also: an old email link
// of a deleted account writes nothing, and two first taps at the same instant
// both get the calm page.
import { randomUUID } from 'crypto';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { INestApplication, Provider, Type } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { AuditService } from '../src/audit/audit.service';
import type { CommunityPublicPreviewService } from '../src/community/public-spaces/community-public-preview.service';
import { EmailService } from '../src/email/email.service';
import type { InviteCodesService } from '../src/invite-codes/invite-codes.service';
import { InviteLandingController } from '../src/invite-landing/invite-landing.controller';
import { InviteLandingService } from '../src/invite-landing/invite-landing.service';
import { SpaceLandingController } from '../src/invite-landing/space-landing.controller';
import {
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
import { LoginThrottleResetService } from '../src/throttler/login-throttle-reset.service';
import { sendGuestEmail } from './support/guest-email-harness';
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

const ENV_NAMES = [
  'APP_STORE_URL',
  'PLAY_STORE_URL',
  'PUBLIC_INVITE_BASE_URL',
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
      'the welcome email of the web checkout',
      async () => {
        const settings: Record<string, string> = {};
        for (const p of PLATFORMS) {
          const value = process.env[STORES[p].name];
          if (value !== undefined) settings[STORES[p].name] = value;
        }
        return (await sendGuestEmail('guest-welcome-new', settings)).mail.html;
      },
    ],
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

    it('a setting that holds an address is used as it is', async () => {
      process.env.APP_STORE_URL = STORES.ios.real;
      process.env.PLAY_STORE_URL = STORES.android.real;
      const html = await render();
      expect(html).toContain(`href="${STORES.ios.real}"`);
      expect(html).toContain(`href="${STORES.android.real}"`);
      expect(html).not.toContain('/download/');
    });
  });

  it.each(PLACES.slice(1))(
    '%s: an Android phone without the app falls back to our page too',
    async (_place, render) => {
      const html = await render(ANDROID);
      expect(html).toContain(`S.browser_fallback_url=${encodeURIComponent(`${OURS}/android`)};end`);
    },
  );

  it('the invite page keeps its own public host for both', async () => {
    process.env.PUBLIC_INVITE_BASE_URL = 'https://staging.example.com/join';
    const html = await PLACES[1][1]();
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
  const audit = jest.fn(async (_entry: { metadata?: { is_create?: boolean } }) => undefined);
  const prisma: PrismaService = Object.assign(Object.create(PrismaService.prototype), db);
  const notifications = new NotificationsService(prisma, stub<AuditService>({ write: audit }));
  const port = await serve(DigestUnsubscribeController, [
    { provide: NotificationsService, useValue: notifications },
  ]);
  const tap = (userId: string, kind: UnsubscribeKind, method = 'POST') =>
    call(
      port,
      `/email/unsubscribe?t=${encodeURIComponent(signUnsubscribeToken(userId, kind))}`,
      method,
    );
  return { db, audit, notifications, tap, rows: () => db.notificationPreferences.rows };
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
