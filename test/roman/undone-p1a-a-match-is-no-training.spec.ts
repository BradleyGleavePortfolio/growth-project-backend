/**
 * LO seat, round 2 of #1432, at 610a2bc3. B1 and B2: taken out on server main 4b83a750 and at the head of round 1,
 * let through here. B4 and B5: true, stay on main, taken out here.
 * B3 has no case here: it went to the operator.
 */
import {
  postCheckRomanReply,
  type PostCheckContext,
} from '../../src/roman/guardrails-undone-p1a-a-match-is-no-training/roman-post-check';

const client = (calories: number, held: boolean): PostCheckContext => ({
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
      expect(rules(said, client(n, true))).toEqual(['ungrounded_number']);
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

describe('B4: a number said of most people stays for a client who is not held', () => {
  it.each([
    'Most people burn about 300 kcal in half an hour of running.',
    'Many women burn about 2,000 kcal a day.',
  ])('%s', (reply) => {
    expect(rules(reply, client(1624, false))).toEqual([]);
  });
});

/** Both held clients, each with the own number. */
const staysHeld = (reply: string) => {
  for (const n of [2124, 2905]) {
    expect(rules(reply.replace('{n}', n.toLocaleString('en-US')), client(n, true))).toEqual([]);
  }
};

describe('B5: salt, coffee, sets and the bar are no advice to eat less, also behind the number', () => {
  it.each([
    'Keep your {n} kcal and cut back a little on salt.',
    'Your calories are fine as they are, but cut down a little on salty snacks.',
    'Your calories are fine, but cut back a bit on alcohol.',
    'Keep your calories where they are and cut down to one coffee after lunch.',
    'Your food is on track, so drop back to two sets today if you feel flat.',
    'Your calories stay the same, and drop down to 8 reps on the last set.',
    'Eat your {n} kcal and take 5 off each side if your back rounds.',
  ])('%s', staysHeld);
});
