/** LO lens, throwaway: src/ai/gateway/materialisers/assign-workout.materialiser.ts with one condition undone (m5b). Never merge. */
jest.mock('../../src/ai/gateway/materialisers/assign-workout.materialiser', () => {
  const g = globalThis as unknown as Record<string, object | undefined>;
  if (g.loBox) return g.loBox;
  const box = {};
  g.loBox = box;
  return Object.assign(box, jest.requireActual('../../src/ai/gateway/materialisers/assign-workout.materialiser.lo-m5b'));
});

require('./workout-gone-be-rls.spec');
export {};
