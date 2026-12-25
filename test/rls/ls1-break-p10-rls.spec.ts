// @ts-nocheck
/** Review run (throwaway): one point undone, p10. */
jest.mock('../../src/messaging/chat-photos', () => jest.requireActual('../../src/messaging/chat-photos-p10'));
const real = global.it;
const wanted = /sent twice|second try/;
const only = Object.assign((name, run, limit) => (wanted.test(name) ? real(name, run, limit) : undefined), {
  each: (table) => (name, run, limit) => (wanted.test(name) ? real.each(table)(name, run, limit) : undefined),
});
Object.assign(global, { it: only });
require('./chat-photo-late-rls.spec');
