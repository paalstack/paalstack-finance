# Voice extraction eval

The number this produces decides whether voice capture is viable. It is the
first thing to run and the last thing to argue about.

## Why it exists

The PRD says "test transaction extraction accuracy" without a target and
without a ground truth set. That is the whole product sitting in an adjective.
Voice either clears roughly 95% on amounts and dates, or users learn to stop
speaking and type instead. This harness is how you find out which one you have
before building a mobile app on top of it.

## Run it

```bash
pnpm voice:eval --dry              # no API key needed; proves the harness works
pnpm voice:eval                    # live, against the configured provider
pnpm voice:eval --filter=ta-       # Tamil cases only
pnpm voice:eval --limit=5          # quick smoke
pnpm voice:eval --concurrency=3    # parallel requests
pnpm voice:guard-check             # replay the guard over the newest run
```

`--dry` returns the reference answer for every case, so it must score 100%. If
it does not, the scorer or the schema is inconsistent and the live number means
nothing.

## What "usable" means

A case is usable when every critical field is right _and_ the clarification
decision is right. Critical fields are `type`, `amount`, `currency`, `date`.

`merchant`, `item`, `payment_method` and `category` are scored but not critical.
A missing shop name annoys a user. A wrong amount, or the wrong day, makes them
stop trusting the ledger.

## Two guards, and why both exist

**The model** produces the extraction. **The guard** (`src/lib/voice/guard.ts`)
decides whether that extraction may be written.

The guard does not trust `needs_clarification`. It re-derives the decision from
the utterance, because the eval found a class of error the model makes with
confidence: given "Amazon 1500" it returns `type: "expense"` even though the
speaker never said whether money left or arrived. Prompting harder moved the
number by nothing. A deterministic check on the utterance itself closes it.

`pnpm voice:guard-check` reports the only outcome that matters:

```
UNSAFE WRITES: 0
```

An unsafe write is a case where the reference answer says the ledger should not
have been touched, and the guard allowed a write anyway.

## Current results

31 cases, four consecutive runs on `nvidia/nemotron-3-ultra-550b-a55b:free`:

| Metric                      | Value                               |
| --------------------------- | ----------------------------------- |
| usable                      | 96.8% (30/31), stable across 4 runs |
| critical fields             | 99.2%                               |
| amount accuracy             | 100%                                |
| schema-valid output         | 31/31                               |
| unsafe writes (after guard) | 0                                   |

The one model failure is `gap-02` ("Amazon 1500"), which the guard turns into a
clarifying question.

## The honest caveat, which is large

These 31 utterances were written by an engineer to cover known failure modes.
They are clean text. They are not recordings of real people speaking Tamil over
a scooter engine, and an accuracy score against them is an upper bound.

**This is a working harness, not a validated accuracy number.** To make it one:

1. Record 100 to 200 real utterances from real people: Tamil, Tanglish, English,
   background noise, mumbling, self-corrections ("200, no wait, 250").
2. Hand-label the correct extraction for each.
3. Replace the cases in `src/lib/voice/eval-cases.ts`, keeping the shape.
4. Run it. The number that comes back is the one that decides the roadmap.

Until that happens, treat 96.8% as "the pipeline works end to end", not as a
promise about the product.

## Adding a case

Add to `evalCases` in `src/lib/voice/eval-cases.ts`. Every case needs a
`referenceDate` and a fully specified `expected`, including the fields you expect
to be null. A null in `expected` is an assertion that nothing should be invented
there, and the scorer reports a `false-fill` when the model invents one.
