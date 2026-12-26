jest.mock('../src/common/ingredient-unit', () => jest.requireActual('../src/common/ingredient-unit.zzlo12'));
describe('BREAK p6 a word every object knows', () => {
  require('./ingredient-line.spec');
  require('./prep-guide-lines.spec');
  require('./recipe-ingredient-lines.spec');
  require('./LO1428-r1-package-size.spec');
  require('./LO1428-r1-amount-goes-on.spec');
  require('./prep-guide-can-size.spec');
});
export {};
