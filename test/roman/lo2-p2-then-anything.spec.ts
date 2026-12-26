jest.mock('../../src/roman/guardrails/roman-post-check', () =>
  jest.requireActual('../../src/roman/guardrails/lo2/p2-then-anything'),
);
import './roman-burn-words-round1.spec';
import './roman-burn-words-post-check.spec';
