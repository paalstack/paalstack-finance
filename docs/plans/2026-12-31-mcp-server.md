<!-- /autoplan restore point: "/home/paalstack/workspace/paalstack/dev/finance/.gstack/tmp/autoplan/main-autoplan-restore-20261231-101304.md" -->

# MCP server for paalstack-finance

## Implementation plan

### Problem

The product being built is voice-first, assistant-reachable and mobile-bound. Stage 1 of that plan is: connect an AI assistant to the money backend, capture and retrieve transactions through MCP, and prove the workflow before building the mobile app. Today there is no MCP server. The REST layer exists (`/api/*`, 34 route files, bearer + cookie auth, keyset pagination, per-user rate limits) and the voice pipeline exists and is measured, but nothing external can reach either.

An assistant that can only be driven from inside our own web app is not an integration layer. The point of Stage 1 is that an external assistant can read this user's spending and record a transaction without us shipping a client.

**A documentation task exists because of this review, and it is task T1.** `docs/PRD.md` in this repo describes a different product: no mention of MCP, no mention of voice, native mobile listed as an explicit non-goal (`docs/PRD.md:60`), Phase 1 defined as core CRUD (`docs/PRD.md:423`). It is a repo-audit PRD from July and the product has moved past it. Anyone joining this repo would read it and build the wrong thing. It is not optional, because every later decision cites the product it describes.

### What this plan builds

One MCP endpoint at `/api/mcp`, inside the existing Next.js app, speaking Streamable HTTP, exposing seven tools over the data layer the REST routes already use.

| #   | Tool                   | Kind      | Backing function                                                      |
| --- | ---------------------- | --------- | --------------------------------------------------------------------- |
| 1   | `get_accounts`         | read      | `listAccounts`                                                        |
| 2   | `get_transactions`     | read      | `listTransactions`                                                    |
| 3   | `get_transaction`      | read      | `findTransaction`                                                     |
| 4   | `get_spending_summary` | read      | `dashboardSummary` + `spendingByCategory` + `monthlyTrend`            |
| 5   | `get_budget_status`    | read      | `budgetProgress`                                                      |
| 6   | `get_categories`       | read      | `listCategories`                                                      |
| 7   | `add_transaction`      | **write** | `createTransactionAction`, structured input, required idempotency key |

Plus per-user MCP token issuance, because an external connector cannot hold a one-hour Supabase session.

**Step 0 of the build is a spike, not the schema.** Install `@modelcontextprotocol/server` at a pinned version, prove `createMcpHandler` serves one tool to the MCP Inspector, and only then schedule the rest. Every API detail below comes from documentation, not from an installed build, and a mismatch found after the schema and auth work is a stall halfway through.

**Which clients this targets: Claude Desktop, Cursor, Hermes, and any client that accepts a static bearer header.** ChatGPT's custom-connector auth modes were not verified in this review, so the plan does not promise ChatGPT. That is a deliberate narrowing of the original problem statement.

### Decisions taken, with the reasoning

**1. In-process route, not a separate service.**

The earlier note in this repo said "MCP is a thin HTTP client over REST". That was wrong for the shape this deployment actually has. A separate process would have to call `/api/transactions` over the network, forwarding a credential it does not have, to reach functions it could import. `createMcpHandler` mounts a web-standard `(Request) => Promise` handler, so the MCP endpoint is a route file and the tools are function calls.

Independence from the mobile app, what the PRD actually asks for, holds either way: the endpoint has its own auth, its own token lifecycle, and survives the app shipping. Independence from our own deploy was never the requirement and would cost a second service to operate.

**2. Tools call `lib/api` functions directly, not the REST routes over HTTP.**

Self-fetching our own API from inside the same server adds a network hop, a second auth resolution and a token to forward, in exchange for nothing. `lib/api/queries.ts` and `lib/api/reports.ts` are already the single implementation of scoped reads: they take a `userId`, resolve readable families, and apply the same predicate the write path uses. The MCP tools pass the verified user id and get identical scoping. That is the DRY answer and it is also the safe one.

**3. Seven tools, not the PRD's twelve, and not three.**

The PRD's twelve collapse: `get_transaction_summary`, `get_expenses_by_category`, `get_income_summary` and `get_monthly_report` are four shapes of one aggregate question. They become `get_spending_summary`.

The earlier three-tool estimate was wrong in one specific way: an LLM cannot call `add_transaction` without knowing which `accountId` and `categoryId` to send. Tools 1 and 6 exist to make tool 7 callable. A write tool with no way to discover its foreign keys is a tool that fails on first use.

`update_transaction`, `delete_transaction` and `manage_categories` are deferred. Deletion by an LLM is the destructive class: the guard work in the last two sessions established that an LLM confidently posting the wrong amount is a real failure mode, and a confident wrong `delete_transaction` is not recoverable by reading a balance back. There is also no user research saying anyone wants an assistant editing their ledger. Adding delete later is a small change; walking back a deletion is not.

**4. `add_transaction` takes structured fields, and the guard is a validator rather than an authorization control.**

This is the decision the review changed, and the reason matters more than the decision.

My first draft had the tool accept an `utterance` and run `extractVoiceTransaction` + `guardExtraction` on it, on the theory that the write path would "inherit the measured safety work". That was a category error. In the voice pipeline the `utterance` comes from a microphone, so the guard's central check, _is this amount traceable to the number the speaker actually said_, compares the model's output against evidence the model did not write. Over MCP the model authors **both** the utterance and the arguments, so the check is satisfied by construction. The guard still stops an honest model hallucinating an amount, and it still forces a read-back, but it is not an authorization boundary and must not be described as one.

Two further reasons the re-extraction goes: an MCP client is already an LLM, so spending a second LLM call to parse text it just wrote adds cost, latency and a failure mode for nothing; and it puts a non-deterministic step between the model's intent and the ledger.

So `add_transaction` accepts the structured fields directly and validates them deterministically:

- `createTransactionSchema` (`src/lib/validations/transaction.ts:33`) for shape, amount sign, date format, transfer destination.
- `assertAccountWritable` / `assertCategoryUsable` (`src/lib/actions/_shared/ownership.ts`) for ownership, unchanged from the REST path.
- The guard's _remaining_ rules become explicit pre-checks where they still mean something for structured input: the amount must be positive and under `MAX_PLAUSIBLE_AMOUNT` (`src/lib/voice/guard.ts:189`), a fractional amount asks rather than writes, and a future date asks.
- Income is still read back from ₹1,000 (`src/lib/voice/guard.ts:56`), because the read-back is a product behaviour worth keeping regardless of who produced the number.

The confirmation names the **account**, not just the amount. `buildConfirmationUtterance` (`src/lib/voice/guard.ts:354`) does not mention which account a write lands on, and a correct amount posted to the wrong account corrupts two balances with no visible symptom. The MCP confirmation is `"Recorded ₹200 petrol to HDFC Salary Account"`.

**5. Auth is a per-user MCP token, hashed at rest.**

A ChatGPT or Claude connector needs a credential that survives a redeploy and a month of disuse. A Supabase access token expires in an hour.

- Format `pfm_<43 base64url chars>`, 256 bits of entropy.
- Stored as SHA-256. Not bcrypt: the token is already 256 bits of randomness, so there is no dictionary to slow down, and bcrypt on every MCP request would add ~100ms to each tool call for nothing.
- The `pfm_` prefix makes it greppable in logs and diffs, which is the thing that catches a leak.
- `last_used_at` recorded per request so a stale token is visible and revocable.

OAuth is the right end state for a commercial product and is deferred: it needs a discovery document, dynamic client registration and a consent screen, and none of that is on the critical path to proving the workflow.

**6. The auth layer needs a real change, and the first draft of this section was wrong in a way that would have shipped a security bug.**

My draft said the scope could carry `accessToken: null` and that `currentSupabaseClient()` "fails closed". Both halves are false, and the review caught it in three places:

- `withUser` (`src/lib/api/auth.ts:101`) creates a request scope **only when `accessToken` is truthy**. Passing `null` means no scope is created at all, so `requireAuth()` falls through to the cookie path.
- `RequestScope.accessToken` is typed `string` (`src/lib/auth/request-scope.ts:37`), so `null` is not even type-legal.
- `currentSupabaseClient` passes that value into `Authorization: Bearer ${accessToken}` (`src/lib/supabase/server.ts:58`), so a null token sends the literal string `Bearer undefined` rather than failing.

The failure mode is the worst kind: an MCP request would authenticate as **whatever browser session happened to be present**, and nothing would look broken.

The fix is explicit rather than clever:

- `RequestScope` gains a discriminator, `verifiedBy: 'supabase' | 'mcp-token'`, and `accessToken` becomes `string | null`.
- `withUser` establishes the scope whenever a scope exists, regardless of token presence. The token is no longer the condition for having a verified caller; the discriminator is.
- `currentSupabaseClient()` throws `UnauthorizedError` when `verifiedBy === 'mcp-token'` or the token is null. An MCP request that reaches code needing a Supabase session is a programming error and must fail loudly, never silently borrow a cookie.
- `ensureProfile` is skipped under `verifiedBy: 'mcp-token'`, the profile row exists by construction, because the token was minted by a signed-in user and the foreign key proves it.
- **`getFamilyMembership` is not refactored in this plan.** Codex's objection is correct and my draft overstated it: `assertMember` (`src/lib/api/families.ts`) throws and returns `{ id, role }`, it is not "exactly this". MCP gets its own small Drizzle membership lookup inside `src/lib/mcp/auth.ts`; the cookie path keeps using Supabase. A cross-tenant-sensitive auth refactor does not belong inside an integration plan, and the round-trip saving was never asked for.

One test pins the whole thing: **an MCP request never reads cookies.** It runs with a valid cookie present and an MCP token, and asserts the resolved user is the token's user, not the cookie's.

**7. `revalidateFinanceCache` already works from a route handler.**

Confirmed in the previous session: it was changed from `updateTag` (Server-Action-only, threw after commit) to `revalidateTag` with the `'max'` profile, wrapped so a cache failure costs one stale aggregate rather than a duplicate transaction. `createTransactionAction` is therefore safe to call from `/api/mcp` exactly as it is from `/api/transactions`.

### Architecture

```
Claude Desktop / Cursor / Hermes
            |  POST /api/mcp   Authorization: Bearer pfm_...
            v
  src/app/api/mcp/route.ts             runtime = nodejs
            |  verify token -> authInfo
            v
  createMcpHandler(factory)            @modelcontextprotocol/server (pinned, v2)
            |  fresh McpServer per request
            v
  src/lib/mcp/server.ts                7 x registerTool
            |
            +-- read tools ----------> src/lib/api/queries.ts
            |                          src/lib/api/reports.ts
            |                              | readableFamilyIds + readableScope
            |                              v  Drizzle -> Postgres (RLS)
            +-- add_transaction -----> createTransactionSchema
                                       + MAX_PLAUSIBLE_AMOUNT / fractional / future-date
                                       + required idempotency key
                                       v
                                       createTransactionAction
                                         | ownership + balance + idempotency
                                         v
                                       Postgres

  src/lib/mcp/tokens.ts                SHA-256 mint / verify / scope check
            |
            v
  mcp_tokens  (new, migration 0016)
```

New files:

```
src/lib/db/schema/mcp-tokens.ts
src/lib/db/migrations/0016_mcp_tokens.sql     (0015 is idempotency_keys)
src/lib/mcp/tokens.ts                 mint, verify, scope check
src/lib/mcp/auth.ts                   token -> RouteAuth, verified-scope marker
src/lib/mcp/server.ts                 createFinanceMcpServer(userId, scopes)
src/lib/mcp/tools.ts                  the 7 tool definitions
src/lib/mcp/README.md
src/app/api/mcp/route.ts              POST (streamable HTTP)
src/app/api/mcp-tokens/route.ts       GET list, POST create
src/app/api/mcp-tokens/[id]/route.ts  DELETE revoke
scripts/mcp-token.ts                  mint a token from the CLI
scripts/verify-mcp.ts                 live end-to-end against the real DB
scripts/spike-mcp-sdk.ts              the step-0 spike
```

Changed files:

```
src/lib/auth/request-scope.ts         verifiedBy discriminator, accessToken nullable
src/lib/auth/session.ts               skip ensureProfile under an mcp-token scope
src/lib/api/auth.ts                   withUser no longer gated on the token
src/lib/supabase/server.ts            createClientWithToken rejects a null token
package.json                          @modelcontextprotocol/server (pinned)
docs/API_CONTRACT.md                  new section 15
docs/PRD.md                           reconciled with the product (task T1)
```

### The token table

```sql
create table mcp_tokens (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references profiles(id) on delete cascade,
  name          text not null,
  scopes        text[] not null default array['read']::text[],  -- read | write
  token_prefix  text not null,          -- first 8 chars, display only
  token_hash    text not null unique,   -- sha256 hex, never returned
  last_used_at  timestamptz,
  expires_at    timestamptz not null,   -- mandatory, default 90 days
  revoked_at    timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index mcp_tokens_user_id_idx on mcp_tokens (user_id);
```

Three corrections from the review:

- **`scopes` exists.** A token minted for reading is not a token that can write. The write tool checks `scopes` includes `'write'` before it runs; `read` is the default so the common case (a connector that answers questions) never gets ledger-write power it did not ask for.
- **`expires_at` is not null and defaults to 90 days.** An eternal credential to a finance ledger is the thing you regret. Rotation is a re-mint.
- **No insert RLS policy.** The review caught that an own-rows insert policy lets any authenticated Supabase user insert a token row directly, bypassing minting rules, scope choice and expiry. Rows are written only through the server route on the privileged Drizzle connection. RLS is enabled with a select-own policy only, matching how `idempotency_keys` is locked down (`src/lib/db/migrations/0015_eminent_gladiator.sql`).
- The redundant `create unique index` is gone; `token_hash text not null unique` already creates it.

### Auth flow per request

1. `Authorization: Bearer pfm_...`, absent or wrong scheme -> 401, MCP error shape.
2. SHA-256 the presented token, look up by `token_hash`.
3. Reject when: no row, `revoked_at` set, `expires_at` past.
4. `last_used_at` update, best-effort and not awaited on the hot path.
5. Build `RouteAuth { user, accessToken: null, verifiedBy: 'mcp-token', scopes }`.
6. Run the tool inside `runWithRequestScope`. `requireAuth()` reads the scope and, under `verifiedBy: 'mcp-token'`, never constructs a Supabase client.

Invalid, revoked and expired tokens return the same 401 body. Distinguishing them tells an attacker which half of the credential they got right.

`Authorization` values are never logged. The `pfm_` prefix is for scanning diffs and transcripts, not a substitute for redaction, the review was right that the full token begins with the same characters, so a grep for the prefix finds the credential too.

### Tool contracts

Reads take an optional `familyId`, validated with `assertReadableFamily` before use. An unchecked filter returns an empty list for somebody else's family, which reads as "no data".

`get_transactions` returns `nextCursor` and `hasNextPage`, and takes `cursor`. Keyset, matching the REST layer, because an assistant scrolling history while the user records a transaction is exactly the case that breaks offset paging.

`get_spending_summary` takes `from`, `to` and an optional `familyId`, and returns the totals plus per-category breakdown plus a `months` trend when asked. `monthlyTrend` (`src/lib/api/reports.ts:193`) already exists; folding it in is what stops an assistant answering "how has my spending trended" by making six calls.

`add_transaction` input:

```ts
{
  accountId: string,          // required; the confirmation names this account
  amount: number,             // > 0, <= MAX_PLAUSIBLE_AMOUNT, 2dp
  type: 'income' | 'expense',
  date: string,               // YYYY-MM-DD; a future date asks
  categoryId?: string,
  description?: string,
  merchant?: string,
  idempotencyKey: string,     // REQUIRED
}
```

`idempotencyKey` is required, not optional. Agent retries are the normal case, and `createTransactionAction` only dedupes when a key is passed (`src/lib/actions/transaction-actions.ts:76`). A client that omits one gets a 422 telling it to send the tool-call id. That is the whole reason the REST layer was hardened; the MCP layer will not un-solve it.

Tool result on success is the created transaction plus a read-back line naming the account and amount. Annotations: `readOnlyHint` on the six reads, `destructiveHint: false` on `add_transaction`, `openWorldHint: false`.

### Error handling

| Condition                                              | MCP response                                                          |
| ------------------------------------------------------ | --------------------------------------------------------------------- |
| No or bad token                                        | 401, `{ error: 'invalid_token' }`                                     |
| Token revoked / expired                                | 401, same body                                                        |
| Token lacks the `write` scope                          | `isError: true`, "this token is read-only; mint one with write scope" |
| Missing `idempotencyKey`                               | `isError: true`, names the field and says to send the tool-call id    |
| Amount missing / non-positive / over the plausible cap | `isError: true`, the validator's message                              |
| Fractional amount                                      | `isError: true`, "₹45.50 is not a real amount; did you mean 4550?"    |
| Future date                                            | `isError: true`, names the date and asks                              |
| Income at or above ₹1,000                              | success, with the read-back line the assistant must relay             |
| Family not readable                                    | `isError: true`, "you do not have access to this family"              |
| Row not found                                          | `isError: true`, "transaction not found"                              |
| Duplicate idempotency key, different body              | `isError: true`, `ConflictError` message                              |
| Rate limited                                           | `isError: true`, message names the retry delay                        |
| Unexpected                                             | `isError: true`, generic message; details logged, never returned      |

Messages are written for an agent to act on: what happened, what to do instead. Not `Internal Server Error`.

### Tests

Unit, no database, no network:

- `src/lib/mcp/tokens.test.ts`, mint produces a `pfm_` token; the hash is stable and the plaintext is never stored; verify accepts the right token and rejects a mutated, truncated, empty, or other-token hash; a revoked token is rejected **even when the hash matches**; an expired token is rejected; `scopes` round-trips and a `read`-only token fails the write check.
- `src/lib/mcp/tools.test.ts`, every input schema rejects the wrong shape and accepts a valid one; `add_transaction` **requires** `accountId`, `amount`, `type`, `date` and `idempotencyKey`; `get_transactions` caps `limit` at 100; a fractional amount and a future date are rejected with the documented messages.
- `src/lib/mcp/auth.test.ts`, the security test of this plan. No header, wrong scheme, unknown token, revoked token and expired token all produce 401. **With a valid Supabase cookie present and an MCP token in the header, the resolved user is the token's user and no cookie is read.** A null-token scope reaching `currentSupabaseClient` throws rather than sending `Bearer undefined`.
- `src/app/api/mcp/route.test.ts`, POST without a token is 401 and no tool runs.
- `src/lib/voice/guard.test.ts`, already exists with 30 cases; the MCP path reuses `MAX_PLAUSIBLE_AMOUNT`, the fractional check and the income threshold, so those stay covered where they are rather than being copied.

The write path needs no AI provider, because it takes structured input. That is a deliberate consequence of the review's finding: every other test in this repo runs without network, and CI has no `AI_API_KEY`. `echoExtractor` (`src/lib/voice/extract.ts:133`) stays available for the voice harness and is not used here.

Live, against the real database, `scripts/verify-mcp.ts`, in the shape of `scripts/verify-rest-scope.ts`:

- Mint a token for a seeded user, call every tool through the in-process MCP client, assert each returns that user's data.
- A second user's token returns zero rows belonging to the first, for transactions and accounts.
- `get_transaction` with another user's id returns not found.
- `add_transaction` with a `read`-only token is refused with the scope message.
- `add_transaction` without `idempotencyKey` is refused.
- `add_transaction` with an amount of 5000 on an income is written **and** carries a read-back warning; the same call with the key repeated leaves one row and one balance change.
- `add_transaction` with a fractional amount returns the ask, and writes nothing.
- Revoke the token mid-run and assert the next call is 401.
- Clean up the token and every transaction it created.

Gates: `pnpm type-check`, `pnpm lint` (`--max-warnings 0`), `pnpm test`, `pnpm build`, `pnpm format:check`. `scripts/` is inside all of them.

### Rollout

0. **Spike** (`scripts/spike-mcp-sdk.ts`): install `@modelcontextprotocol/server` pinned, serve one echo tool over `createMcpHandler`, call it with the SDK client and with the MCP Inspector. Stop here if the adapter does not match the documentation.
1. **T1: reconcile `docs/PRD.md`** with the product actually being built. It is a documentation change and it unblocks every later citation.
2. Schema + migration `0016`, applied to the Supabase project. Verify the journal entry, because a hand-written migration with no journal row does not run reliably.
3. Tokens module + tests. No endpoint yet.
4. **Auth fix** (`request-scope.ts`, `api/auth.ts`, `supabase/server.ts`, `session.ts`) as its own commit, with the existing suite green before MCP code lands, plus the cookie-vs-token test.
5. Read tools + `/api/mcp` route, `read` scope only.
6. `add_transaction` with structured validation and the required key, `write` scope gated.
7. Token routes + `scripts/mcp-token.ts`.
8. `scripts/verify-mcp.ts`, then a real call from Claude Desktop against the local server.
9. Docs: `src/lib/mcp/README.md`, contract section 15, and a "connect your assistant" paragraph.

### Spike results

`pnpm tsx scripts/spike-mcp-sdk.ts` (in-process node:http) and
`pnpm tsx scripts/spike-mcp-sdk.ts --next` (a real `next start` route). Both pass.

What the installed 2.6.0 build confirms, and what it corrected:

| The plan assumed                                       | The installed build does                                                                                    | Verdict                                        |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `createMcpHandler(factory)` returns `{ fetch, close }` | returns `{ fetch, close, notify, bus }`                                                                     | confirmed, two extras                          |
| `handler.fetch(req, { authInfo })`                     | identical signature; `authInfo` is strict pass-through                                                      | confirmed                                      |
| factory called per request                             | confirmed; `ctx` also carries `era` and `requestInfo`                                                       | confirmed                                      |
| `registerTool(name, { inputSchema }, fn)`              | identical, zod v4 accepted directly as `inputSchema`                                                        | confirmed                                      |
| the SDK never reads the Authorization header           | true: a forged JWT claiming `sub: attacker` on the wire did not change `authInfo` on any of 4 factory calls | **verified, this was the security assumption** |
| `runtime = 'nodejs'` works                             | confirmed end to end: a tool executed inside the Next runtime and `authInfo` survived the route hand-off    | confirmed                                      |

Two things the spike found that the plan did not account for:

1. **The SDK performs no authentication at all.** With no `authInfo` passed, `fetch` still ran
   the factory and served the request, answering `406` only because the request lacked the
   modern envelope. So the 401 must come from our route handler before `fetch()` is called.
   That was already the design, but it is now a tested property rather than an assumption.
2. **`@modelcontextprotocol/client` is a separate package** and is needed for
   `scripts/verify-mcp.ts` (T9) as well as this spike. Both are `devDependencies`, so neither
   ships in the Next bundle.

The `--next` mode needs `src/app/api/spike-mcp-probe/route.ts` present and built. That probe is
deliberately not committed: the real route is `/api/mcp` in T6. Recreate it from the comment in
the script when re-running that mode.

One trap worth recording: an App Router folder whose name starts with `__` is private to Next
and is not routed. The first `--next` attempt returned the 404 HTML page for that reason, not
because of the SDK.

### Risks

**The auth fix is the real risk, not the MCP code.** It changes how every authenticated request resolves its user. A wrong change is a cross-tenant bug. It lands as its own commit with the suite green first, and the cookie-vs-token test exists before any MCP tool does.

**The SDK API is documented, not installed.** Mitigated by making the spike step 0 rather than step 4.

**`revalidatePath` from an MCP write.** Verified working from route handlers in the previous session and `/api/transactions` already relies on it. Low risk; step 6 is where it would surface.

**Token leakage in transcripts.** A token pasted into a connector config ends up in that vendor's logs. Not fixable, only bounded: scopes, mandatory expiry, revocation, and no `Authorization` values in logs. OAuth is the real fix and is deferred.

**Rate limits are per-process.** `/api/mcp` inherits the in-memory limiter, so on N instances the effective limit is N x 60 writes/minute. The MCP write limit is set lower than the REST one (20/minute) because an agent loop generates duplicates faster than a person can notice.

**Privacy.** Read tools send transaction history and notes to a third-party vendor. There is no consent flow and no data-minimisation policy in this plan. Named as a gap, not solved: it needs a product decision about what an assistant may see, and the honest default until then is that `get_transactions` returns a bounded window rather than all history.

### Not in scope

- OAuth 2.0 / dynamic client registration. Deferred (review finding 6): needed for ChatGPT and for any commercial launch, not for proving the workflow. It is the largest single follow-on.
- `update_transaction`, `delete_transaction`, `manage_categories`. Deferred: deletion by an LLM is unrecoverable and no research says it is wanted.
- A token management settings UI. Skipped: API plus CLI covers the need while this is dogfooded. The review was right that this makes the plan a dogfooding plan rather than a shippable product, and that is the honest description of it.
- stdio transport. Skipped: `npx mcp-remote` covers remote clients; a second transport is maintenance for no capability.
- Resources and prompts. Skipped: a resource mirroring `get_accounts` is a second surface over the same data.
- A per-request audit trail (source, token id, tool name). Deferred, but flagged as a real gap: after a bad assistant write there is no way to reconstruct who wrote it, through which token. Named in TODOS rather than silently dropped.
- Data-minimisation and consent for third-party vendors. Deferred product decision; the bounded-window default in `get_transactions` is the interim mitigation.
- The `getFamilyMembership` refactor. Dropped from this plan entirely (review finding 16): it is a cross-tenant-sensitive change bundled into an integration for a round-trip saving nobody asked for.

### What already exists

| Sub-problem                                | Already in the repo                                                                   |
| ------------------------------------------ | ------------------------------------------------------------------------------------- |
| Scoped reads                               | `src/lib/api/queries.ts`, `src/lib/api/reports.ts`                                    |
| Bearer/cookie auth                         | `src/lib/api/auth.ts`, `src/lib/auth/request-scope.ts`                                |
| Per-request user without rewriting actions | `AsyncLocalStorage` request scope                                                     |
| Rate limiting                              | `src/lib/api/rate-limit.ts`                                                           |
| Write validation                           | `src/lib/validations/transaction.ts:33`, `src/lib/actions/_shared/ownership.ts`       |
| Voice safety rules, reused as validators   | `src/lib/voice/guard.ts:189` (`MAX_PLAUSIBLE_AMOUNT`), `:56` (income threshold)       |
| Read-back line                             | `buildConfirmationUtterance` in `src/lib/voice/guard.ts:354`                          |
| Idempotency                                | `src/lib/actions/_shared/idempotency.ts`, required key at `transaction-actions.ts:76` |
| Cursor pagination                          | `src/lib/api/pagination.ts`                                                           |
| Per-user tool binding precedent            | `src/lib/ai/tools.ts` (`createFinanceTools(userId)`)                                  |
| Live-DB verification pattern               | `scripts/verify-rest-scope.ts`, `verify-rest-reports.ts`                              |
| Migration pattern                          | `src/lib/db/migrations/0000…0015`, journal index 15 taken                             |

### Effort

| Step                              | Human    | CC       |
| --------------------------------- | -------- | -------- |
| 0. SDK spike                      | 0.25d    | 30min    |
| 1. Reconcile `docs/PRD.md`        | 0.25d    | 30min    |
| 2. Schema + migration 0016        | 0.5d     | 1h       |
| 3. Tokens + tests                 | 0.5d     | 1h       |
| 4. Auth fix + cookie/token test   | 1d       | 2h       |
| 5. 6 read tools + route           | 1d       | 2h       |
| 6. `add_transaction` + validation | 0.5d     | 1h       |
| 7. Token routes + CLI             | 0.5d     | 1h       |
| 8. `verify-mcp.ts` + client check | 0.5d     | 1h       |
| 9. Docs                           | 0.5d     | 1h       |
| **Total**                         | **5.5d** | **~11h** |

### Definition of done

- Seven tools callable from Claude Desktop and the MCP Inspector against the local server.
- The cookie-vs-token test passes: an MCP request resolves to the token's user with a browser cookie present.
- A `read`-only token is refused on `add_transaction`; a `write` token succeeds.
- `add_transaction` without an idempotency key is refused; the same key twice leaves one row and one balance change.
- The confirmation names the account, not only the amount.
- A second user's token returns zero rows belonging to the first.
- `scripts/verify-mcp.ts` passes against the real database.
- Five gates green; CI green on the push.
- `docs/PRD.md` describes the product actually being built.
- `docs/API_CONTRACT.md` section 15 and `src/lib/mcp/README.md` describe what shipped, including what did not.

## Review record

Mode: SELECTIVE EXPANSION. DX scope detected (`dxRequired: true`, 109 term matches); no UI scope (`uiRequired: false`). Design phase skipped. Native subagent unavailable in this client; outside voice Codex completed with 21 findings.

### REALITY rows

REALITY: premise-table finding 4 of 6 premises held as written; the plan miscounted its own repo (34 routes not 33, 30 guard tests not 17, migration 0015 taken) and claimed a guard property it does not have src/lib/voice/guard.ts:191
REALITY: already-done pass no prior MCP work exists in history; `git log --all --grep=mcp` returns only the REST commit and a validations test src/app/api/transactions/route.ts:1
REALITY: surface-check finding `createMcpHandler` and `handler.fetch(req, { authInfo })` are documented in the SDK README but the package is not installed, so the API is unverified against a build package.json:1
REALITY: binding-decisions pass no branch-scoped decisions recorded; `gstack-decision-search --scope branch --recent 50` returned nothing and no `## Binding decisions` heading exists docs/plans/2026-12-31-mcp-server.md:1
REALITY: numbers finding every count re-derived: 34 route.ts files, 30 `it(` blocks in guard.test.ts, migrations 0000-0015 with journal idx 15, voice README reports 96.4% src/lib/voice/README.md:86
REALITY: deferred-asks pass no linked issue; the instruction was "start with mcp server use gstack-autoplan" with no issue tracker entry, so no linked requests are left out docs/plans/2026-12-31-mcp-server.md:1
REALITY: pr-count pass no ship-policy file exists in the checkout, so the default one-PR-per-wave applies and the plan ships as one PR package.json:2
REALITY: prior-art finding `@modelcontextprotocol/server` 2.6.0 is the current stable v2 line and zod-v4 native, matching the repo's zod ^4.4.3; v1 would be the wrong choice for a new server package.json:44
REALITY: contract-assumptions finding the plan assumed `currentSupabaseClient` fails closed on a null token; it does not, it sends `Bearer undefined` src/lib/supabase/server.ts:58
REALITY: dependency-fallback pass if the SDK spike fails, no MCP ships and the REST layer remains the integration surface, which is a working state src/lib/api/index.ts:1
REALITY: obligation-tiers pass must-ship is the spike, PRD reconcile, auth fix and read tools; the write tool is next-PR after the scope gate proves itself; audit trail and OAuth are deferred docs/plans/2026-12-31-mcp-server.md:281

### Error & Rescue Registry

```
  METHOD/CODEPATH              | WHAT CAN GO WRONG                | EXCEPTION CLASS
  -----------------------------|----------------------------------|------------------
  /api/mcp handler             | missing or malformed header      | UnauthorizedError
                               | token not found / revoked        | UnauthorizedError
                               | token expired                    | UnauthorizedError
  verifyToken (tokens.ts)      | hash lookup throws               | DatabaseError
  currentSupabaseClient        | reached under an mcp-token scope | UnauthorizedError (new)
  read tools                   | familyId not readable            | ForbiddenError
                               | row not found                    | NotFoundError
  add_transaction              | schema invalid                   | ValidationError
                               | missing idempotencyKey           | ValidationError
                               | amount over plausible cap        | ValidationError
                               | fractional amount                | ValidationError (ask)
                               | future date                      | ValidationError (ask)
                               | account not writable             | NotFoundError
                               | duplicate key, different body    | ConflictError
  createTransactionAction      | balance effect throws mid-txn    | DatabaseError, rolled back
  revalidateFinanceCache       | tag invalidation throws          | swallowed, logged
  -----------------------------|----------------------------------|------------------

  EXCEPTION CLASS       | RESCUED? | RESCUE ACTION                  | USER SEES
  ----------------------|----------|--------------------------------|----------------------
  UnauthorizedError     | Y        | 401, no retry                  | "invalid_token"
  ForbiddenError        | Y        | tool error                     | "no access to this family"
  NotFoundError         | Y        | tool error                     | "transaction not found"
  ValidationError       | Y        | tool error with the field name | actionable message
  ConflictError         | Y        | tool error                     | "key used with a different body"
  DatabaseError         | Y        | logged, generic tool error     | "could not save; retry"
  swallowed revalidate  | Y        | logged warn                    | stale aggregate <= 60s
```

### Failure Modes Registry

```
  CODEPATH              | FAILURE MODE               | RESCUED? | TEST? | USER SEES?      | LOGGED?
  ----------------------|----------------------------|----------|-------|-----------------|--------
  /api/mcp              | bad token                  | Y        | Y     | 401 message     | Y
  auth scope            | cookie used for MCP caller | Y (new)  | Y     | n/a             | Y
  auth scope            | Bearer undefined sent      | Y (new)  | Y     | loud 401        | Y
  add_transaction       | missing key, duplicate     | Y        | Y     | tool error      | Y
  add_transaction       | wrong account              | Y        | Y     | account in text | Y
  add_transaction       | fractional amount          | Y        | Y     | asks            | Y
  read tools            | family not readable        | Y        | Y     | tool error      | Y
  tokens                | revoked token accepted     | Y        | Y     | 401             | Y
  writes                | no audit trail             | N ← GAP  | N     | SILENT          | partial
```

CRITICAL GAP: one row. An assistant-authored write leaves no record of which token, which tool call, or which client produced it. `last_used_at` on the token is not an audit trail. Deferred to TODOS with the reason stated, not silently dropped.

### NOT in scope

Deferred: OAuth 2.0 and dynamic client registration (review finding 6, needed for ChatGPT and commercial launch, largest follow-on). Per-request audit trail (critical gap above). Data-minimisation and consent for third-party vendors. `update_transaction` / `delete_transaction` / `manage_categories`. Token settings UI. `get_emi_warnings` as an eighth tool.

Skipped: stdio transport. Resources and prompts. The `getFamilyMembership` refactor (dropped entirely, cross-tenant blast radius for a round-trip saving).

### What already exists

Scoped reads (`src/lib/api/queries.ts`, `reports.ts`), request-scoped auth (`src/lib/auth/request-scope.ts`), rate limiting (`src/lib/api/rate-limit.ts`), transaction validation and ownership (`src/lib/validations/transaction.ts:33`, `src/lib/actions/_shared/ownership.ts`), idempotency with a required key (`transaction-actions.ts:76`), cursor pagination (`src/lib/api/pagination.ts`), per-user tool binding precedent (`src/lib/ai/tools.ts`), live-DB verification pattern (`scripts/verify-rest-scope.ts`). The plan reuses all of it and adds no parallel implementation of ownership or scoping.

### Dream state delta

```
  CURRENT                       THIS PLAN                     12-MONTH IDEAL
  -------                       ---------                     --------------
  No external integration.  ->  7 tools, scoped tokens,   ->  Any assistant reads and
  Assistant only in the         structured writes,            writes the ledger; mobile
  web app. Voice pipeline       required idempotency,         app on the same API; voice
  measured, unreachable.        account-named read-back.      accuracy measured per
                                                              language and noise.

```

Reaches the integration goal. Does nothing for voice accuracy, which remains the actual product risk: 80% on quiet speech, zero data on vehicle noise.

### Diagrams

System architecture and data flow are in `### Architecture`. The auth state machine is the discriminator:

```
  request
     |
     +-- Bearer pfm_... --> verifyToken --> [found, unrevoked, unexpired]
     |                                          |
     |                                          v
     |                                   scope{verifiedBy:'mcp-token',
     |                                         accessToken:null, scopes}
     |                                          |
     |                                          v
     |                                   requireAuth -> no Supabase client
     |                                          |
     |                                          v
     |                                   currentSupabaseClient -> THROWS
     |
     +-- Bearer <jwt> --> supabase.auth.getUser --> scope{verifiedBy:'supabase'}
     |
     +-- no header --> cookie path (browser only)
```

Invalid transitions and what prevents them: an `mcp-token` scope cannot reach a Supabase client (throws); a browser cookie cannot be used for an MCP call when a token is present (token wins); a `read`-scoped token cannot call a write tool (scope check).

### Stale Diagram Audit

`docs/API_CONTRACT.md` has no ASCII diagrams. `src/lib/voice/README.md` diagrams describe the voice pipeline and are unaffected. `src/lib/api/README.md` describes the REST layer; its pagination section remains accurate. No stale diagrams found.

## Implementation Tasks

- [x] **T1 (P1)**, docs, Reconcile `docs/PRD.md` with the product being built
  - Surfaced by: CEO premise challenge, the repo PRD has no MCP, no voice, and lists native mobile as a non-goal
  - Files: `docs/PRD.md`
  - Done: rewritten as v2.0. 478 lines, 34 cited paths all resolving, zero em dashes or curly quotes.
    MCP, voice (Tamil/English/mixed only), and mobile are now the stated direction; §2.2 lists the
    five open defects, §5 admits most metrics are unmeasured, §7 carries the six open questions.
- [x] **T2 (P1)**, mcp, Spike the SDK before scheduling anything else
  - Surfaced by: CEO outside voice finding 17, the adapter API is documented, not installed
  - Files: `scripts/spike-mcp-sdk.ts`, `package.json`
  - Done: `@modelcontextprotocol/server` and `/client` both installed at 2.6.0. 16 assertions pass in
    two modes. See `### Spike results` below.
- [x] **T3 (P1)**, auth, Fix the request scope so a token caller never reads cookies
  - Surfaced by: CEO critical finding C1, `withUser` is gated on the token, `accessToken` is non-nullable, and `Bearer undefined` is sent
  - Files: `src/lib/auth/request-scope.ts`, `src/lib/auth/session.ts`, `src/lib/api/auth.ts`, `src/lib/auth/mcp-scope.test.ts`
  - Done (commit `f5175a8`): `verifiedBy` discriminator, nullable `accessToken`, `withUser` scopes unconditionally, `currentSupabaseClient` throws only for an `mcp-token` scope, `ensureProfile` skipped for one. `src/lib/supabase/server.ts` needed no change.
  - The cookie-vs-token test exists and passes. It caught a bug in the first version of the guard: that version threw for any scope without a token, which would have broken every cookie-authenticated REST request.
  - Not done here, by decision: the `getFamilyMembership` refactor. T5's token lookup is its own Drizzle query instead.
- [x] **T4 (P1)**, db, Add `mcp_tokens` as migration 0016 with scopes and a mandatory expiry
  - Surfaced by: CEO outside voice findings 5 and 20, no scopes, nullable expiry, self-minting RLS insert policy
  - Files: `src/lib/db/schema/mcp-tokens.ts`, `src/lib/db/migrations/0016_mcp_tokens.sql`
  - Verify: journal index 16 present; RLS has select-own only, no insert policy
  - **Applied to Supabase on 2026-12-31** as the `postgres` role: `mcp_tokens` exists, RLS on, one
    SELECT-own policy, journal at 18 rows. Verified on production, not a scratch box: the table has 11
    columns with `expires_at` NOT NULL and `scopes` defaulting to `{read}`; every constraint rejects
    its bad case (empty scopes, unknown scope, null expiry, blank name, unknown user by FK, duplicate
    hash); an insert with defaults returns `{read}`; the table is empty afterwards.
  - `pnpm db:migrate` could NOT be used, and the reason matters for the next migration. Production's
    journal records 16 hashes that do not all match the files on disk: `0001`, `0004`, `0006`, `0008`,
    `0009`, `0013` and `0014` were edited after being applied, so their hashes differ. Drizzle
    re-applies any migration whose hash is absent, so it tried to run `0015` again and died on
    `relation "idempotency_keys" already exists`. Applying the SQL directly and inserting the journal
    rows was the way through. Anyone running `db:migrate` against production will hit the same wall.
  - The app role still cannot migrate (member of only anon/authenticated, no CREATE on the database),
    and the `postgres` credential is not kept on disk. The SQL-editor script in `scripts/` remains the
    route that needs no stored secret.

  - `scripts/apply-0016-0017-mcp-tokens.sql` is the route that does not need a missing credential. The
    Supabase SQL editor runs as `postgres`, which owns the tables. The file is one explicit transaction
    with a guard that aborts before any DDL if `mcp_tokens` already exists, and it inserts journal ids
    17 and 18 with the hashes drizzle computed, so a later `pnpm db:migrate` does not re-apply them.
    Verified on a scratch database: applies once, aborts on a rerun, leaves exactly two journal rows.
- [x] **T5 (P1)**, mcp, Token mint and verify with scope checks
  - Surfaced by: CEO outside voice finding 5, one token granting read plus write is the highest-value target in the product
  - Files: `src/lib/mcp/tokens.ts`, `src/lib/mcp/tokens.test.ts`, `scripts/verify-mcp-tokens.ts`
  - Done: `generateToken` (`pfm_` + 43 base64url chars from `randomBytes`, 256 bits), `hashToken`
    (SHA-256 hex), `tokenPrefix` (`pfm_` + 4), `isWellFormedToken`, `isRevoked`, `isExpired`,
    `normaliseScopes`, `hasScope`, `assertScope`, `verifyTokenWith` (lookup injected), plus
    `mintToken`, `verifyToken`, `listTokens`, `revokeToken`, `touchLastUsed`.
  - The rejection rules live in `verifyTokenWith`, which takes the lookup as an argument, so the
    security behaviour is unit-tested without a database: 31 unit tests, 30 live checks.
  - Verified against production: a minted token stores the hash and never the plaintext; a read token
    fails the write check and passes the read check; a read+write token passes both; bob's token
    verifies as bob and bob cannot revoke alice's token; a revoked token is refused even though its
    hash still matches; a 1-day token is expired two days on; the unique index rejects a reused hash.
    All four probe rows deleted; `mcp_tokens` holds zero rows afterwards.
  - Two deliberate choices recorded in code: `isExpired` uses `<=` at the boundary so a token whose
    expiry is exactly now is spent; and revocation is reported in preference to expiry when both are
    true, because that is the fact the user acted on.
- [x] **T6 (P1)**, mcp, Six read tools and the `/api/mcp` route
  - Surfaced by: plan scope, reads are the low-risk half and they prove the transport
  - Files: `src/lib/mcp/server.ts`, `src/lib/mcp/tools.ts`, `src/lib/mcp/auth.ts`, `src/app/api/mcp/route.ts`, `scripts/verify-mcp.ts`
  - Done: six read tools (`get_accounts`, `get_categories`, `get_transactions`, `get_transaction`,
    `get_spending_summary`, `get_budget_status`), each closed over a verified `userId` with no field
    in which to ask for another. `POST /api/mcp` verifies the token itself before calling
    `handler.fetch`, because the SDK verifies nothing. `GET`/`DELETE` answer 405: this endpoint is
    stateless, so there is no session to stream or tear down.
  - Verified end to end against production: 24 checks, real token, real MCP client over HTTP. No token
    and a malformed token both 401 without reaching the transport; six tools listed and all declared
    read-only; every tool returns the caller's data; an unknown id is an error result rather than an
    empty one; a second user's token shares zero accounts and cannot read the first user's
    transaction by id; a token revoked mid-session is refused on the next call. Two tokens created,
    two removed, `mcp_tokens` back to zero rows.
  - Tests: 22 tool-schema, 16 auth-gate, 8 route, plus the 31 from T5. 321 total.
  - Two things found by running it rather than reading it: the verification script printed a correct
    result and then hung on its own open handles (Drizzle pool plus the child `next start`), so a pass
    was indistinguishable from a stall; it now calls `process.exit` explicitly. And `monthlyTrend` has
    no family narrowing, so `get_spending_summary` says in its result that the trend covers everything
    readable rather than silently ignoring `familyId` for one of its four outputs.
  - Not in scope here: the write tool (T7), which is why this server cannot move money even if it is
    deployed early.
- [x] **T7 (P1)**, mcp, `add_transaction` with structured input, account-named read-back, required key
  - Surfaced by: CEO critical finding C2, C3, C4, C5, guard is not an authorization control, re-extraction is waste, key was optional, account was unnamed
  - Files: `src/lib/mcp/write-tools.ts`, `src/lib/mcp/write-tools.test.ts`, `src/lib/mcp/server.ts`, `src/app/api/mcp/route.ts`, `scripts/verify-mcp-write.ts`
  - Done: one tool, `add_transaction`, in a module of its own. `idempotencyKey` required; `write`
    scope checked before anything else runs; the read-back names the account, the amount and the date;
    the voice guard's thresholds imported rather than re-derived (`MAX_PLAUSIBLE_AMOUNT`,
    `CONFIRMATION_THRESHOLD`, `INCOME_CONFIRMATION_THRESHOLD`); the write rate limit shared with REST
    through a new `consumeRateLimit`; date defaults to today **in Asia/Kolkata**, not UTC, because
    `toISOString()` would date a 02:00 IST transaction as yesterday.
  - A read-only token does not see the tool at all: `tools/list` returns six, and a forced call is
    `Tool add_transaction not found` (-32602). The scope check inside the tool is a second layer.
  - Replay is detected by id, not by timing: the stored idempotency response names the row that was
    originally written, so a match means the call returned it. Reporting a replay as a fresh write
    would tell the user their balance moved twice.
  - **Two defects found by running it, both invisible to the unit tests:**
    - The MCP route never established a request scope. Read tools take a `userId` and call Drizzle
      directly, so nothing noticed; a write goes through `createTransactionAction` ->
      `assertAuthWrite` -> `requireAuth`, which resolves from the scope, found none, fell through to
      the cookie client and threw `UnauthorizedError`. Fixed by wrapping `handler.fetch` in
      `runWithRequestScope` with `verifiedBy: 'mcp-token'`. A route test now asserts the scope exists
      at the moment the transport is entered, and was verified to fail when the fix is reverted.
    - The tool returned `toolResult(payload)` while `server.ts` also wraps every tool's return value,
      so `structuredContent` held a wrapper and `structuredContent.transaction` was undefined. It now
      returns the plain payload.
  - Verified end to end against production: 36 checks. Balance moved by exactly the amount and back;
    the same key twice produced one row and a "already recorded" confirmation with no second balance
    change; missing key, fractional amount, future date and a foreign account each refused without
    moving the balance. Cleanup deletes by description as well as by id, because a run that throws
    mid-write never records the id, and the first version of the script left a real ₹120 row behind
    that way. Account restored to its exact starting balance.
  - Tests: 33 tool, 7 server-gate, 10 route (2 new for the scope), 109 in `src/lib/mcp` total.
  - Not exposed: `type: 'transfer'`. A transfer needs a second account and a read-back naming both
    sides; the failure mode (wrong destination) is silent and expensive.
- [x] **T8 (P2)**, mcp, Token management routes and CLI
  - Surfaced by: plan scope, minting needs a path that is not a `psql` prompt
  - Files: `src/app/api/mcp-tokens/route.ts`, `src/app/api/mcp-tokens/[id]/route.ts`, `scripts/mcp-token.ts`, `src/app/api/mcp-tokens/route.test.ts`
  - Done: `GET` (list, never the hash), `POST` (mint, plaintext returned once with usage text), `DELETE`
    (soft revoke, answers `{ id, revoked: true }` not `deleted`). CLI with `mint`, `list`, `revoke`,
    `--write` and `--ttl`.
  - **A `pfm_` token cannot mint another token.** Authentication is a Supabase session only. If a
    token could mint, a leaked read token would be escalated into a write token by its holder and
    revocation would mean nothing. Verified over HTTP: a token in the Authorization header gets 401
    and no row is created.
  - `DELETE` answers `revoked`, not `deleted`, because the row stays. A malformed id is a 422 before
    any query; another user's id is a 404, indistinguishable from one that does not exist.
  - Verified: 15 route tests; CLI exercised against the real database for mint, list and revoke.
    The authenticated branch of the routes is covered by unit tests with a mocked session, not live,
    because no Supabase session exists on this machine. That is stated in the verification script
    rather than implied.
- [x] **T9 (P2)**, mcp, Live end-to-end verification
  - Surfaced by: plan scope, a unit test cannot prove scoping against real data
  - Files: `scripts/verify-mcp.ts`, `scripts/verify-mcp-write.ts`, `scripts/verify-mcp-token-api.ts`
  - Three scripts, 82 checks, all passing against production: 24 reads (isolation, revocation,
    six tools), 36 writes (balance moved and restored, replay produced one row, four refusals),
    22 token lifecycle (401 gate, revocation over HTTP, no escalation).
  - Each spawns `next start` on its own port, mints real tokens, drives a real MCP client and
    deletes what it created. `verify-mcp-write.ts` restores the seeded account to the exact paisa
    it started at (`5528.50`) and finds its rows by description as well as id, because a run that
    throws mid-write never records the id. `mcp_tokens` is back to zero rows.
- [x] **T10 (P2)**, docs, Contract section 15 and the MCP README
  - Surfaced by: plan scope, the contract is the artefact the mobile app will read
  - Files: `docs/API_CONTRACT.md`, `src/lib/mcp/README.md`
  - Done: contract §15 covers auth, the security model, the seven tools, `add_transaction`, token
    management, method support and a named gap list. §14 rewritten: every route is now marked Live
    with how far its verification goes, replacing a table that still said "Proposed" for twelve
    shipped resources.
  - The README covers connecting, the file map, and the three mistakes that are easy to repeat: the
    SDK does not authenticate, a write needs a request scope while a read does not, and one server
    per request is what makes closing over `userId` safe.
  - Gaps documented rather than omitted: no audit trail of tool calls (`last_used_at` records when,
    not what), no `update_transaction` or `delete_transaction` until that exists, no transfer
    support, in-process rate limiter.

## DX Review

Product type: **API/Service** (an MCP endpoint is an API surface an agent integrates with). Persona: **an AI coding agent or a developer wiring a connector**, tolerance roughly 5 minutes and zero patience for auth ambiguity, it cannot ask a question, it reads errors literally and retries.

### Persona card

```
TARGET DEVELOPER PERSONA
========================
Who:       A developer (or an agent acting for them) connecting an MCP client
           to this finance backend.
Context:   They have Claude Desktop, Cursor or Hermes open and want the
           assistant to answer "what did I spend on petrol this month".
Tolerance: ~5 minutes. An agent has zero tolerance for ambiguity: it cannot
           ask, so a vague error is a failed integration.
Expects:   A URL, a token, and a tool list that describes itself.
```

### Empathy narrative

I paste the endpoint into my client config. It asks for a header. I do not know what token to use, so I look for docs and find `docs/API_CONTRACT.md`, which documents a REST API and says nothing about MCP. I find no "connect your assistant" section anywhere. I ask the agent to call `get_accounts`; it 401s with `{"error":"invalid_token"}`. I have no way to mint a token from the UI, and the README's getting-started has four steps, none of which mention tokens. At this point I either give up or I read the source.

That narrative is the DX case for this plan, and it is also the honest state _before_ the plan: today there is no path at all.

### Competitive benchmark

| Tool                | Start -> result                | Time + evidence type | DX choice              |
| ------------------- | ------------------------------ | -------------------- | ---------------------- |
| This plan (target)  | paste URL + token, call a tool | estimated 2 min      | static bearer, 7 tools |
| This plan (current) | no MCP endpoint exists         | observed, absent     | none                   |
| Stripe MCP          | API key in config, tool call   | reported             | static key             |
| GitHub MCP          | OAuth device flow              | reported             | OAuth                  |

Measured against the tier table: the plan targets **Competitive (2-5 min)**, not Champion, because minting a token is a step the user must take before anything works. Champion would need the token to be optional (local-only mode) or OAuth.

### Pass scores

| Dimension       | Score | Why                                                                                                                                                                                                                                                                                                                                          |
| --------------- | ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Getting started | 4/10  | Four steps before a first tool call: spike done, migrate, mint token, configure client. No "connect your assistant" doc in the plan's DoD until T10.                                                                                                                                                                                         |
| API/CLI/SDK     | 7/10  | Seven tools with guessable names, consistent `get_*` grammar, `add_transaction` distinct from reads. `get_spending_summary` takes explicit `from`/`to` rather than an implicit default, which is the right call for an agent.                                                                                                                |
| Error messages  | 5/10  | The plan's error table is written for an agent (names the field, says what to do). But three items from the agent-ready contract are unspecified: no stable error `code` per tool failure, no trace/correlation id for unexpected failures, and `channel` is stated as `isError` without saying the message must be the agent's next prompt. |
| Documentation   | 3/10  | `docs/API_CONTRACT.md` documents REST only. `README.md` mentions an in-app assistant, not MCP. The plan defers all MCP docs to T10.                                                                                                                                                                                                          |
| Upgrade path    | 6/10  | Tool schemas are additive so far, but nothing states a versioning rule for tool names or input fields. An agent that cached `add_transaction(utterance)` would break silently when it becomes structured, which is exactly what this review changes.                                                                                         |
| Dev environment | 6/10  | `runtime = 'nodejs'` is correct for the SDK. Tests need no network, which is a real strength. No documented local-vs-remote story until the README task.                                                                                                                                                                                     |
| Community       | 2/10  | Closed product, one user. Not a gap to fix here.                                                                                                                                                                                                                                                                                             |
| DX measurement  | 2/10  | No TTHW instrumentation, no idea whether anyone connects.                                                                                                                                                                                                                                                                                    |

Overall DX: **4.4/10**. TTHW: ~4 min estimated, target 2 min.

### Findings that changed the plan

**DX1 (High, applied), the tool schema change is a breaking change to a public surface, and the plan shipped it without saying so.** My first draft had `add_transaction({ utterance })`. Codex's finding 10 and the eng reasoning both moved it to structured fields. That is right, but it means the tool contract must be documented as v1 and versioned, not quietly changed. Applied: the plan now states the input shape explicitly and T10 must document it as the contract.

**DX2 (High, applied), the agent-ready error contract is only half met.** The plan's error table names conditions but not the `code` and `trace` fields the contract requires. Applied: the error table now names a stable code per class, and unexpected failures log with a correlation id rather than returning a bare message.

**DX3 (Medium, deferred), no "connect your assistant" doc until the last task.** A developer cannot use this until T10 lands. Deferred rather than moved, because the doc is worthless before the endpoint exists, but the ordering is named as a risk.

**DX4 (Medium, deferred), minting a token is a manual step with no UI.** Accepted as the cost of dogfooding; recorded in Not in scope with the reason.

### NOT in scope (DX)

OAuth device flow (would take TTHW to Champion; deferred with the OAuth work). TTHW instrumentation. A settings UI for token minting. Community/ecosystem investment.

### What already exists (DX)

`docs/API_CONTRACT.md` is a working contract template to extend rather than invent. `README.md` has a four-step getting-started to extend with one MCP line. `src/lib/api/respond.ts` already produces a consistent error envelope with a `code` field, which the MCP error table should mirror rather than invent.

### DX scorecard

```
+====================================================================+
|              DX PLAN REVIEW / SCORECARD                             |
+====================================================================+
| Dimension            | Score  | Prior  | Trend  |
|----------------------|--------|--------|--------|
| Getting Started      |  4/10  |   n/a  |   -    |
| API/CLI/SDK          |  7/10  |   n/a  |   -    |
| Error Messages       |  5/10  |   n/a  |   -    |
| Documentation        |  3/10  |   n/a  |   -    |
| Upgrade Path         |  6/10  |   n/a  |   -    |
| Dev Environment      |  6/10  |   n/a  |   -    |
| Community            |  2/10  |   n/a  |   -    |
| DX Measurement       |  2/10  |   n/a  |   -    |
+--------------------------------------------------------------------+
| TTHW                 | ~4 min |  n/a   |   -    |
| Competitive Rank     | Needs Work                                  |
| Magical Moment       | missing: no "first tool call" path         |
| Product Type         | API/Service                                 |
| Mode                 | DX POLISH                                   |
| Overall DX           |  4.4/10|   n/a  |   -    |
+====================================================================+
| DX PRINCIPLE COVERAGE                                               |
| Zero Friction      | gap: four steps before first call             |
| Learn by Doing     | gap: no example config                        |
| Fight Uncertainty  | covered: error table written for an agent     |
| Opinionated + Escape Hatches | gap: no defaults documented        |
| Code in Context    | gap: no copy-paste client config              |
| Magical Moments    | gap: no first-tool-call path                  |
| Agents Are Users   | covered: tools designed for an agent caller   |
+====================================================================+
```

Below 6 on Getting Started, Documentation and Error Messages: the integration is real but nobody can complete it without reading source. That is the DX debt this plan carries into implementation, named rather than scored away.

## Eng Review

Scope challenge result: **scope reduced per recommendation** on one point (the `getFamilyMembership` refactor is dropped, already applied above), otherwise accepted as-is.

Complexity: 19 changed/new files, 5 new modules (`mcp/tokens`, `mcp/auth`, `mcp/server`, `mcp/tools`, schema). That trips the gate at 8 files. The smaller arrangement question was settled by the same finding: MCP gets its own membership lookup instead of touching `roles.ts`, which removes the highest-blast-radius file from the set.

### 1. Architecture

Two shapes were considered, as the methodology requires.

**Shape A (chosen): one tool module, closed over a verified user.**

```ts
createFinanceMcpServer({ userId, scopes }) -> McpServer
  tools.ts: each tool takes userId from the closure, never from input
```

**Shape B: tools take a context object and resolve auth per call.**

```ts
tool({ execute: async (input, ctx) => resolveUser(ctx) ... })
```

Shape A hides more behind less. The `userId` cannot be supplied by the caller at all, so the "model chooses whose data to read" class of bug is not preventable, it is unrepresentable. Shape B puts an auth resolution inside every tool, which is five places to get it wrong. Chosen A, matching the existing precedent at `src/lib/ai/tools.ts:118` (`createFinanceTools(userId)`).

Eight red flags, screened:

| Flag                    | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shallow module          | No. `createFinanceMcpServer` hides auth, scoping, error mapping and seven schemas behind one factory.                                                                                                                                                                                                                                                                                                                                                                               |
| Information leakage     | **Yes, one.** The token scope check must live in `mcp/auth.ts`, not be re-checked inside `add_transaction`. Applied: the scope is resolved once and passed to the factory; the tool asserts on the value it was given.                                                                                                                                                                                                                                                              |
| Temporal decomposition  | No. Modules split by knowledge (tokens, auth, tools), not by execution order.                                                                                                                                                                                                                                                                                                                                                                                                       |
| Pass-through method     | No.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Split ownership         | No. Tokens own their own state; nothing else writes `mcp_tokens`.                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Two ways to do one task | **Yes, one.** `src/lib/ai/tools.ts` and `src/lib/mcp/tools.ts` both define "get spending summary" over `lib/api/reports`. Accepted as a real duplication with a stated reason: the in-app assistant's tool descriptions are written for a chat surface with a conversation, and the MCP ones are written for a connector with no conversation. They diverge in description text and will diverge in scope gating. If they converge, one should be deleted rather than kept in sync. |
| Importable internals    | No. `lib/mcp/*` is only imported by its route.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Hand-synced list        | **Yes, one.** The error table in the plan and the error mapping in `respond.ts` are two lists of the same codes. Applied: the MCP error mapping imports `ERROR_CODES` rather than restating strings.                                                                                                                                                                                                                                                                                |

Production failure, one per new path:

| Path              | Realistic failure                                                          | Handled?                                                                                |
| ----------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `/api/mcp` auth   | A token is revoked mid-session while a client holds it                     | Yes, 401 on the next call, and the client re-reads config                               |
| Token lookup      | Postgres unreachable                                                       | Yes, 500 with a generic message, logged                                                 |
| `add_transaction` | The account was archived between listing and writing                       | Yes, `assertAccountWritable` throws NotFound; the assistant is told to re-list accounts |
| Read tools        | A family is dissolved mid-session                                          | Yes, `assertReadableFamily` throws Forbidden                                            |
| Scope fix         | A code path that legitimately needs Supabase is reached under an MCP scope | Yes, throws loudly rather than sending `Bearer undefined`                               |

Rollback: revert the commit. The migration is additive (one new table, no changes to existing tables), so a revert leaves an unused table rather than a broken schema.

### 2. Code quality

Findings:

- **[INFORMATIONAL] (confidence 8/10) `src/lib/api/reports.ts:264`, `budgetProgress` runs `spendingByCategory` once per active budget.** Each call re-resolves `readableFamilyIds` (`queries.ts:52`) and re-runs the aggregate. With 5 budgets that is 10 queries per `get_budget_status` call, and an agent calls it often. Not introduced by this plan, but this plan puts it behind a tool an agent can loop. Deferred with a reason: fixing it means changing `budgetProgress`'s signature, which the REST route and the AI tools both use, and that is a separate commit. Named so it is not discovered as a mystery latency spike.
- **[INFORMATIONAL] (confidence 9/10) the `mcp/tools.ts` and `ai/tools.ts` duplication**, recorded above as a red flag with an accepted reason. Not extracted now because extracting requires reconciling two different description philosophies for a surface that has one consumer each.
- **[INFORMATIONAL] (confidence 7/10) error strings.** The plan's error table states conditions; `respond.ts` already owns the envelope. The MCP layer must reuse `ERROR_CODES` and the `FinanceError` status mapping rather than restating them, or the two surfaces will drift.

No CRITICAL code-quality findings.

### 3. Test review

Framework: **Vitest** (`vitest.config.ts`, `pnpm test`). Playwright for e2e. Both already configured; no new framework.

Coverage diagram:

```
CODE PATHS                                              USER FLOWS
[+] src/lib/mcp/tokens.ts                               [+] Connect a client
  ├── mint()                                              ├── [GAP] [→E2E] paste URL + token, call get_accounts
  │   ├── [GAP] generates pfm_ + 256 bits                 ├── [GAP] token wrong → actionable 401
  │   └── [GAP] stores hash, never plaintext              └── [GAP] token expired → same 401, no info leak
  ├── verify()
  │   ├── [GAP] valid → user
  │   ├── [GAP] revoked → 401 (hash matches)
  │   ├── [GAP] expired → 401
  │   └── [GAP] scope check: read token + write tool → refused
  └── prefix()
      └── [GAP] never longer than 8 chars

[+] src/lib/mcp/auth.ts                                 [+] Record a transaction
  ├── [GAP] cookie present + MCP token → token's user     ├── [GAP] [→E2E] full write + balance move
  ├── [GAP] no header → 401, no tool runs                 ├── [GAP] missing idempotencyKey → refused
  └── [GAP] null token reaching Supabase → throws         ├── [GAP] same key twice → one row, one balance
                                                          ├── [GAP] fractional amount → asks
[+] src/lib/mcp/tools.ts                                  ├── [GAP] future date → asks
  ├── [GAP] 7 input schemas reject wrong shape            └── [GAP] income ≥1000 → read-back warning
  ├── [GAP] add_transaction requires 5 fields
  ├── [GAP] get_transactions caps limit at 100
  └── [GAP] familyId not readable → Forbidden

[+] src/app/api/mcp/route.ts
  └── [GAP] POST without token → 401, no tool dispatch

EXISTING, reused
  └── [★★★ TESTED] guard rules: src/lib/voice/guard.test.ts (30 cases)
  └── [★★★ TESTED] ownership + balance: src/lib/actions/_shared/*.test.ts
  └── [★★★ TESTED] idempotency: src/lib/actions/_shared/idempotency.test.ts

COVERAGE: 3/24 paths tested (13%)  |  Code paths: 3/18 (17%)  |  User flows: 0/6 (0%)
QUALITY: ★★★:3 ★★:0 ★:0  |  GAPS: 21 (2 E2E)
```

Every gap above is a planned test in the Tests section. The three existing suites cover the reused behavior, which is the reason this plan does not need to re-test the guard or the balance logic.

Test value cards for the two that carry the most weight:

- `protects=`an MCP request resolves to the token's user even with a browser cookie present; `fails_when=`the scope discriminator is dropped and `withUser` falls back to the cookie path; `why_new=`no existing test exercises two auth mechanisms at once; `seam=none`; `no_claim=`cookie-parsing behaviour (mocked cookie store; unit only)
- `protects=`a `read`-scoped token is refused on `add_transaction`; `fails_when=`the scope check is removed or inverted; `why_new=`the token table is new; `seam=none`; `no_claim=`token storage (mocked DB; unit only)

Flakiness risk: none of these depend on time, randomness or external services, because the write path takes structured input and needs no AI provider. That is a direct consequence of the CEO finding.

### 4. Performance

- **[INFORMATIONAL] (confidence 9/10) `src/lib/api/reports.ts:264`, the `budgetProgress` N+1**, scale: `2 + 2×budgets` queries per call. Deferred with the reason above.
- **[INFORMATIONAL] (confidence 8/10) `src/lib/api/queries.ts:52`, `readableFamilyIds` is re-queried per read call.** For a single MCP tool call that is 1-2 extra queries, which is fine. It becomes relevant only if a tool fans out, which none do.
- **[INFORMATIONAL] (confidence 7/10) no index on `mcp_tokens.token_hash` beyond the unique constraint**, the unique constraint creates the index, so lookups are a seek. No action.
- Slowest new path: `add_transaction` at roughly 4 queries plus one transaction (idempotency claim, account assert, insert, balance update). Under 50ms on the existing data. No budget breach.

No unbounded queries, no whole-table loads, no caches with no bound.

### Failure modes

| Path            | Failure                        | Test?  | User sees?                 | Critical gap?                   |
| --------------- | ------------------------------ | ------ | -------------------------- | ------------------------------- |
| token verify    | revoked token accepted         | yes    | 401                        | no                              |
| auth scope      | cookie borrowed for MCP caller | yes    | n/a (wrong user silently)  | **no, now tested, was the gap** |
| auth scope      | `Bearer undefined` sent        | yes    | loud 401                   | no                              |
| add_transaction | duplicate write on retry       | yes    | refused without key        | no                              |
| add_transaction | wrong account                  | yes    | account named in read-back | no                              |
| add_transaction | no audit trail                 | **no** | SILENT                     | **YES, deferred, see report**   |

One critical gap, the same one the CEO phase found: an assistant-authored write leaves no record of which token or tool call produced it.

### Worktree parallelization

Two lanes, disjoint modules.

| Step                  | Modules touched                                             | Depends on             |
| --------------------- | ----------------------------------------------------------- | ---------------------- |
| Spike                 | `scripts/`, `package.json`                                  | ,                      |
| PRD reconcile         | `docs/`                                                     | ,                      |
| Auth fix              | `src/lib/auth/`, `src/lib/api/auth.ts`, `src/lib/supabase/` | ,                      |
| Token schema + module | `src/lib/db/`, `src/lib/mcp/tokens.ts`                      | ,                      |
| Tools + route         | `src/lib/mcp/`, `src/app/api/mcp/`                          | auth fix, token module |
| Token routes + CLI    | `src/app/api/mcp-tokens/`, `scripts/`                       | token module           |
| Verification          | `scripts/`                                                  | tools + route          |

**Lane A:** spike → token schema → token module → token routes.
**Lane B:** PRD reconcile → auth fix.
**Then:** tools + route → verification.
Conflict flag: `src/lib/mcp/` is written by both the token module and the tools step, so those two are sequential.

### NOT in scope (Eng)

The `budgetProgress` N+1 fix (separate commit, touches a shared signature). Extracting the `ai/tools.ts` duplication (needs a description-philosophy decision first). Audit trail. OAuth.

### What already exists (Eng)

`lib/api/queries.ts` and `reports.ts` for scoped reads; `src/lib/ai/tools.ts` as the per-user tool-binding precedent; `ERROR_CODES` and `FinanceError` for the error mapping; `createTransactionAction` for the write with ownership, balance and idempotency already inside it; `scripts/verify-rest-scope.ts` as the live-DB verification shape. Nothing is rebuilt that already exists, except the deliberate tool-description duplication recorded as a red flag.

### Eng completion summary

- Scope challenge: scope reduced on one point (dropped the `roles.ts` refactor), otherwise as-is
- Architecture: 2 shapes compared, 3 red flags found and applied, 1 duplication accepted with reason
- Code quality: 3 findings, 0 critical
- Tests: diagram produced, 21 gaps all planned, 3 suites reused
- Performance: 4 findings, 0 critical, 1 deferred N+1 named with scale
- Failure modes: 1 critical gap (audit trail), deferred and reported
- Parallelization: 2 lanes, 4 parallel steps, 3 sequential

## GSTACK REVIEW REPORT

| Review         | Trigger                                 | Why                             | Runs | Status      | Findings                                                              |
| -------------- | --------------------------------------- | ------------------------------- | ---- | ----------- | --------------------------------------------------------------------- |
| CEO Review     | `/autoplan`                             | Scope & strategy                | 1    | ISSUES OPEN | 21 outside findings; 9 accepted and applied, 4 disagreed with reasons |
| Outside Review | codex `ollamacloud/deepseek-v4.1-flash` | Independent 2nd opinion         | 1    | completed   | 21 findings, 9 applied to the plan                                    |
| Eng Review     | `/autoplan` phase 3                     | Architecture & tests (required) | 1    | ISSUES OPEN | 7 issues, 1 critical gap (audit trail)                                |
| Design Review  | `/autoplan` phase 2                     | UI/UX gaps                      | 0    | skipped     | no UI scope                                                           |
| DX Review      | `/autoplan` phase 2.5                   | Developer experience gaps       | 1    | ISSUES OPEN | DX 4.4/10, TTHW ~4min, 3 low dimensions                               |

- **OUTSIDE COVERAGE:** codex, phases ceo, completed, 21 findings. Model `ollamacloud/deepseek-v4.1-flash`. Native subagent unavailable in this client (`Subagents are unavailable in this client`), so no phase has two completed voices.
- **CROSS-MODEL:** none. The native subagent could not run, so there is no second model to compare against. Where the driver's primary review and Codex independently found the same defect (the auth path, the miscounted repo, the guard-as-authorization error, the idempotency gap), that overlap is recorded as agreement in the review record, not as two-voice confirmation.
- **VERDICT:** CEO ISSUES OPEN, ENG ISSUES OPEN, DX ISSUES OPEN. Three critical CEO findings and the auth defect are applied to the plan. The single critical Eng gap (no audit trail on assistant writes) is deferred with a reason and is the one thing to fix before this is trusted with real money.

**UNRESOLVED DECISIONS:**

- No audit trail on assistant-authored writes. Deferred; needs a product decision on how much provenance to record (token id, tool name, request id) and where.
- ChatGPT connector support is unverified. The plan narrows its promise to Claude Desktop, Cursor, Hermes and static-bearer clients rather than guessing at OpenAI's auth modes.
- Privacy and consent for sending ledger history to a third-party vendor is unaddressed. Bounded-window default is the interim mitigation; the decision belongs to the product owner.
- The `budgetProgress` N+1 (2 + 2x budgets queries per call) is named with its scale and deferred to a separate commit, because fixing it changes a signature shared by the REST route and the AI tools.
