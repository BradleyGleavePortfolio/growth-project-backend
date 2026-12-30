/**
 * LS-FOOD-JOINED-1509 r1, B1: when no food of a restaurant's menu holds all typed words, the menu still answers with every
 * food that holds one of them, and nothing else is searched. So the first food is often not the one that was typed.
 * Right is a food that is what was typed, or null: then the whole search answers, as before this change.
 */
import { chainAnswer } from '../src/food/chain-foods';

describe('a typed restaurant food the menu does not have', () => {
  it.each<[string, RegExp]>([
    ['chick fil a diet coke', /diet.*(coke|cola)/i],
    ['chick fil a coke zero', /zero/i],
    ['chick fil a hot sauce', /hot.*sauce/i],
    ['chick fil a strawberry lemonade', /lemonade/i],
    ['chick fil a sweet potato fries', /fries/i],
    ['subway roasted chicken', /chicken/i],
    ['subway oven roasted chicken', /chicken/i],
    ['subway spicy tuna', /tuna/i],
    ['subway honey ham', /ham/i],
    ['subway black bean soup', /soup/i],
    ['subway garlic bread', /bread/i],
    ['subway black olives', /olives/i],
    ['subway green peppers', /pepper/i],
    ['subway sweet tea', /tea$/i],
    ['subway baked lays', /lays|chips/i],
    ['subway bbq chips', /chips$/i],
  ])('"%s" starts with that food, or is left to the search', (typed, food) => {
    const first = chainAnswer(typed)?.foods[0].name;
    expect(first ?? 'left to the search').toMatch(first ? food : /./);
  });

  it.each([
    ['subway turkey sub on wheat', 'Subway Oven-Roasted Turkey Sub, 6 inch'],
    ['chick fil a nuggets and fries', 'Chick-fil-A Nuggets, 8 count'],
  ])('a dish typed by its whole name still answers: "%s"', (typed, first) => {
    expect(chainAnswer(typed)?.foods[0].name).toBe(first);
  });
});
