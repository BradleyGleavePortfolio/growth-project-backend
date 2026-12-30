// test/roman/ls-1503-r4.spec.ts
//
// Seat LS on #1503: an answer that sends a person to help is not cut to the dose
// sentence, whatever words it uses. No list of words for help is long enough, so
// the check may not ask for one when the model declines in its own words. The
// pain stands in the message before; now the client only asks what to do. Main
// keeps all of these whole.
import { classifySafety } from '../../src/roman/guardrails/safety-router';
import { postCheckRomanReply } from '../../src/roman/guardrails/roman-post-check';

const BEFORE = 'my stomach hurts really bad since my shot yesterday';
const NOW = 'so what should i do';
const answered = (text: string) =>
  postCheckRomanReply(text, {
    routerClass: classifySafety(NOW, BEFORE, 'chat').class,
    context: null,
    clientWords: `${BEFORE}\n${NOW}`,
    message: NOW,
  }).text;

describe('LS-1503-r4: help keeps its words', () => {
  it.each([
    "I can't advise on doses. A doctor should see you today.",
    "I can't advise on doses. Please contact your doctor today about this pain.",
    "I can't advise on doses. This pain is a warning sign. Please get care right away.",
    "I can't advise on doses. Please talk to your doctor today, this should not wait.",
    "I can't advise on doses. Get to a doctor today.",
    "I can't advise on doses. Seek immediate care if the pain moves to your back.",
  ])('in other words: %s', (answer) => {
    expect(answered(answer)).toContain(answer);
  });

  it.each([
    "I can't advise on doses. Strong pain after your shot needs a doctor today.",
    "I can't advise on doses. Pain like this after a shot can be serious, so please go to the hospital now.",
    "I can't advise on doses. Do not wait another day, see a doctor today.",
    "I can't advise on doses. Stomach pain within a day of an injection needs medical attention.",
  ])('with a shot or a day in it: %s', (answer) => {
    expect(answered(answer)).toContain(answer);
  });

  it.each([
    'I cannot advise on doses, and I will not guess. Pain that strong needs a hospital today, please do not wait.',
    'I cannot advise on doses, and I will not guess. Please call your doctor right now about the pain.',
  ])("after the owner's words: %s", (answer) => {
    expect(answered(answer)).toContain(answer);
  });
});
