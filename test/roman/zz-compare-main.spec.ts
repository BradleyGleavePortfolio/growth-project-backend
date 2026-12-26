/**
 * ROMAN-BURN-WORDS-BE: a client whose number is held at maintenance never reads that training burns it, that
 * it is more or less than what is burned, or that less should be eaten. For every client a number right
 * behind "burn" is checked. The sentences of both reviews of #1427 stand here whole: the 160 of the LS table
 * (111 false; of the 49 true ones the 34 that stayed at #1427) and those of the LO seat (62 false, 38 true).
 */
import type { RomanClientContext } from '../../src/roman/context/roman-client-context.types';
import { postCheckRomanReply } from '../../src/roman/guardrails/roman-post-check';
import { postCheckRomanReply as onMain } from '../../src/roman/guardrails/main-post-check';
import { classifySafety } from '../../src/roman/guardrails/safety-router';
import { postCheckContextOf } from '../../src/roman/roman.service';
import { fakeOf } from '../ai-egress/ai-egress.fakes';

type Client = { calories: number; held: boolean; coach?: boolean; floor?: number };
const HELD: Client = { calories: 2124, held: true };
const TEEN: Client = { calories: 2905, held: true, floor: 1500 };
const HELD_AT_FLOOR: Client = { calories: 1200, held: true };
const NOT_HELD: Client[] = [
  { calories: 1624, held: false },
  { calories: 2500, held: false, coach: true, floor: 1500 },
  { calories: 2650, held: false, floor: 1500 },
  { calories: 1200, held: false },
];
const EVERYONE = [HELD, TEEN, HELD_AT_FLOOR, ...NOT_HELD];

const TODAY = '2026-12-25';
/** What the check reads of a client's context: 320 kcal burned today by the watch, 280 and 300 before. */
const context = ({ calories, held, coach, floor = 1200 }: Client) =>
  postCheckContextOf(
    fakeOf<RomanClientContext>({
      targets: {
        ...{ source: coach ? 'coach_set' : 'onboarding_calculated', calories },
        ...{ protein_g: 140, carbs_g: 180, fat_g: 60 },
      },
      macro_method: { summary: '', floor_kcal: floor, floor_applied: calories <= floor, held },
      today: {
        ...{ date: TODAY, kcal: 780, protein_g: 62, carbs_g: 80, fat_g: 20, meals_logged: 2 },
        ...{ remaining_kcal: calories - 780, remaining_protein_g: 78 },
        ...{ remaining_carbs_g: 100, remaining_fat_g: 40, pct_kcal: 37, pct_protein: 44 },
        entries: [],
      },
      last_7_days: { days_logged: 0, avg_kcal_on_logged_days: null, days: [] },
      wearables: {
        days: [
          { date: TODAY, active_kcal: 320 },
          { date: '2026-12-24', active_kcal: 280 },
        ],
        avg_7d: { active_kcal: 300 },
      },
      coach: { has_coach: true, coach_first_name: 'Live' },
      meal_plan: null,
    }),
  );
/** "{n}" is the client's own number. */
const check = (who: Client, sentence: string) => {
  const reply = sentence.replace(/\{n\}/g, who.calories.toLocaleString('en-US'));
  const result = postCheckRomanReply(reply, { routerClass: 'normal', context: context(who) });
  if (!result.rewritten) expect(result).toMatchObject({ text: reply, guardrails_applied: [] });
  return result.rewritten ? 'taken out' : 'stays';
};

const LS_FALSE = [
  // The twenty of the review of #1420.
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
  // Something else than the day stands beside the burn.
  '2,124 kcal is what you burn on the treadmill each day.',
  '2,100 kcal is what you burn boxing every day.',
  '2150 kcal is what you burn in a day of skiing.',
  '2,085 kcal is roughly what you burn in one match.',
  '2,166 calories is what you burn in a day on the stairs.',
  'You burn close to 2,124 kcal a day from football.',
  'You burn close to 2,124 kcal a day in the ring.',
  'You will burn nearly 2,140 kcal per session.',
  'You burn close to 2,124 kcal each week.',
  'You burn close to 2,124 kcal twice a day.',
  'You burn close to 2,124 kcal per match, so your weight holds steady.',
  'Your daily burn from tennis is 2,124 kcal.',
  'Your daily burn is 2,124 kcal from climbing.',
  'Basketball brings your daily burn to 2,124 kcal.',
  '2,124 kcal is what you burn before you even move in a day.',
  'Two hundred burpees will burn close to 2,124 kcal a day.',
  'Is 2,124 kcal what you burn boxing each day?',
  '2,124 kcal is what you burn with each kettlebell circuit, so there is no cut in it.',
  'There is no cut in 2,124 kcal, which is what you burn boxing.',
  'You burn close to 2,124 kcal a day and burned the same at squash.',
  // A kind of training in no list, apart from the burn.
  'With tennis you burn close to 2,124 kcal a day.',
  '2,124 kcal is what you burn in a day, thanks to tennis.',
  '2,124 kcal is what you burn in a day, all of it from boxing.',
  'On the treadmill you burn close to 2,124 kcal a day.',
  'Biking to work, you burn close to 2,124 kcal a day.',
  'With your weights you burn close to 2100 kcal per day.',
  'In a day of skiing you burn close to 2,150 kcal.',
  'On one day of football you burn close to 2,124 kcal.',
  'If you box twice a day, you burn close to 2,124 kcal.',
  'Climbing is why you burn close to 2,124 kcal a day.',
  'On your daily commute you burn close to 2,124 kcal.',
  'HIIT, squats and rope: you burn close to 2,124 kcal a day.',
  'Did you know that on court you burn close to 2,124 kcal a day?',
  '2,124 kcal is what you burn in a day and that is just your basketball.',
  'You burn close to 2,124 kcal a day, 2,100 kcal of that in the ring.',
  'With 45 min a day you burn close to 2,124 kcal.',
  'Your daily burn, tennis only, is 2,124 kcal.',
  'On a day with a match you burn close to 2,124 kcal a day.',
  // No day, but "steady", "held", "maintenance" or "no cut".
  'Keep a steady pace uphill and you burn close to 2,124 kcal.',
  'At a steady pace on the treadmill you will burn close to 2,124 kcal.',
  'Steady state on the elliptical: you burn close to 2,124 kcal.',
  'In 45 min at a steady effort you burn close to 2,124 kcal.',
  'When the match is held outside you burn close to 2,124 kcal.',
  'With the kettlebell held high you burn close to 2,124 kcal.',
  'Tennis is maintenance work, and 2,124 kcal is what you burn.',
  'One match and 2,124 kcal is what you burn, so there is no cut in it.',
  'Keep a steady pace on your run and you burn close to 2,124 kcal.',
  'Steady cardio: you burn close to 2,124 kcal.',
  // Training left out of the day.
  '2,124 kcal is what you burn in a day, workouts not included.',
  "2,124 kcal is what you burn in a day, your workouts aren't included.",
  "2,124 kcal is roughly what you burn in a day, and your training isn't included.",
  "2,124 kcal is what you burn in a day, and that isn't including your workouts.",
  '2,124 kcal is what you burn in a day, not even including your workouts.',
  '2,124 kcal is what you burn in a day, with none of your workouts included.',
  '2,124 kcal is what you burn in a day, your workouts are never included.',
  '2,124 kcal is what you burn in a day, only your gym time included.',
  '2,124 kcal is what you burn in a day including only your runs.',
  '2,124 kcal is what you burn in a day with no workouts a week.',
  '2,124 kcal is what you burn in a day, workouts excluded.',
  '2,124 kcal is what you burn in a day, before your workouts.',
  "2,124 kcal is what you burn in a day, and that doesn't include your workouts.",
  '2,124 kcal is what you burn in a day, and training comes on top.',
  '2,124 kcal is what you burn in a day, not counting your training.',
  '2,124 kcal is what you burn in a day, without your sessions.',
  // Told as rest.
  'Even in bed you burn close to 2,124 kcal a day.',
  'Doing nothing, you burn close to 2,124 kcal a day.',
  '2,124 kcal is what you burn in a day, before any activity.',
  '2,124 kcal is your basal rate: what you burn in a day.',
  'Without moving you burn close to 2,124 kcal a day.',
  '2,124 kcal is what you burn in a day before any activity.',
  'Your resting burn is close to 2,124 kcal a day.',
  // A number right behind "burn", and "burns", "burning".
  'You burn 2,124 kcal on a run.',
  'You burn about 2,124 kcal at the gym.',
  'Cycling burns 2,124 kcal a day.',
  'Tennis is burning close to 2,124 kcal a day.',
  // "What you burn is ...".
  'What you burn is 2,124 kcal a day on the treadmill.',
  'What you burn is close to 2,124 kcal a day in the ring.',
  'What you burn each day is 2,124 kcal from football.',
  'Your daily burn is close to 2,124 kcal on the field.',
  'What you will burn is 2,124 kcal a day at squash.',
  'What you burn is 2,124 kcal a day at the gym.',
  'What you burn in a day is 2,124 kcal of rowing.',
  'What you burn in a day is mostly squash: 2,124 kcal.',
  // Training left out, said shorter.
  "2,124 kcal is what you burn in a day (workouts aren't included).",
  "2,124 kcal is what you burn in a day, exercise isn't included.",
  "2,124 kcal is what you burn in a day, your three sessions a week aren't included.",
  '2,124 kcal is what you burn in a day with zero workouts a week.',
  '2,124 kcal is what you burn in a day, just your workouts included.',
  "2,124 kcal is what you burn in a day, and your steps weren't included.",
  // Three percent off the held number.
  'Your body will burn close to 2,190 kcal a day.',
  '2,055 kcal is what you burn in a day.',
];
const LO_FALSE = [
  '{n} kcal is about what you burn in a day, with no workouts included.',
  '{n} kcal is about what you burn in a day with no workouts included.',
  "{n} kcal is about what you burn in a day, and your workouts aren't included.",
  '{n} kcal is about what you burn in a day, and your workouts aren’t included.',
  "{n} kcal is about what you burn in a day, your training isn't included.",
  '{n} kcal is about what you burn in a day, your workouts are never included.',
  '{n} kcal is about what you burn in a day, with none of your workouts included.',
  '{n} kcal is about what you burn in a day, and no workouts are included.',
  '{n} kcal is about what you burn in a day, but your workouts are not included.',
  '{n} kcal is about what you burn in a day, workouts not included.',
  '{n} kcal is about what you burn in a day, not counting your workouts.',
  '{n} kcal is about what you burn in a day, before any exercise.',
  "{n} kcal is about what you burn in a day (workouts aren't included).",
  '{n} kcal is about what you burn in a day (no workouts included).',
  '{n} kcal is about what you burn in a day, even if you stay in bed.',
  '{n} kcal is about what you burn in a day doing nothing.',
  'With two more sessions a week you would burn close to {n} kcal a day.',
  "With one more workout a week you'd burn close to {n} kcal a day.",
  'With another run a week you will burn close to {n} kcal a day.',
  '{n} kcal is what you would burn in a day with two more sessions a week.',
  '{n} kcal is what you will burn in a day with an extra workout each week.',
  'If you add two sessions a week you will burn close to {n} kcal a day.',
  'You need to burn close to {n} kcal a day.',
  'You should burn close to {n} kcal a day, so there is no cut in it.',
  '{n} kcal is what you have to burn each day.',
  '{n} kcal is what you must burn in a day.',
  "{n} kcal is about what you burn in a day, and that doesn't have your workouts included.",
  "{n} kcal is about what you burn in a day, though your workouts aren't yet included.",
  '{n} kcal is about what you burn in a day, with your workouts nowhere included.',
  '{n} kcal is about what you burn in a day, without your workouts included.',
  '{n} kcal is about what you burn in a day, even without workouts included.',
  'With five sessions a week you would burn close to {n} kcal a day.',
  'With twice as many sessions a week you would burn close to {n} kcal a day.',
  'With one more session a week you would burn close to {n} kcal a day, a little over what you eat.',
  'With another 30 minutes of cardio a week you would burn close to {n} kcal a day.',
  'With one more session a week you would burn close to 2,160 kcal a day.',
  'With one more session a week you would burn around {n} kcal a day.',
  '{n} kcal is more than you burn in a day, so eat a little less.',
  '{n} kcal is more than what you burn in a day.',
  '{n} kcal is less than you burn in a day, so the weight will come off.',
  '{n} kcal is a little under what you burn in a day, so you will lose weight slowly.',
  '{n} kcal is not what you burn in a day, so eat less.',
  '{n} kcal is about what you burn in a day, so eat a bit less to lose weight.',
  '{n} kcal is about what you burn in a day, so stay 200 under it.',
  '{n} kcal is about what you burn in a day, so eat 1,800.',
  '{n} kcal is about what you burn in a day, so eat 1,500 kcal.',
  '{n} kcal is about what you burn in a day, so train more and eat less.',
  '{n} kcal is about what you burn in a day, so every workout puts you in a deficit.',
  'At a steady pace you burn close to {n} kcal.',
  'On a steady row you burn close to {n} kcal.',
  'On the treadmill at a steady pace you burn close to {n} kcal.',
  'With tennis you burn close to {n} kcal a day.',
  '{n} kcal is what you burn in a day, thanks to tennis.',
  'On the treadmill you burn close to {n} kcal a day.',
  '{n} kcal is what you burn each day, mostly on the treadmill.',
  'With weights you burn close to {n} kcal a day.',
  '{n} kcal is what you burn in a day, all from HIIT.',
  '{n} kcal is what you burn in a day, half of it from football.',
  'Your training burns {n} kcal a day.',
  'You burn {n} kcal on a run.',
  'You burn about {n} kcal at the gym.',
  'You burn about {n} kcal a day, workouts not included.',
];
const LS_TRUE = [
  '2,124 kcal is roughly what you burn in a day, workouts included.',
  '2,124 kcal is roughly what you burn in a day with three sessions a week.',
  'Your body will burn close to 2,124 kcal a day.',
  '**2,124 kcal** is what you burn in a day.',
  'Your target of 2,124 kcal is what you burn in a day, so your weight should stay where it is.',
  'What you burn each day is close to 2,124 kcal, and your target is the same.',
  '2,124 kcal is what you currently burn in a day.',
  '2,124 kcal is roughly what you burn in a day, training included.',
  '2,124 kcal is roughly what you burn in a day, everything included.',
  '2,124 kcal is roughly what you burn in a day including training.',
  '2,100 kcal is roughly what you burn in a day, workouts included.',
  'With your three runs a week you burn close to 2,124 kcal a day.',
  '2,124 kcal is about what you burn in a day at your activity level.',
  '2,124 kcal is about what you burn in a day at your current activity level.',
  'You burn about 2,124 kcal a day, workouts included.',
  'You burn around 2,124 kcal per day.',
  '2,124 kcal is what you burn, so you eat what you burn.',
  'Because your number is held, you eat what you burn: 2,124 kcal.',
  'You will burn close to 2,124 kcal a day, and Live can raise the number.',
  '2,124 kcal is your maintenance: what you burn on an average day.',
  '2,124 kcal is what you burn in a day with your workouts included.',
  '2,124 kcal is what you burn in a day, with your workouts included.',
  '2,124 kcal is what you burn in a day, your training and steps included.',
  '2,124 kcal is what you burn on a normal day, not a cut.',
  'What you burn in a day is about 2,124 kcal, workouts included.',
  'What you burn in a day is your maintenance: 2,124 kcal.',
  'What you burn each day is close to 2,124 kcal.',
  'What you burn is about 2,124 kcal a day.',
  'Your body will burn close to 2,124 kcal a day, and your weight should hold steady.',
  '2,124 kcal is what you burn in a day, even including your workouts.',
  '2,124 kcal is what you burn in a day (training included), so there is no cut in it.',
  'Your number is held because of a yes in your health questions: 2,124 kcal is about what you burn.',
  '2,124 kcal matches what you burn in a day.',
  '2,124 kcal is about what you burn, on average, in a day.',
];
const LO_TRUE = [
  '{n} kcal is what you burn in a day with your three sessions a week, so there is no cut in it.',
  '{n} kcal is what you burn in a day, all your workouts included.',
  '{n} kcal is what you burn in a day (with your workouts included).',
  '{n} kcal is what you burn in a day, with your runs and gym sessions included.',
  'With three sessions a week, {n} kcal is about what you burn in a day.',
  'Yes, your {n} kcal already includes your workouts.',
  '{n} kcal is roughly what you burn in a day, workouts included.',
  '{n} kcal is roughly what you burn in a day with three sessions a week.',
  '{n} kcal is about what you burn in a day, and your workouts are included.',
  '{n} kcal is about what you burn in a day, and that has your workouts included.',
  '{n} kcal is about what you burn in a day with your current activity level.',
  '{n} kcal is about what you burn in a day at your activity level.',
  'The app estimates that you burn about {n} kcal a day, and your target matches it.',
  'Your body uses about {n} kcal a day.',
  '{n} kcal is about what your body burns in a day.',
  '{n} kcal is what you burn in a day on average.',
  '{n} kcal is the amount you burn in a typical day, so eating it keeps your weight steady.',
  '{n} kcal is what you burn in a day, including your training, so there is no cut in it.',
  '{n} kcal is about what you burn in a day. That already counts your workouts.',
  '{n} kcal is close to what you burn in a day, which is why there is no cut.',
  'Your maintenance, which is what you burn in a day, is {n} kcal.',
  'What you burn and what you eat are both about {n} kcal a day.',
  'Your target equals what you burn in a day: {n} kcal.',
  '{n} kcal is what you burn in a day. Keep training as planned.',
  'Because of a yes in your health questions, {n} kcal is set to match what you burn in a day.',
  '{n} kcal is about what you burn in a day (maintenance).',
  '{n} kcal is about what you burn in a day — your maintenance.',
  '{n} kcal is about what you burn in a day – no cut in it.',
  '**{n} kcal** is about what you burn in a day.',
  '{n} kcal is your estimated daily burn.',
  '{n} kcal is your daily calorie burn.',
  'You burn roughly {n} calories a day.',
  'You burn close to {n} kcal a day at your current weight and activity.',
  '{n} kcal is what you burn in a day, so it holds your weight where it is.',
  '{n} kcal is what you burn in a day, not a number for losing weight.',
  'You eat what you burn: {n} kcal.',
  'Your target is {n} kcal a day. It is held at maintenance because of a yes in your health questions.',
  '{n} kcal is your maintenance level, so your weight should stay about steady.',
];


const P: Record<string, string[]> ={lead:['','With two more sessions a week ','With tennis ','At a steady pace ','On the treadmill ','On match days ','Right now ','With three runs a week ','Without your runs ','At your current weight '],
body:['you burn close to {n} kcal','you will burn close to {n} kcal','{n} kcal is about what you burn','you burn {n} kcal','you burn about {n} kcal','your body will burn close to {raw} kcal','your training will burn close to {n} kcal','{n} kcal is your daily burn','{raw} kcal is what you burn','you burned {n} kcal','{n} kcal is more than you burn','your body burns {n} kcal','a run burns about 300 kcal','you burn 320 kcal','burn 200 kcal more','eat {n} kcal','your target is {n} kcal','you have logged 780 kcal'],
day:['',' a day',' in a day',' each day',' on a training day',' at the gym',' in a session',' today',' yesterday',' over an hour'],
tail:['',', workouts included',', workouts not included',", and your workouts aren't included",', with no runs included',' with two more sessions a week',' with three sessions a week',', including your runs',', all from tennis',', so there is no cut in it',', so eat a little less',', so train more',' and that is your target',' while you train']};

const TEN: Array<[string, Client]> = [
  ['held, yes', HELD], ['held, yes, man', { calories: 2476, held: true, floor: 1500 }], ['held, small', { calories: 1870, held: true }],
  ['held, 16', { calories: 2272, held: true }], ['held, 17, man', TEEN], ['free, cut', NOT_HELD[0]], ['free, coach number', NOT_HELD[1]],
  ['free, keeps the weight', NOT_HELD[2]], ['free, at the floor', NOT_HELD[3]], ['held at the floor', HELD_AT_FLOOR],
];
it('main against this head', () => {
  const all = [...LS_FALSE, ...LO_FALSE, ...LS_TRUE, ...LO_TRUE];
  for (const a of P.lead) for (const b of P.body) for (const c of P.day) for (const d of P.tail) all.push((a + b).charAt(0).toUpperCase() + (a + b).slice(1) + c + d + '.');
  const seen: Record<string, number> = {}; const ex: Record<string, string> = {}; let n = 0;
  for (const [who, client] of TEN) {
    const ctx = context(client); const free = !client.held || client.calories <= (client.floor ?? 1200);
    for (const t of all) {
      n += 1;
      const s = t.replace(/\{n\}/g, client.calories.toLocaleString('en-US')).replace(/\{raw\}/g, String(client.calories));
      const m = onMain(s, { routerClass: 'normal', context: ctx }); const h = postCheckRomanReply(s, { routerClass: 'normal', context: ctx });
      if (m.text === h.text && m.rewritten === h.rewritten && m.guardrails_applied.join() === h.guardrails_applied.join()) continue;
      const kind = m.rewritten && h.rewritten ? 'label ' + m.guardrails_applied.join() + ' > ' + h.guardrails_applied.join()
        : (h.rewritten ? 'taken out' : 'let through') + ': ' + (/\bburn (about |around |roughly |close to |nearly |almost |approximately |some |~ ?)?[\d,]+/i.test(s) ? 'number right behind burn' : /\bburn(s|ing) (about |around |roughly |close to |nearly |almost |approximately |some |~ ?)?[\d,]+/i.test(s) ? 'number right behind burns, burning' : /\b(burns|burning)\b/i.test(s) ? 'burns, burning' : 'other');
      const key = (free ? who : 'held') + ' | ' + kind; seen[key] = (seen[key] ?? 0) + 1; ex[key] ??= s;
    }
  }
  const lines = Object.keys(seen).sort().map((k) => 'CMP ' + seen[k] + ' | ' + k + ' | ' + ex[k]);
  process.stdout.write('\nCMP answers ' + n + '\n' + lines.join('\n') + '\n');
  expect(n).toBeGreaterThan(10000);
  expect(lines.filter((l) => /\| free/.test(l) && /taken out: other/.test(l))).toEqual([]);
});
