jest.mock('../../src/roman/guardrails/roman-post-check', () =>
  jest.requireActual('../../src/roman/guardrails/lo3/b-general-own-number'),
);
import './lo-1432-r2.spec';
import './ls-1432-r2.spec';
import './roman-burn-words-round2.spec';
