// LEGAL-NOTE-BE (owner, 2026-12-22): the public pages no longer call themselves
// company-drafted or say that a review of them is recommended. The policy, help,
// download, sign-up, email-link, invite, space and pay pages are rendered and
// read here, one row per page.
import { POLICY_LAST_REVIEWED, renderTrustPage } from '../src/public-pages/trust-pages.html';
import { renderAndroidInvite } from '../src/public-pages/android-invite.html';
import { renderHelpPage } from '../src/public-pages/help-pages.html';
import {
  renderBillingUpdateCardPage,
  renderDigestUnsubscribePage,
  renderDownloadPage,
  renderEmailConfirmedPage,
  renderOpenAppPage,
  renderSignupPage,
} from '../src/public-pages/public-pages.html';
import {
  PAY_PAGE_COPY,
  renderConfirmedPage,
  renderPayPage,
  renderPayPageState,
} from '../src/storefront/pay-page.html';
import type { PublicPackageData } from '../src/storefront/storefront.types';
import { renderPayDonePage, type PayDoneView } from '../src/storefront/pay-done.html';
import { renderThankYouPage } from '../src/storefront/thank-you.html';
import { InviteLandingService } from '../src/invite-landing/invite-landing.service';
import type { InviteCodesService } from '../src/invite-codes/invite-codes.service';
import { renderSpaceInvalid, renderSpaceLanding } from '../src/invite-landing/space-landing.html';
import { renderNotFound } from '../src/landing-pages/landing-pages.html';
import { renderDownloadErrorPage } from '../src/data-export/data-export.controller';

const STORE = 'https://apps.apple.com/app/x';
const PLAY = 'https://play.google.com/store/apps/details?id=x';
const ANDROID = 'com.growthproject.app';
const INVITE = `https://play.google.com/apps/testing/${ANDROID}`;

const TRUST = ['privacy', 'consumer-health', 'terms', 'security', 'status'] as const;
const HELP = [
  'index',
  'setup',
  'first-client',
  'tour',
  'faq',
  'support',
  'contact',
  'delete-account',
] as const;
const UNSUBSCRIBE = ['confirm', 'done', 'expired', 'invalid'] as const;
const PAY_DONE: PayDoneView[] = [
  {
    kind: 'paid',
    buyer: 'new',
    email: 'buyer@example.com',
    coach: 'Sam',
    packageName: 'Plan',
    amountCents: 14900,
  },
  { kind: 'trialRefused', coach: 'Sam' },
  { kind: 'refunded' },
  { kind: 'disputed', open: true },
  { kind: 'unknown' },
  { kind: 'unavailable' },
];
// Neither render reads the code service.
const invite = new InviteLandingService({} as InviteCodesService);

const PAGES: Record<string, string> = {
  ...Object.fromEntries(TRUST.map((p) => [`policy: ${p}`, renderTrustPage(p)])),
  ...Object.fromEntries(HELP.map((p) => [`help: ${p}`, renderHelpPage(p)])),
  'download: ios': renderDownloadPage('ios'),
  'download: android': renderDownloadPage('android'),
  'download: android, by invite': renderAndroidInvite(INVITE),
  'download: android, by invite and code': renderAndroidInvite(INVITE, {
    coach_name: 'Sam',
    business_name: null,
    code: 'GP-X1Y2Z3',
    nonce: 'n',
  }),
  'sign up: no code': renderSignupPage(null),
  'sign up: with a code': renderSignupPage('GP-A1B2C3'),
  'update card': renderBillingUpdateCardPage(),
  'email confirmed': renderEmailConfirmedPage(),
  'open the app': renderOpenAppPage(),
  ...Object.fromEntries(
    UNSUBSCRIBE.map((s) => [
      `summary emails: ${s}`,
      renderDigestUnsubscribePage(s, '/email/unsubscribe?t=x'),
    ]),
  ),
  'invite: open': invite.renderValid({
    code: 'GP-X1Y2Z3',
    coach_name: 'Sam',
    business_name: null,
    accent_color: null,
    logo_url: null,
    deep_link_url: 'tgp://join/GP-X1Y2Z3',
    app_store_url: STORE,
    play_store_url: PLAY,
    android_package: ANDROID,
    platform: 'ios',
    nonce: 'n',
  }),
  'invite: closed': invite.renderInvalid({ web_signup_url: '/signup', nonce: 'n' }),
  'space: open': renderSpaceLanding(
    {
      space: { name: 'Morning lifters', description: 'Lift before work.', member_count: 12 },
      coach: {
        first_name: 'Sam',
        business_name: null,
        role_line: 'Strength coach',
        photo_url: null,
        initial: 'S',
      },
      posts: [],
      has_older: false,
      viewer: null,
    },
    {
      token: 't',
      app_store_url: STORE,
      play_store_url: PLAY,
      android_package: ANDROID,
      platform: 'ios',
      nonce: 'n',
    },
  ),
  'space: closed': renderSpaceInvalid('n'),
  'pay: a plan': renderPayPage(
    {
      package_id: 'p',
      package_name: 'Monthly coaching',
      description: 'Weekly check-in call',
      currency: 'usd',
      billing_cycle: 'monthly',
      trial_days: null,
      features: [] as string[],
      coach: { display_name: 'Sam', bio: null, avatar_url: null, verified: true },
      stripe_publishable_key: 'key',
      share_link_enabled: true,
      due_today_cents: 14900,
      recurring: {
        amount_cents: 14900,
        interval: 'month',
        interval_count: 1,
        one_time_cents: 0,
        next_charge_at: '2027-01-22T12:00:00.000Z',
      },
      // The page reads what is due today, never the list price, so that field is left out.
    } as PublicPackageData,
    { token: 't', lp: null, onBehalfOf: 'a', nonce: 'n', returnUrl: 'https://example.com/p/t' },
  ),
  'pay: not offered': renderPayPageState(PAY_PAGE_COPY.notOffered, 'n'),
  'pay: not ready': renderPayPageState(PAY_PAGE_COPY.notReady, 'n'),
  'pay: email confirmed': renderConfirmedPage('n', STORE),
  ...Object.fromEntries(PAY_DONE.map((v) => [`pay: ${v.kind}`, renderPayDonePage(v, 'n', STORE)])),
  'pay: thank you': renderThankYouPage({
    packageName: 'Plan',
    amountFormatted: '$1.00',
    isRecurring: false,
    nextChargeAt: null,
    unlocked: [],
    upcoming: [],
  }),
  'coach page: not available': renderNotFound(),
  'data export: link problem': renderDownloadErrorPage(null, 'Try again.', 'req-1'),
};

// Every word a page carries, its tab title included.
const words = (html: string): string =>
  html
    .split(/<[^>]*>/)
    .join(' ')
    .replace(/\s+/g, ' ');

// Our own page called unfinished or not reviewed, in the old words or in others.
// "legal or financial advice", "AI drafts" and "Attorney General" are not that.
const UNFINISHED_PAGE = new RegExp(
  [
    'company-drafted',
    'statement of (?:practice|terms)',
    '\\bcounsel\\b',
    '\\b(?:lawyers?|solicitors?)\\b',
    '\\battorneys?\\b(?! General)',
    '\\b(?:legal|formal) review\\b',
    '\\breview is (?:recommended|advised|needed)',
    '\\bbefore relying on\\b',
    '\\bunreviewed\\b|\\b(?:not|never)(?: yet)?(?: been)? reviewed\\b',
    '\\b(?:page|policy|policies|document|terms) (?:is|are) (?:only |still )?(?:a |an )?(?:draft|template|placeholder)',
  ].join('|'),
  'i',
);

// Read as words, so a line split by tags is found, and raw, so a line inside a tag is.
const unfinished = (html: string): string =>
  (UNFINISHED_PAGE.exec(words(html)) ?? UNFINISHED_PAGE.exec(html))?.[0] ?? 'nothing';

describe('no public page says our own words are unfinished or not reviewed (LEGAL-NOTE-BE)', () => {
  it.each(Object.keys(PAGES))('%s', (page) => {
    expect(words(PAGES[page]).length).toBeGreaterThan(40);
    expect(unfinished(PAGES[page])).toBe('nothing');
  });

  it.each([
    '<p>Counsel <em>review</em> is <b>recommended</b>.</p>',
    '<meta name="description" content="A company-drafted statement of practice." />',
    '<p title="Ask a lawyer first">Privacy</p>',
  ])('the search finds, in the page source: %s', (html) => {
    expect(unfinished(html)).not.toBe('nothing');
  });

  it.each([
    'It is a company-drafted statement of practice.',
    'Before launch, counsel review is recommended.',
    'Ask a lawyer before relying on it.',
    'This policy has not been reviewed.',
    'These terms are a draft.',
  ])('the search finds: %s', (line) => {
    expect(line).toMatch(UNFINISHED_PAGE);
  });

  it('the advice lines stay', () => {
    expect(words(PAGES['policy: terms'])).toContain(
      'is not a substitute for professional medical, mental-health, legal or financial advice.',
    );
    expect(words(PAGES['help: support'])).toContain('Tax, legal, or accounting advice,');
  });
});

describe('what the policy pages show where the note stood (LEGAL-NOTE-BE)', () => {
  it.each<[(typeof TRUST)[number], string]>([
    [
      'privacy',
      'It describes the app as it works today; features that are switched on only for some accounts are marked “if enabled”.',
    ],
    [
      'consumer-health',
      'TGP is a personal-training service: it does not diagnose or treat any condition.',
    ],
  ])('%s: the intro ends with the sentence that came before the note', (page, last) => {
    const html = renderTrustPage(page);
    const intro = html.split('<p class="intro">')[1].split('</p>')[0];
    expect(intro.endsWith(last)).toBe(true);
  });

  it.each(['privacy', 'consumer-health', 'terms'] as const)(
    '%s: no footnote, and the footer follows the last section with nothing between',
    (page) => {
      const html = renderTrustPage(page);
      expect(html).not.toContain('<p class="footnote">');
      expect(html).toContain('  </section>\n  <footer class="brand-footer">');
    },
  );

  it.each<[(typeof TRUST)[number], string]>([
    [
      'security',
      'We list certifications only when we hold them. The absence of a certification on this page means we have not obtained it.',
    ],
    [
      'status',
      'A live status feed will replace the static narrative on this page when third-party monitoring is wired in. The URL stays the same.',
    ],
  ])('%s: its own footnote stays word for word', (page, footnote) => {
    expect(renderTrustPage(page)).toContain(
      `  </section>\n  <p class="footnote">${footnote}</p>\n  <footer class="brand-footer">`,
    );
  });

  it('the Last reviewed date moved with the change', () => {
    expect(POLICY_LAST_REVIEWED >= '2026-12-22').toBe(true);
  });
});
