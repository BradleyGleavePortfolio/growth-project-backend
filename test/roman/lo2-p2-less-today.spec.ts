jest.mock('../../src/roman/guardrails/roman-post-check', () =>
  jest.requireActual('../../src/roman/guardrails/lo2/p2-less-today'),
);
import './roman-burn-words-round1.spec';
import './roman-burn-words-post-check.spec';
