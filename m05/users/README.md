# Users Module — Me Routes

**Path:** `src/users/` and `src/first-win/`

All endpoints below are behind `JwtAuthGuard` and operate on the authenticated caller's own account. They are accessible to all roles (student, coach, owner) unless noted.

---

## Preferences

| Method  | Path                    | Description                                |
| ------- | ----------------------- | ------------------------------------------ |
| `GET`   | `/users/me/preferences` | Returns current preferences with defaults. |
| `PATCH` | `/users/me/preferences` | Merges a partial preferences object.       |

---

## Account & GDPR

| Method   | Path                                | Description                                            |
| -------- | ----------------------------------- | ------------------------------------------------------ |
| `POST`   | `/users/me/data-export`             | Requests a personal data export.                       |
| `GET`    | `/users/me/data-export/:id`         | Fetches a prior data-export by ID.                     |
| `DELETE` | `/users/me/account`                 | Schedules account deletion (30-day grace). Idempotent. |
| `POST`   | `/users/me/account/cancel-deletion` | Cancels a pending deletion.                            |
| `GET`    | `/users/me/account/deletion-status` | Returns deletion status.                               |
| `GET`    | `/users/me/account/status`          | Alias for deletion-status.                             |

---

## Identity

| Method  | Path                        | Description                                                       |
| ------- | --------------------------- | ----------------------------------------------------------------- |
| `GET`   | `/users/me/founding-number` | Returns 1-indexed join rank and founding-member status.           |
| `GET`   | `/users/me/circle-stats`    | Returns how many users in the caller's coach group trained today. |
| `PATCH` | `/users/me/name`            | Saves the name of a person who has none, once.                    |

### PATCH /users/me/name

For a person whose account has no real name (a Google or Apple sign-up that gave none; the rule is `src/common/person-name.ts`). Body: `{ "name": "Jane Doe" }`, 1 to 80 letters once the spaces are tidied, no other key. The row is always the session's own.

- `200`: the `GET /auth/me` body. The same name sent again is a `200` too, so a lost answer is safe to resend.
- `400` with `code: "name_is_address"`: an email address, text holding one, or the part of the account's address before the at sign. `400` with no code: empty, too long, not text, or another key.
- `409` with `code: "name_already_set"`: a real name is saved. It is never replaced here.

A client may call it before the age step (`@AllowBeforeAgeConfirmed()`), so the phone can ask for the name right after sign-up. A client under the Day 10 payment lock gets `403 LOCKED_DUNNING`, as on every other `/users` route except the push token.

`test/name-ask-be.spec.ts` covers it over HTTP with the real guards.

---

## Day 1 Win Sequence (Phase 7A)

**Module:** `src/first-win/`

Powers the retention screen shown to every new client on their first cold app open. Once completed the screen never appears again.

| Method | Path                     | Auth           | Description                                                                                                                                             |
| ------ | ------------------------ | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST` | `/me/first-win/complete` | `JwtAuthGuard` | Marks the Day 1 Win complete. Sets `first_win_completed_at = now()` if currently null. **Idempotent** — subsequent calls return the original timestamp. |
| `GET`  | `/me/first-win/status`   | `JwtAuthGuard` | Returns `{ completed: boolean, completedAt: string \| null }`. Mobile calls this on every student cold start.                                           |

### POST /me/first-win/complete

**Request body:**

```json
{
  "winType": "logged_first_weight" | "set_first_goal" | "first_checkin" | "first_meal"
}
```

`winType` is informational — it does not change which DB field is set. It allows future analytics on which win-card type correlates with better retention.

**Response `200`:**

```json
{
  "completedAt": "2026-05-06T09:30:00.000Z"
}
```

### GET /me/first-win/status

**Response `200`:**

```json
{
  "completed": true,
  "completedAt": "2026-05-06T09:30:00.000Z"
}
```

or before completion:

```json
{
  "completed": false,
  "completedAt": null
}
```

### Migration

Migration `20260506050000_add_first_win` adds `first_win_completed_at TIMESTAMP(3)` (nullable) to the `User` table.

### Tests

`test/first-win.controller.spec.ts` — source guards (JwtAuthGuard, route names) + service unit tests (idempotency, getStatus before/after).

---

_Module files: `src/first-win/first-win.controller.ts`, `src/first-win/first-win.service.ts`, `src/first-win/first-win.dto.ts`, `src/first-win/first-win.module.ts`_
