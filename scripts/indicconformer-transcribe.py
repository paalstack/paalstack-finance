#!/usr/bin/env python3
"""
IndicConformer 600M on CPU, over the finance recording pack.

    ~/.venvs/indicconformer/bin/python scripts/indicconformer-transcribe.py --out=/tmp/ic.json
    pnpm voice:asr-eval --asr=/tmp/ic.json

Writes the same `{"<id>": {"text", "language", "duration"}}` shape as
`asr_transcribe.py` and `tinyasr-transcribe.py`, so all three score through one
harness.

## What this model is

AI4Bharat's IndicConformer, a hybrid CTC/RNNT Conformer trained on Vistaar. The
multilingual 600M checkpoint covers **22 Indic languages and no English at all**,
which is a fact about the checkpoint, not a configuration mistake: pass
`language_id='en'` and the CTC decoder raises `KeyError: 'en'` because there is
no English head or English mask to index. For an English clip you need Whisper
or a hosted model, which is why the multilingual path is not a drop-in
replacement for the current recogniser.

The monolingual checkpoints are smaller and cheaper. Tamil is 500 MB and loads
in 29s against 411s for the multilingual 2.4 GB file.

## Why the environment is pinned

NeMo 1.23 (AI4Bharat's fork) predates numpy 2, and pip resolves the newest of
everything, which produces a chain of import errors that each look unrelated:

    np.sctypes removed            -> numpy<2
    numpy.long removed            -> scipy<1.14
    ml_dtypes / onnx too new      -> ml_dtypes<0.5, onnx<1.17
    pandas C extension vs numpy   -> pandas 2.2.2 rebuilt against numpy 1.26
    numba wants numpy<=2.0        -> numba 0.60, llvmlite 0.43
    pyarrow 27 wants numpy>=2     -> pyarrow 16.1

Install them in one transaction so the resolver sees the whole set:

    uv pip install --python ~/.venvs/indicconformer/bin/python \\
      "numpy==1.26.4" "scipy==1.13.1" "numba==0.60.0" "llvmlite==0.43.0" \\
      "pandas==2.2.2" "pyarrow==16.1.0" "ml_dtypes==0.4.1" "onnx==1.16.2"

NeMo 3.0 from PyPI cannot load these checkpoints: the tokenizer type
`multilingual` exists only in AI4Bharat's fork. So the fork is installed from
source, no-deps, over the top:

    git clone --branch nemo-v2 https://github.com/AI4Bharat/NeMo.git
    uv pip install --python ~/.venvs/indicconformer/bin/python \\
      --no-deps --editable ~/.cache/indicconformer/NeMo

and the fork's own deps added explicitly, at versions that predate the churn:
`huggingface_hub==0.23.2`, `transformers==4.41.2`, `datasets==2.20.0`,
`pytorch-lightning==2.4.0`, `wget`, `ipython`.

## Two code-level shims, both required

`torch.jit.script` moved to `torch.jit._script` in torch 2.16, and NeMo 1.23
imports the old path at module scope, so the attribute is restored before the
import. `EncDecHybridRNNTCTCBPEModel` is restored directly rather than through
`ASRModel.restore_from`, which dispatches to the abstract base and raises.

## Measured on this box (i7-1255U, 6 vCPU, no GPU)

    model                          load     per clip   peak RSS
    multilingual 600M (2.4 GB)     411s     n/a        5.5 GB
    Tamil large (500 MB)           29s      0.25-1.0s  1.8 GB

The multilingual load takes seven minutes and holds 5.5 GB, which on a 9.7 GB
box with other services running is the real constraint, not the decode.
"""

import argparse
import json
import os
import sys
import time
from pathlib import Path

import torch

# --- compatibility shims, before NeMo is imported ---------------------------
if not hasattr(torch.jit, "script"):
    torch.jit.script = torch.jit._script.script  # type: ignore[attr-defined]
if not hasattr(torch.jit, "export"):
    torch.jit.export = torch.jit._script.export  # type: ignore[attr-defined]
# ---------------------------------------------------------------------------

import nemo.collections.asr as nemo_asr  # noqa: E402

MULTILINGUAL = "https://objectstore.e2enetworks.net/indicconformer/models/indicconformer_stt_multi_hybrid_rnnt_600m.nemo"
TAMIL = "https://objectstore.e2enetworks.net/indicconformer/models/indicconformer_stt_ta_hybrid_rnnt_large.nemo"

AUDIO_EXTS = (".wav", ".m4a", ".ogg", ".opus", ".mp3", ".webm", ".aac", ".flac")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--dir", default="voice-recordings")
    parser.add_argument("--out", default="/tmp/indicconformer.json")
    parser.add_argument(
        "--model",
        default="/home/paalstack/.cache/indicconformer/indicconformer_ta_large.nemo",
        help="path to a .nemo checkpoint",
    )
    parser.add_argument(
        "--language",
        default="ta",
        help="language_id passed to the decoder; must exist in the checkpoint",
    )
    parser.add_argument("--only", default=None, help="comma-separated prompt ids")
    parser.add_argument(
        "--all-languages",
        action="store_true",
        help="transcribe every clip with --language instead of filtering by prompt language",
    )
    args = parser.parse_args()

    audio_dir = Path(args.dir) / "audio"
    prompts_path = Path(args.dir) / "prompts.json"
    if not audio_dir.is_dir():
        print(f"ERROR: no audio directory at {audio_dir}", file=sys.stderr)
        return 2

    if not Path(args.model).is_file():
        print(
            f"ERROR: no checkpoint at {args.model}\n"
            f"  Tamil (500 MB):       curl -L -o {args.model} {TAMIL}\n"
            f"  multilingual (2.4 GB, no English): {MULTILINGUAL}",
            file=sys.stderr,
        )
        return 2

    prompts = {}
    if prompts_path.is_file():
        prompts = {row["id"]: row for row in json.loads(prompts_path.read_text())["prompts"]}

    files = sorted(p for p in audio_dir.iterdir() if p.suffix.lower() in AUDIO_EXTS)
    if args.only:
        wanted = {w.strip() for w in args.only.split(",")}
        files = [p for p in files if p.stem in wanted]

    if not args.all_languages:
        # The Tamil checkpoint only speaks Tamil. A Tanglish clip is Tamil words
        # in Latin script, so it belongs in the same pass.
        files = [
            p
            for p in files
            if prompts.get(p.stem, {}).get("language", "ta") in ("ta", "mixed")
        ]

    if not files:
        print("ERROR: no clips selected", file=sys.stderr)
        return 2

    started = time.time()
    model = nemo_asr.models.EncDecHybridRNNTCTCBPEModel.restore_from(
        args.model, map_location="cpu"
    )
    model.eval()
    print(
        f"loaded {Path(args.model).name} in {time.time() - started:.1f}s", file=sys.stderr
    )

    # CTC is the cheap path on CPU. RNNT would run the decoder loop per frame.
    model.change_decoding_strategy(decoder_type="ctc")

    results = {}
    for index, path in enumerate(files, start=1):
        clip_started = time.time()
        try:
            with torch.inference_mode():
                out = model.transcribe(
                    [str(path)], batch_size=1, language_id=args.language, verbose=False
                )
            text = out[0] if out else ""
            # transcribe() has returned both a bare string and a list of
            # Hypothesis objects across NeMo versions; unwrap whatever arrived
            # rather than stringifying a list into the transcript.
            if isinstance(text, (list, tuple)):
                text = text[0] if text else ""
            if hasattr(text, "text"):
                text = text.text
            text = str(text).strip()
        except Exception as error:  # noqa: BLE001 - report, do not abort the batch
            text = ""
            print(f"{path.stem} FAILED: {error}", file=sys.stderr, flush=True)

        elapsed = time.time() - clip_started
        results[path.stem] = {
            "text": text,
            "language": args.language,
            "duration": round(elapsed, 2),
        }
        print(
            f"[{index}/{len(files)}] {path.stem} {elapsed:6.2f}s :: {text[:70]}",
            file=sys.stderr,
            flush=True,
        )

    Path(args.out).write_text(json.dumps(results, ensure_ascii=False, indent=2))
    print(f"wrote {args.out} ({len(results)} files)", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
