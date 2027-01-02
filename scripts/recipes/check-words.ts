/**
 * RECIPES-LOAD-BE, check 2 of 2: the same recipe worked out once more from nothing but the lines a person reads.
 * The grams are the ones printed in the line; the figures come from the USDA file of the food search
 * (prisma/data/usda-foods.jsonl.gz and the built-in foods), found by the words of the line; the allergens come from
 * those words too. A word that no list here knows is named, because it may hold an allergen. It never opens the
 * working table of check 1. A line without printed grams holds less than one: it counts as 2 g a teaspoon of a dry
 * spice, 0.3 g a pinch, 0.5 g a coat of cooking spray.
 */
import { gunzipSync } from 'zlib';
import { readIngredientLine } from '../../src/common/ingredient-line';
import { canonicalAllergens, type AllergenCode } from '../../src/recipes/allergens';
import { NUMBERS, readData, readJson } from './file';
import type { Found, LibraryRecipe, Numbers } from './file';

/** The words of an ingredient, and the USDA food they stand for: the first row that fits is taken. */
const FOODS: readonly (readonly [RegExp, string])[] = [
  // OWNER-RECIPES, before the wider words below
  [/honeycrisp/, 'Apples, raw, with skin'],
  [/diced tomatoes/, 'Tomatoes, red, ripe, canned, packed in tomato juice, no salt added'],
  [/(white wine|sherry|champagne) vinegar/, 'Vinegar, red wine'],
  [/whole wheat (orzo|pasta|spaghetti)/, 'Pasta, whole-wheat, dry'],
  [/(cannellini|great northern) beans/, 'Beans, white, mature seeds, cooked, boiled, without salt'],
  [/(light|reduced-fat) mayonnaise/, 'Mayonnaise, reduced fat, with olive oil'],
  [/(pearl|quick-cooking) barley/, 'Barley, pearled, raw'],
  [/blanched (slivered )?almonds/, 'Nuts, almonds, blanched'],
  [/bittersweet chocolate chips|dark chocolate.*60% cacao/, 'Chocolate, dark, 60-69% cacao solids'],
  [/oil from sun-dried tomatoes/, 'Oil, olive, salad or cooking'],
  [/(fresh|frozen) cranberries/, 'Cranberries, raw'],
  [/garlic and herb seasoning/, 'Spices, oregano, dried'],
  [/freeze-dried strawberries/, 'Bananas, dehydrated, or banana powder'],
  [/whole wheat pastry flour/, 'Wheat flour, whole-grain, soft wheat'],
  [/whole-milk greek yogurt/, 'Yogurt, Greek, plain, whole milk'],
  [/frozen artichoke hearts/, 'Artichokes, (globe or french), frozen, unprepared'],
  [/reduced-fat sour cream/, 'Cream, sour, reduced fat, cultured'],
  [/albacore tuna in water/, 'Fish, tuna, white, canned in water, without salt, drained solids'],
  [/extra-lean ground beef/, 'Beef, ground, 93% lean meat / 7% fat, raw'],
  [/bone-in chicken thighs/, 'Chicken, broilers or fryers, thigh, meat and skin, raw'],
  [
    /bone-in chicken breast/,
    'Chicken, broiler or fryers, breast, skinless, boneless, meat only, raw',
  ],
  [/butternut squash puree/, 'Pumpkin, canned, without salt'],
  [/lemon pepper seasoning/, 'Spices, pepper, black'],
  [/vanilla frozen yogurt/, 'Frozen yogurts, flavors other than chocolate'],
  [/tuna in (olive )?oil/, 'Fish, tuna, light, canned in oil, without salt, drained solids'],
  [/whole wheat baguette/, 'Bread, whole-wheat, commercially prepared'],
  [/french green lentils/, 'Lentils, raw'],
  [/(red|purple) cabbage/, 'Cabbage, red, raw'],
  [/frozen mixed berries/, 'Blueberries, frozen, unsweetened'],
  [/chicken potstickers/, 'Potsticker or wonton, pork and vegetable, frozen, unprepared'],
  [/roasted red peppers/, 'Peppers, sweet, red, canned, solids and liquids'],
  [/(raspberry|fig) jam/, 'Jams and preserves'],
  [/blueberry preserves/, 'Jams, preserves, marmalades, sweetened with fruit juice'],
  [/whole-milk ricotta/, 'Cheese, ricotta, whole milk'],
  [/gingersnap cookies/, 'Cookies, gingersnaps'],
  [/sun-dried tomatoes/, 'Tomatoes, sun-dried, packed in oil, drained'],
  [/green leaf lettuce/, 'Lettuce, green leaf, raw'],
  [/dried onion flakes/, 'Onions, dehydrated flakes'],
  [/fresh strawberries/, 'Strawberries, raw'],
  [/cottage cheese.*1%/, 'Cheese, cottage, lowfat, 1% milkfat'],
  [/unsalted crackers/, 'Crackers, saltines (includes oyster, soda, soup)'],
  [/pickled jalapenos/, 'Peppers, jalapeno, canned, solids and liquids'],
  [/cremini mushrooms/, 'Mushrooms, brown, italian, or crimini, raw'],
  [/five-spice powder/, 'Spices, cinnamon, ground'],
  [/fresh mozzarella/, 'Cheese, mozzarella, whole milk'],
  [/vanilla cake mix/, 'Cake, yellow, enriched, dry mix'],
  [/center-cut bacon|(?<!cooked |canadian )bacon/, 'Pork, cured, bacon, unprepared'],
  [
    /(?<!frozen )artichoke hearts/,
    'Artichokes, (globe or french), frozen, cooked, boiled, drained, without salt',
  ],
  [/mandarin oranges/, 'Tangerines, (mandarin oranges), canned, light syrup pack'],
  [/(?<!fat-free )evaporated milk/, 'Milk, canned, evaporated, with added vitamin A'],
  [/pecorino romano/, 'Cheese, romano'],
  [/anchovy fillets/, 'Fish, anchovy, european, canned in oil, drained solids'],
  [/(?<!whole wheat )sourdough bread/, 'Bread, french or vienna (includes sourdough)'],
  [/coconut extract/, 'Vanilla extract'],
  [/super-firm tofu/, 'Tofu, raw, firm, prepared with calcium sulfate'],
  [/iceberg lettuce/, 'Lettuce, iceberg (includes crisphead types), raw'],
  [/delicata squash/, 'Squash, winter, all varieties, raw'],
  [/apple pie spice/, 'Spices, pumpkin pie spice'],
  [/espresso powder/, 'Beverages, coffee, instant, regular, powder'],
  [/cheese ravioli/, 'Tortellini, pasta with cheese filling, fresh-refrigerated, as purchased'],
  [/spice cake mix/, 'Cake, gingerbread, dry mix'],
  [/almond extract/, 'Vanilla extract'],
  [/dry white wine/, 'Alcoholic beverage, wine, table, white, Sauvignon Blanc'],
  [/canadian bacon/, 'Canadian bacon, unprepared'],
  [/cooked chicken(?! breast)/, 'Chicken, broilers or fryers, meat only, cooked, roasted'],
  [/banana peppers/, 'Peppers, hot pickled, canned'],
  [/wild mushrooms/, 'Mushrooms, brown, italian, or crimini, raw'],
  [/fresh rosemary/, 'Rosemary, fresh'],
  [/fresh tarragon/, 'Thyme, fresh'],
  [/dried rosemary/, 'Spices, rosemary, dried'],
  [/bay lea(f|ves)/, 'Spices, bay leaf'],
  [/powdered sugar/, 'Sugars, powdered'],
  [/fresh cherries/, 'Cherries, sweet, raw'],
  [/golden raisins/, 'Raisins, golden, seedless'],
  [/half-and-half/, 'Cream, fluid, half and half'],
  [/(?<!un)salted butter/, 'Butter, salted'],
  [/smoked salmon/, 'Fish, salmon, chinook, smoked, (lox), regular'],
  [/cooked quinoa/, 'Quinoa, cooked'],
  [/pickled beets/, 'Beets, pickled, canned, solids and liquids'],
  [/fresh oregano/, 'Thyme, fresh'],
  [/aleppo pepper/, 'Spices, chili powder'],
  [/passion fruit/, 'Passion-fruit, (granadilla), purple, raw'],
  [/queso fresco/, 'Cheese, fresh, queso fresco'],
  [/cooked farro/, 'Spelt, cooked'],
  [/almond flour/, 'Nuts, almonds, blanched'],
  [/butter beans/, 'Lima beans, large, mature seeds, cooked, boiled, without salt'],
  [/pickle brine/, 'Beverages, water, tap, municipal'],
  [/cooked beets/, 'Beets, cooked, boiled, drained'],
  [/bibb lettuce/, 'Lettuce, butterhead (includes boston and bibb types), raw'],
  [/acorn squash/, 'Squash, winter, acorn, raw'],
  [/blackberries/, 'Blackberries, raw'],
  [/goat cheese/, 'Cheese, goat, soft type'],
  [/egg whites?/, 'Egg, white, raw, fresh'],
  [/puff pastry/, 'Puff pastry, frozen, ready-to-bake'],
  [/coconut oil/, 'Oil, coconut'],
  [/avocado oil/, 'Oil, avocado'],
  [/peperoncini/, 'Peppers, hot pickled, canned'],
  [/fennel bulb/, 'Fennel, bulb, raw'],
  [/fresh thyme/, 'Thyme, fresh'],
  [/fresh herbs/, 'Parsley, fresh'],
  [/celery seed/, 'Spices, celery seed'],
  [/dry mustard/, 'Spices, mustard seed, ground'],
  [/agave syrup/, 'Honey'],
  [/guava paste/, 'Jams and preserves'],
  [
    /apple cider(?! vinegar)/,
    'Apple juice, canned or bottled, unsweetened, without added ascorbic acid',
  ],
  [/(?<!frozen )raspberries/, 'Raspberries, raw'],
  [/pomegranate/, 'Pomegranates, raw'],
  [/whole milk/, 'Milk, whole, 3.25% milkfat, with added vitamin D'],
  [/(?<!fat-free |light |reduced-fat )sour cream/, 'Cream, sour, cultured'],
  [/fish sauce/, 'Sauce, fish, ready-to-serve'],
  [/dry sherry/, 'Alcoholic beverage, wine, dessert, dry'],
  [/watercress/, 'Watercress, raw'],
  [/spring mix/, 'Lettuce, green leaf, raw'],
  [/fresh corn/, 'Corn, sweet, yellow, raw'],
  [/fresh sage/, 'Thyme, fresh'],
  [/pear juice/, 'Apple juice, canned or bottled, unsweetened, without added ascorbic acid'],
  [/^oranges?(?! (zest|juice|peel|marmalade|bell))/, 'Oranges, raw, all commercial varieties'],
  [/watermelon/, 'Watermelon, raw'],
  [/provolone/, 'Cheese, provolone'],
  [/pine nuts/, 'Nuts, pine nuts, dried'],
  [/shallots?/, 'Shallots, raw'],
  [/radishes?/, 'Radishes, raw'],
  [/turbinado/, 'Sugar, turbinado'],
  [/lime zest/, 'Lemon peel, raw'],
  [/halloumi/, 'Cheese, mozzarella, whole milk, low moisture'],
  [/furikake/, 'Seeds, sesame seeds, whole, dried'],
  [/couscous/, 'Couscous, dry'],
  [/(?<!graham |unsalted )crackers/, 'Crackers, whole-wheat, reduced fat'],
  [/marinara/, 'Sauce, pasta, spaghetti/marinara, ready-to-serve'],
  [/molasses/, 'Molasses'],
  [/gruyere/, 'Cheese, gruyere'],
  [/arugula/, 'Arugula, raw'],
  [/poblano/, 'Peppers, poblano, seeded, raw'],
  [/cotija/, 'Cheese, mexican, queso cotija'],
  [/asiago/, 'Cheese, romano'],
  [/tamari/, 'Soy sauce made from soy (tamari)'],
  [/hummus/, 'Hummus, commercial'],
  [/leeks?/, 'Leeks, (bulb and lower leaf-portion), raw'],
  [/kefir/, 'Milk, whole, 3.25% milkfat, with added vitamin D'],
  [/(?<!cooked )farro/, 'Farro, pearled, dry, raw'],
  [/feta/, 'Cheese, feta'],
  [/miso/, 'Miso'],
  // Drinks, dairy, eggs
  [/^water(,|$)|ice cubes/, 'Beverages, water, tap, municipal'],
  // Before "chicken", "mushrooms" and "spaghetti" are read out of them.
  [/pancake mix/, 'Pancakes, plain, dry mix, complete (includes buttermilk)'],
  [/boxed macaroni and cheese/, 'Macaroni and cheese dinner with dry sauce mix, boxed, uncooked'],
  [/pudding mix/, 'Puddings, vanilla, dry mix, instant'],
  [/peanut oil/, 'Oil, peanut, salad or cooking'],
  [/cream of chicken soup/, 'Soup, cream of chicken, canned, condensed'],
  [/cream of mushroom soup/, 'Soup, cream of mushroom, canned, condensed, reduced sodium'],
  [/spaghetti squash/, 'Squash, winter, spaghetti, raw'],
  [/almond milk/, 'Beverages, almond milk, unsweetened, shelf stable'],
  [/coconut milk/, 'Nuts, coconut milk, canned (liquid expressed from grated meat and water)'],
  [/soy milk/, 'Soymilk (all flavors), unsweetened, with added calcium, vitamins A and D'],
  [/dry milk/, 'Milk, dry, nonfat, regular, without added vitamin A and vitamin D'],
  [
    /fat-free evaporated milk/,
    'Milk, canned, evaporated, nonfat, with added vitamin A and vitamin D',
  ],
  [/buttermilk/, 'Milk, buttermilk, fluid, cultured, lowfat'],
  [/fat-free milk/, 'Milk, nonfat, fluid, with added vitamin A and vitamin D (fat free or skim)'],
  [/lowfat milk/, 'Milk, lowfat, fluid, 1% milkfat, with added vitamin A and vitamin D'],
  [/reduced-fat milk/, 'Milk, reduced fat, fluid, 2% milkfat, with added vitamin A and vitamin D'],
  [/fat-free sour cream/, 'Sour cream, fat free'],
  [/heavy cream/, 'Cream, fluid, heavy whipping'],
  [/whipped topping/, 'Whipped topping, frozen, low fat'],
  [/light sour cream/, 'Sour cream, light'],
  [/lowfat yogurt/, 'Yogurt, plain, low fat'],
  [/vanilla .*yogurt/, 'Yogurt, Greek, vanilla, nonfat'],
  [/reduced-fat .*yogurt/, 'Yogurt, Greek, plain, lowfat'],
  [/nonfat .*yogurt/, 'Yogurt, Greek, plain, nonfat'],
  [/whey protein powder/, 'Beverages, Protein powder whey based'],
  [/blue cheese/, 'Cheese, blue'],
  [/cottage cheese.*4%/, 'Cheese, cottage, creamed, large or small curd'],
  [/cottage cheese.*2%/, 'Cheese, cottage, lowfat, 2% milkfat'],
  [/mozzarella/, 'Cheese, mozzarella, low moisture, part-skim, shredded'],
  [/reduced-fat cheddar/, 'Cheese, cheddar, reduced fat'],
  [/cheddar/, 'Cheese, cheddar'],
  [/feta/, 'Cheese, feta'],
  [/part-skim ricotta/, 'Cheese, ricotta, part skim milk'],
  [/reduced-fat cream cheese/, 'Cheese, cream, low fat'],
  [/cream cheese/, 'Cheese, cream'],
  [/parmesan/, 'Cheese, parmesan, grated'],
  [/egg noodles/, 'Noodles, egg, dry, enriched'],
  [/egg yolk/, 'Egg, yolk, raw, fresh'],
  [/^eggs?\b/, 'Egg, whole, raw, fresh'],
  // Nuts, seeds, fats
  [/almond butter/, 'Nuts, almond butter, plain, without salt added'],
  [/peanut butter/, 'Peanut butter, smooth style, without salt'],
  [/butter(?!nut)/, 'Butter, without salt'],
  [/almonds/, 'Nuts, almonds'],
  [/pistachios/, 'Nuts, pistachio nuts, raw'],
  [/peanuts/, 'Peanuts, all types, dry-roasted, without salt'],
  [/shredded coconut/, 'Nuts, coconut meat, dried (desiccated), not sweetened'],
  [/pecans/, 'Nuts, pecans'],
  [/cashews/, 'Nuts, cashew nuts, dry roasted, without salt added'],
  [/sunflower seeds/, 'Seeds, sunflower seed kernels, dried'],
  [/pumpkin seeds/, 'Seeds, pumpkin and squash seed kernels, dried'],
  [/walnuts/, 'Nuts, walnuts, english'],
  [/chia/, 'Seeds, chia seeds, dried'],
  [/hemp/, 'Seeds, hemp seed, hulled'],
  [/flaxseed/, 'Seeds, flaxseed'],
  [/sesame seeds/, 'Seeds, sesame seeds, whole, dried'],
  [/tahini/, 'Seeds, sesame butter, tahini, from roasted and toasted kernels (most common type)'],
  [/sesame oil/, 'Oil, sesame, salad or cooking'],
  [/olive oil mayonnaise/, 'Mayonnaise, reduced fat, with olive oil'],
  [/mayonnaise/, 'Salad dressing, mayonnaise, regular'],
  [/olive oil/, 'Oil, olive, salad or cooking'],
  [/canola oil|cooking spray/, 'Oil, canola'],
  // Meat, fish, tofu
  [/cooked chicken breast/, 'Chicken, broilers or fryers, breast, meat only, cooked, roasted'],
  [/chicken breast in water/, 'label: chicken breast in water'],
  [
    /^chicken (breast|tenders)/,
    'Chicken, broiler or fryers, breast, skinless, boneless, meat only, raw',
  ],
  [/whole chicken/, 'Chicken, broilers or fryers, meat and skin, raw'],
  [/chicken thighs/, 'Chicken, broilers or fryers, dark meat, thigh, meat only, raw'],
  [/chicken wings/, 'Chicken, broilers or fryers, wing, meat and skin, raw'],
  [/drumsticks/, 'Chicken, broilers or fryers, drumstick, meat and skin, raw'],
  [/ground chicken/, 'Chicken, ground, raw'],
  [/chicken sausage/, 'Sausage, Italian, turkey, smoked'],
  [/smoked turkey sausage/, 'Sausage, turkey, hot, smoked'],
  [/kielbasa/, 'Kielbasa, fully cooked, unheated'],
  [/smoked turkey/, 'Turkey, light or dark meat, smoked, cooked, skin and bone removed'],
  [/cooked turkey breast/, 'Turkey, whole, breast, meat only, cooked, roasted'],
  [/turkey breakfast sausage/, 'Sausage, turkey, breakfast links, mild, raw'],
  [/ground turkey/, 'Turkey, ground, 93% lean, 7% fat, raw'],
  [/deli turkey/, 'Turkey breast, sliced, prepackaged'],
  [/pepperoni/, 'Pepperoni, beef and pork, sliced'],
  [
    /beef top sirloin steak/,
    'Beef, top sirloin, steak, separable lean only, trimmed to 1/8" fat, all grades, raw',
  ],
  [
    /beef eye of round/,
    'Beef, round, eye of round roast, boneless, separable lean and fat, trimmed to 0" fat, all grades, raw',
  ],
  [
    /beef chuck roast/,
    'Beef, chuck, under blade pot roast or steak, boneless, separable lean and fat, trimmed to 0" fat, choice, raw',
  ],
  [/beef stew meat/, 'Beef, chuck for stew, separable lean and fat, all grades, raw'],
  [/cooked bacon/, 'Pork, cured, bacon, pre-sliced, cooked, pan-fried'],
  [/deli ham/, 'Ham, sliced, pre-packaged, deli meat (96%fat free, water added)'],
  [/ground beef/, 'Beef, ground, 90% lean meat / 10% fat, raw'],
  [
    /boneless pork shoulder/,
    'Pork, fresh, shoulder, (Boston butt), blade (steaks), separable lean and fat, raw',
  ],
  [/pork tenderloin/, 'Pork, fresh, loin, tenderloin, separable lean only, raw'],
  [/pork chops/, 'Pork, fresh, loin, top loin (chops), boneless, separable lean only, raw'],
  [
    /salmon in water|cooked salmon/,
    'Salmon, sockeye, canned, drained solids, without skin and bones',
  ],
  [/salmon/, 'Fish, salmon, Atlantic, farmed, raw'],
  [/tuna/, 'Fish, tuna, light, canned in water, without salt, drained solids'],
  [/white fish|\bcod\b/, 'Fish, cod, Atlantic, raw'],
  [/tilapia/, 'Fish, tilapia, raw'],
  [/shrimp/, 'Crustaceans, shrimp, raw'],
  [/extra-firm tofu/, 'Tofu, extra firm, prepared with nigari'],
  [/firm tofu/, 'Tofu, firm, prepared with calcium sulfate and magnesium chloride (nigari)'],
  [/silken tofu/, 'MORI-NU, Tofu, silken, firm'],
  [/soft tofu/, 'Tofu, soft, prepared with calcium sulfate and magnesium chloride (nigari)'],
  [/edamame/, 'Edamame, frozen, unprepared'],
  // Grains and bread
  [/steel-cut oats/, 'Oats'],
  [/oats/, 'Cereals, oats, regular and quick, not fortified, dry'],
  [/granola/, 'Snacks, granola bites, mixed flavors'],
  [/cornflakes/, 'Cereals ready-to-eat, RALSTON Corn Flakes'],
  [/tortilla chips/, 'Snacks, tortilla chips, unsalted, white corn'],
  [/corn tortilla/, 'Tortillas, ready-to-bake or -fry, corn'],
  [/tortilla/, 'Tortillas, ready-to-bake or -fry, whole wheat'],
  [/pie crusts/, 'Pie crust, standard-type, frozen, ready-to-bake, enriched'],
  [/graham cracker/, 'Cookies, graham crackers, plain or honey (includes cinnamon)'],
  [/vanilla wafers/, 'Cookies, vanilla wafers, lower fat'],
  [/wonton wrappers/, 'Wonton wrappers (includes egg roll wrappers)'],
  [/tortellini/, 'Tortellini, pasta with cheese filling, fresh-refrigerated, as purchased'],
  [/rice noodles/, 'Rice noodles, dry'],
  [/chow mein noodles/, 'Noodles, chinese, chow mein'],
  [/hamburger buns/, 'Rolls, hamburger or hot dog, whole wheat'],
  [/muffin/, 'Muffins, English, whole-wheat'],
  [/pita/, 'Bread, pita, whole-wheat'],
  [/breadcrumbs/, 'Bread, crumbs, dry, grated, plain'],
  [/bread/, 'Bread, whole-wheat, commercially prepared'],
  [/whole wheat flour/, 'Wheat flour, whole-grain'],
  [/flour/, 'Wheat flour, white, all-purpose, enriched, bleached'],
  [/whole grain pasta/, 'Pasta, whole-wheat, dry'],
  [/pasta|spaghetti|macaroni|fettuccine|lasagna noodles/, 'Pasta, dry, enriched'],
  [/bulgur/, 'Bulgur, dry'],
  [/cornmeal/, 'Cornmeal, degermed, enriched, yellow'],
  [/hominy/, 'Hominy, canned, white'],
  [/couscous/, 'Couscous, dry'],
  [/quinoa/, 'Quinoa, uncooked'],
  [/cauliflower/, 'Cauliflower, raw'],
  [/cooked brown rice/, 'Rice, brown, long-grain, cooked'],
  [/brown rice/, 'Rice, brown, long-grain, raw'],
  [/instant white rice/, 'Rice, white, long-grain, precooked or instant, enriched, dry'],
  [/white rice/, 'Rice, white, long-grain, regular, raw, enriched'],
  [/cornstarch/, 'Cornstarch'],
  // Beans
  [/black beans/, 'Beans, black, mature seeds, cooked, boiled, without salt'],
  [/white beans/, 'Beans, white, mature seeds, cooked, boiled, without salt'],
  [/pinto beans/, 'Beans, pinto, canned, drained solids'],
  [
    /(kidney|mixed) beans/,
    'Beans, kidney, red, mature seeds, canned, drained solids, rinsed in tap water',
  ],
  [/chili beans/, 'Beans, chili, barbecue, ranch style, cooked'],
  [/navy beans/, 'Beans, navy, mature seeds, raw'],
  [/lima beans/, 'Lima beans, immature seeds, frozen, baby, unprepared'],
  [/fresh green beans/, 'Beans, snap, green, raw'],
  [/no-salt-added green beans/, 'Beans, snap, green, canned, no salt added, drained solids'],
  [/green beans/, 'Beans, snap, green, frozen, all styles, unprepared'],
  [
    /chickpeas/,
    'Chickpeas (garbanzo beans, bengal gram), mature seeds, canned, drained, rinsed in tap water',
  ],
  [
    /black-eyed peas/,
    'Cowpeas, common (blackeyes, crowder, southern), mature seeds, cooked, boiled, without salt',
  ],
  [/split peas/, 'Peas, green, split, mature seeds, raw'],
  [/red lentils/, 'Lentils, pink or red, raw'],
  [/lentils.*uncooked/, 'Lentils, raw'],
  [/lentils/, 'Lentils, mature seeds, cooked, boiled, without salt'],
  // Sauces, seasoning, sweets
  [/soy sauce/, 'Soy sauce made from soy and wheat (shoyu), low sodium'],
  [/worcestershire/, 'Sauce, worcestershire'],
  [/barbecue sauce/, 'Sauce, barbecue'],
  [/sweet and sour/, 'Sauce, sweet and sour, ready-to-serve'],
  [/enchilada/, 'Sauce, enchilada, red, mild, ready to serve'],
  [/sriracha/, 'Sauce, hot chile, sriracha'],
  [/hoisin/, 'Sauce, hoisin, ready-to-serve'],
  [/hot sauce/, 'Sauce, ready-to-serve, pepper or hot'],
  [/pesto/, 'Sauce, pesto, ready-to-serve, refrigerated'],
  [/whole berry cranberry sauce/, 'Cranberry sauce, whole, canned, OCEAN SPRAY'],
  [/salsa/, 'Sauce, salsa, ready-to-serve'],
  [/dressing/, 'Salad dressing, italian dressing, commercial, regular'],
  [/ketchup/, 'Catsup'],
  [/mustard/, 'Mustard, prepared, yellow'],
  [/relish/, 'Pickle relish, sweet'],
  [/dill pickles/, 'Pickles, cucumber, dill or kosher dill'],
  [
    /dark chocolate/,
    'Candies, chocolate, dark, NFS (45-59% cacao solids 90%; 60-69% cacao solids 5%; 70-85% cacao solids 5%)',
  ],
  [/strawberry preserves/, 'Jams and preserves'],
  [/marmalade/, 'Marmalade, orange'],
  [/strong coffee/, 'Beverages, coffee, brewed, prepared with tap water'],
  [/semisweet chocolate chips/, 'Candies, semisweet chocolate'],
  [/cocoa powder/, 'Cocoa, dry powder, unsweetened'],
  [/balsamic/, 'Vinegar, balsamic'],
  [/cider vinegar/, 'Vinegar, cider'],
  [/red wine vinegar/, 'Vinegar, red wine'],
  [/vinegar/, 'Vinegar, distilled'],
  [/beef broth/, 'Soup, SWANSON, beef broth, lower sodium'],
  [/chicken broth/, 'Soup, chicken broth, low sodium, canned'],
  [/vegetable broth/, 'Soup, vegetable broth, ready to serve'],
  [/onion soup mix/, 'Soup, onion, dry, mix'],
  [/(taco|fajita|ranch) seasoning/, 'Seasoning mix, dry, taco, original'],
  [/italian seasoning|oregano/, 'Spices, oregano, dried'],
  [/nutritional yeast/, 'label: nutritional yeast'],
  [/baking powder/, 'Leavening agents, baking powder, double-acting, sodium aluminum sulfate'],
  [/vanilla extract/, 'Vanilla extract'],
  [/honey/, 'Honey'],
  [/maple/, 'Syrups, maple'],
  [/brown sugar/, 'Sugars, brown'],
  [/sugar/, 'Sugars, granulated'],
  [/^salt$/, 'Salt, table'],
  [/black pepper/, 'Spices, pepper, black'],
  [/garlic powder/, 'Spices, garlic powder'],
  [/onion powder/, 'Spices, onion powder'],
  [/chili powder/, 'Spices, chili powder'],
  [/curry powder|garam masala/, 'Spices, curry powder'],
  [/cumin/, 'Spices, cumin seed'],
  [/pumpkin pie spice/, 'Spices, pumpkin pie spice'],
  [/cardamom/, 'Spices, cardamom'],
  [/dried parsley/, 'Spices, parsley, dried'],
  [/cinnamon/, 'Spices, cinnamon, ground'],
  [/coriander/, 'Spices, coriander seed'],
  [/fennel/, 'Spices, fennel seed'],
  [/paprika/, 'Spices, paprika'],
  [/turmeric/, 'Spices, turmeric, ground'],
  [/ground ginger/, 'Spices, ginger, ground'],
  [/thyme/, 'Spices, thyme, dried'],
  [/dried basil/, 'Spices, basil, dried'],
  [/sage/, 'Spices, sage, ground'],
  [/cayenne|pepper flakes/, 'Spices, pepper, red or cayenne'],
  [/ground cloves/, 'Spices, cloves, ground'],
  [/allspice/, 'Spices, allspice, ground'],
  [/nutmeg/, 'Spices, nutmeg, ground'],
  [/baking soda/, 'Leavening agents, baking soda'],
  [/fresh dill/, 'Dill weed, fresh'],
  [/dill/, 'Spices, dill weed, dried'],
  // Fruit
  [/orange juice/, 'Orange juice, raw'],
  [/orange zest/, 'Orange peel, raw'],
  [/lemon zest/, 'Lemon peel, raw'],
  [/lemon/, 'Lemon juice, raw'],
  [/lime/, 'Lime juice, raw'],
  [/pineapple juice/, 'Pineapple juice, canned or bottled, unsweetened, with added ascorbic acid'],
  [/pineapple .*in juice/, 'Pineapple, canned, juice pack, solids and liquids'],
  [/pineapple/, 'Pineapple, raw, all varieties'],
  [/canned peaches/, 'Peaches, canned, juice pack, solids and liquids'],
  [/peaches/, 'Peaches, yellow, raw'],
  [/peach nectar/, 'Peach nectar, canned, with added ascorbic acid'],
  [/pears/, 'Pears, raw'],
  [/mango/, 'Mangos, raw'],
  [/strawberries/, 'Strawberries, frozen, unsweetened'],
  [/cranberries/, 'Cranberries, dried, sweetened'],
  [/fresh or thawed berries|fresh fruit|fresh blueberries/, 'Blueberries, raw'],
  [/blueberries|frozen berries/, 'Blueberries, frozen, unsweetened'],
  [/banana/, 'Bananas, raw'],
  [/apple juice/, 'Apple juice, canned or bottled, unsweetened, without added ascorbic acid'],
  [/applesauce/, 'Applesauce, canned, unsweetened, with added ascorbic acid'],
  [/apple/, 'Apples, raw, with skin'],
  [/grapes/, 'Grapes, red or green (European type, such as Thompson seedless), raw'],
  [/raisins/, 'Raisins, dark, seedless'],
  [/apricots/, 'Apricots, dried, sulfured, uncooked'],
  [/dates/, 'Dates, medjool'],
  [/avocado/, 'Avocados, raw, all commercial varieties'],
  [/green olives/, 'Olives, pickled, canned or bottled, green'],
  [/olives/, 'Olives, ripe, canned (small-extra large)'],
  // Vegetables
  [/frozen mixed vegetables/, 'Vegetables, mixed, frozen, unprepared'],
  [/mixed vegetables.*drained/, 'Vegetables, mixed, canned, drained solids'],
  [/tomato juice/, 'Tomato juice, canned, without salt added'],
  [/stewed tomatoes/, 'Tomatoes, red, ripe, canned, stewed'],
  [/crushed tomatoes/, 'Tomatoes, crushed, canned'],
  [
    /tomatoes.*(green chiles|14.5 oz|28 oz)/,
    'Tomatoes, red, ripe, canned, packed in tomato juice, no salt added',
  ],
  [/tomato paste/, 'Tomato products, canned, paste, without salt added'],
  [/tomato sauce/, 'Tomato sauce, canned, no salt added'],
  [/tomato/, 'Tomatoes, red, ripe, raw, year round average'],
  [/green chiles/, 'Peppers, chili, green, canned'],
  [/jalapeno/, 'Peppers, jalapeno, raw'],
  [/bell pepper/, 'Peppers, sweet, red, raw'],
  [/peppers/, 'Peppers, sweet, green, frozen, chopped, unprepared'],
  [/scallions?/, 'Onions, spring or scallions (includes tops and bulb), raw'],
  [/onion/, 'Onions, raw'],
  [/garlic/, 'Garlic, raw'],
  [/ginger/, 'Ginger root, raw'],
  [/baby carrots/, 'Carrots, baby, raw'],
  [/sliced carrots/, 'Carrots, canned, no salt added, drained solids'],
  [/carrot/, 'Carrots, raw'],
  [/celery/, 'Celery, raw'],
  [/bamboo shoots/, 'Bamboo shoots, canned, drained solids'],
  [/butternut squash/, 'Squash, winter, butternut, raw'],
  [/eggplant/, 'Eggplant, raw'],
  [/kale/, 'Kale, raw'],
  [/asparagus/, 'Asparagus, raw'],
  [/frozen broccoli/, 'Broccoli, frozen, chopped, unprepared'],
  [/broccoli/, 'Broccoli, raw'],
  [/pea pods/, 'Peas, edible-podded, frozen, unprepared'],
  [/no-salt-added peas/, 'Peas, green, canned, no salt added, drained solids'],
  [/peas/, 'Peas, green, frozen, unprepared'],
  [/brussels sprouts/, 'Brussels sprouts, raw'],
  [/bok choy/, 'Cabbage, chinese (pak-choi), raw'],
  [/\bbeets?\b/, 'Beets, raw'],
  [/okra/, 'Okra, frozen, unprepared'],
  [/napa cabbage/, 'Cabbage, chinese (pe-tsai), raw'],
  [/cabbage|coleslaw/, 'Cabbage, raw'],
  [/^collard greens/, 'Collards, raw'],
  [/collard/, 'Spinach, canned, regular pack, drained solids'],
  [/frozen chopped spinach/, 'Spinach, frozen, chopped or leaf, unprepared'],
  [/spinach/, 'Spinach, raw'],
  [/salad greens/, 'Lettuce, green leaf, raw'],
  [/romaine lettuce/, 'Lettuce, cos or romaine, raw'],
  [/cucumber/, 'Cucumber, with peel, raw'],
  [/zucchini/, 'Squash, summer, zucchini, includes skin, raw'],
  [/yellow squash/, 'Squash, summer, crookneck and straightneck, raw'],
  [/mushrooms/, 'Mushrooms, white, raw'],
  [/diced potatoes/, 'Potatoes, hash brown, frozen, plain, unprepared'],
  [/tater tots/, 'Potato puffs, frozen, unprepared'],
  [/cooked sweet potatoes/, 'Sweet potato, cooked, boiled, without skin'],
  [/sweet potato/, 'Sweet potato, raw, unprepared'],
  [/potato/, 'Potatoes, flesh and skin, raw'],
  [/pumpkin/, 'Pumpkin, canned, without salt'],
  [/ears of corn/, 'Corn, sweet, yellow, raw'],
  [/frozen corn/, 'Corn, sweet, yellow, frozen, kernels cut off cob, unprepared'],
  [/^corn$|^corn,/, 'Corn, sweet, yellow, canned, whole kernel, drained solids'],
  [/water chestnuts/, 'Waterchestnuts, chinese, canned, solids and liquids'],
  [/capers/, 'Capers, canned'],
  [/fresh basil/, 'Basil, fresh'],
  [/parsley/, 'Parsley, fresh'],
  [/cilantro/, 'Coriander (cilantro) leaves, raw'],
  [/mint/, 'Spearmint, fresh'],
  [/chives/, 'Chives, raw'],
];

/** A food that USDA has only by its parts: so many parts of each, by USDA's own names. */
const USDA = 'usda: ';
const parts = (...of: [number, string][]): string[] =>
  of.flatMap(([n, name]) => Array.from({ length: n }, () => USDA + name));

/** A bag of several vegetables counts as equal parts of what its words, or a normal bag, hold. */
const MIXES: readonly (readonly [RegExp, readonly string[]])[] = [
  [
    /coffee whole-milk greek yogurt/,
    parts([9, 'Yogurt, Greek, plain, whole milk'], [1, 'Sugars, granulated']),
  ],
  [/garlic and herb cheese spread/, parts([6, 'Cheese, cream'], [1, 'Butter, without salt'])],
  [
    /everything bagel seasoning/,
    parts(
      [3, 'Seeds, sesame seeds, whole, dried'],
      [1, 'Spices, onion powder'],
      [1, 'Spices, garlic powder'],
    ),
  ],
  [
    /crispy fried shallots/,
    parts(
      [2, 'Wheat flour, white, all-purpose, enriched, bleached'],
      [2, 'Oil, canola'],
      [1, 'Spices, onion powder'],
    ),
  ],
  [
    /beans in their liquid/,
    parts(
      [3, 'Beans, white, mature seeds, cooked, boiled, without salt'],
      [2, 'Beverages, water, tap, municipal'],
    ),
  ],
  [
    /coconut-milk yogurt/,
    parts(
      [2, 'Nuts, coconut milk, canned (liquid expressed from grated meat and water)'],
      [1, 'Sugars, granulated'],
      [9, 'Beverages, water, tap, municipal'],
    ),
  ],
  [
    /crispy fried onions/,
    parts(
      [2, 'Wheat flour, white, all-purpose, enriched, bleached'],
      [2, 'Oil, canola'],
      [1, 'Spices, onion powder'],
    ),
  ],
  [/speculoos cookies/, parts([9, 'Cookies, gingersnaps'], [1, 'Oil, canola'])],
  [/sweet chili sauce/, parts([1, 'Sugars, granulated'], [1, 'Beverages, water, tap, municipal'])],
  [
    /potato gnocchi/,
    parts(
      [7, 'Potatoes, flesh and skin, raw'],
      [3, 'Wheat flour, white, all-purpose, enriched, bleached'],
    ),
  ],
  [/cookie butter/, parts([7, 'Cookies, gingersnaps'], [3, 'Oil, canola'])],
  [
    /chili crisp/,
    parts([3, 'Oil, canola'], [1, 'Spices, onion powder'], [1, 'Spices, chili powder']),
  ],
  [/mascarpone/, parts([4, 'Cheese, cream'], [1, 'Butter, without salt'])],
  [/za'atar/, parts([1, 'Seeds, sesame seeds, whole, dried'], [1, 'Spices, thyme, dried'])],
  [/carrot, onion and celery mix/, ['carrot', 'onion', 'celery']],
  [/peppers and onions/, ['peppers', 'onion']],
  [/frozen stir-fry vegetables/, ['frozen broccoli', 'carrot', 'pea pods']],
  [/stir-fry vegetables|^mixed vegetables.*fresh/, ['broccoli', 'carrot', 'pea pods']],
];

/** Two foods USDA lists only by brand: calories, protein, carbs, fat and fiber in 100 g, from their labels. */
const LABELS: Record<string, number[]> = {
  'label: chicken breast in water': [107, 21.4, 0, 1.8, 0],
  'label: nutritional yeast': [375, 50, 31.2, 3.1, 18.8],
};

/** The words that say an allergen is in it. */
const HOLDS: Record<AllergenCode, RegExp> = {
  peanuts: /peanut|satay/,
  tree_nuts:
    /almond|walnut|pecan|cashew|pistachio|hazelnut|macadamia|pine nut|\bnuts?\b|marzipan|praline|pesto/,
  dairy:
    /(?<!soy |coconut |coconut-|almond |oat )milk(?! yogurt)|(?<!coconut-milk )yogurt|cheese|cheddar|mozzarella|feta|parmesan|(?<!peanut |almond |cookie )butter(?!nut| beans)|cream|whipped topping|wafers|whey|(?<!vegan (?:dark|semisweet) )chocolate|ranch|pesto|ghee|paneer|ricotta|kefir|half-and-half|gruyere|provolone|halloumi|cotija|queso fresco|pecorino|asiago|mascarpone|ravioli/,
  eggs: /\beggs?\b|pancake mix|tortellini|wonton|wafers|mayonnaise|aioli|meringue|gnocchi|ravioli/,
  fish: /salmon|tuna|\bfish\b|\bcod\b|tilapia|sardine|anchov(?!y-free)|worcestershire|furikake|bonito|dashi/,
  shellfish: /shrimp|prawn|crab|lobster|clam|mussel|oyster|scallop/,
  soy: /\bsoy\b|pancake mix|wafers|cream of (chicken|mushroom)|tofu|edamame|tempeh|miso|chocolate|teriyaki|hoisin|tamari|furikake|potsticker|speculoos|cookie butter|chili crisp/,
  sesame: /sesame|tahini|furikake|hummus|halva|za'atar|everything bagel|potsticker/,
  gluten:
    /(?<!almond |corn |rice )flour|bread|\bbuns?\b|pita|muffin|pasta|ziti|penne|spaghetti(?! squash)|macaroni|fettuccine|(?<!rice )noodle|tortellini|wonton|couscous|(?<!corn )tortilla(?! chips)|soy sauce|barley|bulgur|cracker|(?<!buck)wheat|panko|orzo|semolina|teriyaki|hoisin|seitan|farro|spelt|\brye\b|malt|whole grain|cream of (chicken|mushroom)|crust|pancake mix|cornflakes|wafers|baguette|bagel(?! seasoning)|ravioli|gnocchi|potsticker|pastry|\bcakes?\b|speculoos|cookie|gingersnap|crispy fried (onions|shallots)|farfalle|rotini|fusilli/,
};
/** The words of a food that a normal store brand may make with it, or beside it. */
const MADE =
  'deli\\b|bacon|protein powder|sausage|smoked turkey|kielbasa|pepperoni|tater tots|tortilla chips|cocoa|cacao|chocolate|broth|soup|onion mix|(taco|fajita|ranch) seasoning|dressing|pudding';
const BAKED = 'bread|buns|pita|muffin|crust|cracker|(?<!corn )tortilla(?! chips)|granola';
/** A bakery that makes loaves makes them beside egg bread and nut bread. */
const BAKERY = 'bread(?!crumb)|buns|pita|muffin|crust|cracker';
const PASTA =
  'pasta|ziti|penne|spaghetti(?! squash)|chow mein|egg noodles|macaroni|fettuccine|lasagna|couscous';
/** Nuts and seeds are shelled, roasted and bagged beside each other and beside snacks. */
const NUTS = 'almonds|cashew|pecan|pistachio';
const SEEDS = '(sunflower|pumpkin) seeds';
const SAUCES = 'chili beans|barbecue|sweet and sour|worcestershire|enchilada';
/** Loaves and pastry without the word bread; cookies, and the spread made of them; what is fried and sprinkled. */
const LOAF = 'baguette|bagel(?! seasoning)|puff pastry|sourdough';
const CAKE = '\\bcakes?\\b';
const COOKIES = 'speculoos|cookie|gingersnap';
const SPRINKLED = 'everything bagel|crispy fried (onions|shallots)';
const SHAPES = 'orzo|farfalle|rotini|fusilli|penne';
/** Wine is often cleared with egg or milk. */
const WINE = '(wine|sherry)(?! vinegar)';
const MAY_HOLD: Record<AllergenCode, RegExp> = {
  peanuts: new RegExp(
    `${NUTS}|almond milk|walnut|pesto|protein powder|wafers|${SEEDS}|granola|cocoa|cacao|chocolate|pine nuts|almond (flour|butter)|chili crisp|frozen yogurt|${COOKIES}`,
  ),
  tree_nuts: new RegExp(
    `${BAKERY}|${SEEDS}|pancake mix|protein powder|wafers|peanut|hummus|coconut|granola|cocoa|cacao|chocolate|flaxseed|chia|${LOAF}|${COOKIES}|${CAKE}|everything bagel|za'atar|chili crisp|frozen yogurt`,
  ),
  dairy: new RegExp(
    `${MADE}|${BAKED}|${NUTS}|${SEEDS}|wonton|${LOAF}|${COOKIES}|${CAKE}|gnocchi|potsticker|almond flour|${SPRINKLED}|marinara|${WINE}`,
  ),
  eggs: new RegExp(
    `${BAKERY}|${PASTA}|protein powder|breadcrumb|cocoa|dressing|soup mix|ranch|pesto|cashew|pumpkin seeds|${LOAF}|${COOKIES}|${CAKE}|potsticker|${SHAPES}|frozen yogurt|${WINE}`,
  ),
  fish: /dressing|barbecue|seaweed/,
  shellfish: /seaweed|furikake|potsticker/,
  soy: new RegExp(
    `${MADE}|${BAKED}|${PASTA}|${SAUCES}|${NUTS}|${SEEDS}|lentil|flaxseed|chia|pesto|tortellini|wonton|cornflakes|cornmeal|whipped topping|cooking spray|peanut butter|hummus|mayonnaise|in water|cooked salmon|seaweed|tuna|${LOAF}|${COOKIES}|${CAKE}|ravioli|gnocchi|almond flour|${SPRINKLED}|marinara|sweet chili|${SHAPES}|frozen yogurt|coconut-milk yogurt`,
  ),
  sesame: new RegExp(
    `${BAKED}|almonds|cashew|${SEEDS}|wafers|seaweed|teriyaki|hoisin|${LOAF}|${COOKIES}|almond flour|chili crisp`,
  ),
  gluten: new RegExp(
    `${MADE}|${SAUCES}|${NUTS}|${SEEDS}|lentil|oats|cornmeal|granola|corn tortilla|tamari|furikake|miso|everything bagel|za'atar|chili crisp|sweet chili|marinara|almond flour|frozen yogurt`,
  ),
};

/** Words that hold no allergen: how a food is cut, kept, sold or used. Look a food up before its word goes in here. */
const PLAIN = new Set(
  (
    'about added all anchovy any arugula as beaten bite boneless bowl boxes breading but canned ' +
    'cherry chipotle chunks cold cored counter crumbled crunchy crushed cubed cut dijon dish dishes ' +
    'dried drums each english fillet fillets finely flats florets for grated greek half halved ' +
    'hearts higher if in inch instant into kalamata kept kind large lb lean links liquid long low ' +
    'mashed medium melted minced mug no of optional or other oz packed pan peeled pickle pieces ' +
    'pitted plain puree purpose quartered quick removed rinsed ripe roasted rolled seed seeded seeds ' +
    'sharp shelled short shredded size skinless slices small smooth sodium softened some stalk stems ' +
    'arils balls box broken bunch chunk coarsely cob crosswise crusty cups curly divided dutch ' +
    'fingerling fire flat gold halves head heads heirloom hulled jar juiced julienned lacinato ' +
    'leaves lengthwise lightly loosely lower matchsticks medjool mild mini moons natural off on ' +
    'one only persian plum process pulled quarters raw refrigerated ribbons rind rings ripened ' +
    'room roughly russet scrubbed seedless shaved sheets shiitake shreds sifted skin skinned ' +
    'smashed snipped sprigs stemmed strip sweetened temperature undrained unpeeled unrefined vine ' +
    'well without za zested ' +
    'strips such syrup the thick thin thinly tin toasted torn trimmed unsalted unseasoned ' +
    'unsweetened vegan warm warmed wedges with'
  ).split(' '),
);
/** "Sauce" and "paste" name no food: they are known only behind the word that makes them one of the lists above. */
const NAMED_SAUCE =
  /(?<=\b(marinara|fish|chili|soy|tomato|barbecue|hot|hoisin|sour|enchilada|worcestershire|cranberry) )sauce\b|(?<=\b(tomato|garlic|guava) )paste\b/g;
/** Every other word of those lists: its food has figures, or its allergen is found by it. */
const NAMED = new Set(
  [...FOODS, ...MIXES]
    .map(([pattern]) => pattern)
    .concat(Object.values(HOLDS), Object.values(MAY_HOLD))
    .flatMap(({ source }) => source.replace(/\\[a-z]/g, ' ').match(/[a-z]{3,}/g) ?? [])
    .filter((word) => !/^(sauce|paste)$/.test(word)),
);
const isKnown = (word: string): boolean =>
  PLAIN.has(word) ||
  [word, `${word}s`, word.replace(/s$/, ''), word.replace(/es$/, '')].some((w) => NAMED.has(w));

/**
 * The recipes whose steps throw away the sauce of a bag: the foods of that sauce, and how much of them is eaten. Half
 * of what was in the bag stays on the food. All of the tofu's sauce goes into the bag, half of the pork's.
 */
const THROWN_AWAY: Record<string, readonly [RegExp, number]> = {
  'tgp/roast-pork-chimichurri': [/^(?!pork)/, 3 / 4],
  'tgp/baked-balsamic-tofu': [/^(?!extra-firm tofu)/, 1 / 2],
  // A quarter of the oil stays on the cheese.
  'tgp/marinated-feta-and-red-peppers': [/^(?!feta|roasted red peppers)/, 1 / 4],
  'tgp/marinated-mozzarella-and-tomatoes': [/^(?!fresh mozzarella|cherry tomatoes)/, 1 / 4],
  // Three of the twelve spoons of pesto; the rest is for another meal.
  'tgp/chicken-wrap-with-spinach-pesto': [
    /^(?!cooked chicken|whole wheat tortillas|avocado|baby spinach)/,
    1 / 4,
  ],
  // The syrup the sauce does not use.
  'tgp/ginger-orange-chicken-thighs-with-bok-choy': [/mandarin oranges/, 0.8],
};

/** The grams of a line that prints none. */
const small = (quantity: number | null, unit: string): number =>
  quantity === null ? 0.5 : quantity * (unit === 'tsp' ? 2 : 0.3);
/** What is eaten of the printed grams, by the words of the line: the rest is pod, rind, bone or stem. */
const EATEN: readonly (readonly [RegExp, number])[] = [
  [/in the pod/, 1 / 2],
  [/cut into wedges/, 1 / 3],
  [/^lemons/, 0.28],
  [/chicken wings/, 0.62],
  [/whole chicken/, 0.68],
  [/drumsticks/, 0.67],
  [/collard greens.*stems removed/, 0.57],
  [/parmesan rind/, 0],
  [/bone-in chicken/, 4 / 5],
  [/fresh cherries/, 0.9],
];
const eaten = (words: string): number => EATEN.find(([line]) => line.test(words))?.[1] ?? 1;

/** USDA's figures by the name of the food, as the food search has them. */
export function usdaByName(): Map<string, number[]> {
  type Row = { name: string; built_in?: string; fiber_g?: number | null } & Record<
    'calories' | 'protein_g' | 'carbs_g' | 'fat_g',
    number
  >;
  const { builtIn, foods } = readData('usda-foods.jsonl.gz', (file) => {
    const [head, ...lines] = gunzipSync(file).toString('utf8').trimEnd().split('\n');
    const { left_out_built_in: builtIn } = JSON.parse(head) as { left_out_built_in: Row[] };
    return { builtIn, foods: lines.map((line) => JSON.parse(line) as Row) };
  });
  const own = new Map(readJson<Row[]>('seed-foods.json').map((f) => [f.name, f.fiber_g]));
  return new Map([
    ...Object.entries(LABELS),
    ...[...foods, ...builtIn].map((f): [string, number[]] => [
      f.name.replace(/ \(Includes foods for USDA's .*\)$/, ''),
      [f.calories, f.protein_g, f.carbs_g, f.fat_g, f.fiber_g ?? own.get(f.built_in ?? '') ?? 0],
    ]),
  ]);
}

/** What the printed lines say for a recipe; a text when a line cannot be read. */
export function fromWords(r: LibraryRecipe, usda: Map<string, number[]>): Found | string {
  const sum = NUMBERS.map(() => 0);
  const contains = new Set<string>();
  const may = new Set<string>();
  const thrown = THROWN_AWAY[r.library_key];
  if (!thrown && r.instructions.some((step) => /throw away the sauce/i.test(step)))
    return 'a sauce is thrown away, and how much of it is eaten stands nowhere';
  for (const raw of r.ingredients) {
    const { name, note, grams, quantity, unit } = readIngredientLine(raw);
    // "no dressing" names what is not in it.
    const said = [name, note].filter(Boolean).join(', ').toLowerCase();
    const words = said.replace(/,? no [a-z]+/g, '');
    const unknown = words
      .replace(NAMED_SAUCE, '')
      .match(/\p{L}+/gu)
      ?.find((word) => !isKnown(word));
    if (unknown) return `no list knows "${unknown}" in "${words}"`;
    const left = thrown?.[0].test(words) ? thrown[1] : 1;
    for (const [code, pattern] of Object.entries(HOLDS))
      if (pattern.test(words)) contains.add(code);
    for (const [code, pattern] of Object.entries(MAY_HOLD)) if (pattern.test(words)) may.add(code);
    const mix = MIXES.find(([pattern]) => pattern.test(words))?.[1] ?? [words];
    for (const part of mix) {
      const food = part.startsWith(USDA)
        ? part.slice(USDA.length)
        : FOODS.find(([pattern]) => pattern.test(part))?.[1];
      const figures = usda.get(food ?? '');
      if (!figures) return `no food for "${part}"`;
      const share = ((grams ?? small(quantity, unit)) * eaten(words) * left) / mix.length / 100;
      figures.forEach((per, n) => (sum[n] += per * share));
    }
  }
  contains.forEach((code) => may.delete(code));
  return {
    ...(Object.fromEntries(NUMBERS.map((k, n) => [k, sum[n] / r.servings])) as Numbers),
    contains: canonicalAllergens([...contains]),
    may_contain: canonicalAllergens([...may]),
  };
}
