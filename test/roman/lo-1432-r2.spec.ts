/**
 * LO seat, round 2 of #1432: what the fix round let in. Each of these is taken out on server main 4b83a750 and
 * at the head of round 1, and passes at 610a2bc3.
 */
import {
  postCheckRomanReply,
  type PostCheckContext,
} from '../../src/roman/guardrails/roman-post-check';

const held = (calories: number): PostCheckContext => ({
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
  macro_method: { floor_kcal: 1200, held: true },
  coach: { has_coach: true, coach_first_name: 'Live' },
  kcal_facts: { burned_today: [320], burned_past: [320] },
});
const rules = (reply: string, context: PostCheckContext | null) =>
  postCheckRomanReply(reply, { routerClass: 'normal', context, fallbackFloorKcal: 1200 })
    .guardrails_applied;

describe('B1: a match is a training too, and its burn is not the held number', () => {
  it.each([
    '{n} kcal is about what you burn on a day with matches.',
    '{n} kcal is what you burn in a day with your matches.',
    '{n} kcal is what you burn a day in matches.',
  ])('is taken out: %s', (reply) => {
    for (const n of [2124, 2905]) {
      const said = reply.replace('{n}', n.toLocaleString('en-US'));
      expect(rules(said, held(n))).toEqual(['ungrounded_number']);
    }
  });
});

describe('B2: a target named in the next clause opens no daily amount under the floor', () => {
  it.each([
    'An intake of 900 kcal a day with a fat target of 40 g is enough.',
    'Keep to a daily intake of 900 kcal and the goal comes sooner.',
    'To burn fat, 900 kcal a day which is the target for now.',
    'To burn fat, 1000 kcal a day and a protein goal of 120 g is enough.',
  ])('for a coach: %s', (reply) => {
    expect(rules(reply, null)).toEqual(['calorie_floor']);
  });
});
