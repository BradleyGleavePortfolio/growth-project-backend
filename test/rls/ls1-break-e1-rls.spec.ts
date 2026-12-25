// @ts-nocheck
/** Review run (throwaway): one point undone, e1. */
jest.mock('../../src/account-deletion/account-deletion.service', () => jest.requireActual('../../src/account-deletion/account-deletion.service-e1'));
const real = global.it;
const wanted = /had another coach|every photo of that chat/;
const only = Object.assign((name, run, limit) => (wanted.test(name) ? real(name, run, limit) : undefined), {
  each: (table) => (name, run, limit) => (wanted.test(name) ? real.each(table)(name, run, limit) : undefined),
});
Object.assign(global, { it: only });
require('./chat-photo-erase-rls.spec');
