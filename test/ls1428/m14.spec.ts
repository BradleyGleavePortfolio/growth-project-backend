// LS break m14: ingredient-line with one part of the change undone. Lane only.
jest.mock('../../src/common/ingredient-unit', () => jest.requireActual('../../src/common/ingredient-unit.lsm14'));
require('../ingredient-line.spec');
export {};
