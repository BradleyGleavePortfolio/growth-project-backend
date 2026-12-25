// LS break m10: prep-guide-lines with one part of the change undone. Lane only.
jest.mock('../../src/prep-guide/prep-guide.service', () => jest.requireActual('../../src/prep-guide/prep-guide.service.lsm10'));
require('../prep-guide-lines.spec');
export {};
