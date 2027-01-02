# PaalMoney

**Other apps record your money. PaalMoney protects your month.**

A cash-flow guardian for salaried households in India who carry EMIs, card
payments and bills. The home screen answers four questions and nothing else:
what is safe to spend today, what leaves the account next, how low the balance
gets before salary, and the one thing to do about it. Built on Next.js 16
(App Router), React 19, Supabase (Auth + Postgres + RLS), and Drizzle ORM.

Not a generic expense tracker, not business accounting, no loan pushing, no
specific investment advice, no data sale. Subscription-funded, so the user is
the customer.

See [`docs/PRD.md`](docs/PRD.md) for product scope and
[`docs/API_CONTRACT.md`](docs/API_CONTRACT.md) for the REST API contract.

## What it does that a tracker does not

- **Safe to spend today.** Not the balance, and not budget-left. The leftover
  after every committed debit until salary, spread across the days that remain,
  floored at zero. Computed in integer paise, never a float.
- **Bounce risk at T-3 and T-1.** A named debit, a named day, and the exact
  amount to move. The daily cron writes one alert per debit and deduplicates on
  the debit itself, so a rent that stays at risk alerts once a day and not once
  a run.
- **Daily balance forecast to the next salary.** Every point carries a
  confidence: `certain` when the debits are scheduled rows, `estimated` once a
  daily spend allowance is assumed. The UI is not allowed to present the second
  as the first.
- **Obligation calendar.** EMI, card, rent, bill, SIP and insurance in one
  month, from the recurring rows and loans already stored.
- **Debt plan.** Amortisation to the paisa, avalanche and snowball payoff order,
  and a prepay simulator that reports what an extra payment saves and what
  return it is equivalent to. It states the arithmetic and stops; the choice is
  the user's.
- **Weekly verdict in English or Tamil.** The ledger computes the facts first,
  the model only writes the sentences, and every number in its output is
  checked against the facts it was given. An invented number falls back to text
  written from the ledger, and the row records which path ran.
- **Subscription leak audit.** Repeating, stable-amount charges that look unused,
  with a confidence and a reason. Rent, insurance and EMIs are never flagged.
- **Statement import.** CSV and PDF, with a preview that shows the column
  mapping, the totals, the duplicate count and every line it could not read,
  before anything is written. Undo reverses the balances, not just the rows.

## What it does not do yet, and this is the honest limit

The guardian can only warn about money it can see. Today that is what the user typed
or imported: a statement upload, a voice entry, a recurring row. It is not a live feed.

So the sequence is real and worth stating plainly: **PaalMoney plans your month from
what you tell it.** If somebody spends 8,000 over UPI and does not record it, the
forecast is wrong and the app will say the month is clear when it is not. That is a
false negative, and in this product a false negative is worse than silence, because it
moves the blame onto the app that was supposed to be watching.

The three routes to live data, and where each one stands:

| Route | Status |
|---|---|
| Account Aggregator | Not built. Needs an RBI/SEBI/IRDAI/PFRDA-regulated partner; Paalstack is none of those. P2. |
| On-device Android SMS parsing | Not built. The only way to get live UPI data without a regulated partner. Android only, and Play Store policy is the real obstacle. |
| Statement import | Built, and the current answer. A chore, not a feed. |

Until one of the first two lands, the honest claim is "plans your month", not "watches
your account". Do not upgrade that sentence in copy without upgrading the code.

Delivery is also narrower than the alerts deserve. Bounce-risk alerts are written to
the in-app notification table and are visible in the app; there is no push sender, no
WhatsApp provider and no email alert wired up. `push_subscriptions` exists and has no
sender behind it. The daily cron produces the alerts; nothing pushes them to a phone.

## Tech stack

| Layer         | Choice                                                                       |
| ------------- | ---------------------------------------------------------------------------- |
| Framework     | Next.js 16 (App Router, `src/proxy.ts` request proxy)                        |
| UI            | React 19, `@paalstack/react-ui`, Tailwind CSS v4                             |
| Data          | Supabase (Auth, Postgres, RLS), Drizzle ORM                                  |
| Client state  | TanStack Query, Zustand                                                      |
| Validation    | Zod, `@t3-oss/env-nextjs`                                                    |
| AI            | Vercel AI SDK (`ai`, `@ai-sdk/react`) against any OpenAI-compatible endpoint |
| Billing       | Razorpay (Checkout modal, Subscriptions, webhooks)                           |
| Email         | Resend                                                                       |
| Observability | Sentry (errors), PostHog (product analytics)                                 |
| Testing       | Vitest (unit), Playwright (e2e)                                              |

## Getting started

```bash
pnpm install
cp .env.example .env.local   # fill in the required values below
pnpm db:migrate               # apply Drizzle migrations
pnpm dev
```

### Required environment variables

Everything is validated at startup by `src/lib/env.ts`. The app will refuse
to boot with a clear error if a **required** variable is missing:

- `DATABASE_URL` — Supabase Postgres connection string (transaction pooler,
  port `6543`, for the app; session pooler, port `5432`, for
  `drizzle-kit` migrations)
- `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`,
  `SUPABASE_SECRET_KEY` — from your
  [Supabase project's API settings](https://supabase.com/dashboard/project/_/settings/api)

Everything else (AI, Resend, Sentry, PostHog, Razorpay) is **optional** — the
corresponding feature degrades gracefully (returns a clear `502
EXTERNAL_SERVICE_ERROR`/no-ops/logs a dev warning) instead of crashing the
app when unset. See [`.env.example`](.env.example) for the full list with
links to get each key.

## Scripts

```bash
pnpm dev              # dev server (Turbopack)
pnpm build             # production build
pnpm analyze           # production build with the bundle analyzer opened
pnpm start             # run the production build locally
pnpm verify:cashflow <email-or-id>   # print the real forecast for one user from the DB

pnpm lint              # ESLint
pnpm format            # Prettier (write)
pnpm type-check        # tsc --noEmit
pnpm test              # Vitest (unit)
pnpm test:coverage     # Vitest with coverage report
pnpm test:e2e          # Playwright

pnpm db:generate       # generate a new Drizzle migration from schema changes
pnpm db:migrate        # apply pending migrations
pnpm db:studio         # Drizzle Studio (visual DB browser)
```

## Architecture notes

- **Auth boundary:** `src/proxy.ts` (Next.js 16's request proxy — not a
  classic `middleware.ts`) protects routes under `PROTECTED_PREFIXES` and
  redirects unauthenticated requests to `/login`.
- **Authorization:** Row Level Security (RLS) is the source of truth for
  direct Supabase-client reads/writes. Route Handlers that use Drizzle with
  a privileged connection re-check ownership/family-role server-side via
  `requireAuth()` / `requireFamilyRole()` — see `docs/PRD.md` §4.1.
- **Money:** all amounts are `numeric(15,2)` in Postgres; use
  `src/lib/utils/currency.ts` (`roundCurrency`, `sumAmounts`) instead of raw
  floating-point arithmetic anywhere money is computed.
- **AI assistant** (`/assistant`): streaming chat backed by the Vercel AI
  SDK, with server-side tools (`src/lib/ai/tools.ts`) that run SQL
  aggregations over the caller's own data — the model never receives a
  user-controlled `userId`. Rate-limited per day by subscription plan
  (`src/lib/ai/rate-limit.ts`). Aggregation queries are cached 60s per user
  and invalidated immediately (`updateTag`) on any transaction/budget/loan
  write — see `src/lib/ai/cache.ts`.
- **Billing** (`/settings/billing`): Razorpay Subscriptions. The browser
  opens Razorpay Checkout as a modal against a subscription the server has
  already created, so the customer never leaves the page. Two paths can grant
  the plan — the Checkout callback (`/api/subscriptions/verify`, which confirms
  ownership from the subscription's `notes.userId`) and the webhook
  (`/api/webhooks/billing`, which is the source of truth) — and both trust the
  same fact and write the same resolved state, so whichever lands first wins and
  the other is a no-op.
- **No customer portal.** Razorpay has none: there is no hosted page where a
  customer manages their card or downloads invoices. The billing screen lists
  invoices itself, each linking to Razorpay's own invoice page, and changing a
  card on a live mandate is not offered because there is no API for it here.
- **Plans are immutable.** Razorpay has no update or delete for a plan, in the
  dashboard or the API — a wrong one stays in the account forever. A yearly plan
  must be `period=yearly, interval=1`; expressing it as `monthly x 12` is accepted
  and read as twelve _years_, which bills the customer once and then not again for
  a decade. `pnpm billing:check-plans` asks Razorpay what each configured id
  actually is and fails on a mismatch. Run it after changing `RAZORPAY_PLAN_*`.

## Deploying to Vercel

The repo includes a [`vercel.json`](vercel.json) (framework detection,
`pnpm install --frozen-lockfile`, `regions: ["bom1"]` — change this to
whichever region is closest to your Supabase project).

1. Import the repo in the [Vercel dashboard](https://vercel.com/new) (or
   `vercel link` + `vercel --prod` via the CLI).
2. Set every variable from `.env.example` that you want enabled in
   **Project Settings → Environment Variables**, for Production (and
   Preview, if you want feature branches to have AI/Razorpay/etc. too).
   `NEXT_PUBLIC_APP_URL` should be your real production URL — it's used to
   build auth callback URLs.
3. Create four Razorpay Plans (pro/family × monthly/yearly) in
   [Subscriptions → Plans](https://dashboard.razorpay.com/app/subscriptions/plans)
   and set `RAZORPAY_PLAN_*` to their `plan_...` ids. Razorpay bills against a
   plan, not a price, so there is nothing to configure until the plans exist.
4. Create a webhook at
   [Dashboard → Webhooks](https://dashboard.razorpay.com/app/webhooks) targeting
   `https://<your-domain>/api/webhooks/billing`, subscribed to the
   `subscription.*` events, and set `RAZORPAY_WEBHOOK_SECRET` to the secret you
   choose there. It is a **third** secret, not the API key secret.
5. If using Sentry, set `SENTRY_ORG`/`SENTRY_PROJECT`/`SENTRY_AUTH_TOKEN` as
   **build-time** env vars (Vercel → Production & Preview) so source maps
   upload during `next build`.
6. Deploy. `pnpm build` runs `next build` (Sentry-wrapped, PostHog rewrites
   applied automatically via `next.config.ts`).

### Applying migrations

`pnpm db:migrate` works. It did not until 2027-01-02, and the reasons are worth
keeping because they are easy to reintroduce.

The app connects as `app_finance`, which had none of what drizzle-kit needs. Its
first three statements each fail on a different missing privilege, and each
failure looks like a different problem:

| Statement                                              | Needed                                             |
| ------------------------------------------------------ | -------------------------------------------------- |
| `CREATE SCHEMA IF NOT EXISTS "drizzle"`                | `CREATE` on the **database**, not on the schema    |
| `CREATE TABLE IF NOT EXISTS "drizzle"."__drizzle_..."` | `CREATE` on the `drizzle` schema, not just `USAGE` |
| `select ... from drizzle.__drizzle_migrations`         | `USAGE` on `drizzle` plus `SELECT` on the table    |
| the `id` default on that table                         | `USAGE` on `drizzle.__drizzle_migrations_id_seq`   |
| any migration that adds a table                        | `CREATE` on `public`                               |

The trap is that Postgres checks the privilege **before** it honours `IF NOT
EXISTS`. A schema and a table that both already exist still need `CREATE` to be
mentioned in a `CREATE ... IF NOT EXISTS`, so "it already exists" does not save
you and the error names a permission rather than the `IF NOT EXISTS`.

Those grants are in place now. They were applied through the Supabase Management
API, which runs as `postgres`:

```bash
REF=xdthtzywuaaazlfvoqfe
TOKEN="$(cat ~/paalmoney-supabase-access-token.txt)"

curl -s -X POST "https://api.supabase.com/v1/projects/$REF/database/query" \\
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \\
  -d '{"query":"select count(*) from drizzle.__drizzle_migrations;"}'
```

Migrations run through the **session** pooler (port `5432`), not the transaction
pooler the app uses at runtime:

```bash
DATABASE_URL="${DATABASE_URL/:6543/:5432}" pnpm db:migrate
```

#### One limit remains: `app_finance` does not own the tables

`pnpm db:migrate` can read the ledger, create the schema and run DDL in `public`,
but it cannot `ALTER` or `DROP` a table it does not own. Every table is owned by
`postgres`, so a migration that changes an existing table fails with
`42501 must be owner of table ...`. That is what happened applying `0021` on
2027-01-02, and it is not a grant worth widening: `app_finance` owning the tables
would let the app drop its own schema.

So the split is:

| Migration kind                    | How it applies                     |
| --------------------------------- | ---------------------------------- |
| Creates a table, index or type    | `pnpm db:migrate` as `app_finance` |
| Alters or drops an existing table | Management API as `postgres`       |

Both write the same ledger row, so `db:check-migrations` sees them identically.
A hand-applied migration needs its `sha256` and its journal `when` written into
the ledger inside the same transaction, as the SQL below shows:

```sql
begin;
-- The id sequence can lag max(id) after a hand-applied migration.
select setval('drizzle.__drizzle_migrations_id_seq',
              (select max(id) from drizzle.__drizzle_migrations));
-- ... the migration's statements, split on `--> statement-breakpoint` ...
insert into drizzle.__drizzle_migrations (hash, created_at)
values (encode(sha256(<file body as bytes>), 'hex'), <journal "when">);
commit;
```

A wrong hash makes drizzle think the migration never ran and re-apply it later, so
copy it from `sha256sum` rather than retyping it.

### Running the tests that need a database

`pnpm test` runs everything, and 43 of those tests want a real Postgres: the
limiter is a table with an upsert, the cursor suites walk real rows, and the
cross-tenant integration tests replay an exploit against the real mutation SQL.
Without a database they skip, which is how CI ran them for months.

```bash
docker run -d --name pf-ci-pg -e POSTGRES_PASSWORD=test \
  -e POSTGRES_DB=ratelimit -p 55432:5432 postgres:16-alpine

URL=postgresql://postgres:test@127.0.0.1:55432/ratelimit

# A bare Postgres has no `authenticated` role and no `auth.uid()`, both of which
# every RLS policy needs. This adds them.
psql "$URL" -v ON_ERROR_STOP=1 -q -f scripts/ci-db-bootstrap.sql

DATABASE_URL="$URL" pnpm db:migrate

RATE_LIMIT_TEST_DATABASE_URL="$URL" TEST_DATABASE_URL="$URL" pnpm test
```

Two variable names, one database. The limiter and cursor suites read
`RATE_LIMIT_TEST_DATABASE_URL`; the integration tests read `TEST_DATABASE_URL`.
Set both or half the SQL tests skip silently.

CI does all of this in the `Unit tests` job, then asserts the skip count is zero,
because a suite that skips still exits green.

### Checking for drift

```bash
pnpm db:check-migrations
```

Compares `drizzle.__drizzle_migrations` to the files by hash, and exits `0` when
they agree, `1` when they do not, and `2` when it could not read the ledger. The
three codes are distinct on purpose: CI reports `2` as a configuration problem,
because a missing secret and a broken schema need opposite fixes.

It runs in CI as the `Schema drift` job and needs the
`SUPABASE_DB_URL_SESSION` repository secret.

**Never edit a migration that has already been applied.** Drizzle matches on
hash, so an edited file is treated as a new migration and re-applied against a
database that already has it, while the change you actually made is never
applied at all. A change to an applied migration is a **new** migration.

That rule is not theoretical here. Seven migrations in this repo were edited after
they ran, on or around 2026-07-09, before the files were committed. Their
`REVOKE ... FROM PUBLIC` statements for the `SECURITY DEFINER` helpers in `public`
never landed, so those functions stayed executable by `anon` until `0020` closed
it. The database otherwise matched the files: every policy, enum and function
body was checked by hand.

`src/lib/db/migrations/known-divergent.json` records those seven by their actual
ledger hash so the check can tell a known accident from new drift. A new mismatch
is never added to it.

### Production readiness checklist

- [ ] `DATABASE_URL` points at the Supabase **transaction pooler** (port
      `6543`), not the session pooler, for the deployed app.
- [ ] `pnpm db:check-migrations` exits `0` against production. CI runs it as the
      `Schema drift` job, which needs `SUPABASE_DB_URL_SESSION`; CI does not
      apply migrations, only checks them.
- [ ] Supabase RLS policies are enabled on every table holding user data
      (already true for tables shipped in migrations `0001`–`0010`; verify
      before adding new tables).
- [ ] Sentry DSN set for both `SENTRY_DSN` (server) and
      `NEXT_PUBLIC_SENTRY_DSN` (client) if you want error monitoring;
      confirm a test error shows up in the Sentry project after first deploy.
- [ ] PostHog key set (`NEXT_PUBLIC_POSTHOG_KEY`) if you want analytics;
      confirm events appear (`login_completed`, `signup_completed`,
      `ai_message_sent`, `checkout_started`, `subscription_cancelled`).
- [ ] Razorpay is in **live mode** keys (not test mode), the four
      `RAZORPAY_PLAN_*` ids belong to live-mode plans, and the webhook is
      registered against the production URL with the live signing secret. A
      test-mode plan id with a live key fails at checkout with a confusing
      "plan does not exist" rather than an auth error.
- [ ] `AI_API_KEY` set with a provider/model you're comfortable paying for
      (or a free-tier model) — verify the per-plan daily message caps in
      `src/lib/ai/rate-limit.ts` match your intended cost ceiling.
- [ ] `RESEND_API_KEY` + a verified sending domain if you want family
      invite emails to actually deliver (invites still work without it —
      an accept link is always returned — email is best-effort).
- [ ] Run `pnpm lint && pnpm type-check && pnpm test:coverage && pnpm build`
      locally (or trust CI — `.github/workflows/ci.yml` runs all four) before
      merging to `main`.
- [ ] `pnpm analyze` reviewed at least once to confirm no unexpectedly heavy
      client bundle regressions (`recharts` is intentionally lazy-loaded via
      `src/components/charts/index.tsx` — keep new heavy client deps behind
      `next/dynamic` too).

## Known issues

- **Windows + pnpm local builds:** `next build` (Turbopack) can fail to
  resolve `@paalstack/react-ui`'s bundled font files inside
  `src/styles/globals.css` with a `Module not found` error referencing an
  absolute Windows path into pnpm's virtual store
  (`node_modules/.pnpm/...`). This is a path-resolution quirk specific to
  Windows drive letters + pnpm's symlinked store + Tailwind v4's CSS
  bundling of `@font-face` URLs — it does not reproduce on Linux (CI,
  Vercel). If you hit it locally on Windows, `pnpm dev` is unaffected;
  work around production builds via WSL, Docker, or a Linux CI run.

## CI

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every push to
`main` and every PR: lint → type-check → unit tests (with coverage
uploaded as an artifact) → build. It uses placeholder env vars +
`SKIP_ENV_VALIDATION=true` since CI never talks to a real database or
provider — this only bypasses env validation, not the actual application
logic being built/tested.
