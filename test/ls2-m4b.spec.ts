jest.mock('../src/common/ingredient-line', () => jest.requireActual('../src/common/ls2m4b-ingredient-line'));
describe('BREAK m4b', () => {
  describe('ingredient-line', () => { require('./ingredient-line.spec'); });
  describe('LO1428-r1-amount-goes-on', () => { require('./LO1428-r1-amount-goes-on.spec'); });
});
export {};
