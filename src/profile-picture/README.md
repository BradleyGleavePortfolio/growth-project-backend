# Profile picture

A person's own picture in place of the initials: optional, for clients and coaches, set in the account area of the app.

- **The rule of who sees it** is `ProfilePictureService.linksFor` and nowhere else. A place that shows a person asks it
  for all of them at once and sends a link or null. `community: true` only where the caller has checked that the viewer
  reads these people in a community. Without the service, or without an answer, people are shown by their initials.
- **Nothing is saved before the photo check** (`src/community/images/community-photo-check.ts`) said clean. An upload
  link has the key kind `face1`; each upload has one try; the saved copy ends in `.face.jpg`, a name only `save` makes.
- **The columns** are `UserProfile.picture_key` and `picture_in_community`. Reads of a whole profile leave them out
  (`src/prisma.service.ts`). `UserProfile.avatar_url` is no longer set or shown.
- **Links end after 15 minutes**, and the same link is given out again for 5 (`LINK_REUSE_MS`), so the apps, which read an
  open space every 10 seconds, do not load a picture anew each time; the rule is asked each time all the same. Never store one, and never put one in something that is kept (the daily brief). Such a
  page asks `GET /me/people-pictures`.
- **Erasure**: a change, a removal and the account deletion go through `community_voice_erasures`, as chat photos do.
- **Without `PHOTO_CHECK_OPENAI_API_KEY`** no picture can be added (`GET /auth/me` says `profile_pictures: false`); the
  ones that are there stay.
