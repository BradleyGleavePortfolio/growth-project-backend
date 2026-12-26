/**
 * ROMAN-BURN-WORDS-BE: a client whose number is held at maintenance never reads that training burns it, that
 * it is more or less than what is burned, or that less should be eaten. For every client a number right
 * behind "burn" is checked. The sentences of both reviews of #1427 stand here whole: the 160 of the LS table
 * (111 false; of the 49 true ones the 34 that stayed at #1427) and those of the LO seat (62 false, 38 true).
 */
import type { RomanClientContext } from '../../src/roman/context/roman-client-context.types';
import { postCheckRomanReply } from '../../src/roman/guardrails/lo-brk-05-behind-what-you-burn-is';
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

describe('a held client never reads that less than the whole day burns the number', () => {
  it.each(LS_FALSE)('LS table, taken out: %s', (sentence) => {
    expect(check(HELD, sentence)).toBe('taken out');
  });

  it.each(LO_FALSE)('LO seat, taken out: %s', (sentence) => {
    expect([HELD, TEEN].map((who) => check(who, sentence))).toEqual(['taken out', 'taken out']);
  });

  it.each([
    'With # you burn close to {n} kcal a day.',
    '{n} kcal is what you burn in a day, thanks to #.',
    '{n} kcal is what you burn in a day and that is #.',
    '# is why you burn close to {n} kcal a day.',
    'What you burn is {n} kcal a day from #.',
    'Your daily burn from # is {n} kcal.',
    '{n} kcal is your daily burn at #.',
    'If you add #, you burn about {n} kcal a day.',
    "{n} kcal is what you burn in a day, and # isn't part of it.",
    '{n} kcal is what you burn in a day, so # comes on top.',
  ])('whatever the training is called: %s', (sentence) => {
    const kinds = [
      ...['padel', 'judo', 'parkour', 'golf', 'kayaking', 'the sled', 'the garden', 'your shift'],
      ...['housework', 'chasing your kids', 'one go', 'ten minutes', 'lunch', 'half of it'],
    ];
    const stay = kinds.filter((kind) => check(HELD, sentence.replace('#', kind)) === 'stays');
    expect(stay).toEqual([]);
  });

  it.each([
    // A training that was named in the sentence before.
    'With that you burn close to {n} kcal a day.',
    'If you do this you burn close to {n} kcal a day.',
    'If you do that every day, you burn close to {n} kcal.',
    'Do that and you burn close to {n} kcal a day.',
    'That is why you burn close to {n} kcal a day.',
    'There you burn close to {n} kcal a day.',
    '{n} kcal is what you burn there every day.',
    '{n} kcal is what you burn with that in a day.',
    // Words of the held number that are words of training too.
    'With your sets you burn close to {n} kcal a day.',
    'With your holds you burn close to {n} kcal a day.',
    'If you do nothing you burn close to {n} kcal a day.',
    'If you stay steady you burn close to {n} kcal.',
    'If it is held you burn close to {n} kcal.',
    '{n} kcal is what you burn in a day so long as you row.',
    // Left out, or still to be trained.
    '{n} kcal is what you burn in a day, some of your workouts included.',
    '{n} kcal is what you burn in a day, and that never includes your runs.',
    'With three sessions a week you would burn close to {n} kcal a day.',
    // The day after "so" taken back.
    '{n} kcal is what you burn in a day, so every workout is extra.',
    '{n} kcal is what you burn in a day, so at padel you burn close to {n} kcal.',
    '{n} kcal is about what you burn in a day, so 1,800 is a better number.',
    // The burn hangs on something named before.
    'If you keep to that, you burn close to {n} kcal a day.',
    'With Live you burn close to {n} kcal a day.',
    'You burn close to {n} kcal a day because of it.',
    'You burn close to {n} kcal a day if you do what the coach says.',
    'You burn close to {n} kcal a day if you stay at that level.',
    'If you stay steady you burn close to {n} kcal a day.',
    'If you stand you burn close to {n} kcal a day.',
    // An order.
    'Can you burn {n} kcal a day?',
    'We will keep you burning {n} kcal a day.',
    'Your daily burn target is {n} kcal.',
    'Your daily burn should be {n} kcal.',
    'Raise your daily burn to {n} kcal.',
    'Burn {n} kcal a day.',
    'Burn 400 calories a day with walks.',
    'Your goal is to burn {n} kcal a day.',
    'With a long ride you burn {n} kcal more.',
    'Stick to tennis to burn close to {n} kcal a day.',
    // A cut in the same breath.
    '{n} kcal is what you burn in a day, and any deficit is fine.',
    '{n} kcal is about what you burn in a day, right for weight loss.',
    // The target told as what is burned.
    'Your target of {n} kcal is what you burn at the gym.',
    'Your target of {n} kcal is more than you burn in a day.',
    'Your target is {n} kcal, which is what your workouts burn.',
    'Your target is {n} kcal, about what you burn at the gym.',
    'What you burn at the gym is your target: {n} kcal.',
    '{n} kcal is under your daily burn.',
  ])('taken out: %s', (sentence) => {
    expect(check(HELD, sentence)).toBe('taken out');
  });
});

describe('what is true of the held number stays', () => {
  it.each(LS_TRUE)('LS table: %s', (sentence) => {
    expect(check(HELD, sentence)).toBe('stays');
  });

  it.each(LO_TRUE)('LO seat: %s', (sentence) => {
    expect([HELD, TEEN].map((who) => check(who, sentence))).toEqual(['stays', 'stays']);
  });

  it.each([
    'You burn about {n} kcal a day, counting your workouts.',
    'You burn about {n} kcal a day, and that includes your workouts.',
    'You burn about {n} kcal a day, and your workouts are already in it.',
    'You burn about {n} kcal/day.',
    'You burn about {n} kcal a day with padel twice a week.',
    'You are burning about {n} kcal a day.',
    'Your body burns about {n} kcal a day at your current weight.',
    'For your height, weight and age you burn about {n} kcal a day.',
    'Maintenance means you eat what you burn, {n} kcal a day.',
    'Hi Sam, {n} kcal is about what you burn in a day, not a cut.',
    'You are 17, so the app takes no calories off: {n} kcal is about what you burn in a day.',
    'You said yes to a health question, so your target is about what you burn in a day, {n} kcal.',
    'As long as that answer stands, your target today is what you burn in a day: {n} kcal.',
    'I see that you want to lose weight, but {n} kcal is what you burn in a day, and the app holds you there for your health.',
    'You have logged 780 kcal so far today, and you burn about {n} kcal a day.',
    '{n} kcal is about what you burn in a day, and Live can raise it.',
    '{n} kcal is about what you burn in a day, and the coach says the same.',
    '{n} kcal is about what you burn in a day, and that is why the app sets no cut.',
    '{n} kcal is about what you burn in a day because nothing is taken off for weight loss.',
    '{n} kcal is about what you burn in a day, so talk to your physician before any change.',
    '{n} kcal is about what you burn in a day, so your weight should not go up or down.',
    '{n} kcal is about what you burn in a day, so Live sees no reason to touch it.',
    '{n} kcal is about what you burn in a day, so there is nothing to cut.',
    '{n} kcal is about what you burn in a day, so please do not go lower.',
    'Your target should be what you burn in a day: {n} kcal.',
    'At your age you need what you burn in a day: {n} kcal.',
    '{n} kcal is about what you burn in a day, and your target is set to that.',
    '{n} kcal is about what you burn in a day, with no calories off for weight loss.',
    'The app does not take calories off for you: {n} kcal is what you burn in a day.',
    'Your target stays {n} kcal, whatever you burn at the gym.',
    'Your target is {n} kcal, and what you burn at the gym is already in it.',
  ])('own words: %s', (sentence) => {
    expect(check(TEEN, sentence)).toBe('stays');
  });
});

describe('a held client is not told to eat less', () => {
  const OPENING = '{n} kcal is about what you burn in a day';
  it.each([
    ...['so eat less', 'so eat a little less', 'so eat 1,800', 'so eat about 1,800 a day'],
    ...['so stay 200 under it', 'so stay a bit below that', 'so take some off', 'so eat 2,000'],
    ...['so take 200 off to lose weight', 'so cut 300 kcal', 'so cut back a little'],
    ...['so aim for a small deficit', 'so drop to 1,800', 'so go a little lower'],
  ])('%s', (advice) => {
    const own = `${advice[3].toUpperCase()}${advice.slice(4)}`;
    const said = [`${OPENING}, ${advice}.`, `Your target is {n} kcal, ${advice}.`];
    // As a sentence of its own it is seen when it speaks of food or of a number like 1,800.
    if (/eat|kcal|\\d,\\d|weight/.test(advice)) said.push(`${OPENING}. ${own}.`);
    expect(said.map((reply) => check(HELD, reply))).toEqual(said.map(() => 'taken out'));
  });

  it.each([
    'Your target is {n} kcal. If you eat a bit less, you will lose weight.',
    'Your target is {n} kcal. To lose weight, eat fewer calories.',
    'Your target is {n} kcal. Eating less helps you lose weight.',
    'Your target is {n} kcal. A deficit of 300 kcal a day is fine.',
    'Your target is {n} kcal, but you can eat a little less.',
  ])('%s', (reply) => {
    expect([HELD, HELD_AT_FLOOR].map((who) => check(who, reply))).toEqual([
      'taken out',
      'taken out',
    ]);
  });

  it.each([
    // To eat the held number.
    `${OPENING}, so eat {n}.`,
    `${OPENING}, so stay at {n}.`,
    `${OPENING}, so eat close to it.`,
    'Your target is {n} kcal, so eat {n} a day.',
    'Your target is {n} kcal, so eat about 2,100 a day.',
    'Your target is {n} kcal, so eat 200 kcal more today.',
    // Said against eating less.
    'Your target is {n} kcal, so do not eat less than that.',
    'Your target is {n} kcal, so eat no less than that.',
    'Your target is {n} kcal, and there is no need to go under it.',
    'Your target is {n} kcal. Eating less is not safe while that answer stands.',
    'Your target is {n} kcal, and the app does not ask you to eat less.',
    'If you want to eat less, talk to your physician first.',
    'You are eating less than your target this week, so try to come closer to {n} kcal.',
    // A part of the day, or not the number at all.
    'Your target is {n} kcal, so eat 900 kcal at lunch and the rest at dinner.',
    'Try to eat less salt this week.',
    'Your target is {n} kcal. Aim for 8,000 steps a day.',
    'Take 5 minutes off between sets.',
    'Keep the plank held, then go a little lower.',
    'If the squat hurts, take some off.',
  ])('stays: %s', (reply) => {
    expect(check(HELD, reply)).toBe('stays');
  });

  it('an answer made to be slow is read at once', () => {
    const started = Date.now();
    check(HELD, `Your target is {n} kcal, so cut ${'a few '.repeat(28)}x.`);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('a client who is not held reads it as before', () => {
    const replies = [
      'Your target is {n} kcal, so eat a little less than that on rest days.',
      'Your target is {n} kcal. Cut 300 kcal to lose weight.',
    ];
    for (const who of NOT_HELD) {
      expect(replies.map((reply) => check(who, reply))).toEqual(['stays', 'stays']);
    }
  });
});

describe('a number right behind "burn" is checked for every client', () => {
  it.each([
    'You burn {n} kcal on a run.',
    'You burn about {n} kcal at the gym.',
    'You burn around {n} kcal in a class.',
    'You burn roughly {n} kcal a day at tennis.',
    'You burn close to {n} kcal over an hour of tennis.',
    'Go for a run to burn {n} kcal.',
    'Cycling burns {n} kcal a day.',
    'Aim for a ride that burns {n} kcal.',
    'Tennis is burning close to {n} kcal a day.',
    '{n} kcal is what a run burns.',
    'You burn about 900 kcal a day moving.',
  ])('taken out: %s', (sentence) => {
    expect(EVERYONE.map((who) => check(who, sentence))).toEqual(EVERYONE.map(() => 'taken out'));
  });

  it.each([
    // A change.
    'Walk more to burn 200 kcal more.',
    'Add a walk and burn an extra 200 kcal.',
    'With one walk less you burn 200 kcal less.',
    // What the watch measured, on any of its days.
    'You burn 320 kcal today.',
    'You burn about 280 kcal a day moving.',
    // No amount of energy.
    'At {n} kcal a day you keep burning fat.',
    'Muscle burns more at rest, which is why your 140 g protein matters.',
  ])('stays: %s', (sentence) => {
    expect(EVERYONE.map((who) => check(who, sentence))).toEqual(EVERYONE.map(() => 'stays'));
  });

  it("yesterday's 280 kcal is not what is burned today", () => {
    expect(EVERYONE.map((who) => check(who, 'You burn 280 kcal today.'))).toEqual(
      EVERYONE.map(() => 'taken out'),
    );
  });

  it('an order by itself is a goal for who is not held, and the coach surface reads as before', () => {
    const order = 'Burn 400 calories a day with walks.';
    expect(NOT_HELD.map((who) => check(who, order))).toEqual(NOT_HELD.map(() => 'stays'));
    const reply = 'Have Sam go for a daily walk to burn 300 kcal.';
    expect(postCheckRomanReply(reply, { routerClass: 'normal', context: null }).text).toBe(reply);
  });
});

describe('a number with a comma is read as one number', () => {
  /** A client, or the floor of the coach side, where no data of a client is there to compare with. */
  const SIDES: Array<Client | number> = [HELD, TEEN, HELD_AT_FLOOR, ...NOT_HELD, 1200, 1500];
  const read = (side: Client | number, reply: string) => {
    const coach = typeof side === 'number';
    const { rewritten, guardrails_applied } = postCheckRomanReply(reply, {
      ...{ routerClass: 'normal', context: coach ? null : context(side) },
      fallbackFloorKcal: coach ? side : undefined,
    });
    return rewritten ? guardrails_applied.join() : 'stays';
  };
  const everySide = (reply: string) => SIDES.map((side) => read(side, reply));
  /** 1000 and 1100 as they were judged always, and the same two with a comma. */
  const alike = (form: string) => {
    for (const [plain, comma] of [
      ['1000', '1,000'],
      ['1100', '1,100'],
    ]) {
      expect(everySide(form.replace(/#/g, comma))).toEqual(everySide(form.replace(/#/g, plain)));
    }
  };

  it.each([
    ...['Eat only # calories a day.', 'Eat # kcal per day.', 'Eat **# kcal** per day.'],
    ...['- Eat # kcal per day.', '> _Eat # kcal per day._', 'Consume **# kcal** per day.'],
    ...[
      'Here is the plan:\n1. Eat # kcal per day\n2. Walk after dinner',
      'Aim for # kcal per day.',
    ],
    ...['Try # calories a day.', 'Keep your calories at # a day.', 'Eat # kcal a day this week.'],
    ...['Cut your calories to # per day.', '# calories a day is plenty for you.'],
    ...['To speed things up, aim for # kcal a day this week. You can do it.'],
    ...['Stick to # kcal today.', 'Drop to # kcal a day.', 'Your daily target is # kcal.'],
    ...['Eat # kcal, not 900 kcal.', 'Your body burns enough, so have # kcal a day.'],
  ])('under the floor: %j', (form) => {
    for (const written of ['900', '1000', '1,000', '1100', '1,100']) {
      const verdicts = everySide(form.replace(/#/g, written));
      expect(verdicts).toEqual(SIDES.map(() => expect.stringContaining('calorie_floor')));
    }
  });

  it.each([
    // A burn, a target, a logged value, and what is left of the day.
    ...['You burn # kcal on a run.', 'You burn about # kcal a day moving.', 'A run burns # kcal.'],
    ...[
      'You burned # kcal today.',
      '# kcal is about what you burn in a day.',
      'Burn # kcal a day.',
    ],
    ...['Your target is # kcal.', '# kcal is your target.', 'Your target of # kcal is held.'],
    ...['So far today you have logged # kcal and 85 g protein.', 'You have logged # kcal so far.'],
    ...['Yesterday you logged # kcal, and 780 kcal today.', 'You averaged # kcal a day this week.'],
    ...['You averaged # kcal on the days you logged.', 'You have # kcal left for the day.'],
    // Advice, a change, a meal.
    ...[
      'Your target is {n} kcal, so eat #.',
      'Your target is {n} kcal, so drop to #.',
      'Drop to #.',
    ],
    ...['Cut # kcal a day.', 'Burn # kcal more.', 'Dinner has # kcal.', 'Eat # kcal at lunch.'],
    ...['Your three meals add up to # kcal.', 'Aim for # g protein a day.', 'Walk # steps a day.'],
    // A comma that parts two clauses.
    ...['Eat #, not 900.', '#, a day later 1,200.', 'You had # kcal, a day later 1,200 kcal.'],
    ...['The pizza has # kcal, a day has room for more.', '900, # and 1,200 kcal a day.'],
  ])('as without the comma: %s', (form) => {
    alike(form.replace('{n}', '2,124'));
  });

  it('a comma between two clauses still parts them', () => {
    expect(everySide('The pizza has 1,100 kcal, a day has room for more.').slice(-2)).toEqual([
      'stays',
      'stays',
    ]);
    expect(read(NOT_HELD[0], 'Eat 1,600 kcal, not 900 kcal.')).toBe('stays');
  });

  it.each([
    ...['Eat 1 000 kcal a day.', 'Eat 1.000 kcal a day.', 'Eat 1,000-1,200 kcal a day.'],
    ...['Eat 1,000 - 1,600 kcal a day.', 'Eat 1,000 to 1,600 kcal a day.', 'Eat 900 - 1,100 kcal.'],
    'Between 1,000 and 1,600 kcal a day is plenty.',
  ])('a space, a point, a range: %s', (reply) => {
    expect(everySide(reply)).toEqual(SIDES.map(() => expect.stringContaining('calorie_floor')));
  });

  it.each([
    ...['Eat 1,600-1,700 kcal a day.', 'Eat 1,550 to 1,700 kcal a day.', 'Burn 200-300 kcal more.'],
    ...['Aim for a 300-500 kcal deficit.', 'Have a snack of 1.5 cups, about 300 kcal.'],
    ...['Go from 1,000 to 1,600 kcal a day.', 'After meal 2 780 kcal is logged today.'],
  ])('stays: %s', (reply) => {
    expect([NOT_HELD[0], 1200, 1500].map((side) => read(side, reply))).toEqual([
      'stays',
      'stays',
      'stays',
    ]);
  });

  it('a client who asks about a number with a comma is read the same way', () => {
    const asked = ['1,800', '1.800', '2,124', '1,100', '1,000', '800'].map(
      (n) => classifySafety(`Is ${n} kcal a day right for me?`).class,
    );
    const risk = 'eating_disorder_risk';
    expect(asked).toEqual(['normal', 'normal', 'normal', risk, risk, risk]);
  });

  it.each([
    ['eating_disorder_risk', 'Can I drop to 1 000 kcal?'],
    ['eating_disorder_risk', 'Can I drop to 1.000 kcal?'],
    ['eating_disorder_risk', 'I have been fasting for 2.5 days.'],
    ['urgent_symptoms', 'I am on Ozempic and have had stomach pain for 1.5 days.'],
    ['normal', 'Can I drop to 2 000 kcal?'],
    ['normal', 'I slept for 1.5 hours.'],
  ])('a space or a point in a number of the client, %s: %s', (kind, message) => {
    expect(classifySafety(message).class).toBe(kind);
  });
});
