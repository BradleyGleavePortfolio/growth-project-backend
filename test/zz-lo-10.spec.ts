jest.mock('../src/common/ingredient-line', () => jest.requireActual('../src/common/ingredient-line.zzlo10'));
describe('BREAK p4b after an amount nothing goes on', () => {
  require('./ingredient-line.spec');
  require('./prep-guide-lines.spec');
  require('./recipe-ingredient-lines.spec');
  require('./LO1428-r1-package-size.spec');
  require('./LO1428-r1-amount-goes-on.spec');
  require('./prep-guide-can-size.spec');
});
export {};
