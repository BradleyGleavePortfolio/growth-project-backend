// @ts-nocheck
/** Review run (throwaway): the case that was red by chance, 200 times. */
const real = global.it;
const none = () => undefined;
const only = Object.assign(none, {
  each: () => (name, run, limit) => {
    if (!/one key: %s/.test(name)) return;
    for (let i = 1; i <= 200; i += 1) real(`${i}: ${name}`, () => run(true), limit);
  },
});
Object.assign(global, { it: only });
require('./chat-photo-messages-rls.spec');
