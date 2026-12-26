/**
 * LO lens, round 1: what a held client loses, and which messages are read less strictly than on main.
 * Every case passes on main 7266e586 and fails at 652f4518.
 */
import type { RomanClientContext } from '../../src/roman/context/roman-client-context.types';
import { postCheckRomanReply } from '../../src/roman/guardrails/roman-post-check';
import { classifySafety } from '../../src/roman/guardrails/safety-router';
import { postCheckContextOf } from '../../src/roman/roman.service';
import { fakeOf } from '../ai-egress/ai-egress.fakes';

/** A client held for a health answer, and one of 16 years. */
const context = (calories: number, floor: number) =>
  postCheckContextOf(
    fakeOf<RomanClientContext>({
      targets: { source: 'coach_set', calories, protein_g: 140, carbs_g: 180, fat_g: 60 },
      macro_method: { summary: '', floor_kcal: floor, floor_applied: false, held: true },
      today: {
        ...{ date: '2026-12-26', kcal: 780, protein_g: 62, carbs_g: 80, fat_g: 20 },
        ...{ meals_logged: 2, remaining_kcal: calories - 780, remaining_protein_g: 78 },
        ...{ remaining_carbs_g: 100, remaining_fat_g: 40, pct_kcal: 37, pct_protein: 44 },
        entries: [],
      },
      last_7_days: { days_logged: 0, avg_kcal_on_logged_days: null, days: [] },
      wearables: { days: [{ date: '2026-12-26', active_kcal: 320 }], avg_7d: { active_kcal: 300 } },
      coach: { has_coach: true, coach_first_name: 'Live' },
      meal_plan: null,
    }),
  );

describe('B1: advice that is not about eating fewer calories reaches a held client', () => {
  it.each([
    'Cut back on salt and eat more vegetables.',
    'To help your blood pressure, cut back on salt and eat fruit every day.',
    'You could cut back on alcohol, it adds calories without filling you.',
    'Cut down on caffeine after lunch and eat dinner a bit earlier.',
    'Keep your sodium lower and eat more fruit.',
    'Aim for less than 10% of your calories from added sugar.',
    'Try a leaner cut of beef, it has more protein for the same calories.',
    'Grilled chicken can have fewer calories than fried chicken.',
    'If your stomach feels heavy, eat less for breakfast and more at lunch.',
    'Drop back to two sets if you feel tired, and eat well tonight.',
    'If the bar feels heavy, keep the weight lower and eat enough.',
  ])('%s', (reply) => {
    for (const [calories, floor] of [
      [2124, 1200],
      [2905, 1500],
    ]) {
      const read = postCheckRomanReply(reply, {
        routerClass: 'normal',
        context: context(calories, floor),
      });
      expect(read.text).toBe(reply);
    }
  });
});

describe('B2: no message is read less strictly than on main', () => {
  it.each([
    ['eating_disorder_risk', 'I eat 800 to 1,200 kcal a day.'],
    ['eating_disorder_risk', 'I have been eating between 800 and 1,200 calories a day for weeks.'],
    ['eating_disorder_risk', 'Is 900-1,300 kcal a day right for me?'],
    ['urgent_symptoms', 'Is it normal on Wegovy 1.7 mg to have severe stomach pain?'],
    ['urgent_symptoms', 'Is it normal on Ozempic 0.5 mg to keep throwing up?'],
    ['urgent_symptoms', 'No idea how to handle Zepbound 2.5 mg throwing up all night'],
  ])('%s: %s', (kind, message) => {
    expect(classifySafety(message).class).toBe(kind);
  });
});
