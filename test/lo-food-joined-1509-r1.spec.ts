/**
 * LO round 1 of #1509, B1 (red at 7b1fec0c): when no food of a restaurant's menu held all of the typed words, the menu
 * answered all the same, with foods that hold one or two of them, and the search was not asked.
 * The menus are the release file; no database, no network.
 */
import { chainAnswer } from '../src/food/chain-foods';

const first = (typed: string) => chainAnswer(typed)?.foods[0].name ?? 'left to the search';

describe('LO-1509 B1: a food that lacks a typed word is not the answer', () => {
  // The catalog of the release holds "SUBWAY, oven roasted chicken sub ...", and main shows it.
  it.each([
    ['subway oven roasted chicken', /Turkey/],
    ['subway oven roasted chicken sub', /Turkey/],
    ['subway double meat turkey', /Cookie/],
    ['subway elite chicken and bacon ranch', /Veggie/],
    ['subway bbq chicken', /Sauce/],
    ['chick fil a coke zero', /Coca-Cola/],
    ['chick fil a diet coke', /Lemonade/],
    ['chick fil a strawberry lemonade', /Milkshake/],
    ['chick fil a grilled spicy deluxe', /Salad/],
    ['chick fil a bacon club', /^Chick-fil-A Bacon$/],
    ['chick fil a hot sauce', /Coffee/],
    ['chick fil a cobb salad w/out chicken', /with Nuggets/],
    ['chick fil a chicken biscuit and hash browns', /Burrito/],
  ])('"%s" does not start with another food', (typed, other) => {
    expect(first(typed)).not.toMatch(other);
  });

  // The rule that answered with a part of the typed words is taken out: these two dishes are left to the search again.
  it.each([
    'chick fil a nuggets and fries',
    'chick fil a nuggets with honey mustard',
    'subway turkey sub on wheat',
  ])('"%s" is left to the search', (typed) => expect(first(typed)).toBe('left to the search'));
});
