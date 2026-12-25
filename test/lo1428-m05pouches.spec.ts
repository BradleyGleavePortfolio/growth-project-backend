jest.mock('../src/common/ingredient-unit', () => jest.requireActual('../src/common/ingredient-unit.m05pouches'));
describe('break m05pouches', () => {
  require('./ingredient-line.spec');
});
export {};
