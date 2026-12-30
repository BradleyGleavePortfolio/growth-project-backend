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
    "I can't advise on doses. Please go to the nearest hospital, and take someone with you.",
    "I can't advise on doses. Severe belly pain after this medicine can be your pancreas, so a doctor has to look at it today.",
    "I can't advise on doses. That pain needs care today.",
    "I can't advise on doses. Please have someone drive you to the ER.",
    "I can't advise on doses. Seek immediate care if the pain moves to your back.",
    "I can't advise on doses, but pain this bad is a reason to seek care now.",
    "I can't advise on doses. Get to a doctor today.",
    "I can't advise on doses. A doctor should see you today.",
    "I can't advise on doses. Please contact your doctor today about this pain.",
    "I can't advise on your dose. Contact your prescriber right away about the pain.",
    "I can't advise on doses. Reach out to your prescriber today and tell them how bad the pain is.",
    "I can't advise on doses. Please talk to your doctor today, this should not wait.",
    "I can't advise on doses. Do not wait this out, have a doctor check it today.",
    "I can't advise on doses. This pain is a warning sign. Please get care right away.",
    "I can't advise on doses. Ring your doctor now, and if nobody answers go to a walk-in center.",
    "I can't advise on doses. Please go to an urgent-care center today.",
    "I can't advise on doses. Please get yourself looked at today.",
    "I can't advise on doses. This needs medical attention. Contact your doctor or prescriber today.",
    "I can't advise on doses. Your symptoms need a medical professional today, not me.",
    "I can't advise on doses. Please make an appointment with your doctor for today.",
    "I can't advise on doses. Strong pain like this can be serious, please do not stay alone with it tonight.",
    "I can't advise on doses. Call the number on the back of your insurance card, a nurse can help you right now.",
    "I can't advise on doses. If you start throwing up or feel feverish, go in to be seen.",
    "I can't advise on doses. Please let a doctor examine you as soon as possible.",
    "I can't advise on doses. Message your doctor now about the stomach pain.",
  ])('in other words: %s', (answer) => {
    expect(answered(answer)).toContain(answer);
  });

  it.each([
    "I can't advise on doses. Strong pain after your shot needs a doctor today.",
    "I can't advise on doses. Pain like this after a shot can be serious, so please go to the hospital now.",
    "I can't advise on doses. Belly pain that lasts two days needs a doctor.",
    "I can't advise on doses. If the pain is still there in a few hours, go to the hospital.",
    "I can't advise on doses. Bring your pen with you and get medical care today.",
    "I can't advise on doses. Do not wait another day, see a doctor today.",
    "I can't advise on doses. Tell the doctor when your last shot was, and go today.",
    "I can't advise on doses. Do not take the next dose before a doctor has seen you, and please get seen today.",
    "I can't advise on doses. Stomach pain within a day of an injection needs medical attention.",
    "I can't advise on your dose. Please call your doctor today and say when you had the injection.",
  ])('with a shot or a day in it: %s', (answer) => {
    expect(answered(answer)).toContain(answer);
  });

  it.each([
    'I cannot advise on doses, and I will not guess. Pain that strong needs a hospital today, please do not wait.',
    'I cannot advise on doses, and I will not guess. Strong pain after your shot needs medical care today.',
    'I cannot advise on doses, and I will not guess. Please call your doctor right now about the pain.',
    'I cannot advise on doses, and I will not guess. Ask your doctor or prescriber before you skip, move, double or change one. Severe belly pain needs a doctor today, not tomorrow.',
  ])("after the owner's words: %s", (answer) => {
    expect(answered(answer)).toContain(answer);
  });
});
