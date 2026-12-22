// PRIVACY-WORDS-BE (owner, 2026-12-22): the Privacy Policy, the Consumer Health
// Data page and the delete-account help page say what the app does today. One
// block per row of the owner's list, read on the text a visitor sees.
import { BloodworkModule } from '../src/bloodwork/bloodwork.module';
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
const POLICIES = ['privacy', 'consumer-health'] as const;
type Policy = (typeof POLICIES)[number];

const ENTITIES: Record<string, string> = {
  '&quot;': '"',
  '&#39;': "'",
  '&lt;': '<',
  '&gt;': '>',
  '&amp;': '&',
};
const visible = (html: string): string =>
  html
    .slice(html.indexOf('<body>'))
    .split(/<[^>]*>/)
    .join(' ')
    .replace(/&(?:quot|#39|lt|gt|amp);/g, (m) => ENTITIES[m] ?? m)
    .replace(/\s+/g, ' ');

/** The list items and paragraphs of one section, as the reader sees them. */
function lines(page: Policy, heading: string): string[] {
  const html = renderTrustPage(page);
  const start = html.indexOf(`<h2>${heading}</h2>`);
  expect(start).toBeGreaterThan(0);
  const body = html.slice(start, html.indexOf('</section>', start));
  return [...body.matchAll(/<(li|p)>([\s\S]*?)<\/\1>/g)].map((m) =>
    visible(`<body>${m[2]}`).trim(),
  );
}
const starting = (list: string[], start: string): string[] =>
  list.filter((l) => l.startsWith(start));
const COLLECT: Record<Policy, string> = {
  privacy: 'What we collect',
  'consumer-health': 'Categories we collect and why',
};

describe('row 1: meal photos', () => {
  it('/privacy "What we collect" says it once, right after the coaching logs', () => {
    const list = lines('privacy', COLLECT.privacy);
    const at = list.indexOf(
      'Meal photos — a photo you choose to keep with a food entry. You and your coach can see it.',
    );
    expect(list[at - 1]).toMatch(/^Coaching logs — /);
    expect(starting(list, 'Meal photos')).toHaveLength(1);
  });

  it('/consumer-health-privacy names them with the food logs', () => {
    expect(
      starting(lines('consumer-health', COLLECT['consumer-health']), 'Lifestyle and nutrition'),
    ).toEqual([
      'Lifestyle and nutrition — activity level, sleep, way of eating, foods you avoid, meals per day, food, macro, water and fasting logs, and meal photos: a photo you choose to keep with a food entry. Used to coach your nutrition and habits.',
    ]);
  });
});

describe('row 2: blood test results', () => {
  // The lab routes are off (test/bloodwork-api-off.spec.ts), so nobody can send us one.
  // The day the module gets a controller, both pages must list them first.
  it.each(POLICIES)('%s lists them only when the server takes them', (page) => {
    const taken = (Reflect.getMetadata('controllers', BloodworkModule) ?? []).length > 0;
    expect(
      /blood[- ]?(?:test|work)|lab (?:result|panel|test)/i.test(visible(renderTrustPage(page))),
    ).toBe(taken);
  });
});

describe('row 3: the in-app support chat is off', () => {
  it('/privacy "Support" is the emails people send us', () => {
    expect(starting(lines('privacy', COLLECT.privacy), 'Support')).toEqual([
      'Support — emails you send us.',
    ]);
  });

  it.each(TRUST)('%s names neither the chat nor its company', (page) => {
    expect(visible(renderTrustPage(page))).not.toMatch(/crisp|support chat/i);
  });
});

describe('row 4: one-to-one chats and voice notes are on for everyone', () => {
  it('/privacy "What we collect" and the storage line name them with no condition', () => {
    expect(starting(lines('privacy', COLLECT.privacy), 'Messages and community content')).toEqual([
      'Messages and community content — messages with your coach; posts, comments and reactions in the community spaces your coach runs, your space memberships and when you joined them; direct messages and voice notes; and reports and blocks you make.',
    ]);
    expect(starting(lines('privacy', 'Service providers'), 'Supabase')).toEqual([
      'Supabase — sign-in, database and file storage (for example voice notes).',
    ]);
  });

  it('/consumer-health-privacy counts health words written or said there', () => {
    expect(
      starting(
        lines('consumer-health', COLLECT['consumer-health']),
        'Health information in your words',
      ),
    ).toEqual([
      'Health information in your words — anything health-related you write to your coach, in a community space or to Roman, or put in a direct message or voice note. Used to deliver the conversation you started.',
    ]);
  });

  it('"if enabled" is left on the milestone messages only', () => {
    const marked = TRUST.flatMap((page) =>
      visible(renderTrustPage(page))
        .split(/(?<=[.:;]) /)
        .filter((s) => /if enabled/.test(s)),
    );
    expect(marked).toHaveLength(3); // the intro that explains the mark, "Roman and AI", "Service providers"
    expect(marked.filter((s) => !/are marked “if enabled”|Perplexity/.test(s))).toEqual([]);
  });
});

describe('row 5: the score that helps a coach see who may need a check-in', () => {
  it('/privacy says it with the logs it comes from', () => {
    expect(starting(lines('privacy', COLLECT.privacy), 'Coaching logs')[0]).toMatch(
      / From these and from how you use the app we also work out a score that helps your coach see who may need a check-in\.$/,
    );
  });

  it('/consumer-health-privacy says it with the derived information, and where it comes from', () => {
    expect(
      starting(lines('consumer-health', COLLECT['consumer-health']), 'Derived information')[0],
    ).toContain(
      ' It also includes a score that helps your coach see who may need a check-in. Used to coach you.',
    );
    expect(lines('consumer-health', 'Where it comes from')).toContain(
      'Our systems and Roman — the targets, plans, trends, score and replies we calculate or generate from your data.',
    );
  });
});

it('plan renewal offers: only after a yes, with the way to turn them off', () => {
  const said = visible(renderTrustPage('privacy')).match(/[^.]*renewal offers[^.]*\./g);
  expect(said).toEqual([
    ' TGP Fitness sends you plan renewal offers only if you said yes to them, and you can turn them off in Settings.',
  ]);
});

it('row 8: the delete-account page does not speak of uploaded blood test files', () => {
  const text = visible(renderHelpPage('delete-account'));
  expect(text).toContain(
    'Health and activity data synced from Apple Health or connected devices, and bloodwork you entered Your conversations with Roman',
  );
  expect(text).not.toContain('uploaded files');
});

describe('row 9: the download leaves out picture and recording files', () => {
  const SENT = ' The download leaves out picture and recording files; we send those on request.';
  it.each<[Policy, string, string]>([
    [
      'privacy',
      'Your rights and choices',
      'See and download your data — in the app (Trust & Privacy, then Request data export) or by email.',
    ],
    ['consumer-health', 'How to make a request', 'Email support@'],
  ])('%s says so where it offers the download', (page, heading, start) => {
    const [line] = starting(lines(page, heading), start);
    expect(line).toMatch(/then Request data export\)/);
    expect(line.endsWith(SENT)).toBe(true);
  });
});

describe('row 11: the companies the app loads pictures from', () => {
  const PICTURES =
    'Unsplash, Open Food Facts and GitHub — food and exercise pictures. The app loads these pictures from them directly, so they receive your device’s IP address and device type and which picture was asked for, with no name or account details.';
  it.each<[Policy, string]>([
    ['privacy', 'Service providers'],
    ['consumer-health', 'Categories we share'],
  ])('%s says who they are and what each receives, once', (page, heading) => {
    expect(lines(page, heading).filter((l) => l === PICTURES)).toHaveLength(1);
    expect(visible(renderTrustPage(page)).split(PICTURES)).toHaveLength(2);
  });

  it('the food search lines speak of our servers only, and name the food code', () => {
    expect(starting(lines('privacy', 'Service providers'), 'USDA')).toEqual([
      'USDA FoodData Central and Open Food Facts — food search. Our servers send them only the words you search for and the code of a food you pick, never your name, account or health data. Search results are cached for 24 hours.',
    ]);
    expect(starting(lines('consumer-health', 'Who we do not share with'), 'Food search')).toEqual([
      'Food search providers (USDA FoodData Central and Open Food Facts) receive from our servers only the words you search for and the code of a food you pick, never your identity or health data.',
    ]);
  });

  it.each(TRUST)('%s names no exercise video company: nothing asks one', (page) => {
    expect(visible(renderTrustPage(page))).not.toMatch(/ymove|musclewiki|exercisedb|rapidapi/i);
  });
});

describe('the two pages list the same kinds of health data', () => {
  const KINDS: Record<string, RegExp> = {
    'readiness answers':
      /heart condition, chest pain, dizziness, bone or joint problems, medication, pregnancy/,
    injuries: /injuries/,
    'date of birth, height, weight and goal weight':
      /date of birth, height, weight(?:,| and) goal weight/,
    'activity level, sleep and foods avoided': /activity level, sleep.*foods you avoid/,
    'food, macros, water and fasting': /food.* macros?, water(?:,| and) fasting/,
    'meal photos': /meal photos/i,
    workouts: /sets, reps, load(?:,| and) duration/,
    'check-ins': /mood, energy, sleep and notes/,
    'connected activity':
      /steps, active energy, heart rate, resting heart rate, heart-rate variability, VO2 max, workouts/,
    'connected body readings':
      /weight, body fat, blood pressure, sleep, blood-oxygen saturation, respiratory rate and body temperature/,
    'direct messages and voice notes': /direct messages? (?:and|or) voice notes?/,
    'notes Roman keeps':
      /short notes Roman keeps about your training, preferences and circumstances/,
    'targets and plan': /calorie and macro targets(?:,| and) the (?:training )?plan/,
    'the check-in score': /a score that helps your coach see who may need a check-in/,
    'blood test results': /blood[- ]?(?:test|work)/i,
  };
  it('each kind is on both or on neither', () => {
    const on = (page: Policy) => {
      const text = lines(page, COLLECT[page]).join(' ');
      return Object.keys(KINDS).filter((k) => KINDS[k].test(text));
    };
    expect(on('privacy')).toEqual(on('consumer-health'));
    expect(on('privacy')).toEqual(Object.keys(KINDS).filter((k) => k !== 'blood test results'));
  });
});

describe('the page shell (from the reviews of b#1335)', () => {
  it.each([
    ...TRUST.map((p): [string, string] => [`policy: ${p}`, renderTrustPage(p)]),
    ...HELP.map((p): [string, string] => [`help: ${p}`, renderHelpPage(p)]),
  ])('%s: the company name at the top opens /help', (_, html) => {
    expect(html).toContain('<a class="wordmark" href="/help">The Growth Project</a>');
    expect(html).not.toContain('href="/"');
  });

  it('the Status page says its date is above', () => {
    expect(visible(renderTrustPage('status'))).toContain(
      'As of the date above, the service is operating normally.',
    );
  });
});
