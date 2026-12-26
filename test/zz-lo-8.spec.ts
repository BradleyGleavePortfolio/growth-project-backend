jest.mock('../src/recipes/recipes.service', () => jest.requireActual('../src/recipes/recipes.service.zzlo8'));
describe('BREAK p3 page without size', () => {
  require('./ingredient-line.spec');
  require('./prep-guide-lines.spec');
  require('./recipe-ingredient-lines.spec');
  require('./LO1428-r1-package-size.spec');
  require('./LO1428-r1-amount-goes-on.spec');
  require('./prep-guide-can-size.spec');
});
export {};
