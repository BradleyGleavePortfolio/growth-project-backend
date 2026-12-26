# Exercise clips: how to put them in

A clip is one MP4 file. It plays on the page of its exercise in the app as soon as it lies in the right place under the
right name. No release is needed.

1. The bucket is there, it came with the server: in Supabase open Storage, `exercise-clips` is in the list and is not
   marked "Public". If it is missing, that server release is not live yet. Leave it private and add no access policy: the
   licence of the clips forbids open addresses of the files and any list of them.
2. Name each file by the id of its exercise, in small letters: `push-003.mp4` is the Push Up. This prints every id with
   its name: `npx ts-node scripts/exercise-clip-names.ts`
3. Check your folder before you upload it. This prints which exercises have no clip in it and which files fit no
   exercise: `npx ts-node scripts/exercise-clip-names.ts <folder>`
   Run both in the top folder of this repository, where `package.json` lies, with Node 20 or newer, after one `npm ci`.
4. Put the files into the bucket itself, not into a folder inside it.
5. Wait ten minutes. Then open three exercises in the app, one of them on an iPhone, and play their clips.

Good to know:

- An exercise without a file stays as it is.
- To change a clip, delete its file and put in the new one under the same name. To take a clip away, delete its file.
  The app follows within ten minutes.
- A link to a clip works for one hour and for this one file only.
- No clip shows? A wrong file name or a file in a folder gives NO line in the server's log: only the check of step 3 and
  a look at step 4 find it. A line that begins with `exercise clips:` means that the storage refused or did not answer.
