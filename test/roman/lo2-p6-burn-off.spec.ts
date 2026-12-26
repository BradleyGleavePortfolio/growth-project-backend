jest.mock('../../src/roman/guardrails/roman-post-check', () =>
  jest.requireActual('../../src/roman/guardrails/lo2/p6-burn-off'),
);
import './roman-burn-words-round1.spec';
import './roman-burn-words-post-check.spec';
