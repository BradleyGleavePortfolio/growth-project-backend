# invite-landing

Public, server-rendered HTML for `/join/:code` and `/invite/:code`.
Serves as the universal-link target the mobile app's deep-link config
points at: when the app is installed, the OS hands the URL to the app;
when it is not, the user lands here.

## Purpose

- Render a quiet-luxury success page with the coach's name, business,
  and brand accent for a valid code.
- Render a single, generic "invite unavailable" page for any
  not-found / revoked / expired / paused / canceled state — never
  confirm to a stranger that a specific code existed.
- Drive the App Store / Play Store fallback so a user without the app
  installed has a path forward (buttons chosen per platform, see
  docs/invite-landing.md).
- Stay extraction-ready: when this template moves to a dedicated
  marketing app, the controller seam is the only edit.

## Key files

| File                           | What it owns                                                                        |
| ------------------------------ | ----------------------------------------------------------------------------------- |
| `invite-landing.controller.ts` | `GET /join/:code`, `GET /invite/:code`                                              |
| `invite-landing.service.ts`    | HTML rendering (`renderValid`, `renderInvalid`); HTML escape and color sanitization |
| `invite-landing.module.ts`     | Imports `InviteCodesModule` so the controller can call `previewCode`                |

## Routing

These routes are mounted **outside** the `/api` global prefix (see
`main.ts` `setGlobalPrefix(... { exclude: ['join/:code', 'invite/:code',
... ] })`). The mobile app's universal-link config uses
`https://app.tgp.com/join/...`, and the alternate `/invite/:code` path
exists so QR codes / printed invites can use either form without a
redirect.

The `/api/invite/:code/preview` JSON route remains under `/api` and is
served by `InviteCodesController` — the JSON contract is unchanged.

## Request flow

1. Controller validates the code length (3..32) before going to the
   database. The DTO layer does not run on path params, so this guard
   is local.
2. `InviteLandingService.preview` proxies to
   `InviteCodesService.previewCode`. The indirection exists so this
   service can grow a richer DTO (e.g. coach headshot URL) without
   changing every caller.
3. On `{ valid: true }`, `renderValid` produces an HTML document with:
   - iPhone: App Store button first, then the custom-scheme deep link
     (`tgp://join/<code>`) for an installed app.
   - Android: an `intent://` link that opens the app or falls back to
     Google Play.
   - Other devices: both store links and "open this invite on your phone".
   - The shared universal link is never re-offered as a button (a
     same-domain tap only reloads this page).
   - Every layout shows the code in large type with a "Copy code" button,
     so a visitor who installs from the store can paste it on first open
     (the app's "Paste code"). The button is hidden until the page's one
     inline script runs; it copies through `navigator.clipboard`, else
     selects the code and tries `execCommand('copy')`, else leaves the
     code selected. It says "Copied" for 2 s.
4. On `{ valid: false }`, `renderInvalid` produces a 404 page with the
   same visual language but no coach data.

## Security

- HTML and attribute escaping are done in-module
  (`escapeHtml`, `escapeAttr`). Coach name and business name flow
  through `escapeHtml`; URLs flow through `escapeAttr` with a strict
  scheme allowlist (`http:`, `https:`, `tgp:`, or root-relative). A
  malformed `logo_url` becomes `#` rather than `javascript:` or
  `data:`.
- `branding_accent_color` is matched against `^#(?:[0-9a-fA-F]{3}|
[0-9a-fA-F]{6})$`. Anything else falls back to the default
  ink-black. A coach cannot break out of the inline `style` attribute
  with a malformed accent.
- The error page deliberately collapses not-found / revoked / expired
  / paused / canceled into one shape and one 404. Confirming "this
  code existed once" to a stranger is a small but real privacy leak.
- Route-level `Content-Security-Policy` on both pages (helmet's global
  CSP is off): `default-src 'none'`, script and style only with the
  per-response nonce (`randomBytes(16)`), images from `'self'` and
  `https:` only, `base-uri`/`form-action`/`frame-ancestors` `'none'`.
  The copy script is a static string; it reads the code from the page.
  The invalid page has no script and never shows a code.
- `Cache-Control: no-store, max-age=0` on every response.
  CoachProfile state (paused, canceled, branding) can change at any
  moment and a stale cached page must not point a brand-new client at
  a paused coach.
- `<meta name="robots" content="noindex,nofollow">` on every page so
  the coach card is not indexed.

## Throttling

Both `/join/:code` and `/invite/:code` are throttled at 60/minute/IP.
The same limit governs anonymous CDN-bypass clients; the underlying
`previewCode` is also rate-limited at 30/min (see
[`../invite-codes/README.md`](../invite-codes/README.md)).

## Environment variables

| Var                      | Tier    | Purpose                                                                                                                                             |
| ------------------------ | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PUBLIC_INVITE_BASE_URL` | prod    | Universal-link base (defaults to `https://app.tgp.com/join`). Drives the primary CTA href.                                                          |
| `PUBLIC_WEB_SIGNUP_URL`  | prod    | "Continue without a code" target on the invite-unavailable page. The valid page has no web-signup link (there is no web signup).                    |
| `APP_STORE_URL`          | feature | The app's App Store address, which production holds already. Unset or anything else: the page links to `/download/ios`.                             |
| `PLAY_STORE_URL`         | feature | The app's Google Play address, once the Android app is there (v1 is on iPhone only). Unset or anything else: the page links to `/download/android`. |

In development, every env above has a development default so the page
renders without further configuration.

## Failure modes

- Code shorter than 3 or longer than 32 characters → 404 invalid
  page. No DB read.
- `previewCode` returns `{valid: false}` → 404 invalid page.
- `branding_logo_url` not a `https:` URL → image is omitted; the rest
  of the page renders.
- `branding_accent_color` unparseable → falls back to the default
  ink-black; the page renders.

## Tests

| File                          | Covers                                                                                                                                                                                        |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test/invite-landing.spec.ts` | Routing, valid render, invalid 404, escaping, accent-color sanitization, no-store header, Copy code (valid page only, escaped code, CSP nonce, the shipped script's copy, fallback and reset) |

## Operational notes

- The page is small (<3 KB gzipped) and renders inline CSS, so the
  origin can serve it without an edge cache.
- This template is the temporary in-backend landing for `/join/:code`
  and `/invite/:code`. Long-term it belongs in a dedicated marketing
  / web app. The extraction plan is in `docs/invite-landing.md`.
- For the rationale on why the universal-link target lives in the API
  service today (deep-link readiness lane), see
  `docs/invite-landing.md` and `docs/staging-execution-tracker.md`.
