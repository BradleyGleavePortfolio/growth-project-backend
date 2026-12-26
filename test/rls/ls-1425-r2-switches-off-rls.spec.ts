it('the switch is off', () => expect(process.env.FEATURE_DUNNING_V2 ?? '').not.toBe('true'));
describe('recipe-library.spec.ts itself', () => {
  require('../recipe-library.spec');
});
describe('prep-guide-suggestions.spec.ts itself', () => {
  require('../prep-guide-suggestions.spec');
});
describe('recipe-library-migration.spec.ts itself', () => {
  require('../recipe-library-migration.spec');
});
