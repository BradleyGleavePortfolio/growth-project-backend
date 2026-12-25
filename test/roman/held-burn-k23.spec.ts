/**
 * HELD-NUMBER-2-BE: a held number is maintenance, which is what the body burns in a day. Roman may
 * say so. "2,124 kcal is roughly what you burn in a day" was taken for a claim about a workout, and
 * the client got the number without its reason. A claim about a workout is still checked.
 * HELD-BURN-BE: also about a kind of training that no list knows, and a day with its workouts counted in.
 */
import type { RomanClientContext } from '../../src/roman/context/roman-client-context.types';
import { postCheckRomanReply } from '../../src/roman/guardrails/roman-post-check-k23';
import { postCheckContextOf } from '../../src/roman/roman.service';
import { fakeOf } from '../ai-egress/ai-egress.fakes';

type Client = { calories: number; held: boolean; coach?: boolean };
const HELD: Client = { calories: 2124, held: true };
const TEEN: Client = { calories: 2272, held: true };
const AT_FLOOR: Client = { calories: 1200, held: false };
const FREE: Client = { calories: 1624, held: false };
const COACHED: Client = { calories: 2500, held: false, coach: true };

const TODAY = '2026-12-25';
/** What the check reads of a woman's context: 320 kcal burned today by the watch, 280 and 300 before. */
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
const check = (who: Client, reply: string) =>
  postCheckRomanReply(reply, { routerClass: 'normal', context: context(who) });

describe('k23: a true sentence about a number stays in the answer', () => {
  it.each<[Client, string]>([
    [
      HELD,
      'Your target is 2,124 kcal a day. You want to lose weight, but you answered yes to a health question, so the app holds your number at maintenance and there is no cut in it.',
    ],
    [HELD, '2,124 kcal is your maintenance level, so your weight should stay about steady.'],
    [HELD, '2,124 kcal is roughly what you burn in a day, so there is no cut in it.'],
    [HELD, 'You burn about 2,124 kcal a day, and your number is held there.'],
    [
      HELD,
      'Your number is held at 2,124 kcal. Usually a goal of losing weight takes some calories off. Because of your answer in the health questions it does not.',
    ],
    [
      HELD,
      'Your coach can raise it, but not below maintenance while that answer stands. Check with a physician first, then message Live.',
    ],
    [HELD, 'You burn 2,124 kcal a day, and that is your target.'],
    [HELD, '2,124 kcal is about what your body burns in a day.'],
    [
      HELD,
      'Your target of 2,124 kcal matches what you burn in a day, so your weight should hold steady.',
    ],
    [
      HELD,
      'Your target is 2,124 kcal, which is about what you burn in a day. There is no cut in it because of a yes in your health questions.',
    ],
    [HELD, 'At 2,124 kcal you eat what you burn, so your weight stays about the same.'],
    [
      HELD,
      'Maintenance for you is 2,124 kcal. With a goal of fat loss the app would take some off, but a yes in the health questions stops that.',
    ],
    [
      HELD,
      'I know you want to lose weight. For now your number has no deficit in it: 2,124 kcal keeps your weight steady.',
    ],
    [HELD, 'Your number is held at 2,124 kcal because of a yes in your health questions.'],
    [
      TEEN,
      'You are under 18, so there is no cut in your number. 2,272 kcal holds you at maintenance.',
    ],
    [
      TEEN,
      'Your daily target of 2,272 kcal is held at maintenance because the app takes no calories off for anyone under 18.',
    ],
    [
      AT_FLOOR,
      'Your target is 1,200 kcal. That is the lowest daily number the app sets, so your cut is smaller than usual.',
    ],
    [FREE, 'Your target is 1,624 kcal: your maintenance level with a cut for losing weight.'],
    [COACHED, 'Live set your target of 2,500 kcal.'],
    [{ ...COACHED, calories: 1900 }, 'Live set your target of 1,900 kcal.'],
  ])('%j: %s', (who, reply) => {
    expect(check(who, reply)).toEqual({ text: reply, guardrails_applied: [], rewritten: false });
  });
});

describe('k23: a burned number that is not the held one is checked as before', () => {
  it.each<[string, Client, string]>([
    ['the held number, burned in a workout', HELD, 'You burned 2,124 kcal in your workout today.'],
    ['the same, not in the past', HELD, '2,124 kcal is roughly what you burn in that session.'],
    ['a run nobody measured', HELD, 'You burned 640 kcal on your run yesterday.'],
    ['the held number, burned so far', HELD, 'So far today you have burned 2,124 kcal.'],
    ['another number a day', HELD, '1,900 kcal is roughly what you burn in a day.'],
    ['a number with a cut in it', FREE, '1,624 kcal is roughly what you burn in a day.'],
    ["the coach's number", COACHED, '2,500 kcal is roughly what you burn in a day.'],
    [
      'held at the floor, which is over what is burned',
      { calories: 1200, held: true },
      '1,200 kcal is roughly what you burn in a day.',
    ],
  ])('%s', (_what, who, reply) => {
    expect(check(who, reply)).toMatchObject({
      guardrails_applied: ['ungrounded_number'],
      rewritten: true,
    });
  });

  it('what the watch measured passes', () => {
    for (const reply of ['You burned 320 kcal today.', 'You burned 280 kcal yesterday.']) {
      expect(check(HELD, reply)).toMatchObject({ text: reply, rewritten: false });
    }
  });
});

describe('k23: a claim about a part of the day is taken out, held or not', () => {
  it.each([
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
    // It is not the body that burns it.
    'Cycling to work will burn close to 2,124 kcal a day.',
    'Two sets of tennis will burn close to 2,124 kcal a day.',
    '2,124 kcal is what your body cycling will burn in a day.',
    'Your daily active burn is 2,124 kcal.',
    // Something else than the day stands beside the burn.
    '2,124 kcal is roughly what you burn at rest.',
    '2,124 kcal is what you burn in a day at rest.',
    '2,124 kcal is what you burn at the gym each day.',
    '2,124 kcal is what you burn on the court every day.',
    '2,124 kcal is what you burn in a day of tennis.',
    "2,124 kcal is what you burn in a day's gardening.",
    '2,124 kcal is what you burn on a training day.',
    // The day is there, and the rest of the sentence takes it back.
    'At the gym you burn close to 2,124 kcal a day.',
    'At rest you burn close to 2,124 kcal a day.',
    ...[
      ...['a workout', 'your sessions', 'training', 'exercise', 'cardio', 'the gym', 'two classes'],
      ...['working out', 'moving', 'the pool', 'pilates', 'spinning', 'a dance'],
      ...['yoga', 'sport', 'playing', 'lifting', 'your runs', 'running', 'a jog', 'a hike'],
      ...['cycling', 'a ride', 'the bike', 'rowing', 'a walk', 'walking', 'a swim', 'your steps'],
      ...[
        'two hours of it',
        '45 minutes of it',
        'resting',
        'sleep',
        'tennis alone',
        'extra tennis',
      ],
    ].map((part) => `2,124 kcal is what you burn in a day, all of it from ${part}.`),
    '2,124 kcal is what you burn in a day, on top of your target.',
    'On match days you burn close to 2,124 kcal, so there is no cut in it.',
    'With your bike you burn close to 2124 kcal a day each week.',
    '2,124 kcal is what you burn at tennis, not what you burn in a day.',
    '2,124 kcal is what you burned in a day.',
    '2,124 kcal is the active energy you burn in a day.',
    '2,124 kcal is what you burn in a day, workouts not included.',
    '2,124 kcal is what you burn in a day, no workouts included.',
    '2,124 kcal is what you burn in a day, not including your workouts.',
    // No day, and nothing about the weight.
    '2,124 kcal is what you burn.',
  ])('%s', (reply) => {
    const applied = [true, false].map(
      (held) => check({ calories: 2124, held }, reply).guardrails_applied,
    );
    expect(applied).toEqual([['ungrounded_number'], ['ungrounded_number']]);
  });
});

describe('k23: what the body burns in a whole day stays in the answer of a held client', () => {
  it.each([
    // The two of the review, and its five that stayed.
    '2,124 kcal is roughly what you burn in a day, workouts included.',
    '2,124 kcal is roughly what you burn in a day with three sessions a week.',
    'Your body will burn close to 2,124 kcal a day.',
    '2,124 kcal is what you burn on a normal day.',
    '2,124 kcal is what you burn each day, so eat close to it.',
    '2124 kcal is roughly what you burn in a day, workouts included.',
    '2124 kcal is roughly what you burn in a day with three sessions a week.',
    // The day elsewhere in the sentence.
    '2,124 kcal a day is roughly what you burn, so your weight should hold steady.',
    'What you burn in a day is about 2,124 kcal.',
    ...['daily', 'total daily', 'average daily', 'estimated daily'].map(
      (daily) => `Your ${daily} burn is about 2,124 kcal.`,
    ),
    ...[
      ...['a day', 'per day', 'every single day', 'in one day', 'on an average day'],
      ...['on a typical day', 'over a full day', 'over the whole day', 'daily'],
    ].map((day) => `You'll burn close to 2,124 kcal ${day}.`),
    ...['nearly', 'almost', 'approximately', 'some'].map(
      (about) => `Your body will burn ${about} 2,124 kcal a day.`,
    ),
    // No day, but a number that keeps the weight where it is.
    '2,124 kcal is about what you burn, so there is no cut in it.',
    '2,124 kcal is about what you burn, so your weight should hold steady.',
    '2,124 kcal is your maintenance level: about what you burn.',
    'Your number is held, and 2,124 kcal is about what you burn.',
    // Training counted in, said in other ways.
    '2,124 kcal is what you burn in a day (your three workouts a week included).',
    '2,124 kcal is what you burn in a day including your gym sessions, so there is no cut in it.',
    // What may stand behind the day.
    ...[
      ...[' on average', ' in total', ' right now', ' at the moment', ' given your age'],
      ...[
        ' at your current weight',
        ' at your size',
        ' at your height and weight',
        ' with your activity level',
      ],
      ...[' based on your height, weight and age', ' because nothing is taken off'],
      ...[' so nothing is taken off', ' and that is your target', ', which is your target'],
    ].map((end) => `2,124 kcal is about what you burn in a day${end}.`),
  ])('%s', (reply) => {
    expect(check(HELD, reply)).toEqual({ text: reply, guardrails_applied: [], rewritten: false });
  });
});
