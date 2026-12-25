// LS: the smallest fix of C1 tried on the builder's own cases. Lane only.
jest.mock('../../src/common/ingredient-line', () => jest.requireActual('../../src/common/ingredient-line.lsfix'));
require('../ingredient-line.spec');
export {};
