jest.mock('../src/prep-guide/prep-guide.service', () => jest.requireActual('../src/prep-guide/prep-guide.service.m10longer'));
describe('break m10longer', () => {
  require('./prep-guide-lines.spec');
});
export {};
