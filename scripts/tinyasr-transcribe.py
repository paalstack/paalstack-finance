#!/usr/bin/env python3
"""
Transcribes the recording pack with tinyasr and writes the shape the eval reads.

    ~/.venvs/tinyasr/bin/python scripts/tinyasr-transcribe.py --out=/tmp/tinyasr.json
    pnpm voice:asr-eval --asr=/tmp/tinyasr.json

Writes {"<id>": {"text": "...", "language": "...", "duration": 0.3}}, the same
file `scripts/asr_transcribe.py` produces with faster-whisper. That is the point:
two recognisers, one scorer, and the comparison is arithmetic rather than opinion.

Why this sits beside the faster-whisper script: tinyasr is a 38 MB INT4
Zipformer that decodes a five second clip in 0.1 to 0.6 seconds on this CPU,
where large-v3 takes tens of seconds per clip and cannot be iterated on. The
cost is accuracy, and the numbers below are what that costs.

Measured on the 30 committed clips, forced language, no prompt:

    condition   WER      numbers intact   extraction usable
    street      35.6%    8/10             9/10
    indoor-tv   49.3%    7/10             6/10
    vehicle     50.3%    6/10             6/10

large-v3 on the same clips: 53.6%, 71.7% and 50.2% WER, 24/30 usable against
21/30 here. Lower word error and fewer intact amounts at the same time, which is
why WER is not the headline. `numbers intact` is: an amount is the field that
must survive.

## The language hint is not detection

The pack comes from `prompts.json` and the language is passed explicitly.
tinyasr's detection only picks among the languages in the loaded pack, and
`ta-te-kn-ml` contains Telugu and Kannada, the exact confusion whisper already
shows on this product. Forcing the hint makes this a fair test of recognition
and an unfair test of detection, so a `language match: 30/30` line from this run
means nothing. Detection is a separate question and is not measured here.
"""
import argparse
import json
import sys
import time
from pathlib import Path

# One pack per language group. Tamil and Tanglish share a pack because Tanglish
# is Tamil words in Latin script, and the pack returns both scripts.
PACK_FOR_LANGUAGE = {
    'ta': ('ta-te-kn-ml', 'ta'),
    'mixed': ('ta-te-kn-ml', 'ta'),
    'en': ('en-es-it-pt', 'en'),
}

AUDIO_EXTS = ('.wav', '.m4a', '.ogg', '.opus', '.mp3', '.webm', '.aac', '.flac')


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--dir', default='voice-recordings')
    parser.add_argument('--out', default='/tmp/tinyasr.json')
    parser.add_argument('--threads', type=int, default=4)
    parser.add_argument('--only', default=None, help='comma-separated prompt ids')
    args = parser.parse_args()

    audio_dir = Path(args.dir) / 'audio'
    prompts_path = Path(args.dir) / 'prompts.json'
    if not audio_dir.is_dir():
        print(f'ERROR: no audio directory at {audio_dir}', file=sys.stderr)
        return 2
    if not prompts_path.is_file():
        print(f'ERROR: no prompt file at {prompts_path}', file=sys.stderr)
        return 2

    try:
        import tinyasr
    except ImportError:
        print(
            'ERROR: tinyasr is not installed in this interpreter.\n'
            '  uv venv --python 3.12 ~/.venvs/tinyasr\n'
            '  uv pip install --python ~/.venvs/tinyasr/bin/python tinyasr\n'
            '  ~/.venvs/tinyasr/bin/python scripts/tinyasr-transcribe.py',
            file=sys.stderr,
        )
        return 2

    prompts = {row['id']: row for row in json.loads(prompts_path.read_text())['prompts']}
    wanted = {w.strip() for w in args.only.split(',')} if args.only else None

    files = sorted(p for p in audio_dir.iterdir() if p.suffix.lower() in AUDIO_EXTS)
    if wanted:
        files = [p for p in files if p.stem in wanted]
    if not files:
        print(f'ERROR: no audio files in {audio_dir}', file=sys.stderr)
        return 2

    models = {}

    def model_for(pack):
        if pack not in models:
            started = time.time()
            models[pack] = tinyasr.Model(pack, threads=args.threads)
            print(
                'loaded %s in %.2fs languages=%s'
                % (pack, time.time() - started, ','.join(models[pack].languages)),
                file=sys.stderr,
                flush=True,
            )
        return models[pack]

    results = {}

    for index, path in enumerate(files, start=1):
        prompt = prompts.get(path.stem) or {}
        language = prompt.get('language', 'en')
        pack, hint = PACK_FOR_LANGUAGE.get(language, PACK_FOR_LANGUAGE['en'])

        started = time.time()
        try:
            result = model_for(pack).transcribe(str(path), language=hint)
            text = result.text.strip()
            detected = result.pieces[0].language if result.pieces else hint
        except Exception as error:
            text = ''
            detected = 'error'
            print('%s FAILED: %s' % (path.stem, error), file=sys.stderr, flush=True)

        elapsed = time.time() - started
        results[path.stem] = {
            'text': text,
            'language': detected,
            'duration': round(elapsed, 2),
        }
        print(
            '[%d/%d] %s %-5s %5.2fs :: %s'
            % (index, len(files), path.stem, language, elapsed, text[:70]),
            file=sys.stderr,
            flush=True,
        )

    Path(args.out).write_text(json.dumps(results, ensure_ascii=False, indent=2))
    print('wrote %s (%d files)' % (args.out, len(results)), file=sys.stderr)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
