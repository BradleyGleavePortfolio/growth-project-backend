# feature-flags

`GET /me/feature-flags` gives the signed-in caller a map of flag key to true or false, worked out on the server, and
`evaluated_at`. The keys are `FEATURE_FLAG_KEYS` in `feature-flags.dto.ts`; the switch behind each is in
`feature-flags.service.ts`. An app reads a key that is not in the answer as off.

## Keys that are gone

- `roman_crisis_alert` (ROMAN-QUIET-BE, owner #DYN-E75, 2026-12-26). Nobody is told of a safety reply of Roman any more, so
  the app has nothing to say about it. An app that still looks for the key finds none and shows no such line. The name is not
  to be used again for something else.
