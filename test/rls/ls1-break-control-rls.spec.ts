// @ts-nocheck
/** Review run (throwaway): one point undone, control. */
const real = global.it;
const wanted = /./;
const only = Object.assign((name, run, limit) => (wanted.test(name) ? real(name, run, limit) : undefined), {
  each: (table) => (name, run, limit) => (wanted.test(name) ? real.each(table)(name, run, limit) : undefined),
});
Object.assign(global, { it: only });
require('./chat-photo-late-rls.spec');
