// @ts-nocheck
/** Review run (throwaway): one point undone, p5. */
jest.mock('../../src/messaging/chat-photos', () => jest.requireActual('../../src/messaging/chat-photos-p5'));
const real = global.it;
const wanted = /two orders/;
const only = Object.assign((name, run, limit) => (wanted.test(name) ? real(name, run, limit) : undefined), {
  each: (table) => (name, run, limit) => (wanted.test(name) ? real.each(table)(name, run, limit) : undefined),
});
Object.assign(global, { it: only });
require('./chat-photo-late-rls.spec');
