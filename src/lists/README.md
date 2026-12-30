# Shopping list

Two old lists and one new read stand side by side.

- `GET/POST/PATCH/DELETE /lists/grocery` and `/lists/shopping` (`lists.controller.ts`): the saved rows of each list, as
  every phone before SHOP-V1 reads them. Their answers do not change.
- `GET /me/shopping-list` (`shopping-list.controller.ts`, SHOP-V1-BE-1): the one list. It holds both lists above, the
  recipes a client chose, and the food of the meals planned for the coming seven days.

An older server answers 404 on `/me/shopping-list`: a phone then shows the two old lists.

## GET /me/shopping-list?date=2027-01-28

`date` is the phone's own day; only yesterday, today and tomorrow by the server's clock are taken (400
`SHOPPING_LIST_DAY`). Without it the server takes the client's time zone.

```json
{
  "date": "2027-01-28",
  "meals": [
    {
      "id": "plan.2027-01-28.<part>.<slot>",
      "day": "2027-01-28",
      "slot_label": "dinner",
      "name": "Chili night",
      "recipe_id": "...",
      "servings": 1.5,
      "off": false
    }
  ],
  "recipes": [{ "id": "...", "title": "Beef and Bean Chili", "servings": 4 }],
  "items": [
    {
      "id": "...",
      "name": "kidney beans",
      "quantity": 0.75,
      "unit": "can",
      "size": "15 oz",
      "grams": 187.5,
      "words": null,
      "is_checked": false,
      "meal_id": "plan....",
      "recipe_id": null,
      "added_at": null
    }
  ]
}
```

- An item is one food of one meal, of one recipe, or (both ids null) what the client typed. The phone adds up items of
  one name, unit and size, and names the meals and recipes behind the sum. The server never adds up.
- `quantity: null`: the text gives no amount. `words`: an amount only words say; show it, never add it up.
- A planned meal's food is in the client's portion. The coach's own foods for the meal are that portion; a meal that is
  its recipe brings the recipe's lines times the servings the meal says. A chosen recipe stands whole.
- A meal that brings no food is not in `meals`. One that is `off` is, and its food is not in `items`.
- `recipes[].title` is null when the client can no longer open the recipe.

## PATCH /me/shopping-list `{ "ids": [...], "is_checked": true, "off": true }`

One call for any ids of items and meals, at most 1000, with `is_checked`, `off` or both. "Take off" sends a meal's id (or
the ids of a recipe's items), "Clear checked" the ids of what is ticked, both with `off: true`; Undo sends the same ids
with `off: false`. An id that is not on the caller's list is left out in silence. Answer: `{ "changed": 3 }`.

## PUT /me/shopping-list/recipes/:id

Puts the food of a recipe the client can open on the list, once. Answer: `{ "added": 12 }`, 0 when it stands there.

What a client types goes to `POST /lists/grocery`, as before.

## What is stored

The food of the plan is worked out at every read and stands in no table, so a changed plan changes the list by itself.
`ShoppingPlanMark` holds only what a client ticked or took off, for one day, one meal and one amount: more of a food, or
another meal in its place, is open again. `ListItem.off_at` is a saved row that was taken off: gone for good a day later.
There is no timer: both are cleared away when the same person's list is read or changed.
