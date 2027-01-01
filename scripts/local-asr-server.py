#!/usr/bin/env python3
"""
A local OpenAI-compatible /v1/audio/transcriptions server, for development.

    python3 scripts/local-asr-server.py                  # large-v3, port 8770
    ASR_MODEL=small python3 scripts/local-asr-server.py  # smaller, faster

Why this exists: the app's transcription layer speaks the OpenAI audio API, and
the hosted options all cost something. Groq's free tier is 100 requests a day,
which a single verification run exhausts, and OpenRouter refuses audio below a
$0.50 balance. `faster-whisper` is already installed here and the large-v3
weights are already in the Hugging Face cache, so the cheapest way to exercise
the real code path is to serve the same API from this machine.

Point the app at it with:

    TRANSCRIBE_BASE_URL=http://127.0.0.1:8770/v1
    TRANSCRIBE_API_KEY=local
    TRANSCRIBE_MODEL=whisper-large-v3

`TRANSCRIBE_MODEL` is echoed back rather than used to pick a model: this server
loads exactly one, named by `ASR_MODEL`, and refusing every other name would
make the config awkward to switch between local and hosted.

Two behaviours differ from hosted Whisper, both deliberately:

  - `task` is always "transcribe", never "translate". faster-whisper will
    translate to English if asked, and translation is the exact failure that
    made an English prompt harmful in `src/lib/voice/transcribe.ts`.
  - When no `language` is given it detects, and reports what it detected, so
    the caller can see a misdetection instead of having to infer one.
"""
import io
import os
import sys
import time

import uvicorn
from fastapi import FastAPI, File, Form, UploadFile
from fastapi.responses import JSONResponse

MODEL_NAME = os.environ.get("ASR_MODEL", "large-v3")
COMPUTE_TYPE = os.environ.get("ASR_COMPUTE_TYPE", "int8")
DEVICE = os.environ.get("ASR_DEVICE", "cpu")
PORT = int(os.environ.get("ASR_PORT", "8770"))

app = FastAPI(title="local-asr")

_model = None


def model():
    """Loaded once, on first request, so `--help` and startup stay instant."""
    global _model
    if _model is None:
        from faster_whisper import WhisperModel

        started = time.time()
        _model = WhisperModel(MODEL_NAME, device=DEVICE, compute_type=COMPUTE_TYPE)
        print(f"[local-asr] loaded {MODEL_NAME} on {DEVICE}/{COMPUTE_TYPE} "
              f"in {time.time() - started:.1f}s", flush=True)
    return _model


@app.get("/v1/models")
def models():
    return {"object": "list", "data": [{"id": "whisper-large-v3", "object": "model"}]}


@app.get("/health")
def health():
    return {"status": "ok", "model": MODEL_NAME, "loaded": _model is not None}


@app.post("/v1/audio/transcriptions")
async def transcriptions(
    file: UploadFile = File(...),
    model_name: str = Form("whisper-large-v3", alias="model"),
    language: str | None = Form(None),
    prompt: str | None = Form(None),
    response_format: str = Form("json"),
):
    audio = await file.read()
    if not audio:
        return JSONResponse({"error": {"message": "empty audio"}}, status_code=422)

    started = time.time()
    segments, info = model().transcribe(
        io.BytesIO(audio),
        language=language or None,
        task="transcribe",
        beam_size=5,
        vad_filter=False,
        # `prompt` is accepted and ignored on purpose: an English prompt made
        # hosted Whisper translate Tamil rather than transcribe it, and the app
        # no longer sends one. Honouring it here would reintroduce a failure the
        # app deliberately removed.
        initial_prompt=None,
    )

    text = "".join(segment.text for segment in segments).strip()
    elapsed = time.time() - started
    print(f"[local-asr] {file.filename} lang={info.language} "
          f"p={info.language_probability:.2f} {elapsed:.1f}s :: {text[:60]}", flush=True)

    if response_format == "verbose_json":
        return {
            "task": "transcribe",
            "language": info.language,
            "duration": info.duration,
            "text": text,
            "segments": [
                {"id": i, "start": s.start, "end": s.end, "text": s.text}
                for i, s in enumerate([])
            ],
        }

    return {"text": text}


if __name__ == "__main__":
    print(f"[local-asr] serving {MODEL_NAME} on http://127.0.0.1:{PORT}/v1", flush=True)
    uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="warning")
