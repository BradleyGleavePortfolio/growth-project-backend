jest.mock('../src/common/ingredient-line', () => jest.requireActual('../src/common/ls2m4-ingredient-line'));
describe('BREAK m4', () => {
  describe('ingredient-line', () => { require('./ingredient-line.spec'); });
  describe('LO1428-r1-amount-goes-on', () => { require('./LO1428-r1-amount-goes-on.spec'); });
});
export {};
