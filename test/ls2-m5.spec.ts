jest.mock('../src/common/ingredient-line', () => jest.requireActual('../src/common/ls2m5-ingredient-line'));
describe('BREAK m5', () => {
  describe('ingredient-line', () => { require('./ingredient-line.spec'); });
});
export {};
