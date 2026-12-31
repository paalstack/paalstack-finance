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

Two things learned from the first real recording (an m4a off a phone, 75s,
15 lines):

  * Output is transcoded to 16 kHz mono WAV rather than stream-copied. A phone
    gives you AAC in an MP4 container; `-c copy` into `.ogg` fails outright.
    Whisper wants 16 kHz mono anyway, so this is also the cheaper input.
  * Inter-word pauses inside a sentence are 0.6-0.9s, and a gap between lines
    is 1.4s or more. A fixed threshold alone therefore over-splits. The batch
    size is known, so when detection yields too many segments the smallest gaps
    are merged until the count matches, and every merge is printed.
"""
import argparse
import json
import re
import subprocess
import sys
from difflib import SequenceMatcher
from pathlib import Path

# A gap shorter than this is part of the sentence, not a break between lines.
DEFAULT_MERGE_GAP = 1.3
# Discard blips: a 0.2s segment is a cough or a chair, not a spoken line.
MIN_SEGMENT_SECONDS = 0.6
# Padding keeps the first and last phoneme; a tight cut loses "naan" or "ruba".
PAD = 0.15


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


def merge_close_regions(regions, gap: float):
    """Joins regions whose silence gap is shorter than `gap`."""
    if not regions:
        return []
    merged = [list(regions[0])]
    for start, end in regions[1:]:
        if start - merged[-1][1] < gap:
            merged[-1][1] = end
        else:
            merged.append([start, end])
    return [(a, b) for a, b in merged]


def merge_to_count(regions, expected: int):
    """
    While there are more segments than expected lines, merge the pair separated
    by the shortest silence. Deterministic, and every merge is reported so a
    wrong one is visible rather than silent.
    """
    work = list(regions)
    merges = []
    while len(work) > expected and len(work) > 1:
        gaps = [(work[i + 1][0] - work[i][1], i) for i in range(len(work) - 1)]
        smallest_gap, index = min(gaps)
        merges.append((work[index][0], work[index + 1][1], smallest_gap))
        work[index:index + 2] = [(work[index][0], work[index + 1][1])]
    return work, merges


def cut(source: Path, start: float, end: float, target: Path) -> None:
    """
    Transcodes rather than stream-copies: phone audio is AAC in MP4, which
    cannot be copied into a WAV or OGG target, and whisper wants 16 kHz mono.
    """
    subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
         "-i", str(source),
         "-ss", f"{max(0.0, start - PAD):.3f}",
         "-to", f"{end + PAD:.3f}",
         "-ar", "16000", "-ac", "1", str(target)],
        check=True,
    )


def transcribe(model, path: Path) -> str:
    segments, _info = model.transcribe(
        str(path), beam_size=5, vad_filter=True, condition_on_previous_text=False
    )
    return " ".join(segment.text.strip() for segment in segments).strip()


# Devanagari and Telugu digits, mapped to ASCII so a transcript that switches
# script still compares on its numbers.
# Tamil 0-9, Telugu 0-9, Devanagari 0-9: three contiguous runs of ten.
_DIGITS = str.maketrans(
    "".join(chr(c) for c in range(0x0BE6, 0x0BF0))
    + "".join(chr(c) for c in range(0x0C66, 0x0C70))
    + "".join(chr(c) for c in range(0x0966, 0x0970)),
    "0123456789" * 3,
)

# Words that carry no identity. Stripped before comparison because "for", "the"
# and "I" inflate the score of any two English lines against each other.
_STOPWORDS = {
    "i", "a", "an", "the", "for", "at", "on", "to", "of", "and", "my", "it",
    "paid", "pay", "spent", "spend", "gave", "give", "bought", "buy",
}


def _normalise(text: str) -> str:
    """
    Lowercases, folds Indic digits to ASCII, and strips punctuation.

    Script is deliberately preserved: two Tamil lines should compare as Tamil.
    Only the characters that carry no phonetic identity are removed.
    """
    text = text.translate(_DIGITS).lower()
    text = re.sub(r"[^\w\s\u0b80-\u0bff\u0c00-\u0c7f\u0900-\u097f]", " ", text)
    return re.sub(r"\s+", " ", text).strip()


def _numbers(text: str) -> set[str]:
    """Every numeric token in a line, digits only."""
    return {n for n in re.findall(r"\d+(?:\.\d+)?", text.translate(_DIGITS))}


def similarity(a: str, b: str) -> float:
    """
    How likely `a` is a mangled hearing of `b`.

    Plain `SequenceMatcher` on the raw strings is what produced four wrong labels
    on the first vehicle memo. Whisper answered two Tamil lines in Telugu script
    and one Tanglish line in Tamil script, so the *correct* pairings scored 0.11
    to 0.41 while wrong pairings that happened to share English words scored
    higher. A greedy assignment then handed line 7's audio to line 9's label.

    Three changes, each aimed at that:

      * stopwords removed, so "for the" does not make two English lines look alike
      * numbers weighted, because an amount is the one token that identifies a
        finance line and a matching number is strong evidence
      * a script mismatch is not fatal: transliterated Tanglish and Tamil share
        numbers and length even when the script differs

    Still a heuristic. The caller keeps the below-threshold result unmatched
    rather than guessing, and the operator reviews the mapping.
    """
    na, nb = _normalise(a), _normalise(b)
    if not na or not nb:
        return 0.0

    base = SequenceMatcher(None, na, nb).ratio()

    # Word-level overlap on the informative words.
    wa = {w for w in na.split() if w not in _STOPWORDS and len(w) > 1}
    wb = {w for w in nb.split() if w not in _STOPWORDS and len(w) > 1}
    word_score = len(wa & wb) / max(1, min(len(wa), len(wb)))

    # Numbers are the strongest signal a finance line offers.
    num_a, num_b = _numbers(a), _numbers(b)
    if num_a and num_b:
        number_score = len(num_a & num_b) / max(1, min(len(num_a), len(num_b)))
    else:
        number_score = 0.5  # neither line has a number; do not reward or punish

    return 0.4 * base + 0.25 * word_score + 0.35 * number_score


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", required=True, help="the single long voice note")
    parser.add_argument("--batch", required=True, help="quiet | street | vehicle | indoor-tv")
    parser.add_argument("--dir", default="voice-recordings")
    parser.add_argument("--noise-db", type=int, default=-20,
                        help="silence threshold; -35 misses a phone mic's noise floor")
    parser.add_argument("--min-silence", type=float, default=0.8)
    parser.add_argument("--merge-gap", type=float, default=DEFAULT_MERGE_GAP,
                        help="silences shorter than this are inside a sentence")
    parser.add_argument("--model", default="large-v3")
    parser.add_argument("--dry-split", action="store_true",
                        help="split and list segments without transcribing")
    parser.add_argument("--only", default=None,
                        help="comma-separated 1-based segment numbers to transcribe; "
                             "the rest reuse the transcript already in transcripts.json")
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

    regions = merge_close_regions(regions, args.merge_gap)
    if len(regions) != len(batch):
        print(
            f"after merging gaps < {args.merge_gap}s: {len(regions)} segments "
            f"(expected {len(batch)})",
            file=sys.stderr,
        )

    if len(regions) > len(batch):
        regions, merges = merge_to_count(regions, len(batch))
        print(
            f"merged {len(merges)} more pair(s) to reach {len(batch)}:",
            file=sys.stderr,
        )
        for start, end, gap in merges:
            print(f"  joined {start:.2f}s-{end:.2f}s across a {gap:.2f}s gap", file=sys.stderr)
    elif len(regions) < len(batch):
        print(
            f"WARNING: fewer segments than lines. A line was skipped or two ran "
            f"together. Matching will report which lines were not found.",
            file=sys.stderr,
        )

    audio_dir = Path(args.dir) / "audio"
    audio_dir.mkdir(parents=True, exist_ok=True)
    seg_dir = Path(args.dir) / "segments" / args.batch
    seg_dir.mkdir(parents=True, exist_ok=True)

    segments = []
    for index, (start, end) in enumerate(regions):
        target = seg_dir / f"seg-{index + 1:02d}.wav"
        cut(source, start, end, target)
        segments.append({"index": index, "start": round(start, 2), "end": round(end, 2),
                         "path": target})
        print(f"  segment {index + 1}: {start:.2f}s - {end:.2f}s ({end - start:.2f}s)",
              file=sys.stderr)

    if args.dry_split:
        print(json.dumps([{k: v for k, v in s.items() if k != "path"} for s in segments],
                         indent=2))
        return 0

    from faster_whisper import WhisperModel

    print(f"loading {args.model}...", file=sys.stderr)
    model = WhisperModel(args.model, device="cpu", compute_type="int8")

    wanted = None
    if args.only:
        wanted = {int(x) for x in args.only.split(",") if x.strip()}

    transcripts_path = Path(args.dir) / "transcripts.json"
    existing = json.loads(transcripts_path.read_text()) if transcripts_path.exists() else {}

    for segment in segments:
        line_no = segment["index"] + 1
        if wanted is not None and line_no not in wanted:
            # Reuse whatever a previous run already transcribed for this line.
            segment["heard"] = ""
            print(f"  seg {line_no}: skipped (--only)", file=sys.stderr)
            continue
        segment["heard"] = transcribe(model, segment["path"])
        print(f"  seg {line_no}: {segment['heard'][:70]!r}", file=sys.stderr)

    # A skipped segment takes its label from position, and its transcript from
    # whatever the file already holds for that prompt id.
    if wanted is not None and len(segments) == len(batch):
        for segment, prompt in zip(segments, batch):
            if segment["heard"] == "":
                segment["heard"] = existing.get(prompt["id"]) or ""
                print(
                    f"  seg {segment['index'] + 1}: reused {prompt['id']} -> "
                    f"{segment['heard'][:55]!r}",
                    file=sys.stderr,
                )

    # Greedy assignment: best similarity first, each prompt used at most once.
    # Greedy rather than Hungarian because the lists are small and a human
    # reviews the result anyway; a wrong assignment is visible, not silent.
    pairs = []
    for segment in segments:
        for prompt in batch:
            pairs.append((similarity(segment["heard"], prompt["say"]),
                          segment["index"], prompt["id"]))
    pairs.sort(reverse=True)

    assigned_segments: dict[int, str] = {}
    assigned_prompts: set[str] = set()
    scores: dict[int, float] = {}
    for score, seg_index, prompt_id in pairs:
        if seg_index in assigned_segments or prompt_id in assigned_prompts:
            continue
        # Below this the "match" is noise. Leaving it unmatched is honest.
        if score < 0.25:
            continue
        assigned_segments[seg_index] = prompt_id
        assigned_prompts.add(prompt_id)
        scores[seg_index] = score

    # ── Cross-check against order ────────────────────────────────────────────
    # The script prints the lines in sequence and the speaker reads them in that
    # order, so segment N is line N unless a line was skipped. Similarity alone
    # cannot be trusted across scripts: on the first vehicle memo whisper
    # answered two Tamil lines in Telugu script and one Tanglish line in Tamil
    # script, and the correct pairings scored 0.11-0.41 while wrong ones sharing
    # English words scored higher.
    #
    # So when the counts agree, order wins and every disagreement with the
    # similarity result is printed. When they disagree, order is not a safe
    # assumption (a skipped line would shift every label after it), so the
    # similarity result stands and unmatched lines stay unmatched.
    order_conflicts = []
    if len(segments) == len(batch):
        for segment, prompt in zip(segments, batch):
            seg_index = segment["index"]
            similar_id = assigned_segments.get(seg_index)
            if similar_id != prompt["id"]:
                order_conflicts.append(
                    (seg_index + 1, prompt["id"], similar_id,
                     scores.get(seg_index), similarity(segment["heard"], prompt["say"]))
                )
            assigned_segments[seg_index] = prompt["id"]
            scores[seg_index] = similarity(segment["heard"], prompt["say"])
        assigned_prompts = {p["id"] for p in batch}

    by_id = {p["id"]: p for p in batch}
    transcripts_path = Path(args.dir) / "transcripts.json"
    transcripts = json.loads(transcripts_path.read_text()) if transcripts_path.exists() else {}

    if order_conflicts:
        print("", file=sys.stderr)
        print(
            f"NOTE: {len(order_conflicts)} segment(s) where transcription similarity "
            f"disagreed with reading order. Order was used, because the script is read "
            f"in sequence. Spot-check these:",
            file=sys.stderr,
        )
        for line_no, by_order, by_sim, sim_score, order_score in order_conflicts:
            print(
                f"  line {line_no}: order says {by_order}, similarity said "
                f"{by_sim or 'nothing'} ({sim_score or 0:.2f}) vs {order_score:.2f}",
                file=sys.stderr,
            )
    elif len(segments) == len(batch):
        print("", file=sys.stderr)
        print(
            "order and similarity agree on every segment; labels are positional "
            "and corroborated",
            file=sys.stderr,
        )

    print("", file=sys.stderr)
    print("assignments:", file=sys.stderr)
    unmatched = []
    for segment in segments:
        prompt_id = assigned_segments.get(segment["index"])
        if prompt_id is None:
            unmatched.append(segment["index"] + 1)
            print(f"  seg {segment['index'] + 1}: UNMATCHED  {segment['heard'][:60]!r}",
                  file=sys.stderr)
            continue
        final = audio_dir / f"{prompt_id}.wav"
        cut(source, segment["start"], segment["end"], final)
        transcripts[prompt_id] = segment["heard"]
        score = similarity(segment["heard"], by_id[prompt_id]["say"])
        print(
            f"  seg {segment['index'] + 1} -> {prompt_id} ({score:.2f})  "
            f"{segment['heard'][:55]!r}",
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
