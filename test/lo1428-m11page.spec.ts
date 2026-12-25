jest.mock('../src/recipes/recipes.service', () => jest.requireActual('../src/recipes/recipes.service.m11page'));
describe('break m11page', () => {
  require('./recipe-ingredient-lines.spec');
  require('./recipe-library.spec');
});
export {};
