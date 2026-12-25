// LS break m05: ingredient-line with one part of the change undone. Lane only.
jest.mock('../../src/common/ingredient-line', () => jest.requireActual('../../src/common/ingredient-line.lsm05'));
require('../ingredient-line.spec');
export {};
