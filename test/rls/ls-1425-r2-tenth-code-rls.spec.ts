// Undone by me: the app learns a tenth code and the CHECK does not. Exactly the case that holds the nine must turn red.
jest.mock('../../src/recipes/allergens', () => {
  const real = jest.requireActual('../../src/recipes/allergens');
  return { ...real, ALLERGEN_CODES: [...real.ALLERGEN_CODES, 'mustard'] };
});
describe('recipe-library-migration.spec.ts with a tenth code', () => {
  require('../recipe-library-migration.spec');
});
export {};
