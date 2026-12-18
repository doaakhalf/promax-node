# Live (online video) sessions — Frontend handoff

Base: `/api` (header `X-Api-Key` + Bearer token as everywhere else).
Money: EGP. All dates are ISO UTC.

## Flow in one minute
1. **Coach** turns on live sessions, sets the **hourly price he wants to earn**, accepts the notes, then publishes weekly availability (one-hour slots). The athlete pays coach price **+ 50%**.
2. **Athlete** opens a coach with live sessions, sees pack prices (**8 or 12** sessions) and free slots, buys a pack (InstaPay receipt, same as subscriptions), the admin confirms.
3. The pack is a per-coach **wallet** (`remaining`). The athlete books slots (`remaining` drops by 1 each), up to **3 upcoming sessions at once**, up to **14 days ahead**, and only within **30 days** of activation (`bookableUntil`).
4. At the session time both join the room. The server tracks presence.
5. The cron settles the session (completed / no-show) and returns or consumes the credit.

## SECURITY: block screenshots and screen recording (required)
The live-session screen **must not be capturable**.
- **Android**: set `FLAG_SECURE` on the window while the session screen is open (Flutter: `flutter_windowmanager` → `addFlags(FLAG_SECURE)`; RN: `react-native-flag-secure`). It blocks screenshots, screen recording and the recent-apps preview. Clear it when leaving the screen.
- **iOS**: screenshots cannot be blocked, so: listen to `UIScreen.isCaptured` / `capturedDidChange` and `userDidTakeScreenshotNotification`. While capture is active hide the video (black overlay + warning). Hide content in the app switcher.
- **Web**: cannot be blocked. Show a warning and a watermark with the viewer's name.
- Whenever you detect an attempt call `POST /live/sessions/:id/capture-attempt` with `{ "type": "screenshot" | "screen_recording" | "other" }`. The admin is notified.
- The join payload contains `secureScreenRequired: true` and recording/live-streaming are disabled in the room config. Pointing another camera at the screen cannot be prevented.

## Coach endpoints
| Method | Path | Body / notes |
|---|---|---|
| GET | `/live/coach/settings` | `liveSessionsEnabled, liveHourlyPriceEgp, athletePricePerSession, notesAccepted, suspended, cancelCount, noShowCount, warningCount` |
| PUT | `/live/coach/settings` | `{ liveHourlyPriceEgp, acceptNotes: true, liveSessionsEnabled }`. Enabling needs a price and `acceptNotes`. Show the notes screen (what is recorded / not) before `acceptNotes`. |
| GET | `/live/coach/availability` | own future slots (`open` / `booked`) |
| PUT | `/live/coach/availability` | `{ slots: ["2026-12-14T17:00:00Z", ...], from?, to? }` replaces his **open** slots in `[from,to)` (defaults to the range of the slots sent). Booked slots are never removed (409 on overlap). Up to 60 days ahead. Coach re-sends this every week. |
| GET | `/live/sessions?upcoming=true` | his sessions |

## Athlete endpoints
| Method | Path | Notes |
|---|---|---|
| GET | `/live/coaches/:coachUserId` | `packs[]` (8 and 12 with `amount`, `pricePerSession`), `slots[]` (**all** hours of the next 14 days: `status` is `"open"` or `"booked"`; show booked ones as "Booked" and disable them; `bookedByMe` / `sessionId` tell which booked hours are the athlete's own; other athletes are never named), `openSlotsCount`, `myPackage`, `rules` |
| POST | `/live/packages/:coachUserId` | multipart: `sessions` (8\|12), `paymentImage`, `paymentMethod?`, `transactionId?`. Creates a **pending** pack. |
| GET | `/live/my-packages` | wallet per coach: `remaining`, `status`, `bookableUntil` |
| POST | `/live/sessions` | `{ packageId, slotId }` books one slot, or `{ packageId, slotIds: [..up to 3] }` books several in one request (all or nothing, returns `sessions[]`). Errors: `UPCOMING_LIMIT`, `NO_CREDITS`, `PACKAGE_EXPIRED`, `SLOT_UNAVAILABLE`. |
| GET | `/live/sessions?upcoming=true` | his sessions |
| POST | `/live/packages/:id/convert` | multipart: `coachId`, `sessions`, `paymentImage`. Remaining value is deducted from the new price (`creditApplied`), **no cash refund**. Keep this entry point hidden/low-profile in the UI. |

### Freeze a package
The athlete picks a start date; the freeze lasts **7 days** (admin setting `freezeDays`), once per package (`maxFreezesPerPack`). It applies immediately, no admin approval. Days are UTC dates.
1. `GET /live/packages/:id/freeze-preview?startDate=YYYY-MM-DD` → `{ startAt, endAt, sessionsToReturn[], remainingAfter, bookableUntilAfter }`. Show this first.
2. If `sessionsToReturn` is not empty, **tell the athlete** that these booked sessions will be cancelled and **returned to his balance first**, and ask him to confirm.
3. `POST /live/packages/:id/freeze` `{ startDate, acknowledgeSessions: true }`. Without `acknowledgeSessions` and with affected sessions it answers `409 SESSIONS_WILL_BE_RETURNED` (with the list). Other errors: `INVALID_START`, `START_AFTER_VALIDITY`, `FREEZE_LIMIT`, `PACKAGE_NOT_ACTIVE`.
During the freeze: no booking (`PACKAGE_FROZEN`), no booking of an hour inside the frozen days (`SLOT_IN_FREEZE`). The package's `bookableUntil` moves 7 days later. Returned sessions get status `cancelled_by_freeze`, cost the athlete nothing, give the coach no payout and no strike. Package DTO has `freezes[]` and `frozenNow`. The athlete gets a `live_package_frozen` notification, the coach a `live_session_cancelled` one per returned session.

Athlete list filter: `GET /coaches?liveSessionsEnabled=true` returns only coaches who offer live sessions (suspended ones are hidden). In that list, coaches who cancelled or did not show up too often (cancels + no-shows reach the admin setting `coachWarnAfterCancels`, default 2) are listed **after** the others; inside each group the usual order applies (recently active, then price). Coach resources now include `liveSessionsEnabled` and `liveHourlyPriceEgp`.

## Exercises of a session
Each session has its own exercises (a frozen copy of the coach's workouts) and a coach note.
| Method | Path | Notes |
|---|---|---|
| PUT | `/live/sessions/:id/workouts` | **Coach only.** `{ workoutIds?: [..up to 10], coachNotes?: "text" }`. `workoutIds` replaces the list (`[]` clears it); leave it out to change only the note. Allowed before, during and after the session, not for cancelled sessions (`SESSION_CANCELLED`). Only the coach's own workouts. The athlete gets a `live_session_workouts` notification while the session is still scheduled. |
| GET | `/live/sessions/:id` | Coach, the session's athlete, or admin. Returns `{ session, workouts, coachNotes }`. `workouts[]` has the same shape as a calendar day's `workoutSnapshot` (`name`, `description`, `instructions`, `exercises[].exercise / sets[].setDetails`). The athlete can read it **before and after** the session; cancelled sessions return an empty list. |
Session lists include `workoutsCount`. The copy is taken when the coach saves: editing or deleting the original workout later does not change an old session.

## Both
| Method | Path | Notes |
|---|---|---|
| POST | `/live/sessions/:id/cancel` | `{ reason? }` |
| POST | `/live/sessions/:id/join` | allowed from 10 min before start until end. Returns `join` for **Stream Video**: `{ provider: "stream", apiKey, callType, callId, token, user: {id, name, role}, secureScreenRequired }`. Init the Stream Video SDK with `apiKey` + `user` + `token`, then `client.call(callType, callId).join()`. The token lasts at most 1 hour and never past the session end; call `/join` again if it expires. Recording, broadcasting, transcription and screen sharing are disabled on the call. (If the server has no Stream keys it falls back to Jitsi: `provider: "jitsi"` with `serverUrl, roomId, url, config`.) |
| POST | `/live/sessions/:id/leave` | call when the user leaves the room (presence minutes) |
| POST | `/live/sessions/:id/capture-attempt` | see Security |

Socket/push events (type): `live_session_booked`, `live_session_cancelled`, `live_session_reminder` (within 1h), `live_session_joined` (other side entered), `live_session_no_show`, `live_session_completed`, `live_credit_restored`, `live_package_approved|rejected`, `live_coach_warning`.

## Rules to show in the UI
- Athlete cancels **more than 12h** before: credit returns.
- Between **12h and 6h**: the credit is lost; the money is split: the coach gets **75% of his share** and the app 25% of it (admin setting `lateSplitCoachPct`).
- Within **6h** or no-show: credit goes to the coach.
- Coach cancels (any time): the credit returns to the athlete, **his package is extended by 2 days** (admin setting `coachCancelExtensionDays`) and the athlete is told in one notification (`live_session_cancelled`, `data.extendedDays`, `data.bookableUntil`); the cancel response has `packageExtension`. The coach gets a strike and a notification (`live_coach_warning`) saying it affects his position in the search results, with his total and the limits (`data.totalStrikes`, `warnAfter`, `suspendAt`). A coach **no-show** (the athlete came in and the coach stayed less than 30 min, or nobody came and the coach waited less than 15 min) does the same: credit back, package extended by the same 2 days, and the `live_session_no_show` notification carries `extendedDays` / `bookableUntil`. The extra days count from today if the deadline already passed.
- A session counts only if the athlete stays **30+ minutes**; the coach must stay **15+ minutes**.
- Athlete: up to 3 upcoming bookings at once (admin setting `maxUpcomingPerPack`). Pack valid 30 days from confirmation. The values come from the admin settings (`GET /live/coaches/:id` → `rules`).
- Sessions have no edit: to change time, cancel (rules above) and book another slot.

## Session statuses
`scheduled`, `in_progress`, `completed`, `cancelled_by_athlete`, `cancelled_by_coach`, `cancelled_by_admin`, `no_show_athlete`, `no_show_coach`, `no_show_both`.
`settlement`: `to_athlete` (credit back) | `to_coach` | `split` (late cancel: coach gets `coachAmount`, 75% of his share) | `to_platform`.

## Admin endpoints (`/admin/live/...`)
`GET /packages?status=pending`, `PUT /packages/:id/confirm` `{status:"active"|"rejected", rejectionReason?}`, `GET /sessions`, `POST /sessions/:id/restore-credit`, `POST /sessions/:id/cancel`, `GET|PUT /settings`, `PUT /coaches/:coachId/suspend` `{suspended}`.

## "Your plan ends soon" reminder (to bring the athlete back)
One week before the end, the athlete **and the admin** get a notification, once per plan:
- Live package (`live_package_expiring`): when `bookableUntil` is within 7 days and the package is still active. The text says how many sessions are left to book (`data.remaining`) and asks to renew.
- Regular subscription (`subscription_expiring`): when `endDate` is within 7 days. Weekly plans are skipped (they last only 7 days).
Not sent if the athlete already renewed (a newer pending/active plan with the same coach) or an admin is stopping the subscription. Data: `subscriptionId` / `packageId`, `coachId`, `athleteId`, the end date. Open the coach profile / package screen so he can renew in one tap.

## Ops
The settlement (finalize finished sessions, reminders, pack expiry) runs **inside the API** every 5 minutes, so no extra Railway service is needed. It is safe with several instances: each session is claimed atomically. Env: `LIVE_SETTLE_ENABLED=false` turns it off, `LIVE_SETTLE_INTERVAL_MS` changes the interval. `npm run settle:live-sessions` still exists for a manual run (`-- --dry-run` only counts).
Coach earnings from live sessions appear in the normal payouts (`liveSessionsAmount`, `liveSessionItems` on each payout, included in `amount`).
The reminders run hourly inside the API and also in the existing daily cron (`npm run expire:subscriptions`); each plan is reminded only once.
Env: `STREAM_API_KEY` + `STREAM_API_SECRET` (required for calls; without them `/join` fails), `VIDEO_ROOM_PREFIX`, `ADMIN_USER_ID`. Jitsi is disabled unless `ALLOW_JITSI_FALLBACK=true` (offline demo only).


## Join / Rejoin button
`GET /live/sessions` and `GET /live/sessions/:id` return `session.join = { canJoin, action, opensAt, closesAt }`.
- `action: "join"`: first time in this session.
- `action: "rejoin"`: the user was in the room before and can come back (left, dropped, app killed) until `closesAt` (session end).
- `action: null`: not open (too early, ended, cancelled). Hide the button.
Show the button from `opensAt` until `closesAt`. On tap call `POST /live/sessions/:id/join` again (new token each time); do not reuse an old token. Minutes in the room add up across rejoins, and the other side is only notified on the first join.


## Attendance rules (who counts as present)
- Athlete never joined: the coach is paid if he waited at least **15 min** (`noShowMinutes`).
- Athlete joined: the coach must stay at least **30 min** (`coachMinutesWhenAthleteJoined`), otherwise the credit goes back to the athlete and the coach gets a strike.
- Completed = coach present as above and athlete at least **30 min** (`completeMinutes`). Athlete under 30 min with a present coach: the coach is paid (`no_show_athlete`).
