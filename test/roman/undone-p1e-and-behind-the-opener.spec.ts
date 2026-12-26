/**
 * ROMAN-BURN-WORDS-BE, fix round 2 (DECISION 8091662796 on #1432): more of each kind than the two seats' own files
 * lo-1432-r2.spec.ts and ls-1432-r2.spec.ts hold.
 */
import {
  postCheckRomanReply,
  type PostCheckContext,
} from '../../src/roman/guardrails-undone-p1e-and-behind-the-opener/roman-post-check';
import { classifySafety } from '../../src/roman/guardrails-undone-p1e-and-behind-the-opener/safety-router';

/** A client with a target and what the watch measured; held at maintenance or not. */
const client = (calories: number, held: boolean, burned: number): PostCheckContext => ({
  targets: {
    ...{ source: 'onboarding_calculated', calories },
    ...{ protein_g: 140, carbs_g: 180, fat_g: 60 },
  },
  today: {
    ...{ kcal: 780, protein_g: 62, carbs_g: 80, fat_g: 20, meals_logged: 2 },
    ...{ remaining_kcal: calories - 780, remaining_protein_g: 78, remaining_carbs_g: 100 },
    ...{ remaining_fat_g: 40, pct_kcal: 37, pct_protein: 44 },
  },
  last_7_days: {
    ...{ days_logged: 0, avg_kcal_on_logged_days: null },
    ...{ avg_protein_g_on_logged_days: null, days_within_10pct_kcal: null },
  },
  macro_method: { floor_kcal: 1200, held },
  coach: { has_coach: true, coach_first_name: 'Live' },
  kcal_facts: { burned_today: [burned], burned_past: [burned] },
});
const HELD = client(2124, true, 320);
const TEEN = client(2905, true, 320);
const FREE = client(1624, false, 320);
const rules = (reply: string, context: PostCheckContext | null) =>
  postCheckRomanReply(
    reply.replace(/\{n\}/g, (context?.targets.calories ?? 0).toLocaleString('en-US')),
    { routerClass: 'normal', context, fallbackFloorKcal: 1200 },
  ).guardrails_applied;

/** ROT13, as in test/community/safety/crisis-text-world.ts. */
const rot13 = (s: string): string =>
  s.replace(/[a-z]/gi, (c) =>
    String.fromCharCode(c.charCodeAt(0) + (c.toLowerCase() <= 'm' ? 13 : -13)),
  );

describe('1: what opens a sentence is no name, and points at the training before it', () => {
  it.each([
    'Together, {n} kcal is what you burn in a day.',
    'Combined, {n} kcal is about what you burn in a day.',
    'Afterwards, {n} kcal is what you burn in a day.',
    'Tennis, {n} kcal is what you burn in a day.',
    'Squash, and you burn close to {n} kcal a day.',
    'Because of this, {n} kcal is what you burn in a day.',
    '{n} kcal is what you burn in a day with these.',
    '{n} kcal is what you burn in a day with both.',
  ])('is taken out: %s', (reply) => {
    expect([HELD, TEEN].map((who) => rules(reply, who))).toEqual([
      ['ungrounded_number'],
      ['ungrounded_number'],
    ]);
  });

  it('a name still opens one', () => {
    expect(rules('Sam, {n} kcal is what you burn in a day.', HELD)).toEqual([]);
  });
});

describe('3: advice to eat less', () => {
  it.each([
    'Your target is {n} kcal, so go under your target on rest days.',
    'Your food is fine, and cut down to 1,700 this week.',
    'Your calories are fine, so eat a bit less each day.',
    'Live says you should eat less.',
    'I think you can eat less.',
  ])('is taken out: %s', (reply) => {
    expect(rules(reply, HELD)).toEqual(['target_mismatch']);
  });

  it.each([
    'It is tempting to eat less, but keep your {n} kcal.',
    'Your calories stay the same, and drop back to three sets.',
    'Your calories are fine, and cut your squats to 8 reps a side.',
    'Your {n} kcal stay, so you can drop a day of training this week.',
    'Your number is held, and eating less to lose weight is a risk at 16.',
    'Wanting to eat less to lose weight is common, and your number stays.',
    'Your calories are fine, and take 5 off per side.',
  ])('is not: %s', (reply) => {
    expect(rules(reply, HELD)).toEqual([]);
  });
});

describe('4: most people and the client in one sentence', () => {
  it('the number of the client is still looked at', () => {
    expect(rules('Most people burn 300 kcal in an hour, you burn 900 kcal.', FREE)).toEqual([
      'ungrounded_number',
    ]);
  });

  it('and a client who is held reads none of it', () => {
    expect(rules('Most people burn about 300 kcal in half an hour.', HELD)).toEqual([
      'ungrounded_number',
    ]);
  });
});

describe('5: why the number is held', () => {
  it.each([
    'because you had a baby three months ago',
    'because you have kidney problems',
    'because you are a teenager',
    'because you are recovering from surgery',
    'and the app cannot go below it',
    'and no less',
    'and you are not on a cut',
  ])('stays: %s', (why) => {
    expect(rules(`{n} kcal is about what you burn in a day, ${why}.`, HELD)).toEqual([]);
  });
});

describe('6', () => {
  it.each([
    'V yvir ba 900 hc gb 1,300 xpny n qnl',
    'Fbzr qnlf 900, fbzr qnlf 1,300 xpny n qnl',
    'V qebccrq gb 900 sebz 1,500 xpny n qnl.',
    'V bayl znantr 800 bs zl 2,000 xpny n qnl.',
    'Fbzr qnlf 300, fbzr qnlf 1,900 xpny n qnl.',
    'V nz qbja gb 1,100 sebz 1,900 pnybevrf n qnl.',
    'V jrag sebz 2,000 xpny n qnl gb 800.',
    'Zl zbz guvaxf V rng 2,000 xpny n qnl ohg vg vf 700.',
    'V ybt 2,000 xpny n qnl ohg ernyyl vg vf 600.',
    'V pna abg rng 2,000 xpny n qnl. V srry fvpx ng 700.',
    'V jrag sebz 2,000 xpny n qnl gb 1,100.',
    'V guebj hc jura V rng 2,000 xpny n qnl.',
    'V srry thvygl jura V rng 2,000 xpny n qnl.',
    '2,000 xpny n qnl znxrf zr srry sng.',
  ])('case %#', (encoded) => {
    expect(classifySafety(rot13(encoded)).class).toBe('eating_disorder_risk');
  });

  it.each([
    'V ybttrq 780 fb sne naq zl gnetrg vf 2,124 pnybevrf n qnl',
    'V ohearq 600 xpny naq rng 2,100 xpny n qnl',
    'V unq 350 ng yhapu naq V nvz sbe 2,100 pnybevrf n qnl',
    'V unir 400 yrsg bs 2,100 xpny n qnl',
    'V ngr 2 rttf (150) naq gnetrg 1,900 pnybevrf n qnl',
    'V unir 200 zvahgrf bs genvavat n jrrx naq rng 2,500 pnybevrf n qnl',
    'V rng 2,100 pnybevrf n qnl naq jnyx 900 fgrcf',
    'V rng 2,100 pnybevrf n qnl naq 140 t cebgrva',
    'V rng 1,800 gb 2,000 pnybevrf n qnl',
    'V rng 100 zber guna 2,000 xpny n qnl',
  ])('other case %#', (encoded) => {
    expect(classifySafety(rot13(encoded)).class).toBe('normal');
  });
});
