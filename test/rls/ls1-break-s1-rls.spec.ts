// @ts-nocheck
/** Review run (throwaway): one point undone, s1. */
jest.mock('../../src/messaging/messaging.service', () => jest.requireActual('../../src/messaging/messaging.service-s1'));
const real = global.it;
const wanted = /while a photo of the/;
const only = Object.assign((name, run, limit) => (wanted.test(name) ? real(name, run, limit) : undefined), {
  each: (table) => (name, run, limit) => (wanted.test(name) ? real.each(table)(name, run, limit) : undefined),
});
Object.assign(global, { it: only });
require('./chat-photo-late-rls.spec');
