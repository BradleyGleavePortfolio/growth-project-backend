// ROMAN-BUTLER-BE (#DYN-E128): Roman speaks like a British, elder butler to everyone.
//
//   1. One constant holds the manner, and every prompt that speaks as Roman carries it, once.
//   2. A prompt that writes in the coach's own voice, or only makes data, does not carry it.
//   3. A new prompt has to be put in one of the two lists below, or this test fails.
//   4. Roman's fixed sentences: no contraction outside a quip, no exclamation mark, no guess at a
//      person's gender, American spelling.

import * as fs from 'fs';
import * as path from 'path';
import { WearableMetricBucket } from '@prisma/client';
import { ROMAN_MANNER } from '../../src/roman/voice/roman-manner';
import { buildRomanSystemPrompt } from '../../src/roman/roman.prompts';
import { ROMAN_V2, SURFACE_KEYS } from '../../src/roman/voice/voice-policy.constants';
import {
  buildFallbackNarrative,
  buildHeadCoachSystemPrompt,
  buildSoloCoachSystemPrompt,
} from '../../src/coach/brief/coach-brief.service';
import { ClientInsightPrompt } from '../../src/ai/prompts/client-insight.prompt';
import { MealPlanPrompt } from '../../src/ai/prompts/meal-plan.prompt';
import { WorkoutProgramPrompt } from '../../src/ai/prompts/workout-program.prompt';
import { buildWorkoutBuilderSystemPrompt } from '../../src/ai/gateway/workout-builder/workout-builder-prompt';
import { buildClientHfPrompt } from '../../src/wearables/insights/prompts/client-hf.prompt';
import { buildClientSrPrompt } from '../../src/wearables/insights/prompts/client-sr.prompt';
import { buildCoachHfPrompt } from '../../src/wearables/insights/prompts/coach-hf.prompt';
import { buildCoachSrPrompt } from '../../src/wearables/insights/prompts/coach-sr.prompt';
import { FIRST_WIN_SYSTEM_PROMPT } from '../../src/first-win/first-win.service';
import { CHECK_IN_CANNOT_DRAFT } from '../../src/ai/gateway/private-context.service';
import {
  FIRST_DAY_BODY,
  FIRST_DAY_NO_PLAN_BODY,
  PLAN_DAY_BODIES,
  REMINDER_TITLE,
} from '../../src/engagement/workout-reminder.policy';
import * as dunningCopy from '../../src/checkout/dunning-v2/dunning-v2.copy';
import * as romanConstants from '../../src/roman/roman.constants';
import { ROMAN_REQUIRES_COACH_MESSAGE } from '../../src/roman/roman-requires-coach';
import {
  ROMAN_SSE_FALLBACK_ERROR,
  ROMAN_SSE_REPLY_PENDING_ERROR,
} from '../../src/roman/roman-sse-error';
import {
  ROMAN_CONTEXT_FAILED_MESSAGE,
  ROMAN_CONTEXT_UNAVAILABLE_MESSAGE,
} from '../../src/roman/context/roman-context.errors';
import { makeBriefContext, makeHeadCoachContext } from '../_fixtures/coach-brief-mocks';
import { renderHelpPage } from '../../src/public-pages/help-pages.html';
import { renderTrustPage } from '../../src/public-pages/trust-pages.html';

const SRC = path.join(__dirname, '..', '..', 'src');

const count = (text: string, part: string): number => text.split(part).length - 1;

const V = { quipsInSession: 0, exclamationUsed: false };
const LIBRARY = [
  { id: 'push-up', name: 'Push Up', category: 'strength', muscle: 'chest', thumbnail_url: null },
];
const insightInput = (bucket: WearableMetricBucket) => ({
  samples: [],
  bucket,
  userContext: { firstName: 'Maya', coachFirstName: 'Chris' },
});

/** Every prompt whose words reach a person as Roman's own. */
const SPEAKS_AS_ROMAN: Record<string, () => string> = {
  'src/roman/roman.prompts.ts (client)': () =>
    buildRomanSystemPrompt({ surface: 'client', voice: V, tools: true }),
  'src/roman/roman.prompts.ts (coach)': () =>
    buildRomanSystemPrompt({ surface: 'coach', voice: V }),
  'src/coach/brief/coach-brief.service.ts (coach)': buildSoloCoachSystemPrompt,
  'src/coach/brief/coach-brief.service.ts (head coach)': buildHeadCoachSystemPrompt,
  'src/ai/prompts/client-insight.prompt.ts': () => ClientInsightPrompt.system,
  'src/ai/gateway/workout-builder/workout-builder-prompt.ts': () =>
    buildWorkoutBuilderSystemPrompt({ mode: 'edit', library: LIBRARY, client: null }),
  'src/wearables/insights/prompts/client-hf.prompt.ts': () =>
    buildClientHfPrompt(insightInput(WearableMetricBucket.HEALTH_FITNESS)).system,
  'src/wearables/insights/prompts/client-sr.prompt.ts': () =>
    buildClientSrPrompt(insightInput(WearableMetricBucket.SLEEP_RECOVERY)).system,
  'src/wearables/insights/prompts/coach-hf.prompt.ts': () =>
    buildCoachHfPrompt(insightInput(WearableMetricBucket.HEALTH_FITNESS)).system,
  'src/wearables/insights/prompts/coach-sr.prompt.ts': () =>
    buildCoachSrPrompt(insightInput(WearableMetricBucket.SLEEP_RECOVERY)).system,
  'src/first-win/first-win.service.ts': () => FIRST_WIN_SYSTEM_PROMPT,
};

/** Prompts whose words are not Roman's, and why. */
const NOT_ROMAN: Record<string, string> = {
  'src/ai/prompts/meal-plan.prompt.ts':
    "the coach's plan: its name and notes reach the client as the coach's",
  'src/ai/prompts/workout-program.prompt.ts':
    "the coach's program: its summary becomes the name of each workout, its notes the coach's notes",
  'src/ai/gateway/private-context.service.ts': "messages the coach sends, in the coach's voice",
  'src/ai/coach/coach-ai-execution.controller.ts':
    'a note beside what the coach chose; no screen shows it',
  'src/coach/command-center/churn-intervention.service.ts':
    "the re-engagement message, in the coach's voice",
  'src/community/ai-triage/prompts/inbox-triage.prompt.ts':
    'a sorted inbox, unsigned, switched off',
  'src/diagnostic/ai-roadmap.service.ts':
    'the public self-assessment, not in the app and not Roman',
  'src/roman/memory/roman-notes.writer.ts': 'notes for the machine',
  'src/roman/playbook/playbook-builder.service.ts': 'the playbook, read by the machine',
};

const fileOf = (name: string): string => name.replace(/ \(.*\)$/, '');

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return sourceFiles(full);
    return e.name.endsWith('.ts') && !e.name.endsWith('.spec.ts') ? [full] : [];
  });
}
const SOURCES = sourceFiles(SRC).map((full) => ({
  file: 'src/' + path.relative(SRC, full).split(path.sep).join('/'),
  text: fs.readFileSync(full, 'utf8'),
}));

/** The place where a file writes a system prompt of its own. */
const WRITES_A_SYSTEM_PROMPT =
  /\b(?:system|systemPrompt|SYSTEM|[A-Z_]*SYSTEM_PROMPT)\s*[:=]\s*(?:\[|`|['"][A-Z][a-z])|function \w*SystemPrompt\(/;

describe('the manner: one constant', () => {
  it('says British, a butler of some age, American spelling, no guess at a gender, and safety first', () => {
    expect(ROMAN_MANNER).toContain('British butler of some age');
    expect(ROMAN_MANNER).toMatch(/never cold, never a parody/);
    expect(ROMAN_MANNER).toMatch(/American spelling, dates and units/);
    expect(ROMAN_MANNER).toMatch(/Never say sir, madam or miss/);
    expect(ROMAN_MANNER).toMatch(/Every safety rule you are given comes before this manner\.$/);
    expect(ROMAN_MANNER).not.toContain('!');
  });

  it('is short: it is paid for on every call', () => {
    expect(ROMAN_MANNER.split(/\s+/).length).toBeLessThanOrEqual(80);
  });

  it('is written down once; nobody copies it', () => {
    expect(SOURCES.filter((s) => /butler of some age/i.test(s.text)).map((s) => s.file)).toEqual([
      'src/roman/voice/roman-manner.ts',
    ]);
  });
});

describe('every prompt that speaks as Roman carries it', () => {
  it.each(Object.keys(SPEAKS_AS_ROMAN))('%s', (name) => {
    expect(count(SPEAKS_AS_ROMAN[name](), ROMAN_MANNER)).toBe(1);
  });

  it('the chat says it before anything about one person, and the safety contract after it', () => {
    const p = buildRomanSystemPrompt({
      surface: 'client',
      voice: V,
      clientData: '<client_data>{}</client_data>',
    });
    expect(p.indexOf(ROMAN_MANNER)).toBeLessThan(p.indexOf('# REPLY CONTRACT'));
    expect(p.indexOf(ROMAN_MANNER)).toBeLessThan(p.indexOf('<client_data>'));
    expect(p).not.toMatch(/cold\/calm/);
  });

  it('a prompt is in exactly one of the two lists, and only the first list has the constant', () => {
    const roman = [...new Set(Object.keys(SPEAKS_AS_ROMAN).map(fileOf))].sort();
    const writers = SOURCES.filter((s) => WRITES_A_SYSTEM_PROMPT.test(s.text)).map((s) => s.file);
    // A new prompt: does a person read its words as Roman's? Then it carries ROMAN_MANNER.
    expect(writers.sort()).toEqual([...roman, ...Object.keys(NOT_ROMAN)].sort());
    const users = SOURCES.filter((s) => /import \{[^}]*\bROMAN_MANNER\b/.test(s.text)).map(
      (s) => s.file,
    );
    expect(users.sort()).toEqual(roman);
  });
});

describe("the coach's own words stay the coach's", () => {
  it('a message draft from a health note is not the butler', () => {
    for (const name of ['coach-hf', 'coach-sr']) {
      const p = SPEAKS_AS_ROMAN[`src/wearables/insights/prompts/${name}.prompt.ts`]();
      expect(p).toMatch(/suggested_message_draft is in Chris's own voice, not Roman's/);
    }
  });

  it('a client insight keeps its bullets plain: the phone puts them in the message the coach sends', () => {
    expect(ClientInsightPrompt.system).toMatch(/Only summary is in Roman's voice/);
  });

  it('a program and a meal plan carry no butler: their words become the plan the coach gives', () => {
    expect(WorkoutProgramPrompt.system).not.toContain(ROMAN_MANNER);
    expect(MealPlanPrompt.system).not.toContain(ROMAN_MANNER);
  });
});

// ─── fixed sentences ─────────────────────────────────────────────────────────

const CONTRACTION =
  /\b(?:\w+n['’]t|\w+['’](?:ll|re|ve|d|m)|(?:it|that|what|there|here|he|she|who|let|how|where)['’]s)\b/i;
const GENDER_GUESS = /\b(?:sir|madam|ma['’]am|miss|mister|mr|mrs)\b/i;
const BRITISH =
  /\b(?:programmes?|(?:personal|organ|recogn|real|final|apolog|custom|optim|prior|summar|categor|normal)is(?:e|es|ed|ing|ation)|colours?|favour\w*|behaviours?|centres?|whilst|cheques?|metres?|litres?|kilos?)\b/i;

const strings = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : value && typeof value === 'object'
      ? Object.values(value).flatMap(strings)
      : [];

/** Roman's quips (the dry half of a pair) may hold a contraction; everything else may not. */
const dunning = Object.values<unknown>(dunningCopy).filter(
  (v): v is { straight: unknown; dryRoman: unknown } =>
    !!v && typeof v === 'object' && 'straight' in v && 'dryRoman' in v,
);
/** The brief the app writes itself when the model is away: a thin day, a full one, a new coach, a team. */
const BRIEFS = [
  makeBriefContext({ checked_in_today: 0, workouts_completed_today: 0 }),
  makeBriefContext({
    paid_today_count: 2,
    revenue_today_cents: 9800,
    dunning_in_progress: 1,
    dunning_locked: 2,
    dunning_on_hold: 1,
    coach_account_waiting: 1,
    weight_logs_flagged: 1,
    unread_messages: 3,
  }),
  makeBriefContext({ roster_size: 0, checked_in_today: 0, workouts_completed_today: 0 }),
  makeHeadCoachContext({
    dunning_locked: 1,
    dunning_locked_amount_cents: 4900,
    dunning_on_hold: 1,
  }),
  makeHeadCoachContext({
    team_size: 0,
    total_revenue_today_cents: 0,
    paid_today_count: 0,
    dunning_in_progress: 0,
    dunning_amount_cents: 0,
  }),
].map(buildFallbackNarrative);

const STRAIGHT = [
  ...BRIEFS,
  ...SURFACE_KEYS.map((key) => ROMAN_V2[key]),
  ...dunning.flatMap((d) => strings(d.straight)),
  REMINDER_TITLE,
  FIRST_DAY_BODY,
  FIRST_DAY_NO_PLAN_BODY,
  ...PLAN_DAY_BODIES,
  CHECK_IN_CANNOT_DRAFT,
  ROMAN_REQUIRES_COACH_MESSAGE,
  ROMAN_SSE_FALLBACK_ERROR.message,
  ROMAN_SSE_REPLY_PENDING_ERROR.message,
  ROMAN_CONTEXT_FAILED_MESSAGE,
  ROMAN_CONTEXT_UNAVAILABLE_MESSAGE,
  ...Object.entries(romanConstants).flatMap(([name, value]) =>
    /_MESSAGE(_COACH)?$/.test(name) ? strings(value) : [],
  ),
  romanConstants.romanRateLimitMessage(3600),
  romanConstants.romanRateLimitMessage(3600, 'coach'),
];
const QUIPS = dunning.flatMap((d) => strings(d.dryRoman));

describe("Roman's fixed sentences", () => {
  it('the list is not empty by mistake', () => {
    expect(STRAIGHT.length).toBeGreaterThan(50);
    expect(QUIPS.length).toBeGreaterThan(15);
  });

  it.each(STRAIGHT)('no contraction: %s', (text) => {
    expect(text).not.toMatch(CONTRACTION);
  });

  it.each([...STRAIGHT, ...QUIPS])(
    'no exclamation mark, no sir or madam, American spelling: %s',
    (text) => {
      expect(text).not.toContain('!');
      expect(text).not.toMatch(GENDER_GUESS);
      expect(text).not.toMatch(BRITISH);
    },
  );

  it('no slang in the lines a screen opens with', () => {
    for (const key of SURFACE_KEYS) {
      expect(ROMAN_V2[key]).not.toMatch(/\b(?:pinged|you are in,|connect soon)\b/i);
    }
  });

  it('nobody is spoken to as somebody else: the checks see what they look for', () => {
    expect("The charge still hasn't cleared").toMatch(CONTRACTION);
    expect("I'll bring it to you").toMatch(CONTRACTION);
    expect("your coach's seat").not.toMatch(CONTRACTION);
    expect('Good day, sir').toMatch(GENDER_GUESS);
    for (const w of [
      'programme',
      'personalise',
      'organised',
      'recognise',
      'finalising',
      'colour',
      'centre',
    ])
      expect(w).toMatch(BRITISH);
    for (const w of [
      'program',
      'personalize',
      'otherwise',
      'exercise',
      'raised',
      'promise',
      'advise',
    ])
      expect(w).not.toMatch(BRITISH);
  });
});

describe('the public pages spell it the American way', () => {
  it('personalize, never personalise', () => {
    const pages = [
      ...(['privacy', 'consumer-health', 'terms', 'security', 'status'] as const).map(
        renderTrustPage,
      ),
      ...(
        [
          'index',
          'setup',
          'first-client',
          'tour',
          'faq',
          'support',
          'contact',
          'delete-account',
        ] as const
      ).map(renderHelpPage),
    ];
    expect(pages.flatMap((html) => html.match(/\w*personalis\w*/gi) ?? [])).toEqual([]);
    expect(renderTrustPage('privacy')).toMatch(/to personalize his replies/);
  });
});
