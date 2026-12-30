#!/usr/bin/env python3
"""
Splits one long voice note into per-prompt audio files and matches each segment
to the prompt it most likely is.

    python3 scripts/asr_split_batch.py \
        --input /path/to/batch.ogg \
        --batch quiet \
        --dir voice-recordings

Why this exists: recording 15 separate files by hand is 15 chances to name one
wrong, and 15 back-and-forth messages. Recording one memo with a pause between
lines and splitting it is one action. Matching is by transcription similarity
rather than by position, so a missed pause or a mis-ordered line corrects
itself instead of silently shifting every label after it.

Segments that match nothing are reported, not guessed at: a wrong label is
worse than a missing one, because it would score the extractor against the
wrong reference.
"""
import argparse
import json
import re
import subprocess
import sys
from difflib import SequenceMatcher
from pathlib import Path

# A gap shorter than this is part of the sentence, not a break between lines.
MIN_GAP_SECONDS = 1.0
# Discard blips: a 0.2s segment is a cough or a chair, not a spoken line.
MIN_SEGMENT_SECONDS = 0.6


def probe_duration(path: Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=nw=1:nk=1", str(path)],
        capture_output=True, text=True, check=True,
    )
    return float(out.stdout.strip())


def detect_speech_regions(path: Path, noise_db: int, min_silence: float):
    """Returns [(start, end)] of speech, derived from silences."""
    result = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostats", "-i", str(path),
         "-af", f"silencedetect=noise={noise_db}dB:d={min_silence}",
         "-f", "null", "-"],
        capture_output=True, text=True,
    )
    log = result.stderr
    total = probe_duration(path)

    starts = [float(m) for m in re.findall(r"silence_start:\s*([0-9.]+)", log)]
    ends = [float(m) for m in re.findall(r"silence_end:\s*([0-9.]+)", log)]

    # Speech runs between each silence_end and the next silence_start.
    regions = []
    cursor = 0.0
    for index, silence_start in enumerate(starts):
        if silence_start > cursor:
            regions.append((cursor, silence_start))
        cursor = ends[index] if index < len(ends) else total
    if cursor < total:
        regions.append((cursor, total))

    return [(a, b) for a, b in regions if (b - a) >= MIN_SEGMENT_SECONDS]


def cut(source: Path, start: float, end: float, target: Path) -> None:
    # A little padding on each side keeps the first and last phoneme, which is
    # exactly where a tight cut loses the word "naan" or the final "ruba".
    pad = 0.15
    subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
         "-i", str(source), "-ss", f"{max(0.0, start - pad):.3f}",
         "-to", f"{end + pad:.3f}", "-c", "copy", str(target)],
        check=True,
    )


def transcribe(model, path: Path) -> str:
    segments, _info = model.transcribe(
        str(path), beam_size=5, vad_filter=True, condition_on_previous_text=False
    )
    return " ".join(segment.text.strip() for segment in segments).strip()


def similarity(a: str, b: str) -> float:
    """Cheap string similarity; good enough to identify which known line was read."""
    return SequenceMatcher(None, a.lower(), b.lower()).ratio()


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True, help="the single long voice note")
    parser.add_argument("--batch", required=True, help="quiet | street | vehicle | indoor-tv")
    parser.add_argument("--dir", default="voice-recordings")
    parser.add_argument("--noise-db", type=int, default=-35)
    parser.add_argument("--min-silence", type=float, default=MIN_GAP_SECONDS)
    parser.add_argument("--model", default="large-v3")
    parser.add_argument("--dry-split", action="store_true",
                        help="split and list segments without transcribing")
    args = parser.parse_args()

    source = Path(args.input)
    if not source.is_file():
        print(f"ERROR: no such file {source}", file=sys.stderr)
        return 2

    prompts_path = Path(args.dir) / "prompts.json"
    prompts = json.loads(prompts_path.read_text())["prompts"]
    batch = [p for p in prompts if p["condition"] == args.batch]
    if not batch:
        print(f"ERROR: no prompts with condition={args.batch}", file=sys.stderr)
        return 2

    print(f"batch '{args.batch}': {len(batch)} lines expected", file=sys.stderr)
    print(f"source: {source} ({probe_duration(source):.1f}s)", file=sys.stderr)

    regions = detect_speech_regions(source, args.noise_db, args.min_silence)
    print(f"detected {len(regions)} speech segments", file=sys.stderr)

    if len(regions) != len(batch):
        print(
            f"WARNING: expected {len(batch)} segments, found {len(regions)}. "
            "Matching will still run; unmatched lines are reported.",
            file=sys.stderr,
        )

    audio_dir = Path(args.dir) / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)
    seg_dir = Path(args.dir) / "segments" / args.batch
    seg_dir.mkdir(parents=True, exist_ok=True)

    segments = []
    for index, (start, end) in enumerate(regions):
        target = seg_dir / f"seg-{index + 1:02d}.ogg"
        cut(source, start, end, target)
        segments.append({"index": index, "start": round(start, 2), "end": round(end, 2), "path": target})
        print(f"  segment {index + 1}: {start:.2f}s - {end:.2f}s ({end - start:.2f}s)", file=sys.stderr)

    if args.dry_split:
        print(json.dumps([{k: v for k, v in s.items() if k != "path"} for s in segments], indent=2))
        return 0

    from faster_whisper import WhisperModel

    print(f"loading {args.model}...", file=sys.stderr)
    model = WhisperModel(args.model, device="cpu", compute_type="int8")

    for segment in segments:
        segment["heard"] = transcribe(model, segment["path"])
        print(f"  seg {segment['index'] + 1}: {segment['heard'][:70]!r}", file=sys.stderr)

    # Greedy assignment: best similarity first, each prompt used at most once.
    # Greedy rather than Hungarian because the lists are small and a human
    # reviews the result anyway; a wrong assignment is visible, not silent.
    pairs = []
    for segment in segments:
        for prompt in batch:
            pairs.append((similarity(segment["heard"], prompt["say"]), segment["index"], prompt["id"]))
    pairs.sort(reverse=True)

    assigned_segments: dict[int, str] = {}
    assigned_prompts: set[str] = set()
    for score, seg_index, prompt_id in pairs:
        if seg_index in assigned_segments or prompt_id in assigned_prompts:
            continue
        # Below this the "match" is noise. Leaving it unmatched is honest.
        if score < 0.25:
            continue
        assigned_segments[seg_index] = prompt_id
        assigned_prompts.add(prompt_id)

    by_id = {p["id"]: p for p in batch}
    transcripts_path = Path(args.dir) / "transcripts.json"
    transcripts = json.loads(transcripts_path.read_text()) if transcripts_path.exists() else {}

    print("", file=sys.stderr)
    print("assignments:", file=sys.stderr)
    unmatched = []
    for segment in segments:
        prompt_id = assigned_segments.get(segment["index"])
        if prompt_id is None:
            unmatched.append(segment["index"] + 1)
            print(f"  seg {segment['index'] + 1}: UNMATCHED  {segment['heard'][:60]!r}", file=sys.stderr)
            continue
        final = audio_dir / f"{prompt_id}{segment['path'].suffix}"
        cut(source, segment["start"], segment["end"], final)
        transcripts[prompt_id] = segment["heard"]
        score = similarity(segment["heard"], by_id[prompt_id]["say"])
        print(
            f"  seg {segment['index'] + 1} -> {prompt_id} ({score:.2f})  {segment['heard'][:55]!r}",
            file=sys.stderr,
        )

    transcripts_path.write_text(json.dumps(transcripts, ensure_ascii=False, indent=2))

    missing = [p["id"] for p in batch if p["id"] not in assigned_prompts]
    print("", file=sys.stderr)
    print(f"assigned:   {len(assigned_segments)}/{len(batch)}", file=sys.stderr)
    if unmatched:
        print(f"unmatched segments: {unmatched}", file=sys.stderr)
    if missing:
        print(f"lines not found:    {missing}", file=sys.stderr)
    print(f"wrote transcripts to {transcripts_path}", file=sys.stderr)

    # Non-zero when the batch is incomplete, so a caller can tell.
    return 0 if not missing and not unmatched else 1


if __name__ == "__main__":
    raise SystemExit(main())
