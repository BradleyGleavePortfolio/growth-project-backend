// EMAIL-NAME-BE - every email, the PDF receipt and every pay page call the app
// by the name it has in the store and on the phone, "TGP Fitness". The emails
// come from the disk and from the real senders, never from a list kept by hand,
// so a new template or a new subject is read by itself.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { inflateSync } from 'zlib';
import { ConfigService } from '@nestjs/config';
import { ClientBillingService } from '../src/checkout/client-billing.service';
import { DunningV2Dispatcher } from '../src/checkout/dunning-v2/dunning-v2.dispatcher';
import { ownerAlertEmail } from '../src/checkout/reconciliation-daily.cron';
import type { StripeConnectApiService } from '../src/connect/stripe-connect-api.service';
import { resolveEmailSender } from '../src/email/email-sender';
import { EmailService } from '../src/email/email.service';
import { EmailTemplateKey } from '../src/email/email.types';
import { DigestService } from '../src/notifications/digest.service';
import type { NotificationsService } from '../src/notifications/notifications.service';
import type { PrismaService } from '../src/prisma.service';
import { renderHelpPage, type HelpPage } from '../src/public-pages/help-pages.html';
import { LEGACY } from '../src/roman/voice/voice-policy.constants';
import { CODE_REQUIRED_MESSAGE } from '../src/storefront/buyer-check';
import { CheckoutReceiptService } from '../src/storefront/checkout-receipt.service';
import { OUTCOME_MAIL_TEMPLATES } from '../src/storefront/guest-outcome-mail';
import { renderPayPage, renderPayPageState } from '../src/storefront/pay-page.html';
import type { PublicPackageData } from '../src/storefront/storefront.types';
import { renderThankYouPage } from '../src/storefront/thank-you.html';
import { GUEST_EMAILS, sendGuestEmail } from './support/guest-email-harness';
import { stub } from './utils/trial-fakes';

const FOLDERS = ['email', 'notifications'].map((area) =>
  path.join(__dirname, '../src', area, 'templates'),
);

/** What stands between the tags, as a reader sees it. */
const textOf = (html: string) =>
  html
    .split('<')
    .map((chunk, i) => (i === 0 ? chunk : chunk.slice(chunk.indexOf('>') + 1)))
    .join(' ');

/** The old name in any spelling: also in an attribute, or broken by a line, a tag or an entity. */
function saysOldName(text: string): boolean {
  const plain = text
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&[a-z]+;/gi, ' ')
    // Our addresses are no name: support at thegrowthproject.site, app.trygrowthproject.com.
    .replace(/\w*growthproject\.[a-z]+/g, '');
  return [plain, textOf(plain)].some((words) => /growth[\W_]*project\b/i.test(words));
}

const templatesIn = (folder: string) => fs.readdirSync(folder).filter((f) => f.endsWith('.hbs'));
const withOldName = (folder: string) =>
  templatesIn(folder).filter((f) => saysOldName(fs.readFileSync(path.join(folder, f), 'utf8')));

/** Data in which every field a template asks for is filled, whatever its name is. */
const EVERY_FIELD = new Proxy<Record<string, unknown>>(
  {},
  {
    get: (_, field) => (typeof field === 'string' ? 'Sam' : undefined),
    getOwnPropertyDescriptor: () => ({ configurable: true, enumerable: true, value: 'Sam' }),
  },
);

interface Mail {
  from: unknown;
  subject: string;
  html: string;
}
type Settings = Record<string, string>;
const LIVE: Settings = {
  EMAIL_TRANSPORT: 'resend',
  RESEND_API_KEY: 'test-key',
  EMAIL_FROM_ADDRESS: 'The Growth Project <team@example.com>',
};

/** What the mail provider was given while `send` ran. */
async function posted<T = Mail>(send: () => Promise<unknown>): Promise<T[]> {
  const bodies: T[] = [];
  const spy = jest.spyOn(global, 'fetch').mockImplementation(async (_to, init) => {
    bodies.push(JSON.parse(String(init?.body)));
    return new Response('{"id":"mail-1"}', { status: 200 });
  });
  await send().finally(() => spy.mockRestore());
  return bodies;
}

const emailService = (settings: Settings = {}) =>
  new EmailService(
    stub<PrismaService>({ emailSendLog: { create: async () => ({ id: '1' }), update() {} } }),
    new ConfigService(settings),
  );
const sendEmail = (settings: Settings) =>
  emailService(settings).send({
    to: 'jane@example.com',
    template: EmailTemplateKey.PAYMENT_RECEIPT,
    idempotencyKey: 'one',
    data: {},
  });

/** The four digests, each with and without clients who need the coach, through the real service. */
async function sendDigests(settings: Settings) {
  const seen: string[] = [];
  const service = new DigestService(
    stub<PrismaService>({}),
    stub<NotificationsService>({
      claimDigestWindow: async () => 'row',
      markDigestSent: async () => undefined,
      markDigestFailed: async (_row: string, failure: string) => seen.push(failure),
      createNotification: async () => null,
    }),
    new ConfigService(settings),
  );
  for (const needed of [0, 2]) {
    const data = { rosterStats: { needingReview: needed }, needingAttention: Array(needed) };
    service['_buildClientDigestData'] = stub(async () => data);
    service['_buildCoachDigestData'] = stub(async () => data);
    const person = { id: 'user-1', email: 'jane@example.com', name: 'Jane' };
    for (const type of ['daily', 'weekly'] as const) {
      await service['_sendClientDigest'](person, `client_${type}`, '2026-12-24', type);
      await service['_sendCoachDigest'](person, `coach_${type}`, '2026-12-24', type);
    }
  }
  if (seen.length > 0) throw new Error(seen.join(', '));
}

/** The words of a PDF as they are printed, and its author. */
function pdfWords(pdf: Buffer): string[] {
  const raw = pdf.toString('latin1');
  const pages = [...raw.matchAll(/FlateDecode[\s\S]*?stream\r?\n([\s\S]*?)\r?\nendstream/g)].map(
    ([, packed]) => inflateSync(Buffer.from(packed, 'latin1')).toString('latin1'),
  );
  const lines = [...pages.join('\n').matchAll(/\[(.*?)\] TJ/g)].map(([, line]) =>
    [...line.matchAll(/<([0-9a-f]+)>/g)]
      .map(([, hex]) => Buffer.from(hex, 'hex').toString('latin1'))
      .join(''),
  );
  const [, author] = /\/Author (\d+) 0 R/.exec(raw) ?? [];
  return [raw.split(`\n${author} 0 obj\n`)[1]?.split('\n')[0] ?? '', ...lines];
}

const savedEnv = { ...process.env };
beforeAll(() => {
  process.env.RECENT_AUTH_SECRET = 'r'.repeat(48);
  process.env.STRIPE_PUBLISHABLE_KEY = ['pk', 'test', 'name'].join('_');
  delete process.env.STRIPE_SECRET_KEY;
});
afterAll(() => {
  process.env = savedEnv;
});

describe('no email holds the old name', () => {
  it('a new template is read by itself, and the name is found in every spelling', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'app-name-'));
    const bad = {
      'plain.hbs': '<p>Welcome to The Growth Project</p>',
      'broken-line.hbs': '<p>your Growth\n      Project payment</p>',
      'entity.hbs': '<p>Growth&nbsp;Project, growth&#32;project, GROWTH&#xa0;PROJECT</p>',
      'tag.hbs': '<p>Growth<br />Project</p>',
      'attribute.hbs': '<img alt="Growth-Project" />',
      'one-word.hbs': '<p>GrowthProject</p>',
    };
    const good =
      '<title>TGP Fitness</title><p>support@thegrowthproject.site</p>' +
      '<a href="https://app.trygrowthproject.com/open">Your growth, a project of yours</a>';
    try {
      expect(withOldName(folder)).toEqual([]);
      for (const [file, text] of Object.entries({ ...bad, 'good.hbs': good, 'notes.md': bad }))
        fs.writeFileSync(path.join(folder, file), String(text));
      expect(withOldName(folder)).toEqual(Object.keys(bad).sort());
    } finally {
      fs.rmSync(folder, { recursive: true });
    }
  });

  it.each(FOLDERS)('no template file in %s', (folder) => {
    expect(templatesIn(folder).length).toBeGreaterThan(0);
    expect(withOldName(folder)).toEqual([]);
  });

  it.each(Object.values(EmailTemplateKey))('%s, subject and text, as it is sent', (key) => {
    for (const data of [{}, EVERY_FIELD]) {
      const { subject, html } = emailService().render(key, data);
      expect([subject, saysOldName(subject), saysOldName(html)]).toEqual([subject, false, false]);
    }
  });

  it('every subject of a failed payment', () => {
    const dispatcher: DunningV2Dispatcher = Object.create(DunningV2Dispatcher.prototype);
    const subjects = [0, 1, 2, 3, 4, 5].flatMap((stepIndex) =>
      [true, false].flatMap((isLateReversalCycle) =>
        [undefined, 'May 1'].map((lockoutDate) =>
          Reflect.apply(dispatcher['clientEmailSubject'], dispatcher, [
            { stepIndex, isLateReversalCycle, tokens: { lockoutDate } },
          ]),
        ),
      ),
    );
    expect(subjects).toContain('About your TGP Fitness payment');
    expect(subjects.filter(saysOldName)).toEqual([]);
  });

  it('the digests, subject and text, as they are sent', async () => {
    const mails = await posted(() => sendDigests(LIVE));
    expect(mails).toHaveLength(8);
    for (const { subject, html } of mails) {
      expect([subject, saysOldName(subject), saysOldName(html)]).toEqual([subject, false, false]);
      expect(html).toContain('<p class="header-title">TGP Fitness</p>');
    }
  });

  it('knows every mail to a guest', () => {
    expect([...GUEST_EMAILS].sort()).toEqual([...OUTCOME_MAIL_TEMPLATES].sort());
  });

  it.each(GUEST_EMAILS)('%s, subject and text, as it is sent', async (name) => {
    const { mail } = await sendGuestEmail(name);
    expect([mail.subject, saysOldName(mail.subject)]).toEqual([mail.subject, false]);
    expect(saysOldName(mail.html)).toBe(false);
    if (name === 'guest-welcome-existing') {
      expect(mail.subject).toBe('Alex is ready for you on TGP Fitness');
      expect(mail.html).toContain('to your existing TGP Fitness account');
    }
  });

  it('the PDF receipt, head line and author', async () => {
    const service = new CheckoutReceiptService(
      stub<PrismaService>({}),
      new ConfigService({}),
      stub<EmailService>({}),
    );
    const pdf = await service['renderPdf']({
      id: 'checkout-1',
      guest_email: 'jane@example.com',
      guest_name: 'Jane',
      created_at: new Date('2026-12-24T10:00:00Z'),
      package_snapshot: null,
      package: { name: 'Coaching', amount_cents: 4900, currency: 'usd', coach: { name: 'Alex' } },
    });
    const [author, head, ...rest] = pdfWords(pdf);
    expect([author, head]).toEqual(['(TGP Fitness)', 'TGP Fitness']);
    expect(rest).toContain('Total: 49.00 USD');
    expect([author, head, ...rest].filter(saysOldName)).toEqual([]);
  });
});

const SENDER = 'TGP Fitness <team@example.com>';

describe('the sender in the inbox', () => {
  it.each([
    'The Growth Project <team@example.com>',
    'team@example.com',
    '  "Somebody Else" <team@example.com> ',
  ])('is TGP Fitness at the address of the setting: %s', async (EMAIL_FROM_ADDRESS) => {
    const settings = { ...LIVE, EMAIL_FROM_ADDRESS };
    expect(await posted(() => sendEmail(settings))).toMatchObject([{ from: SENDER }]);
    const digests = await posted(() => sendDigests(settings));
    expect(digests.map((mail) => mail.from)).toEqual(Array(8).fill(SENDER));
    const guest = await sendGuestEmail('guest-welcome-existing', settings);
    expect(guest.mail).toMatchObject({ from: SENDER });
  });

  it('goes to the two other providers in the shape each one takes', async () => {
    const sendgrid = { ...LIVE, EMAIL_TRANSPORT: 'sendgrid', SENDGRID_API_KEY: 'test-key' };
    const [first] = await posted(() => sendDigests(sendgrid));
    expect(first.from).toEqual({ email: 'team@example.com', name: 'TGP Fitness' });
    const postmark = { ...LIVE, EMAIL_TRANSPORT: 'postmark', POSTMARK_SERVER_TOKEN: 'test-key' };
    const [other] = await posted<{ From: string }>(() => sendDigests(postmark));
    expect(other.From).toBe(SENDER);
  });

  it.each(['', 'a@example.com, b@example.com', 'TGP Fitness <no address>'])(
    'a wrong setting sends nothing, as before: "%s"',
    async (EMAIL_FROM_ADDRESS) => {
      const settings = { ...LIVE, EMAIL_FROM_ADDRESS };
      expect(() => emailService(settings)).toThrow(/EMAIL_FROM_ADDRESS/);
      await expect(posted(() => sendDigests(settings))).rejects.toThrow(/EmailSenderConfigError/);
      await expect(sendGuestEmail('guest-welcome-existing', settings)).rejects.toThrow(/got 0$/);
    },
  );

  it('has the name in development too, and the alert address of the owner stays as it is set', () => {
    expect(resolveEmailSender(new ConfigService({}), 'log')).toMatch(/^TGP Fitness <[^<>]+>$/);
    const OWNER_ALERT_EMAIL = 'The Growth Project <owner@example.com>';
    expect(ownerAlertEmail({ OWNER_ALERT_EMAIL })).toBe(OWNER_ALERT_EMAIL);
  });
});

describe('the pay pages', () => {
  const coach = { display_name: '<b>Sam</b>', avatar_url: null, bio: null };

  it('the line above the title and the line about card details; the name of a coach is escaped', () => {
    const html = renderPayPage(
      stub<PublicPackageData>({ package_name: 'Coaching', coach, due_today_cents: 4900 }),
      { token: 't', lp: null, onBehalfOf: 'a', nonce: 'n', returnUrl: 'https://example.com' },
    );
    expect(html).toContain('<p class="kicker">&lt;b&gt;Sam&lt;/b&gt; on TGP Fitness</p>');
    expect(html).toContain(
      'Card details go straight to Stripe, the payment provider. TGP Fitness never sees your full card number.',
    );
    expect(saysOldName(html)).toBe(false);
  });

  it('the closed page', () => {
    const html = renderPayPageState('Closed.', 'n');
    expect(html).toContain('<title>TGP Fitness</title>');
    expect(html).toContain('<p class="kicker">TGP Fitness</p>');
    expect(saysOldName(html)).toBe(false);
  });

  it('the page after paying', () => {
    const none = { unlocked: [], upcoming: [], nextChargeAt: null, isRecurring: false };
    const html = renderThankYouPage({ packageName: 'Coaching', amountFormatted: '', ...none });
    expect(html).toContain('Open the TGP Fitness app to start your deliverables.');
    expect(saysOldName(html)).toBe(false);
  });

  it('the head of the card sheet in the app', async () => {
    const billing = new ClientBillingService(
      stub<PrismaService>({
        connectCustomer: { findUnique: async () => ({ stripe_customer_id: 'customer' }) },
        clientPurchase: { findMany: async () => [] },
      }),
      stub<StripeConnectApiService>({
        createSetupIntent: async () => ({ id: 'setup', client_secret: 'secret' }),
        createEphemeralKey: async () => ({ secret: 'key' }),
      }),
    );
    const { merchant_display_name } = await billing.createCardSetup('client-1', 'one');
    expect(merchant_display_name).toBe('TGP Fitness');
  });

  it('the refusal that asks for the code, and the welcome no code sends today', () => {
    expect(CODE_REQUIRED_MESSAGE).toBe(
      'This email already has a TGP Fitness account. Enter the code we emailed you to keep going.',
    );
    expect(LEGACY.onboarding_welcome).toBe(
      'Welcome to TGP Fitness. Your account is ready and your coach has been notified.',
    );
  });
});

describe('the help pages', () => {
  it.each<[HelpPage, string]>([
    ['index', 'A guide to coaching in the TGP Fitness mobile app. Each page'],
    ['setup', 'Set up coaching in the TGP Fitness mobile app. Ordinary'],
    ['first-client', 'Explain that the client needs the TGP Fitness mobile app and should'],
    ['tour', 'Coach tools are in the TGP Fitness mobile app. Sign in'],
    ['faq', 'Coach tools are available in the TGP Fitness mobile app. Sign in'],
    ['delete-account', 'TGP Fitness is made by The Growth Project.'],
  ])('%s: the app by its name, the maker by its own', (page, sentence) => {
    const html = renderHelpPage(page);
    expect(textOf(html)).toContain(sentence);
    expect(html).not.toMatch(/Growth\s+Project\s+(mobile\s+)?app/);
    expect(html).toMatch(/<title>[^<]+ — The Growth Project<\/title>/);
    expect(html).toContain('<a class="wordmark" href="/help">The Growth Project</a>');
    expect(html).toContain('<span>The Growth Project</span>');
  });

  it.each(['coach-console-tour', 'coach-setup-checklist'])('docs/help/%s.md', (name) => {
    const text = fs.readFileSync(path.join(__dirname, `../docs/help/${name}.md`), 'utf8');
    expect(text).toContain('Coach tools are in the TGP Fitness mobile app.');
    expect(text).not.toContain('The Growth Project mobile app');
  });
});
