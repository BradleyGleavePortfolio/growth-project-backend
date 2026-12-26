/** LO lens, throwaway: src/workout-builder/program-week-copy.ts with one condition undone (m4). Never merge. */
jest.mock('../../src/workout-builder/program-week-copy', () => {
  const g = globalThis as unknown as Record<string, object | undefined>;
  if (g.loBox) return g.loBox;
  const box = {};
  g.loBox = box;
  return Object.assign(box, jest.requireActual('../../src/workout-builder/program-week-copy.lo-m4'));
});

require('./workout-gone-be-rls.spec');
export {};
