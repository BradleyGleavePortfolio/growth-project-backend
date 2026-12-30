// PUBLIC-WORDS-BE: the help, status, security, privacy and terms pages promise only
// what is true today. Read on the text a visitor sees.
import { readdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { renderHelpPage, type HelpPage } from '../src/public-pages/help-pages.html';
import { renderTrustPage, type TrustPage } from '../src/public-pages/trust-pages.html';

const TRUST: TrustPage[] = ['privacy', 'consumer-health', 'terms', 'security', 'status'];
const HELP: HelpPage[] = [
  'index',
  'setup',
  'first-client',
  'tour',
  'faq',
  'support',
  'contact',
  'delete-account',
];
const ENTITIES: Record<string, string> = { quot: '"', '#39': "'", lt: '<', gt: '>', amp: '&' };
const visible = (html: string): string =>
  html
    .slice(html.indexOf('<body>'))
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(quot|#39|lt|gt|amp);/g, (_, name: string) => ENTITIES[name])
    .replace(/\s+/g, ' ');
const trust = (page: TrustPage) => visible(renderTrustPage(page));
const help = (page: HelpPage) => visible(renderHelpPage(page));
const ALL: [string, string][] = [
  ...TRUST.map((p): [string, string] => [p, trust(p)]),
  ...HELP.map((p): [string, string] => [`help/${p}`, help(p)]),
];
const doc = (file: string) =>
  readFileSync(join(__dirname, '..', 'docs', 'help', file), 'utf8').replace(/\s+/g, ' ');

const ANSWER = 'We answer on business days, usually within two.';
const EMERGENCY = 'The app is not for emergencies: call 911.';

describe('one answer time, one a single person can keep', () => {
  it.each<[string, string]>([
    ['privacy', trust('privacy')],
    ['security', trust('security')],
    ['status', trust('status')],
    ['help/support', help('support')],
    ['help/contact', help('contact')],
  ])('%s says it', (_, text) => {
    expect(text).toContain(ANSWER);
  });

  it.each(ALL)('%s: no other answer time, no team on call', (_, text) => {
    const rest = text.split(ANSWER).join('');
    expect(rest).not.toMatch(/business days?/i);
    expect(rest).not.toMatch(/same[- ]day|\bSLAs?\b|response targets/i);
    expect(rest).not.toMatch(/on-call engineer|operator on call|support team/i);
  });

  it('support and status say the app is not for emergencies', () => {
    expect(help('support')).toContain(`${ANSWER} ${EMERGENCY}`);
    expect(trust('status')).toContain(`${ANSWER} ${EMERGENCY}`);
  });

  it('the days a law sets for a request stay as they are', () => {
    expect(trust('privacy')).toContain('we respond within 30 days');
    expect(trust('consumer-health')).toContain('within 45 days of receiving your request');
    expect(help('delete-account')).toContain('we reply within 30 days of receiving your request');
  });
});

describe('the status page is written by hand', () => {
  it('says so, and sends nobody there before they write', () => {
    expect(trust('status')).toContain(
      'As of the date above, the service is operating normally. This page is written by hand and does not change during an outage. If something does not work, write to us.',
    );
    expect(help('support')).toContain(
      'You do not need to check https://app.trygrowthproject.com/status first: that page is written by hand and does not change during an outage.',
    );
    expect(help('support')).not.toMatch(/status page is (?:green|updated)/i);
  });

  it('promises no feed for later and no minutes or hours nobody measures', () => {
    expect(trust('status')).not.toMatch(/status feed|wired in|five minutes|48 hours/i);
    expect(trust('status')).toContain(
      'We aim to do planned maintenance at quiet times and to keep any break short. If we expect a longer one, we tell coaches by email first.',
    );
  });
});

describe('companies: nothing about contracts nobody has seen', () => {
  it('/privacy says of the whole list only what holds for every company on it', () => {
    expect(trust('privacy')).toContain(
      'Each receives only what it needs for its job. We do not sell data to them, and we do not give them your data for advertising.',
    );
    expect(trust('privacy')).not.toContain('processes it on our behalf');
  });

  it.each<[string, string]>([
    ['privacy', trust('privacy')],
    ['consumer-health', trust('consumer-health')],
    ['help/delete-account', help('delete-account')],
  ])('%s: a contract comes before de-identified data is ever shared', (_, text) => {
    expect(text).toContain(
      'never to try to re-identify it. If TGP ever shares it, TGP first requires by contract that whoever receives it does the same.',
    );
    expect(text).not.toMatch(/requires by contract anyone/);
  });
});

describe('what the error reports and the analytics hold', () => {
  it('/consumer-health-privacy says it of each company', () => {
    expect(trust('consumer-health')).toContain(
      'Sentry (error monitoring) receives error reports, and the text of an error can hold a health detail; PostHog (product analytics) receives what you do in the app, for example that you logged a meal, finished a workout or reached a milestone, but not what you ate, your body measurements or what you wrote;',
    );
  });

  it('no analytics event of the server carries a measure, a food or words', () => {
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) return files(path);
        return /(?<!\.spec)\.ts$/.test(name) ? [path] : [];
      });
    const events = files(join(__dirname, '..', 'src')).flatMap((path) =>
      [...readFileSync(path, 'utf8').matchAll(/analytics\??\.capture\(\s*[\s\S]*?\n?\s*\);/g)].map(
        (m) => m[0],
      ),
    );
    expect(events.length).toBeGreaterThan(20);
    const key =
      /\b(?:weight\w*|calories|protein\w*|carbs\w*|fat\w*|body_fat|mood|sleep\w*|food\w*|body|text|content|notes?|caption|answers|query|term):/;
    expect(events.filter((e) => key.test(e))).toEqual([]);
  });
});

describe('/security says what is done', () => {
  const text = trust('security');
  it.each([
    'Sign-in tokens expire and are renewed, and sensitive endpoints enforce per-route rate limits.',
    'Production access is limited to the operator. Admin and platform-owner endpoints are gated',
    'Server errors (5xx) are sent to Sentry; 4xx responses are deliberately not sent',
    'we will tell the people affected as soon as we can, and always within the time the law sets.',
  ])('%s', (sentence) => {
    expect(text).toContain(sentence);
  });

  it('no longer promises more', () => {
    expect(text).not.toMatch(/conservative|least-privilege|escalated|72 hours/i);
  });
});

describe('docs/help says the same as the help pages', () => {
  it('the answer time and the status page', () => {
    expect(doc('support-boundaries.md')).toContain(`${ANSWER} ${EMERGENCY}`);
    expect(doc('contact-support.md')).toContain(ANSWER);
    for (const file of ['support-boundaries.md', 'contact-support.md', 'support-config.md'])
      expect(doc(file)).not.toMatch(/on-call engineer|same[- ](?:business )?day|\bSLAs?\b/i);
  });
});
