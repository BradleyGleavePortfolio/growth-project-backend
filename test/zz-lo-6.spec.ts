jest.mock('../src/prep-guide/prep-guide.service', () => jest.requireActual('../src/prep-guide/prep-guide.service.zzlo6'));
describe('BREAK p2b row does not say the size', () => {
  require('./ingredient-line.spec');
  require('./prep-guide-lines.spec');
  require('./recipe-ingredient-lines.spec');
  require('./LO1428-r1-package-size.spec');
  require('./LO1428-r1-amount-goes-on.spec');
  require('./prep-guide-can-size.spec');
});
export {};
