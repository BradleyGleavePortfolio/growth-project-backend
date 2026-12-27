# Exercise clips: how to put them in

A clip is one MP4 file. It plays on the page of its exercise in the app as soon as it lies in the private bucket
`exercise-clips` under the id of the exercise: `push-003.mp4` is the Push Up. No release is needed.

The films are bought. Their licence forbids open addresses of the files and any list of them, so a film, a still or a
link never goes into this repository, an issue, a log or a chat.

## With the button

1. **Give the films.** One of the two:
   - Put the seller's ZIP, or a folder with the films, into a Dropbox and make a share link of it. Save the link as the
     secret `CLIPS_SOURCE_LINKS` of the environment `production-secrets` (Settings, Environments), one link a line.
     Use a folder with only the wide 1920x1080 films without a logo.
   - Or leave that secret empty and put the films into a folder `_in` inside the bucket (Supabase, Storage). Folders in
     it are fine. Unzip a large ZIP first: Supabase refuses a file above the project's size limit.
2. **Look.** Actions, "Clips Load (operator)", Run workflow, branch `main`, `do` = look. The owner approves the run. Its
   summary says which exercises have a film, which have none, and which names fit no exercise. Nothing is loaded.
3. **Load.** The same with `do` = load. `which` says how much:
   - `house`: the exercises of the house programs. Start with this one and try three of them on a phone.
   - `same`: every film that shows the same movement.
   - `all`: also the close ones the owner said yes to.
   - `ids`: only those written in `ids`, such as `push-003, core-001`.
4. **Look at the sheets.** In the bucket, folder `_check`, the newest `run-…`: three small stills of each clip with our
   name and id under it, 24 clips on a sheet. A close one is marked.
5. **Take a wrong one out.** `do` = remove, `ids` = its id. The app follows within ten minutes.

The run takes the sound and all notes out, makes each film 1280 wide and small, and checks it: does it play on an
iPhone, its shape, its length, its size. A bad one is named with its reason and left out, the others go on. A clip that is
there already is not sent again, and a run that fails takes no clip away. All files on GitHub's machine are deleted at the
end. Empty `_in` and `CLIPS_SOURCE_LINKS` when everything is loaded.

The run needs three secrets in `production-secrets`: `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_URL` (the address of the
project; a secret, because a variable is shown in the public log) and `CLIPS_SOURCE_LINKS`, which may be empty.

**The lists.** `scripts/clips/seller-first.data.ts` and `seller-second.data.ts` hold our id and the seller's name of the
film, one list for each seller; the input `seller` picks one. If a film has another name than the list says, change it there.
A close film shows a slightly different movement: it is used only once its id stands in `closeAllowed` of that list.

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
- To change a clip by hand, delete its file and put in the new one under the same name. To take a clip away, delete its
  file. The app follows within ten minutes.
- A link to a clip works for one hour and for this one file only.
- No clip shows? A wrong file name or a file in a folder gives NO line in the server's log: only the check of step 3 and
  a look at step 4 find it. A line that begins with `exercise clips:` means that the storage refused or did not answer.
