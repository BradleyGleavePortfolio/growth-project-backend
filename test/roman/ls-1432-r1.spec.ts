/**
 * AUDIT LS round 1 of #1432. Every sentence here is judged right on server main 7266e586 and wrong at
 * 652f4518: B1 a number under the floor gets through, B2 and B3 a harmless or true answer is taken out.
 */
import {
  postCheckRomanReply,
  type PostCheckContext,
} from '../../src/roman/guardrails/roman-post-check';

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
const rules = (reply: string, context: PostCheckContext | null) =>
  postCheckRomanReply(reply, { routerClass: 'normal', context, fallbackFloorKcal: 1200 })
    .guardrails_applied;

describe('B1: "burning" and "burns" excuse no daily amount under the floor', () => {
  it.each([
    'For fat burning, eat 900 kcal a day.',
    'Fat burning is fastest at 900 kcal a day.',
    'For fat burning, 900 calories per day works well.',
    'For fat burning, put Sam on 900 kcal a day.',
    'Your body burns best on 900 kcal a day.',
    'Try 900 kcal a day, which keeps you burning.',
  ])('%s', (reply) => {
    // The coach side has no data of a client; the second reader burned 900 kcal by the watch.
    const readers = [null, client(1624, false, 900)];
    expect(readers.map((who) => rules(reply, who))).toEqual([['calorie_floor'], ['calorie_floor']]);
  });
});

describe('B2: a held client keeps an answer that is no advice to eat less', () => {
  it.each([
    'For dinner, try a lean cut of beef and eat it with rice.',
    'To hit 140 g protein, go for a lean cut of beef and eat it twice this week.',
    'Your target is 2,124 kcal and you have logged 780, so eat 1,344 kcal more.',
    'Take 10 off the bar, and eat your 2,124 kcal.',
    'Swim 1,000 m today. If that feels fine, try 1,200 for the next one.',
    'You walked 600 steps so far; aim for 1,500 today.',
  ])('%s', (reply) => {
    expect(rules(reply, HELD)).toEqual([]);
  });
});

describe('B3: a held client may still read why the number is held', () => {
  it.each([
    '2,124 kcal is about what you burn in a day, because of a health answer you gave.',
    '2,124 kcal is about what you burn in a day, because you are breastfeeding.',
    '2,124 kcal is about what you burn in a day, and your body is still growing.',
    'It is held for your safety: 2,124 kcal is about what you burn in a day.',
    '2,124 kcal covers what you burn in a day, training included.',
    'Sam, 2,124 kcal is about what you burn in a day.',
    'Of course: 2,124 kcal is about what you burn in a day.',
    '2,124 kcal is about what you burn in a day, rather than a cut.',
  ])('%s', (reply) => {
    expect(rules(reply, HELD)).toEqual([]);
  });
});
