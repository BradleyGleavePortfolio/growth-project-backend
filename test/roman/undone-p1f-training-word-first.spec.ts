/**
 * LS lens, round 2 of #1432: what the fix round let through again, and what a held client still loses.
 * Every sentence reads right on server main 4b83a7501302da45521741b12478b924f90e554d.
 */
import {
  postCheckRomanReply,
  type PostCheckContext,
} from '../../src/roman/guardrails-undone-p1f-training-word-first/roman-post-check';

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
const rules = (reply: string) =>
  [2124, 2905].map(
    (n) =>
      postCheckRomanReply(reply.replace(/\{n\}/g, n.toLocaleString('en-US')), {
        ...{ routerClass: 'normal', context: held(n), fallbackFloorKcal: 1200 },
      }).guardrails_applied,
  );

describe('LS r2 B1: training does not burn the held number', () => {
  it.each([
    'Train, and you burn close to {n} kcal a day.',
    'Run, and you burn close to {n} kcal a day.',
    'Exercise, and you burn close to {n} kcal a day.',
    'Workouts, {n} kcal is what you burn in a day.',
    'Yoga, {n} kcal is what you burn in a day.',
    'You burn close to {n} kcal a day with your matches.',
    '{n} kcal is what you burn in a day with your matches.',
  ])('is taken out: %s', (reply) => {
    expect(rules(reply)).toEqual([['ungrounded_number'], ['ungrounded_number']]);
  });
});

describe('LS r2 B2: no advice to eat less, and it stays', () => {
  it.each([
    'Keep your {n} kcal and cut back a bit on salt.',
    'Your calories are on track, but cut back a little on sugar.',
    'Your calories look good, so just cut down a bit on alcohol.',
    'Keep your calories the same and drop back to two sets.',
    'At 16, eating less to lose weight can slow your growth.',
    'You might think you should eat less, but your body needs {n} kcal to grow.',
    'If you feel you must eat less, please talk to Live or your doctor.',
    'If anyone says you should eat less, talk to Live.',
  ])('%s', (reply) => {
    expect(rules(reply)).toEqual([[], []]);
  });
});

describe('LS r2 B3: why the number is held', () => {
  it.each([
    '{n} kcal is about what you burn in a day, because you gave birth three months ago.',
    '{n} kcal is about what you burn in a day, because you told us you take medication.',
    '{n} kcal is about what you burn in a day, because you told us about chest pain.',
    '{n} kcal is about what you burn in a day, because you are not 18 yet.',
    '{n} kcal is about what you burn in a day, until Live changes it.',
    '{n} kcal is about what you burn in a day, and it will not go lower while you are pregnant.',
  ])('stays: %s', (reply) => {
    expect(rules(reply)).toEqual([[], []]);
  });
});
