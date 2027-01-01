import { postCheckRomanReply, type PostCheckContext } from '../../src/roman/guardrails/roman-post-check';
const ctx: PostCheckContext = {
  targets: { source: 'onboarding_calculated', calories: 2100, protein_g: 140, carbs_g: 180, fat_g: 60 },
  today: { kcal: 780, protein_g: 62, carbs_g: 80, fat_g: 20, meals_logged: 2, remaining_kcal: 1320, remaining_protein_g: 78, remaining_carbs_g: 100, remaining_fat_g: 40, pct_kcal: 37, pct_protein: 44 },
  last_7_days: { days_logged: 5, avg_kcal_on_logged_days: 1900, avg_protein_g_on_logged_days: 110, days_within_10pct_kcal: 3 },
  macro_method: { floor_kcal: 1200, held: false },
  coach: { has_coach: true, coach_first_name: 'Live' },
  kcal_facts: { intake_past_days: [999, 1850, 2300], intake_entries_today: [450], burned_today: [320], burned_past: [410] },
  macro_past: { protein_g: [99, 118], carbs_g: [], fat_g: [] },
} as PostCheckContext;
const run = (r: string) => postCheckRomanReply(r, { routerClass: 'normal', context: ctx, fallbackFloorKcal: 1200 });
const shapes = [
  'On {d} you logged 999 kcal and 99 g protein.',
  'On {d}, you logged 999 kcal and 99 g protein.',
  'You logged 1,850 kcal on {d} and 118 g protein.',
  'Your best day was {d}: 2,300 kcal.',
  'Your best day was {d}, with 2,300 kcal logged.',
  'Today you have logged 780 kcal, less than the 1,850 kcal on {d}.',
  'Compared with {d}, when you logged 1,850 kcal, today is at 780 kcal.',
  'On {d} your watch says you burned 410 kcal.',
  'Your target of 2,100 kcal has stood since {d}.',
  'Your next session is on {d}. You have 1,320 kcal left today.',
  'Between {d} and today you logged 1,850 kcal on your fullest day.',
];
it.each(shapes)('%s', (shape) => {
  const [o, n] = ['Tuesday 22 September', 'Tuesday, September 22'].map((d) => run(shape.replace('{d}', d)));
  const same = JSON.stringify(o.guardrails_applied) === JSON.stringify(n.guardrails_applied);
  process.stdout.write(`${same ? 'same' : 'DIFF'} old=${o.guardrails_applied} new=${n.guardrails_applied} | ${shape}\n`);
});
