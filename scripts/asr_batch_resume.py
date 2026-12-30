#!/usr/bin/env python3
"""
Transcribes a directory of audio files, resuming across runs, with a time
budget per invocation.

    python3 scripts/asr_batch_resume.py --audio-dir /tmp/his/pack/segments/street \
        --out /tmp/his/segments.json --budget 110

Why a budget: faster-whisper large-v3 takes ~45s to load and then runs at
roughly 8x realtime on this CPU. A 75-second recording therefore cannot be
transcribed inside a single tool call, and a killed process throws away every
result it had. This writes the JSON after each file, so an interrupted run
loses at most one segment and the next invocation picks up where it stopped.

Results are keyed by file stem. Already-transcribed files are skipped, so
running it repeatedly until it reports nothing left is the intended usage.
"""
import argparse
import json
import sys
import time
from pathlib import Path

AUDIO_EXTS = (".wav", ".mp3", ".m4a", ".ogg", ".flac", ".opus", ".webm")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--audio-dir", required=True)
    parser.add_argument("--out", required=True)
    parser.add_argument("--budget", type=float, default=110.0,
                        help="seconds to spend transcribing before saving and exiting")
    parser.add_argument("--model", default="large-v3")
    parser.add_argument("--threads", type=int, default=6)
    parser.add_argument("--words", action="store_true",
                        help="also store word-level timestamps")
    args = parser.parse_args()

    audio_dir = Path(args.audio_dir)
    files = sorted(p for p in audio_dir.iterdir() if p.suffix.lower() in AUDIO_EXTS)
    if not files:
        print(f"ERROR: no audio in {audio_dir}", file=sys.stderr)
        return 2

    out = Path(args.out)
    done = json.loads(out.read_text()) if out.exists() else {}
    pending = [p for p in files if p.stem not in done]

    print(f"{len(files)} files, {len(done)} already done, {len(pending)} pending",
          file=sys.stderr)
    if not pending:
        print("nothing to do", file=sys.stderr)
        return 0

    from faster_whisper import WhisperModel

    started = time.time()
    model = WhisperModel(args.model, device="cpu", compute_type="int8",
                         cpu_threads=args.threads)
    print(f"model ready in {time.time() - started:.1f}s", file=sys.stderr)

    processed = 0
    for path in pending:
        if time.time() - started > args.budget:
            print(f"budget reached; saving and exiting", file=sys.stderr)
            break

        file_started = time.time()
        segments, info = model.transcribe(
            str(path), beam_size=5, vad_filter=True,
            word_timestamps=args.words, condition_on_previous_text=False,
        )
        words = [w for segment in segments for w in (segment.words or [])]
        text = " ".join(w.word.strip() for w in words).strip() if args.words else ""

        # `segments` is a generator; consume it fully before reading info.
        if not args.words:
            parts = []
            for segment in model.transcribe(
                str(path), beam_size=5, vad_filter=True,
                condition_on_previous_text=False,
            )[0]:
                parts.append(segment.text.strip())
            text = " ".join(parts).strip()

        entry = {
            "text": text,
            "language": info.language,
            "language_probability": round(float(info.language_probability), 3),
            "duration": round(float(info.duration), 2),
        }
        if args.words:
            entry["words"] = [
                {"text": w.word.strip(), "start": round(float(w.start), 3),
                 "end": round(float(w.end), 3)}
                for w in words
            ]
        done[path.stem] = entry
        out.write_text(json.dumps(done, ensure_ascii=False, indent=2))

        processed += 1
        print(
            f"[{len(done)}/{len(files)}] {path.stem} {time.time() - file_started:.1f}s "
            f"lang={info.language}({info.language_probability:.2f}) {text[:60]!r}",
            file=sys.stderr,
        )

    remaining = [p.stem for p in files if p.stem not in done]
    print("", file=sys.stderr)
    print(f"processed {processed} this run, {len(remaining)} remaining", file=sys.stderr)
    if remaining:
        print(f"remaining: {remaining}", file=sys.stderr)
    return 0 if not remaining else 3


if __name__ == "__main__":
    raise SystemExit(main())
