// LS break m04: ingredient-line with one part of the change undone. Lane only.
jest.mock('../../src/common/ingredient-line', () => jest.requireActual('../../src/common/ingredient-line.lsm04'));
require('../ingredient-line.spec');
export {};
