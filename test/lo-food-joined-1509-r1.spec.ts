/**
 * LO round 1 of #1509, B1: when no food of a restaurant's menu holds all of the typed words, the menu answers all the same,
 * with foods that hold one or two of them, and the search is not asked. So the first food is another one than the one typed.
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

  // What the change is for, and what must stay.
  it.each([
    ['chick fil a nuggets and fries', 'Chick-fil-A Nuggets, 8 count'],
    ['chick fil a nuggets with honey mustard', 'Chick-fil-A Nuggets, 8 count'],
    ['subway turkey sub on wheat', 'Subway Oven-Roasted Turkey Sub, 6 inch'],
    ['tuna melt from subway', 'Subway Tuna Sub, 6 inch'],
  ])('"%s" still starts with %s', (typed, name) => expect(first(typed)).toBe(name));
});
