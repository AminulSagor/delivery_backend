# Rider Protected Action Approval — Frontend Guide

A Rider records an outcome on their assigned parcel. The parcel changes status
after direct completion, OTP verification, or Hub/Admin approval. Cash
confirmation happens separately.

## Protected and direct actions

| Outcome | OTP recipient |
| --- | --- |
| Delivered, exact positive COD | Direct |
| Delivered, changed COD | Merchant |
| Delivered, zero COD and zero collected | Customer |
| Exchange, zero COD and zero collected | Customer |
| Exchange at any other amount | Merchant |
| Partial Delivery, Paid Return, Return | Merchant |
| Reschedule | Direct |

Expected and actual COD determine the recipient. For Return and Reschedule the
actual collected amount is zero. Include a reason of 10–500 characters for a
changed amount or any outcome besides Delivered.

## 1. Rider initiates the action

```http
POST /delivery-verifications/parcels/:parcelId/initiate
Authorization: Bearer <rider-token>
Content-Type: application/json
```

```json
{
  "selected_status": "RETURNED",
  "collected_amount": 0,
  "reason": "Customer refused the parcel at the delivery address"
}
```

Protected response:

```json
{
  "success": true,
  "verification_id": "b2430244-3cae-4f42-86a8-a56646046c1f",
  "selected_status": "RETURNED",
  "expected_amount": 1500,
  "collected_amount": 0,
  "has_difference": true,
  "difference": -1500,
  "otp_required": true,
  "action_completed": false,
  "otp_available": true,
  "hub_approval_available": true,
  "otp_sent_to": "MERCHANT",
  "otp_phone": "01710****00",
  "otp_expires_at": "2026-09-12T11:05:00.000Z"
}
```

Use `action_completed` for immediate completion and `otp_required` for the
verification step. Read `otp_sent_to`, `otp_phone`, and `otp_available` from
the response. A missing recipient phone, disabled SMS, or failed SMS leaves
`otp_available: false` with `hub_approval_available: true`. Offer approval
as an explicit Rider action.

To reopen an attempt without sending another code:

```http
GET /delivery-verifications/parcels/:parcelId/active
Authorization: Bearer <rider-token>
```

`data` contains `verification_id` and `can_replace` for a current unresolved
attempt, or `null`. A Rider can use the ID with the detail endpoint below.
When `can_replace` is true, the same initiate endpoint can submit a corrected
outcome or amount. The previous verification is retained for history and its
code is retired. An approval request already under review locks the attempt
while its COD and recipient still match the current parcel.

## 2A. Complete with OTP

```http
POST /delivery-verifications/:verificationId/verify-otp
Authorization: Bearer <rider-token>
Content-Type: application/json
```

```json
{
  "otp_code": "1234"
}
```

On success, refresh the rider task list and parcel details. A code expires after
five minutes and allows three incorrect attempts. To replace a code, use
`POST /delivery-verifications/:verificationId/resend-otp` after the one-minute
send cooldown. The saved recipient is retained.

## 2B. Request Hub or Admin approval

Use this when the rider cannot obtain the OTP:

```http
POST /delivery-verifications/:verificationId/request-hub-approval
Authorization: Bearer <rider-token>
Content-Type: application/json
```

```json
{
  "request_reason": "Customer cannot receive the OTP and the merchant is unavailable"
}
```

The response provides a reusable polling URL:

```json
{
  "success": true,
  "request_submitted": true,
  "verification_id": "b2430244-3cae-4f42-86a8-a56646046c1f",
  "otp_bypass_status": "PENDING",
  "poll_url": "/delivery-verifications/b2430244-3cae-4f42-86a8-a56646046c1f"
}
```

## 3. Rider polls for the hub decision

```http
GET /delivery-verifications/:verificationId
Authorization: Bearer <rider-token>
```

Poll while the verification dialog is open and `polling_recommended` is
true. Stop when the request is resolved or the dialog closes. Reopening the
parcel can resume the verification from the active attempt endpoint.

Pending response fields:

```json
{
  "success": true,
  "data": {
    "verification_status": "OTP_SENT",
    "otp_bypass_status": "PENDING",
    "action_completed": false,
    "approval_pending": true,
    "approval_decision_available": false,
    "polling_recommended": true,
    "next_action": "WAIT_FOR_HUB"
  }
}
```

After approval:

```json
{
  "success": true,
  "data": {
    "verification_status": "COMPLETED",
    "otp_bypass_status": "APPROVED",
    "action_completed": true,
    "approval_pending": false,
    "approval_decision_available": true,
    "polling_recommended": false,
    "next_action": "COMPLETED"
  }
}
```

After rejection, show `otp_bypass_rejection_reason`. The rider can still verify
the OTP or submit another hub-approval request:

```json
{
  "action_completed": false,
  "otp_bypass_status": "REJECTED",
  "approval_decision_available": true,
  "polling_recommended": false,
  "next_action": "VERIFY_OTP_OR_REQUEST_AGAIN"
}
```

## 4. Hub Verify OTP page

Load only pending rider requests:

```http
GET /delivery-verifications/hub-approval/pending
Authorization: Bearer <hub-manager-token>
```

Approve:

```http
PATCH /delivery-verifications/:verificationId/hub-approval/approve
Authorization: Bearer <hub-manager-token>
```

Decline:

```http
PATCH /delivery-verifications/:verificationId/hub-approval/reject
Authorization: Bearer <hub-manager-token>
Content-Type: application/json
```

```json
{
  "rejection_reason": "The submitted amount does not match the cash received"
}
```

After either action, remove the row from the pending table and reload the
pending endpoint. Hub approval applies the protected action immediately, just
like successful OTP verification.
