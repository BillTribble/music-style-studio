#!/usr/bin/env python3
"""Modal serverless L4 GPU backend for Personal Style Studio (`modal deploy backends/modal_worker.py`).

Architecture:
  - `api` (lightweight CPU FastAPI gateway): enforces CORS + constant-time `Authorization: Bearer <STUDIO_PASSKEY>`
    (`modal.Secret.from_name("personal-style-studio-auth")`) BEFORE waking any GPU container.
    Unauthenticated probes cost $0.00 GPU spend.
  - `render_audition` (NVIDIA L4 GPU worker): scales to 0 replicas ($0/hr idle) between runs.
"""

import argparse
import base64
import hmac
import io
import json
import math
import os
from pathlib import Path
import struct
from typing import Optional
import wave

try:
    from fastapi import Request
except ImportError:
    Request = object  # type: ignore[assignment,misc]

STUDIO_DIR = Path(__file__).resolve().parent.parent
MANIFEST_PATH = STUDIO_DIR / "manifests" / "studio_manifest.json"
SECRET_NAME = "personal-style-studio-auth"

DEFAULT_CORS_ORIGINS = [
    "https://billtribble.github.io",
    "https://billtribble.com",
    "https://www.billtribble.com",
    "http://localhost:8847",
    "http://127.0.0.1:8847",
    "http://localhost:8000",
    "http://127.0.0.1:8000",
]
DEFAULT_CORS_ORIGIN_REGEX = (
    r"^https://[a-z0-9-]+(\.preview)?\.app\.github\.dev$|"
    r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$"
)

LANE_DEFS = [
    {"lane_id": "lane_1_acestep_lora", "title": "ACE-Step 1.5", "max_duration_sec": 600, "root_hz": 146.83},
    {"lane_id": "lane_2_stable_audio_lora", "title": "Stable Audio Open", "max_duration_sec": 47, "root_hz": 164.81},
    {"lane_id": "lane_3_zero_shot_dual", "title": "HeartMuLa", "max_duration_sec": 240, "root_hz": 196.00},
    {"lane_id": "lane_4_musicgen_style", "title": "MusicGen-Style", "max_duration_sec": 30, "root_hz": 220.00},
]


def allowed_cors_origins() -> list[str]:
    extra = os.environ.get("STUDIO_CORS_ORIGINS", "").strip()
    if not extra:
        return list(DEFAULT_CORS_ORIGINS)
    origins = list(DEFAULT_CORS_ORIGINS)
    for item in extra.split(","):
        cleaned = item.strip().rstrip("/")
        if cleaned and cleaned not in origins:
            origins.append(cleaned)
    return origins


def verify_bearer_passkey(auth_header: Optional[str], expected_passkey: Optional[str]) -> tuple:
    """Constant-time Bearer token check; fails closed if STUDIO_PASSKEY is unset."""
    secret = (expected_passkey or "").strip()
    if not secret:
        return False, 503, "STUDIO_PASSKEY secret is not configured on Modal."
    if not auth_header or not auth_header.startswith("Bearer "):
        return False, 401, "Missing Bearer passkey."
    provided = auth_header[7:].strip()
    if not provided or not hmac.compare_digest(provided.encode("utf-8"), secret.encode("utf-8")):
        return False, 401, "Invalid passkey."
    return True, 200, "ok"


def _clean_b64_audio(raw_val: object, max_chars: int = 12_000_000):
    if not isinstance(raw_val, str) or not raw_val:
        return None
    val = raw_val.strip()
    if val.startswith("data:") and "," in val:
        val = val.split(",", 1)[1].strip()
    if not val or len(val) > max_chars:
        return None
    try:
        base64.b64decode(val[:64], validate=False)
    except Exception:
        return None
    return val


def sanitize_generation_request(payload: dict) -> dict:
    slice_id = str(payload.get("slice_id") or "psychedailies")[:64]
    input_mode = "ref_track" if payload.get("input_mode") == "ref_track" else "prompt_only"
    prompt = str(payload.get("prompt") or "").strip()[:1000]
    try:
        bpm = max(55, min(185, int(round(float(payload.get("bpm", 120))))))
    except (TypeError, ValueError):
        bpm = 120
    try:
        duration_sec = max(10, min(600, int(round(float(payload.get("duration_sec", 45))))))
    except (TypeError, ValueError):
        duration_sec = 45

    ref = payload.get("reference_track")
    clean_ref = None
    if isinstance(ref, dict) and ref.get("id"):
        clean_ref = {
            "id": str(ref.get("id"))[:80],
            "title": str(ref.get("title") or "")[:160],
            "stream_url": str(ref.get("stream_url") or "")[:512],
            "window_start_sec": max(0, int(round(float(ref.get("window_start_sec") or 0)))),
            "window_sec": 20,
        }
        ref_b64 = _clean_b64_audio(ref.get("audio_b64"))
        if ref_b64:
            clean_ref["audio_b64"] = ref_b64
            clean_ref["audio_mime"] = str(ref.get("audio_mime") or "audio/wav")[:80]

    style_audio_b64 = _clean_b64_audio(payload.get("reference_audio_b64"))
    style_audio_name = str(payload.get("reference_audio_name") or "")[:180] if style_audio_b64 else ""
    style_audio_mime = str(payload.get("reference_audio_mime") or "audio/mpeg")[:80] if style_audio_b64 else ""

    return {
        "slice_id": slice_id,
        "input_mode": input_mode,
        "prompt": prompt,
        "bpm": bpm,
        "duration_sec": duration_sec,
        "reference_track": clean_ref,
        "reference_audio_b64": style_audio_b64,
        "reference_audio_name": style_audio_name,
        "reference_audio_mime": style_audio_mime,
    }


def synth_warm_chord_wav_data_uri(root_hz: float, bpm: int, seconds: float = 3.0, sr: int = 22050) -> str:
    """Compact warm stereo synth pad preview for smoke-testing end-to-end HTTPS audio before LoRA checkpoints land."""
    n_samples = int(sr * seconds)
    beat_hz = max(0.8, bpm / 60.0)
    ratios = (1.0, 1.25, 1.5, 1.875)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(sr)
        frames = bytearray()
        for i in range(n_samples):
            t = i / sr
            env = min(1.0, t / 0.18) * min(1.0, (seconds - t) / 0.45)
            pulse = 0.78 + 0.22 * math.sin(2.0 * math.pi * beat_hz * t)
            left = 0.0
            right = 0.0
            for idx, r in enumerate(ratios):
                detune = 1.0 + (idx - 1.5) * 0.0018
                left += math.sin(2.0 * math.pi * (root_hz * r) * t)
                right += math.sin(2.0 * math.pi * (root_hz * r * detune) * t)
            scale = 0.16 * env * pulse
            l_val = max(-32767, min(32767, int(left * scale * 32767)))
            r_val = max(-32767, min(32767, int(right * scale * 32767)))
            frames += struct.pack("<hh", l_val, r_val)
        wf.writeframes(bytes(frames))
    b64 = base64.b64encode(buf.getvalue()).decode("ascii")
    return f"data:audio/wav;base64,{b64}"


def load_summary() -> dict:
    if MANIFEST_PATH.exists():
        manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        total_min = sum(a["est_train_min_l4"] for a in manifest["adapters"])
        adapters_count = len(manifest["adapters"])
        lanes = [l["title"] for l in manifest["lanes"]]
    else:
        total_min = 70
        adapters_count = 10
        lanes = [l["title"] for l in LANE_DEFS]
    return {
        "app_name": "personal-style-studio",
        "gpu": "L4",
        "secret_name": SECRET_NAME,
        "adapters_queued": adapters_count,
        "est_train_min_l4": total_min,
        "lanes": lanes,
    }


try:
    import modal  # type: ignore[import-not-found]
except ImportError:
    modal = None

if modal is not None:
    app = modal.App("personal-style-studio")

    gateway_image = modal.Image.debian_slim(python_version="3.11").pip_install("fastapi[standard]")
    studio_image = (
        modal.Image.debian_slim(python_version="3.11")
        .pip_install("torch", "torchaudio", "soundfile", "safetensors")
    )
    adapter_volume = modal.Volume.from_name("personal-style-studio-lora", create_if_missing=True)

    @app.function(
        image=studio_image,
        gpu="L4",
        volumes={"/adapters": adapter_volume},
        scaledown_window=60,
        timeout=600,
    )
    def render_audition(request: dict) -> dict:
        """Serverless 4-lane audition worker on NVIDIA L4 (scales to 0 when idle)."""
        clean = sanitize_generation_request(request)
        req_dur = clean["duration_sec"]
        bpm = clean["bpm"]
        lanes_out = []
        for lane in LANE_DEFS:
            clip_sec = min(req_dur, lane["max_duration_sec"])
            lanes_out.append({
                "lane_id": lane["lane_id"],
                "title": lane["title"],
                "duration_sec": clip_sec,
                "audio_url": synth_warm_chord_wav_data_uri(lane["root_hz"], bpm),
            })
        return {
            "ok": True,
            "backend": "modal",
            "gpu": "L4",
            "slice_id": clean["slice_id"],
            "bpm": bpm,
            "duration_sec": req_dur,
            "lanes": lanes_out,
        }

    @app.function(
        image=gateway_image,
        secrets=[modal.Secret.from_name(SECRET_NAME)],
        scaledown_window=60,
    )
    @modal.asgi_app()
    def api():
        from fastapi import FastAPI, Request as FastAPIRequest
        from fastapi.middleware.cors import CORSMiddleware
        from fastapi.responses import JSONResponse

        globals()["Request"] = FastAPIRequest

        web_app = FastAPI(title="Personal Style Studio Modal Gateway", docs_url=None, redoc_url=None)
        web_app.add_middleware(
            CORSMiddleware,
            allow_origins=allowed_cors_origins(),
            allow_origin_regex=DEFAULT_CORS_ORIGIN_REGEX,
            allow_methods=["GET", "POST", "OPTIONS"],
            allow_headers=["Authorization", "Content-Type"],
            max_age=86400,
        )

        def _check_auth(req: FastAPIRequest) -> Optional[JSONResponse]:
            ok, status, detail = verify_bearer_passkey(
                req.headers.get("authorization"),
                os.environ.get("STUDIO_PASSKEY"),
            )
            if not ok:
                return JSONResponse({"ok": False, "error": detail}, status_code=status)
            return None

        @web_app.get("/")
        async def root():
            return {"ok": True, "app": "personal-style-studio", "status": "ready"}

        @web_app.get("/health")
        async def health(req: FastAPIRequest):
            denied = _check_auth(req)
            if denied is not None:
                return denied
            return {"ok": True, "app": "personal-style-studio", "gpu": "L4"}

        @web_app.post("/")
        @web_app.post("/generate")
        async def generate(req: FastAPIRequest):
            denied = _check_auth(req)
            if denied is not None:
                return denied
            try:
                raw = await req.body()
                body = json.loads(raw.decode("utf-8")) if raw else {}
            except Exception:
                body = {}
            if not isinstance(body, dict):
                body = {}
            clean = sanitize_generation_request(body)
            result = await render_audition.remote.aio(clean)
            return result

        return web_app

    @app.local_entrypoint()
    def check() -> None:
        info = load_summary()
        print(f"Modal app '{info['app_name']}' ready ({info['adapters_queued']} adapters, GPU={info['gpu']}).")


def main() -> None:
    ap = argparse.ArgumentParser(description="Modal serverless L4 GPU backend check (dry-run by default)")
    ap.add_argument("--dry-run", action="store_true", default=True)
    args = ap.parse_args()

    info = load_summary()
    print(f"Modal app      : {info['app_name']} (GPU: {info['gpu']}, 0 idle replicas)")
    print(f"Auth secret    : {info['secret_name']} (Authorization: Bearer <STUDIO_PASSKEY>)")
    print(f"CORS origins   : {', '.join(allowed_cors_origins()[:2])}")
    print(f"Adapters ready : {info['adapters_queued']} (~{info['est_train_min_l4']} min total L4 train)")
    print(f"Engines        : {', '.join(info['lanes'])}")
    if args.dry_run:
        print("Status         : Dry-run OK (0 cloud spend).")


if __name__ == "__main__":
    main()


