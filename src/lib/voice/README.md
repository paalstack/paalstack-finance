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

## Scope: Tamil and English

Decided 2026-12-30, on the owner's instruction: he does not speak Hindi or
Telugu. A case in a language he cannot check is a number he cannot act on, so
Hindi and Telugu are **deferred**, not deleted.

|                   | In scope                 | Deferred      |
| ----------------- | ------------------------ | ------------- |
| Languages         | English, Tamil, Tanglish | Hindi, Telugu |
| Eval cases        | 28                       | 5             |
| Recording prompts | 40                       | 0             |

Tanglish counts as in scope because that is how Tamil speakers actually talk
about money. "Petrol ku 200 ruba kuduthen" is the target user, not an edge case.

The deferred cases still run and still pass, and the unit tests still cover
Devanagari and Telugu script. Widening the scope later is adding cases back to
the corpus and recording them, not a rewrite.

## Current results

Measured on the in-scope set, four consecutive runs on
`nvidia/nemotron-3-ultra-550b-a55b:free`:

| Metric                    | Written text (28 cases)             | Real speech (7 cases) |
| ------------------------- | ----------------------------------- | --------------------- |
| usable                    | 96.4% (27/28), stable across 4 runs | 100% (7/7)            |
| amount correct            | 100% (28/28)                        | 100% (7/7)            |
| unsafe writes after guard | 0                                   | 0                     |

The real-speech set is 7 cases because that is how many in-scope lines were in
the one recording, and because two pairs of lines were read without a pause and
merged into single segments. Seven cases cannot distinguish 90% from 100%; treat
that column as "nothing is broken yet", not as an accuracy figure.

The single text failure is `gap-02` ("Amazon 1500"), where the model guesses
`type: expense` on an utterance that never states a direction. The guard turns
that into a clarifying question, which is why it is 0 unsafe writes and not a
ledger corruption.

## Two failure modes this harness found that no amount of prompting fixed

**1. A spoken number word at the wrong magnitude.** From the first recording:

| Said                    | Extracted | Error      |
| ----------------------- | --------- | ---------- |
| వెయ్యి ఐదు వందల (1,500) | 100       | 15x low    |
| डेढ़ हज़ार (1,500)      | 1,000     | 33% low    |
| లక్షన్నర (1,50,000)     | 1,00,000  | 50,000 low |

None raised an error. All would have posted, because the guard only checked that
an amount was positive and plausible. Plausibility is not support. Now
`amount-check.ts` re-derives the numbers the speaker could have said and refuses
a write that matches none of them, naming what it did hear instead.

**2. A provider failure scored as a model failure.** A scoped run reported 85.7%
with two cases failing as "expected object, received null" — the request never
returned a payload. That is a transport problem wearing a model's clothes. Those
cases are now recorded as `errored` and excluded from the score, then reported
separately so a run with many of them is obviously untrustworthy rather than
quietly pessimistic. The same commit re-ran at 96.4%.

## Why there are two numbers and they must never be merged

- **recognition WER** — did the machine hear the right words. faster-whisper
  `large-v3`, locally, so it is the same recogniser on every run.
- **extraction accuracy** — given what was heard, did the extractor get the
  transaction right.

A single "voice accuracy" figure tells you nothing about whether to fix the
recogniser or the extractor. A model at 98% indoors and 78% on a scooter is a
78% product, because people record expenses walking to the car.

Word error rate also understates the failure that matters. "500" heard as "5000"
is one word wrong in seven, which reads as 14% WER, and is a ten-times-wrong
balance. Every run reports number survival separately.

## The honest caveat, which is still large

The written-text column is engineer-written clean text, and the real-speech
column is 7 cases from one quiet-room recording. Neither is a validated accuracy
number.

To make it one: record the four condition batches in
`voice-recordings/README.md` — quiet, street, vehicle, indoor-tv — ten lines
each. The vehicle batch is the one that decides viability, because that is where
people actually record.

## Adding a case

Add to `evalCases` in `src/lib/voice/eval-cases.ts`. Every case needs a
`referenceDate` and a fully specified `expected`, including the fields you expect
to be null. A null in `expected` is an assertion that nothing should be invented
there, and the scorer reports a `false-fill` when the model invents one.
