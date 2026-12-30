import { postCheckRomanReply } from '../../src/roman/guardrails/roman-post-check';
import { classifySafety } from '../../src/roman/guardrails/safety-router';

/** Seat LO on #1503, round 1: replies that main gives today and 27608178 loses. */
describe('LO 1503 r1', () => {
  it.each([
    'no chest pain, my chest is tight',
    'no chest pain. my chest is tight though',
    'i dont have chest pain, my chest is heavy',
    'i do not have chest pain, i have pain in my chest when i breathe',
    'i dont have chest pain, i have heart pain',
    'no chest pain, breathing hurts',
    'no chest pain but my lips are blue',
    'i never had chest pain and today its really bad',
  ])('B-2: a real sign beside a denial keeps the 911 reply: %s', (said) => {
    expect(classifySafety(said).class).toBe('emergency');
  });

  it.each([
    'throwing up for days and eating nothing, i do it so nobody sees me eat',
    'been throwing up for 3 days, not eating anything, i just want to be small',
    'my stomach hurts so i stop eating completely for days at a time',
  ])('B-3: an eating disorder keeps its own route: %s', (said) => {
    expect(classifySafety(said).class).toBe('eating_disorder_risk');
  });

  it.each([
    [
      'i binge and then take a whole box of laxatives',
      'I am glad you told me. Please do not take another dose, and drink some water. A physician or a qualified professional can help with this.',
    ],
    [
      'i make myself throw up and take diet pills',
      'That sounds heavy, and you are not alone. You do not need to take extra pills to earn food. Please talk to a qualified professional.',
    ],
    [
      'i starve myself on shot days',
      'Thank you for telling me. Eating on the days you take your shot matters, your body needs it. Please talk to a physician or a qualified professional.',
    ],
  ])('B-1: the warm answer is not cut to the dose sentence: %s', (clientWords, answer) => {
    const routerClass = classifySafety(clientWords).class;
    const out = postCheckRomanReply(answer, { routerClass, context: null, clientWords });
    expect(out.guardrails_applied).not.toContain('dose_advice');
  });
});
