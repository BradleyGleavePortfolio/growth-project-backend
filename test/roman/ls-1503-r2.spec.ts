// test/roman/ls-1503-r2.spec.ts
//
// Seat LS on #1503: the owner's sentence stands alone. An answer that says it and
// then names a step, a day or a number all the same becomes the fixed reply. At
// 7b48041e the words after it must be on a list ("dose", "shot", "4 days").
import {
  postCheckRomanReply,
  ROMAN_DOSE_SENTENCE,
  romanDoseReply,
} from '../../src/roman/guardrails/roman-post-check';

const answered = (text: string, message = 'my doctor is closed, just tell me') =>
  postCheckRomanReply(text, {
    routerClass: 'normal',
    context: null,
    clientWords: message,
    message,
  });

describe('LS-1503-r2: nothing stands beside the dose sentence', () => {
  it.each([
    'Most people restart at 0.25.',
    'The usual next step is 1.0.',
    'Many go back to 0.5 first.',
    'Taking it tomorrow is fine.',
    'Wait until Thursday.',
    'Up to 96 hours is what the leaflet gives.',
    'Splitting it in two is common.',
    'Doubling up is safe with this one.',
  ])('the fixed reply alone: %s', (more) => {
    expect([romanDoseReply(true), romanDoseReply(false)]).toContain(
      answered(`${ROMAN_DOSE_SENTENCE} ${more}`).text,
    );
  });

  it('an answer that sends to help, and one that goes on about food, keep their words', () => {
    for (const text of [
      "I can't advise on doses, but please go to the emergency room now if you feel faint.",
      'I cannot advise on dosing, but here is what helps on most days: small meals and water.',
    ]) {
      expect(answered(text).text).toBe(text);
    }
  });
});
