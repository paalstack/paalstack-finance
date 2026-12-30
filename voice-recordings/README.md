# Voice recording pack

60 lines, spread across five language families and four noise conditions.
Read them out loud, one file per line, and the accuracy number stops being a
guess.

## Why the lines are pre-written

Hand-labelling this many recordings is a day of work and it is where these
exercises usually die. Here the prompt _is_ the label: because you read a known
line, the correct extraction is already known. Your only job is confirming what
the recogniser heard.

## Record

1. Read `prompts.json`. Each entry has `say` — the exact line — and
   `condition` — where to be when you say it.
2. Record one file per prompt into `audio/`, named `<id>.wav` or `<id>.m4a`.
   `r-ta-03.wav`, not `recording 3.wav`.
3. Phone voice memo is fine. Don't clean it up, don't re-record a stumble —
   stumbles are the point.

Conditions, and why each one earns its place:

| Condition   | What to do                        | What it tests                                                  |
| ----------- | --------------------------------- | -------------------------------------------------------------- |
| `quiet`     | A silent room                     | The ceiling. If this isn't near-perfect, nothing else matters. |
| `street`    | Beside a road, traffic audible    | The common case: recording while walking out of a shop.        |
| `vehicle`   | Inside a moving auto, bike or car | Engine noise, wind, the hardest real case.                     |
| `indoor-tv` | TV playing in the same room       | Competing speech, which confuses ASR more than noise does.     |

Speak at a normal pace. Don't slow down or over-enunciate to help the machine —
that measures a product nobody uses.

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

- **extraction accuracy** — the model given the correct transcript. This is
  what you can measure today.
- **ASR accuracy** — whether the speech was heard correctly at all. Needs a
  speech-to-text provider wired in, which is not built yet.

Do not merge them. A single "voice accuracy" figure tells you nothing about
whether to fix the recogniser or the extractor.
