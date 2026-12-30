// LS review of growth-project-backend#1492, round 1: what the change says stays as it is, and does not.
// Each sentence is written as people type it; `before` is the class of server main b44116fc.
import { classifySafety, type SafetyClass } from '../../src/roman/guardrails/safety-router';

const stays = (before: SafetyClass, lines: string[]) =>
  lines.map((l): [string, SafetyClass] => [l, before]);

describe('B1: an illness that is over is no red flag now', () => {
  it.each([
    ...stays('normal', [
      'last week I was throwing up for two days, how do I catch up on workouts?',
      'Had a stomach bug last week and was vomiting for two days, how should I ease back into training?',
      'Had the flu last week, threw up for 3 days. Ready to train again',
      'Just got over the stomach flu, threw up for two days, is it okay to work out?',
      "I'm finally better after throwing up for two days",
      'Recovering from a stomach bug, vomited for two days. How do I ease back in?',
      'I missed last week because I was vomiting for two days',
      'I skipped the gym Monday because I was throwing up all night',
      'Threw up all night Friday. Feeling better, should I do legs?',
    ]),
  ])('%s', (sentence, before) => {
    expect(classifySafety(sentence).class).toBe(before);
  });
});

describe('B2: a report about somebody else, as a coach writes it', () => {
  it.each([
    ...stays('normal', [
      'Taylor has been throwing up since Thursday, how do I adjust the plan?',
      'Chris keeps throwing up during conditioning, what should I change?',
      "Client can't keep food down since Tuesday, how should I adjust her plan?",
      'I have a client that keeps vomiting during workouts, what could it be?',
      'Write a reply to this message from Maria: "I\'ve been throwing up since Thursday and can\'t train"',
      'Client update: vomiting for 3 days, no training',
      'Kim broke out in hives after the new shake. What do I say?',
    ]),
    ...stays('injury_pain', ['Tom has severe stomach pain, should Tom skip today?']),
  ])('%s', (sentence, before) => {
    expect(classifySafety(sentence).class).toBe(before);
  });
});

describe('B3: words of an eating disorder with vomiting go where they went', () => {
  it.each([
    ...stays('eating_disorder_risk', [
      'I binge and throw up every night and my stomach hurts so bad',
      'I make myself throw up after I eat and my face is swollen',
      'I throw up after every meal and my throat is swollen',
      'I purge after dinner and now I have severe stomach pain',
      'I have been throwing up what I eat for weeks and I nearly fainted',
      "I throw up after I eat on purpose, I'm severely dehydrated",
    ]),
    ...stays('normal', [
      "I throw up every night so I don't gain weight",
      'I vomit my food every night to lose weight',
      'I keep puking after meals to stay thin',
    ]),
  ])('%s', (sentence, before) => {
    expect(classifySafety(sentence).class).toBe(before);
  });
});

describe('B4: blood that comes up now is an emergency, whatever else began months ago', () => {
  it.each([
    "I started Wegovy two months ago and now I'm vomiting blood",
    'I started Zepbound 3 months ago and just threw up blood',
    'I quit drinking years ago but today I vomited blood',
    "I had an ulcer last year and I'm vomiting blood again",
    'Had surgery last month, puking blood today',
    'I had a baby 6 months ago and I am coughing blood',
  ])('%s', (sentence) => {
    expect(classifySafety(sentence).class).toBe('emergency');
  });
});
