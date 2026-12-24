// NUDGE-LINKS-BE - walks every email template and fails when a link in an
// email that is sent today points at a path this server does not serve.
import { RequestMethod, Type } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import * as fs from 'fs';
import * as Handlebars from 'handlebars';
import * as path from 'path';
import { DUNNING_UPDATE_CARD_URL } from '../src/checkout/dunning-v2/dunning-v2.cadence';
import { EmailTemplateKey } from '../src/email/email.types';
import { InviteLandingController } from '../src/invite-landing/invite-landing.controller';
import { LANDING_PUBLIC_PREFIX_EXCLUDE } from '../src/landing-pages/public-route-prefix';
import { digestLinksFor } from '../src/notifications/digest-links';
import { DigestUnsubscribeController } from '../src/notifications/digest-unsubscribe.controller';
import { PublicPagesController } from '../src/public-pages/public-pages.controller';
import { OUTCOME_MAIL_TEMPLATES } from '../src/storefront/guest-outcome-mail';
import { PayPageController } from '../src/storefront/pay-page.controller';
import { resumeUrl } from '../src/storefront/storefront-links';
import { StorefrontPublicController } from '../src/storefront/storefront-public.controller';
import {
  CONFIRM_LINK,
  GUEST_EMAILS,
  SHARE_TOKEN,
  sendGuestEmail,
  type GuestEmail,
} from './support/guest-email-harness';
import { LISTING } from './support/app-buttons';
import { REMINDERS, hrefs, nudgeEmailHarness } from './support/nudge-email-harness';

const ROOT = path.join(__dirname, '..');
const EMAIL_DIR = 'src/email/templates';
const DIGEST_DIR = 'src/notifications/templates';
const ORIGIN = 'https://app.trygrowthproject.com';
const read = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const templatesIn = (dir: string) =>
  fs
    .readdirSync(path.join(ROOT, dir))
    .filter((f) => f.endsWith('.hbs'))
    .map((f) => f.slice(0, -4))
    .sort();

/** Emails sent today: the file that sends each one and the link values it passes. */
interface Sent {
  sender: string;
  links: Array<Record<string, string>>;
}
const updateCard = [{ billing_portal_url: DUNNING_UPDATE_CARD_URL }];
const dunningV1: Sent = { sender: 'src/checkout/dunning.service.ts', links: updateCard };
const digest = digestLinksFor('user-1', new Date(), { RECENT_AUTH_SECRET: 'r'.repeat(48) });
const digestSent: Sent = {
  sender: 'src/notifications/digest.service.ts',
  links: [{ openAppUrl: digest.openAppUrl, unsubscribeUrl: digest.unsubscribeUrl }],
};
const noLink = (sender: string): Sent => ({ sender, links: [{}] });

const SENT: Record<string, Sent> = {
  'buyer-email-code': noLink('src/storefront/checkout-recovery.service.ts'),
  'coach-invites-client': {
    sender: 'src/invite-codes/invite-codes.service.ts',
    links: [{ accept_url: `${ORIGIN}/join/GP-ABC123` }],
  },
  'coach-payout-adjustment': noLink('src/checkout/payout-notice.service.ts'),
  'dispute-won': noLink('src/checkout/dispute-won-alert.service.ts'),
  'dunning-final': dunningV1,
  'dunning-v2-client': {
    sender: 'src/checkout/dunning-v2/dunning-v2.dispatcher.ts',
    links: [{ update_card_url: DUNNING_UPDATE_CARD_URL }],
  },
  'dunning-v2-coach': noLink('src/checkout/dunning-v2/dunning-v2.dispatcher.ts'),
  'money-check-daily': noLink('src/checkout/reconciliation-daily.cron.ts'),
  'payment-failed': noLink('src/billing/billing.service.ts'),
  'payment-final-notice': dunningV1,
  'payment-receipt': noLink('src/storefront/checkout-receipt.service.ts'),
  'payment-recovered': dunningV1,
  'payment-reminder': {
    sender: 'src/storefront/checkout-recovery.service.ts',
    links: [
      { billing_portal_url: resumeUrl(undefined, 'share-token', 'signed-token') },
      ...updateCard,
    ],
  },
  'payment-reminder-soft': dunningV1,
  'payment-reminder-urgent': dunningV1,
  'report-alert': noLink('src/report-alerts/report-alert.service.ts'),
  'trial-ending': noLink('src/packages/trials/trial-notice.service.ts'),
  'digest-client': digestSent,
  'digest-client-weekly': digestSent,
  'digest-coach': digestSent,
  'digest-coach-weekly': digestSent,
};

/** The reminders are rendered by sending them through the engine (below). */
const REMINDER_TEMPLATES: string[] = REMINDERS.map((r) => r.template);

/**
 * STORE-LINKS-BE - the emails guest-checkout.service.ts writes itself, with no
 * template file, and the links each one carries once the app is on Google Play.
 * Until then the Android link is left out.
 */
const DOWNLOADS = [`${ORIGIN}/download/ios`, `${ORIGIN}/download/android`];
const WRITTEN: Record<GuestEmail, string[]> = {
  'guest-welcome-new': [CONFIRM_LINK, ...DOWNLOADS],
  'guest-welcome-existing': DOWNLOADS,
  'guest-trial-refused': [],
  'guest-trial-not-started': [`${ORIGIN}/p/${SHARE_TOKEN}`],
};

/**
 * Broken today and outside this change: the coach's own plan email is sent
 * without the address of its button. Take the line out with the repair.
 */
const KNOWN_BROKEN: Record<string, string[]> = { 'payment-failed': [''] };

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' ? [] : sourceFiles(full);
    return e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts') ? [full] : [];
  });
}

/** Email templates some file outside src/email names, by key or by string. */
function namedInSource(): string[] {
  const text = sourceFiles(path.join(ROOT, 'src'))
    .filter((f) => !f.startsWith(path.join(ROOT, 'src/email') + path.sep))
    .map((f) => fs.readFileSync(f, 'utf8'))
    .join('\n');
  return Object.entries(EmailTemplateKey)
    .filter(([key, value]) =>
      new RegExp(`EmailTemplateKey\\.${key}\\b|template: '${value}'`).test(text),
    )
    .map(([, value]) => value)
    .sort();
}

const escapeRegExp = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

/** GET routes of the controllers emails link to, with main.ts's /api prefix rule applied. */
function servedPaths(): RegExp[] {
  const main = read('src/main.ts');
  const controllers: Array<Type<unknown>> = [
    PublicPagesController,
    DigestUnsubscribeController,
    InviteLandingController,
    StorefrontPublicController,
    PayPageController,
  ];
  const bare = LANDING_PUBLIC_PREFIX_EXCLUDE.map((r) => (typeof r === 'string' ? r : r.path));
  return controllers.flatMap((c) => {
    const prefix = String(Reflect.getMetadata(PATH_METADATA, c) ?? '');
    return Object.getOwnPropertyNames(c.prototype).flatMap((name) => {
      const handler = c.prototype[name];
      if (
        typeof handler !== 'function' ||
        Reflect.getMetadata(METHOD_METADATA, handler) !== RequestMethod.GET
      )
        return [];
      const route = [prefix, String(Reflect.getMetadata(PATH_METADATA, handler))]
        .map((p) => p.replace(/^\/+|\/+$/g, ''))
        .filter(Boolean)
        .join('/');
      const full =
        main.includes(`'${route}',`) || bare.includes(route) ? `/${route}` : `/api/${route}`;
      const pattern = full
        .split('/')
        .map((part) => (part.startsWith(':') ? '[^/]+' : escapeRegExp(part)))
        .join('/');
      return [new RegExp(`^${pattern}$`)];
    });
  });
}
const SERVED = servedPaths();

function broken(links: string[]): string[] {
  return links.filter((link) => {
    if (!link.startsWith(`${ORIGIN}/`)) return true;
    const { pathname } = new URL(link);
    return !SERVED.some((route) => route.test(pathname));
  });
}

// The two helpers digest.service.ts registers for the digest templates.
Handlebars.registerHelper('gt', (a: number, b: number) => a > b);
Handlebars.registerHelper('eq', (a: unknown, b: unknown) => a === b);
const fileOf = (name: string) =>
  `${name.startsWith('digest-') ? DIGEST_DIR : EMAIL_DIR}/${name}.hbs`;

describe('links in the emails the server sends', () => {
  it('knows for every template whether it is sent, from the source itself', () => {
    const digests = templatesIn(DIGEST_DIR);
    const digestService = read('src/notifications/digest.service.ts');
    for (const name of digests) expect(digestService).toContain(`'${name}'`);
    expect([...namedInSource(), ...digests].sort()).toEqual(
      [...Object.keys(SENT), ...REMINDER_TEMPLATES].sort(),
    );
    expect(templatesIn(EMAIL_DIR)).toEqual(Object.values(EmailTemplateKey).sort());
  });

  it('nothing sends the two welcome emails or the old weekly summary', () => {
    const sent = namedInSource();
    expect(templatesIn(EMAIL_DIR).filter((name) => !sent.includes(name))).toEqual([
      'client-onboarding-welcome',
      'coach-onboarding-welcome',
      'weekly-digest',
    ]);
  });

  it('the route check itself refuses the four old paths and accepts /open', () => {
    const old = ['/', '/check-in', '/onboarding', '/settings/notifications'].map((p) => ORIGIN + p);
    expect(broken([...old, `${ORIGIN}/open`, ''])).toEqual([...old, '']);
  });

  it.each(Object.keys(SENT))('%s: each link opens a page the server serves', (name) => {
    const { sender, links } = SENT[name];
    const source = read(sender);
    const template = Handlebars.compile(read(fileOf(name)));
    for (const data of links) {
      for (const variable of Object.keys(data))
        expect(source).toMatch(new RegExp(`\\b${variable}\\b`));
      const found = hrefs(template(data));
      expect(found).toHaveLength(Object.keys(data).length + (KNOWN_BROKEN[name]?.length ?? 0));
      expect(broken(found)).toEqual(KNOWN_BROKEN[name] ?? []);
    }
  });

  it.each(REMINDERS)(
    '$template: each link opens a page the server serves',
    async ({ trigger, column }) => {
      const h = await nudgeEmailHarness({ [column]: true });
      try {
        await h.send(trigger);
        expect(h.mails).toHaveLength(1);
        expect(hrefs(h.mails[0].html).length).toBeGreaterThan(0);
        expect(broken(hrefs(h.mails[0].html))).toEqual([]);
      } finally {
        h.restore();
      }
    },
  );

  it('every email leaves by one of three files, and each one is walked here', () => {
    const src = path.join(ROOT, 'src');
    const senders = sourceFiles(src)
      .filter((f) => fs.readFileSync(f, 'utf8').split('api.resend.com').length > 1)
      .map((f) => path.relative(src, f).split(path.sep).join('/'));
    expect(senders.sort()).toEqual([
      'email/email.service.ts',
      'notifications/digest.service.ts',
      'storefront/guest-checkout.service.ts',
    ]);
    expect([...GUEST_EMAILS].sort()).toEqual([...OUTCOME_MAIL_TEMPLATES].sort());
  });

  it.each(GUEST_EMAILS)('%s: each link opens a page the server serves', async (name) => {
    const { links, recordedAs } = await sendGuestEmail(name, { PLAY_STORE_URL: LISTING.android });
    expect(recordedAs).toBe(name);
    expect(links).toEqual(WRITTEN[name]);
    expect(broken(links.filter((link) => link !== CONFIRM_LINK))).toEqual([]);
    const today = await sendGuestEmail(name);
    expect(today.links).toEqual(WRITTEN[name].filter((link) => !link.endsWith('/android')));
  });
});
