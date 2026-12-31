#!/usr/bin/env python3
"""
Ingests one recording per prompt line.

    python3 scripts/voice-ingest.py --id r-ta-11 path/to/memo.m4a
    python3 scripts/voice-ingest.py --condition indoor-tv --position 3 memo.m4a
    python3 scripts/voice-ingest.py --id r-en-11 --no-transcribe memo.m4a

Why this exists next to `asr_split_batch.py`: one memo holding ten lines has to
be split, and splitting is where the mistakes happen. The splitter has to find
boundaries from silence and then decide which line each segment is, and on the
first vehicle memo that decision was wrong for four of ten segments because the
recogniser answered Tamil lines in Telugu script. A file that holds exactly one
line has no boundaries to find and no order to infer. The label is the filename
the caller gives it.

Use this when the recording is easy to make one line at a time. Use the splitter
when it is not.

The audio is transcoded to 16 kHz mono WAV at `voice-recordings/audio/<id>.wav`,
which is what whisper wants and what `asr_transcribe.py` reads. The transcript
goes into `transcripts.json` under the same id.

An empty or unintelligible transcript is written as `null`, which the eval counts
as an ASR failure rather than skipping. Guessing the words would hide the exact
failure the recording was made to find.
"""
import argparse
import json
import subprocess
import sys
from difflib import SequenceMatcher
from pathlib import Path

AUDIO_EXTS = (".m4a", ".ogg", ".opus", ".wav", ".mp3", ".webm", ".aac", ".flac")

# A single line is normally 2-5 seconds. Anything past this almost certainly
# holds more than one, and silently labelling the whole thing with one id would
# score the extractor against audio it never heard the line for.
SUSPICIOUS_SECONDS = 20.0


def probe_duration(path: Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration",
         "-of", "default=nw=1:nk=1", str(path)],
        capture_output=True, text=True, check=True,
    )
    return float(out.stdout.strip())


def convert(source: Path, target: Path) -> None:
    """16 kHz mono PCM. Whisper's native input, and small enough to keep."""
    target.parent.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
         "-i", str(source), "-ar", "16000", "-ac", "1",
         "-c:a", "pcm_s16le", str(target)],
        check=True,
    )


def resolve_id(prompts, condition: str, position: int) -> str:
    batch = [p for p in prompts if p["condition"] == condition]
    if not batch:
        raise SystemExit(f"ERROR: no prompts with condition={condition}")
    if position < 1 or position > len(batch):
        raise SystemExit(
            f"ERROR: position {position} out of range; {condition} has {len(batch)} lines"
        )
    return batch[position - 1]["id"]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("audio", nargs="+", help="one or more single-line recordings")
    parser.add_argument("--id", help="prompt id this recording is, e.g. r-ta-11")
    parser.add_argument("--condition", help="resolve the id by condition instead")
    parser.add_argument("--position", type=int, help="1-based line number within --condition")
    parser.add_argument("--dir", default="voice-recordings")
    parser.add_argument("--model", default="large-v3")
    parser.add_argument("--compute-type", default="int8")
    parser.add_argument("--transcribe", action="store_true",
                        help="also transcribe now. Costs a ~100s model load, so it is off "
                             "by default: convert everything, then run "
                             "voice-transcribe-pending.py once for the whole batch")
    parser.add_argument("--force", action="store_true",
                        help="overwrite an existing transcript")
    args = parser.parse_args()

    base = Path(args.dir)
    prompts_path = base / "prompts.json"
    if not prompts_path.exists():
        raise SystemExit(f"ERROR: no {prompts_path}. Run: pnpm voice:record-scaffold")
    prompts = json.loads(prompts_path.read_text())["prompts"]
    by_id = {p["id"]: p for p in prompts}

    if args.id and (args.condition or args.position):
        raise SystemExit("ERROR: give either --id or --condition/--position, not both")
    if not args.id and not (args.condition and args.position):
        raise SystemExit("ERROR: give --id, or --condition with --position")

    if args.id:
        if args.id not in by_id:
            raise SystemExit(f"ERROR: unknown prompt id {args.id}")
        target_id = args.id
    else:
        target_id = resolve_id(prompts, args.condition, args.position)

    prompt = by_id[target_id]
    sources = [Path(a) for a in args.audio]
    for source in sources:
        if not source.is_file():
            raise SystemExit(f"ERROR: no such file {source}")

    transcripts_path = base / "transcripts.json"
    transcripts = json.loads(transcripts_path.read_text()) if transcripts_path.exists() else {}

    if len(sources) > 1:
        raise SystemExit(
            f"ERROR: {len(sources)} files given for one id. Pass --id per file, one call each."
        )

    source = sources[0]
    duration = probe_duration(source)

    print(f"line {target_id}  [{prompt['language']}]  {prompt['condition']}")
    print(f"  say : {prompt['say']}")
    print(f"  file: {source.name}  {duration:.1f}s")

    if duration > SUSPICIOUS_SECONDS:
        print(
            f"  WARNING: {duration:.1f}s is long for one line. If this holds several, "
            f"use asr_split_batch.py instead; labelling a multi-line memo with one id "
            f"scores the extractor against audio it never heard the line in.",
            file=sys.stderr,
        )

    target = base / "audio" / f"{target_id}.wav"
    convert(source, target)
    print(f"  wrote {target}")

    """
    Drop the transcript entry for this line.

    The invariant `voice-transcribe-pending.py` relies on is: a key present in
    transcripts.json means that line has been transcribed, and a null value means
    it was transcribed and was unintelligible. That is a result, not a gap, so it
    must not be re-transcribed on every run.

    The scaffold seeded all 40 ids to null, though, which made "null" mean both
    "not yet" and "heard nothing". New audio for a line therefore has to clear the
    old entry, or the transcribe pass skips a recording that has never been heard.
    This is that clear.
    """
    if target_id in transcripts:
        del transcripts[target_id]
        transcripts_path.write_text(
            json.dumps(transcripts, ensure_ascii=False, indent=2), encoding="utf-8"
        )
        print("  cleared the stale transcript entry, so the next transcribe pass picks it up")

    if not args.transcribe:
        print("  converted. Transcript pending; run: python3 scripts/voice-transcribe-pending.py")
        return 0

    existing = transcripts.get(target_id)
    if existing and not args.force:
        print(f"  transcript already present, keeping it (use --force to replace): {existing[:60]!r}")
        return 0

    from faster_whisper import WhisperModel

    print(f"  loading {args.model}...", file=sys.stderr)
    model = WhisperModel(args.model, device="cpu", compute_type=args.compute_type)
    segments, info = model.transcribe(
        str(target), beam_size=5, vad_filter=True, condition_on_previous_text=False
    )
    heard = " ".join(s.text.strip() for s in segments).strip()

    transcripts[target_id] = heard if heard else None
    transcripts_path.write_text(
        json.dumps(transcripts, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    print(f"  heard: {heard!r}")
    print(f"  lang : {info.language} ({info.language_probability:.2f})")
    similarity = SequenceMatcher(None, heard.lower(), prompt["say"].lower()).ratio()
    print(f"  similarity to the line: {similarity:.2f}")

    if not heard:
        print(
            "  recorded as null: an ASR failure. That counts against the number rather "
            "than being skipped, which is the honest reading.",
            file=sys.stderr,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
