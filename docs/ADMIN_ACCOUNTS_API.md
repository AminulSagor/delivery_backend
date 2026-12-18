# Admin Account Management API

Account Management uses the existing `/admin/accounts` routes. Account creation, updates, transfers and statements require an Admin token. Admins and Hub Managers can use the existing active-account lookup.

## Create an account

Send `POST /admin/accounts` with the following fields.

| Provider type | Required fields beyond `provider_type` | Account reference |
| --- | --- | --- |
| `BANK` | `account_name`, `account_number`, `account_holder_name` | Existing bank account number |
| `CASH` | `account_name` | The API generates a unique `CASH-<UUID>` reference when no number is supplied. |
| `BKASH` or `NAGAD` | `account_name`, `account_number`, `account_holder_name` | The API stores the Bangladesh wallet number in local format. |

```json
{
  "provider_type": "CASH",
  "account_name": "Uttara Counter Cash",
  "opening_balance": 1000
}
```

`opening_balance` is an optional nonnegative BDT amount with up to two decimal places. It defaults to zero. A positive opening balance creates a credit entry in the same transaction as the account.

Each account has its own UUID. A provider can have multiple accounts with distinct wallet numbers. Account numbers remain unique across all providers. Equivalent wallet formats such as local and `+880` forms count as the same number. An existing number produces HTTP 409.

## List, statements and transfers

- `GET /admin/accounts` returns account rows with their UUID, provider, account reference, balance and active status.
- `PATCH /admin/accounts/:id` accepts `is_active` to pause or resume the selected account. Balance writes use the ledger operations.
- `GET /admin/accounts/:id/statements?page=1&limit=10` returns paginated ledger entries for that account, including any opening credit.
- `POST /admin/accounts/transfer` accepts `from_account_id`, `to_account_id`, `amount` and optional `description` and `reference_id`. The source and destination must be distinct active accounts. Transfers record entries in the internal account ledger.
