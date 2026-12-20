# Admin: Pending Live-Session Packages (mobile API)

Athletes buy a live-session package (8 or 12 one-to-one video sessions) and send a payment proof.
The admin sees the request here and approves or rejects it.

- Base path: `/api/admin/live`
- Auth: `Authorization: Bearer <token>` — **admin role only** (anything else gets 403).
- Images (`paymentImage`, `profileImage`) are relative paths: prefix them with the API host.

---

## 1. List pending requests

`GET /api/admin/live/packages/pending?page=1&limit=20`

| Query   | Default | Notes            |
|---------|---------|------------------|
| `page`  | 1       |                  |
| `limit` | 20      | max 50           |

Oldest request first (the one waiting longest is on top).

### Response `200`

```json
{
  "success": true,
  "data": [
    {
      "id": "6b279c40573969f1c6863879",
      "type": "live_package",
      "status": "pending",
      "createdAt": "2026-12-20T09:13:36.986Z",
      "sessions": 8,
      "currency": "EGP",
      "amount": 1200,
      "creditApplied": 0,
      "totalPrice": 1200,
      "pricePerSession": 150,
      "platformFee": 400,
      "coachNetAmount": 800,
      "coachNetPerSession": 100,
      "isConversion": false,
      "convertedFromPackageId": null,
      "paymentMethod": "instapay",
      "transactionId": null,
      "paymentImage": "/images/live-session-payments/1797758016430-565324385.jpg",
      "coach":   { "id": "...", "name": "...", "email": "...", "phoneNumber": "...", "profileImage": "images/users/..." },
      "athlete": { "id": "...", "name": "...", "email": "...", "phoneNumber": "...", "profileImage": "images/users/..." }
    }
  ],
  "pagination": { "page": 1, "limit": 20, "total": 1, "totalPages": 1 }
}
```

### Fields

| Field | Meaning |
|---|---|
| `sessions` | 8 or 12 |
| `amount` | What the athlete transfers **now** (pack price minus `creditApplied`). This is the number to check against the payment proof. |
| `creditApplied` | Credit carried over from an older pack the athlete converted (not cash). `0` for a normal purchase. |
| `totalPrice` | `amount + creditApplied` = full price of the pack. |
| `pricePerSession` | Athlete price per session. |
| `platformFee` / `coachNetAmount` | Split of `totalPrice` (platform / coach). `coachNetPerSession` is the coach share of one session. |
| `isConversion` | `true` when the pack replaces an older one (`convertedFromPackageId`). |
| `paymentMethod` | `instapay`, `wallet` or `bank`. |
| `transactionId` | Reference typed by the athlete (can be `null`). |
| `paymentImage` | Proof of payment (can be `null`). |

---

## 2. Approve or reject

`PUT /api/admin/live/packages/:id/confirm`

```json
{ "status": "active" }
```
or
```json
{ "status": "rejected", "rejectionReason": "Amount does not match" }
```

| Field | Required | Notes |
|---|---|---|
| `status` | yes | `active` or `rejected` |
| `rejectionReason` | no | Only used with `rejected`; sent to the athlete in the notification. |

### What happens
- `active`: the pack starts now; the athlete can book sessions for `packValidityDays` (default 30). The athlete gets a push + in-app notification "تم تفعيل باقة الجلسات الأونلاين".
- `rejected`: the athlete is notified with the reason. If the pack was a conversion, the old pack becomes active again.

### Responses

| Code | When |
|---|---|
| `200` `{ "message": "Package updated", "package": { ... } }` | Done |
| `404` `{ "message": "Pending package not found" }` | Not found, or already approved/rejected by someone else (refresh the list) |
| `422` `{ "message": "status must be active or rejected" }` | Bad `status` |
| `401` / `403` | Missing token / not an admin |

The same request cannot be confirmed twice: after the first decision the id returns `404`.

---

## Typical flow

1. `GET /packages/pending` → show the cards (athlete, coach, `amount`, proof image).
2. Admin taps Approve or Reject (reject asks for an optional reason).
3. `PUT /packages/:id/confirm` → remove the card on `200`; on `404` just reload the list.
