jest.mock('../src/common/ingredient-unit', () => jest.requireActual('../src/common/ls2m6-ingredient-unit'));
describe('BREAK m6', () => {
  describe('ingredient-line', () => { require('./ingredient-line.spec'); });
});
export {};
