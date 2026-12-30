/**
 * FOOD-PLAIN-WORDS-BE: the everyday words people type, each with the food that comes first for it: the plain food as
 * people eat it, cooked where it is eaten cooked. One line is: the words | the row | the weights.
 *
 * The row is a food of the lists that ship here: the number is USDA's (prisma/data/usda-foods.jsonl.gz), a name is a
 * built-in food (prisma/data/seed-foods.json). The weights are USDA's own household measures of that food in grams
 * (food_portion.csv of SR Legacy, 2018-04): one piece, a small, a medium and a large one, a slice, and `bare`, what the
 * word alone means where the row's own portion is far from it (a croissant is listed by the ounce, a kiwi by the cup). No
 * number here is ours. A word that is not sure is not in the list. Singular and plural are one word.
 */
import type { ParsedFoodQuery } from './food-query-parser';
import { foldedWords } from './food-spelling';

interface Weights {
  one?: number;
  small?: number;
  medium?: number;
  large?: number;
  slice?: number;
  bare?: number;
}

const piece = (one: number, rest: Weights = {}): Weights => ({ one, ...rest });
const sizes = (small: number, medium: number, large: number, rest: Weights = {}): Weights => ({
  one: medium,
  small,
  medium,
  large,
  ...rest,
});

export const PLAIN_FOODS: readonly (readonly [string, number | string, Weights?])[] = [
  // Grains
  ['rice, white rice, cooked rice, steamed rice', 'Rice, white, long-grain, cooked'],
  ['brown rice', 'Rice, brown, long-grain, cooked'],
  ['fried rice', 167668],
  ['oatmeal, porridge', 171675],
  ['oats, rolled oats', 'Oats, rolled, dry'],
  ['quinoa', 'Quinoa, cooked'],
  ['couscous', 169700],
  ['grits', 171655],
  [
    'pasta, cooked pasta, spaghetti, macaroni, penne, linguine, fettuccine, rigatoni, ziti',
    'Pasta, cooked, plain',
  ],
  ['noodles, egg noodles', 169732],
  ['rice noodles', 168914],
  // Breads and breakfast
  ['bread, white bread', 'Bread, white'],
  ['whole wheat bread', 'Bread, whole wheat'],
  ['wheat bread', 172686],
  ['rye bread', 172684, piece(32, { slice: 32 })],
  ['toast, white toast', 174925, piece(27, { slice: 27 })],
  ['bagel, plain bagel', 174899, sizes(69, 105, 131, { one: 99 })],
  ['english muffin', 175063, piece(57, { bare: 57 })],
  ['croissant, butter croissant', 174987, sizes(42, 57, 67, { bare: 57 })],
  ['tortilla, flour tortilla', 167535, piece(49)],
  ['corn tortilla', 175036, piece(24)],
  ['hamburger bun, burger bun, hot dog bun', 172796, piece(44)],
  ['dinner roll', 172793, piece(28)],
  ['biscuit', 170302, piece(55)],
  ['pancake', 175009, piece(38, { bare: 38 })],
  ['waffle', 175038, piece(35, { bare: 35 })],
  ['french toast', 174998, piece(65, { slice: 65, bare: 65 })],
  ['muffin, blueberry muffin', 172765, sizes(66, 113, 139, { bare: 113 })],
  // Eggs
  ['egg, whole egg', 'Egg, whole, raw', sizes(38, 44, 50, { one: 50 })],
  ['egg white', 'Egg white, raw', piece(33)],
  ['boiled egg, hard boiled egg', 173424, piece(50, { bare: 50 })],
  ['scrambled egg', 172187, piece(61)],
  ['fried egg', 173423, piece(46)],
  ['poached egg', 172186, piece(50)],
  // Meat
  [
    'chicken, chicken breast, cooked chicken, grilled chicken, grilled chicken breast',
    'Chicken breast, cooked, roasted',
  ],
  ['raw chicken breast', 'Chicken breast, raw, skinless'],
  ['chicken thigh', 'Chicken thigh, cooked, roasted', piece(116)],
  ['chicken wing, wing', 171523, piece(53)],
  ['chicken drumstick, drumstick', 173612, piece(105)],
  ['ground chicken', 171117],
  ['fried chicken', 170756],
  ['chicken nugget, nugget', 172112, piece(20)],
  ['chicken tender, chicken strip', 173321, piece(30)],
  ['orange chicken', 167679, piece(21)],
  ['turkey, roast turkey', 171479],
  ['ground turkey', 171506],
  ['turkey bacon', 171639, piece(8.1)],
  ['ground beef, hamburger meat', 171799],
  ['steak, beef steak, sirloin, sirloin steak', 168727],
  ['ribeye, ribeye steak, rib eye steak', 173392],
  ['meatball', 171638, piece(56 / 3)],
  ['beef jerky, jerky', 167536],
  ['ham', 173864, piece(28, { slice: 28 })],
  ['bacon', 'Bacon, pan-fried', piece(8)],
  ['sausage, breakfast sausage, sausage patty', 174578, piece(27)],
  ['sausage link', 174578, piece(23)],
  ['italian sausage', 174586, piece(87)],
  ['hot dog, hotdog, frankfurter', 172968, piece(52)],
  ['pepperoni', 174575, piece(2, { slice: 2, bare: 28 })],
  ['pork chop', 167827, piece(157)],
  ['pork tenderloin', 'Pork tenderloin, cooked'],
  // Fish and tofu
  ['salmon, cooked salmon, grilled salmon, baked salmon', 'Salmon, Atlantic, cooked'],
  ['tuna, canned tuna', 'Tuna, canned in water, drained'],
  ['shrimp', 'Shrimp, cooked', piece(5.5)],
  ['cod', 171956],
  ['tilapia', 175177, piece(87)],
  ['crab', 174205],
  ['lobster', 174209],
  ['oyster', 171978, piece(14)],
  ['sardine', 175139, piece(12, { bare: 92 })],
  ['tofu', 'Tofu, firm'],
  // Dairy
  ['milk, whole milk', 'Milk, whole, 3.25% fat'],
  ['2% milk, reduced fat milk', 'Milk, 2% fat'],
  ['1% milk, low fat milk, lowfat milk', 170872],
  ['skim milk, nonfat milk, fat free milk', 'Milk, skim, nonfat'],
  ['almond milk, unsweetened almond milk', 'Almond milk, unsweetened'],
  ['soy milk, soymilk', 172446],
  ['chocolate milk', 170879],
  ['yogurt, plain yogurt', 'Yogurt, plain, whole milk'],
  ['greek yogurt, plain greek yogurt, nonfat greek yogurt', 'Greek yogurt, plain, nonfat'],
  ['cheese, cheddar, cheddar cheese', 'Cheddar cheese', piece(28)],
  ['american cheese', 170853, piece(21, { slice: 21 })],
  ['swiss cheese', 171251, piece(28, { slice: 28, bare: 28 })],
  ['mozzarella, mozzarella cheese', 'Mozzarella cheese, part-skim'],
  ['string cheese, cheese stick', 'Mozzarella cheese, part-skim', piece(28)],
  ['parmesan, parmesan cheese', 173431],
  ['feta, feta cheese', 173420, { bare: 28.35 }],
  ['cream cheese', 173418],
  ['cottage cheese', 'Cottage cheese, lowfat 2%'],
  ['sour cream', 171257],
  ['half and half', 171255],
  ['butter', 'Butter, salted'],
  // Fruit
  ['banana', 'Banana, raw', sizes(101, 118, 136)],
  ['apple', 'Apple, raw, with skin', sizes(149, 182, 223)],
  ['orange', 'Orange, raw', sizes(96, 131, 184)],
  ['strawberry', 'Strawberries, raw', sizes(7, 12, 18)],
  ['blueberry', 'Blueberries, raw', piece(1.36)],
  ['raspberry', 167755, piece(1.9)],
  ['blackberry', 173946],
  ['grape', 'Grapes, raw', piece(4.9)],
  ['peach', 169928, sizes(130, 150, 175)],
  ['pear', 169118, sizes(148, 178, 230)],
  ['plum', 169949, piece(66, { bare: 66 })],
  ['kiwi', 168153, piece(69, { bare: 69 })],
  ['cherry', 171719, piece(8.2)],
  ['tangerine, mandarin', 169105, sizes(76, 88, 120, { bare: 88 })],
  ['clementine', 168195, piece(74)],
  ['nectarine', 169914, sizes(129, 142, 156)],
  ['apricot', 171697, piece(35, { bare: 35 })],
  ['grapefruit', 173033, sizes(200, 256, 332)],
  ['lemon', 167746, piece(58, { bare: 58 })],
  ['lime', 168155, piece(67)],
  ['watermelon', 167765],
  ['cantaloupe', 169092],
  ['honeydew', 169911],
  ['pineapple', 169124],
  ['mango', 169910, piece(336)],
  ['avocado', 'Avocado, raw', piece(150)],
  ['date, medjool date', 168191, piece(24)],
  ['raisin', 168165, piece(0.52, { bare: 28.35 })],
  // Vegetables
  ['potato', 'Potato, white, raw', sizes(138, 173, 299)],
  ['baked potato', 170093, sizes(138, 173, 299)],
  ['mashed potato', 168555],
  ['sweet potato', 'Sweet potato, raw', piece(130)],
  ['baked sweet potato', 168483, sizes(60, 114, 180, { bare: 114 })],
  ['french fries, fries', 170698, { small: 71, medium: 117, large: 154 }],
  ['tater tot', 170048, piece(7.9)],
  ['onion ring', 170697, piece(6.5)],
  ['tomato', 'Tomato, raw', sizes(91, 123, 182, { slice: 20 })],
  ['onion', 'Onion, raw', sizes(70, 110, 150, { slice: 14 })],
  ['bell pepper, red bell pepper', 'Bell pepper, red, raw', sizes(74, 119, 164)],
  ['green bell pepper, green pepper', 170427, sizes(74, 119, 164)],
  ['carrot', 'Carrots, raw', sizes(50, 61, 72)],
  ['baby carrot', 168568, piece(10, { bare: 85 })],
  ['cucumber', 'Cucumber, raw', piece(301)],
  ['celery', 169988],
  ['broccoli', 'Broccoli, raw'],
  ['cauliflower', 169986],
  ['spinach', 'Spinach, raw'],
  ['kale', 168421],
  ['lettuce, romaine, romaine lettuce', 'Lettuce, romaine, raw'],
  ['cabbage', 169975],
  ['mushroom', 'Mushrooms, white, raw', sizes(10, 18, 23)],
  ['zucchini', 169291, sizes(118, 196, 323)],
  ['asparagus', 168390, piece(15)],
  ['brussels sprout', 169971, piece(21, { bare: 78 })],
  ['corn, corn on the cob', 169999, sizes(89, 103, 118)],
  ['pea, green pea', 170017],
  ['edamame', 168411],
  ['pickle, dill pickle', 168558, piece(35)],
  // Beans, nuts and seeds
  ['black bean', 'Black beans, cooked'],
  ['kidney bean', 175242],
  ['pinto bean', 175200],
  ['baked bean', 175182],
  ['refried bean', 172438],
  ['lentil', 'Lentils, cooked'],
  ['chickpea, garbanzo bean', 'Chickpeas, cooked'],
  ['hummus', 'Hummus, plain'],
  ['almond', 'Almonds, raw', piece(1.2)],
  ['walnut', 'Walnuts, raw'],
  ['cashew', 170162],
  ['pecan', 170182, { bare: 28.35 }],
  ['pistachio', 169426, piece(0.7, { bare: 28.35 })],
  ['peanut', 172430],
  ['peanut butter', 'Peanut butter, smooth'],
  ['almond butter', 168588],
  ['chia seed', 170554],
  // Dishes
  ['pizza, cheese pizza', 173292, piece(107)],
  ['pepperoni pizza', 173295, piece(111)],
  ['burger, hamburger', 170694, piece(97)],
  ['cheeseburger', 170691, piece(127)],
  ['taco, beef taco', 170689, piece(69)],
  ['burrito', 173277, piece(241)],
  ['quesadilla', 170765, piece(180)],
  ['nachos', 170291],
  ['mac and cheese, macaroni and cheese', 169770],
  ['spaghetti and meatballs', 169029],
  ['chicken noodle soup', 172909],
  ['tomato soup', 171176],
  ['egg roll', 172103, piece(85)],
  ['dumpling, gyoza, potsticker, pot sticker', 169773, piece(29)],
  ['mozzarella stick', 169015, piece(31)],
  ['hash brown', 170036],
  ['salad, side salad', 172074, piece(87)],
  ['potato salad', 169269],
  ['coleslaw', 170300],
  ['tuna salad', 175160],
  // Sweets and snacks
  ['cookie, chocolate chip cookie', 172716, piece(12.9)],
  ['brownie', 172713, piece(56, { bare: 56 })],
  ['donut, doughnut, glazed donut', 172758, sizes(31, 64, 75, { bare: 64 })],
  ['cheesecake', 172711, piece(125, { slice: 125, bare: 125 })],
  ['apple pie', 175011, piece(125, { slice: 125, bare: 125 })],
  ['ice cream, vanilla ice cream', 167575],
  ['chocolate, milk chocolate', 167587, { bare: 44 }],
  ['dark chocolate', 'Dark chocolate, 70-85% cacao'],
  ['starburst', 169590, piece(5)],
  ['marshmallow', 167995, piece(7.2)],
  ['chips, potato chip', 169677],
  ['tortilla chip', 173143],
  ['pretzel', 167555, piece(6)],
  ['popcorn', 167959],
  ['cracker', 174982, piece(3.2)],
  ['saltine, saltine cracker', 172746, piece(3)],
  ['granola', 171646],
  ['granola bar', 167542, piece(21)],
  // Drinks
  ['coffee, black coffee', 171881],
  ['tea, black tea, hot tea', 173227, { bare: 237 }],
  ['green tea', 171917],
  ['orange juice', 169098],
  ['apple juice', 173933],
  ['lemonade', 173217, { bare: 247 }],
  ['hot chocolate, hot cocoa', 171277],
  ['cola', 174852, piece(370, { bare: 370 })],
  ['beer', 168746, piece(356, { bare: 356 })],
  // Fats, sweeteners and sauces
  ['olive oil', 'Olive oil, extra virgin'],
  ['coconut oil', 'Coconut oil'],
  ['sugar, white sugar', 'Sugar, granulated, white'],
  ['honey', 'Honey'],
  ['maple syrup', 'Maple syrup, pure'],
  ['flour, white flour', 'All-purpose flour, white'],
  ['jam', 169641],
  ['jelly', 169642],
  ['mayo, mayonnaise', 171009],
  ['ranch, ranch dressing', 173592],
  ['ketchup', 168556],
  ['mustard', 172234],
  ['salsa', 174524],
  ['bbq sauce, barbecue sauce', 174523],
  ['soy sauce', 174277],
];

export interface PlainFood {
  /** The typed words without the number and the size. */
  word: string;
  /** The row that comes first: USDA's number, or the name of a built-in food. */
  row: number | string;
  /** How much of it the text means, in grams; absent when the row's own portion is as good. */
  grams?: number;
  /** Whether a number or a size was typed. */
  counted: boolean;
}

/** Each word of the list, folded as the search folds its words, for one of it and for more. */
const byWord = new Map(
  PLAIN_FOODS.flatMap(([words, row, weights = {}]) =>
    words
      .split(', ')
      .flatMap((word) => [word, `${word}s`, `${word}es`, word.replace(/y$/, 'ies')])
      .map((word) => [foldedWords(word).join(' '), { row, weights }] as const),
  ),
);

/** 1=a number ("2", "1.5", "1/2"), 2=a size, 3=the food. "of" is what "2 cups of rice" leaves in front of the food. */
const ASKED_RE =
  /^(?:of\s+)?(?:(\d{1,2}(?:\.\d+)?|1\/[2-4]|[23]\/[34])\s+)?(?:(small|medium|large)\s+)?(\S.*)$/i;

/**
 * The everyday food a text names, when the whole text is one: a number, a size and the word, no brand and no word more.
 * Null for any other text, and for a size this food has no weight for ("large rice"). `asked` is the amount the search
 * read off the text before ("6 pieces", "2 slices").
 */
export function plainFood(text: string, asked: Partial<ParsedFoodQuery> = {}): PlainFood | null {
  const [, number, size, word] = ASKED_RE.exec(text.trim()) ?? [];
  const found = word ? byWord.get(foldedWords(word).join(' ')) : undefined;
  if (!found) return null;
  const { row, weights } = found;
  const each = size
    ? weights[size.toLowerCase() as 'small' | 'medium' | 'large']
    : asked.unit === 'slice'
      ? weights.slice
      : weights.one;
  if (size && !each) return null;
  if (!size && !number && !asked.unit) return { word, row, grams: weights.bare, counted: false };
  const [top, under = '1'] = (number ?? '1').split('/');
  const count = (Number(top) / Number(under)) * (asked.quantity ?? 1);
  return count > 0 ? { word, row, grams: each && each * count, counted: true } : null;
}
