# The big food list: how to put it in, and how to take it out

The list holds the packaged foods of the United States from two public files: USDA Branded Foods (public domain) and Open
Food Facts (Open Database License). About 880,000 foods, 300 MB. Food search reads it beside the live services. A button on
GitHub puts it into the live database: nothing is installed, and no new key is needed. It uses `FLY_API_TOKEN`, which the
environment `production-secrets` has already.

**Before the first time:** the live server has to carry this page's version of the code, so the server is released first
(Actions, "Fly Deploy", as always). Without that the button stops and says so. Before a load it also looks whether the button
on the live server is the one that loads in small parts, and stops with the same words when it is an older one.

## With the button

1. **Read the plan, once, before the first look.** Open <https://supabase.com/dashboard/org/_/billing> (in Supabase: the
   organization that the app's project belongs to, then "Billing"). Under "Subscription Plan" it has to say Pro. The button
   counts with the 8 GB of that plan and cannot see which one it is. Another plan: stop here and ask.
2. **Look.** On GitHub open this repository, press "Actions" at the top, and on the left "Food List (operator)". Press "Run
   workflow" on the right. Leave "Branch: main", `do` = look and the empty field as they are, and press the green button
   "Run workflow". A look writes nothing. GitHub builds the list first: that takes about five minutes.
3. **Approve.** When the list is built, a yellow box says that the run waits: press "Review deployments", tick
   `production-secrets`, press "Approve and deploy".
4. **Read.** When the run is green, scroll down on its page. Under "The list is built" stands how many foods the list holds,
   and under "Food list (look)" one line begins with **it fits the 8 GB of the Pro plan**. Below that stands a long number:
   the name of this list. Copy all of it. A list that does not fit makes the run red, and no long number stands there. When
   the run is red, stop here: the table below says what to do.
5. **Load.** Best late in the evening or early in the morning, not at a mealtime, when clients log their food. A load takes
   about a quarter of an hour: it goes in small parts, rests between them, and stops by itself when the database gets slow
   or the live server is silent. "Run workflow" again with `do` = load, and paste
   the long number into the field below it. A load takes the list of a look on main. After a minute the yellow box is there,
   and under "The list of your look" stands how many foods it will put in. **Approve it only if you started this load
   yourself and the number of foods is the one from your look**, as in step 3; else press "Reject". The last line begins with
   "loaded" and says how many foods are in the database now.
   - **What is normal:** the line "50,000 of 878,154 so far" within about a minute and a half after "it fits", and the next
     ones at the same pace. "The database is slow to answer: the load waits" now and then is normal too.
   - **When to press "Cancel run"** (at the top right of the run's page): no new line for two minutes, the gap between two
     lines has doubled, or a search for "milk" in the app takes longer than three seconds. Nothing is lost by it: what is
     in stays in, and the page then says whether the load has ended.
6. **Wait a day** before you judge the food search: it keeps an answer for 24 hours, so a search made before the load can
   miss the new foods until then.

**To take the list out:** "Run workflow" with `do` = take-back and an empty field, and approve. The last line says how many foods
are out. It takes seconds. A food that a client logged keeps its numbers. The search can show foods of the list for 24
hours more. A look and a load put it back.

When a run is red, the last line of its summary says why:

| It says                                                | What to do                                                                |
| ------------------------------------------------------ | ------------------------------------------------------------------------- |
| the live server did not answer                         | wait five minutes and start again; still so: tell the operator            |
| the live server does not have this button yet          | release the server from `main`, then start again                          |
| the list is not kept, with a reason                    | a public file has changed: tell the operator the line                     |
| a load takes the list of a look on main                | look first, and copy the long number that this look gives                 |
| GitHub does not know the run, or another list is named | copy the long number again, all of it, and start again                    |
| another run holds the list                             | wait five minutes and look again: the look says what is there now         |
| IT DOES NOT FIT                                        | nothing is written: tell the operator the line                            |
| stopped, nothing written: any other reason             | the same                                                                  |
| stopped, so many foods are in and stay in              | load again with the same long number when it is quiet: it goes on there   |
| the live server gave no answer twice in a row          | open the app: when it works again, the same as in the line above          |
| THE LOAD MAY STILL BE RUNNING                          | start again with `do` = take-back: that ends it and takes the list out    |
| stopped, the database did not answer as it should      | look again with the same long number, then load again. Twice does no harm |
| nothing about a download, a build or a copy that broke | start again: a second load does no harm, and a look writes nothing        |

## Good to know

- A load goes in 500 foods at a time. One that stops in the middle, or that you cancel, leaves in what it has written: each
  of those foods is whole, the search uses them, and the next load of the same list goes on there. A second load of a whole
  list changes nothing.
- After each part it looks up one food. Longer than 0.3 seconds, or a part that took longer than 3: it waits 20 seconds and
  looks again, and after five such waits in a row it stops. The run on GitHub asks the live server every 15 seconds whether
  it is ready, and ends a load after two silent answers. The numbers stand in `PACE` in `scripts/brand-foods/button.ts`.
- Up to 2026-12-30 the one connection of a load made the database hold more than half a gigabyte of memory, more than a
  small one has. Now it is a few megabytes.
- Only one run works at a time, and one that waits for its approval holds the next one back. Approve or reject a look that
  nobody needs any more.
- For a newer list, take the old one out first, then look and load. A load alone would leave in the foods that are gone from
  the newer files.
- The long number is the run of the look and the checksum of its list. GitHub keeps the list for 30 days; after that look
  again without a number, which builds a new one.
- "It fits" is worked out from the size of the database now, what the list takes, and the log the database keeps while it
  writes, against nine tenths of the 8 GB that Supabase's Pro plan holds
  (<https://supabase.com/docs/guides/platform/billing-on-supabase>, read 2026-12-30). The button cannot see which plan the
  database has.
- A look writes nothing, but with the list in the database it reads all of it once. Do it at a quiet hour, as a load.
- What the builder checks, and how a person reads its report, stands at the top of `scripts/brand-foods/build.py`.
