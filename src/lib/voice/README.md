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

## The transcription provider, measured

Voice capture is wired to `/voice` through `/api/voice/transcribe` and
`/api/voice/commit`. The recogniser is configured separately from the chat
provider (`TRANSCRIBE_BASE_URL`, `TRANSCRIBE_API_KEY`, `TRANSCRIBE_MODEL`)
because OpenRouter and NVIDIA NIM serve no `/audio/transcriptions` endpoint.

Every candidate below was run over the same 30 committed recordings, scored on
the number the speaker said rather than on how the text looks.

| Recogniser                     | Where          | Amount intact | Per clip | Notes                                                 |
| ------------------------------ | -------------- | ------------- | -------- | ----------------------------------------------------- |
| `gemini/gemini-transcribe-1`   | OmniRoute      | **27/30**     | ~1.0s    | Best. Correct Tamil script, correct English.          |
| `whisper-large-v3`             | Groq free tier | 21/30         | ~2s      | 100 requests/day cap.                                 |
| `faster-whisper large-v3` int8 | local CPU      | not scored    | ~36s     | Accuracy reference, far too slow to iterate on.       |
| `faster-whisper small` int8    | local CPU      | not scored    | ~12s     | Loads in 25s, decode 5s. Slower than the hosted call. |
| `tinyasr` two packs            | local CPU      | 21/30         | ~0.5s    | Fast, loses one digit on some amounts. See below.     |

The measured run through the app's own code path
(`pnpm voice:verify-asr`, which goes through `transcribeAudio` including the
retry ladder) is `usable 30/30, amount intact 27/30, needed a retry: 1`. The one
retry fired on `r-ta-12`, which came back in Malayalam first and recovered as
correct Tamil.

### Why not the local models

`faster-whisper` is already installed and large-v3 is already in the Hugging Face
cache, so it costs nothing to run. It is also 36 seconds per clip on this box,
which makes a 30-file pass an 18-minute job and iteration impossible.

`tinyasr` is the interesting one: 24 seconds for all 30 files, roughly 25x faster
than large-v3, and Tamil amounts came through intact. Its models are language
_packs_, and a pack is fixed when the `Model` is constructed, so serving Tamil
and English means loading two: `ta-te-kn-ml` and `en-es-it-pt`. Feeding English
to the Tamil pack is what produces the failures below, and it is a
configuration mistake rather than a model limit:

```
"I paid $20 for coffee."     ->  Kannada script     (English sent to ta-te-kn-ml)
"I paid 1200 rupees petrol"  ->  Malayalam script    (same)
```

`scripts/tinyasr-transcribe.py` picks the pack per clip and passes the language
explicitly, which is what the measurement in the next section uses. It stays a
candidate rather than the default: correct script is not the same as correct
amount, and the amounts are where it loses to the hosted option.

`scripts/local-asr-server.py` serves `faster-whisper` behind the same
OpenAI-compatible endpoint (`pnpm voice:asr-server`) for offline work. It accepts
`prompt` and ignores it deliberately: see below.

### Two defects the recordings exposed

**Auto-detect picks the wrong Indian language.** Against Groq, Tamil clips came
back as Kannada or Telugu and English clips as Telugu, transcribed in that
script:

```
"எண்ணூறு ரூபாய் மின்சார பில் கட்டினேன்"   ->  ಎನ್ನೂರು ರೂಬಾಯ್ ಮಿಂಸಾರಬಿಲ್ ಕಟಿನೆನ್
"I paid 250 rupees to the auto driver" ->  పిక్టి రూపిస్ కాస్ టూదా ఆటో డ్రివర్
```

7 of 23 completed cases. `transcribeAudio` now classifies the returned text by
script and retries with `language: 'ta'`, then `'en'`, when the result is out of
scope or empty. The extra call only happens on cases that already failed.

The SDK's own `language` field cannot drive that decision: `@ai-sdk/openai` maps
the provider's language name through a table with `tamil` and `kannada` but no
`telugu`, so a Telugu detection arrives as `undefined`, indistinguishable from
"not detected". The script of the text is a fact about the output.

**An English prompt made Whisper translate instead of transcribe.** The first
version sent a prompt naming the domain and the rupee vocabulary. It turned the
Tamil electricity-bill line into "I have paid Rs. 800 in the minicab". With the
prompt removed, the same file returns correct Tamil. A translation rewrites the
speaker's words, which is exactly what the guard checks against, so the prompt
was removed rather than tuned.

## The guard's remaining hole, now measured

The three amount misses in the 27/30 run, and what the guard does with them:

| Case       | Said | Transcribed | Guard | Outcome              |
| ---------- | ---- | ----------- | ----- | -------------------- |
| `r-tan-09` | 900  | 90          | write | **posts 90**         |
| `r-tan-08` | 250  | 290         | write | **posts 290**        |
| `r-tan-12` | 180  | 150         | ask   | caught, wrong reason |

Two of three wrong amounts would reach the ledger silently. This is the same hole
the street batch found, and it is structural: the guard's only evidence is the
transcript, and 90 is a perfectly plausible number inside "டயப்பருக்கு 90 ரூபாய்
செலவு". Recovering the spoken 900 needs the audio, not a better prompt.

Until that is solved, voice capture is not safe for unattended use on amounts
where a digit can vanish. The read-back screen exists for exactly this, which is
why `/api/voice/commit` refuses a write the user has not been shown.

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

## The malformed number, which is a guard rule now

Transcribing the pack with tinyasr produced three numbers that lost a digit and
kept their comma. A comma is a thousands separator and both groupings end in
three digits, so `22,00` is not a number:

| Said                      | Heard   | Posted | Before the fix |
| ------------------------- | ------- | ------ | -------------- |
| HDFC home loan EMI 22,000 | `22,00` | 2,200  | written        |
| 12,000 on baby diapers    | `12,00` | 1,200  | written        |
| got 5,000 from Ramesh     | `5,00`  | 500    | written        |

All three parsed cleanly, appeared in the transcript, and passed
`checkAmountSupported`, because the damaged string really is a number the
transcript contains. The evidence is wrong and no downstream check can tell.

`hasMalformedGrouping` in `amount-check.ts` refuses that shape, and the guard
asks with `malformed_grouping` instead of writing. It is deterministic, needs no
model, and holds for any recogniser that formats numbers. Unsafe writes on this
batch went from 6 to 4.

The four that remain are digit drops with no structural signature:

| Said                | Heard   | Posted |
| ------------------- | ------- | ------ |
| Electricity 1100    | `100`   | 100    |
| Petrol 250          | `29`    | 29     |
| Diapers 900         | `90`    | 90     |
| Saravana Stores 450 | `fifty` | 50     |

Nothing in the transcript separates those from a correctly heard smaller
number. That is the limit of a transcript-only guard, and it is why the lever
here is the recogniser, not a smarter rule.

### A second recogniser as an agreement check

Across the 30 clips, whisper and tinyasr returned the same amount on 22. Of the 8
they disagreed on, 6 were cases where whisper had the right amount and tinyasr
was off by exactly one digit; in the other 2 neither was right. Decoding twice
and asking on disagreement would catch those 6, at the cost of a second decode
per transaction and a question on every genuine disagreement. Worth measuring
before anyone builds it.

### What this batch did not measure

Language was forced per clip from `prompts.json`, not detected. tinyasr's own
detection only picks among the languages in the loaded pack, so a
`language match: 30/30` line from this run means nothing, and detection is
unmeasured for this recogniser.

## IndicConformer, run locally on CPU

AI4Bharat's IndicConformer is the model this product should have been measured
against from the start, because it is the only candidate trained on Indian
languages rather than adapted to them.

```bash
~/.venvs/indicconformer/bin/python scripts/indicconformer-transcribe.py --out=/tmp/ic.json
pnpm voice:asr-eval --asr=/tmp/ic.json
```

### What it costs to run

| Checkpoint        | Size   | Load | Per clip     | Peak RSS |
| ----------------- | ------ | ---- | ------------ | -------- |
| multilingual 600M | 2.4 GB | 411s | not run      | 5.5 GB   |
| Tamil large       | 500 MB | 29s  | 0.25 to 1.0s | 1.8 GB   |

On a 6 vCPU i7-1255U with no GPU, decode is fast enough to be irrelevant. Load
is the constraint: the multilingual file takes seven minutes and holds 5.5 GB,
which on a 9.7 GB box shared with other services is the reason it is not a
request-path option as shipped. A long-lived server process would pay that once.

Getting it to load at all took a dozen pins, all recorded in the script's
docstring. Two are not optional: NeMo 1.23 imports `torch.jit.script`, which
torch 2.16 moved, and the `multilingual` tokenizer type exists only in
AI4Bharat's NeMo fork, so the PyPI `nemo_toolkit` cannot load these checkpoints
at all.

### The multilingual checkpoint has no English

This is a fact about the file, not a configuration mistake. Its tokenizer
carries 22 Indic languages and no `en`, so `language_id='en'` raises
`KeyError: 'en'` in the CTC decoder. A Tanglish clip can be forced through the
Tamil head; an English clip cannot. So this model cannot replace the current
recogniser on its own, and a deployment would need it beside Whisper or a hosted
model.

### The result that matters: it keeps amounts as words

Tamil large, 19 Tamil and Tanglish clips:

| Metric                  | Value         |
| ----------------------- | ------------- |
| usable                  | 15/19 (78.9%) |
| amount field            | 15/19         |
| unsafe writes           | **0**         |
| would write / would ask | 12 / 7        |

Recognition WER reads 51.8% and numbers intact 10/19, and both of those numbers
are wrong about this model for one reason: **it writes amounts as Tamil number
words, not digits.** `ஆயிரம்` for 1000, `இருபத்தந்துயிரம்` for 20000. A
digit-string comparison scores every one of those as a lost number, and a WER
computed against a Tanglish reference scores a correct Tamil transcript as
100% error.

The extractor reads the words and gets the amount right, which is why the field
accuracy is 15/19 while `numbers intact` read 10/19. **The metric, not the model,
was the thing that failed here.** `numberSurvives` now accepts a spoken word for
the amount, reusing the same lexicon the guard uses, and the number moved to
**16/19**. The three that still fail are the three real ones, below.

**Corrected 2027-01-02, and the first version of this section was wrong.** It
claimed the model recovered both amounts that Whisper and tinyasr destroyed.
It recovered one:

| Clip       | Said | IndicConformer                    | Whisper | tinyasr |
| ---------- | ---- | --------------------------------- | ------- | ------- |
| `r-tan-08` | 250  | `இரநூத்தம்பது` = 250, correct     | 29      | 29      |
| `r-tan-09` | 900  | `தொண்ணூறு` = **90**, wrong by 10x | 90      | 90      |

`தொண்ணூறு` is ninety. The claim came from reading the extractor's 900 as if it
had been read off the transcript, when the extractor had 90 in front of it and
returned 900 anyway. 250 is real and is the failure class this README has
carried since the vehicle batch. 900 is not, and the guard asks on it
(`unsupported_amount`, because the lexicon reads 90 from that transcript).

That is worth more than the win it looked like: on this clip the extractor
invented a ten-times-larger number from a correct transcript, which is a new
failure mode rather than a fixed one.

### Six numeral spellings the guard did not know

The first run through the guard asked on 12 of 19 clips, and six of those were
the lexicon's fault, not the model's. `amount-check.ts` was written from the
recording pack's own word forms, which is circular: it only knew the spellings
the prompt author used.

| Heard        | Standard         | Value |
| ------------ | ---------------- | ----- |
| ஐநூறு        | ஐந்நூறு          | 500   |
| எட்நூறு      | எண்ணூறு          | 800   |
| இரநூறு       | இருநூறு          | 200   |
| அறுபது       | absent           | 60    |
| தொண்ணூறு     | absent           | 90    |
| நூத்தம்பது   | நூற்று ஐம்பது    | 150   |
| இரநூத்தம்பது | இருநூற்று ஐம்பது | 250   |
| அஞ்சரை       | ஐயாயிரம்         | 5000  |
| ஆயிரத்த      | ஆயிரம்           | 1000  |
| நூற்று       | நூறு             | 100   |

**Corrected 2027-01-02:** the last two rows were listed here before they were in
the code. Checking each row against `spokenNumbers` showed `ஆயிரத்த` tokenising
to nothing - so `ஆயிரத்த ரூபாய்` was invisible to the guard, and `ஆயிரத்த நூறு`
read as 100 - and `நூற்று` missing, so `நூற்று ஐம்பது` read as 50. Both are in
the lexicon now, and `ஆயிரத்த நூறு` is a compound because ஆயிரத்த is a scale:
left to the composer it multiplied and returned 100000.

Adding them took would-write from 7 to 12 with unsafe writes still at 0, so the
guard was being strict rather than wrong, but strict on a spelling it had no
business requiring. `பண்ணேன்` and `செலவாட்சி` were added to the spend markers
for the same reason.

### What still fails

`r-tan-11` heard 5000 as `அஞ்சரை`, a misrecognition of a word, and the extractor
returned 500. It is the same class as the street batch's 29-for-250: the
transcript holds a plausible wrong number and no downstream check can tell. It
was caught by asking, not by knowing.

`r-tan-06` is a different and worse shape. The transcript says
`ஆயிரத்த நூறு` (a thousand, a hundred), the lexicon reads 1100 from it, and the
extractor returned 1600. The extractor did not misread a number, it composed one
the transcript does not contain, and 1600 is a plausible rupee amount so nothing
downstream objects. That is the same failure as `r-tan-09`'s 900-from-90, and it
is the open question this batch raises: a correct transcript with a fabricated
amount is not something the current guard is built to detect, because every rule
it has assumes the transcript is the thing that is wrong.

`r-tan-12` heard 180 as `நூத்தம்பது` (150) and asks on `unsupported_amount`,
which is the right outcome.

## Adding a case

Add to `evalCases` in `src/lib/voice/eval-cases.ts`. Every case needs a
`referenceDate` and a fully specified `expected`, including the fields you expect
to be null. A null in `expected` is an assertion that nothing should be invented
there, and the scorer reports a `false-fill` when the model invents one.
