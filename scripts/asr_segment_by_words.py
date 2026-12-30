#!/usr/bin/env python3
"""
Transcribes one batch memo with word-level timestamps and segments it by where
the lines actually are.

    python3 scripts/asr_segment_by_words.py \
        --input /tmp/his/wav16.wav \
        --batch street \
        --out /tmp/his/asr.json

The silence-threshold approach in asr_split_batch.py fails on real phone audio:
inter-word pauses reach 0.9s, and two lines read without a breath produce a
gap shorter than a single sentence's internal pause. Splitting on loudness
therefore cannot separate lines that were not separated by a real breath.

Word timestamps solve it differently. Transcribe once, then walk the words and
cut at the gap that produces the expected number of lines, choosing the cut
points where the acoustic gap is largest. The transcript comes back in one
pass, so this is also much faster than transcribing every segment separately.

Matching segments to prompts is still by transcription similarity, and
unmatched segments are still reported rather than guessed.
"""
import argparse
import json
import subprocess
import sys
from difflib import SequenceMatcher
from pathlib import Path

PAD = 0.20


def load_words(model, audio: Path, language: str | None):
    segments, info = model.transcribe(
        str(audio),
        beam_size=5,
        language=language,
        vad_filter=True,
        word_timestamps=True,
        condition_on_previous_text=False,
    )
    words = []
    for segment in segments:
        for word in segment.words or []:
            text = word.word.strip()
            if text:
                words.append({"text": text, "start": float(word.start), "end": float(word.end)})
    return words, info


def split_into_lines(words, expected: int):
    """
    Cuts the word stream into `expected` lines at the `expected - 1` largest
    inter-word gaps. Ties break on the later gap so a tie does not collapse two
    lines into the first one.
    """
    if expected <= 1 or len(words) <= expected:
        return [words]

    gaps = []
    for index in range(len(words) - 1):
        gap = words[index + 1]["start"] - words[index]["end"]
        gaps.append((gap, index))

    # Largest gap first; need exactly expected - 1 cuts.
    chosen = sorted(sorted(gaps, reverse=True)[: expected - 1], key=lambda item: item[1])

    lines = []
    cursor = 0
    for _gap, index in chosen:
        lines.append(words[cursor:index + 1])
        cursor = index + 1
    lines.append(words[cursor:])
    return [line for line in lines if line]


def cut(source: Path, start: float, end: float, target: Path) -> None:
    subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", "-i", str(source),
         "-ss", f"{max(0.0, start - PAD):.3f}", "-to", f"{end + PAD:.3f}",
         "-ar", "16000", "-ac", "1", str(target)],
        check=True,
    )


def similarity(a: str, b: str) -> float:
    return SequenceMatcher(None, a.lower(), b.lower()).ratio()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True)
    parser.add_argument("--batch", required=True)
    parser.add_argument("--dir", default="voice-recordings")
    parser.add_argument("--out", default="/tmp/asr.json")
    parser.add_argument("--language", default=None,
                        help="force a language; omit to let whisper detect")
    parser.add_argument("--model", default="large-v3")
    args = parser.parse_args()

    audio = Path(args.input)
    if not audio.is_file():
        print(f"ERROR: no such file {audio}", file=sys.stderr)
        return 2

    prompts = json.loads((Path(args.dir) / "prompts.json").read_text())["prompts"]
    batch = [p for p in prompts if p["condition"] == args.batch]
    if not batch:
        print(f"ERROR: no prompts with condition={args.batch}", file=sys.stderr)
        return 2

    from faster_whisper import WhisperModel

    print(f"loading {args.model}...", file=sys.stderr)
    model = WhisperModel(args.model, device="cpu", compute_type="int8")

    words, info = load_words(model, audio, args.language)
    print(
        f"transcribed {len(words)} words, language={info.language} "
        f"({info.language_probability:.2f})",
        file=sys.stderr,
    )

    lines = split_into_lines(words, len(batch))
    print(f"split into {len(lines)} lines (expected {len(batch)})", file=sys.stderr)

    segments = []
    for index, line in enumerate(lines):
        segments.append({
            "index": index,
            "start": round(line[0]["start"], 2),
            "end": round(line[-1]["end"], 2),
            "heard": " ".join(word["text"] for word in line),
        })
        print(
            f"  {index + 1:2}. {segments[-1]['start']:6.2f}-{segments[-1]['end']:6.2f}  "
            f"{segments[-1]['heard'][:70]!r}",
            file=sys.stderr,
        )

    # Greedy best-similarity assignment, each prompt used once.
    pairs = []
    for segment in segments:
        for prompt in batch:
            pairs.append((similarity(segment["heard"], prompt["say"]),
                          segment["index"], prompt["id"]))
    pairs.sort(reverse=True)

    assigned: dict[int, str] = {}
    used: set[str] = set()
    for score, seg_index, prompt_id in pairs:
        if seg_index in assigned or prompt_id in used:
            continue
        if score < 0.25:
            continue
        assigned[seg_index] = prompt_id
        used.add(prompt_id)

    audio_dir = Path(args.dir) / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)

    print("", file=sys.stderr)
    print("assignments:", file=sys.stderr)
    results = {}
    for segment in segments:
        prompt_id = assigned.get(segment["index"])
        if prompt_id is None:
            print(f"  seg {segment['index'] + 1}: UNMATCHED {segment['heard'][:60]!r}",
                  file=sys.stderr)
            continue
        cut(audio, segment["start"], segment["end"], audio_dir / f"{prompt_id}.wav")
        results[prompt_id] = {
            "text": segment["heard"],
            "language": info.language,
            "duration": round(segment["end"] - segment["start"], 2),
        }
        print(
            f"  seg {segment['index'] + 1} -> {prompt_id} "
            f"({similarity(segment['heard'], next(p['say'] for p in batch if p['id'] == prompt_id)):.2f})",
            file=sys.stderr,
        )

    missing = [p["id"] for p in batch if p["id"] not in used]
    Path(args.out).write_text(json.dumps(results, ensure_ascii=False, indent=2))
    print("", file=sys.stderr)
    print(f"assigned {len(results)}/{len(batch)}", file=sys.stderr)
    if missing:
        print(f"not matched: {missing}", file=sys.stderr)
    print(f"wrote {args.out}", file=sys.stderr)
    return 0 if not missing else 1


if __name__ == "__main__":
    raise SystemExit(main())
