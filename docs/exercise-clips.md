# Exercise clips: how to put them in

A clip is one MP4 file. It plays on the page of its exercise in the app as soon as it lies in the right place under the
right name. No release is needed.

1. In Supabase open Storage and make a new bucket with the name `exercise-clips`. Leave "Public bucket" off and add no
   access policy: the licence of the clips forbids open addresses of the files and any list of them.
2. Name each file by the id of its exercise, in small letters: `push-003.mp4` is the Push Up. This prints every id with
   its name: `npx ts-node scripts/exercise-clip-names.ts`
3. Check your folder before you upload it. This prints which exercises have no clip in it and which files fit no
   exercise: `npx ts-node scripts/exercise-clip-names.ts <folder>`
4. Put the files into the bucket itself, not into a folder inside it.
5. Wait ten minutes. Then open three exercises in the app, one of them on an iPhone, and play their clips.

Good to know:

- An exercise without a file stays as it is.
- To change a clip, delete its file and put in the new one under the same name. To take a clip away, delete its file.
  The app follows within ten minutes.
- A link to a clip works for one hour and for this one file only.
- No clip shows? Look in the server's log for a line that begins with `exercise clips:`.
