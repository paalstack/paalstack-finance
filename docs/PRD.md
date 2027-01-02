# Paalstack Finance: Product Requirements Document

|                  |                                                                                        |
| ---------------- | -------------------------------------------------------------------------------------- |
| **Status**       | Draft v2.1                                                                             |
| **Owner**        | Paalstack Finance team                                                                 |
| **Last updated** | 2026-12-31                                                                             |
| **Supersedes**   | v1.0 (2026-07-09), a repo audit that described a web-only product without voice or MCP |

> v1.0 was written as an audit of the codebase as it stood in July. It listed
> native mobile as a non-goal and had no mention of voice or MCP, because neither
> existed. The product direction has since changed and that document would send a
> new contributor the wrong way. This version describes what is being built now
> and keeps the audit discipline: every "implemented" claim below cites the code
> that proves it, and anything not built is marked **Planned**.

---

## 1. Overview

Paalstack Finance is a voice-first personal and family money tracker. The intended
use is that a person speaks a transaction in the language they actually use for
money, Tamil or English or a mix of both, and it is recorded, categorised and
queryable without typing. The web app is the first client, not the product.

The long-term shape is an independent backend that any assistant can drive. That
is why MCP comes before mobile: if an external assistant can read and write the
ledger through a documented interface, a mobile app is a second client of
something already proven, not a bet that the backend is right.

Built on Next.js 16 (App Router, `src/proxy.ts` request proxy, not a
`middleware.ts`), React 19, Supabase for Auth, Postgres and RLS, Drizzle ORM,
TanStack Query, Zod, and the Vercel AI SDK against an OpenAI-compatible endpoint.

### 1.1 Problem statement

Individuals and families lack one trustworthy place to see and record their money.
The specific failures this product targets:

- Recording a transaction takes too long, so people do not do it, so the data is
  incomplete and the reports are worthless.
- People think about money in Tamil or Tanglish. Apps that require English
  transaction entry lose the people who most need a tracker.
- A household has shared money but individual accounts, and existing tools either
  share everything or share nothing.
- Insights arrive as static dashboards rather than as an answer to a question
  asked in the moment.

### 1.2 Goals

1. Make recording a transaction take under ten seconds, by voice, in Tamil or
   English.
2. Never write a financial fact the user did not say. A missing amount is a
   question, not a zero.
3. Give every user one accurate view of balances across accounts.
4. Let families share a financial view with per-member roles and RLS boundaries
   that hold under a bearer token as well as a browser session.
5. Expose the backend through a documented interface so an external assistant and
   a mobile app are both clients of the same thing.
6. Measure extraction accuracy per language and per noise condition, and publish
   the number rather than describing the feature as working.

### 1.3 Non-goals

- Bank-account aggregation or any automatic sync. Balances are entered or moved
  by transactions this system records.
- Multi-currency conversion. Each account and family carries one currency and
  there is no FX engine.
- Investment portfolio tracking beyond the generic `investment` account type.
- Tax filing or tax advice.
- Hindi and Telugu voice input. Deferred by the owner on 2026-12-30; see §3.2.
- Deleting transactions through an assistant. See §3.13.

### 1.4 Target users

| Persona              | Description                                       | Key needs                                        |
| -------------------- | ------------------------------------------------- | ------------------------------------------------ |
| **Voice-first user** | Records spending by speaking, in Tamil or English | Fast capture, correct amount, no typing          |
| **Solo budgeter**    | Tracks personal spend and savings                 | Clear dashboard, budget alerts                   |
| **Household admin**  | Creates a Family, invites spouse or dependents    | Shared accounts, role control, invite flow       |
| **Family member**    | Joins by invite code, contributes transactions    | Correct read and write scope by role             |
| **Borrower**         | Has active loans and EMIs                         | Loan schedule, payment tracking, due reminders   |
| **Assistant user**   | Drives the ledger from ChatGPT, Claude or Cursor  | A documented interface, a token, tools that work |

---

## 2. Current State

Verified against the code on 2026-12-31.

| Area                                                      | Status                                   | Evidence                                                                                                                                         |
| --------------------------------------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Auth: signup, login, reset, signout, email callback       | Implemented                              | `src/lib/actions/auth-actions.ts`, `src/app/(auth)/**`, `src/app/auth/callback/route.ts`                                                         |
| Session refresh and route protection                      | Implemented                              | `src/proxy.ts`, `src/lib/supabase/middleware.ts`                                                                                                 |
| DB schema, RLS, migrations                                | Implemented, applied to production       | `src/lib/db/schema/**` (19 files), `src/lib/db/migrations/**` (21 files, `0000` to `0020`); production ledger matches by hash since 2027-01-02   |
| Write path: ownership, family scope, balance, idempotency | Implemented                              | `src/lib/actions/_shared/ownership.ts`, `src/lib/actions/_shared/balance.ts`, `src/lib/actions/_shared/idempotency.ts`                           |
| REST API                                                  | Implemented                              | 41 route files under `src/app/api/**`, contract in `docs/API_CONTRACT.md`                                                                        |
| Bearer-token auth for non-cookie clients                  | Implemented                              | `src/lib/api/auth.ts`, `src/lib/auth/request-scope.ts`                                                                                           |
| Rate limiting                                             | Implemented, shared across instances     | `src/lib/api/rate-limit.ts`, `src/lib/ai/rate-limit.ts`, `src/lib/utils/rate-limit.ts`, `rate_limits` table (migration `0019`)                   |
| Family create, join, roles                                | Implemented both browser-direct and REST | `src/features/family/**`, `src/app/api/families/**`                                                                                              |
| Dashboard, reports, notifications reads                   | Implemented                              | `src/app/api/{dashboard,reports,notifications}/**`                                                                                               |
| Voice extraction and write guard                          | Implemented, measured, wired             | `src/lib/voice/**`, `src/app/api/voice/**`, `src/features/voice/**`; results in `src/lib/voice/README.md`                                        |
| AI assistant chat with tool calling                       | Implemented                              | `src/lib/ai/**`, `src/app/api/ai/**`                                                                                                             |
| Subscriptions and billing                                 | Implemented (Razorpay)                   | `src/lib/billing/**`, `src/app/api/subscriptions/**`, `src/features/billing/**`                                                                  |
| MCP server                                                | Implemented, 7 tools                     | `src/app/api/mcp/route.ts`, `src/lib/mcp/**`, `@modelcontextprotocol/server` 2.6.0 in `package.json`; contract section 15                        |
| Mobile app                                                | **Not built**                            | Single Next.js app, no monorepo or `apps/` directory                                                                                             |
| Notification producers                                    | Partial                                  | `emi_reminder` from the remind-only recurring path (`src/lib/recurring/post-due.ts`); `budget_alert`, `loan_due`, `low_balance` have no producer |
| Recurring auto-post                                       | Implemented                              | `src/lib/recurring/post-due.ts`, `src/app/api/cron/recurring/route.ts`, daily cron in `vercel.json` (Hobby rejects hourly)                       |

### 2.1 Resolved defects from v1.0

1. **Account type enum mismatch.** Resolved. The app-facing Zod set
   (`checking, savings, credit_card, cash, investment, loan, other`) is canonical
   end to end, migrated in `0010_accounts_align_account_type_enum.sql`.
2. **`transaction_date` vs `date`.** Resolved at the boundary: the DB column is
   `transaction_date`, the wire field is `date`. `src/hooks/queries/use-transactions.ts`
   now selects `transaction_date` directly.
3. **Stale loans comment.** Removed; `src/features/loans/types.ts` no longer claims
   the tables do not exist.
4. **`/reset-password` not in the route lists.** Left reachable on purpose, because
   the reset deep link arrives before a session exists.

### 2.2 Defects closed on 2027-01-02

The five defects v2.1 carried are fixed. Kept here because a "known defects"
section that quietly loses its entries teaches the next reader that nothing was
ever wrong, and because each one records what the failure actually looked like.

1. **`tags` filter accepted and ignored.** Fixed earlier, in `5cc5a06`. The filter
   is applied as an array overlap (`src/lib/api/queries.ts`).
2. **Cursor pagination was partial.** `accounts`, `budgets`, `categories`, `loans`
   and `recurring-transactions` returned bare arrays while `transactions` and
   `notifications` were keyset paginated. All seven lists now paginate on one
   envelope, with a second cursor shape (`{s, i}`) for lists whose sort key is not
   a transaction date. The bounded lists default to 100 rows and cap at 500, so a
   client that never sends `limit` still receives everything it used to get.
3. **The rate limiter was in-process.** State was a `Map` in module scope, so on N
   serverless instances the real ceiling was N times the configured value and a
   redeploy reset every counter. Counters now live in a `rate_limits` table,
   advanced by one atomic upsert; the table is closed to clients by RLS.
4. **`budgetProgress` ran one aggregate per active budget**, each re-resolving
   family scope: about twelve round trips for five budgets. It now resolves each
   distinct period window once and runs one aggregate per window, which for the
   common case of several monthly budgets is a single query.
5. **No request body cap.** Every JSON route called `request.json()`, so any body
   was buffered and parsed before a handler saw it. All 22 JSON routes now read
   through one helper with a 64 KB cap enforced on the stream, plus a 415 for a
   non-JSON content type.

Two further defects were found and fixed while verifying the above:

6. **`/voice` was not a protected route.** It was missing from
   `PROTECTED_PREFIXES` in `src/proxy.ts`, so an unauthenticated visitor reached a
   recording screen whose every API call would 401. Found by an e2e assertion, not
   by reading the code.
7. **`pnpm test:e2e` had never run.** There was no `playwright.config.ts`, so
   Playwright's default glob collected the Vitest files and died with "No tests
   found". CI did not run the script either, so it failed silently for as long as
   it existed. There is now a config with `testDir: './e2e'`, eight specs covering
   the auth boundary, and a CI job.

### 2.3 Migrations had drifted from the code

Found on 2027-01-02 while applying `0019`. The production database was two
migrations behind the repo: `0018` (the MCP audit trail) and `0019` (the shared
rate limiter) had never been applied.

`0018` is the one that mattered. The audit code was already deployed and running,
and `recordMcpCall` swallows its own errors by design, so every MCP tool call
succeeded and wrote no audit row. The trail the plan promised — which token, which
tool, which arguments, which ids — was empty in production while the settings
screen had a page to read it. A swallowed error is the right call for the tool
call and the wrong call for the operator: nothing anywhere said the table was
missing.

The reason is that `pnpm db:migrate` had never worked on this project. The app
connects as `app_finance`, which lacked every privilege drizzle-kit needs: `CREATE`
on the database for its `CREATE SCHEMA IF NOT EXISTS`, `CREATE` on the `drizzle`
schema for its `CREATE TABLE IF NOT EXISTS`, and `CREATE` on `public` for any
migration that adds a table. Migrations had been applied by hand, and the last two
were missed.

Both are applied and verified table by table. `pnpm db:migrate` now works as the
app user, which is what makes the documented procedure true rather than
aspirational.

Checking it properly turned up a second and worse defect. Comparing hashes rather
than counting rows showed **seven migrations applied under a hash their file no
longer produces**: they were edited after they ran, on or around 2026-07-09,
before they were committed. Drizzle matches on hash, so it will never re-run them,
and the changes they gained are simply absent from the database. Every policy,
enum and function body was checked by hand and matched, with one exception that
mattered: the `REVOKE ... FROM PUBLIC` statements in `0013` and `0014` never
landed, so five `SECURITY DEFINER` functions in `public` stayed executable by
`anon`. Migration `0020` closes that.

Three things to keep from this:

- **A count is not a check.** Counting ledger rows against files passes on the
  edited-after-apply case, which is the one that actually happened here. The check
  compares hashes, runs in CI as the `Schema drift` job, and distinguishes "drift"
  (exit 1) from "could not read the ledger" (exit 2) because those need opposite
  fixes.
- **A swallowed write error needs a louder signal somewhere.** The audit recorder
  is right to swallow; nothing was watching the log it swallowed into.
- **Postgres checks the privilege before it honours `IF NOT EXISTS`.** A schema
  that already exists still needs `CREATE` named in the statement that recreates
  it, so a missing grant reports as a permission error on an object that is
  already there.

---

### 2.4 The SQL tests had never run in CI

Found on 2027-01-02 while checking what was left after the defect work.

43 tests need a real Postgres and skip without one: the rate limiter (which is a
table with an atomic upsert), the cursor suites (which walk real rows two at a
time), `budgetProgress`, and the two integration suites that replay the original
cross-tenant balance exploit against the real mutation SQL.

CI had no database, so all 43 skipped on every run. The job was green. The suite
that proves the limiter cannot admit four calls against a ceiling of three had
never executed in CI, and the file's own comment claimed "CI sets it" for as long
as the suite existed.

Two things made it invisible, and both are worth keeping:

- **A skipped test exits 0.** `passWithNoTests` is on, and a skip is not a
  failure, so nothing distinguished "43 tests passed" from "43 tests did not run".
  The CI job now asserts the skip count is zero rather than trusting the exit code.
- **Two variables, one gap.** The limiter and cursor suites read
  `RATE_LIMIT_TEST_DATABASE_URL`; the integration tests read `TEST_DATABASE_URL`.
  Setting one would have moved the gap, not closed it.

The job now starts a `postgres:16` service, runs `scripts/ci-db-bootstrap.sql` to
add the `authenticated` role and `auth.uid()` that every RLS policy needs, applies
the real migration chain, and fails if any SQL suite skips. Migrating rather than
loading a dump means a migration that cannot apply fails in CI instead of at
deploy.

---

## 3. Functional Requirements

Field-level shapes live in `docs/API_CONTRACT.md`. This section covers behaviour.

### 3.1 Authentication and profile

- Email and password through Supabase Auth, with email confirmation and password
  reset through `/auth/callback`.
- A `profiles` row is upserted on first sign-in (`ensureProfile`), carrying
  `currency` (default `INR`) and `timezone` (default `Asia/Kolkata`).
- Two credential types resolve to the same authenticated user: a browser session
  cookie, and an `Authorization: Bearer` token verified server-side. A bad bearer
  token is a hard 401 and never falls through to cookies.
- **Planned:** OAuth providers, and a profile settings page (the schema supports
  name, avatar, currency and timezone; there is no UI).

### 3.2 Voice transaction capture

The product decision that shapes everything else: voice is the primary entry path
and it must be trustworthy before it is fast.

- **Languages in scope: Tamil, English, and mixed Tamil-English.** Hindi and Telugu
  are deferred. The extraction prompt and the amount parser still understand them
  and the unit tests still cover Devanagari and Telugu script, so widening the
  scope is adding cases back to the corpus, not a rewrite
  (`src/lib/voice/scope.ts`).
- Speech is transcribed, the transcript is extracted into a structured
  transaction, and a guard decides whether to write, ask, or refuse.
- **Never silently invent missing financial information.** A missing amount or an
  unclear direction produces a question, never a zero and never a default.
- A date is never null: when the user does not say one, the reference date is used
  and the confirmation says so.
- **Amounts are the failure mode that matters.** The guard refuses an amount that
  cannot be traced to a spoken number, refuses a fragment of a composed number
  ("two thousand five hundred" heard as 2000), asks on a fractional amount, and
  reads income back from 1,000 rupees because nobody double-checks a plausible
  salary credit.
- Writes are not confirmed by a tap. The transaction is written, read back, and
  left in a short undo window, with idempotency protecting against a retry.

Measured, not claimed:

| Input                             | Cases | Usable | Amount intact | Unsafe writes        |
| --------------------------------- | ----- | ------ | ------------- | -------------------- |
| Written text                      | 28    | 96.4%  | 28/28         | 0                    |
| First recording, 75s, quiet room  | 7     | 100%   | 7/7           | 0                    |
| Second recording, 49s, quiet room | 10    | 80%    | 8/10          | 0 (1 before the fix) |

The second recording is the one that earned its keep: every failure was an income
line, which found a guard hole that a case written by hand would not have. The
corpus covers four noise conditions and only the quiet one has real audio, so the
quiet-room number is a ceiling, not the expected field accuracy. Vehicle noise is
the condition that decides whether this works at all and there is no data on it
yet.

### 3.3 Accounts

- Account types are `checking, savings, credit_card, cash, investment, loan,
other`, with name, currency, colour, icon and opening balance.
- One account may be marked default, used as the preselected account when
  recording.
- Accounts archive rather than delete, so history stays intact.
- Balance is maintained by the write path, not computed on read.

### 3.4 Transactions

- Types are `income`, `expense`, `transfer`. A transfer needs a source and a
  destination and does not affect income or expense totals.
- Status is `pending`, `completed` or `cancelled`. Only `completed` rows affect
  balances and budgets.
- Free-text description, notes, and up to ten tags.
- Filtering by account, category, type, status, date range, amount range and text,
  with keyset pagination on the transaction list.
- **Balance semantics are enforced server-side inside one DB transaction:**
  expense decrements, income increments, transfer moves between two accounts, and
  an edit or delete reverses the prior effect before applying the new one. A
  partial application is not possible.
- **Idempotency:** a create accepts an idempotency key. The same key with the same
  body returns the original row; the same key with a different body is a conflict.
  This exists because a client retry after a timeout must not double-post.

### 3.5 Categories

- System categories are seeded, shared, and not editable. Users create their own.
- One level of nesting through `parentId`. No sub-sub-categories, because
  reporting gets ambiguous and nobody has asked for it.

### 3.6 Budgets

- Scoped to a category or to all spending, and to a period: weekly, monthly,
  quarterly, yearly or custom.
- Progress is the sum of completed expenses in the category within the current
  period window, against the budget amount.
- Budgets may be family-scoped, so all members' spending counts toward one budget.
- A `budget_alert` notification fires when spending reaches the limit, from the
  daily cron (`src/lib/notifications/producers.ts`). Deduplicated per budget per
  period, so a budget that stays over its limit produces one alert for that period
  rather than one per run.

### 3.7 Recurring transactions

- A template with account, category, amount, type, frequency, start and end dates,
  and a next run date.
- Automatic posting on the run date, through `GET /api/cron/recurring`. Vercel
  Cron calls it daily at 19:00 UTC, which is 00:30 IST. Hobby rejects hourly, so
  a schedule can post up to a day late; catch-up is bounded to
  `MAX_CATCH_UP_PERIODS` per run so a long-dormant row cannot post a backlog.
- A period posts at most once, ever. The idempotency key is derived from the
  schedule id and the period date rather than generated per attempt, so two
  overlapping invocations replay the first result instead of double-posting.
- `autoPost: false` means remind, not write: the schedule gets an `emi_reminder`
  notification and does not advance, so the period the user was asked about is
  still waiting for them.

### 3.8 Family sharing

- A user creates a Family and becomes owner. Others join by invite code.
- Roles are `owner > admin > member > viewer`. A viewer reads, a member writes
  family-scoped data, an admin also manages members and settings, and the owner
  also controls the family's existence.
- Removing a member is a soft removal; history stays.
- **Deletion is built; ownership transfer is not.** The owner can delete the
  family (`DELETE /api/families/:id`). Memberships, invites and the activity log go
  with it; every financial row detaches and becomes personal to whoever owns it.
  `loans.family_id` was the one foreign key on `CASCADE` rather than `SET NULL`, so
  deleting a family used to destroy its members' loan history — fixed in migration
  `0021`.
- Ownership transfer is still open (§7). A silent transfer would leave two owners
  or none, so it needs its own flow rather than a role dropdown.
- Family operations exist twice on purpose: browser-direct through the Supabase
  client and RLS, and through REST for clients that hold a token. The REST path
  re-checks membership server-side rather than trusting RLS alone, because a
  bearer token has no `auth.uid()`.

### 3.9 Loans and EMIs

- Lender, type, principal, interest rate, EMI amount, tenure, dates, and a running
  remaining balance.
- Payments are individual installments, optionally linked to a transaction, split
  into principal, interest and late fee.
- Loan lifecycle `active -> closed | defaulted | foreclosed`; payment lifecycle
  `pending -> paid | late | missed`.
- A `loan_due` notification fires when a loan's `due_date` is inside a seven-day
  window. It reminds about the final repayment date, not each EMI: the schema has no
  per-installment schedule for a loan, only `loan_payments` rows once they are
  recorded. Guessing where a customer is in their tenure from `start_date` and
  `emi_amount` would be arithmetic dressed as fact.
- **Planned:** amortisation preview.

### 3.10 Dashboard and reports

- Summary: total balance across non-archived accounts, income, expenses and net
  savings for a period, defaulting to the current month.
- Reports: spending by category, monthly trend, budget progress.
- These are computed in SQL and returned as numbers. The browser previously
  fetched every row in the period and summed in JavaScript, which is fine on a
  laptop and wrong on a phone. Both paths now use the same currency helpers and
  exclude non-completed rows, so the two cannot disagree about a total.

### 3.11 AI assistant

- Conversational assistant over the user's own data, streamed, gated by
  `isAiEnabled()`.
- Tool calling gives the model server-computed answers rather than letting it
  guess. `userId` is closed over server-side and is never a model-controlled
  input, so the model can ask questions but cannot choose whose data it reads.
- Conversations persist per user.
- Aggregates are cached per user for 60 seconds and invalidated on write, so
  "how much did I spend" is correct right after logging an expense.
- Rate limited by subscription plan.
- Proactive insights exist outside the chat (`GET /api/ai/insights`). The numbers
  are computed in SQL and handed to the model as facts; the model writes the
  sentence and has no tools, so the unattended path cannot reach the write tool.
  An empty list is a normal answer — a month with nothing to flag gets silence, not
  filler.
- **Planned:** family-wide AI context. Today the tools are user-scoped, which means
  a family member's assistant does not see the household view.

### 3.12 Notifications

- Types: `budget_alert, loan_due, emi_reminder, low_balance, family_invite,
subscription, ai_insight, system`.
- In-app centre with unread count and mark-read, available over REST including a
  dedicated unread-count endpoint for a badge.
- One producer exists: the remind-only recurring path writes an `emi_reminder`
  when an `autoPost: false` schedule comes due (`src/lib/recurring/post-due.ts`),
  deduplicated on `recurringId:dueDate` so a re-run does not repeat it.
- **`budget_alert`, `loan_due` and `low_balance` have no producer.** The endpoints
  read and mark read correctly; for those three types the table stays empty until
  the logic lands. The naming is also loose: a recurring reminder is filed under
  `emi_reminder` even when the schedule is not a loan.

### 3.13 MCP server (Stage 1, built)

The integration layer that makes the backend independent of any one client.

- One endpoint, `POST /api/mcp`, speaking Streamable HTTP, inside the existing
  Next.js app. Not a separate service: a separate process would call our own REST
  API over the network to reach functions it could import, and would need a
  credential it does not have.
- **Seven tools**, not the twelve originally sketched:
  `get_accounts`, `get_transactions`, `get_transaction`, `get_spending_summary`,
  `get_budget_status`, `get_categories`, and `add_transaction`. The four report
  tools collapse into one aggregate question, and `get_accounts` plus
  `get_categories` exist because a write tool with no way to discover its foreign
  keys fails on first use.
- **`add_transaction` takes structured fields, not an utterance.** The write guard
  compares an extracted amount against what the speaker said. Over MCP the model
  authors both the utterance and the arguments, so that check is satisfied by
  construction and is not an authorisation boundary. Structured input is validated
  deterministically instead, and the idempotency key is required.
- **The confirmation names the account**, because a correct amount posted to the
  wrong account corrupts two balances with no visible symptom.
- Auth is a per-user token, `pfm_` prefixed, stored as a SHA-256 hash, with
  read/write scopes and a mandatory expiry. Revocable. Never logged.
- **Explicitly out of scope:** OAuth and dynamic client registration, delete or
  update tools, a token management UI, stdio transport, resources and prompts.
- **Not promised:** ChatGPT. Its custom-connector auth modes were not verified, so
  the target is Claude Desktop, Cursor, Hermes and any client that accepts a static
  bearer header.
- Full design in `docs/plans/2026-12-31-mcp-server.md`.

### 3.14 Subscriptions and billing

- Plans `free, pro, family, enterprise`; monthly or yearly. Razorpay handles
  Checkout, Subscriptions and webhooks. The local row stays the source of truth so
  no read path calls Razorpay synchronously.
- **Checkout is a modal, not a redirect.** The server creates a subscription
  against a pre-created plan and returns its id; the browser opens Razorpay
  Checkout with it. The customer never leaves the page, so there is no success URL.
- **Two paths grant the plan**, and both write the same resolved state keyed on the
  user: the Checkout callback (`/api/subscriptions/verify`, which confirms the
  subscription's `notes.userId` is the caller) and the webhook, which is the source
  of truth. Whichever lands first wins. Neither checks the Checkout signature: it
  does not reproduce from the key secret on this account, and ownership is the
  stronger proof anyway.
- **No customer portal exists.** Razorpay has none — the dashboard is the
  merchant's and Checkout is a modal. The billing screen lists invoices itself,
  each linking to Razorpay's own invoice page. Changing a card on a live mandate
  needs Razorpay's dashboard flows; the screen does not offer a button that cannot
  work.
- Plan ids come from `RAZORPAY_PLAN_*`; a plan without a configured id throws
  rather than silently doing nothing.
- **Planned:** trials, and feature gating beyond the AI message caps.

---

## 4. Non-Functional Requirements

### 4.1 Security and data isolation

- RLS is the primary boundary for Supabase-client access. Any REST route must
  either query as the requesting user or independently re-check ownership and
  family membership before touching Drizzle with a privileged connection.
- A bearer token is verified with `supabase.auth.getUser(token)`, never decoded
  locally. A locally decoded JWT is an unverified claim.
- Reads use the same ownership predicate as writes. A read scoped differently from
  a write produces rows a user can see but not edit, or the reverse.
- No cross-user or cross-family leakage, including through the AI context and
  notification payloads.
- Rate limiting is shared across instances (a `rate_limits` table with an atomic
  upsert), so the configured ceiling is the real ceiling. The window is fixed
  rather than sliding: a caller can spend a full budget at the end of one window
  and a full budget again at the start of the next.
- No secrets in the repo. `.env.example` holds placeholders only.

### 4.2 Data integrity

- Money is `numeric(15,2)` in Postgres. Arithmetic goes through
  `src/lib/utils/currency.ts` (`roundCurrency`, `sumAmounts`), never raw floats.
- Balance mutation is one DB transaction. A failure mid-way leaves nothing applied.
- A cache invalidation failure must not fail a committed write. It costs one stale
  aggregate for 60 seconds rather than a duplicate transaction from a client retry.
- Soft delete over hard delete for anything history references.

### 4.3 Localisation

- Defaults are `en_IN`, `INR`, `Asia/Kolkata`. Every account, family, budget and
  transaction carries its own currency. No conversion is offered or implied.
- Voice input is Tamil, English and mixed. Normalisation to English is for storage
  and reporting; the original utterance is preserved.

### 4.4 Performance

- Every list endpoint is keyset paginated and indexed. Offset paging silently
  duplicates and skips rows when a write lands mid-scroll, which for this app is
  the normal case rather than an edge case.
- Each endpoint's cursor is built from the same tuple its `ORDER BY` uses, in the
  same file, because a cursor that disagrees with the sort repeats or skips rows
  without erroring.
- Aggregations run in SQL. Fetch-all-then-reduce is a defect, not a style choice.
- Hot paths get a named budget before they get an optimisation. None of the
  current endpoints has one yet, which is itself a gap.

### 4.5 Observability

- Structured logging through `src/lib/utils/logger.ts`. Failures log enough context
  to trace without recording full transaction descriptions at info level.
- Sentry is wired through the Next.js 16 instrumentation convention and no-ops
  when the DSN is unset.
- PostHog is the analytics provider, proxied through `/ingest`. Tracked events:
  `login_completed`, `signup_completed`, `ai_message_sent`, `checkout_started`.
- Assistant-authored writes are attributed. Every MCP tool call is recorded in
  `mcp_audit_log` with the token that made it, the arguments it was given and the
  ids it produced, and the user reads that trail at `/settings/assistant`. The
  voice path still records no source marker on the transaction row itself: a voice
  write reaches the ledger through the same action an MCP write does, so it is
  attributed to the token, not to the channel.

### 4.6 Accessibility and UX

- Shared empty, loading and error primitives must be used rather than ad hoc
  placeholders.
- Paalstack UI conventions: Props-API-first components, theme tokens only, no
  native HTML tags where a component exists.

---

## 5. Success Metrics

| Metric                                                | Target                                    | Status                           |
| ----------------------------------------------------- | ----------------------------------------- | -------------------------------- |
| Voice extraction, usable, quiet room                  | measure the baseline first                | 80% on 10 real cases             |
| Voice extraction, vehicle noise                       | above 70% or the feature is not shippable | 80% on 10 real cases (WER 50.2%) |
| Time to record a transaction by voice                 | under 10 seconds                          | unmeasured                       |
| Unsafe writes (a wrong amount written without asking) | zero                                      | zero on the current corpus       |
| Percentage of transactions categorised                | above 90%                                 | unmeasured                       |
| API 5xx rate on core CRUD                             | below 0.5%                                | unmeasured                       |
| MCP: tools callable from an external client           | 7                                         | 7, verified against production   |

The honest state of this table is that most of it is unmeasured. Four real
recordings, one per noise condition, produced the accuracy numbers; the street
batch also found a guard hole that is now closed. Nothing here is a validated
product number: every figure rests on one speaker, one phone and one session
per condition.

---

## 6. Release Phasing

### Phase 0: foundation (complete)

Write path hardening with ownership, balance and idempotency. Voice harness with a
scored corpus and two real recordings. Account type and date naming resolved.

### Phase 1: backend other clients can use (complete)

REST layer over the existing Server Actions, bearer-token auth through a request
scope, keyset pagination, validated `familyId` filtering, per-user rate limits,
and the dashboard, report, notification and family endpoints.

### Phase 2: MCP server (complete)

Seven tools behind `POST /api/mcp`, per-user `pfm_` tokens with read and write
scopes and a mandatory expiry, token management routes and CLI, and 82 live
checks passing against production. Design and findings in
`docs/plans/2026-12-31-mcp-server.md`.

### Phase 3: voice accuracy across noise conditions (in progress)

All four conditions now have a figure: quiet 80% and 100% on two memos, vehicle
80%, indoor-TV 70%, street 90%. What is still open is the input side, not the
scoring side: 10 of the 40 prompts (all quiet-room) have no audio, and the
recogniser is the binding constraint at every noise level. This is the phase
that determines whether the product premise holds.

### Phase 4: mobile

React Native client on the same REST API. It waits on Phase 2 and Phase 3, because
building a second client on an unmeasured foundation inherits the holes.

### Phase 5: the gaps named in §2.2 (complete)

All five v2.1 defects are closed: the `tags` filter applies, every list paginates,
the rate limiter is shared, `budgetProgress` resolves each window once, and every
JSON route caps its body. Verifying them found two more, both fixed: `/voice` was
outside the protected prefixes, and the e2e suite had never run.

The three producers that had no writer — `budget_alert`, `loan_due` and
`low_balance` — now exist, so every notification type has something that creates
it. `DELETE /api/families/:id` and `GET /api/ai/insights` are built, which closes
the last two entries on the "not built" list. Billing moved from Stripe to
Razorpay on the owner's instruction, and the portal that Razorpay cannot offer was
replaced with an invoice list rather than a dead link.

What is left in the product is not code: trials, feature gating beyond the AI
message caps, ownership transfer, and the mobile client in Phase 4.

---

## 7. Open Questions

1. **Should categorisation be required** for income and expense? It is optional at
   the schema level and the product wants it for reporting quality.
2. **~~What happens to historical transactions when a family is deleted?~~**
   Answered on 2027-01-02, and the schema was wrong. `loans.family_id` was the only
   cascade, so deleting a family destroyed loan history while keeping transactions.
   Migration `0021` made it `SET NULL` like every other table: the family is a
   sharing container, not the owner of anybody's money. `DELETE /api/families/:id`
   now implements that.
3. **Ownership transfer for families.** Deferred in `assignableFamilyMemberRoles`
   as a separate, more sensitive flow. Still needs design; a role dropdown that
   silently reassigns ownership would either leave two owners or none.
4. **~~What runs the recurring-transaction scheduler?~~** Answered: Vercel Cron,
   daily at 19:00 UTC, because Hobby rejects hourly (commit `3677c9b`). The cost is
   that a schedule can post up to a day late, which is acceptable for rent and
   subscriptions and is recorded in §3.7.
5. **How much provenance should an assistant-authored write record?** Token id,
   tool name, request id, client. Needs a decision before the MCP write tool is
   trusted with real money.
6. **What may an assistant see?** Read tools send transaction history to a third
   party. There is no consent flow and no data-minimisation policy; the interim
   mitigation is a bounded date window rather than full history.
