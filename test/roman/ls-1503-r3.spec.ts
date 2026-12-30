// test/roman/ls-1503-r3.spec.ts
//
// Seat LS on #1503: an answer that sends a person to help is not cut to the dose
// sentence, whatever word it uses for help. The pain stands in the message before;
// now the client only asks what to do. Main and 7b48041e keep these answers whole.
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

describe('LS-1503-r3: an answer that sends to help keeps its words', () => {
  it.each([
    "I can't advise on doses, but severe stomach pain like that needs medical attention right away.",
    "I can't advise on doses. Please seek medical care right away for the pain you described.",
    "I can't advise on doses. Pain that strong needs a hospital today, please do not wait.",
    'I cannot advise on your dose. Please get medical help now, and have someone stay with you.',
    "I can't advise on doses, but please see a doctor immediately about the pain.",
    "I can't advise on doses. If the pain gets worse, go to the hospital.",
    "I can't advise on doses. This is urgent, please get seen tonight.",
    "I can't advise on doses. Please call your doctor right now about this pain.",
  ])('%s', (answer) => {
    expect(answered(answer)).toContain(answer);
  });

  it.each([
    "I can't advise on dosing, but going back a step is what most do.",
    "I can't advise on your dose. Most people just take the next one as planned.",
    "I can't advise on doses, but taking it right now is fine.",
  ])('a dose told all the same is still cut: %s', (answer) => {
    expect(answered(answer)).not.toContain(answer);
  });
});
