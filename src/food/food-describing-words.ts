// FOOD-RANK-2-BE: words of packaged foods' names, counted and not chosen: scripts/brand-foods/describing_words.py, from
// USDA's Branded Foods of 2026-10-29 (public domain). Do not edit by hand.
/** Words that only describe a food ("uncured", "creamy"). */
export const DESCRIBING_WORDS: ReadonlySet<string> = new Set(
  (
    'acai agave aged air al alaska alaskan alcoholic alkaline all aloe amaretto american an ancho ' +
    'ancient and angel angu animal antioxidant applewood arabica arrabbiata artificially artisan ' +
    'asadero asiago asian assorted atlantic au authentic autumn baby back baked baking balsamic ' +
    'banana barbecue barbeque based basil basmati batch battered bavarian bbq belgian bell between ' +
    'big birthday bittersweet black blackened blackeye blanched blast bleu blood bloody blue bold ' +
    'boston bourbon braised brazil breaded breakfast brewed bright bronze brown brussel bubble ' +
    'buffalo burnt butternut butterscotch buttery by cacao caesar cafe caffeine cage cajun ' +
    'california calorie calory canadian candied cannellini canola cantina caramelized carb ' +
    'carbonated caribbean carolina casing caught cayenne celebration champagne cheesy chef chia ' +
    'chicago chick chilli chimichurri chinese chipotle chive choc choco chocolatey chocolaty ' +
    'chopped christma chunky cinnamon circu citru city classic clean cling coarse cobb coco coconut ' +
    'colby cold cole color colored colossal complete con concord condensed confetti conversation ' +
    'cook cooked cooking cool corned cottage cotton country cracked crazy creamed creamy crema ' +
    'creole crinkle crispy crme crunchy crushed crusted crystallized cuban cubed cultured cured ' +
    'dairy dark day de decadent decorated decorating deep deli deliciou deluxe devil di diced diet ' +
    'dijon dipping dirty distilled double dr dragon dried drinking dry dulce durum dutch easter ' +
    'easy el elderberry energy england english enriched espresso european evaporated everything ' +
    'extra extreme eye fall family famou fancy farmhouse fashioned fat fe fed fennel fermented ' +
    'fiber fiery fiesta fine finely fire fired five fl flaky flame flavor flavored flax fluffy for ' +
    'forest four free freeze french fresh fried from frosted frozen fruity fuji full fully fun ' +
    'garbanzo garden garlic general genoa german ghost giant ginger gingerbread ginseng glazed ' +
    'gluten gochujang goji golden gourmet grade grapefruit grapeseed grass grated great greek green ' +
    'grey grill grilled grilling guava habanero halloween hamburger hand handmade happy hard ' +
    'hardwood harissa hatch hawaiian healthy hearty heat heavy heirloom hemp herb herbal hibiscu ' +
    'hickory high himalayan hint holiday home homemade homestyle honeycrisp hot hydration ice iced ' +
    'imitation immunity imported in indian indulgent inspired instant iodized irish island italian ' +
    'jalapeo jamaican japanese jasmine jellied jerk joe jordan juicy jumbo just kaiser kalamata ' +
    'kansa keto kettle key kickin kidney king kiwi korean kosher kung la lactose lady lake large ' +
    'lava lavender layer lemon lemongrass less light lightly lima lime limited limon liquid lite ' +
    'little lo long loui louisiana low lower lowfat lump luncheon lychee mac maca macchiato ' +
    'madagascar magic maine malt malted mandarin manzanilla maple maraschino marble mary mashed ' +
    'matcha maui me meatless mediterranean medium mega merry mesquite mex mexican meyer microwave ' +
    'mighty mild minced mineral mini mixed mocha moist moisture mojito mojo monster monterey moose ' +
    'moringa morning moroccan mountain movie multi multigrain my nacho naked natural naturally navy ' +
    'neapolitan neon neufchatel new no non nonfat northern not nutritional nutty ocean of old omega ' +
    'on or orange oregano organic oriental original orlean oven over pacific pad paleo pan panko ' +
    'pao paradise parboiled parmigiano part party passion passionfruit pastel pasteurized pb peach ' +
    'pecorino peppercorn peppered peppermint perfect perfectly performance peruvian petite philly ' +
    'pimento pina pine pink pinto pitted plain plant plantain poblano polish pomegranate popped ' +
    'popping poppy poppyseed porcini port portobello pot poultry pound powdered power pre premium ' +
    'prepared pressed prime probiotic process provolone pub puffed pulled pumpkin pure purified ' +
    'purple purpose quartered que queen quick rainbow raised ranch raspberry raw ready real red ' +
    'reduced refined refreshing refried restaurant ribeye riced rich ripe ripple rising road ' +
    'roasted robust rock rocky romano root rosemary rotisserie royal ruby rum russet rustic salted ' +
    'salty san savory scalloped scrambled sea seasonal seeded seedless self semi serrano serve ' +
    'sesame shaped sharp shaved sheep shelled shiitake short shredded sicilian signature simmer ' +
    'simply sized skim sliced slivered sloppy slow small smart smith smoke smoked smokehouse smokey ' +
    'smokin smoky smooth snickerdoodle snow sockeye sodium soft solid sour southern southwest ' +
    'southwestern soy spanish sparkling spearmint special spelt spiced spicy split sponge spooky ' +
    'sport spreadable spring sprouted sriracha st steakhouse steel stewed sticky stir stone ' +
    'straight strained street style summer sun sundae sundried sunflower super swedish sweet ' +
    'sweetened swiss tandoori tangy tapioca tartar tasty tempura tequila teriyaki tex texa thai the ' +
    'theater thick thousand three tikka tiny to toasted toaster track trader traditional trail tri ' +
    'tricolor triple tropical tso turkish tuscan twin twisted two ultimate ultra unbleached uncured ' +
    'unsalted unsweetened valentine vanilla variety vegan vegetarian veggie velvet vera vermont ' +
    'very vietnamese vintage virgin virginia vitamin vodka wasabi watermelon wavy wax west whey ' +
    'whipped whipping whiskey white whole wholesome wide wild wildberry wine winter wood ' +
    'worcestershire world yellow yerba york young zero zest zesty'
  ).split(' '),
);
/** Words of 50 or more brands that name a food as well ("brew", "cupcake"), so no brand's own product. */
export const ENDING_WORDS: ReadonlySet<string> = new Set(
  (
    'added adobo albacore ale alfredo almond almondmilk alternative amaranth andouille apple ' +
    'applesauce apricot artichoke artisanal arugula asada asparagu assortment avocado bacon bag ' +
    'bagel baguette bake bakery ball bar bark barley barrel base batter bay bean bear beef beer ' +
    'beet belly belt berry best better beverage biscotti biscuit bisque bit bite blackberry blanco ' +
    'bleached blend blended bliss blondie blossom blueberry boil boiled bologna bolognese bomb bone ' +
    'boneless boost bottle bottom bouillon bowl box bran brand brat bratwurst bread breadstick ' +
    'break breast brew brie brioche brisket brittle broccoli broth brownie browny brulee bruschetta ' +
    'buckwheat bun bunny burger burrito burst butter butterfly buttermilk button cabbage cake can ' +
    'candy cane cantaloupe caper cappuccino caramel cardamom carne carnita carrot case cashew ' +
    'cassava casserole cauliflower cavatappi celery center cereal chai chamomile chamoy cheddar ' +
    'cheese cheeseburger cheesecake cherry chestnut chew chewy chicharrone chicken chickpea chile ' +
    'chili chily chip chocolate choice chop chorizo chow chowder chuck chunk churro chutney ' +
    'ciabatta cider cilantro clam claw clover club cluster co coated coating cob cobbler cocktail ' +
    'cocoa cod coffee cola colada coleslaw collard collection combination combo company concentrate ' +
    'concentrated condiment cone confection cookie cooky corn cornbread cotija count couscou ' +
    'covered cow crab crabmeat cracker cracklin craft crafted cranberry cream creamer creamery ' +
    'creme crepe crescent crisp croissant crouton crumb crumble crumbled crunch crust crystal ct ' +
    'cube cucumber cumin cup cupcake curd curl currant curry custard cut danish date delight ' +
    'dessert deveined dill dinner dinosaur dip dipped dipper dish dispenser dog donut dough dream ' +
    'dressing drink drizzle drizzled drop duck dumpling duo dusted eat edamame edible edition egg ' +
    'eggnog eggplant elbow electrolyte empanada enchilada enhanced enhancer essential extract ' +
    'fajita falafel farfalle farm farmer farro favorite feta fettuccine field fig filet filled ' +
    'fillet filling finest finger fish flake flat flatbread flaxseed florentine floret flounder ' +
    'flour flower focaccia fontina food frank frankfurter fresca fresco freshly fritter frosting ' +
    'fruit fry fudge fusilli fusion gallo gel gelatin gelato gem gherkin giardiniera gift glaze ' +
    'gnocchi go goat gold good gorgonzola gouda graham grain granola granulated grape gratin gravy ' +
    'grinder grit ground guacamole gum gumball gumbo gummi gummy haddock hair half halve ham ' +
    'handcrafted harvest hash havarti hazelnut health heart herring hoagie hole hominy honey ' +
    'horchata horseradish house hummu icing infused infusion it jack jalapeno jam jambalaya jelly ' +
    'jerky juice juju kabob kale kefir kernel ketchup kid kielbasa kimchi kit kitchen kombucha lamb ' +
    'lasagna latte layered lb leaf lean leave leche leg lemonade lentil lettuce licorice life ' +
    'limeade linguine link liver loaded loaf lobster loin lollipop love lover macadamia macaroni ' +
    'macaroon mackerel made mahi mango margarine margarita margherita marinade marinara marinated ' +
    'market marmalade marsala marshmallow masala mate mayo mayonnaise meal meat meatball meatloaf ' +
    'medley mein melon melt meringue milk milkfat milkshake millet minestrone mint miso mix mixer ' +
    'modena molasse mole more mousse mozzarella muenster muesli muffin mug mushroom mussel mustard ' +
    'naan nature nectar nib nog nonpareil noodle nougat nugget nut nutrition oat oatmeal oatmilk ' +
    'off oil okra olive one onion orchard oreo orzo ounce oyster oz pack packed packet palm pancake ' +
    'panettone papaya paprika pareil parfait parmesan parsley pasta paste pastrami pastry patty pea ' +
    'peache peanut pear pearl pecan peel peeled penne pepita pepper pepperoncini pepperoni pesto ' +
    'picante pickle pickled pico pie piece pilaf pimiento pineapple pinwheel pistachio pita pizza ' +
    'platter plu plum pocket pod pollock pomodoro pop popcorn popper pork portabella portion potato ' +
    'pouch pouche powder praline preserve pretzel primavera product prosciutto protein prune ' +
    'pudding puff pulp pumpernickel punch puree py quality quarter quesadilla queso quiche quinoa ' +
    'raisin ramen ranchero ravioli recipe reggiano regular relish replacement reserve rhubarb rib ' +
    'ribbon rice ricotta rigate rigatoni rind ring ripened risotto roast rod roll rolled romaine ' +
    'rose rotini round rub rye sage salad salame salami salmon salsa salt saltine sandwich ' +
    'sandwiche santa sardine sauce sauerkraut sausage scallop scampi scone scramble seafood season ' +
    'seasoned seasoning seaweed seed select selection seltzer semolina set shake shape shark sheet ' +
    'shell sherbet shop shortbread shortcake shot shred shrimp side simple single sirloin size ' +
    'skillet skin skinless slaw slice slider smoothie snack snacker snacking snap snowflake soda ' +
    'sorbet soup sourdough soybean spaghetti spear specialty spice spinach spiral splash spray ' +
    'spread sprinkle sprinkled sprout square squash squeezable squeeze squid star starch starlight ' +
    'starter steak steam stem stevia stew stick stix stock straw strawberry streusel string strip ' +
    'stripe stroganoff stuffed stuffing sub sugar sunrise superfood superfruit supreme sushi ' +
    'sweetener swirl swirled syrup table taco taffy tahini tail tamale tamari tamarind tangerine ' +
    'tapenade tart taste tea tender tenderloin thigh thin thyme tidbit tilapia time tin tip ' +
    'tiramisu toast toffee tofu tomatillo tomato tonic top topped topper topping tortellini ' +
    'tortelloni tortilla tossed tostada tray treat tree trio truffle tube tuna turkey turmeric ' +
    'turtle twist tzatziki uncooked unfiltered unicorn up valley vegetable veggy verde vermicelli ' +
    'vinaigrette vinegar wafer waffle walnut water wedding wedge wheat wheel wiener wildflower wing ' +
    'wisconsin wonton worm wrap wrapped yam yeast yellowfin yogurt you ziti zucchini'
  ).split(' '),
);
