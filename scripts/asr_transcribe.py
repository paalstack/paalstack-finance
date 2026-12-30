#!/usr/bin/env python3
"""
Transcribes the voice-recording pack with faster-whisper.

    python3 scripts/asr_transcribe.py --dir voice-recordings --out /tmp/asr.json

Writes {"<id>": {"text": "...", "language": "ta", "duration": 3.2}}.

The point of running ASR here rather than in the app is that this is the
measurement, not the feature. It needs the *exact* audio the user recorded and
the *exact* words they were asked to say, so the word error rate is a fact
rather than an opinion. The app's own recogniser can be swapped later; this
stays as the reference implementation to compare against.

Language is auto-detected by default, because guessing it from the prompt id
would hide the case where whisper misidentifies Tanglish as Hindi.
"""
import argparse
import json
import sys
import time
from pathlib import Path

AUDIO_EXTS = (".m4a", ".ogg", ".opus", ".wav", ".mp3", ".webm", ".aac", ".flac")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dir", default="voice-recordings")
    parser.add_argument("--out", default="/tmp/asr.json")
    parser.add_argument("--model", default="large-v3")
    parser.add_argument("--compute-type", default="int8")
    parser.add_argument("--only", default=None, help="comma-separated prompt ids")
    args = parser.parse_args()

    audio_dir = Path(args.dir) / "audio"
    if not audio_dir.is_dir():
        print(f"ERROR: no audio directory at {audio_dir}", file=sys.stderr)
        return 2

    files = sorted(p for p in audio_dir.iterdir() if p.suffix.lower() in AUDIO_EXTS)
    if args.only:
        wanted = {w.strip() for w in args.only.split(",") if w.strip()}
        files = [p for p in files if p.stem in wanted]

    if not files:
        print(f"ERROR: no audio files in {audio_dir}", file=sys.stderr)
        return 2

    # Import late so --help stays fast.
    from faster_whisper import WhisperModel

    print(f"loading {args.model} ({args.compute_type})...", file=sys.stderr)
    started = time.time()
    model = WhisperModel(args.model, device="cpu", compute_type=args.compute_type)
    print(f"model ready in {time.time() - started:.1f}s", file=sys.stderr)

    results = {}
    for index, path in enumerate(files, start=1):
        file_started = time.time()
        # beam_size=5 matches the settings a production recogniser would use;
        # greedy decoding would flatter the number.
        segments, info = model.transcribe(
            str(path),
            beam_size=5,
            language=None,
            vad_filter=True,
            condition_on_previous_text=False,
        )
        text = " ".join(segment.text.strip() for segment in segments).strip()

        results[path.stem] = {
            "text": text,
            "language": info.language,
            "language_probability": round(float(info.language_probability), 3),
            "duration": round(float(info.duration), 2),
        }
        print(
            f"[{index}/{len(files)}] {path.stem}  {time.time() - file_started:.1f}s  "
            f"lang={info.language}({info.language_probability:.2f})  {text[:70]!r}",
            file=sys.stderr,
        )

    Path(args.out).write_text(json.dumps(results, ensure_ascii=False, indent=2))
    print(f"wrote {args.out} ({len(results)} files)", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
