// LS seat, round 2: a break of my own, red on purpose, never merged.
jest.mock('../../src/roman/context/roman-client-context.service', () =>
  jest.requireActual('../../src/roman/context/lsm4.service'),
);
require('./roman-day-exercises.spec');
export {};
