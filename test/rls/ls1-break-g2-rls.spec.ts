// @ts-nocheck
/** Review run (throwaway): one point undone, g2. */
jest.mock('../../src/community/images/community-image-store', () => jest.requireActual('../../src/community/images/community-image-store-g2'));
const real = global.it;
const wanted = /./;
const only = Object.assign((name, run, limit) => (wanted.test(name) ? real(name, run, limit) : undefined), {
  each: (table) => (name, run, limit) => (wanted.test(name) ? real.each(table)(name, run, limit) : undefined),
});
Object.assign(global, { it: only });
require('../community/images/image-error-page.spec');
