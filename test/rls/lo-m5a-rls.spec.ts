/** LO lens, throwaway: src/workout-builder/workout-builder.service.ts with one condition undone (m5a). Never merge. */
jest.mock('../../src/workout-builder/workout-builder.service', () => {
  const g = globalThis as unknown as Record<string, object | undefined>;
  if (g.loBox) return g.loBox;
  const box = {};
  g.loBox = box;
  return Object.assign(box, jest.requireActual('../../src/workout-builder/workout-builder.service.lo-m5a'));
});

require('./workout-gone-be-rls.spec');
export {};
