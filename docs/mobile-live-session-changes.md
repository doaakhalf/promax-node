# Live sessions — what changed for the mobile apps

Everything below is **additive**: old app versions keep working. Items marked **Action** need work in
the app for the user to see the change.

Auth for every call: `Authorization: Bearer <token>`. Image fields (`profileImage`, `paymentImage`) are
relative paths — prefix them with the API host.

---

## 1. Booking needs 3 hours notice — **Action**

An athlete can only book a session that starts **at least 3 hours from now** (configurable by the admin,
`minBookingHoursBefore`).

### `GET /api/live/coaches/:coachId` (athlete)
- Open hours that start in **less than 3 hours are no longer returned** in `slots` (nothing to change in
  the UI; they just disappear). Booked hours (including the athlete's own) are still returned.
- New field in `rules`:
```json
"rules": {
  "refundWindowHours": 12,
  "coachShareWindowHours": 6,
  "bookingHorizonDays": 14,
  "minBookingHoursBefore": 3,
  "packValidityDays": 30
}
```
`openSlotsCount` counts only the hours that can still be booked.

### `POST /api/live/sessions` (athlete) — new error
Body is unchanged: `{ "packageId": "...", "slotId": "..." }` or `{ "packageId": "...", "slotIds": ["...", "..."] }`.

If a slot starts in less than 3 hours (for example the screen was open for a while):

`400`
```json
{
  "status": "error",
  "code": "BOOKING_TOO_LATE",
  "message": "Sessions must be booked at least 3 hours before they start",
  "minBookingHoursBefore": 3,
  "earliestStart": "2026-12-20T15:30:00.000Z"
}
```
Show a friendly message and reload the slots. With `slotIds`, the booking is all-or-nothing: nothing is
booked if one slot is too late.

---

## 2. Athlete info inside the sessions list — **Action**

`GET /api/live/sessions` (coach or athlete). Each session's `athlete` now has the photo, gender and age:

```json
"athlete": {
  "id": "6a4a3905e9db6e1decd1f899",
  "name": "Ahmed K.",
  "profileImage": "images/users/1788694974261-935806122.jpg",
  "gender": "male",
  "dateOfBirth": "2002-09-21T00:00:00.000Z"
}
```

- `profileImage` is `null` when the user has no real photo → show the initials (this is why the photo was
  showing as two letters before: the field was missing from the response).
- `gender`: `male` | `female` | `other`.
- `dateOfBirth` can be `null` if the athlete has no profile; compute the age on the device.
- `GET /api/live/sessions/:id` also returns `profileImage` for the athlete.

---

## 3. New notification types — **Action**

Notifications are the usual `Notification` objects. New `type` values (all carry `data.sessionId`):

| `type` | Sent to | When | Arabic title |
|---|---|---|---|
| `live_session_starting` | coach + athlete | 10 minutes before the session (once). The text says whether the room is already open. | جلستك الأونلاين بعد N دقايق |
| `live_session_rejoined` | the other side | someone came back after a drop | المدرب/الرياضي رجع للجلسة |
| `live_session_ended` | whoever is still inside | the session time is over and the call was closed | انتهى وقت الجلسة |

Existing types whose **text changed** (no change needed, but QA should look): `live_session_joined`
(now names the person), `live_session_cancelled` (says who cancelled and why, and what it means for the
money), `live_session_completed` / `live_session_no_show` (separate text for coach and athlete; the coach
sees what he earned).

Navigation: all of them open the session (`data.sessionId`), like `live_session_reminder` does today.

---

## 4. The call is closed when the session time ends — **Action**

The server ends the video call for everybody at the session `endAt` (within ~30 seconds). The app should:
- Handle the call-ended / disconnected event without an error screen, show "انتهى وقت الجلسة" and go back.
- Ideally run its own countdown to `endAt` and leave the call by itself.
- Not let the user rejoin after `endAt` (`POST /live/sessions/:id/join` already answers `400 SESSION_ENDED`).

Video quality of the call is now set to 720p / 1.5 Mbps on the server side. If Android video still looks
soft, check the camera capture resolution in the app (the Android camera was sending 360p–720p).

---

## 5. Coach earnings include live sessions — **Action** (coach app)

Live-session money used to be missing from the earnings screens. It now shows next to the subscription
money. All responses are `{ "success": true, "data": ... }`.

### `GET /api/coaches/earnings`
`nextPayout.amount` and `followingPeriod.amount` now **include** live sessions. New fields on both:
```json
"subscriptionsAmount": 0,
"liveSessionsAmount": 100,
"liveSessionsCount": 1
```

### `GET /api/coaches/earnings/next-payout-details`
`totalAmount` includes live sessions, plus:
```json
"subscriptionsAmount": 0,
"liveSessionsAmount": 100,
"liveSessions": [
  {
    "sessionId": "6b2656a3ee561af94e11d4ef",
    "athleteId": "6ab2eefbb693de56011322fe",
    "athleteName": "Ahmed K.",
    "startAt": "2026-12-19T15:00:00.000Z",
    "status": "completed",
    "settlement": "to_coach",
    "coachNetAmount": 100
  }
]
```

### `GET /api/coaches/earnings/history` and `.../history/:payoutId`
- history: each payout has `liveSessionsAmount` and `liveSessionsCount`; `traineeCount` now counts live
  athletes too.
- `history/:payoutId` has `liveSessionsAmount` and `liveSessions` (same shape as above).

### How to read a live line
| `status` | `settlement` | Meaning | Text to show |
|---|---|---|---|
| `completed` | `to_coach` | session held | Completed |
| `no_show_athlete` | `to_coach` | athlete did not come, coach was there | Athlete no-show (counted for you) |
| `cancelled_by_athlete` | `split` | late cancel by the athlete | Late cancel (reduced share) |
| `cancelled_by_athlete` | `to_coach` | cancel very close to the start | Late cancel (full share) |

`coachNetAmount` is what the coach earns from that session. Live money is paid with the same payouts
(1st and 16th), and shows up in "payment history" once the admin marks the payout as paid.

---

## 6. Admin app (only if there is one)

Pending live-package requests (approve / reject): see `docs/admin-live-packages.md`.
