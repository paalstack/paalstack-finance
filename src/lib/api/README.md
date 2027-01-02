# REST layer

Thirteen route handlers under `/api` so a client without cookies can read and
write the same data the web app does: a React Native app, or the MCP server.

```
GET    /api/transactions          list, paginated, filtered
POST   /api/transactions          create (Idempotency-Key supported)
GET    /api/transactions/:id
PATCH  /api/transactions/:id
DELETE /api/transactions/:id      200 { id, deleted: true }

GET|POST  /api/accounts               GET|POST  /api/budgets
GET|PATCH|DELETE /api/accounts/:id    GET|PATCH|DELETE /api/budgets/:id

GET|POST  /api/categories             GET|POST  /api/loans
GET|DELETE /api/categories/:id        GET|PATCH /api/loans/:id
                                      POST /api/loans/:id/payments

GET|POST  /api/recurring-transactions
GET|PATCH|DELETE /api/recurring-transactions/:id
POST      /api/recurring-transactions/:id   (post now)
```

## Auth

`Authorization: Bearer <access token>` or a session cookie. A bearer token wins
when both are present, and a bad one is a hard 401 rather than a fall through to
the cookie jar.

The token is verified with `supabase.auth.getUser(token)`, a real call to the
auth server. It is never decoded locally: a locally decoded JWT is an unverified
claim, so a forged `sub` would authenticate as that user. `auth.test.ts` pins
that a forged token is rejected.

## Why the routes call the Server Actions

The actions already contain the ownership predicates, family scope, balance
effects and idempotency claims. A second implementation for HTTP is how the
cross-tenant write bug got in the first time, and the copy would drift.

The obstacle is that the actions call `assertAuthWrite()` → `requireAuth()`,
which reads cookies. A mobile client has no cookies. Rewriting nine action files
to take a user parameter would mean touching every write path to add a mechanism
none of them need, and a mis-typed call site would compile fine while silently
skipping the check.

So the route handler verifies the token, then publishes the user in an
`AsyncLocalStorage` scope (`src/lib/auth/request-scope.ts`) that `requireAuth()`
reads. Per-request, not a module-level variable, so two concurrent callers
cannot see each other's user. `request-scope.test.ts` pins the isolation.

## Reads

`queries.ts` reads through Drizzle on the server, filtering by user id plus the
families the caller can _read_. Not the same predicate as writes: a `viewer` may
read family data but not write it, so read scope is wider in exactly one
direction. A read that scopes differently from a write produces the worst class
of bug, where a user sees a row they cannot edit or edits one they cannot see.

`scripts/verify-rest-scope.ts` proves it against the real database: for every
user, count rows returned that are neither owned nor in a readable family, and
fetch another user's row by id. Last run: zero leaked rows for every user, and a
cross-user fetch by id returns "not found".

## Two defects this layer found

**A committed write answered 422.** `revalidateFinanceCache` used `updateTag`,
which throws outside a Server Action:

```
updateTag can only be called from within a Server Action.
```

The write had already committed, so the transaction existed while the client got
an error. A retry would have posted it twice. Now `revalidateTag` with the
`'max'` profile, wrapped so a cache failure costs one stale aggregate for at most
60 seconds instead of a duplicated transaction. Pinned in `cache.test.ts`.

**A forbidden family write answered 422 instead of 403.** `actionFailure`
returned only `{ error: message }`, so the HTTP layer had no code to map and
collapsed every rejection to a validation error. `ActionResult` now carries the
`FinanceError`'s `code` and `statusCode`, and `fromActionResult` prefers them
over message matching. Telling a client "your payload was wrong" when the payload
was fine and the permission was not sends it to the wrong fix.

## Verified end to end

Against the real database with a real access token (throwaway user, created and
deleted through the admin API):

| Step                                   | Result                                     |
| -------------------------------------- | ------------------------------------------ |
| POST expense 250, opening balance 1000 | 201, balance 750.00                        |
| Same `Idempotency-Key` again           | 201, balance still 750.00, 1 row           |
| PATCH amount to 400                    | 200, balance 600.00                        |
| DELETE                                 | 200 `{id, deleted: true}`, balance 1000.00 |
| Write to a family the caller is not in | 403 `FORBIDDEN`                            |
| Read another user's transaction by id  | 404                                        |
| Negative amount                        | 422 `VALIDATION_ERROR`                     |
| Server log during the run              | 0 errors                                   |

## Pagination, family filter, rate limiting

**Keyset pagination, not offset.** `?cursor=` carries the sort key of the last row
returned, and the query seeks on it. Offset paging has a correctness bug that fires
exactly when this app is used as intended: the user logs an expense while scrolling
their history, every later page shifts by one, and they see a row twice and miss
another. Nothing errors, the data is just quietly wrong.

The sort is `(transactionDate, createdAt, id)`. The `id` tiebreaker is not
decoration: without it two rows sharing a date and a timestamp make the cursor
ambiguous and one is skipped. The predicate is a Postgres row comparison
`(a, b, c) < (x, y, z)` rather than three nested ORs, because that is the shape
that uses the index.

`total` is gone. Counting matching rows ran the query a second time and read every
matching row; `nextCursor` is the only thing a client acts on.

**`?familyId=` is validated, not just applied.** An unchecked filter returns an
empty list for somebody else's family, which looks exactly like a family with no
data. `assertReadableFamily` throws 403 first, so the client can say "you are no
longer a member" instead of rendering an empty screen.

Omitting the param means _everything readable_ (personal + every family), not
"personal only". The contract said personal-only; that would have made the mobile
total differ from the web dashboard for the same user, so the contract was
corrected to match the code.

**Rate limits are keyed by user id, not IP.** An IP is shared by a household behind
one NAT and rotates on mobile data, so it both over-limits innocent users and lets
one actor hide. 300 reads/min, 60 writes/min, `429` with `Retry-After` in seconds.

These numbers stop a runaway loop, not a distributed attacker. The limiter is
shared through a `rate_limits` table (see "Shared rate limiter" above), so the
numbers above are the real ceiling rather than the ceiling times the number of
running instances.

## Verified

`scripts/verify-rest-scope.ts` against the real database:

| Check                                                         | Result                    |
| ------------------------------------------------------------- | ------------------------- |
| Rows returned that are neither owned nor in a readable family | 0 for every user          |
| Cross-user fetch by id                                        | not found                 |
| Cursor round-trip                                             | matches the last row's id |
| Page 2 repeats a row from page 1                              | 0 duplicates              |
| Pages disjoint and ordered newest-first across the boundary   | yes                       |
| `?familyId=` returns only that family's rows                  | yes                       |
| Non-member asking for that family                             | 0 rows                    |

End to end with a real access token: `201` create, balance `750.00`; the same
`Idempotency-Key` again leaves balance `750.00` and one row; `PATCH` to 400 moves it
to `600.00`; `DELETE` returns `{id, deleted: true}` and restores `1000.00`; a write
to a family the caller is not in is `403`; a foreign row by id is `404`; a negative
amount is `422`; server log clean.

## Pagination on every list

All seven lists paginate on the same envelope. Two cursor shapes, because the sort
keys differ:

- `{d, t, i}` for `transactions` and `notifications` — a date, a timestamp, an id.
- `{s, i}` for the bounded lists. `s` holds that endpoint's own sort values in the
  order its `ORDER BY` uses.

The second shape exists because a Postgres row comparison `(a, b, c) > (x, y, z)`
has one direction for every column, and accounts sort `is_default desc, name asc`.
That predicate is therefore written out by hand in `queries.ts`, next to the
`ORDER BY` it has to agree with. Every other list uses `listCursorPredicate`, which
appends the `id` tiebreaker to the value list for you.

Each endpoint's cursor builder lives beside its query for one reason: a cursor built
from a different tuple than the query sorts on repeats a row and skips another, and
nothing errors. `list-cursor.test.ts` walks each list to the end two rows at a time
and asserts every id appears exactly once, which is the only assertion that catches
that class of bug.

The first version of `listCursorPredicate` dropped the `id` from the right-hand
side, so it emitted three columns against two values. Postgres rejected it with
"unequal number of entries in row expressions" — a 500 on every page after the
first. The accounts list passed throughout, because its predicate is hand-written.
A test of the encoder alone would not have seen it; walking the real list did.

## Shared rate limiter

`lib/utils/rate-limit.ts` is a Postgres table, not a `Map`. One
`INSERT ... ON CONFLICT DO UPDATE ... RETURNING count` decides and increments in the
same statement, so the ceiling is the ceiling across instances and two concurrent
requests cannot both pass on the last unit.

Two things that cost a round of debugging and are worth knowing:

- **postgres.js will not bind a `Date` on the raw `db.execute` path.** `db.execute`
  with a `sql` template skips Drizzle's column-type inference, so the driver gets the
  JS value untouched and throws `ERR_INVALID_ARG_TYPE`. Timestamps go as ISO strings
  with an explicit `::timestamptz`.
- **A global reset in one test file breaks another.** Vitest runs files in parallel
  workers, so `resetRateLimits()` in a `beforeEach` wiped the other suite's counters
  mid-flood. Both limiter suites now namespace their keys and never call the reset.

The SQL suites need `RATE_LIMIT_TEST_DATABASE_URL` and skip without it. Setup:
`docker run -d --name pf-ratelimit-pg -e POSTGRES_PASSWORD=test -e POSTGRES_DB=ratelimit -p 55432:5432 postgres:16-alpine`,
then apply migrations against it. `vitest.config.ts` assigns it to `DATABASE_URL`
before any test file is imported, because `lib/db/index.ts` builds its client at
module scope — assigning it in a `beforeAll` is too late.

## Body cap

Every JSON route reads through `readJsonBody` (`lib/api/body.ts`): 64 KB, counted
while the stream arrives, aborting the read at the cap. `request.json()` parsed
whatever arrived, so the cost of a large body was paid before a handler saw it.
`Content-Length` is checked first but is not trusted on its own — it is a claim, a
chunked request has none, and `request.json()` never checked it.

`/api/voice/transcribe` takes raw audio and has its own 10 MB limit.

## Still not built

- `DELETE /api/families/:id` and ownership transfer. Both need a decision about what
  happens to historical transactions; see PRD §7.
- `GET /api/ai/insights` — proactive insights outside the chat.
- No rate limit on the pre-auth surface beyond login and signup, so token guessing is
  bounded by Supabase's own auth limits rather than ours.
