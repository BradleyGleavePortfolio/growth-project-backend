// LS seat, round 2: a break of my own, red on purpose, never merged.
jest.mock('../../src/roman/context/roman-client-context.renderer', () =>
  jest.requireActual('../../src/roman/context/lsm2.renderer'),
);
require('./roman-day-exercises.spec');
export {};
