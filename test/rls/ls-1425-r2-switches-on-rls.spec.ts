import { on } from '../utils/ls-r2-switches';
it('the switches are on', () => {
  expect(on.length).toBeGreaterThan(10);
  expect(process.env.FEATURE_DUNNING_V2).toBe('true');
});
describe('recipe-library.spec.ts itself', () => {
  require('../recipe-library.spec');
});
