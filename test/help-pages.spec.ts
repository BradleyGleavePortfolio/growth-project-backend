import { PublicPagesController } from '../src/public-pages/public-pages.controller';
import {
  renderHelpPage,
  HELP_LAST_REVIEWED,
  SUPPORT_EMAIL,
  type HelpPage,
} from '../src/public-pages/help-pages.html';
import { contrastOnPaper } from './_fixtures/css-contrast';

function makeRes() {
  const headers: Record<string, string> = {};
  let statusCode = 200;
  let body: string | undefined;
  return {
    status(code: number) {
      statusCode = code;
      return this;
    },
    setHeader(k: string, v: string) {
      headers[k] = v;
    },
    send(payload: string) {
      body = payload;
      return this;
    },
    get headers() {
      return headers;
    },
    get statusCode() {
      return statusCode;
    },
    get body() {
      return body;
    },
  } as any;
}

const ALL_PAGES: ReadonlyArray<HelpPage> = [
  'index',
  'setup',
  'first-client',
  'tour',
  'faq',
  'support',
  'contact',
  'delete-account',
];

const ROUTE_HANDLERS: ReadonlyArray<{
  page: HelpPage;
  method: keyof PublicPagesController;
  expectInBody: string;
}> = [
  { page: 'index', method: 'helpIndex' as any, expectInBody: 'Help' },
  { page: 'setup', method: 'helpSetup' as any, expectInBody: 'Coach setup checklist' },
  {
    page: 'first-client',
    method: 'helpFirstClient' as any,
    expectInBody: 'Invite your first client',
  },
  { page: 'tour', method: 'helpTour' as any, expectInBody: 'Coach app tour' },
  { page: 'faq', method: 'helpFaq' as any, expectInBody: 'Frequently asked questions' },
  { page: 'support', method: 'helpSupport' as any, expectInBody: 'What support covers' },
  { page: 'contact', method: 'helpContact' as any, expectInBody: 'Contact support' },
];

describe('PublicPagesController help pages', () => {
  const controller = new PublicPagesController();

  it.each(ROUTE_HANDLERS)('serves /help/$page as a 200 HTML page', ({ method, expectInBody }) => {
    const res = makeRes();
    (controller as any)[method](res);
    expect(res.statusCode).toBe(200);
    expect(res.headers['Content-Type']).toMatch(/text\/html/);
    expect(res.body).toContain(expectInBody);
  });

  it('sets a sensible Cache-Control on every help page', () => {
    for (const { method } of ROUTE_HANDLERS) {
      const res = makeRes();
      (controller as any)[method](res);
      expect(res.headers['Cache-Control']).toBe('public, max-age=300');
    }
  });

  it('emits a last-reviewed date in ISO-8601 (YYYY-MM-DD) form', () => {
    expect(HELP_LAST_REVIEWED).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('reuses the operator-confirmed support email from trust-pages', () => {
    // Help and trust pages must agree on the single mailbox so a future
    // operator change happens in one place.
    expect(SUPPORT_EMAIL).toBe('support@thegrowthproject.site');
  });

  it('renders the support address only on the contact page intro and the shared footer', () => {
    // Setup, first-client, tour, faq, and support pages route coaches to
    // the contact page rather than naming the mailbox in body copy. The
    // shared footer at the bottom of every page is the one place outside
    // the contact page where the address appears.
    for (const slug of ALL_PAGES) {
      const html = renderHelpPage(slug);
      const occurrences = html.split(SUPPORT_EMAIL).length - 1;
      if (slug === 'contact') {
        // Contact: intro + footer (display) + footer (mailto href).
        expect(occurrences).toBeGreaterThanOrEqual(2);
      } else if (slug === 'delete-account') {
        // The email deletion route uses the one support address (owner
        // rule): its instruction + its mailto button + the footer pair.
        expect(occurrences).toBe(5);
      } else {
        // Other pages: footer display + footer mailto href = 2.
        expect(occurrences).toBe(2);
      }
    }
  });

  it('includes a navigation header linking every help page from each page', () => {
    for (const slug of ALL_PAGES) {
      const html = renderHelpPage(slug);
      expect(html).toContain('href="/help"');
      expect(html).toContain('href="/help/setup"');
      expect(html).toContain('href="/help/first-client"');
      expect(html).toContain('href="/help/tour"');
      expect(html).toContain('href="/help/faq"');
      expect(html).toContain('href="/help/support"');
      expect(html).toContain('href="/help/contact"');
    }
  });

  it('does not contain placeholders, TODOs, or "coming soon" copy', () => {
    for (const slug of ALL_PAGES) {
      const html = renderHelpPage(slug);
      expect(html).not.toMatch(/TODO/);
      expect(html).not.toMatch(/FIXME/);
      expect(html).not.toMatch(/coming soon/i);
      expect(html).not.toMatch(/lorem ipsum/i);
      expect(html).not.toMatch(/placeholder/i);
      // Unresolved tokens like ${SUPPORT_EMAIL} must not leak through.
      expect(html).not.toMatch(/\$\{[A-Z_]+\}/);
    }
  });

  it('does not contain emoji', () => {
    // Quiet-luxury enterprise tone: no emoji on any help page. The regex
    // covers the common Unicode emoji ranges (pictographs, symbols,
    // dingbats, regional indicators).
    const emojiPattern =
      /[\u{1F300}-\u{1FAFF}\u{1F600}-\u{1F64F}\u{1F900}-\u{1F9FF}\u{2600}-\u{27BF}]/u;
    for (const slug of ALL_PAGES) {
      const html = renderHelpPage(slug);
      expect(html).not.toMatch(emojiPattern);
    }
  });

  it('avoids AI fingerprints / boilerplate hedging in help copy', () => {
    for (const slug of ALL_PAGES) {
      const html = renderHelpPage(slug);
      expect(html).not.toMatch(/as an AI/i);
      expect(html).not.toMatch(/As a language model/i);
      expect(html).not.toMatch(/I cannot provide/i);
    }
  });

  it('escapes the support email correctly into both display text and mailto on every page', () => {
    for (const slug of ALL_PAGES) {
      const html = renderHelpPage(slug);
      expect(html).toContain(`mailto:${SUPPORT_EMAIL}`);
      expect(html).toContain(SUPPORT_EMAIL);
    }
  });

  it('contact page exposes the structured intake schema fields', () => {
    const html = renderHelpPage('contact');
    // The intake schema is the contract for any future contact form
    // built against this inbox; the field names must round-trip.
    for (const field of [
      'account_email',
      'category',
      'subject',
      'body',
      'client_email',
      'attachments',
      'console_url',
      'user_agent',
      'ts_iso',
    ]) {
      expect(html).toContain(field);
    }
    // And the canonical category enum.
    for (const value of [
      'outage',
      'billing',
      'client_signup',
      'data',
      'security',
      'account_merge',
      'other',
    ]) {
      expect(html).toContain(value);
    }
  });

  it('support page links to the public status page so coaches self-route outage reports', () => {
    const html = renderHelpPage('support');
    expect(html).toContain('https://app.trygrowthproject.com/status');
  });

  it('setup and first-client pages reference the canonical invite URL', () => {
    const setup = renderHelpPage('setup');
    expect(setup).toContain('https://app.trygrowthproject.com/join');
    const firstClient = renderHelpPage('first-client');
    expect(firstClient).toContain('https://app.trygrowthproject.com/join');
  });

  it.each<HelpPage>(['index', 'setup', 'first-client', 'tour', 'faq'])(
    '%s describes mobile coaching without a web console or subscription gate',
    (page) => {
      const html = renderHelpPage(page);
      expect(html).toContain('mobile app');
      expect(html).not.toMatch(/coach console|console\.thegrowthproject\.app/i);
      expect(html).not.toMatch(
        /start your subscription|Billing reads Active|billing status reads Active/i,
      );
      expect(html).not.toMatch(/message sends are blocked|seven-day grace window/i);
      expect(html).not.toMatch(/\b(?:I|my|we|our)\b/i);
    },
  );

  it('setup points to the current coach setup and Settings entries', () => {
    const html = renderHelpPage('setup');
    for (const step of [
      'Get paid',
      'Payouts (Stripe Connect)',
      'Packages',
      'Invite Codes',
      'Programs',
      'Availability',
      'Appointment Types',
    ]) {
      expect(html).toContain(step);
    }
    expect(html).toContain('Ordinary coach tools do not require a coach subscription.');
    expect(html).toContain('recurring');
    expect(html).not.toMatch(/account has not been promoted|Rotate button/i);
  });

  it('first-client explains the real landing page and post-install invite fallback', () => {
    const html = renderHelpPage('first-client');
    expect(html).toContain('coach name');
    expect(html).toContain('open the invite link again');
    expect(html).toContain('enter the code');
    expect(html).not.toMatch(
      /shows your photo|your bio|preserved through the install|delete their account/i,
    );
  });

  it('tour uses the current coach tabs instead of fictional console screens', () => {
    const html = renderHelpPage('tour');
    for (const tab of ['Overview', 'Clients', 'Programs', 'Messages', 'Settings']) {
      expect(html).toContain(tab);
    }
    expect(html).not.toMatch(/draft.*any device|Sending is instant|Rotate/i);
  });

  it('faq answers current coach setup, invitation, messaging and payout questions', () => {
    const html = renderHelpPage('faq');
    expect(html).toContain('Why does an account say Client instead of Coach');
    expect(html).toContain('Can an invite code expire');
    expect(html).toContain('Are messages real-time');
    expect(html).toContain('Is a coach subscription required');
    expect(html).toContain('Where are earnings and payouts');
    expect(html).not.toMatch(
      /promotion to coach is manual|merge the accounts|delete their account.*sign up again/i,
    );
  });

  it('faq says coach tools are in the mobile app, never that coaching is web-only', () => {
    const html = renderHelpPage('faq');
    expect(html).toContain('Is there a coach app?');
    expect(html).toContain(
      'Coach tools are available in The Growth Project mobile app. Sign in with a coach account ' +
        'to manage clients, messages, training programs, coaching packages and availability.',
    );
    expect(html).not.toMatch(/web-only/i);
  });

  // PUBLIC-WEB (op164): the delete-account page lists what is deleted with
  // the same words as the app's delete screen, so the two never disagree.
  it('delete-account page mirrors the app row for coach media', () => {
    const html = renderHelpPage('delete-account');
    expect(html).toContain(
      'Coach media, notes and briefs, if you coach, except lessons and paid content your clients keep',
    );
    expect(html).not.toContain('except the video or file of each lesson your clients keep');
  });

  // PUBLIC-WEB (op164): every link on a help page is at least 44 px tall
  // (header wordmark, tab links, section links, footer), and tab links are
  // at least 44 px wide.
  it('every help-page link is a 44 px target', () => {
    const html = renderHelpPage('index');
    const rule = (sel: string) => {
      const start = html.indexOf('\n  ' + sel + ' {');
      expect(start).toBeGreaterThan(-1);
      return html.slice(start, html.indexOf('}', start));
    };
    const selectors = [
      'header.brand .wordmark',
      'nav.help-nav .nav-link',
      'section p.links a',
      'footer.brand-footer a',
    ];
    for (const sel of selectors) {
      expect(rule(sel)).toContain('min-height: 44px');
    }
    expect(rule('nav.help-nav .nav-link')).toContain('min-width: 44px');
  });

  // FIX-1126-R1 (LS1126-B1, C2): on a phone the contact table becomes one
  // labelled block per field, long URLs wrap instead of widening the page, and
  // tab labels sit 8 px inside their targets with the row pulled out to the edge.
  // test/help-pages.geometry.spec.ts checks the real layout in a browser.
  it('contact table stacks on a phone; long words wrap; tab row lines up', () => {
    const html = renderHelpPage('contact');
    expect(html).toContain('@media (max-width: 600px)');
    expect(html).toContain('table.intake td[data-label]::before { content: attr(data-label);');
    for (const label of ['Type', 'Required', 'Notes']) {
      expect(html).toContain(`<td role="cell" data-label="${label}">`);
    }
    // The page breaks a long address anywhere, so large text never scrolls sideways (LO-1340 C6);
    // break-word, not anywhere, in the contact table: its words stay whole (FIX-1126-R2 B1).
    expect(html).toMatch(/\n {2}body \{[^}]*overflow-wrap: anywhere;/);
    expect(html).toMatch(/\n {2}table\.intake \{[^}]*overflow-wrap: break-word;/);
    expect(html.split('overflow-wrap: anywhere')).toHaveLength(2);
    expect(html).toMatch(/\n {2}nav\.help-nav \{[^}]*margin: 0 -8px;/);
    expect(html).toMatch(/\n {2}nav\.help-nav \.nav-link \{[^}]*padding: 0 8px;/);
  });

  // FIX-1126-R2 (Sol B1): the 12 px phone labels meet WCAG AA 4.5:1 on the page paper.
  it('contact phone labels Type / Required / Notes meet AA contrast', () => {
    const html = renderHelpPage('contact');
    const label = /table\.intake td\[data-label\]::before \{[^}]*color: (#[0-9A-F]{6});/.exec(
      html,
    )?.[1];
    expect(label).toBe('#2C2C2C'); // owner 10-23: help body text #2C2C2C
    const lum = (hex: string) => {
      const [r, g, b] = [1, 3, 5].map((i) => {
        const c = parseInt(hex.slice(i, i + 2), 16) / 255;
        return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (lum('#FBF8F3') + 0.05) / (lum(label as string) + 0.05);
    expect(ratio).toBeGreaterThanOrEqual(4.5);
  });
});

// MUTED-TEXT (owner #166-9 op 1, then #168-13 #2C2C2C): the small grey text meets WCAG AA 4.5:1 on the page paper.
describe('help pages small grey text contrast', () => {
  it('nav links, reviewed date, footnote and footer meet AA contrast', () => {
    const ratios = contrastOnPaper(renderHelpPage('index'), [
      'nav.help-nav .nav-link',
      'p.reviewed',
      'p.footnote',
      'footer.brand-footer',
      'footer.brand-footer a',
    ]);
    for (const [sel, ratio] of Object.entries(ratios)) {
      expect([sel, ratio, ratio >= 4.5]).toEqual([sel, ratio, true]);
    }
  });
});
