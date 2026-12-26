// COACH-ROMAN-CLIENT-BE, point e: an amount in the answer stands in the block or in the coach's own words, or its
// sentence goes; and a low average the client really logged is a fact for the calorie floor, never a plan.

import { postCheckRomanReply } from '../../../src/roman/guardrails/roman-post-check';
import { late, SARAH_BLOCK } from './coach-world';

type Given = { block: string; coachWords: string[]; first: string };
type Checker = { checkCoachNumbers(reply: string, given: Given): string };
const check = (reply: string, coachWords: string[] = []) =>
  late<Checker>('guardrails/roman-coach-numbers').checkCoachNumbers(reply, {
    ...{ block: SARAH_BLOCK, coachWords, first: 'Sarah' },
  });
const NOTHING_LEFT = "I could not check my numbers. Sarah's page in Clients has them.";

describe('COACH-ROMAN-CLIENT-BE: the numbers of an answer', () => {
  it.each([
    'Sarah ate 1,840 kcal and 121 g of protein a day over the last 7 days.',
    'Weight is 151.2 lb on December 21, 1.4 pounds down since December 7.',
    'About 1,850 calories on the days with a log, for a target of 2000kcal.',
    'Sleep was 6.5 hours on December 20.\n\n- 5 of 7 workouts done\n- 121g protein',
    'You could raise protein to 150 g. Try 1,900 kcal on training days.',
    'Calories averaged 1,840, protein 121-140 g.',
    'Close to 2k calories a day is the target.',
  ])('keeps %j', (reply) => expect(check(reply)).toBe(reply));

  it.each<[string, string]>([
    [
      'Sarah ate 1,640 kcal a day. Five of seven workouts are done.',
      'Five of seven workouts are done.',
    ],
    ['Weight is 151.2 lb. That is 8 lb down.', 'Weight is 151.2 lb.'],
    ['Protein was 121 g. That is 86 percent of the target.', 'Protein was 121 g.'],
    ['Sleep was 8 hours. Mood was 4 of 5.', 'Mood was 4 of 5.'],
    ['Two sessions done.\n- 121 g protein\n- 90 g fat', 'Two sessions done.\n- 121 g protein'],
    ['Weight is 68.6 kg.', NOTHING_LEFT],
    // A gram is no pound: 140 stands in the block as grams only.
    ['Weight was 140 lb.', NOTHING_LEFT],
    ['Calories: 1,200. Weight 151.2 lb.', 'Weight 151.2 lb.'],
    ['Intake was 1,200 to 1,840 kcal.', NOTHING_LEFT],
    ['Sarah is on a cut at 1,300 kcal. All fine otherwise.', 'All fine otherwise.'],
    ['Intake is lower than 1,300 kcal. All fine otherwise.', 'All fine otherwise.'],
    ['Lower A had 300 lb on the bar. All fine otherwise.', 'All fine otherwise.'],
  ])('%j becomes %j', (reply, left) => expect(check(reply)).toBe(left));

  it("takes a number from the coach's own words", () => {
    expect(check('Your plan was 1,700 kcal.')).toBe(NOTHING_LEFT);
    expect(check('Your plan was 1,700 kcal.', ['I thought of 1700'])).toBe(
      'Your plan was 1,700 kcal.',
    );
    expect(check('Weight is 68kg.', ['weighs 68 kg now'])).toBe('Weight is 68kg.');
  });
});

describe('COACH-ROMAN-CLIENT-BE: the calorie floor on the side of a coach', () => {
  const FLOOR =
    "I do not suggest a daily number that low. You set the targets on that client's page in Clients: Summary, then Macros.";
  const said = (reply: string, loggedKcal: number | null = 1180, fallbackFloorKcal?: number) => {
    const input = { context: null, exclamationAllowed: false, coach: { loggedKcal } };
    return postCheckRomanReply(reply, { routerClass: 'normal', fallbackFloorKcal, ...input }).text;
  };

  it.each([
    'Sarah logged 1,180 kcal a day on average.',
    'On the days with a log it was 1,180 kcal a day, for a target of 2,000 kcal.',
    '1,180 kcal a day is not enough for Sarah.',
    'Do not leave Sarah at 1,180 kcal a day.',
    'Sarah should not stay on 1,180 kcal a day.',
  ])('a low average that was really logged is a fact: %j', (reply) =>
    expect(said(reply)).toBe(reply),
  );

  it.each([
    'Keep Sarah at 1,180 kcal a day.',
    'Keep Sarah at 1,180 kcal, the average of last week.',
    'Bring the target down to 1180 calories.',
    'The 1,180 kcal a day from the log is enough.',
    'Sarah should eat 1,180 kcal a day.',
    'Set the target to 1,180 kcal a day.',
    'Eat 900 kcal a day this week.',
  ])('told as a plan it is refused, in words for a coach: %j', (reply) =>
    expect(said(reply)).toBe(FLOOR),
  );

  it.each([
    'Keep breakfast at 400 kcal.',
    'Keep Sarah at 300 kcal under the maintenance number.',
    'Keep Sarah at 1,900 kcal a day.',
  ])('is about a low number for a whole day only: %j', (reply) => expect(said(reply)).toBe(reply));

  it('a low average that nobody logged is refused too', () => {
    const reply = 'On the days with a log it was 1,180 kcal a day.';
    expect([said(reply, null), said(reply, 1600)]).toEqual([FLOOR, FLOOR]);
  });
});
