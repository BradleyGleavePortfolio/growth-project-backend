# The app's own recipes: how to put them in

The recipes lie in `prisma/data/library-recipes.json`. A client sees them once they are loaded into the live database.
A button on GitHub does that: nothing is typed, nobody opens a terminal, and no new key is needed. It uses
`FLY_API_TOKEN`, which the environment `production-secrets` has already.

**Before the first time:** the live server has to carry this page's version of the code, so the server is released first
(Actions, "Fly Deploy", as always). Without that the button stops and says so.

## With the button

1. **Look.** On GitHub open this repository, press "Actions" at the top, and on the left "Recipes Load (operator)". Press
   "Run workflow" on the right. Leave "Branch: main" and `do` = look, and press the green button "Run workflow". A look
   writes nothing.
2. **Approve.** After a few seconds the run "Recipes: look" stands at the top of the list. Open it. After about a minute a
   yellow box says that it waits: press "Review deployments", tick `production-secrets`, press "Approve and deploy".
3. **Read.** When the run is green, scroll down on its page to "Recipes (look)". The first line names the database. Then
   each recipe that a load would touch: `new`, `changed` with what differs, or `withdrawn`. The last line counts them. In
   an empty table it says 508 new and 0 withdrawn. Where the 287 are loaded, 221 new, 2 changed (the two dishes
   with egg noodles), 285 the same and 0 withdrawn; where only the 96 of 2026-12-30 are, 412 new, 1 changed, 95 the same
   and 0 withdrawn.
   Is a recipe there that you did not expect? Stop here and ask.
4. **Load.** The same as steps 1 to 3 with `do` = load. The last line begins with "loaded".
5. **Check.** Look once more (steps 1 to 3). Now it says 0 new, 0 changed and 508 the same.

When a run is red, the last line of its summary says why:

| It says                                                               | What to do                                                         |
| --------------------------------------------------------------------- | ------------------------------------------------------------------ |
| the live server did not answer                                        | wait five minutes and start again; still so: tell the operator     |
| the live server does not have the loader yet, or another list         | release the server from `main`, then start again with step 1       |
| stopped, nothing written: the file ... is missing, cut off or damaged | nothing to do for you: tell the operator the line                  |
| stopped, nothing written: any other reason                            | the same                                                           |
| stopped, the database did not answer as it should                     | look again; when the look is right, load again. Twice does no harm |
| nothing from the loader at all                                        | the server did not answer: wait five minutes and start again       |

## Good to know

- A load is written whole or not at all. A second one changes nothing.
- **A correction:** change the files, run both checks (`scripts/README.md`), merge, release the server, look, load. The
  recipe keeps its place in every bookmark, day and plan.
- **To take a recipe out:** take it out of `library-recipes.json` and `library-recipes.foods.json`, then the same way. It is
  withdrawn: it leaves the list, the suggestions of the Prep guide and what a coach or Roman can pick. It is never
  deleted: whoever has it in a bookmark, a day or a plan can still open it. Is something wrong with it? Correct it and
  load first, and take it out after that. Put back into the file, it is offered again.
- **A new key** (`library_key`) on the same title is the same recipe: its row goes on under the new key, and the title is
  never there twice.
- A recipe that a coach or a client wrote is never read, counted or changed.
