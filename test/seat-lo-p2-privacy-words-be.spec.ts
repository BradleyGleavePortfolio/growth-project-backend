jest.mock('../src/public-pages/trust-pages.html', () => jest.requireActual('./seat-lo-p2-pages'));
// PRIVACY-WORDS-BE (owner, 2026-12-22): the Privacy Policy, the Consumer Health
// Data page and the delete-account help page say what the app does today. One
// block per row of the owner's list, read on the text a visitor sees.
import { readFileSync } from 'fs';
import { join } from 'path';
import { BloodworkModule } from '../src/bloodwork/bloodwork.module';
import { renderHelpPage, type HelpPage } from '../src/public-pages/help-pages.html';
import {
  POLICY_LAST_REVIEWED,
  renderTrustPage,
  type TrustPage,
} from '../src/public-pages/trust-pages.html';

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
function lines(page: TrustPage, heading: string): string[] {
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
      'Meal photos — a photo you choose to keep with a food entry. You and your coach can see it. No AI looks at it.',
    );
    expect(list[at - 1]).toMatch(/^Coaching logs — /);
    expect(starting(list, 'Meal photos')).toHaveLength(1);
  });

  it('/consumer-health-privacy names them with the food logs', () => {
    expect(
      starting(lines('consumer-health', COLLECT['consumer-health']), 'Lifestyle and nutrition'),
    ).toEqual([
      'Lifestyle and nutrition — activity level, sleep, way of eating, foods you avoid, meals per day, food, macro, water and fasting logs, and meal photos: a photo you choose to keep with a food entry. No AI looks at it. Used to coach your nutrition and habits.',
    ]);
  });
});

// CHAT-PHOTO-ERASE-BE (#203-D117 op 1): a coach and a client send each other photos.
describe('photos in the coaching chat', () => {
  it('/privacy "What we collect" says it once, right after the meal photos', () => {
    const list = lines('privacy', COLLECT.privacy);
    const at = list.indexOf(
      'Photos in your coaching chat — the photos you and your coach send each other. You, your coach and any coach on their team who is assigned to you can see them. No AI looks at them.',
    );
    expect(list[at - 1]).toMatch(/^Meal photos — /);
    expect(starting(list, 'Photos in your coaching chat')).toHaveLength(1);
  });

  it.each<[Policy, string]>([
    ['privacy', 'Who can see your data'],
    ['consumer-health', 'Categories we share'],
  ])('%s: a message you delete goes with its photos', (page, heading) => {
    expect(lines(page, heading).join(' ')).toContain(
      'A message you delete in a coaching chat is removed for both of you, with its photos, and a copy of its words can stay in our records until you ask us to delete it or your account is deleted.',
    );
  });

  it('no AI looks at them: the code of a chat photo calls none', () => {
    const code = readFileSync(join(__dirname, '../src/messaging/chat-photos.ts'), 'utf8');
    expect(code).not.toMatch(/photo-check|openai|anthropic|ai-gateway/i);
  });

  it.each(POLICIES)('%s: the Last reviewed date moved with the change', (page) => {
    expect(POLICY_LAST_REVIEWED >= '2026-12-26').toBe(true);
    expect(visible(renderTrustPage(page))).toContain(`Last reviewed ${POLICY_LAST_REVIEWED}`);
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
      'Health information in your words — anything health-related you write to your coach, in a community space or to Roman, put in a direct message or voice note, or show in a photo you post in Community. Used to deliver the conversation you started.',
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
      / From these, from when your coach last wrote to you and from how you use the app we also work out a score that helps your coach see who may need a check-in\.$/,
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
    'Health and activity data synced from Apple Health or connected devices Your conversations with Roman',
  );
  expect(text).not.toContain('uploaded files');
});

describe('row 9: the download leaves out picture and recording files', () => {
  const SENT =
    ' The download leaves out picture and recording files and some records, such as payments, bookings and space memberships. We send those on request; wait for them before you delete your account. Messages you received in a coaching chat are marked as left out, and direct messages other members sent you are not in it.';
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
    'Unsplash, Open Food Facts and GitHub — food and exercise pictures. The app loads these pictures from them directly, so they receive your device’s IP address and device type and which picture was asked for, with no name or account details. They do not work for us, and they use this under their own privacy policies.';
  it.each<[Policy, string]>([
    ['privacy', 'Pictures your phone loads from other companies'],
    ['consumer-health', 'Categories we share'],
  ])('%s says who they are and what each receives, once', (page, heading) => {
    expect(lines(page, heading).filter((l) => l === PICTURES)).toHaveLength(1);
    expect(visible(renderTrustPage(page)).split(PICTURES)).toHaveLength(2);
  });

  it('the food search lines speak of our servers only, and name the food code', () => {
    expect(starting(lines('privacy', 'Service providers'), 'USDA')).toEqual([
      'USDA FoodData Central and Open Food Facts — food search. Our servers send them only the words you search for and the code of a food you pick, never your name, account or health data. Search results are cached for 24 hours.',
    ]);
    expect(starting(lines('consumer-health', 'Categories we share'), 'Food search')).toEqual([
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

// Fix round 1 (the two reviews of 971b6143): one block per item of the list.
describe('fix round 1', () => {
  it.each<[Policy, string]>([
    ['privacy', 'Who can see your data'],
    ['consumer-health', 'Categories we share'],
  ])('item 1: %s says who hears a voice note and who reads a direct message', (page, heading) => {
    const [line] = starting(lines(page, heading), 'Members of the community spaces');
    expect(line).toContain(
      'the posts, comments, reactions, shared wins, photos, voice notes and group messages you choose to share in those spaces.',
    );
    expect(line).toContain(
      'Messages sent directly to your coach are not group messages. Members of a space, and the coach who runs it, can also hear the voice notes you leave there. A direct message can be read by you and the person you send it to.',
    );
    const text = lines(page, heading).join(' ');
    expect(text).toContain(
      'You can delete your own posts, group messages, photos, voice notes and shared wins, and you can block another member',
    );
    expect(text).toContain(
      'If someone reports a message or a voice note, your coach and the TGP team can read or hear it.',
    );
  });

  it('item 2: /privacy keeps the picture companies apart from the companies that work for us', () => {
    const headings = [...renderTrustPage('privacy').matchAll(/<h2>([^<]*)<\/h2>/g)].map(
      (m) => m[1],
    );
    expect(headings[headings.indexOf('Service providers') + 1]).toBe(
      'Pictures your phone loads from other companies',
    );
    expect(lines('privacy', 'Service providers').join(' ')).not.toMatch(/Unsplash|GitHub/);
  });

  it('item 4: the health page has Open Food Facts under one heading only', () => {
    const under = [...renderTrustPage('consumer-health').matchAll(/<h2>([^<]*)<\/h2>/g)]
      .map((m) => m[1])
      .filter((h) => /Open Food Facts/.test(lines('consumer-health', h).join(' ')));
    expect(under).toEqual(['Categories we share']);
  });

  it('item 5: the deletion lines name photos, and the delete page no bloodwork', () => {
    expect(lines('privacy', 'Deleting your account').join(' ')).toContain(
      'your profile, consultation answers, logs, meal photos, connected health data, Roman conversations, notifications and community memberships are permanently deleted, and the content of your community posts, photos and messages is removed.',
    );
    const text = visible(renderHelpPage('delete-account'));
    expect(text).toContain('workout logs, meal photos, check-ins and habits');
    expect(text).toContain('community posts and photos, comments, direct messages, voice notes');
    expect(text).not.toMatch(/blood[- ]?(?:test|work)/i);
  });

  it.each(HELP)('item 6: help page %s sends nobody to a support chat', (page) => {
    expect(visible(renderHelpPage(page))).not.toMatch(/crisp|support chat|when chat cannot open/i);
  });

  it('item 7: only the community photo check may send a picture to an AI, and no meal photo code calls one', () => {
    const src = (path: string) => readFileSync(join(__dirname, '..', 'src', path), 'utf8');
    for (const path of [
      'log/meal-photo.service.ts',
      'log/meal-photo.module.ts',
      'log/log.service.ts',
    ])
      expect(src(path)).not.toMatch(/photo-check|openai|anthropic|ai-gateway/i);
    expect(src('community/images/community-photo-check.ts')).not.toMatch(/meal/i);
  });

  it('item 9: the health page counts what is said or shown, and says it comes from the person', () => {
    expect(lines('consumer-health', 'What counts as consumer health data')[0]).toContain(
      'food and fitness logs, meal photos, sleep and heart-rate readings, and anything about your health that you choose to write, say or show in a message, post, photo, voice note or Roman conversation.',
    );
    expect(lines('consumer-health', 'Where it comes from')).toContain(
      'You — your consultation answers, logs, check-ins, messages, posts, photos, voice notes and Roman conversations.',
    );
  });

  it('item 10: no page says that only the TGP team sees a coach score: the coach can ask for it too', () => {
    // GET /coach/my-effectiveness answers the coach (src/coach/coach-effectiveness.controller.ts).
    for (const page of TRUST)
      expect(visible(renderTrustPage(page))).not.toMatch(/only the TGP team sees/i);
  });

  it('item 12: the Terms page credits Open Food Facts, with its licences', () => {
    expect(lines('terms', 'Food data')[0]).toBe(
      'Some of the food data and product photos in the app come from Open Food Facts. The data is made available under the Open Database License (ODbL), its individual contents under the Database Contents License (DbCL), and the photos under a Creative Commons Attribution-ShareAlike licence (CC BY-SA).',
    );
    const html = renderTrustPage('terms');
    // The addresses Open Food Facts names on its own terms page (read 2026-12-22).
    for (const href of [
      'https://world.openfoodfacts.org',
      'https://opendatacommons.org/licenses/odbl/1.0/',
      'https://opendatacommons.org/licenses/dbcl/1.0/',
      'https://creativecommons.org/licenses/by-sa/3.0/deed.en',
    ])
      expect(html).toContain(`<a href="${href}">`);
  });

  it('item 13: the vendor record says what each picture company gets', () => {
    const rows = readFileSync(
      join(__dirname, '..', 'docs', 'privacy', 'vendor-deletion-and-backups.md'),
      'utf8',
    ).split('\n');
    const row = (name: string) => rows.filter((l) => l.startsWith(`| ${name}`));
    expect(row('Open Food Facts')).toEqual([expect.stringMatching(/code of a food.*IP address/)]);
    expect(row('Unsplash')).toEqual([expect.stringMatching(/IP address/)]);
    expect(row('GitHub')).toEqual([expect.stringMatching(/IP address/)]);
  });
});
