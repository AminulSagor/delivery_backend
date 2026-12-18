# Merchant List Summary API

### API Name

Get Merchant List with Global Summary

### Method + Endpoint

```http
GET /merchants
```

### Authentication

```http
Authorization: Bearer <admin-token>
```

Role:

`ADMIN`

### Query Parameters

- `page`: Positive integer, optional. Default: `1`.
- `limit`: Positive integer, optional. Default: `10`.
- `status`: Merchant status, optional.
- `district`: District filter, optional.
- `search`: Case insensitive partial match on merchant name, phone, email, or store name. Applied before pagination.

The response reports the stored `is_advance_payment_disabled` value. New merchant accounts start with this flag set to `true` (Advance Payment is OFF).

Example:

```http
GET /merchants?page=1&limit=10&status=APPROVED&district=Dhaka
```

### Request Body

None.

### Success Response

```json
{
  "success": true,
  "data": {
    "merchants": [
      {
        "id": "merchant-uuid",
        "full_name": "Booklet Design BD",
        "hub_name": "Dhanmondi Hub",
        "phone": "01800000000",
        "email": "merchant@example.com",
        "thana": "Dhanmondi",
        "district": "Dhaka",
        "status": "APPROVED",
        "created_at": "2026-09-23T00:00:00.000Z",
        "total_parcels": 900,
        "total_parcels_delivered": 746,
        "total_parcels_returned": 20,
        "collected_amount": 1187,
        "delivery_charge": 660,
        "total_paid": 1000,
        "is_advance_payment_disabled": false,
        "action": null
      }
    ],
    "pagination": {
      "total": 365,
      "page": 1,
      "limit": 10
    },
    "summary": {
      "total_merchants": 365,
      "top_merchant": {
        "id": "merchant-uuid",
        "full_name": "Booklet Design BD",
        "successful_parcels": 746
      },
      "top_merchant_transaction": 1187,
      "currency": "BDT"
    }
  },
  "message": "Merchants retrieved successfully",
  "timestamp": "2026-09-23T00:00:00.000Z"
}
```

`hub_name` is the branch name of the hub assigned to the merchant's default store. If there is no default store, the oldest store is used. The value is `null` when the merchant has no store or the selected store has no assigned hub.

### Empty Success Response

```json
{
  "success": true,
  "data": {
    "merchants": [],
    "pagination": {
      "total": 0,
      "page": 1,
      "limit": 10
    },
    "summary": {
      "total_merchants": 0,
      "top_merchant": null,
      "top_merchant_transaction": 0,
      "currency": "BDT"
    }
  },
  "message": "Merchants retrieved successfully",
  "timestamp": "2026-09-23T00:00:00.000Z"
}
```

### Error Response

Unauthorized (`401 Unauthorized`):

```json
{
  "success": false,
  "statusCode": 401,
  "error": "Unauthorized",
  "message": "Unauthorized",
  "timestamp": "2026-09-23T00:00:00.000Z",
  "path": "/merchants"
}
```

### Business Rules

- The `merchants` array remains paginated.
- The `summary` object is calculated from every merchant matching the supplied
  `status`, `district`, and `search` filters, not only the current page.
- `summary.total_merchants` is the total number of filtered merchants.
- The top merchant is the filtered merchant with the highest number of
  successful parcels.
- Successful parcels use the same statuses as the merchant list:
  `DELIVERED`, `PARTIAL_DELIVERY`, `EXCHANGE`, and `PAID_RETURN`.
- If successful parcel counts are tied, the merchant with the higher collected
  amount is selected.
- `summary.top_merchant_transaction` is the selected top merchant's total
  collected COD amount.
- Monetary values use BDT.
- Pagination changes only the `merchants` array; it does not change the
  summary values for the same filters.
