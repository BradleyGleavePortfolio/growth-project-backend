/** LO lens, throwaway: src/ai/gateway/ai-approval.service.ts with one condition undone (m3). Never merge. */
jest.mock('../../src/ai/gateway/ai-approval.service', () => {
  const g = globalThis as unknown as Record<string, object | undefined>;
  if (g.loBox) return g.loBox;
  const box = {};
  g.loBox = box;
  return Object.assign(box, jest.requireActual('../../src/ai/gateway/ai-approval.service.lo-m3'));
});

require('./workout-gone-be-rls.spec');
export {};
