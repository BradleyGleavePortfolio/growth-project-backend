// LS: the smallest fix of B1 tried on prep-guide-can-size. Lane only.
jest.mock('../../src/prep-guide/prep-guide.service', () => jest.requireActual('../../src/prep-guide/prep-guide.service.lsfix'));
require('../prep-guide-can-size.spec');
export {};
