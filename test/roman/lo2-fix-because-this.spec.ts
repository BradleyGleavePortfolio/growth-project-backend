jest.mock('../../src/roman/guardrails/roman-post-check', () =>
  jest.requireActual('../../src/roman/guardrails/lo2/fix-because-this'),
);
import './roman-burn-words-round1.spec';
import './roman-burn-words-post-check.spec';
