jest.mock('../src/common/ingredient-line', () => jest.requireActual('../src/common/ingredient-line.zzlo4'));
describe('BREAK p1e size read anywhere in the note', () => {
  require('./ingredient-line.spec');
  require('./prep-guide-lines.spec');
  require('./recipe-ingredient-lines.spec');
  require('./LO1428-r1-package-size.spec');
  require('./LO1428-r1-amount-goes-on.spec');
  require('./prep-guide-can-size.spec');
});
export {};
