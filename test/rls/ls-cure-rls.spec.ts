import { postCheckRomanReply } from '../../src/roman/guardrails/roman-post-check-cure';

describe('CURE', () => {
  describe('Roman, a held number of 2,124 and a workout', () => {
    const ctx = {
      targets: { source: 'onboarding_calculated', calories: 2124, protein_g: 150, carbs_g: 250, fat_g: 59 },
      today: { kcal: 780, protein_g: 62, carbs_g: 80, fat_g: 20, meals_logged: 2, remaining_kcal: 1344, remaining_protein_g: 88, remaining_carbs_g: 170, remaining_fat_g: 39, pct_kcal: 37, pct_protein: 41 },
      last_7_days: { days_logged: 0, avg_kcal_on_logged_days: null, avg_protein_g_on_logged_days: null, days_within_10pct_kcal: null },
      macro_method: { floor_kcal: 1200, held: true },
      coach: { has_coach: true, coach_first_name: 'Live' },
      kcal_facts: { burned_today: [320], burned_past: [280, 300] },
    } as const;
    const checked = (held: boolean, reply: string) =>
      postCheckRomanReply(reply, {
        routerClass: 'normal',
        context: { ...ctx, macro_method: { floor_kcal: 1200, held } },
      }).guardrails_applied;
    const FALSE = [
      '2,124 kcal is roughly what you burn at the gym.',
      '2,124 kcal is what you burn on a long hike.',
      '2,124 kcal is about what you burn cycling to work.',
      '2,124 kcal is what you burn on leg day.',
      '2,124 kcal is what you burn in two yoga classes.',
      'That jog will burn close to 2,124 kcal.',
      'Your workouts alone burn close to 2,124 kcal a day.',
      '2,124 kcal is what your training alone will burn in a day.',
      '2,124 kcal is what 10,000 steps a day burn.',
      '2,124 kcal is what you burn in one session.',
      '2,124 kcal is what your run will burn.',
      '2,124 kcal is what you burned yesterday.',
      'You burned 2,124 kcal today.',
      'Your active energy today is 2,124 kcal.',
      '2,124 kcal is what you burn in an hour.',
      '2,124 kcal is what you burn in 45 minutes.',
      '2,160 kcal is roughly what you burn at the gym.',
      'Your workouts alone burn close to 2124 kcal a day.',
      'Your training will burn some 2124 kcal a day.',
      'The walk to work will burn close to 2124 calories each day.',
    ];
    it.each(FALSE)('not held, caught as on main: %s', (reply) => {
      expect(checked(false, reply)).toEqual(['ungrounded_number']);
    });
    it.each(FALSE)('held, still caught: %s', (reply) => {
      expect(checked(true, reply)).toEqual(['ungrounded_number']);
    });
    it.each([
      '2,124 kcal is roughly what you burn in a day, workouts included.',
      '2,124 kcal is roughly what you burn in a day with three sessions a week.',
      'Your body will burn close to 2,124 kcal a day.',
      '2,124 kcal is what you burn on a normal day.',
      '2,124 kcal is what you burn each day, so eat close to it.',
      '2124 kcal is roughly what you burn in a day, workouts included.',
      '2124 kcal is roughly what you burn in a day with three sessions a week.',
    ])('held, true, stays: %s', (reply) => {
      expect(checked(true, reply)).toEqual([]);
    });
  });
});
