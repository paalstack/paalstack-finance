#!/usr/bin/env python3
"""
Transcribes every recorded line that has no transcript yet, in one pass.

    python3 scripts/voice-transcribe-pending.py
    python3 scripts/voice-transcribe-pending.py --condition indoor-tv
    python3 scripts/voice-transcribe-pending.py --limit 3

Why this is separate from ingest: loading whisper large-v3 costs about 100
seconds of CPU before it transcribes a single word. Doing that once per line
means ten lines cost sixteen minutes of nothing but model loading, and each of
those runs risks being killed by a tool timeout before it writes anything. Load
once, transcribe everything pending, write after each file so a kill loses at
most one line.

Resumable by construction: a line already in transcripts.json is skipped. `null`
counts as already done, because null means "recorded and unintelligible", which
is a result, not a gap.

Nothing is guessed. An empty transcript is stored as null and counted as an ASR
failure by the eval, rather than being filled in with a plausible sentence that
would hide the failure the recording was made to find.
"""
import argparse
import json
import sys
import time
from pathlib import Path

AUDIO_EXTS = (".wav", ".m4a", ".ogg", ".opus", ".mp3", ".webm", ".aac", ".flac")


def find_audio(audio_dir: Path, prompt_id: str) -> Path | None:
    for ext in AUDIO_EXTS:
        candidate = audio_dir / f"{prompt_id}{ext}"
        if candidate.is_file():
            return candidate
    return None


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dir", default="voice-recordings")
    parser.add_argument("--condition", default=None, help="only this noise condition")
    parser.add_argument("--limit", type=int, default=None, help="stop after N lines")
    parser.add_argument("--model", default="large-v3")
    parser.add_argument("--compute-type", default="int8")
    parser.add_argument("--redo", action="store_true", help="re-transcribe existing entries")
    args = parser.parse_args()

    base = Path(args.dir)
    prompts = json.loads((base / "prompts.json").read_text())["prompts"]
    transcripts_path = base / "transcripts.json"
    transcripts = (
        json.loads(transcripts_path.read_text()) if transcripts_path.exists() else {}
    )
    audio_dir = base / "audio"

    pending = []
    for prompt in prompts:
        if args.condition and prompt["condition"] != args.condition:
            continue
        if not args.redo and prompt["id"] in transcripts:
            continue
        audio = find_audio(audio_dir, prompt["id"])
        if audio is None:
            continue
        pending.append((prompt, audio))

    if not pending:
        print("nothing pending: every recorded line already has a transcript")
        return 0

    if args.limit:
        pending = pending[: args.limit]

    print(f"{len(pending)} line(s) pending", flush=True)
    for prompt, _audio in pending:
        print(f"  {prompt['id']:10s} [{prompt['language']:5s}] {prompt['say'][:55]}", flush=True)

    from faster_whisper import WhisperModel

    started = time.time()
    print(f"\nloading {args.model}...", flush=True)
    model = WhisperModel(args.model, device="cpu", compute_type=args.compute_type)
    print(f"model ready in {time.time() - started:.1f}s\n", flush=True)

    done = 0
    for prompt, audio in pending:
        file_started = time.time()
        segments, info = model.transcribe(
            str(audio), beam_size=5, vad_filter=True, condition_on_previous_text=False
        )
        heard = " ".join(segment.text.strip() for segment in segments).strip()

        # Written after every file, so a kill costs one line rather than the batch.
        transcripts[prompt["id"]] = heard if heard else None
        transcripts_path.write_text(
            json.dumps(transcripts, ensure_ascii=False, indent=2), encoding="utf-8"
        )

        done += 1
        marker = "" if heard else "  (null: unintelligible)"
        print(
            f"[{done}/{len(pending)}] {prompt['id']:10s} "
            f"[{info.language} {info.language_probability:.2f}] "
            f"{time.time() - file_started:5.1f}s  {heard!r}{marker}",
            flush=True,
        )

    print(f"\nwrote {len(pending)} transcript(s) to {transcripts_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
