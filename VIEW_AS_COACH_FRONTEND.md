# Admin: "View as coach" (read-only)

## Start a session
`POST /api/admin/coaches/:coachId/view-as` (admin token, plus `x-api-key`)

Response:
```json
{ "status": "success", "data": {
  "token": "<jwt>", "token_type": "Bearer", "expiresIn": 1800, "readOnly": true,
  "coach": { "id": "...", "name": "...", "email": "...", "role": "coach" } } }
```
Errors: 400 invalid id, 404 not a coach, 403 not admin.

## App behaviour
- Keep the admin token stored separately; use the returned `token` for ALL requests while viewing.
- Show a banner: "Viewing as <coach name> – read only" with an **Exit** button (restore the admin token).
- No refresh token is issued; the session lasts 30 minutes, then return to the admin session.
- Any non-GET request returns `403 { code: "VIEW_ONLY_MODE" }` – show a toast and disable edit/action buttons.
- Do not open the socket connection in this mode (it is rejected).
