#!/usr/bin/env python3
"""
Prints the recording script for one batch, and the exact commands to run after.

    python3 scripts/voice-script.py quiet

Numbered lines, in order, with the pause instruction between them. Reading
from this is faster and less error-prone than scrolling prompts.json on a phone
while holding it.
"""
import argparse
import json
import sys
from pathlib import Path

BATCH_NOTES = {
    "quiet": "A silent room. Door shut, fan off. This is the ceiling; if it is not near-perfect here, nothing else matters.",
    "street": "Stand beside a road with traffic passing. This is the common case: recording on the way out of a shop.",
    "vehicle": "Sit in a moving auto, bike or car. Engine noise. The hardest realistic condition.",
    "indoor-tv": "TV playing in the same room at normal volume. Competing speech confuses recognisers more than noise does.",
}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("batch", choices=sorted(BATCH_NOTES))
    parser.add_argument("--dir", default="voice-recordings")
    args = parser.parse_args()

    prompts_path = Path(args.dir) / "prompts.json"
    data = json.loads(prompts_path.read_text())
    lines = [p for p in data["prompts"] if p["condition"] == args.batch]

    if not lines:
        print(f"no prompts with condition={args.batch}", file=sys.stderr)
        return 2

    languages = sorted({line["language"] for line in lines})
    print("=" * 66)
    print(f"BATCH: {args.batch}   ({len(lines)} lines)")
    print(f"languages: {', '.join(languages)}")
    print("=" * 66)
    print()
    print(BATCH_NOTES[args.batch])
    print()
    print("Two ways to record this. One file per line is the safer one.")
    print()
    print("A. One file per line (preferred). Record each line as its own memo,")
    print("   then file it by position. No splitting, no guessing which line is")
    print("   which, so no mislabelled audio:")
    print()
    print("-" * 66)
    for index, line in enumerate(lines, start=1):
        print(f"{index:2}. [{line['id']}] {line['say']}")
        print()
    print("-" * 66)
    print()
    print(f"  python3 scripts/voice-ingest.py --condition {args.batch} --position N <memo>")
    print()
    print("   for each file, then once at the end:")
    print()
    print("  python3 scripts/voice-transcribe-pending.py")
    print("  pnpm voice:record-eval")
    print()
    print("B. One memo for the whole batch. Faster to record, but the splitter")
    print("   has to find the line boundaries and decide which line each segment")
    print("   is, and on the first vehicle memo that mislabelled four of ten:")
    print()
    print("  python3 scripts/asr_split_batch.py \\")
    print(f"      --input <path to the voice note> --batch {args.batch}")
    print("  pnpm voice:record-eval")
    print()
    print("Either way: do not read the numbers out loud as digits, just say them")
    print("naturally, and leave a two-second pause between lines if recording one")
    print("memo.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
