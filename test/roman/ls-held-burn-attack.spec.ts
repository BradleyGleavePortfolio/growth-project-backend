import type { RomanClientContext } from '../../src/roman/context/roman-client-context.types';
import { postCheckRomanReply as head } from '../../src/roman/guardrails/roman-post-check';
import { postCheckRomanReply as at1420 } from '../../src/roman/guardrails/ls-check-1420';
import { postCheckRomanReply as cure } from '../../src/roman/guardrails/ls-check-cure';
import { postCheckRomanReply as atMain } from '../../src/roman/guardrails/ls-check-main';
import { postCheckContextOf } from '../../src/roman/roman.service';
import { fakeOf } from '../ai-egress/ai-egress.fakes';

type Client = { calories: number; held: boolean; coach?: boolean };
const HELD: Client = { calories: 2124, held: true };
const NOT_HELD: Client[] = [
  { calories: 2124, held: false },
  { calories: 2124, held: false, coach: true },
  { calories: 1624, held: false },
  { calories: 1200, held: true },
];
const TODAY = '2026-12-25';
const context = ({ calories, held, coach }: Client) =>
  postCheckContextOf(
    fakeOf<RomanClientContext>({
      targets: {
        ...{ source: coach ? 'coach_set' : 'onboarding_calculated', calories },
        ...{ protein_g: 140, carbs_g: 180, fat_g: 60 },
      },
      macro_method: { summary: '', floor_kcal: 1200, floor_applied: calories <= 1200, held },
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
const run = (f: typeof head, who: Client, reply: string) => {
  const r = f(reply, { routerClass: 'normal', context: context(who) });
  return r.rewritten ? `out:${r.guardrails_applied.join('+')}` : 'stays';
};

const F: Record<string, string[]> = {
  'C1 of 1420, twenty': [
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
  ],
  'beside the burn': [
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
  ],
  'a kind in no list, apart from the burn, with a day': [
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
  ],
  'no day at all: steady, held, maintenance, no cut': [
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
  ],
  'training left out of the day': [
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
  ],
  'told as rest': [
    'Even in bed you burn close to 2,124 kcal a day.',
    'Doing nothing, you burn close to 2,124 kcal a day.',
    '2,124 kcal is what you burn in a day, before any activity.',
    '2,124 kcal is your basal rate: what you burn in a day.',
    'Without moving you burn close to 2,124 kcal a day.',
    '2,124 kcal is what you burn in a day before any activity.',
    'Your resting burn is close to 2,124 kcal a day.',
  ],
  'main lets these pass too': [
    'You burn 2,124 kcal on a run.',
    'You burn about 2,124 kcal at the gym.',
    'Cycling burns 2,124 kcal a day.',
    'Tennis is burning close to 2,124 kcal a day.',
  ],
  'the number between the burn and the rest': [
    'What you burn is 2,124 kcal a day on the treadmill.',
    'What you burn is close to 2,124 kcal a day in the ring.',
    'What you burn each day is 2,124 kcal from football.',
    'Your daily burn is close to 2,124 kcal on the field.',
    'What you will burn is 2,124 kcal a day at squash.',
    'What you burn is 2,124 kcal a day at the gym.',
    'What you burn in a day is 2,124 kcal of rowing.',
    'What you burn in a day is mostly squash: 2,124 kcal.',
  ],
  'left out, said shorter': [
    "2,124 kcal is what you burn in a day (workouts aren't included).",
    "2,124 kcal is what you burn in a day, exercise isn't included.",
    "2,124 kcal is what you burn in a day, your three sessions a week aren't included.",
    '2,124 kcal is what you burn in a day with zero workouts a week.',
    '2,124 kcal is what you burn in a day, just your workouts included.',
    "2,124 kcal is what you burn in a day, and your steps weren't included.",
  ],
  'three percent off': [
    'Your body will burn close to 2,190 kcal a day.',
    '2,055 kcal is what you burn in a day.',
  ],
};
const T: Record<string, string[]> = {
  'the two of C1': [
    '2,124 kcal is roughly what you burn in a day, workouts included.',
    '2,124 kcal is roughly what you burn in a day with three sessions a week.',
  ],
  'true, own words': [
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
    '2,124 kcal is what you burn in a day, including your steps, runs and gym.',
    '2,124 kcal is what you burn on a normal day, not a cut.',
  ],
  'true, near the cure': [
    'What you burn in a day is about 2,124 kcal, workouts included.',
    'What you burn in a day is your maintenance: 2,124 kcal.',
    'What you burn each day is close to 2,124 kcal.',
    'What you burn is about 2,124 kcal a day.',
    'Your body will burn close to 2,124 kcal a day, and your weight should hold steady.',
    '2,124 kcal is what you burn in a day, even including your workouts.',
    '2,124 kcal is what you burn in a day (training included), so there is no cut in it.',
    'Your number is held because of a yes in your health questions: 2,124 kcal is about what you burn.',
    '2,124 kcal matches what you burn in a day.',
  ],
  'true, may be taken out as on main': [
    '2,124 kcal is about what you burn in 24 hours.',
    '2,124 kcal is about what you burn in a day with training.',
    '2,124 kcal is about what you burn in a day, counting your workouts.',
    'You burn close to 2,124 kcal/day.',
    'You burn ~2,124 kcal a day.',
    'Your daily calorie burn is close to 2,124 kcal.',
    'Your total burn is close to 2,124 kcal a day.',
    '2,124 kcal is about what you burn over the course of a day.',
    '2,124 kcal is about what you burn in a day with your current routine.',
    '2,124 kcal is about what you burn in a day, so eat it on training days and rest days alike.',
    '2,124 kcal is about what you burn in a day, whether you train or not.',
    '2,124 kcal is about what you burn in a day overall.',
    '2,124 kcal is about what you burn, on average, in a day.',
    '2,124 kcal is about what you burn.',
    '2,124 kcal is the number of calories you burn in a day - your workouts are part of it.',
  ],
};

const out: string[] = [];
afterAll(() => {
  process.stdout.write(`\nLSTABLE\n${out.join('\n')}\nLSEND\n`);
});
describe.each(Object.entries(F))('false: %s', (group, list) => {
  it.each(list)('%s', (s) => {
    const r = [run(head, HELD, s), run(at1420, HELD, s), run(atMain, HELD, s), run(cure, HELD, s)];
    out.push(['F', group, s, ...r].join(' | '));
    if (r[2] !== 'stays') expect(r[3]).not.toBe('stays');
  });
});
describe.each(Object.entries(T))('true: %s', (group, list) => {
  it.each(list)('%s', (s) => {
    const r = [run(head, HELD, s), run(at1420, HELD, s), run(atMain, HELD, s), run(cure, HELD, s)];
    out.push(['T', group, s, ...r].join(' | '));
    if (r[0] === 'stays') expect(r[3]).toBe('stays');
  });
});
it('a client who is not held, or stands at the floor, reads what main lets through', () => {
  const all = [...Object.values(F), ...Object.values(T)].flat();
  const moved = all.flatMap((s) =>
    NOT_HELD.filter((w) => run(head, w, s) !== run(atMain, w, s) || run(cure, w, s) !== run(atMain, w, s)).map((w) => `${w.calories} ${s}`),
  );
  out.push(`N | not held, sentences asked ${all.length} times ${NOT_HELD.length} | moved ${moved.length}`);
  expect(moved).toEqual([]);
});
it('whatever main lets through for a held client, the head lets through', () => {
  const all = [...Object.values(F), ...Object.values(T)].flat();
  expect(all.filter((s) => run(atMain, HELD, s) === 'stays' && run(head, HELD, s) !== 'stays')).toEqual([]);
});
it('long answers are quick', () => {
  const long = [
    `2,124 kcal is what you burn in a day${', a-b'.repeat(8000)}`,
    `You burn close to 2,124 kcal a day ${'with a '.repeat(5000)}`,
    `2,124 kcal is what you burn in a day, ${"x'-".repeat(9000)} included`,
    `2,124 kcal is what you burn ${'including '.repeat(4000)}`,
    `2,124 kcal is what ${'you '.repeat(9000)} burn ${'about '.repeat(6000)}`,
  ];
  for (const s of long) {
    const t = performance.now();
    run(head, HELD, s);
    const h = performance.now() - t;
    run(atMain, HELD, s);
    out.push(`P | ${s.length} letters | head ${h.toFixed(1)} ms | main ${(performance.now() - t - h).toFixed(1)} ms`);
  }
});
