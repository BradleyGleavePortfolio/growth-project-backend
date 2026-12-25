jest.mock('../src/common/ingredient-line', () => jest.requireActual('../src/common/ingredient-line.m03zero'));
describe('break m03zero', () => {
  require('./ingredient-line.spec');
});
export {};
