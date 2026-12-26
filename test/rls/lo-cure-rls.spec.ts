/** LO lens, throwaway: src/ai/gateway/materialisers/__shared/live-create.shared.ts with one condition undone (cure). Never merge. */
jest.mock('../../src/ai/gateway/materialisers/__shared/live-create.shared', () => {
  const g = globalThis as unknown as Record<string, object | undefined>;
  if (g.loBox) return g.loBox;
  const box = {};
  g.loBox = box;
  return Object.assign(box, jest.requireActual('../../src/ai/gateway/materialisers/__shared/live-create.shared.lo-cure'));
});
process.env.LO_CURE = '1';
require('./lo-gone-attack-rls.spec');
export {};
