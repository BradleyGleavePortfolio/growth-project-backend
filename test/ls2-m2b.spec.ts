jest.mock('../src/prep-guide/prep-guide.service', () => jest.requireActual('../src/prep-guide/ls2m2b-prep-guide.service'));
describe('BREAK m2b', () => {
  describe('prep-guide-lines', () => { require('./prep-guide-lines.spec'); });
  describe('LO1428-r1-package-size', () => { require('./LO1428-r1-package-size.spec'); });
  describe('prep-guide-can-size', () => { require('./prep-guide-can-size.spec'); });
});
export {};
