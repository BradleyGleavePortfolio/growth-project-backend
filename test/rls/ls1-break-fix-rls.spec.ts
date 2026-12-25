// @ts-nocheck
/** Review run (throwaway): one point undone, fix. */
jest.mock('../../src/messaging/messaging.service', () => jest.requireActual('../../src/messaging/messaging.service-fix'));
const real = global.it;
const wanted = /^D:/;
const only = Object.assign((name, run, limit) => (wanted.test(name) ? real(name, run, limit) : undefined), {
  each: (table) => (name, run, limit) => (wanted.test(name) ? real.each(table)(name, run, limit) : undefined),
});
Object.assign(global, { it: only });
require('./ls1-attack');
