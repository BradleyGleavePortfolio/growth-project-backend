jest.mock('../src/common/ingredient-line', () => jest.requireActual('../src/common/ls2m1b-ingredient-line'));
describe('BREAK m1b', () => {
  describe('ingredient-line', () => { require('./ingredient-line.spec'); });
});
export {};
