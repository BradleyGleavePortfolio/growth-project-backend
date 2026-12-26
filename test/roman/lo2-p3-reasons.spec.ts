jest.mock('../../src/roman/guardrails/roman-post-check', () =>
  jest.requireActual('../../src/roman/guardrails/lo2/p3-reasons'),
);
import './roman-burn-words-round1.spec';
import './roman-burn-words-post-check.spec';
