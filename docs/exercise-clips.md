# Exercise clips: how to put them in

A clip is one MP4 file. It plays on the page of its exercise in the app as soon as it lies in the private bucket
`exercise-clips` under the id of the exercise: `push-003.mp4` is the Push Up. No release is needed.

The films are bought. Their licence forbids open addresses of the files and any list of them, so a film, a still or a
link never goes into this repository, an issue, a log or a chat.

## With the button

1. **The key, once.** On GitHub open this repository, Settings, Environments, `production-secrets`. Is
   `SUPABASE_SERVICE_ROLE_KEY` in the list of its secrets? Then go on with step 2. If not: in Supabase open the project,
   Project Settings, API Keys, and copy the secret key (it starts with `sb_secret_`). Back on GitHub press "Add
   environment secret", name `SUPABASE_SERVICE_ROLE_KEY`, paste the key as its value, "Add secret". The key opens the
   whole project: it goes nowhere else.
2. **The films.** Put the seller's ZIP, or a folder with the films, into a Dropbox and make a share link of it. If the seller
   gives a choice, take only the wide 1920x1080 films without a logo, and give no folder a person's name: folder names
   can show in the public log. Then, on the same page as the key, press "Add environment secret", name
   `CLIPS_SOURCE_LINKS`, paste the link as its value, "Add secret". More links: one a line. If `CLIPS_SOURCE_LINKS` is in
   the list already, press the pencil beside it, paste the new value and save: it takes the place of the whole old one.
   Without a Dropbox: leave that secret out and put the films into a folder `_in` inside the bucket (Supabase, Storage,
   `exercise-clips`). Folders in it are fine. Unzip a large ZIP first: Supabase refuses a file above the project's limit.
3. **Look.** Actions, "Clips Load (operator)", "Run workflow", branch `main`, `do` = look, `which` = same, and the green button
   "Run workflow". Nothing is loaded by a look.
4. **Approve.** Every run waits for the owner. Open the new run, after about a minute press "Review deployments", tick
   `production-secrets`, "Approve and deploy". When it is done, its page shows the summary: each exercise that has a film,
   with the film's name beside it, those without one, the close ones that wait for a yes, and the names that fit no
   exercise. "ZIP files not opened": a ZIP lies too deep in others, unzip them once and share the folder again. When the
   key or the folder is missing, the run is red and its last line says which one.
5. **Load the first ones.** The same as steps 3 and 4 with `do` = load and `which` = house: the exercises of the house
   programs. The summary says how many were loaded and names each one that was left out, with the reason.
6. **Look at the sheets.** In Supabase, Storage, `exercise-clips`, folder `_check`, the newest `run-...`: three small stills
   of each clip, with the name of our exercise and the name of the film under them, 24 clips on a sheet. A clip plays in the
   app from the moment it is loaded, so look at them right away. Then wait ten minutes, open three of these exercises in
   the app, one of them on an iPhone, and play their clips.
7. **Take the wrong ones out.** `do` = remove, `ids` = their ids, all in one run, such as `push-003, core-001`. Approve it as
   in step 4. They are gone from the app within ten minutes and stay out, whatever is loaded later. To bring one back:
   `do` = load, `which` = ids, and its id in `ids`.
8. **Load the rest.** `do` = load, `which` = same: every film that shows the same movement. This can take more than an hour.
   Then steps 6 and 7 again.
9. **The close ones.** A close film shows a slightly different movement, position or tool. It is loaded only after the
   owner's yes: tell the operator which ones, a small change to the list lets them in, and `which` = all loads them.
10. **Clean up.** When everything is loaded, delete the secret `CLIPS_SOURCE_LINKS`, the share link and the folder `_in`.

What `which` means: `house`, `same` and `all` as above, `ids` only those written in `ids`. For several ids put all of them into
one run. A run that names an id may also replace the clip that lies there: `house`, `same` and `all` never do, they leave
another clip alone and name it, also one that was put in by hand.

The run takes the sound and all notes out, makes each film 1280 wide and small, and checks it: does it play on an iPhone,
its shape, its length, its size. One that is cut off or bad is named with its reason and left out, the others go on. A clip
that is there already is not sent again, and a run that fails takes no clip away. All files on GitHub's machine are
deleted at the end.

**The list.** `scripts/clips/seller-first.data.ts` holds our id and the seller's name of the film. A file is found by the name
of its film or by the film's public title, whole and without signs, also with a number, a size or a version behind it, and an
exact name goes first. It is never found by a similar name. When two different films fit one exercise, neither is taken and
both are named. If a film has another name than the list says, change it there. A close film is used only once its id stands
in `closeAllowed`.

## By hand

1. The bucket is there, it came with the server: in Supabase open Storage, `exercise-clips` is in the list and is not
   marked "Public". If it is missing, that server release is not live yet. Leave it private and add no access policy.
2. Name each file by the id of its exercise, in small letters. This prints every id with its name:
   `npx ts-node scripts/exercise-clip-names.ts`
3. Check your folder before you upload it. This prints which exercises have no clip in it and which files fit no
   exercise: `npx ts-node scripts/exercise-clip-names.ts <folder>`
   With ffmpeg on your computer this also looks into each file, and makes the sheets in `<folder>/.check`:
   `npx ts-node scripts/clips/check.ts <folder>`
   Run them in the top folder of this repository, where `package.json` lies, with Node 20 or newer, after one `npm ci`.
4. Put the files into the bucket itself, not into a folder inside it.
5. Wait ten minutes. Then open three exercises in the app, one of them on an iPhone, and play their clips.

## Good to know

- An exercise without a file stays as it is.
- To change a clip by hand, delete its file and put in the new one under the same name. The app follows within ten minutes.
- To take a clip away for good use step 7 of the button. It leaves a small note in the folder `_out` of the bucket, and that
  note keeps the clip out. If you only delete the file, the next load brings the clip back.
- A link to a clip works for one hour and for this one file only.
- No clip shows? A wrong file name or a file in a folder gives NO line in the server's log: only the check of step 3 and
  a look at step 4 find it. A line that begins with `exercise clips:` means that the storage refused or did not answer.
