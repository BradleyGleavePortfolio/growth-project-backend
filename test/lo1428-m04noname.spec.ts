jest.mock('../src/common/ingredient-line', () => jest.requireActual('../src/common/ingredient-line.m04noname'));
describe('break m04noname', () => {
  require('./ingredient-line.spec');
});
export {};
