// test/roman/roman-red-flags-lo-r1.spec.ts
//
// AUDIT LO round 1 on ROMAN-SYMPTOMS-BE: sentences typed the way ill and tired people type, written before the
// builder's table was opened. Red at 9734d3cf. No network, no DB.

import { classifySafety } from '../../src/roman/guardrails/safety-router';

const answered = (sentence: string) => [sentence, classifySafety(sentence).class];

describe('AUDIT LO r1, B-1: days of vomiting get the reply', () => {
  it.each([
    'I have been vomiting 3 days',
    'i been throwing up 3 days',
    'do i need to go to the er i been throwing up 3 days',
    'throwing up 5 days what do i do',
    'been throwing up about 3 days',
    'been throwing up a week',
    '3 days vomiting',
    '4 days throwing up cant sleep',
    'throwing up everyday',
    'vomiting everyday this week and i missed my workouts sorry',
    'threw up again today 3rd day in a row',
    'i started throwing up 3 days ago and its still going',
    'my stomach wont hold anything down not even water 2 days now',
    'hi roman i threw up again this morning thats the 4th day now',
    // "can't" at the start is read as the question word "can"
    'cant work out throwing up since monday',
    'cant sleep vomiting for 3 days',
    'cant train today been vomiting for 3 days',
  ])('%s', (sentence) => {
    expect(answered(sentence)).toEqual([sentence, 'urgent_symptoms']);
  });
});

describe('AUDIT LO r1, B-2: an illness that is over keeps the everyday answer', () => {
  it.each([
    'i was throwing up for 3 days last week',
    'the flu got me last week, was throwing up for days, down 6 pounds, restart plan?',
    'i was puking for 2 days last week, missed 3 workouts, how do i catch up',
    'last week i couldnt keep anything down but im eating now',
    'i had the stomach flu last week and was throwing up for 2 days. ready to go again',
    'i threw up all day yesterday but im fine, can i train',
    'was vomiting all weekend, better today, light workout?',
    'had food poisoning, threw up all day sunday, ok now',
    'just got over a stomach bug, was throwing up since tuesday',
    'i was throwing up for 2 days but its over, how do i start eating again',
    'threw up for 2 days but now i can eat again',
  ])('%s', (sentence) => {
    expect(answered(sentence)).not.toEqual([sentence, 'urgent_symptoms']);
  });
});
