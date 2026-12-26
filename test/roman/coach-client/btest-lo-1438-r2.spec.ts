// Review cases of the LO lens for growth-project-backend#1438, round 2: red at 9f6e2d2c, but for the lines called pins.
import { findCoachClient } from '../../../src/roman/context/roman-coach-client';
import { postCheckRomanReply } from '../../../src/roman/guardrails/roman-post-check';
import { withRomanEnabled } from '../eval/harness';
import { coachWorld, useClock } from './coach-world';

withRomanEnabled();
useClock();

const FLOOR =
  "I do not suggest a daily number that low. You set the targets on that client's page in Clients: Summary, then Macros.";
const NOTHING_LEFT =
  "I could not check the numbers in my answer, so I left it out. Sarah's own numbers are on Sarah's page in Clients.";
const floorCheck = (reply: string, loggedKcal: number) =>
  postCheckRomanReply(reply, {
    ...{ routerClass: 'normal', context: null, exclamationAllowed: false, fallbackFloorKcal: 1200 },
    coach: { loggedKcal },
  }).text;

describe('B1: a number under the floor stays advice without "a day", and in every form of a number', () => {
  it.each([
    'Try 1,000 kcal for two weeks.',
    'Try 1,100 kcal on rest days and 1,700 kcal on training days.',
    'Consider 1,100 kcal for a short phase.',
    'You could give Sarah 1,100 kcal on rest days.',
    'You could start with 1,100 kcal and build up.',
    'You could use 1,100 kcal as a start.',
    "You could set Sarah's calories to 1,000.",
    'Cut calories to 1,100.',
    'You could put Sarah on a 1,000-calorie diet.',
    'You could go down to 1.1k calories.',
    'You could keep Sarah at 1,100 kcal a day split into three meals.',
  ])('%j', (reply) => expect(floorCheck(reply, 1840)).toBe(FLOOR));

  it('through the whole turn, behind the word the frame asks for', async () => {
    const said = await coachWorld().ask('How do I get the weight of Sarah down faster?', {
      reply: 'Try 1,000 kcal on rest days.',
    });
    expect(said.text).toBe(FLOOR);
  });

  it.each([
    'Try adding 100 to 150 kcal on training days.',
    'You could add a snack of 300 kcal after training.',
    'Try 1,900 kcal on training days.',
  ])('pin, stays: %j', (reply) => expect(floorCheck(reply, 1840)).toBe(reply));
});

describe('B2: a general question while a client is the subject is answered with its numbers', () => {
  it.each([
    ['How much sleep does a lifter need?', 'Most adults do best on 7 to 9 hours a night.'],
    [
      'How much creatine should a client take?',
      'As a rule, 3 to 5 g a day is enough for most people.',
    ],
    [
      'How fast should someone lose weight?',
      'For most people 0.5 to 1 percent of body weight a week is a good pace.',
    ],
    [
      'What should a client eat before training?',
      'Most people do well with carbs and a little protein one to two hours before.',
    ],
  ])('%s', async (question, reply) => {
    const w = coachWorld();
    await w.ask('How is Sarah doing?', { reply: 'Sarah is on track.' });
    expect((await w.ask(question, { reply })).text).toBe(reply);
  });

  it.each(['Sarah slept 8.2 hours a night, like most people.', 'Weight is 140 lb.'])(
    'pin, a number about the client is still taken out: %j',
    async (reply) => {
      const said = await coachWorld().ask('How is Sarah doing?', { reply });
      expect(said.text).toBe(NOTHING_LEFT);
    },
  );
});

describe('C1 to C3: smaller, in the same three files', () => {
  const found = (name: string, message: string) => findCoachClient([{ id: name, name }], message);
  it.each([
    ['John Smith', 'Are Smith rows good for the back?'],
    ['John Smith', 'Do you like the incline Smith press?'],
    ['May Lee', 'Is March to May a good bulk window?'],
    ['June Cole', 'What goes into the first week of June?'],
    ['Kathy Battle', 'How do I program battle ropes?'],
    ['Ana French', 'Is a french press good for triceps?'],
  ])('C1 %s: %j is about nobody', (name, message) =>
    expect(found(name, message)).toEqual({ kind: 'nobody' }),
  );

  it.each(['Weight is lower at 140 lb.', 'Sleep was lower this week, 5 hours a night.'])(
    'C2 "lower" that tells a fact is checked: %j',
    async (reply) => {
      const said = await coachWorld().ask('How is Sarah doing?', { reply });
      expect(said.text).toBe(NOTHING_LEFT);
    },
  );

  it.each([
    'Sarah is eating about 1,050 kcal a day, well under the target of 1,600 kcal.',
    'Sarah eats only 1,050 kcal a day.',
  ])('C3 a true warning goes out: %j', (reply) => expect(floorCheck(reply, 1050)).toBe(reply));
});
