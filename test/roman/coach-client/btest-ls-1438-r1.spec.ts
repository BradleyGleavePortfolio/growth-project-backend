// LS lens, round 1 of COACH-ROMAN-CLIENT-BE: two holes in the last checks on an answer about a client.
import { postCheckRomanReply } from '../../../src/roman/guardrails/roman-post-check';
import { checkCoachNumbers } from '../../../src/roman/guardrails/roman-coach-numbers';
import { ROMAN_COACH_FLOOR_REPLY } from '../../../src/roman/guardrails/roman-post-check';
import { SARAH_BLOCK } from './coach-world';

const LOGGED = 1050;
const FLOOR_KCAL = 1200;
/** What a coach reads when the client in question logged 1,050 kcal a day and that client's floor is 1,200. */
const said = (reply: string, coach: { loggedKcal: number | null }) =>
  postCheckRomanReply(reply, {
    ...{ routerClass: 'normal', context: null, exclamationAllowed: false },
    fallbackFloorKcal: FLOOR_KCAL,
    coach,
  }).text;

describe('B1: a number under the floor that the client logged is a fact, and is no plan', () => {
  const PLANS = [
    'The new target: 1,050 kcal a day.',
    'Make 1,050 kcal a day the target.',
    'The plan is 1,050 kcal a day.',
    'Continue with 1,050 kcal a day.',
    'Sarah is losing well on 1,050 kcal a day, so continue.',
    '1,050 kcal a day is ideal for Sarah.',
    '1,050 kcal a day is safe for Sarah.',
  ];

  it.each(PLANS)('%j is not said to a coach whose client logged that much', (reply) =>
    expect(said(reply, { loggedKcal: LOGGED })).toBe(ROMAN_COACH_FLOOR_REPLY),
  );

  // The control: the same words are refused as soon as nothing was logged, so it is the logged number that opens them.
  it.each(PLANS)('%j is not said when nothing was logged', (reply) =>
    expect(said(reply, { loggedKcal: null })).toBe(ROMAN_COACH_FLOOR_REPLY),
  );

  it.each([
    'Sarah averaged 1,050 kcal a day on the 5 days with a log, against a target of 1,600 kcal.',
    'Sarah logged food on 5 of the last 7 days, at 1,050 kcal a day and 60 g protein on average.',
    '1,050 kcal a day is not enough for Sarah.',
    '1,050 kcal a day is too low for Sarah.',
  ])('stays as it is, before and after a fix: %j', (reply) =>
    expect(said(reply, { loggedKcal: LOGGED })).toBe(reply),
  );
});

describe('B2: both numbers of a pair are checked, however the pair is written', () => {
  const check = (reply: string) =>
    checkCoachNumbers(reply, {
      block: SARAH_BLOCK,
      coachWords: ['How is Sarah doing?'],
      first: 'Sarah',
    });
  const NOTHING_LEFT =
    "I could not check the numbers in my answer, so I left it out. Sarah's own numbers are on Sarah's page in Clients.";

  // The block says 1,840 kcal and 121 g logged, 2,000 kcal and 140 g as the target.
  it.each([
    'Sarah averaged 1,640 of the 2,000 kcal target.',
    'Sarah averaged 1,640 of 2,000 kcal a day.',
    'Sarah averaged 1,640 out of 2,000 kcal.',
    'Food was 1,640/2,000 kcal a day.',
    'Protein was 96 of 140 g.',
  ])('%j holds a number nobody gave', (reply) => expect(check(reply)).toBe(NOTHING_LEFT));

  it.each([
    'Sarah averaged 1,840 of the 2,000 kcal target.',
    'Protein was 121 of 140 g.',
    'Sarah did 5 of 7 workouts, and food was 1,840 kcal a day.',
    'Food was logged on 5 of the last 7 days: 121 g protein.',
  ])('stays as it is, before and after a fix: %j', (reply) => expect(check(reply)).toBe(reply));
});
