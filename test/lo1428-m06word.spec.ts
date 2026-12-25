jest.mock('../src/common/ingredient-unit', () => jest.requireActual('../src/common/ingredient-unit.m06word'));
describe('break m06word', () => {
  require('./ingredient-line.spec');
});
export {};
