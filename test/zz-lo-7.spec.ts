jest.mock('../src/prep-guide/prep-guide.service', () => jest.requireActual('../src/prep-guide/prep-guide.service.zzlo7'));
describe('BREAK p2c one and many of a size stay apart', () => {
  require('./ingredient-line.spec');
  require('./prep-guide-lines.spec');
  require('./recipe-ingredient-lines.spec');
  require('./LO1428-r1-package-size.spec');
  require('./LO1428-r1-amount-goes-on.spec');
  require('./prep-guide-can-size.spec');
});
export {};
