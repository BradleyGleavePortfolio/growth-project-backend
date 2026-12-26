jest.mock('../src/common/ingredient-line', () => jest.requireActual('../src/common/ls2m1-ingredient-line'));
describe('BREAK m1', () => {
  describe('ingredient-line', () => { require('./ingredient-line.spec'); });
  describe('prep-guide-lines', () => { require('./prep-guide-lines.spec'); });
  describe('recipe-ingredient-lines', () => { require('./recipe-ingredient-lines.spec'); });
});
export {};
