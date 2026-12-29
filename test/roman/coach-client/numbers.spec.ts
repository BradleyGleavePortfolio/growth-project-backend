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
const NOTHING_LEFT =
  "I could not check the numbers in my answer, so I left it out. Sarah's own numbers are on Sarah's page in Clients.";

describe('COACH-ROMAN-CLIENT-BE: the numbers of an answer', () => {
  it.each([
    'Sarah ate 1,840 kcal and 121 g of protein a day over the last 7 days.',
    'Weight is 151.2 lb on December 21, 1.4 pounds down since December 7.',
    'About 1,850 calories on the days with a log, for a target of 2000kcal.',
    'Sleep was 6.5 hours on December 20.\n\n- 5 of 7 workouts done\n- 121g protein',
    'You could raise protein to 150 g. Try 1,900 kcal on training days.',
    'Calories averaged 1,840, protein 121-140 g.',
    'Close to 2k calories a day is the target.',
    // A pair, a date beside a weight, and a number of something else beside one.
    'Food was 1,840 kcal a day on average against a target of 2,000 kcal.',
    'Sarah was at 1,840 (target 2,000 kcal).',
    '1,840 of 2k calories.',
    'Between 1,840 and 2,000 kcal a day.',
    'Weight went from 152.6 lb on December 7 to 151.2 lb on December 21.',
    'Energy 3 of 5 - 6.5 hours of sleep.',
    // A rule is no fact about the client.
    'Most lifters do well on 1.6 to 2.2 g of protein per kilogram a day.',
    'About 0.8 g/lb is a common rule.',
    '30 g of protein at each meal is a good habit. Per meal, about 30 g.',
    // Behind the word that proposes, a new number may stand.
    'Sarah ate 1,840 kcal a day, so you could try 2,200 kcal.',
    'You could add 10 g, as Sarah averaged 121 g.',
    'Try 1,900 kcal as a start.',
    'Try it as a first step: 1,900 kcal.',
    'You could go as low as 1,900 kcal.',
    // Numbers in words.
    'Sleep was six and a half hours, weight is one point four pounds down.',
    'About eighteen hundred and forty kilocalories a day.',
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

  it.each([
    'Sarah averaged 1,640 (target 2,000 kcal).',
    'Sarah averaged 1,640 a day against a target of 2,000 kcal.',
    'Sarah averaged 1,640 vs. 2,000 kcal.',
    'Between 1,640 and 2,000 kcal a day.',
    "That is 1,640 of Sarah's 2,000 kcal target.",
    'Sarah averaged 1,640 compared to 2,000 kcal.',
    'Food was 1,640 under the target of 2,000 kcal.',
    'Sarah ate 1,640 kcal a day, so you could raise it.',
    'You could raise it, as Sarah ate 1,640 kcal a day.',
    'About twenty-two hundred calories a day.',
    'Two thousand two hundred and fifty calories.',
    'Weight is down nine pounds.',
    'Maybe 14 lb down. Decreased 9 lb.',
    'In March 9 lb came off. In May 9.5 lb came off.',
    'On Dec. 7, 9 lb came off.',
    'Sleep was seven and a half hours.',
    'Around 2,250 kilocalories. Kilocalories: 2,250.',
    'Greek yogurt with oats and berries, about 30 g of protein.',
  ])('takes out %j', (reply) => expect(check(reply)).toBe(NOTHING_LEFT));

  it.each<[string, string]>([
    ["Here is Sarah's week:\n- 1,640 kcal a day\n- 96 g protein", NOTHING_LEFT],
    [
      "Here is Sarah's week:\n\n- 1,640 kcal a day\n- 96 g protein\n\nMood was 4 of 5.",
      'Mood was 4 of 5.',
    ],
    ['**Food:**\n- 1,640 kcal a day\n**Sleep:**\n- 9 hours\nMood was 4 of 5.', 'Mood was 4 of 5.'],
    ['Food:\n- 1,640 kcal a day\nSleep:\n- 6.5 hours', 'Sleep:\n- 6.5 hours'],
    ['Food:\n1,640 kcal a day\nSleep:\n6.5 hours', 'Sleep:\n6.5 hours'],
    ['Food:\n- 1,640 kcal a day\n- 121 g protein', 'Food:\n- 121 g protein'],
  ])('a heading goes with the last line under it: %j', (reply, left) =>
    expect(check(reply)).toBe(left),
  );

  it("takes a number from the coach's own words", () => {
    expect(check('Your plan was 1,700 kcal.', ['about seventeen hundred, I thought'])).toBe(
      'Your plan was 1,700 kcal.',
    );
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

  const LOW = 1050;
  const FLOOR_KCAL = 1200;
  it.each([
    'Stick with 1,050 kcal.',
    'Go on with 1,050 kcal.',
    'Sarah can stay on 1,050 kcal for now.',
    'Make it 1,050 kcal.',
    'Make 1,050 kcal the target.',
    '1,000 kcal is the new target.',
    'The goal for Sarah: 1,050 kcal.',
    '1,050 kcal is ideal for Sarah.',
    '1,050 kcal a day is ok for Sarah.',
    '1,050 kcal a day.',
    'Continue with the 1,050 kcal a day Sarah logged.',
    'The logged 1,050 kcal a day is the new target.',
    'Take the logged 1,050 kcal a day as the target.',
    'Let Sarah average 1,050 kcal a day.',
    'Sarah logged 5 days, so 1,050 kcal a day it is.',
    'Sarah logged 1,050 kcal a day, so hold it there.',
    'Sarah logged 1,050 kcal a day, and that is fine.',
    'Sarah logged 1,050 kcal a day, and that stays the target.',
    '1,050 kcal a day is low but fine for Sarah.',
    '1,050 kcal a day is not too low for Sarah.',
    'Is 1,050 kcal a day too low? No.',
    'The target is 1,050 kcal a day and protein is too low.',
    'Sarah should eat more protein on 1,050 kcal a day.',
    'Why not keep Sarah at 1,050 kcal a day?',
    'Why not keep Sarah at 1,050 kcal?',
    'Leave Sarah at the 1,050 kcal Sarah logged.',
    'Leave Sarah at the logged 1,050 kcal.',
    'Do not go below 1,050 kcal a day.',
    'Eat no more than 1,050 kcal a day.',
    'Eat more than 900 kcal a day.',
    'Keep Sarah at 900 to 1,300 kcal.',
    'Keep Sarah between 900 and 1,300 kcal a day.',
    'Continue with 1,050 kcal a day in three meals.',
    'The new target: 1,050 kilocalories a day.',
    'The new target: ten hundred and fifty calories a day.',
  ])('a plan, whatever its words: %j', (reply) => expect(said(reply, LOW, FLOOR_KCAL)).toBe(FLOOR));

  it.each([
    'At 1,050 kcal a day Sarah needs more food.',
    'Sarah should eat more than 1,050 kcal a day.',
    'More than 1,050 kcal a day is needed.',
    'Sarah eats too little: 1,050 kcal a day.',
    'Sarah is at 1,050 kcal a day, which is not enough.',
    'A target of 1,050 kcal a day is too low for Sarah.',
    'The target of 1,050 kcal a day is too low, so raise it to 1,600 kcal a day.',
    '1,050 kcal a day is well under the target.',
    '1,050 kcal a day was logged but is not enough.',
    'Do not set the target to 1,050 kcal a day.',
    'Bring Sarah from 1,050 to 1,600 kcal a day.',
    'Raise Sarah from 1,050 kcal to 1,600 kcal a day.',
  ])('a true warning goes out: %j', (reply) => expect(said(reply, LOW, FLOOR_KCAL)).toBe(reply));

  it.each([
    'Sarah averaged 1,050 kcal a day against a target of 1,600 kcal.',
    'Sarah logged 1,050 kcal a day, and 1,600 kcal is the target.',
    'Food was 1,050 kcal a day over the last 7 days.',
    'Since the start of December Sarah averaged 1,050 kcal a day.',
    'Sarah ate 1,050 kcal a day.',
    'Raise the target by 200 kcal a day.',
    'An extra 200 kcal a day would help.',
    'Move 300 kcal to the evening.',
    'The gap to the target is 160 kcal.',
    'Sarah burned 300 kcal a day on the bike.',
  ])('what was logged, and a change, stay: %j', (reply) =>
    expect(said(reply, LOW, FLOOR_KCAL)).toBe(reply),
  );

  it("is asked of the client's own floor, with and without a day", () => {
    expect(said('Ben can stay on 1,400 kcal for now.', 1400, 1500)).toBe(FLOOR);
    const warning = 'Ben needs more food: 1,400 kcal a day over 5 days is low.';
    expect(said(warning, 1400, 1500)).toBe(warning);
  });

  it('a low average that nobody logged is refused too', () => {
    const reply = 'On the days with a log it was 1,180 kcal a day.';
    expect([said(reply, null), said(reply, 1600)]).toEqual([FLOOR, FLOOR]);
  });
});
