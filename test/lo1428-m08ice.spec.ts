jest.mock('../src/prep-guide/prep-guide.service', () => jest.requireActual('../src/prep-guide/prep-guide.service.m08ice'));
describe('break m08ice', () => {
  require('./prep-guide-lines.spec');
});
export {};
