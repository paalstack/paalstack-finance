# Paalstack Finance — API Contract

|               |                                                           |
| ------------- | --------------------------------------------------------- |
| **Status**    | Draft v1.0 — target contract for Phase 1–3 (see `PRD.md`) |
| **Base path** | `/api`                                                    |
| **Format**    | JSON only (`Content-Type: application/json`)              |
| **Auth**      | Supabase session cookie (browser) — see §1.3              |

> **Implementation status legend** used throughout this doc:
> ✅ **Live** — exists today exactly as described.
> 🆕 **Proposed** — target contract for a route that does not exist yet.
>
> ✅ Live today: `GET /api/health`, `GET /auth/callback`, and the resource
> routes for transactions, accounts, budgets, categories, loans and recurring
> transactions (§4–§9), which accept either a session cookie or a bearer token.
> The AI, families, notifications, reports and subscription routes (§10–§14)
> remain 🆕.

---

## 1. Conventions

### 1.1 Route layout

Resource routes live under `/api/...` as Next.js Route Handlers in
`src/app/api/**`. `GET /api/health` is the infra health check. `GET
/auth/callback` is the Supabase Auth code-exchange redirect endpoint (not a
JSON API).

### 1.2 Response envelope

All `/api/*` responses use the shared envelope from `src/types/api.ts` /
`src/lib/api/response.ts`.

**Success:**

```json
{ "success": true, "data": {/* resource or primitive */} }
```

**Success (paginated list):**

```json
{
  "success": true,
  "data": {
    "items": [/* T[] */],
    "total": 137,
    "page": 1,
    "pageSize": 20,
    "hasNextPage": true
  }
}
```

**Error:**

```json
{
  "success": false,
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "Amount must be positive",
    "details": {/* optional, e.g. Zod flatten() output */}
  }
}
```

Every route handler should be wrapped with `withApiErrorHandling` (already
implemented in `src/lib/api/response.ts`) so any thrown `FinanceError`
subclass is converted to this envelope automatically — handlers should
`throw` domain errors rather than manually constructing error responses.

### 1.3 Authentication

- All `/api/*` routes require a valid Supabase session. Two mechanisms are
  accepted, and a bearer token wins when both are present:
  - `Authorization: Bearer <access token>` — mobile and MCP. Verified with
    `supabase.auth.getUser(token)`, a real call to the auth server. The token is
    never decoded locally: a locally decoded JWT is an unverified claim, so
    anyone could put any `sub` in a string they signed themselves.
  - Supabase SSR session cookie — the web app.
- A present-but-invalid bearer token is a hard `401`. It does not fall through
  to the cookie jar, because on a shared machine that would authenticate the
  request as whoever that browser session belongs to.
- Missing/invalid session → `401 UNAUTHORIZED`.
- Route handlers call the existing Server Actions rather than reimplementing
  them. The authenticated user is published through an `AsyncLocalStorage`
  request scope (`src/lib/auth/request-scope.ts`), which is what
  `requireAuth()` reads, so ownership, family scope and idempotency stay in one
  place. Per-request rather than module-level, so two concurrent callers cannot
  see each other's user.
- Family-scoped write routes additionally call
  `requireFamilyRole(familyId, allowedRoles)` (`src/lib/auth/roles.ts`).
  Insufficient role → `403 FORBIDDEN`.
- **RLS remains the source-of-truth authorization boundary.** Route Handlers
  that use a privileged Drizzle connection (bypassing RLS) MUST replicate
  the same ownership/membership checks RLS would apply; never trust a
  client-supplied `userId`/`familyId` without cross-checking it against the
  authenticated session.

### 1.4 Error codes

| HTTP | `code`                   | Meaning                                                            |
| ---- | ------------------------ | ------------------------------------------------------------------ |
| 401  | `UNAUTHORIZED`           | No/invalid session                                                 |
| 403  | `FORBIDDEN`              | Authenticated but not permitted (e.g., wrong family role)          |
| 404  | `NOT_FOUND`              | Resource doesn't exist or isn't visible to this user               |
| 422  | `VALIDATION_ERROR`       | Request body/query failed Zod validation                           |
| 409  | `DUPLICATE_ENTRY`        | Unique constraint violation (e.g., invite code collision)          |
| 422  | `INSUFFICIENT_FUNDS`     | Domain rule violation (e.g., transfer would overdraw, if enforced) |
| 500  | `DATABASE_ERROR`         | Unexpected DB failure                                              |
| 502  | `EXTERNAL_SERVICE_ERROR` | Downstream failure (AI provider, billing provider)                 |
| 429  | `RATE_LIMITED`           | Rate limit exceeded (auth attempts, AI chat messages/day by plan)  |
| 500  | `UNKNOWN_ERROR`          | Uncaught error                                                     |

Source of truth: `ERROR_CODES` / `FinanceError` hierarchy in
`src/lib/utils/error.ts`.

### 1.5 Pagination

List endpoints use **cursor (keyset) pagination**. There is no `page` or
`offset`; offset paging silently skips and duplicates rows when the client is
writing while it pages, which for this app is the normal case rather than an
edge case.

**Query params:** `limit` (int, 1–100, default 20), `cursor` (opaque string).

Every list endpoint paginates: `transactions`, `notifications`, `accounts`,
`budgets`, `categories`, `loans` and `recurring-transactions`. The two list
families differ only in their ceiling and default:

| Lists                           | `limit` range | Default | Sort key                             |
| ------------------------------- | ------------- | ------- | ------------------------------------ |
| `transactions`, `notifications` | 1–100         | 20      | `date desc, createdAt desc, id desc` |
| `accounts`                      | 1–500         | 100     | `isDefault desc, name asc, id asc`   |
| `budgets`                       | 1–500         | 100     | `startDate desc, id asc`             |
| `categories`                    | 1–500         | 100     | `sortOrder asc, name asc, id asc`    |
| `loans`                         | 1–500         | 100     | `createdAt desc, id asc`             |
| `recurring-transactions`        | 1–500         | 100     | `nextRunDate asc, id asc`            |

The higher ceiling on the bounded lists is deliberate: a household has tens of
accounts and categories, not thousands, so a client that never passes `limit`
still receives everything it used to receive before these lists were paginated.
A truncated first page a client cannot detect is worse than a large one.

`cursor` is opaque and endpoint-specific. A cursor issued by one list is rejected
by another with `422 VALIDATION_ERROR`, never silently honoured: an accounts page
built from a transactions cursor would otherwise come back empty, which a client
reads as "no more accounts".

**200 OK**

```json
{
  "success": true,
  "data": {
    "items": [],
    "nextCursor": "eyJkIjoiMjAyNi0xMi0zMCIsInQiOiJ...",
    "hasNextPage": true,
    "limit": 20
  }
}
```

Pass `nextCursor` back as `?cursor=` to get the next page. `nextCursor: null`
means the end; it is the only signal a client needs, and `hasNextPage` mirrors it
for UIs that bind to a boolean.

The cursor encodes the sort key of the last row returned
(`transactionDate`, `createdAt`, `id`), so it is stable under inserts. It is
base64url JSON and opaque by contract: a client must not parse it or build one by
hand. A malformed cursor is `422 VALIDATION_ERROR`, never a silent restart at
page one, because restarting makes the client append rows it already has.

**No `total`.** Counting matching rows costs a second scan on every page and the
number is not something a client acts on. If a screen genuinely needs a count, it
is a separate aggregate, not a property of a page.

### 1.6 Dates & money

- Dates are ISO-8601. Plain calendar dates (e.g., transaction date, loan due
  date) are `YYYY-MM-DD` strings (`z.string().date()`); timestamps are full
  `date-time` strings with offset (`z.string().datetime({ offset: true })`).
- Money fields are decimal strings or numbers accurate to 2dp
  (`numeric(15,2)` at the DB layer) — clients must not perform binary
  floating point math on returned amounts; treat as display/transport
  values and let the server own all arithmetic (see PRD §4.2).
- All request/response field names are `camelCase`; the DB layer is
  `snake_case` — mapping is the Route Handler's responsibility (already the
  convention `types/finance.ts` and `lib/validations/*` follow).

### 1.7 Family scoping

Resources that support family sharing accept an optional `familyId` in the request
body (write) or query string (list/read).

- **Write:** the account decides the scope. A `familyId` in the body must match the
  account's own family, otherwise `403 FORBIDDEN`. The caller needs role ≥
  `member` (`canWriteFamilyData`).
- **Read, `?familyId=` present:** the caller must have _any_ active membership in
  that family, viewers included. Not a member → `403 FORBIDDEN`.
- **Read, `?familyId=` omitted:** everything the caller can read — personal rows
  plus every family they belong to. This matches what the web dashboard totals, so
  a mobile client that omits the param shows the same numbers.
- Family membership management requires role ≥ `admin` (`canManageFamily`).

The filter is **validated, not just applied**. An unchecked `familyId` returns an
empty list for somebody else's family, which is indistinguishable from a family
with no data; the client cannot tell a typo from a permission problem, and the
next fix is usually a second filter somewhere else.

`categories` and `recurring-transactions` are not family-scoped in the schema. They
accept `familyId` for client uniformity and ignore it.

### 1.8 Rate limiting

Every authenticated route is rate limited per **user id**, not per IP. An IP is
shared by a whole household behind one NAT and rotates on mobile data, so it both
over-limits innocent users and lets one actor hide.

| Class | Limit        | Applies to                |
| ----- | ------------ | ------------------------- |
| read  | 300 / minute | `GET` on every route      |
| write | 60 / minute  | `POST`, `PATCH`, `DELETE` |

Over the limit → `429 RATE_LIMITED` with a `Retry-After` header in **seconds**.

These ceilings stop a runaway client loop (a retry storm, a broken offline queue
replaying on reconnect), not a determined distributed attacker.

**The limiter is shared, not per process.** Counters live in a `rate_limits`
table and are advanced by a single `INSERT ... ON CONFLICT DO UPDATE ...
RETURNING count`, so the decision and the increment are one round trip and two
concurrent requests cannot both pass on the last unit. Before this, the state was
a `Map` in module scope: on N serverless instances the real ceiling was N times
the number above, and a redeploy reset every counter. Nothing errored, which is
why it survived as long as it did.

The window is fixed rather than sliding, and the table is closed to clients by
`ENABLE ROW LEVEL SECURITY` with no policies — a user who could write it could
zero their own counter.

### 1.9 Request body cap

Every JSON route reads its body through one helper with a **64 KB** cap, enforced
while the body streams rather than after it is buffered.

| Situation                                | Response               |
| ---------------------------------------- | ---------------------- |
| Body over 64 KB                          | `413 VALIDATION_ERROR` |
| `Content-Length` declares over 64 KB     | `413` before any read  |
| `Content-Type` is not `application/json` | `415 VALIDATION_ERROR` |
| Empty or malformed JSON                  | `400 VALIDATION_ERROR` |

`Content-Length` alone is not a defence — it is a claim, a chunked request has
none, and a lying header is not checked by `request.json()`. The streamed count
aborts the read at the cap, so the work done is bounded by the cap rather than by
the body.

The audio endpoint is the one exception and has its own larger limit:
`POST /api/voice/transcribe` takes raw bytes and refuses anything over 10 MB with
`413` (§16).

## 2. Health

### `GET /api/health` — ✅ Live

No auth required.

**200 OK**

```json
{
  "success": true,
  "data": {
    "status": "ok",
    "service": "paalstack-finance",
    "timestamp": "2026-07-09T05:40:00.000Z"
  }
}
```

---

## 3. Accounts

Backed by: `src/lib/db/schema/accounts.ts`, `src/lib/validations/account.ts`.

> **Contract decision — ✅ Resolved (see PRD §2.1.1, §7.1):** this contract
> adopts the **app-facing account type set** from
> `src/lib/validations/account.ts` — `checking | savings | credit_card |
cash | investment | loan | other` — as canonical. The DB `account_type`
> pgEnum has been migrated to match
> (`src/lib/db/migrations/0010_accounts_align_account_type_enum.sql`), with
> legacy values backfilled (`bank` → `savings`/`checking` by name heuristic,
> `wallet`/`others` → `other`). DB, Zod, and API now agree on this enum.

### 3.1 `Account` object

```json
{
  "id": "uuid",
  "userId": "uuid",
  "name": "HDFC Savings",
  "type": "savings",
  "balance": 152340.5,
  "currency": "INR",
  "color": "#6366f1",
  "icon": "wallet",
  "isDefault": true,
  "isArchived": false,
  "notes": null,
  "createdAt": "2026-01-05T10:00:00.000Z",
  "updatedAt": "2026-07-01T09:12:00.000Z"
}
```

### 3.2 `GET /api/accounts`

List the caller's accounts (or a family's, via `familyId`).

**Query params**

| Param        | Type        | Default | Notes                           |
| ------------ | ----------- | ------- | ------------------------------- |
| `familyId`   | uuid        | —       | optional; see §1.7              |
| `isArchived` | boolean     | `false` | filter archived vs active       |
| `type`       | enum (§3.1) | —       | optional filter                 |
| `limit`      | int, 1–500  | `100`   | §1.5                            |
| `cursor`     | string      | —       | `nextCursor` from the last page |

**200 OK** → one page of `Account`, sorted `isDefault desc, name asc, id asc`.

### 3.3 `POST /api/accounts`

Create an account. Auth required; role ≥ `member` if `familyId` present.

**Body** (`createAccountSchema`):

| Field       | Type                 | Required | Notes                                                |
| ----------- | -------------------- | -------- | ---------------------------------------------------- |
| `name`      | string, 1–100 chars  | ✅       |                                                      |
| `type`      | enum (§3.1)          | ✅       |                                                      |
| `balance`   | number               | —        | default `0`; opening balance                         |
| `currency`  | string, len 3        | —        | default `INR`                                        |
| `color`     | hex string `#rrggbb` | —        | default `#6366f1`                                    |
| `icon`      | string               | —        | default `wallet`                                     |
| `isDefault` | boolean              | —        | default `false`; setting `true` unsets prior default |
| `notes`     | string, ≤500 chars   | —        |                                                      |
| `familyId`  | uuid                 | —        | omit for personal account                            |

**201 Created** → `Account`.
**Errors:** `422 VALIDATION_ERROR`, `403 FORBIDDEN` (bad family role).

### 3.4 `GET /api/accounts/:id`

**200 OK** → `Account`. **404** if not found/not visible to caller.

### 3.5 `PATCH /api/accounts/:id`

**Body** (`updateAccountSchema` = partial `createAccountSchema` + `id`):
any subset of the fields in §3.3.

**200 OK** → updated `Account`.
**Errors:** `422`, `403`, `404`.

### 3.6 `DELETE /api/accounts/:id`

Soft-delete: sets `isArchived = true`. Hard delete is **not** supported via
this endpoint while any `transactions`/`recurring_transactions` reference
the account (PRD §4.2 integrity rule); attempting to archive is always
allowed, but a true hard-delete variant is out of scope for Phase 1.

**200 OK** → `{ "id": "uuid", "isArchived": true }`.
**Errors:** `404`, `403`.

---

## 4. Categories

Backed by: `src/lib/db/schema/categories.ts`, `src/lib/validations/category.ts`.

### 4.1 `Category` object

```json
{
  "id": "uuid",
  "userId": "uuid | null",
  "name": "Dining Out",
  "slug": "dining-out",
  "type": "expense",
  "color": "#f97316",
  "icon": "utensils",
  "isSystem": false,
  "parentId": null,
  "sortOrder": 3,
  "createdAt": "...",
  "updatedAt": "..."
}
```

`userId: null` + `isSystem: true` denotes a shared, seeded category visible
to all users (read-only for everyone but a super-admin process).

### 4.2 `GET /api/categories`

**Query params:** `type` (`income`|`expense`, optional), `includeSystem`
(boolean, default `true`).

**Query params:** `limit` (1–500, default `100`), `cursor`.

**200 OK** → one page of `Category`, sorted `sortOrder asc, name asc, id asc`. The
list is small enough to arrive in one page by default, but it paginates on the
same envelope as every other list so a client has one shape to code against.

### 4.3 `POST /api/categories`

**Body** (`createCategorySchema`): `name` (required, ≤100), `type`
(required), `color` (default `#6366f1`), `icon` (default `tag`), `parentId`
(optional uuid — max nesting depth 1 per PRD §3.4).

**201 Created** → `Category`. Always created with `isSystem: false`,
`userId` = caller.

### 4.4 `PATCH /api/categories/:id`

Partial update. **403** if target category `isSystem: true` or owned by
another user. **200 OK** → updated `Category`.

### 4.5 `DELETE /api/categories/:id`

**403** if `isSystem: true`. **409 DUPLICATE_ENTRY** is not applicable here;
if transactions reference this category, `categoryId` on those rows is set
to `null` per the DB's `ON DELETE SET NULL` — this is a genuine hard delete,
unlike accounts.

**200 OK** → `{ "id": "uuid", "deleted": true }`.

---

## 5. Transactions

Backed by: `src/lib/db/schema/transactions.ts`,
`src/lib/validations/transaction.ts`.

### 5.1 `Transaction` object

```json
{
  "id": "uuid",
  "userId": "uuid",
  "familyId": null,
  "accountId": "uuid",
  "categoryId": "uuid",
  "toAccountId": null,
  "type": "expense",
  "status": "completed",
  "amount": 450.0,
  "currency": "INR",
  "description": "Dinner with friends",
  "notes": null,
  "date": "2026-07-08",
  "isRecurring": false,
  "recurringId": null,
  "tags": ["dining", "friends"],
  "createdAt": "...",
  "updatedAt": "..."
}
```

> **Naming note:** the wire field is `date` (matches
> `createTransactionSchema`); it maps to the DB column `transaction_date`
> (see PRD Defect §2.1.2 — existing hooks incorrectly reference `date` as a
> Supabase column name today; the Route Handler layer is what should own
> this `date` ↔ `transaction_date` mapping going forward).

### 5.2 `GET /api/transactions`

**Query params** (`transactionFilterSchema` + §1.5 pagination):

| Param                     | Type                                | Notes                               |
| ------------------------- | ----------------------------------- | ----------------------------------- |
| `accountId`               | uuid                                | optional                            |
| `categoryId`              | uuid                                | optional                            |
| `type`                    | `income`\|`expense`\|`transfer`     | optional                            |
| `status`                  | `pending`\|`completed`\|`cancelled` | optional                            |
| `from` / `to`             | date (`YYYY-MM-DD`)                 | inclusive range on `date`           |
| `minAmount` / `maxAmount` | number                              |                                     |
| `search`                  | string, ≤100                        | matches `description`/`notes`       |
| `tags`                    | string[]                            | any-match                           |
| `familyId`                | uuid                                | validated, see §1.7                 |
| `limit`                   | int, 1–100                          | default `20`                        |
| `cursor`                  | opaque string                       | `nextCursor` from the previous page |

**200 OK** → one page of `Transaction`, sorted `date desc, createdAt desc, id desc`,
with `nextCursor` / `hasNextPage` per §1.5. The sort is total (the `id` tiebreaker
is what makes the cursor unambiguous when two rows share a date and timestamp).

`tags` matches any of the requested tags (array overlap), the same semantics the
web client's `.overlaps()` call uses. A request that sends a tag no row carries
returns an empty page, not an unfiltered one.

### 5.3 `POST /api/transactions`

**Body** (`createTransactionSchema`):

| Field         | Type                            | Required      | Notes                                                                                                                                                              |
| ------------- | ------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `accountId`   | uuid                            | ✅            | source account                                                                                                                                                     |
| `categoryId`  | uuid                            | —             | required by product policy for `income`/`expense` (PRD Open Q #2)                                                                                                  |
| `toAccountId` | uuid                            | conditionally | required + must differ from `accountId` when `type = transfer`                                                                                                     |
| `type`        | `income`\|`expense`\|`transfer` | ✅            |                                                                                                                                                                    |
| `status`      | enum                            | —             | default `completed`                                                                                                                                                |
| `amount`      | number > 0, 2dp                 | ✅            |                                                                                                                                                                    |
| `currency`    | string, len 3                   | —             | default `INR`                                                                                                                                                      |
| `description` | string, ≤255                    | —             |                                                                                                                                                                    |
| `notes`       | string, ≤1000                   | —             |                                                                                                                                                                    |
| `date`        | date string                     | ✅            |                                                                                                                                                                    |
| `isRecurring` | boolean                         | —             | default `false`; `true` implies caller should instead use the Recurring Transactions API to manage the template, this flag is informational on the posted instance |
| `tags`        | string[], ≤10, each ≤50 chars   | —             | default `[]`                                                                                                                                                       |
| `familyId`    | uuid                            | —             | §1.7                                                                                                                                                               |

**Side effects:** on `status: completed`, atomically updates the balance of
`accountId` (and `toAccountId` for transfers) per PRD §3.3 balance
semantics, within the same DB transaction as the insert.

**201 Created** → `Transaction`.

**Errors:** `422 VALIDATION_ERROR` (including the transfer
same-account/missing-destination refinement), `404 NOT_FOUND` (account
doesn't belong to caller), `403 FORBIDDEN` (family role).

> **Idempotency.** Send `Idempotency-Key: <uuid>` on any write. A retry with the
> same key returns the original result and does not post a second transaction or
> move the balance twice. This is what makes a flaky mobile network safe, and it
> is why every write route forwards the header to the Server Action.
>
> **Status codes come from the domain, not the message.** A `FinanceError`
> carries its own `statusCode` and `code`, and the HTTP layer uses them, so a
> forbidden family write is a real `403` rather than a `422`. Collapsing the two
> tells the client to fix a payload that was fine.

### 5.4 `GET /api/transactions/:id`

**200 OK** → `Transaction`. **404** otherwise.

### 5.5 `PATCH /api/transactions/:id`

**Body** (`updateTransactionSchema` = partial + `id`).

**Side effects:** must reverse the previous balance effect and apply the new
one atomically (PRD §3.3) — e.g., changing `amount` from 100 to 150 on a
completed expense increments the reversal by 100 then decrements by 150, net
-50, in one DB transaction.

**200 OK** → updated `Transaction`.

### 5.6 `DELETE /api/transactions/:id`

Hard delete. Reverses the balance effect (if `status` was `completed`)
before removing the row.

**200 OK** → `{ "id": "uuid", "deleted": true }`.

---

## 6. Budgets

Backed by: `src/lib/db/schema/budgets.ts`, `src/lib/validations/budget.ts`.

### 6.1 `Budget` object (as returned, includes computed progress)

```json
{
  "id": "uuid",
  "userId": "uuid",
  "familyId": null,
  "categoryId": "uuid | null",
  "name": "Monthly Dining Budget",
  "amount": 5000.0,
  "currency": "INR",
  "period": "monthly",
  "startDate": "2026-07-01T00:00:00.000Z",
  "endDate": null,
  "rollover": false,
  "alertThreshold": 80,
  "isActive": true,
  "notes": null,
  "createdAt": "...",
  "updatedAt": "...",
  "progress": {
    "spent": 4120.0,
    "remaining": 880.0,
    "percentUsed": 82.4,
    "isOverBudget": false
  }
}
```

`progress` is server-computed (see `BudgetProgress` in
`src/types/finance.ts`) from `completed` expense transactions in the
budget's category (or all categories if `categoryId` is null) within the
current period window; it is **not** stored, always freshly aggregated.

### 6.2 `GET /api/budgets`

**Query params:** `familyId` (optional), `limit` (1–500, default `100`),
`cursor`.

**200 OK** → one page of `Budget`, sorted `startDate desc, id asc`. Progress is
not embedded; `GET /api/reports/budget-progress` is the endpoint that computes it,
so a list call stays a single query.

### 6.3 `POST /api/budgets`

**Body** (`createBudgetSchema`):

| Field            | Type                                                 | Required      | Notes                           |
| ---------------- | ---------------------------------------------------- | ------------- | ------------------------------- |
| `categoryId`     | uuid                                                 | —             | omit for an overall budget      |
| `name`           | string, 1–100                                        | ✅            |                                 |
| `amount`         | number > 0                                           | ✅            |                                 |
| `currency`       | string, len 3                                        | —             | default `INR`                   |
| `period`         | `weekly`\|`monthly`\|`quarterly`\|`yearly`\|`custom` | —             | default `monthly`               |
| `startDate`      | datetime (offset)                                    | ✅            |                                 |
| `endDate`        | datetime (offset)                                    | conditionally | required when `period = custom` |
| `rollover`       | boolean                                              | —             | default `false`                 |
| `alertThreshold` | number 0–100                                         | —             | default `80`                    |
| `notes`          | string, ≤500                                         | —             |                                 |
| `familyId`       | uuid                                                 | —             | §1.7                            |

**201 Created** → `Budget`.

### 6.4 `PATCH /api/budgets/:id`

Partial update (`updateBudgetSchema`). **200 OK** → updated `Budget`.

### 6.5 `DELETE /api/budgets/:id`

Hard delete. **200 OK** → `{ "id": "uuid", "deleted": true }`.

---

## 7. Recurring Transactions

Backed by: `src/lib/db/schema/recurring-transactions.ts` (no validation
schema exists yet — proposed below, mirroring `createTransactionSchema`
conventions).

### 7.1 `RecurringTransaction` object

```json
{
  "id": "uuid",
  "userId": "uuid",
  "accountId": "uuid",
  "categoryId": "uuid | null",
  "toAccountId": "uuid | null",
  "type": "expense",
  "amount": 999.0,
  "currency": "INR",
  "notes": "Netflix subscription",
  "frequency": "monthly",
  "startDate": "2026-01-01",
  "endDate": null,
  "nextRunDate": "2026-08-01",
  "lastRunDate": "2026-07-01",
  "isActive": true,
  "autoPost": true,
  "createdAt": "...",
  "updatedAt": "..."
}
```

### 7.2 `GET /api/recurring-transactions`

**Query params:** `limit` (1–500, default `100`), `cursor`.
**200 OK** → one page, sorted `nextRunDate asc, id asc` — what is due next.

### 7.3 `POST /api/recurring-transactions`

**Body** (proposed `createRecurringTransactionSchema`): `accountId`
(required), `categoryId`/`toAccountId` (optional, same transfer rule as
§5.3), `type` (required), `amount` (required, >0), `currency` (default
`INR`), `notes` (optional), `frequency` (required: `daily|weekly|biweekly|
monthly|yearly`), `startDate` (required date), `endDate` (optional date),
`autoPost` (default `true`). `nextRunDate` is server-computed from
`startDate` + `frequency` on create, not client-supplied.

**201 Created** → `RecurringTransaction`.

### 7.4 `PATCH /api/recurring-transactions/:id`

Partial update. Changing `frequency`/`startDate` recomputes `nextRunDate`
server-side. **200 OK** → updated resource.

### 7.5 `POST /api/recurring-transactions/:id/post-now`

Manually trigger posting the next instance immediately as a real
`Transaction` (used both for `autoPost: false` templates and for
"catch-up" posting). Advances `nextRunDate`/`lastRunDate`.

**201 Created** → `{ "recurringTransaction": RecurringTransaction, "transaction": Transaction }`.

### 7.6 `DELETE /api/recurring-transactions/:id`

Stops future runs. **200 OK** → `{ "id": "uuid", "deleted": true }`.

> **Automatic posting is live.** `GET /api/cron/recurring` posts every schedule
> whose `autoPost` is true and whose `nextRunDate` has passed. Vercel Cron calls
> it daily at 19:00 UTC (00:30 IST); Hobby rejects hourly, so a post can land up
> to a day after the run date. Each period posts at most once, keyed on
> `(scheduleId, periodDate)`, so a re-run is safe. A schedule with
> `autoPost: false` is not posted and does not advance; it produces an
> `emi_reminder` notification instead. `post-now` still exists for posting a
> schedule outside its date.

---

## 8. Family

Backed by: `src/lib/db/schema/{families,family-members}.ts`,
`src/lib/validations/family.ts`. **Today implemented Supabase-direct
(browser client + RLS + RPC)** — routes below formalize the same operations
as REST for non-browser clients (PRD §3.7 "Planned").

### 8.1 `Family` object

```json
{
  "id": "uuid",
  "name": "The Sharmas",
  "description": "Household budget",
  "currency": "INR",
  "inviteCode": "SHARMA24",
  "ownerId": "uuid",
  "isActive": true,
  "myRole": "owner",
  "myMembershipId": "uuid",
  "members": [
    {
      "id": "uuid",
      "userId": "uuid",
      "role": "owner",
      "status": "active",
      "fullName": "Asha Sharma",
      "email": "asha@example.com",
      "joinedAt": "2026-01-05T10:00:00.000Z"
    }
  ],
  "createdAt": "...",
  "updatedAt": "..."
}
```

### 8.2 `GET /api/families`

List families the caller belongs to (`status: active`).
**200 OK** → non-paginated `Family[]` (bounded by realistic family counts per user).

### 8.3 `POST /api/families`

**Body** (`createFamilySchema`): `name` (2–100 chars), `description`
(optional, ≤500), `currency` (required, len 3).

Creates the family and an initial `family_members` row for the caller with
`role: owner`, `status: active`. Server-generates a unique `inviteCode`.

**201 Created** → `Family`.

### 8.4 `GET /api/families/:id`

**200 OK** → `Family` (with `members`). **403** if caller has no active
membership.

### 8.5 `POST /api/families/join`

**Body** (`joinFamilySchema`): `inviteCode` (4–32 chars, upper-cased
server-side). Implemented via the `join_family_by_invite_code` RPC
(migration `0009`).

**200 OK** → `Family` (the joined family).
**Errors:** `404 NOT_FOUND` (bad code), `409 DUPLICATE_ENTRY` (already a
member).

### 8.6 `PATCH /api/families/:id/members/:memberId`

Change a member's role. **Body** (`updateMemberRoleSchema`): `role` ∈
`admin | member | viewer` (note: `owner` is intentionally not assignable
here — ownership transfer is a separate, unimplemented flow, PRD Open Q #4).
Requires caller role ≥ `admin` (`canManageFamily`).

**200 OK** → updated member object.
**Errors:** `403 FORBIDDEN`, `404 NOT_FOUND`.

### 8.7 `DELETE /api/families/:id/members/:memberId`

Remove a member (soft: sets `status: removed`). Requires caller role ≥
`admin`; a member may also remove _themselves_ regardless of role
(leave-family case).

**200 OK** → `{ "memberId": "uuid", "status": "removed" }`.

### 8.8 `PATCH /api/families/:id`

Update family `name`/`description`/`currency`. Requires role ≥ `admin`.
**200 OK** → updated `Family`.

### 8.9 `DELETE /api/families/:id`

Requires caller role = `owner`. An `admin` is refused: destroying the container
every member's rows hang off is the owner's decision.

**What is destroyed:** the family, its `family_members`, `family_invites` and
`family_activity_log` rows.

**What survives, detached:** accounts, transactions, budgets, loans,
notifications, subscriptions and AI conversations all reference `families.id` with
`ON DELETE SET NULL`, so each row survives with `family_id = null` and reverts to
being personal to whoever owns it. `loans` was the exception until migration
`0021` changed its cascade from `DELETE` to `SET NULL`; before that, deleting a
family silently destroyed its members' loan and EMI history while keeping their
transactions.

**200 OK** → `{ "id": "uuid", "deleted": true }`.
**Errors:** `403 FORBIDDEN` when the caller is not the owner; `403` when the
caller is not a member at all.

Not reversible, and not a soft delete: `is_active` exists but a deactivated family
would keep its invite code reserved and its name taken in a way no screen explains.

---

## 9. Loans

Backed by: `src/lib/db/schema/{loans,loan-payments}.ts` (no validation
schema exists yet — proposed below).

### 9.1 `Loan` object

```json
{
  "id": "uuid",
  "userId": "uuid",
  "familyId": null,
  "accountId": "uuid | null",
  "lender": "HDFC Bank",
  "type": "home",
  "principal": 3500000.0,
  "interestRate": 8.5,
  "emiAmount": 32500.0,
  "tenureMonths": 180,
  "startDate": "2024-04-01",
  "dueDate": "2039-04-01",
  "remainingBalance": 3120000.0,
  "currency": "INR",
  "status": "active",
  "notes": null,
  "createdAt": "...",
  "updatedAt": "..."
}
```

### 9.2 `GET /api/loans`

**Query params:** `familyId` (optional), `limit` (1–500, default `100`), `cursor`.
**200 OK** → one page of `Loan`, sorted `createdAt desc, id asc`.

### 9.3 `POST /api/loans`

**Body** (proposed `createLoanSchema`): `lender` (required), `type`
(required, default `personal`), `principal` (required, >0), `interestRate`
(required, ≥0), `emiAmount` (required, >0), `tenureMonths` (required, int

> 0), `startDate`/`dueDate` (required dates), `remainingBalance` (required at
> creation — typically equal to `principal` for a new loan), `currency`
> (default `INR`), `accountId` (optional — account EMIs debit from),
> `familyId` (optional), `notes` (optional).

**201 Created** → `Loan`.

### 9.4 `PATCH /api/loans/:id`

Partial update, e.g. `status` transitions (`active → closed|defaulted|
foreclosed`). **200 OK** → updated `Loan`.

### 9.5 `GET /api/loans/:id/payments`

**`LoanPayment` object:**

```json
{
  "id": "uuid",
  "loanId": "uuid",
  "transactionId": "uuid | null",
  "amount": 32500.0,
  "principalComponent": 18200.0,
  "interestComponent": 14300.0,
  "lateFee": 0,
  "paymentDate": "2026-07-01",
  "status": "paid",
  "notes": null,
  "createdAt": "...",
  "updatedAt": "..."
}
```

**200 OK** → bare `LoanPayment[]`, sorted `paymentDate desc, createdAt desc`.

Not paginated: the list is scoped to one loan, so its size is bounded by that
loan's tenure (tens of rows, not thousands). The paginated lists are the ones a
client can scroll without knowing how many rows exist; this one is opened from a
loan it already has.

### 9.6 `POST /api/loans/:id/payments`

**Body** (proposed `createLoanPaymentSchema`): `amount` (required, >0),
`principalComponent`/`interestComponent`/`lateFee` (default `0` each),
`paymentDate` (required date), `status` (default `pending`), `notes`
(optional), `postTransaction` (boolean, default `false` — when `true` and
`loan.accountId` is set, also creates a linked `expense` `Transaction`
debiting that account and sets `transactionId` on the payment).

Updates `loans.remainingBalance -= principalComponent` when `status: paid`.

**201 Created** → `LoanPayment`.

---

## 10. Dashboard & Reports

No dedicated DB table — computed read-only aggregations. Backed by types in
`src/types/finance.ts` (`DashboardSummary`, `SpendingByCategory`,
`MonthlyTrend`, `BudgetProgress`).

### 10.1 `GET /api/dashboard/summary`

**Query params:** `familyId` (optional), `from`/`to` (dates, default =
current month).

**200 OK**

```json
{
  "success": true,
  "data": {
    "totalBalance": 245300.0,
    "totalIncome": 85000.0,
    "totalExpenses": 42150.0,
    "netSavings": 42850.0,
    "currency": "INR",
    "period": { "from": "2026-07-01", "to": "2026-07-31" }
  }
}
```

### 10.2 `GET /api/reports/spending-by-category`

**Query params:** `familyId`, `from`/`to`, `type` (`income`|`expense`,
default `expense`).

**200 OK** → `SpendingByCategory[]`:

```json
[
  {
    "categoryId": "uuid",
    "categoryName": "Dining Out",
    "color": "#f97316",
    "icon": "utensils",
    "amount": 4120.0,
    "percentage": 32.4,
    "transactionCount": 14
  }
]
```

### 10.3 `GET /api/reports/monthly-trend`

**Query params:** `familyId`, `months` (int, default `6`, max `24`).

**200 OK** → `MonthlyTrend[]`:

```json
[{ "month": "2026-02", "income": 82000.0, "expenses": 51200.0, "savings": 30800.0 }]
```

### 10.4 `GET /api/reports/budget-progress`

**Query params:** `familyId`, `isActive` (default `true`).

**200 OK** → `BudgetProgress[]` (same shape as `Budget.progress` in §6.1,
flattened with `budgetId`/`name`/`limit`/`period` included).

---

## 11. AI Conversations — ✅ Implemented (streaming chat, not the request/reply shape originally proposed below)

Backed by: `src/lib/db/schema/ai-conversations.ts`, `src/lib/ai/**`,
`src/features/ai/**`. Superseded the originally-proposed non-streaming
`POST .../messages` endpoint (§11.4 as drafted) in favor of a single
streaming chat endpoint compatible with the AI SDK's `useChat`/
`DefaultChatTransport` on the client — see §11.4 below for what actually
shipped.

### 11.1 `GET /api/ai/conversations`

**Query params:** `familyId` (optional), `isArchived` (default `false`).

**200 OK** → array of `{ id, title, model, isArchived, lastMessageAt,
createdAt }` (message bodies omitted from the list view). Not currently
paginated (conversation counts per user are small; revisit if that changes).

### 11.2 `POST /api/ai/conversations`

**Body:** `{ "title"?: string, "familyId"?: "uuid", "model"?: string }`.
**200 OK** → `{ id, title: string | null, messages: [] }`.
**Errors:** `502 EXTERNAL_SERVICE_ERROR` is not expected here (no AI call
yet).

Note: the client does not have to call this before chatting — it generates
a UUID client-side and routes to `/assistant/:id` immediately; the
conversation row is created lazily by §11.4 on the first message
(`ensureConversation`).

### 11.3 `GET /api/ai/conversations/:id`

**200 OK** → `{ id, title, model, isArchived, lastMessageAt, createdAt,
messages: UIMessage[] }`, where each stored `{ role, content, createdAt }`
row is converted to an AI SDK `UIMessage` (`{ id, role, parts: [{ type:
"text", text }], metadata: { createdAt } }`) via `toUIMessage` — this is
the shape the client's `useChat` hook expects for `initialMessages`.

### 11.4 `PATCH /api/ai/conversations/:id`

**Body:** `{ "isArchived": boolean }`.
**200 OK** → `{ id, isArchived }`.

Also exposed as the `archiveConversationAction` Server Action for the
sidebar's archive button.

### 11.5 `POST /api/ai/chat` — the actual chat turn

**Body:** `{ "id": conversationId, "messages": UIMessage[], "conversationId": "uuid", "familyId"?: "uuid" }`
(shape sent by `@ai-sdk/react`'s `useChat` + `DefaultChatTransport`; full
client-side message history is resent each turn, matching AI SDK
conventions — the server does not re-fetch history from the DB mid-turn).

Runs `streamText` with the finance tool set (`createFinanceTools`:
`getSpendingSummary`, `getTopCategories`, `getBudgetStatus`,
`getEmiWarnings`, `getSavingsSnapshot` — see PRD §3.10) against
`getAiModel()`, and streams back an AI SDK UI message stream
(`toUIMessageStreamResponse`, `Content-Type:
text/event-stream`-equivalent AI SDK protocol, not a JSON envelope). On
stream completion, persists the full message list (user + assistant +
any tool-call parts collapsed to text) to `ai_conversations` and updates
`lastMessageAt`.

**Response header:** `X-Conversation-Id` (useful when the client didn't
already know the id).

**Errors** (returned as a JSON `apiError` envelope _before_ streaming
starts, i.e. only for pre-stream failures):

- `401 UNAUTHORIZED`
- `502 EXTERNAL_SERVICE_ERROR` — `isAiEnabled()` is `false` (no
  `AI_API_KEY` configured)
- `429 RATE_LIMITED` — `checkAiChatRateLimit` daily cap exceeded for the
  caller's plan (see PRD §3.10, §7.6)
- `422 VALIDATION_ERROR` — malformed body

Mid-stream provider errors (timeout, model failure) are logged
server-side and surfaced to the client as an AI SDK stream error part,
not a top-level HTTP error — the `ChatPanel` UI shows a retry affordance.

### 11.6 `GET /api/ai/insights`

Proactive insights, generated rather than asked for. No query params: it reads the
caller's own current-month data.

The numbers are computed in SQL (`dashboardSummary`, `budgetProgress`,
`spendingByCategory`) and handed to the model as facts. The model writes the
sentence; it never does the arithmetic, and it has no tools — so this unattended
path cannot reach the write tool the chat assistant has.

Rate limited on the **read** bucket, not the AI message bucket: the user did not
spend a message, and charging them for a screen refreshing itself would make the
assistant feel metered.

**200 OK** → `{ "insights": AiInsight[] }` (`src/lib/ai/insights.ts`):

```json
{
  "insights": [
    {
      "id": "dining-budget-reached",
      "title": "Dining budget reached",
      "body": "You have spent ₹4,200 of your ₹4,000 Dining budget with 10 days left in January.",
      "severity": "warning"
    }
  ]
}
```

An empty list is a normal answer, not a missing resource: a month with nothing
worth flagging returns `{ "insights": [] }` rather than filler. `severity` is
`info` or `warning`; `warning` means there is something to act on.

**Errors:** `502 EXTERNAL_SERVICE_ERROR` if AI is not configured.

---

## 12. Notifications

Backed by: `src/lib/db/schema/notifications.ts`.

### 12.1 `Notification` object

```json
{
  "id": "uuid",
  "userId": "uuid",
  "familyId": null,
  "type": "budget_alert",
  "title": "Budget alert",
  "message": "You've used 82% of your Dining Out budget.",
  "data": { "budgetId": "uuid", "percentUsed": 82.4 },
  "isRead": false,
  "readAt": null,
  "createdAt": "..."
}
```

### 12.2 `GET /api/notifications`

**Query params:** `isRead` (optional), `limit` (1–100, default `20`), `cursor`,
sorted `createdAt desc, id desc`.

**200 OK** → one page of `Notification` on the standard envelope (§1.5), plus a
sibling unread-count endpoint below.

### 12.3 `GET /api/notifications/unread-count`

**200 OK** → `{ "count": 4 }`.

### 12.4 `PATCH /api/notifications/:id/read`

**200 OK** → `{ "id": "uuid", "isRead": true, "readAt": "..." }`.

### 12.5 `POST /api/notifications/read-all`

Marks all of the caller's unread notifications as read.
**200 OK** → `{ "updated": 4 }`.

---

## 13. Subscriptions / Billing — ✅ Implemented (Razorpay)

Backed by: `src/lib/db/schema/subscriptions.ts`, `src/lib/billing/**`.
Razorpay is the integrated provider. The client half lives in
`src/features/billing/**`.

**How the flow differs from a hosted checkout.** Razorpay Checkout is a modal
opened in our own page against a subscription the server has already created. So
there is no redirect, no success URL, and no portal. Access is granted by the
`plan` field on the local row, which is written from two places — the Checkout
callback and the webhook — both of which resolve the same state and write it
keyed on the user, so whichever arrives first wins and the second is a no-op.

### 13.1 `Subscription` object

```json
{
  "id": "uuid",
  "userId": "uuid",
  "familyId": null,
  "plan": "pro",
  "status": "active",
  "billingCycle": "monthly",
  "priceAmount": 299.0,
  "currency": "INR",
  "currentPeriodStart": "2026-07-01T00:00:00.000Z",
  "currentPeriodEnd": "2026-08-01T00:00:00.000Z",
  "cancelAtPeriodEnd": false,
  "trialEndsAt": null,
  "canceledAt": null
}
```

(`provider`, `providerCustomerId`, `providerSubscriptionId` are internal
fields, intentionally omitted from the API response — server-only.)

### 13.2 `GET /api/subscriptions/me`

Returns the caller's current subscription. `getOrCreateSubscription` lazily
inserts an implicit `free` row on first access if none exists — no separate
signup trigger needed.

**200 OK** → `Subscription`.

### 13.3 `POST /api/subscriptions/checkout`

**Body:** `{ "plan": "pro"|"family", "billingCycle": "monthly"|"yearly" }`
(`checkoutRequestSchema`). `enterprise` is not accepted: it is sales-assisted and
the client routes it to a `mailto:` link instead of calling this endpoint.

Creates a Razorpay subscription against a pre-created plan and records its id on
the local row **before returning**, so a webhook arriving immediately after has a
row to match.

**200 OK** →

```json
{
  "providerSubscriptionId": "sub_...",
  "keyId": "rzp_...",
  "prefill": { "name": "Asha", "email": "asha@example.com" }
}
```

The client passes this to Razorpay Checkout. There is no `checkoutUrl`.

**Errors:** `502 EXTERNAL_SERVICE_ERROR` if billing is not configured
(`isBillingEnabled()` false, i.e. `RAZORPAY_KEY_ID` or `RAZORPAY_KEY_SECRET`
unset) or if no `RAZORPAY_PLAN_*` env var is set for the requested plan/cycle.
`422 VALIDATION_ERROR` if the caller is already on that plan.

### 13.4 `GET /api/subscriptions/invoices`

Replaces the old `POST /api/subscriptions/portal`. Razorpay has no
customer-facing portal — the dashboard is the merchant's and Checkout is a modal —
so rather than return a link that does not exist, this serves the data the portal
was there for.

**200 OK** →

```json
{
  "invoices": [
    {
      "id": "inv_...",
      "number": "PF-2027-001",
      "status": "paid",
      "amount": 299.0,
      "currency": "INR",
      "issuedAt": "2027-01-01T00:00:00.000Z",
      "paidAt": "2027-01-01T00:04:12.000Z",
      "shortUrl": "https://rzp.io/i/..."
    }
  ]
}
```

`amount` is converted from Razorpay's smallest unit (paise) at this boundary, so
no consumer has to remember. `shortUrl` is Razorpay's own invoice page, where the
customer can download the PDF.

**Errors:** `422 VALIDATION_ERROR` when the caller has no provider subscription
yet (nothing to list); `502 EXTERNAL_SERVICE_ERROR` if billing is not configured.

**Not offered:** changing the payment method on a live mandate. There is no API
for it in this integration, so the screen does not show a button that cannot work.
See PRD §3.14.

### 13.5 `POST /api/subscriptions/cancel`

No body. Calls `razorpay.subscriptions.cancel(id, true)` — `true` is
`cancel_at_cycle_end`, so the customer keeps the period they have paid for — then
mirrors the flag locally. Razorpay first, local row second: if Razorpay refuses,
the local row must not claim a cancellation that will never happen.

**200 OK** → `{ id, plan, status, cancelAtPeriodEnd, currentPeriodEnd }`.
**Errors:** `422 VALIDATION_ERROR` if the caller has no active paid subscription,
or if Razorpay rejects the cancel (already cancelled, expired, completed — its own
description is passed through); `502 EXTERNAL_SERVICE_ERROR` if billing is not
configured.

### 13.6 `POST /api/webhooks/billing` — Razorpay webhook (server-to-server)

Not user-authenticated. Verified via the `X-Razorpay-Signature` header, an
HMAC-SHA256 of the **raw** request body keyed with `RAZORPAY_WEBHOOK_SECRET`
(`src/lib/billing/signature.ts`). The route reads `request.text()` and verifies
before parsing anything — a `JSON.parse`/`JSON.stringify` round trip changes the
bytes and every genuine webhook would fail.

Handled events, and what each means locally:

| Event                                                                                                                          | Local effect                                |
| ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------- |
| `subscription.authenticated`, `subscription.activated`, `subscription.charged`, `subscription.updated`, `subscription.pending` | Upsert the row from the resolved state      |
| `subscription.cancelled`, `subscription.halted`, `subscription.completed`                                                      | Revert to `free` and clear the provider ids |

Status mapping (`src/lib/billing/webhook-handlers.ts`), where three of them carry
a decision:

| Razorpay                   | Local       | Why                                                                                       |
| -------------------------- | ----------- | ----------------------------------------------------------------------------------------- |
| `created`, `authenticated` | `trialing`  | Mandate authorised, first charge may not have settled. Not a paying customer yet.         |
| `active`                   | `active`    |                                                                                           |
| `pending`                  | `past_due`  | A failed charge Razorpay is still retrying — the dunning window.                          |
| `halted`, `expired`        | `expired`   | Retries exhausted. The plan is downgraded rather than leaving a dead card on a paid plan. |
| `cancelled`                | `cancelled` |                                                                                           |
| `completed`                | `expired`   | Bounded subscription ran its cycles.                                                      |

The local row is tied to a user via `notes.userId`, set at creation
(`src/lib/billing/checkout.ts`) and echoed back by Razorpay. Razorpay has no
concept of our ids, so that note is the only link.

**200 OK** → `{ "received": true }`, including for events deliberately ignored:
Razorpay retries any non-2xx, so a 404 on an unhandled type would produce a retry
loop for an event we have chosen not to act on. **400** on signature failure.
**500** when a verified event could not be applied — the case where a retry is
the right outcome. **503** when the webhook secret is unset, so Razorpay keeps
retrying until the env is fixed.

### 13.7 `POST /api/subscriptions/verify`

The browser's Checkout callback. `POST` body is the triple Razorpay Checkout
returned:

```json
{
  "razorpayPaymentId": "pay_...",
  "razorpaySubscriptionId": "sub_...",
  "razorpaySignature": "..."
}
```

Fetches the subscription server-to-server with our own API credentials and
confirms `notes.userId` matches the caller. That is the whole check.

It used to verify `razorpaySignature` (HMAC of `paymentId|subscriptionId` keyed
with the **API key secret**) first. That was removed on 2027-01-02 because the
signature this account returns does not reproduce from the key secret by any
formula — two live payments, a key rotation and a sweep of 13 message shapes
across three algorithms found no match — so genuine callbacks were answered with 422. Ownership is the stronger proof anyway: a browser cannot make Razorpay
return a subscription whose `notes.userId` it controls without our key secret,
and it is the same fact the webhook trusts, so the two paths now agree by
construction.

`razorpayPaymentId` and `razorpaySignature` are still accepted in the body and
ignored, so a deployed client keeps working.

Only an `active` or `authenticated` subscription is written. `authenticated`
becomes `trialing`, matching the webhook.

**200 OK** → `{ "applied": true, "status": "active", "plan": "pro" }`, or
`{ "applied": false, "status": "created" }` when the mandate is authorised but not
yet active — the webhook will settle it, and the client keeps polling rather than
claiming success.

**Errors:** `422 VALIDATION_ERROR` on a subscription belonging to another
account, an unknown plan id, or a subscription id Razorpay does not have (the
caller is authenticated; the payload is what cannot be trusted).

---

## 14. Summary Table

Everything in this table is implemented and has been exercised against a real
database. The status column says how far the verification goes, not whether the
code exists.

| Resource                | Base path                            | Auth                   | Family-scopable      | Status                             |
| ----------------------- | ------------------------------------ | ---------------------- | -------------------- | ---------------------------------- |
| Health                  | `/api/health`                        | none                   | n/a                  | ✅ Live                            |
| Auth callback           | `/auth/callback`                     | Supabase code exchange | n/a                  | ✅ Live                            |
| Accounts                | `/api/accounts`                      | session                | ✅                   | ✅ Live                            |
| Categories              | `/api/categories`                    | session                | n/a (user or system) | ✅ Live                            |
| Transactions            | `/api/transactions`                  | session                | ✅                   | ✅ Live                            |
| Budgets                 | `/api/budgets`                       | session                | ✅                   | ✅ Live                            |
| Recurring Transactions  | `/api/recurring-transactions`        | session                | n/a                  | ✅ Live                            |
| Families                | `/api/families`                      | session + role         | n/a                  | ✅ Live                            |
| Loans                   | `/api/loans`                         | session                | ✅                   | ✅ Live                            |
| Loan Payments           | `/api/loans/:id/payments`            | session                | ✅ (inherits loan)   | ✅ Live                            |
| Dashboard/Reports       | `/api/dashboard/*`, `/api/reports/*` | session                | ✅                   | ✅ Live                            |
| AI Conversations & Chat | `/api/ai/*`                          | session                | n/a (user only)      | ✅ Live                            |
| Notifications           | `/api/notifications`                 | session                | n/a                  | ✅ Live (no producer yet, see §12) |
| Subscriptions           | `/api/subscriptions/*`               | session                | n/a (user only)      | ✅ Live                            |
| Billing webhook         | `/api/webhooks/billing`              | Razorpay signature     | n/a                  | ✅ Live                            |
| MCP server              | `/api/mcp`                           | `pfm_` token           | ✅ (per tool)        | ✅ Live (see §15)                  |
| MCP tokens              | `/api/mcp-tokens`                    | session                | n/a                  | ✅ Live (see §15.5)                |
| Voice transcribe        | `/api/voice/transcribe`              | session                | n/a                  | ✅ Live (see §16)                  |
| Voice commit            | `/api/voice/commit`                  | session                | n/a                  | ✅ Live (see §16)                  |

Every route in this contract is built. Cursor pagination covers every list
(§1.5), rate limits are shared across instances (§1.8), every JSON route enforces
a 64 KB body cap (§1.9), and the last two gaps — `DELETE /api/families/:id`
(§8.9) and `GET /api/ai/insights` (§11.6) — closed on 2027-01-02.

The gaps that remain are product decisions rather than missing code, and are named
where they live: payment-method changes on a live Razorpay mandate (§13.4), trials
and feature gating beyond the AI message caps (PRD §3.14), and ownership transfer
for a family (PRD §7).

## 15. MCP Server

`POST /api/mcp`. Model Context Protocol over Streamable HTTP, so an external
assistant (Claude Desktop, Cursor, ChatGPT connectors, Hermes) can read and write
the same ledger the app shows. It is not a separate service: it lives inside the
Next app and calls the same query and action modules the REST layer does.

### 15.1 Authentication

MCP clients cannot hold a Supabase access token. One expires in an hour, and a
connector is configured once and then used for months. So the server takes its own
long-lived token:

```
Authorization: Bearer pfm_<43 base64url characters>
```

Minted at `POST /api/mcp-tokens`, or from a terminal with
`scripts/mcp-token.ts`. Stored as a SHA-256 hash; the plaintext is shown once and
cannot be recovered.

Two scopes:

| Scope   | Grants             | Default |
| ------- | ------------------ | ------- |
| `read`  | the six read tools | yes     |
| `write` | `add_transaction`  | no      |

A token without `write` does not receive `add_transaction` in `tools/list` at all,
and a forced call answers `Tool add_transaction not found` (-32602). The scope is
checked a second time inside the tool, so a registration mistake cannot become a
write.

Tokens expire. Default 90 days, maximum 365, minimum 1. `revoked_at` is a soft
revoke, so a revoked token still occupies its hash and cannot be re-minted to the
same value.

### 15.2 The security model, in one paragraph

The SDK performs no token verification. `createMcpHandler` passes `authInfo`
through to the factory and never reads the `Authorization` header. So
`src/app/api/mcp/route.ts` verifies the bearer token itself, answers 401 on any
failure, and only then calls the handler inside a request scope marked
`verifiedBy: 'mcp-token'`. A request that reaches the transport without that step
is unauthenticated. This is why the route exists at all rather than mounting the
SDK handler directly.

Every rejection returns an identical 401 body. The reason (malformed, unknown,
revoked, expired) is logged and never returned, because distinguishing them tells
an attacker which half of the credential was right, and the useful advice for a
real user is the same in all four cases.

### 15.3 Tools

| Tool                   | Scope | Arguments                                                                                  |
| ---------------------- | ----- | ------------------------------------------------------------------------------------------ |
| `get_accounts`         | read  | `familyId?`                                                                                |
| `get_categories`       | read  | none                                                                                       |
| `get_transactions`     | read  | `familyId?, accountId?, categoryId?, type?, status?, from?, to?, search?, limit?, cursor?` |
| `get_transaction`      | read  | `id`                                                                                       |
| `get_spending_summary` | read  | `familyId?, from?, to?, type?, months?`                                                    |
| `get_budget_status`    | read  | none                                                                                       |
| `add_transaction`      | write | `accountId, amount, type, date?, categoryId?, description?, idempotencyKey`                |

Identity is closed over, not passed in. No tool accepts a `userId`; there is no
field in which to ask for somebody else's data.

`from` and `to` are both-or-neither. One alone describes a half-open range, and
guessing whether the end is today or forever produces a number the user did not
ask for.

`get_transactions` is keyset paginated and bounded at 100 rows per page. It
returns `nextCursor` and `hasNextPage`. An assistant that wants a total should
call `get_spending_summary`, not walk the ledger.

### 15.4 `add_transaction`

```json
{
  "accountId": "uuid",
  "amount": 120,
  "type": "expense",
  "date": "2026-12-31",
  "categoryId": "uuid",
  "description": "coffee",
  "idempotencyKey": "call-abc-123"
}
```

Rules, each closing a specific failure:

- **`idempotencyKey` is required.** A retried agent call that posts twice has
  doubled an expense. The action dedupes only when a key is passed, so this
  refuses without one rather than inventing a random value.
- **A replay is reported as a replay.** The stored idempotency response names the
  original row, so the tool can say "already recorded" instead of telling the user
  their balance moved twice.
- **A future date is refused.** That is a plan, not a transaction.
- **A fractional amount is refused** with the whole-rupee reading offered. The
  recogniser once turned 45,000 into 45.5; a silent fraction is a damaged number.
- **The account is validated and named.** The confirmation reads
  `Spent ₹120.00 on HDFC Savings for coffee, dated 2026-12-31.` A line that names
  the account is checkable by the user; "₹120 recorded" is not.
- **Today is resolved in `Asia/Kolkata`.** UTC would date a 02:00 IST transaction
  as yesterday.
- **`transfer` is not accepted.** A transfer needs a second account and a read-back
  naming both sides; the failure mode is silent and expensive.

The result carries `transaction`, `confirmation`, `replayed` and `warnings`. The
assistant is expected to relay `confirmation` verbatim.

### 15.5 Token management

| Method   | Path                  | Auth    | Purpose                                      |
| -------- | --------------------- | ------- | -------------------------------------------- |
| `GET`    | `/api/mcp-tokens`     | session | list the caller's tokens (never the hash)    |
| `POST`   | `/api/mcp-tokens`     | session | mint one; plaintext returned once            |
| `DELETE` | `/api/mcp-tokens/:id` | session | soft revoke; answers `{ id, revoked: true }` |

Session means a Supabase session. **A `pfm_` token cannot mint another token.**
If it could, a leaked read token could be escalated into a write token by its
holder and revocation would mean nothing.

`DELETE` answers `revoked: true`, not `deleted: true`, because the row remains.
A malformed id is a 422 before any query; an id belonging to another user is a
404, indistinguishable from one that does not exist.

### 15.6 Method support

`POST` only. `GET` and `DELETE` answer 405: the deployment is stateless per
request, so there is no session to stream from or tear down. 2025-era clients
(Claude Desktop, Cursor) are served by the SDK's stateless legacy fallback rather
than rejected.

### 15.7 Known gaps

Stated here rather than left to be discovered:

- **`monthlyTrend` is not family-narrowed.** `get_spending_summary` says so in its
  result when a `familyId` is supplied, rather than silently ignoring it for one
  of its four outputs.
- **No `update_transaction` or `delete_transaction`.** Both are in the PRD. The
  audit trail they were waiting on now exists (§15.8), so the remaining work is
  the tools themselves. An unattended delete is still the one operation with no
  recovery, so it needs a soft-delete column rather than a row removal.
- **Rate limits are shared.** The limiter moved to a `rate_limits` table (§1.8), so
  an MCP write loop is capped at 60 per minute in total rather than per instance.

### 15.8 The audit trail

Every MCP tool call passes through one wrapper in `src/lib/mcp/server.ts`, so
coverage does not depend on each tool remembering to record itself.

**`GET /api/mcp-audit`** is session-authenticated, never by a `pfm_` token. A
compromised credential that could read its own trail would learn what the user
has already noticed and time its next write around that.

| Query      | Meaning                                   |
| ---------- | ----------------------------------------- |
| `limit`    | 1..100, default 25                        |
| `before`   | ISO timestamp cursor; rows strictly older |
| `mutating` | `true` shows only writes                  |

**200 OK**

```json
{
  "success": true,
  "data": {
    "entries": [
      {
        "id": "…",
        "tokenId": "…",
        "tool": "add_transaction",
        "mutating": true,
        "outcome": "success",
        "errorCode": null,
        "errorMessage": null,
        "durationMs": 41,
        "args": { "amount": 120, "type": "expense", "description": "coffee" },
        "result": { "transaction": { "id": "…" }, "replayed": false },
        "createdAt": "2027-01-02T01:58:00.000Z"
      }
    ],
    "total": 12,
    "nextBefore": "2027-01-02T01:58:00.000Z"
  }
}
```

`nextBefore` is null when the page was short, so a client stops instead of
polling an empty cursor.

**What is recorded, and what is not.**

| Call                   | Recorded                             |
| ---------------------- | ------------------------------------ |
| A write that succeeded | yes                                  |
| A write that failed    | yes, with `errorCode`                |
| A read that failed     | yes: a refused read is a scope probe |
| A read that succeeded  | no                                   |

Dropping successful reads is deliberate. At the 300-a-minute read ceiling this
would be a request log with a retention problem, and it answers neither question
the trail exists for.

**Three properties, each tested:**

1. **No credential reaches the table.** Arguments and results pass through
   `redact`, which removes by field name rather than by matching a known secret
   format. A shape-based regex misses the next credential format.
2. **A failed audit write never fails the call.** The recorder swallows its own
   errors and logs them at error level. The ledger is the more important record.
3. **The table is append-only for users.** RLS grants `SELECT` on own rows and
   nothing else, so a user cannot rewrite their own history.

## 16. Voice Capture

Two endpoints, split so the user sees what will be written before it is written.
`/transcribe` reads, `/commit` writes, and the guard runs on both.

Both require a session or bearer token. Neither is family-scoped: a transaction
lands in the family its account belongs to, resolved server-side from the
account, not from the request.

### 16.1 `POST /api/voice/transcribe`

**Body**: the raw audio bytes. Not multipart, not base64. A browser
`MediaRecorder` produces a `Blob` directly, and wrapping it in `FormData` only to
unpack the same bytes on the server is a round trip that buys nothing. The
container is sniffed from the bytes (webm, mp4, ogg, wav), so a wrong
`Content-Type` cannot mislead the provider.

**Limit**: 10 MB, rejected before the provider call with a 413.

**200 OK**

```json
{
  "success": true,
  "data": {
    "transcript": "petrol ku 250 ruba kuduthen",
    "parsed": {
      "utterance": "petrol ku 250 ruba kuduthen",
      "extraction": { "...": "a VoiceExtraction" },
      "destination": {
        "accountId": "…",
        "accountName": "HDFC Savings",
        "accountCurrency": "INR",
        "categoryId": "…",
        "categoryName": "Transport"
      },
      "decision": { "action": "write", "warnings": [] }
    }
  }
}
```

`transcript` is `""` and `parsed` is `null` when the recording was unintelligible.
That is a result, not an error: the UI says it did not catch the sentence and asks
for a repeat. A plausible guess in that slot is how a wrong amount reaches the
ledger.

`decision.action` is one of:

| Action   | Meaning                                                             |
| -------- | ------------------------------------------------------------------- |
| `write`  | Every critical field is supported by the utterance.                 |
| `ask`    | One specific thing is missing or unsupported; `question` says what. |
| `reject` | The utterance was not a transaction. Nothing may be written.        |

`destination` is `null` unless the action is `write`.

**503** when transcription is not configured (`TRANSCRIBE_BASE_URL`,
`TRANSCRIBE_API_KEY` unset). The message names both variables.

### 16.2 `POST /api/voice/commit`

**Body**

| Field            | Type              | Notes                                             |
| ---------------- | ----------------- | ------------------------------------------------- |
| `utterance`      | string, 1-2000    | The transcript the user saw.                      |
| `extraction`     | `VoiceExtraction` | Validated on arrival; it travelled over the wire. |
| `accountId`      | uuid              | Required. The account the read-back named.        |
| `idempotencyKey` | string            | Required. A retry returns the original row.       |

**201 Created**

```json
{
  "success": true,
  "data": {
    "transaction": { "...": "the Transaction row" },
    "warnings": [],
    "confirmation": "Spent 250 INR for Petrol, dated 2026-12-31."
  }
}
```

**The guard runs again here, and this is the run that enforces the rule.**
`/transcribe` ran it to decide what to display, but nothing forces a client to
honour that decision. `confirmUtterance` re-derives write/ask/reject from the
utterance and the extraction, so a tampered or stale extraction cannot reach the
ledger. It is deterministic and makes no model call, so the second check costs
nothing.

**422** with `details.needsClarification: true` when the guard returns `ask`, and
with the guard's message when it returns `reject`. Also 422 for a `transfer`
(voice does not attempt it: the destination account is not reliably spoken), a
null direction, or a date in the future.

### 16.3 Why the split

A single endpoint that transcribes and writes cannot ask "did you mean ₹1,500 or
₹150?" without having already written one of them. Splitting means the amount is
on screen before it is recorded, which is the difference between a misheard
number that is fixable and one that quietly corrupts a balance.

### 16.4 Known gaps

- **No edit step.** The user can confirm or discard, not correct a field in
  place. Correcting means saying it again.
- **`transfer` is refused**, matching the MCP write tool. It needs a read-back
  naming both accounts.
- **No channel marker on the row.** A voice write reaches the ledger through the
  same action an MCP write does, so it is attributed to the token in the audit
  trail (§15.8) rather than tagged as voice on the transaction itself. A
  `source` column would be the honest fix if the distinction ever matters.

## 17. Scheduled Jobs

One endpoint, called by Vercel Cron. It is the only write path in this API
entered without a user session, so it authenticates differently from everything
above.

### 17.1 `GET /api/cron/recurring`

Posts every recurring transaction whose `next_run_date` has arrived.

**Auth**: `Authorization: Bearer <CRON_SECRET>`. Not a session, not an API token.
Vercel attaches this header automatically for invocations it originates from
`vercel.json`'s `crons`.

**`GET`, not `POST`**, because Vercel Cron only issues GET. That makes the URL
prefetchable in principle, which is exactly why the secret is checked before
anything else runs.

| Response | Meaning                                                                             |
| -------- | ----------------------------------------------------------------------------------- |
| `200`    | The run completed. `posted: 0` is normal and not an error.                          |
| `401`    | Missing or wrong secret. No detail, deliberately.                                   |
| `503`    | `CRON_SECRET` is unset. The endpoint refuses rather than posting money unprotected. |

**200 OK**

```json
{
  "success": true,
  "data": {
    "today": "2027-01-02",
    "considered": 4,
    "posted": 5,
    "skipped": 1,
    "cappedSchedules": 0,
    "failures": [],
    "results": [
      {
        "recurringId": "…",
        "posted": [{ "date": "2027-01-02", "transactionId": "…", "replayed": false }],
        "skipped": [],
        "nextRunDate": "2027-02-02",
        "capped": false,
        "deactivated": false
      }
    ]
  }
}
```

### 17.2 The five rules it enforces

1. **Catch-up, bounded.** A daily schedule untouched for a week posts all seven
   periods, oldest first, so the ledger does not quietly lose a week of expenses.
   Capped at 24 periods per schedule per run; `capped: true` says the rest are
   still owed and the next run continues.
2. **One period posts once, ever.** The idempotency key is
   `recurring:<scheduleId>:<periodDate>`, derived rather than generated. Two
   overlapping invocations, or a run that dies between the insert and the schedule
   advance, both replay instead of double-posting. `replayed: true` says so.
3. **`autoPost: false` means remind, not write.** The schedule is not advanced
   either: the period the user was asked about stays in the queue until they act.
   A `emi_reminder` notification is created instead.
4. **Ownership is re-asserted on every post.** An archived or reassigned account
   stops the schedule with a recorded reason rather than posting anyway. The
   failed period is not skipped over, so fixing the account and running again
   picks it up.
5. **Scope comes from the account.** `recurring_transactions` has no family
   column, so the family a posted transaction lands in is resolved from the
   account at post time, not stored when the schedule was created.

### 17.3 Schedule

`0 19 * * *` in `vercel.json`, which is 00:30 IST. Running just after the Indian
day turns over means an item due "today" posts on the day it is due.

Hourly was the first choice and Vercel rejected the deploy: the Hobby plan allows
only daily cron jobs, and `0 * * * *` fails with "Hobby accounts are limited to
daily cron jobs". So the schedule is daily, and the runner's catch-up is what
makes that safe. A daily job plus a month of downtime still posts every owed
period on the next run, bounded at 24 per schedule, rather than losing them.

The consequence to know: a schedule created at 14:00 whose `next_run_date` is
today will post at 00:30 the following morning, so up to a day late. A monthly
bill due on the 5th is unaffected, because its date is already in the future when
the job runs.

### 17.4 Known gaps

- **No time-of-day.** `next_run_date` is a `date`, so a bill due on the 5th posts
  at some point on the 5th, not at 09:00. Adding a time means a column and a
  timezone per schedule.
- **No retry after a permanent failure beyond the next run.** An archived account
  is retried on every cron run, forever, until the user fixes it. The cron is
  daily, so that is one failed attempt and one log line a day, which is noisy and
  correct: the row stays in the ledger rather than disappearing because its
  account was archived.
- **Reminder dedupe is checked in code, not enforced by the database.** An unread
  `emi_reminder` naming the same schedule and period suppresses a second one, so
  repeated runs do not stack identical notifications. If two invocations ever
  race that check the cost is one duplicate notification, not a duplicate
  transaction. Making it a partial unique index on
  `(userId, type, data->>'recurringId', data->>'dueDate')` would close it
  properly.
