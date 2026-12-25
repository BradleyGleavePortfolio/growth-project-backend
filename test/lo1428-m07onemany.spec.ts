jest.mock('../src/prep-guide/prep-guide.service', () => jest.requireActual('../src/prep-guide/prep-guide.service.m07onemany'));
describe('break m07onemany', () => {
  require('./prep-guide-lines.spec');
});
export {};
