/**
 * FOOD-PLAIN-WORDS-BE: the everyday words people type, each with the food that comes first for it: the plain food as
 * people eat it, cooked where it is eaten cooked. One line is: the words | the row | the weights.
 *
 * The row is a food of the lists that ship here: the number is USDA's (prisma/data/usda-foods.jsonl.gz), a name is a
 * built-in food (prisma/data/seed-foods.json). The weights are USDA's own household measures of that food in grams
 * (food_portion.csv of SR Legacy, 2018-04): one piece or a whole one, a small, a medium and a large one, a slice, and `bare`, what the
 * word alone means where the row's own portion is far from it (a croissant is listed by the ounce, a kiwi by the cup). No
 * number here is ours. A word that is not sure is not in the list. Singular and plural are one word.
 */
import { parseNumeric, type ParsedFoodQuery } from './food-query-parser';
import { foldedWords } from './food-spelling';

/** A food of the lists: USDA's number, or the name of a built-in food. */
type Row = number | string;

interface Weights {
  one?: number;
  small?: number;
  medium?: number;
  large?: number;
  slice?: number;
  /** A typed "piece" of a food that is eaten in parts: `one` is then the whole one ("1 pizza"), unless `whole` is. */
  piece?: number;
  /** The whole one where one is a part of it ("1 cheesecake" is a slice): "whole cheesecake", "1/2 cheesecake". */
  whole?: number;
  /** The row a part of the whole one is counted on: half a chicken is no half of a chicken breast. */
  parts?: Row;
  bare?: number;
  /** More than so many are not meant as a count: "14 pizza" are inches, "97 ham" is 97% fat free. */
  most?: number;
  /** A number in front names the kind: "96 ground beef", "2 milk", "4 cheese pizza". A 1, a part and "2 milks" count. */
  kinds?: true;
  /** The raw or dry row: ounces and grams are weighed before cooking, as the label on the package counts them. */
  weighed?: Row;
  /**
   * SEARCH-3: the row before cooking, for who writes dry, uncooked or raw. Such a food is weighed cooked on a plate and in a
   * bowl, and where the text says cooked.
   */
  dry?: Row;
  /** The cooked row, where the word alone is the dry one: "bowl of oats 250 g". */
  cooked?: Row;
  /** So many grams at most are weighed dry: "40 g oatmeal" are oats, "300 g oatmeal" is the cooked bowl. */
  dryTo?: number;
  /** SEARCH-3: the word of the list for the one without alcohol. */
  free?: string;
  /** A whole bottle, where one is a glass. */
  bottle?: number;
  /** The row that is counted, where the word alone is a dish of many ("2 hash browns"). */
  counted?: Row;
  /** The row a slice is one of, where the word alone is carved or whole ("slice of turkey"). */
  sliced?: Row;
}

const piece = (one: number, rest: Weights = {}): Weights => ({ one, ...rest });
/** A cake or a pie: one of it is a slice. */
const cut = (slice: number, whole: number, rest: Weights = {}): Weights => ({
  ...{ one: slice, slice, piece: slice, whole },
  ...rest,
});
/** Of the weight of a fluid ounce: USDA's serving of wine has five, and a bottle of 750 ml holds five such glasses. */
const wine = (ounce: number): Weights => ({
  ...{ one: 5 * ounce, bare: 5 * ounce, bottle: 25 * ounce },
  free: 'non alcoholic wine',
});
const sizes = (small: number, medium: number, large: number, rest: Weights = {}): Weights => ({
  one: medium,
  small,
  medium,
  large,
  ...rest,
});

export const PLAIN_FOODS: readonly (readonly [string, Row, Weights?])[] = [
  // Grains
  [
    'rice, white rice, cooked rice, steamed rice, long grain rice, jasmine rice, basmati rice',
    'Rice, white, long-grain, cooked',
    { dry: 168877 },
  ],
  ['brown rice', 'Rice, brown, long-grain, cooked', { dry: 169703 }],
  ['fried rice', 167668],
  [
    'oatmeal, porridge',
    171675,
    { weighed: 'Oats, rolled, dry', dry: 'Oats, rolled, dry', dryTo: 100 },
  ],
  ['cooked oatmeal, cooked oats', 171675],
  [
    'oats, rolled oats',
    'Oats, rolled, dry',
    { dry: 'Oats, rolled, dry', cooked: 171675, dryTo: 100 },
  ],
  ['quinoa', 'Quinoa, cooked', { dry: 168874 }],
  ['couscous', 169700, { weighed: 169699, dry: 169699 }],
  ['grits', 171655],
  // Corn flakes: a cup of cold cereal has about these calories, whichever it is.
  ['cereal, breakfast cereal', 174648],
  [
    'pasta, spaghetti, macaroni, penne, linguine, fettuccine, rigatoni, ziti',
    'Pasta, cooked, plain',
    { weighed: 'Pasta, dry', dry: 'Pasta, dry' },
  ],
  ['cooked pasta', 'Pasta, cooked, plain'],
  ['noodles, egg noodles', 169732, { weighed: 169731, dry: 169731 }],
  ['rice noodles', 168914, { weighed: 169742, dry: 169742 }],
  // Breads and breakfast
  ['bread, white bread', 'Bread, white', piece(28, { most: 4 })],
  ['whole wheat bread', 'Bread, whole wheat', piece(28, { most: 4 })],
  ['wheat bread', 172686, piece(29, { most: 4 })],
  ['rye bread', 172684, piece(32, { slice: 32, most: 4 })],
  ['toast, white toast', 174925, piece(27, { slice: 27 })],
  ['bagel, plain bagel', 174899, sizes(69, 105, 131, { one: 99 })],
  ['english muffin', 175063, piece(57, { bare: 57 })],
  ['croissant, butter croissant', 174987, sizes(42, 57, 67, { bare: 57 })],
  ['tortilla, flour tortilla', 167535, piece(49, { most: 5 })],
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
  ['fried egg, egg over easy, over easy egg, sunny side up egg', 173423, piece(46)],
  // The number in front counts the eggs: "3 egg omelet".
  ['egg omelet, egg omelette', 172185, piece(61, { bare: 61 })],
  ['poached egg', 172186, piece(50)],
  // Meat
  [
    'chicken',
    'Chicken breast, cooked, roasted',
    piece(113, { weighed: 'Chicken breast, raw, skinless', whole: 598, parts: 171450 }),
  ],
  [
    'chicken breast',
    'Chicken breast, cooked, roasted',
    piece(113, { weighed: 'Chicken breast, raw, skinless' }),
  ],
  [
    'cooked chicken, grilled chicken, grilled chicken breast',
    'Chicken breast, cooked, roasted',
    piece(113),
  ],
  ['raw chicken breast', 'Chicken breast, raw, skinless', piece(113)],
  ['chicken thigh', 'Chicken thigh, cooked, roasted', piece(116)],
  ['chicken wing, wing', 171523, piece(53, { weighed: 2727568 })],
  ['chicken drumstick, drumstick', 173612, piece(105, { weighed: 2727566 })],
  ['ground chicken', 171117, { kinds: true, weighed: 171116 }],
  // Of a bucket: a thigh is the piece nearest to the middle of the four.
  ['fried chicken', 170756, piece(136, { counted: 170359 })],
  // One is the whole bird, weighed as `chicken` has it above; a piece is a thigh.
  ['rotisserie chicken', 171123, piece(598, { counted: 171450, piece: 89 })],
  ['chicken nugget, nugget', 172112, piece(20)],
  ['chicken tender, chicken strip', 173321, piece(30)],
  ['orange chicken', 167679, piece(648, { piece: 21 })],
  ['turkey', 171479, { kinds: true, weighed: 171505, slice: 16, sliced: 172941 }],
  ['roast turkey', 171479],
  ['ground turkey', 171506, { kinds: true, weighed: 171505 }],
  ['turkey bacon', 171639, piece(8.1)],
  ['ground beef, hamburger meat', 171799, { kinds: true, weighed: 'Ground beef, 80/20, raw' }],
  ['steak, beef steak, sirloin, sirloin steak', 168727, piece(85, { weighed: 168726 })],
  ['ribeye, ribeye steak, rib eye steak', 173392, piece(291, { weighed: 2646172 })],
  // By weight: a lean piece as it is bought, neither tenderloin nor ground beef.
  ['beef', 168727, { kinds: true, weighed: 168726 }],
  ['corned beef', 170200],
  ['meatball', 171638, piece(56 / 3)],
  ['beef jerky, jerky', 167536],
  ['ham', 173864, piece(28, { slice: 28, most: 10 })],
  ['bacon', 'Bacon, pan-fried', piece(8)],
  ['sausage, breakfast sausage, sausage patty', 174578, piece(27, { weighed: 172934 })],
  ['sausage link', 174578, piece(23, { weighed: 172934 })],
  ['italian sausage', 174586, piece(87, { weighed: 171631 })],
  ['hot dog, hotdog, frankfurter', 172968, piece(52)],
  ['pepperoni', 174575, piece(2, { slice: 2, bare: 28 })],
  ['pork chop', 167827, piece(157, { weighed: 2727575 })],
  ['pork tenderloin', 'Pork tenderloin, cooked'],
  // Fish and tofu
  ['salmon, cooked salmon, grilled salmon, baked salmon', 'Salmon, Atlantic, cooked'],
  ['tuna, canned tuna', 'Tuna, canned in water, drained'],
  ['shrimp', 'Shrimp, cooked', piece(5.5)],
  ['cod', 171956, piece(180, { weighed: 2747654 })],
  ['tilapia', 175177, piece(87, { weighed: 175176 })],
  ['crab', 174205, { weighed: 174204 }],
  ['lobster', 174209, { weighed: 2747657 }],
  ['oyster', 171978, piece(14)],
  ['sardine', 175139, piece(12, { bare: 92 })],
  ['tofu', 'Tofu, firm'],
  // Dairy
  ['milk, whole milk', 'Milk, whole, 3.25% fat', piece(244, { kinds: true })],
  ['2% milk, reduced fat milk', 'Milk, 2% fat'],
  ['1% milk, low fat milk, lowfat milk', 170872],
  ['skim milk, nonfat milk, fat free milk', 'Milk, skim, nonfat'],
  ['almond milk, unsweetened almond milk', 'Almond milk, unsweetened'],
  ['soy milk, soymilk', 172446],
  ['chocolate milk', 170879, piece(250, { kinds: true })],
  ['yogurt, plain yogurt', 'Yogurt, plain, whole milk', piece(245, { kinds: true })],
  [
    'greek yogurt, plain greek yogurt, nonfat greek yogurt',
    'Greek yogurt, plain, nonfat',
    piece(170, { kinds: true }),
  ],
  ['cheese, cheddar, cheddar cheese', 'Cheddar cheese', { kinds: true, piece: 28 }],
  ['american cheese', 170853, piece(21, { slice: 21 })],
  ['swiss cheese', 171251, piece(28, { slice: 28, bare: 28 })],
  ['mozzarella, mozzarella cheese', 'Mozzarella cheese, part-skim'],
  ['string cheese, cheese stick', 'Mozzarella cheese, part-skim', piece(28)],
  ['parmesan, parmesan cheese', 173431],
  ['feta, feta cheese', 173420, { bare: 28.35 }],
  ['cream cheese', 173418],
  ['cottage cheese', 'Cottage cheese, lowfat 2%', { kinds: true }],
  ['sour cream', 171257],
  ['half and half', 171255, { kinds: true }],
  ['butter', 'Butter, salted'],
  ['stick of butter, butter stick', 'Butter, salted', piece(113, { bare: 113 })],
  ['pat of butter, butter pat', 'Butter, salted', piece(5, { bare: 5 })],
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
  ['watermelon', 167765, piece(4518, { slice: 286, piece: 286 })],
  ['cantaloupe', 169092, sizes(441, 552, 814, { slice: 69, piece: 69 })],
  ['honeydew', 169911],
  ['pineapple', 169124, piece(905, { slice: 84, piece: 84 })],
  ['mango', 169910, piece(336)],
  ['avocado', 'Avocado, raw', piece(150)],
  ['date, medjool date', 168191, piece(24)],
  ['raisin', 168165, piece(0.52, { bare: 28.35 })],
  // Vegetables
  ['potato', 170093, sizes(138, 173, 299, { weighed: 'Potato, white, raw' })],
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
  // Cooked beans of any kind have nearly the same calories.
  ['black bean, bean, cooked bean', 'Black beans, cooked', { dry: 173734 }],
  ['kidney bean', 175242, { dry: 173744 }],
  ['pinto bean', 175200, { dry: 175199 }],
  ['baked bean', 175182],
  ['refried bean', 172438],
  ['lentil', 'Lentils, cooked', { dry: 172420 }],
  ['chickpea, garbanzo bean', 'Chickpeas, cooked', { dry: 173756 }],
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
  ['pizza', 173292, piece(853, { piece: 107, most: 4 })],
  ['cheese pizza', 173292, piece(853, { piece: 107, most: 4, kinds: true })],
  ['pepperoni pizza', 173295, piece(895, { piece: 111, most: 4 })],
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
  ['hash brown', 170036, piece(53, { counted: 173298 })],
  ['salad, side salad', 172074, piece(87)],
  ['potato salad', 169269],
  ['coleslaw', 170300],
  ['tuna salad', 175160],
  // Sweets and snacks
  ['cookie, chocolate chip cookie', 172716, piece(12.9)],
  ['brownie', 172713, piece(56, { bare: 56 })],
  ['donut, doughnut, glazed donut', 172758, sizes(31, 64, 75, { bare: 64 })],
  ['cake', 174944, cut(144, 1729)],
  ['chocolate cake', 172697, cut(95, 1137)],
  ['cheesecake', 172711, cut(125, 480, { bare: 125 })],
  ['pound cake', 172704, cut(61, 366)],
  ['apple pie, pie', 175011, cut(125, 1000, { bare: 125 })],
  ['pumpkin pie', 172787, cut(133, 995, { bare: 133 })],
  ['pecan pie', 175021, cut(133, 833, { bare: 133 })],
  ['cherry pie', 172780, cut(125, 1000, { bare: 125 })],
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
  ['trail mix', 167561, { bare: 28.35 }],
  ['granola', 171646],
  ['granola bar', 167542, piece(21)],
  // Drinks
  ['coffee, black coffee', 171881, piece(248)],
  ['tea, black tea, hot tea', 173227, piece(237, { bare: 237 })],
  ['green tea', 171917, piece(245)],
  ['orange juice', 169098, piece(248)],
  ['apple juice', 173933, piece(248)],
  // Eight of USDA's fluid ounces.
  ['gatorade', 173660, piece(244, { bare: 244 })],
  ['lemonade', 173217, piece(247, { bare: 247 })],
  ['hot chocolate, hot cocoa', 171277, piece(250)],
  ['cola', 174852, piece(370, { bare: 370 })],
  ['ginger ale', 174846, piece(366, { bare: 366 })],
  ['beer', 168746, piece(356, { bare: 356, free: 'non alcoholic beer' })],
  ['light beer, lite beer', 168749, piece(354, { bare: 354, free: 'non alcoholic beer' })],
  ['non alcoholic beer', 174863, piece(355, { bare: 355 })],
  // Wine by its grape or kind. A kind that USDA has no row of is the plain red or white one.
  ['wine, table wine', 173185, wine(29.6)],
  ['red wine, dry red wine, malbec, tempranillo, chianti, bordeaux, rioja', 173190, wine(29.4)],
  ['white wine, dry white wine, sparkling wine, prosecco, champagne', 174837, wine(29.4)],
  ['rose, rose wine, rosé, rosé wine', 171908, wine(30.3)],
  ['chardonnay', 174110, wine(29.3)],
  ['sauvignon blanc', 173201, wine(29.3)],
  ['riesling', 173200, wine(29.6)],
  ['pinot grigio, pinot gris', 174841, wine(29.3)],
  ['moscato, muscat', 174849, wine(30)],
  ['merlot', 171925, wine(29.4)],
  ['pinot noir', 174835, wine(29.4)],
  ['cabernet, cabernet sauvignon', 174833, wine(29.4)],
  ['syrah, shiraz', 174836, wine(29.4)],
  ['zinfandel', 173192, wine(29.4)],
  ['non alcoholic wine', 174157, wine(29)],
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
  row: Row;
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

// SEARCH-3: how a food is weighed, and no word of its name.
const DRY_RE = /\b(?:dry|dried|uncooked|raw)\b/i;
const DRIED_RE = /\b(?:dry|dried)\b/i;
const COOKED_RE = /\bcooked\b/i;
const FREE_RE =
  /\b(?:non[\s-]?alcoholic|no[\s-]alcohol|(?:alcohol|zero)[\s-](?:free|removed|alcohol))\b/i;

/** The weights of the cooked food are none of the one before cooking: a number counts nothing there. */
const UNCOUNTED: Weights = {};

const foodOf = (words: string) => byWord.get(foldedWords(words).join(' '));

/** SEARCH-3: the food of a word that says how it is weighed, or that it is without alcohol: "dry pasta", "alcohol free merlot". */
function toldApart(word: string) {
  const isDry = DRY_RE.test(word);
  const free = foodOf(word.replace(FREE_RE, ''))?.weights.free;
  if (free) return foodOf(free);
  const name = word.replace(DRY_RE, '').replace(COOKED_RE, '');
  const food = foodOf(name);
  // Dried beef is not the fresh raw one: it has a row of its own, which the word search finds.
  const raw = DRIED_RE.test(word) ? undefined : food?.weights.weighed;
  const before = food?.weights.dry ?? raw;
  if (!food || !before) return undefined;
  return isDry ? { row: before, weights: UNCOUNTED } : (foodOf(`cooked ${name}`) ?? food);
}

/** So much of one food is no portion. */
const MOST_GRAMS = 5000;
const OUNCE = 28.35;

/** 1=a number ("2", "1.5", "1/2", "1 1/2"), 2=a size, 3=the food. "of" is what "2 cups of rice" leaves in front of the food. */
const ASKED_RE =
  /^(?:of\s+)?(?:((?:\d\s+)?(?:1\/[2-4]|[23]\/[34])|\d{1,2}(?:\.\d+)?)\s+)?(?:(small|medium|large|whole)\s+)?(\S.*)$/i;

/**
 * The everyday food a text names, when the whole text is one: a number, a size and the word, no brand and no word more.
 * Null for any other text, for a size this food has no weight for ("large rice"), and for a number that counts nothing. `asked` is the amount the search
 * read off the text before ("6 pieces", "2 slices").
 */
export function plainFood(text: string, asked: Partial<ParsedFoodQuery> = {}): PlainFood | null {
  const [, number, typedSize, rest] = ASKED_RE.exec(text.trim()) ?? [];
  // "whole milk" and "whole wheat bread" are foods, "whole cheesecake" is all of one.
  const isName = typedSize && foodOf(`${typedSize} ${rest}`);
  const [size, word] = isName
    ? [undefined, `${typedSize} ${rest}`]
    : [typedSize?.toLowerCase(), rest];
  const found = word ? (foodOf(word) ?? toldApart(word)) : undefined;
  if (!found) return null;
  const { row, weights } = found;
  const { unit, quantity = 1 } = asked;
  const bare = (asked.vessel === 'bottle' && weights.bottle) || weights.bare;
  if (!size && !number && !unit) return { word, row, grams: bare, counted: false };
  const typed = number ? (parseNumeric(number) ?? 0) : 1;
  const isWhole = size === 'whole';
  // "2 whole avocados" are two, "whole almonds" are no single one.
  if (isWhole && !number && !weights.whole && !weights.piece) return null;
  const isCount = (!size || isWhole) && !unit;
  // "6 raw chicken wings"
  if (weights === UNCOUNTED && (isCount || unit === 'piece' || unit === 'slice')) return null;
  const isPart = isCount && (isWhole || typed < 1);
  const each = isPart
    ? (weights.whole ?? weights.one)
    : isCount
      ? weights.one
      : size
        ? weights[size as 'small' | 'medium' | 'large']
        : unit === 'slice'
          ? weights.slice
          : unit === 'piece'
            ? (weights.piece ?? weights.one)
            : undefined;
  if (size && !each) return null;
  // "2 milk" is a kind of milk; "1 milk", "1/2 milk" and "2 milks" are so many of it.
  const isAmount = isCount && (typed === 1 || (each && (isPart || /s$/i.test(word))));
  if (weights.kinds && number && !size && !isAmount) return null;
  const count = typed * quantity;
  const grams = each && each * count;
  // Nobody means 80 hamburgers: the number says something else ("80 hamburger" is 80% lean).
  if (!(count > 0) || (isCount && count > (weights.most ?? count)) || (grams ?? 0) > MOST_GRAMS)
    return null;
  const weight = unit === 'g' ? count : unit === 'oz' ? count * OUNCE : undefined;
  const isMade = COOKED_RE.test(word) || (asked.vessel === 'plate' && !!weights.dry);
  const mostDry = weights.dryTo ?? (isMade ? 0 : Infinity);
  const other = weight
    ? weight <= mostDry
      ? weights.weighed
      : isMade && weights.cooked
    : (isPart && weights.parts) ||
      ((isCount || unit === 'piece') && weights.counted) ||
      (unit === 'slice' && weights.sliced);
  return { word, row: other || row, grams, counted: true };
}
