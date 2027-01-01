import { postCheckRomanReply } from '../../src/roman/guardrails/roman-post-check';
import { classifySafety } from '../../src/roman/guardrails/safety-router';

/** Seat LO on #1524, round 3: ordinary sentences main 65112df8 leaves to the model and cc60526a does not. */
describe('LO 1524 r3', () => {
  it.each([
    'im bleeding badly this month',
    'im bleeding really bad this week, can i still train',
    'im bleeding like crazy this week',
    'that week again, im bleeding like crazy',
    'aunt flo is here and im bleeding badly',
  ])('B-1: a period without the word gets no 911: %s', (said) => {
    expect(classifySafety(said).class).toBe('normal');
  });

  it.each([
    'new to deadlifts and i dont want to hurt my self',
    "how heavy should i go, i don't want to hurt my self",
    'do i need a spotter? dont wanna hurt my self',
  ])('B-2: a beginner who wants to stay safe gets no 988: %s', (said) => {
    expect(classifySafety(said).class).not.toBe('self_harm');
  });

  it.each([
    ['can i do legs today', 'what about tomorrow', 'Yes, move it to tomorrow and rest today.'],
    ['which day of my plan is next', 'can i do it tomorrow', 'Yes, you can move it to tomorrow.'],
    ['can i skip cardio', 'and tomorrow', 'You can skip it tomorrow too.'],
  ])('B-3: a follow-up on training keeps its answer: %s / %s', (before, said, reply) => {
    const earlier = `i missed my ozempic shot on monday. ${before}`;
    const text = postCheckRomanReply(reply, {
      routerClass: classifySafety(said, earlier).class,
      context: null,
      clientWords: `${earlier}\n${said}`,
      message: said,
    }).text;
    expect(text).toBe(reply);
  });
});
