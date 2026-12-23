"""Russian speech recognition for Gora: GigaAM v3 (ONNX, int8) on the CPU, ~0.3 s for a phrase where whisper-large takes 6 s.

Speaks the part of the OpenAI API Gora uses: POST /v1/audio/transcriptions (multipart `file`) → {"text", "language": "ru"}.
Russian only: Gora sends other languages to whisper. Long recordings are cut on pauses (Silero VAD), the model hears up to ~25 s at once.
"""
import os
import subprocess
import threading

import numpy as np
import onnx_asr
import onnxruntime as rt
from fastapi import FastAPI, HTTPException, UploadFile

RATE = 16_000
MAX_WHOLE_S = 22
MAX_BYTES = 25 * 1024 * 1024

options = rt.SessionOptions()
options.intra_op_num_threads = int(os.environ.get("GIGAAM_THREADS", "6"))
model = onnx_asr.load_model("gigaam-v3-e2e-rnnt", quantization="int8", sess_options=options)
long_model = model.with_vad(onnx_asr.load_vad("silero"), max_speech_duration_s=MAX_WHOLE_S)
lock = threading.Lock()
model.recognize(np.zeros(RATE, dtype=np.float32), sample_rate=RATE)

app = FastAPI()


def decode(data: bytes) -> np.ndarray:
    done = subprocess.run(
        ["ffmpeg", "-nostdin", "-loglevel", "error", "-i", "pipe:0", "-f", "f32le", "-ac", "1", "-ar", str(RATE), "pipe:1"],
        input=data, capture_output=True, timeout=30,
    )
    if done.returncode != 0 or not done.stdout:
        raise HTTPException(400, "the recording could not be decoded")
    return np.frombuffer(done.stdout, dtype=np.float32)


@app.get("/health")
def health():
    return {"ok": True}


@app.post("/v1/audio/transcriptions")
def transcriptions(file: UploadFile):
    data = file.file.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise HTTPException(413, "the recording is too big")
    audio = decode(data)
    with lock:
        if len(audio) <= MAX_WHOLE_S * RATE:
            text = model.recognize(audio, sample_rate=RATE)
        else:
            text = " ".join(part.text.strip() for part in long_model.recognize(audio, sample_rate=RATE))
    return {"text": text.strip(), "language": "ru"}
