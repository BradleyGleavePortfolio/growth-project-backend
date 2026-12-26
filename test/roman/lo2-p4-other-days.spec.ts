jest.mock('../../src/roman/guardrails/safety-router', () =>
  jest.requireActual('../../src/roman/guardrails/lo2/p4-other-days'),
);
import './roman-burn-words-round1.spec';
import './roman-burn-words-post-check.spec';
