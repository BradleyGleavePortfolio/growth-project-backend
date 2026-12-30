# The big food list: how to put it in, and how to take it out

The list holds the packaged foods of the United States from two public files: USDA Branded Foods (public domain) and Open
Food Facts (Open Database License). About 880,000 foods, 300 MB. Food search reads it beside the live services. A button on
GitHub puts it into the live database: nothing is installed, and no new key is needed. It uses `FLY_API_TOKEN`, which the
environment `production-secrets` has already.

**Before the first time:** the live server has to carry this page's version of the code, so the server is released first
(Actions, "Fly Deploy", as always). Without that the button stops and says so.

## With the button

1. **Look.** On GitHub open this repository, press "Actions" at the top, and on the left "Food List (operator)". Press "Run
   workflow" on the right. Leave "Branch: main", `do` = look and the empty field as they are, and press the green button
   "Run workflow". A look writes nothing. GitHub builds the list first: that takes about five minutes.
2. **Approve.** When the list is built, a yellow box says that the run waits: press "Review deployments", tick
   `production-secrets`, press "Approve and deploy".
3. **Read.** When the run is green, scroll down on its page to "Food list (look)". One line begins with **it fits and costs
   nothing more**, or with **IT DOES NOT FIT**: then stop here and ask. Under it stands a long number: the name of this list.
   Copy all of it.
4. **Load.** "Run workflow" again with `do` = load, and paste the long number into the field below it. Approve as in step 2. It
   takes some minutes. The last line begins with "loaded" and says how many foods are in the database now. Pick a quiet
   hour: the app goes on, a little slower.
5. **Wait a day** before you judge the food search: it keeps an answer for 24 hours, so a search made before the load can
   miss the new foods until then.

**To take the list out:** "Run workflow" with `do` = take-back and an empty field, and approve. The last line says how many foods
are out. It takes seconds. A food that a client logged keeps its numbers. The search can show foods of the list for 24
hours more. A look and a load put it back.

When a run is red, the last line of its summary says why:

| It says                                                | What to do                                                                    |
| ------------------------------------------------------ | ----------------------------------------------------------------------------- |
| the live server did not answer                         | wait five minutes and start again; still so: tell the operator                |
| the live server does not have this button yet          | release the server from `main`, then start again                              |
| the list is not kept, with a reason                    | a public file has changed: tell the operator the line                         |
| IT DOES NOT FIT                                        | nothing is written: tell the operator the line                                |
| stopped, nothing written: any other reason             | the same                                                                      |
| stopped, the database did not answer as it should      | look again with the same long number, then load again. Twice does no harm     |
| nothing about a download, a build or a copy that broke | start again: a load is written whole or not at all, and a look writes nothing |

## Good to know

- A load is written whole or not at all. A second one of the same list changes nothing.
- The long number is the run of the look and the checksum of its list. GitHub keeps the list for 30 days; after that look
  again without a number, which builds a new one.
- "It fits" is worked out from the size of the database now, what the list takes, and the log the database keeps while it
  writes, against nine tenths of the 8 GB that Supabase's Pro plan holds
  (<https://supabase.com/docs/guides/platform/billing-on-supabase>, read 2026-12-30). The button cannot see which plan the
  database has.
- What the builder checks, and how a person reads its report, stands at the top of `scripts/brand-foods/build.py`.
