jest.mock('../src/common/ingredient-line', () => jest.requireActual('../src/common/ingredient-line.fix'));
jest.mock('../src/prep-guide/prep-guide.service', () => jest.requireActual('../src/prep-guide/prep-guide.service.fix'));
describe('with the two smallest fixes', () => {
  require('./ingredient-line.spec');
  require('./prep-guide-lines.spec');
  require('./recipe-ingredient-lines.spec');
  require('./recipe-library.spec');
  require('./prep-guide-suggestions.spec');
  require('./LO1428-r1-package-size.spec');
  require('./LO1428-r1-amount-goes-on.spec');
});
export {};
