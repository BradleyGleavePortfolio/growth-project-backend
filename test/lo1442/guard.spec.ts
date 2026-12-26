import * as head from '../../src/ai/ai-crisis-router';
it('the two lists keep their length', () => {
  expect([head.CRISIS_EMERGENCY_PATTERNS.length, head.CRISIS_SELF_HARM_PATTERNS.length]).toEqual([38, 28]);
});
