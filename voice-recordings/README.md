# Voice recording pack

40 lines, ten per noise condition, in English, Tamil and Tanglish. Read
them out loud, one memo per condition, and the accuracy number stops being a
guess.

Scope is Tamil and English, decided 2026-12-30. Hindi and Telugu were removed
from the pack rather than left in untested: a line the owner cannot read aloud
produces no data, and a blank row in a scoring table looks like a failure when
it is only an absence.

## Why the lines are pre-written

Hand-labelling this many recordings is a day of work and it is where these
exercises usually die. Here the prompt _is_ the label: because you read a known
line, the correct extraction is already known. Your only job is confirming what
the recogniser heard.

## Record (one memo per condition, the fallback)

1. Read `prompts.json`. Each entry has `say` — the exact line — and
   `condition` — where to be when you say it.
2. Record one memo per condition, ten lines, with a two-second pause between
   each line. Phone voice memo is fine.
3. Don't clean it up, don't re-record a stumble — stumbles are the point.
4. Hand the memo over as-is. The splitter finds the line boundaries from word
   timestamps, so you do not name or cut anything yourself.

Conditions, and why each one earns its place:

| Condition   | What to do                        | What it tests                                                  |
| ----------- | --------------------------------- | -------------------------------------------------------------- |
| `quiet`     | A silent room                     | The ceiling. If this isn't near-perfect, nothing else matters. |
| `street`    | Beside a road, traffic audible    | The common case: recording while walking out of a shop.        |
| `vehicle`   | Inside a moving auto, bike or car | Engine noise, wind, the hardest real case.                     |
| `indoor-tv` | TV playing in the same room       | Competing speech, which confuses ASR more than noise does.     |

Speak at a normal pace. Don't slow down or over-enunciate to help the machine —
that measures a product nobody uses.

## One line per recording (preferred)

The one-memo-per-condition route below works, but it makes the splitter decide
two things it can get wrong: where one line ends and the next begins, and which
line each segment is. On the first vehicle memo the second decision was wrong for
four of ten segments, because the recogniser answered two Tamil lines in Telugu
script and one Tanglish line in Tamil script. A wrong label scores the extractor
against audio it never heard the line in, which is worse than no data.

One file per line removes both guesses. The label is the filename you pass in.

```bash
# convert one recording into the prompt it belongs to
python3 scripts/voice-ingest.py --id r-ta-11 memo.m4a

# or resolve the id by position in a condition, 1-based
python3 scripts/voice-ingest.py --condition indoor-tv --position 3 memo.m4a

# when every line is in, transcribe them in one pass
python3 scripts/voice-transcribe-pending.py

# then score
pnpm voice:record-eval
```

`voice-ingest.py` converts only. Transcription is a separate pass because
loading whisper large-v3 costs about 100 seconds of CPU before it hears a word;
doing that once per line is sixteen minutes of model loading for ten lines, and
each of those runs risks being killed before it writes anything.

`voice-transcribe-pending.py` loads once, transcribes everything recorded and
still untranscribed, and writes after each file, so a kill loses at most one
line. It is resumable: a line already transcribed is skipped. A `null` value
means "transcribed and unintelligible", which is a result and is not retried.

Name the file anything. The id comes from `--id` or from `--condition` plus
`--position`, not from the filename, because a phone names files things like
`Rangnathan Street 4.m4a` and that is not a prompt id.

To record the whole batch in one go instead, see the next section.

## Transcribe

For each recording, write what you actually heard into `transcripts.json`:

```json
{
  "r-en-01": "I bought groceries for 500 rupees.",
  "r-ta-03": "ஆயிரத்து ஐநூறு ரூபாய் மளிகைக்கு செலவு"
}
```

If the recording is unintelligible, write `null`. A null counts as an ASR
failure, which is honest. Guessing the words here would hide the failure.

## Score

```bash
pnpm voice:record-eval
```

Two numbers come back, and they must stay separate:

- **recognition WER** — did the machine hear the right words. Measured with
  faster-whisper large-v3 running locally, so it is the same recogniser every
  time you re-run it.
- **extraction accuracy** — given what was heard, did the extractor get the
  transaction right.

Do not merge them. A single "voice accuracy" figure tells you nothing about
whether to fix the recogniser or the extractor.

Word error rate understates one specific failure: a number heard as a different
number is one word wrong and a wrong balance. Every run also reports how many
files kept every number intact, and the guard refuses to write an amount the
utterance does not support.
