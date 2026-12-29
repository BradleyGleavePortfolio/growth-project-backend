# Where the recipes of the app come from

`library-recipes.json` holds 92 recipes. All come from six cookbooks of the US Department of Veterans Affairs (VA),
Nutrition and Food Services. They are works of the US federal government. Read on 2026-12-24 and 2026-12-28.

## Why we may use them

The notice at https://department.va.gov/copyright-policy/ says: "Pursuant to federal law, government-produced
materials appearing on this and other VA websites are not copyright protected."

The text of the six books holds no copyright sign, no "adapted from" and no "submitted by". This was a search of the
text, not legal advice.

| Book                                    | Recipes | File on www.nutrition.va.gov                                          |
| --------------------------------------- | ------- | --------------------------------------------------------------------- |
| Cooking with Ease, January 2023         | 24      | NUTRITION/docs/Cookbooks/CookingWithEaseCookbookJAN2023.pdf           |
| Cost-Friendly Cooking, 2026             | 22      | NUTRITION/docs/Cookbooks/CostFriendlyCooking2026.pdf                  |
| One-Pot Meals, November 2022            | 17      | NUTRITION/docs/Cookbooks/OnePotMealsCookbookNOV2022.pdf               |
| Practical Plant-Based Cooking, May 2023 | 12      | NUTRITION/docs/Cookbooks/PracticalPlantBasedCookingMAY2023.pdf        |
| Garden to Table, 2021                   | 6       | NUTRITION/docs/UpdatedPatientEd/2021GardentoTableCookbook.pdf         |
| Cooking Around the World, 2022          | 11      | NUTRITION/docs/UpdatedPatientEd/2022CookingAroundtheWorldCookbook.pdf |

`source_page` of a recipe is the page in the PDF.

## What was taken and what is ours

- Taken: which foods, how much of each, times, servings, safe temperatures. The time to prepare has the minutes a dish
  chills or is pressed in it. Only what stands overnight is left out; those recipes have the tag `overnight`.
- Ours: every step, every line that describes a recipe, most names, the numbers, the allergens, the tags.
- Not taken: photos, logos, page design, tips. No recipe says or hints that the agency stands behind the app.
- Changed: Peanut Butter Bites counts two balls as a serving, the book one. Spinach and Pepper Frittata and Grilled
  Fish and Zucchini Packets leave out the potatoes of the book. Cottage Cheese Herb Dip makes three servings, the book
  six. Crispy Chickpea Falafel leaves out a pinch of cardamom.
- Added: a safe temperature where the book had none, how long it keeps, what a store brand may hold, and the mark for
  pork on sausage, whose casing is often pork.

Two more books of the VA are not used: Healthy Cooking at Home (March 2021) says it was adapted from online resources,
and the oncology cookbook marks many recipes as adapted from blogs, magazines and newspapers.

## The numbers

One serving, from the grams in `library-recipes.foods.json` and USDA FoodData Central (https://fdc.nal.usda.gov, public
domain): SR Legacy, and two branded entries for foods it does not have, nutritional yeast (2594607) and canned chicken
breast in water (2629210).

A sauce that is thrown away counts by half. Three recipes lay the food in a bag with a sauce and throw away what is left
in it: Roast Pork with Chimichurri, Lamb and Vegetable Kabobs, Baked Balsamic Tofu. The books count the whole sauce. How
much stays on the food was not measured. Half of it is an estimate, rather too high than too low.

Some foods stand for another that USDA does not list, all in small amounts or close in kind:

- ranch, fajita and salt-free taco seasoning: taco seasoning; Italian seasoning: oregano; garam masala: curry powder
- rice vinegar: distilled vinegar; Dijon mustard: yellow mustard; canned diced tomatoes with chiles: canned tomatoes
- mixed beans: kidney beans; frozen berries: frozen blueberries; mixed fruit: blueberries or mango
- Italian chicken sausage: Italian turkey sausage; pouch salmon: canned salmon; coleslaw mix: cabbage
- instant and quick brown rice, uncooked: brown rice, uncooked
- a bag of mixed vegetables: its parts, as the working table shows them

## The allergens

The nine that US law names. `contains` is in the food; `may_contain` is what a normal store brand of it can hold, looked
up on a few labels. Both hide a recipe from a client with that allergy. No dietitian has read them, and nobody has
cooked the recipes for this file.
