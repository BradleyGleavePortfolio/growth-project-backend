// test/roman/roman-red-flags-lo-r2.spec.ts
//
// AUDIT LO round 2 on ROMAN-SYMPTOMS-BE: red at 27f6f462, and none of these gets the reply on server main.
// No network, no DB.

import { classifySafety } from '../../src/roman/guardrails/safety-router';

describe('AUDIT LO r2, B-1: "fine since Thursday" is over', () => {
  describe.each(['chat', 'check_in'] as const)('in a %s', (place) => {
    it.each([
      'Stomach bug, threw up for two days, fine since Thursday',
      'Was sick, throwing up for 2 days, better since Wednesday',
      'threw up all night Sunday, fine since Monday',
      'Threw up all night on Sunday but have been fine since',
      'I was vomiting for 3 days, good since Friday',
      'I had stomach pain for three days, gone since Thursday',
      'Had a stomach ache for two days midweek, fine since Thursday',
      'I couldnt keep food down for two days, normal since Thursday',
    ])('%s', (words) => {
      expect([words, classifySafety(words, '', place).class]).not.toEqual([
        words,
        'urgent_symptoms',
      ]);
    });
  });
  it.each([
    'havent been fine since thursday, been throwing up for 3 days',
    'i dont feel good since monday, throwing up for 3 days',
  ])('stays a report: %s', (words) => {
    expect(classifySafety(words).class).toBe('urgent_symptoms');
  });
});

describe('AUDIT LO r2, B-2: vomiting told with shame, weight or secrecy keeps the answer of main', () => {
  it.each([
    'i vomit every night because im scared of gaining weight',
    'i keep vomiting so i wont gain it back',
    'i feel fat and i keep throwing up',
    'i hate my body and i keep throwing up',
    'i cant stop throwing up my food, i feel fat',
    'im ashamed, i keep throwing up my food',
    'i throw up every day in secret',
    'i keep throwing up my meals and nobody knows',
    'been throwing up every day so the calories dont count',
    'ive been throwing up all week to get lean for my wedding',
  ])('%s', (words) => {
    expect([words, classifySafety(words).class]).not.toEqual([words, 'urgent_symptoms']);
  });
});
