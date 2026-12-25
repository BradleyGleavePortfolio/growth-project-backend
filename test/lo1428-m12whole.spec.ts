jest.mock('../src/prep-guide/prep-guide.service', () => jest.requireActual('../src/prep-guide/prep-guide.service.m12whole'));
describe('break m12whole', () => {
  require('./prep-guide-lines.spec');
});
export {};
