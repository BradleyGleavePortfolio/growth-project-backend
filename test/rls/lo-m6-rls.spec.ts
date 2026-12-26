/** LO lens, throwaway: src/packages/asset-resolvers/workout.resolver.ts with one condition undone (m6). Never merge. */
jest.mock('../../src/packages/asset-resolvers/workout.resolver', () => {
  const g = globalThis as unknown as Record<string, object | undefined>;
  if (g.loBox) return g.loBox;
  const box = {};
  g.loBox = box;
  return Object.assign(box, jest.requireActual('../../src/packages/asset-resolvers/workout.resolver.lo-m6'));
});

require('./workout-gone-be-rls.spec');
export {};
