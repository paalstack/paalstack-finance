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

Scored on the in-scope set, per condition, never blended. The condition column is
the one that matters: a quiet room measures the ceiling, and the product lives
outdoors.

| Condition | Recording         | Cases | usable | amount intact | WER   | wrong amounts |
| --------- | ----------------- | ----- | ------ | ------------- | ----- | ------------- |
| quiet     | first memo (75s)  | 7     | 100%   | 7/7           | —     | 0             |
| quiet     | second memo (49s) | 10    | 80%    | 8/10          | —     | 0             |
| vehicle   | memo 4 (46s)      | 10    | 80%    | 8/10          | 50.2% | 1             |
| indoor-tv | 10 files          | 10    | 70%    | 8/10          | 71.7% | 0             |
| street    | 10 files          | 10    | 90%    | 9/10          | 53.6% | 1             |

Written text, 28 cases: 96.4% usable, amount 28/28, 0 wrong amounts.

The vehicle batch is the first non-quiet measurement, and the first one where the
recogniser is the binding constraint rather than the extractor:

- **WER 50.2%.** Masked WER 43.7% (numbers collapsed), literal WER 98% (script
  compared without romanisation). The gap between masked and literal is script,
  not sound: whisper answered two Tamil lines in Telugu script and one Tanglish
  line in Tamil script. Extraction still got 8/10, which is why WER alone would
  have overstated the damage.
- **Both failures are destroyed numbers.** "Paid 450" became "Paid $4.50", and
  "Petrol 250 ruba poten" became "பெற்றோளுக்கு 29 ரூபா போட்டேன்" (petrol heard as
  parents, 250 heard as 29). The first was caught: the guard asked, because 4.50
  has paise. The second was written as 29.
- **That second one exposed a metric defect, now fixed.** The eval counted
  "unsafe writes" only when a line that needed a question was written anyway. It
  never compared the written amount against the spoken one, so writing 29 for 250
  scored zero unsafe writes. The eval now reports both, and exits non-zero on
  either. The guard's remaining hole is real and named: an amount that is a
  plausible whole number for the _transcript_ passes, because the guard's only
  evidence is the transcript. Recovering the spoken 250 needs the audio, not a
  better prompt.

## The transcription provider, and two defects it exposed

Voice capture is wired to `/voice` through `/api/voice/transcribe` and
`/api/voice/commit`. The recogniser is separate from the chat provider because
OpenRouter and NVIDIA NIM serve no `/audio/transcriptions` endpoint.

Measured on 30 committed recordings against Groq's `whisper-large-v3`:

| Attempt                             | Wrong script | Amount intact                  |
| ----------------------------------- | ------------ | ------------------------------ |
| auto-detect, with an English prompt | 7/23         | 21/30                          |
| auto-detect, no prompt              | 0/30         | not re-scored, quota exhausted |

**Defect 1: auto-detect guesses the wrong Indian language.** Tamil clips were
returned as Kannada or Telugu, English clips as Telugu, in that script:

```
"எண்ணூறு ரூபாய் மின்சார பில் கட்டினேன்"   ->  ಎನ್ನೂರು ರೂಬಾಯ್ ಮಿಂಸಾರಬಿಲ್ ಕಟಿನೆನ್
"I paid 250 rupees to the auto driver" ->  పిక్టి రూపిస్ కాస్ టూదా ఆటో డ్రివర్
```

The fix is in `transcribe.ts`: the text is classified by script, and an
out-of-scope script or an empty result is retried with `language: 'ta'`, then
`'en'`. The extra call only happens on cases that already failed.

The SDK's own `language` field is not used for this decision. `@ai-sdk/openai`
maps the provider's language name through a fixed table that has `tamil` and
`kannada` but not `telugu`, so a Telugu detection arrives as `undefined` and is
indistinguishable from "not detected".

**Defect 2: an English prompt makes Whisper translate instead of transcribe.**
A prompt naming the domain and the rupee vocabulary was in the first version. It
caused the model to return Tamil lines in English:

```
prompt present:  "I have paid Rs. 800 in the minicab."
prompt removed:  "800 ரூபாய் மின்சாரபில் கட்டினேன்"
```

That breaks the guard's central check, which is whether the extracted amount
appears in the speaker's own words. A translation rewrites those words, so the
guard would be verifying a sentence nobody said. The prompt was removed, not
tuned.

**Not verified**: the amount-intact number after removing the prompt. Groq's free
tier caps `whisper-large-v3` at 100 requests per day and the probe exhausted it.
`pnpm voice:verify-asr` re-runs the same 30 files and prints per-file amounts,
attempts and the retry count.

## The street batch, and the hole it found

Ten files, one line each, recorded on the street. 90% usable, amount intact 9/10,
WER 53.6%. The best outdoor number so far, and it needed no tuning: the
recogniser handled steady traffic noise better than it handled a television,
which is what the indoor-tv result predicted.

Two things from this batch matter more than the 90%.

**The guard wrote a number that was not said, and nothing caught it.**
"ஆயிரம் ரூபாய் மருந்து வாங்கினேன்" (a thousand rupees of medicine) was recognised
as "ஆயரும் ரூபாய் ...", where ஆயிரம் (thousand) became a non-word. The transcript
therefore named rupees and carried no figure at all. The extractor returned 6.
`checkAmountSupported` found no number to compare against and passed it, on the
reasoning that a numberless transcript is `missing_amount`'s problem, and 6
rupees of medicine was written.

That reasoning holds only while the extracted amount is null. When the transcript
has no number anywhere and the extractor returns one anyway, the figure is not a
misreading, it is an invention, and no downstream check can contradict it because
there is nothing there. The guard now refuses that shape with a new reason,
`unverifiable_amount`, and asks. It is the same failure class as the vehicle
batch's 29-for-250, with a different cause: there the transcript held a wrong
number, here it held no number.

**One amount is still lost in a way the guard cannot see.**
"Electricity bill ku 1100 ruba pay pannen" was recognised as
`எலைக்ஸிட்டிரி பிள்ளுக்கு ஆயிருத்தினூரு ரூபா` — the Tamil number word for 1100
where 1100 was never spoken as digits. The extractor still returned 1100, which
is correct, but it got there by reading a Tamil number word rather than a digit,
and a recognition failure on that word would have been invisible. It happens to
have survived. That is luck, not a guarantee, and it is why numbers intact is
9/10 rather than 10/10.

## The indoor-tv batch, and why 70% overstates it

Ten separate files, one line each, TV playing in the room. 70% usable, exactly
the PRD's floor, with 0 wrong amounts actually written.

That last number is not a clean win, and the reason is worth reading before
anyone quotes 70% anywhere.

- **WER 71.7%**, masked 58.9%, literal 140.5%. A literal score above 100% means
  the recogniser produced more tokens than the speaker said. It translated most
  English lines into Telugu or Tamil script: "I spent 1,500 rupees on dinner
  yesterday" came back as `ఇస్పెండ్ 1500 రూపిస్ అం డిన్నార్ ఇస్టేడీ`. Extraction
  still recovered the amount and direction, which is why usable held up while
  WER collapsed.
- **One line was destroyed entirely.** "I paid 20 dollars for coffee" came back
  as `நான் காபியில் 20 வணக்கம் கொடுக்கிறேன்`, the extractor returned no
  transaction at all, and the guard rejected it. A rejection is the right answer
  to unparseable input, and it is also a lost recording.
- **The guard turned four bad amounts into questions.** 5,000 was heard as 5.5,
  180 as 150, and two lines lost their direction marker entirely. The guard asked
  on all four rather than writing them, which is why `wrong amounts` is 0 here
  against 1 for the vehicle batch. **A 0 in that column means the guard caught
  them, not that the recogniser was right.**
- **The one real win is direction.** r-ta-10, `என் சம்பளம் ஐம்பதாயிரம் ரூபாய்
வந்தது`, is the exact line class that failed in the first quiet memo: a salary
  heard as a short number. Here the recogniser produced `50000` and the extractor
  read it as income. That is the earlier fix holding under noise.

The second quiet memo is the one that earned its keep. It found a guard hole that
the first one missed entirely.

## The finding that mattered: every failure was income

Second memo, ten lines, all in scope:

| Type    | Cases | Passed |
| ------- | ----- | ------ |
| expense | 8     | 8      |
| income  | 2     | 0      |

Not a coincidence and not a model quirk. Both income lines failed the same way:

| Said                                 | Recogniser heard         | Posted as |
| ------------------------------------ | ------------------------ | --------- |
| "I received 50,000 rupees as salary" | "I received 5000 rupees" | 5,000     |
| "Salary 45000 ruba vandhathu"        | "சேலரி 45.5 ரூபா வந்தது" | 45.5      |

The first one was an **unsafe write**: 5,000 is a number the transcript
genuinely contains, and it sat under the old 10,000 read-back threshold, so
nothing asked. A salary recorded 45,000 short, silently.

That asymmetry is now encoded rather than described. An expense error is
self-correcting because the user watches the balance fall. A short income is
not: nobody double-checks a salary credit that looks plausible, and the error
surfaces at month end with nothing to trace it to. So income is read back from
₹1,000, expenses from ₹10,000.

The second one is caught by a separate rule. 45.5 is a fractional amount, which
in a ledger of rupees and paise means a misread number, not a real one, so the
guard asks.

## Two failure modes this harness found## Two failure modes this harness found that no amount of prompting fixed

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

**2. A number that is a fragment of the number spoken.** "Two thousand five
hundred" is 2500, and also a mention of 2000 and 500. An extractor that returns
2000 has picked up a group of the number rather than invented a value, so the
plain support check cannot see it. `numberParts` reports the composed groups and
the guard asks when the amount is one of them but not the total.

**3. A provider failure scored as a model failure.** A scoped run reported 85.7%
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

The written-text column is engineer-written clean text. The real-speech numbers
now cover two conditions: 17 quiet-room cases and 10 vehicle cases. Still not a
validated accuracy number: one memo per condition is one speaker, one device and
one vehicle.

What is still missing, named rather than implied: 10 of the 40 prompts have no
audio, and every number here rests on one speaker, one phone and one recording
session per condition. All four conditions now have a figure, and the pattern
across them is the finding: the extractor holds up (24 of 30 amounts recovered
even at 72% WER) and the recogniser is what degrades. Noise type matters less
than expected. The TV batch is the worst at 70%, and competing speech is the
reason.

Record the remaining lines one file per line, not one memo per batch:
`python3 scripts/voice-ingest.py --condition <c> --position <n> <memo>` converts
each, `python3 scripts/voice-transcribe-pending.py` transcribes them in one pass,
and `pnpm voice:record-eval` scores. The per-line route exists because the
splitter's labelling is the weakest link in the measurement, not the extractor.

## Adding a case

Add to `evalCases` in `src/lib/voice/eval-cases.ts`. Every case needs a
`referenceDate` and a fully specified `expected`, including the fields you expect
to be null. A null in `expected` is an assertion that nothing should be invented
there, and the scorer reports a `false-fill` when the model invents one.
