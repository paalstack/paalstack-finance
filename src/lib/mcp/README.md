# MCP server

An external assistant reads and writes this ledger through the Model Context
Protocol. It runs inside the Next app at `POST /api/mcp`, not as a separate
service: a second process would call our own REST API over the network to reach
functions it could import, forwarding a credential it does not have.

## Connecting

Mint a token:

```bash
pnpm tsx --env-file=.env.local scripts/mcp-token.ts mint \
  --email you@example.com --name "Claude Desktop"
```

Add `--write` if the client should be able to record transactions. Without it the
token is read-only and the write tool is not registered for it at all.

Then point the client at the endpoint with the token as a bearer credential:

```json
{
  "mcpServers": {
    "paalstack-finance": {
      "type": "http",
      "url": "https://paalstack-finance.vercel.app/api/mcp",
      "headers": { "Authorization": "Bearer pfm_..." }
    }
  }
}
```

The plaintext is shown once. It is stored as a SHA-256 hash and cannot be
recovered; losing it means minting another, which is why revoking is cheap.

## Files

| File                       | Holds                                                                      |
| -------------------------- | -------------------------------------------------------------------------- |
| `tokens.ts`                | mint, verify, list, revoke. The rejection rules, unit-tested without a DB. |
| `tools.ts`                 | the six read tools. Schemas plus `execute`, closed over a `userId`.        |
| `write-tools.ts`           | `add_transaction`. Scope check, idempotency, the read-back line.           |
| `auth.ts`                  | bearer header to a verified principal, or a 401.                           |
| `server.ts`                | builds one `McpServer` per request from a verified identity.               |
| `audit.ts`                 | records every write and every failure. Redaction, paging, the record rule. |
| `src/app/api/mcp/route.ts` | the endpoint. Verifies the token, establishes the scope, then delegates.   |

## Three things that are easy to get wrong

**The SDK does not authenticate.** `createMcpHandler` passes `authInfo` through to
the factory and never reads the `Authorization` header. A request that reaches the
transport without going through `authenticateMcpRequest` is unauthenticated. This
was proved during the spike by sending a forged JWT and watching `authInfo` stay
unchanged. `route.test.ts` pins it: a request with no token must never call
`handler.fetch`.

**A write needs a request scope, a read does not.** Read tools take a `userId` and
call Drizzle directly. A write goes through `createTransactionAction` →
`assertAuthWrite` → `requireAuth`, which resolves the caller from the ambient
request scope. The route wraps `handler.fetch` in `runWithRequestScope` with
`verifiedBy: 'mcp-token'`. Without it, `requireAuth` finds no scope, falls through
to the cookie client, and the request either throws or, worse, acts as that user
if a browser cookie is present. There is a route test for this, and it was verified
to fail when the fix is reverted.

**One server per request.** `createMcpHandler` calls the factory once per HTTP
request and never reuses an instance. That is what makes closing over `userId`
safe. A module-level server would leak one caller's identity into another's tool
call, and it would look like a data bug rather than an auth bug.

## Verifying a change

Unit tests cover the rules:

```bash
pnpm exec vitest run src/lib/mcp src/app/api/mcp src/app/api/mcp-tokens
```

Two scripts cover the wire, and both need `pnpm build` first:

```bash
pnpm tsx --env-file=.env.local scripts/verify-mcp.ts        # reads, isolation, revocation
pnpm tsx --env-file=.env.local scripts/verify-mcp-write.ts  # writes, replay, balance
pnpm tsx --env-file=.env.local scripts/verify-mcp-token-api.ts  # token lifecycle, escalation
pnpm tsx --env-file=.env.local scripts/verify-mcp-audit.ts      # what the trail records
```

Each one spawns `next start` on its own port, mints real tokens, drives a real MCP
client, and deletes everything it created. `verify-mcp-write.ts` restores the
seeded account balance to the exact paisa it started at, and finds its rows by
description as well as by id, because a run that throws mid-write never records
the id.

## The audit trail

`last_used_at` answers "when". The audit trail answers who, what, with which
arguments, and what came back, which is the question a user actually asks when
they revoke a token.

Every tool call passes through one wrapper in `server.ts`, so a tool added later
is recorded without anyone remembering to record it. That is the only reason the
coverage claim is true.

| Call                   | Recorded                                  |
| ---------------------- | ----------------------------------------- |
| A write that succeeded | yes, with arguments and the resulting ids |
| A write that failed    | yes, with the error code and message      |
| A read that failed     | yes: a refused read is a scope probe      |
| A read that succeeded  | no                                        |

Successful reads are dropped deliberately. The read ceiling is 300 a minute, and
storing every one would make the table a request log with a retention problem
while adding nothing to either question the trail exists to answer.

Three properties that are tested rather than assumed:

- **No credential reaches the table.** `args` and `result` pass through `redact`,
  which removes by _field name_ (`token`, `password`, `apiKey`, `authorization`,
  ...) rather than by matching a known secret format. A value-shape regex would
  miss the next credential format.
- **A failed audit write cannot fail the call.** `recordMcpCall` swallows its own
  errors and logs them. An audit insert that rolled back a committed transaction
  would turn a working ledger into an outage, and the ledger matters more.
- **The table is append-only for users.** RLS grants `SELECT` own rows and
  nothing else. A user who could delete a row has turned evidence into a
  suggestion.

Reading it:

```bash
GET /api/mcp-audit?limit=25&before=<iso>&mutating=true
```

Session-authenticated, never by a `pfm_` token: a compromised credential that
could read its own trail would learn what the user has already noticed.

The screen is at `/settings/assistant`.

Verifying a change to it needs a real database, because the wrapper, the insert
and the redaction only exist together at runtime:

```bash
DATABASE_URL=postgres://postgres:test@localhost:55433/finance \
  pnpm tsx --env-file=.env.local scripts/verify-mcp-audit.ts
```

31 checks: a successful read leaves no row, a write leaves one with its
arguments, a validation failure leaves one with `VALIDATION_ERROR`, a replay is
recorded as a success, a refused read leaves one, no token plaintext appears
anywhere in the table, and the reader scopes to its own user.

## What is not built

- ~~No audit trail~~ Built: see below. `update_transaction` and `delete_transaction`
  are still unbuilt, and the audit trail was their gate.
- No `update_transaction` or `delete_transaction`. Both are in the PRD and both
  wait on the audit trail, because an unattended delete has no recovery.
- No transfer support. It needs a second account and a read-back naming both
  sides.
- The rate limiter is in-process, so the ceiling is per instance.
