/**
 * LS-CHAIN-1504 round 1: failing cases for backend#1504 at ba599594. Nothing here reaches the network or a database.
 */
import * as nodeFs from 'node:fs';
import { chainAnswer } from '../src/food/chain-foods';
import type { PrismaService } from '../src/prisma.service';
import { stub } from './utils/trial-fakes';

describe('LS-1504 B1: a food flavoured with chipotle is no order at the restaurant', () => {
  // Main finds each of these by its own name (USDA Branded and Open Food Facts rows); here the menu is the whole answer.
  it.each([
    ['smoked chipotle', 'Smoked Chipotle Hummus, Smoked Chipotle Hot Sauce'],
    ['smokey chipotle', 'Smokey Chipotle Hummus'],
    ['creamy chipotle', 'Creamy Chipotle Sauce'],
    ['mango chipotle', 'Mango Chipotle (a salsa, a dried mango snack)'],
    ['pineapple chipotle', 'Pineapple Chipotle Salsa'],
    ['cherry chipotle', 'Cherry Chipotle Baked Tofu'],
    ['roasted chipotle', 'Roasted Chipotle Salsa'],
    ['chipotle tomatoes', 'Petite Diced Tomatoes with Chipotle Peppers'],
  ])('"%s" is left to the search (%s)', (typed) => {
    const answer = chainAnswer(typed);
    expect(answer && [answer.corrected, answer.foods[0].name, answer.foods[0].kcal]).toBeNull();
  });
});

describe('LS-1504 B2: the server starts when the menu file cannot be read', () => {
  const real = nodeFs.readFileSync;
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['half written', (text: string) => text.slice(0, text.length / 2)],
    ['with one broken line', (text: string) => `${text}\n{"key":`],
    [
      'missing',
      () => {
        throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
      },
    ],
  ])('the file %s', async (_how, broken) => {
    jest.spyOn(jest.requireActual<typeof nodeFs>('fs'), 'readFileSync').mockImplementation(((
      file: nodeFs.PathOrFileDescriptor,
      ...rest: unknown[]
    ) => {
      const text = Reflect.apply(real, nodeFs, [file, ...rest]);
      return String(file).endsWith('chain-foods.jsonl') ? broken(String(text)) : text;
    }) as typeof nodeFs.readFileSync);
    let start: Promise<void> | undefined;
    jest.isolateModules(() => {
      const { FoodService } = jest.requireActual<typeof import('../src/food/food.service')>(
        '../src/food/food.service',
      );
      start = new FoodService(stub<PrismaService>({})).onModuleInit();
    });
    await expect(start).resolves.toBeUndefined();
  });
});
