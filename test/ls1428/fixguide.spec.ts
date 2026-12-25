// LS: the smallest fix of B1 tried on prep-guide-lines. Lane only.
jest.mock('../../src/prep-guide/prep-guide.service', () => jest.requireActual('../../src/prep-guide/prep-guide.service.lsfix'));
require('../prep-guide-lines.spec');
export {};
