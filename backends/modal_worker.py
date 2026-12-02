#!/usr/bin/env python3
"""Modal serverless L4 GPU backend & one-time Volume pre-training pipeline for Personal Style Studio.

Architecture:
  - `api` (lightweight CPU FastAPI gateway): enforces CORS + constant-time `Authorization: Bearer <STUDIO_PASSKEY>`
    (`modal.Secret.from_name("personal-style-studio-auth")`) BEFORE waking any GPU container.
    Exposes `/health`, `/pretrain/status`, `/pretrain` (async background spawn), `/generate` (async `.spawn()` when
    `async_job=true` + synchronous backward-compat fallback), `/generate/async`, and `/generate/status`.
  - `pretrain_all` / `run_pretrain_job` (one-time NVIDIA L4 GPU training job):
    Pulls all 52 full-length released tracks from `BillTribble/music-map` GitHub Releases (or local `--tracks-dir`
    lossless masters) into persistent `modal.Volume.from_name("personal-style-studio-models")`, builds per-profile
    CLAP 512-dim style embedding banks + medoid reference stems, and trains real `peft` LoRA adapters for
    `ACE-Step` (`ACEStepTransformer2DModel`) and `MusicGen` (`MusicgenForConditionalGeneration`) across all 5 profiles.
  - `run_generate_job` / `render_audition` (NVIDIA L4 GPU inference worker, scales to 0 replicas when idle):
    Loads pre-trained profile artifacts & LoRA weights from `/models/profiles/<slice_id>` (plus optional custom
    `reference_audio_b64` uploads or `reference_track` windows) and commits progressive per-lane audio updates to
    `/models/jobs/<job_id>.json` so each lane unlocks immediately in the UI without ever hitting HTTP gateway timeouts.
"""

import argparse
import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hmac
import inspect
import io
import json
import math
import os
from pathlib import Path
import re
import secrets
import shutil
import struct
import subprocess
import tempfile
import threading
import time
from typing import Any, Callable, Dict, List, Optional, Tuple
import urllib.parse
import urllib.request
import wave

try:
    from fastapi import Request
except ImportError:
    Request = object  # type: ignore[assignment,misc]

STUDIO_DIR = Path(__file__).resolve().parent.parent
MANIFEST_PATH = STUDIO_DIR / "manifests" / "studio_manifest.json"
CONTAINER_MANIFEST_PATH = Path("/app/manifests/studio_manifest.json")
PUBLIC_MANIFEST_URL = "https://billtribble.github.io/music-style-studio/manifests/studio_manifest.json"

FLOWING_WAVE_27_REF_REL_PATH = Path("assets/refs/flowing_wave_27_beats_vocals.mp3")
FLOWING_WAVE_27_REF_LOCAL_PATH = STUDIO_DIR / FLOWING_WAVE_27_REF_REL_PATH
CONTAINER_FLOWING_WAVE_27_REF_PATH = Path("/app") / FLOWING_WAVE_27_REF_REL_PATH
FLOWING_WAVE_27_REF_PUBLIC_URL = (
    "https://billtribble.github.io/music-style-studio/assets/refs/flowing_wave_27_beats_vocals.mp3"
)
FLOWING_WAVE_27_REF_START_SEC = 2049.0  # 34:09 in 35:23.70 lossless master (beats + vocals climax)
FLOWING_WAVE_27_REF_DURATION_SEC = 30.0

SECRET_NAME = "personal-style-studio-auth"
VOLUME_NAME = "personal-style-studio-models"

SLUG_RE = re.compile(r"^[a-zA-Z0-9_-]{1,80}$")
JOB_ID_RE = re.compile(r"^gen_[a-z0-9_]{10,48}$")
EVAL_ID_RE = re.compile(r"^eval_[a-z0-9_]{10,48}$")
RENDER_FILE_RE = re.compile(r"^[a-zA-Z0-9._-]{3,120}\.(mp3|wav|json)$")
HF_TOKEN_RE = re.compile(r"^hf_[A-Za-z0-9_-]{6,256}$")
MAX_REF_AUDIO_B64_CHARS = 16_000_000  # ~12 MiB decoded audio ceiling

SAO_REPO_ID = "stabilityai/stable-audio-open-1.0"
HEARTLIB_GIT_PIN = "git+https://github.com/HeartMuLa/heartlib.git@164788308875289016d2f7ab46dba7f77a649cf8"
HEARTMULA_GEN_REPO = "HeartMuLa/HeartMuLaGen"
HEARTMULA_OSS_3B_REPO = "HeartMuLa/HeartMuLa-oss-3B-happy-new-year"
HEARTCODEC_OSS_REPO = "HeartMuLa/HeartCodec-oss-20260123"
HEARTMULA_IMAGE_PACKAGES = (
    "torch==2.6.0",
    "torchaudio==2.6.0",
    "torchvision==0.21.0",
    "transformers==4.57.0",
    "tokenizers==0.22.1",
    "accelerate==1.12.0",
    "torchtune==0.4.0",
    "torchao==0.9.0",
    "bitsandbytes==0.49.0",
    "tqdm==4.67.1",
    "einops==0.8.1",
    "vector-quantize-pytorch==1.27.15",
    "modelscope==1.33.0",
    "numpy==2.0.2",
    "scipy==1.14.1",
    "numba==0.61.2",
    "librosa==0.11.0",
    "muq==0.1.0",
    "huggingface_hub>=0.27.0,<1.0.0",
    "soundfile",
    "sentencepiece",
    "protobuf",
    "safetensors",
    HEARTLIB_GIT_PIN,
)
GENERATE_JOB_TTL_SEC = 3600  # Clean up finished/old job files older than 1 hour
GENERATE_JOB_STALE_SEC = 1320  # 22m ceiling (> 20m GPU worker timeout)
EVAL_JOB_STALE_SEC = 2100  # 35m ceiling (> 30m eval worker timeout)
MAX_RENDER_BUNDLES = 25  # Keep last 25 render folders in `/models/renders/`
MAX_EVAL_BUNDLES = 15  # Keep last 15 eval suites in `/models/evals/`

LANE_FILE_SLUGS = {
    "lane_1_acestep_lora": "01_ace_step",
    "lane_2_stable_audio_lora": "02_stable_audio",
    "lane_3_zero_shot_dual": "03_heartmula",
    "lane_4_musicgen_style": "04_musicgen_style",
}

ALLOWED_AUDIO_URL_HOSTS = frozenset({
    "github.com",
    "release-assets.githubusercontent.com",
    "objects.githubusercontent.com",
    "raw.githubusercontent.com",
    "billtribble.github.io",
    "billtribble.com",
    "www.billtribble.com",
})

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
    {"lane_id": "lane_3_zero_shot_dual", "title": "HeartMuLa 3B", "max_duration_sec": 240, "root_hz": 196.00},
    {"lane_id": "lane_4_musicgen_style", "title": "MusicGen-Style", "max_duration_sec": 30, "root_hz": 220.00},
]

PROFILE_ORDER = [
    "psychedailies",
    "flowing_wave_27",
    "lucid_crystal_temple",
    "spirit_guides",
    "latest_core_mix",
    "le_garage_hermetique",
]

EVAL_STYLE_ORDER = [
    "flowing_wave_27",
    "lucid_crystal_temple",
    "spirit_guides",
    "le_garage_hermetique",
    "psychedailies",
    "latest_core_mix",
    "none_base",
]

EVAL_SWEEP_DEFS = [
    {"id": "flowing_wave_prompt", "label": "Flowing Wave · Prompt", "short_slug": "fw_prompt"},
    {"id": "flowing_wave_ref", "label": "Flowing Wave · + Ref", "short_slug": "fw_ref"},
    {"id": "matched_style_prompt", "label": "Matched prompt", "short_slug": "matched"},
]

_MODEL_RAM_CACHE: Dict[str, Any] = {}


def models_root() -> Path:
    return Path(os.environ.get("STUDIO_MODELS_DIR", "/models"))


def utc_now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def safe_slug(val: Any, default: str = "psychedailies") -> str:
    s = str(val or "").strip()
    if SLUG_RE.match(s):
        return s
    return default


def is_allowed_audio_url(url: str) -> bool:
    try:
        parsed = urllib.parse.urlparse(str(url or "").strip())
    except Exception:
        return False
    if parsed.scheme != "https":
        return False
    host = (parsed.hostname or "").lower()
    return host in ALLOWED_AUDIO_URL_HOSTS


def allowed_cors_origins() -> List[str]:
    extra = os.environ.get("STUDIO_CORS_ORIGINS", "").strip()
    if not extra:
        return list(DEFAULT_CORS_ORIGINS)
    origins = list(DEFAULT_CORS_ORIGINS)
    for item in extra.split(","):
        cleaned = item.strip().rstrip("/")
        if cleaned and cleaned not in origins:
            origins.append(cleaned)
    return origins


def verify_bearer_passkey(auth_header: Optional[str], expected_passkey: Optional[str]) -> Tuple[bool, int, str]:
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


HF_TOKEN_SCRUB_RE = re.compile(r"hf_[A-Za-z0-9_-]{6,256}")


def scrub_secrets(text: Any) -> str:
    """Redact any `hf_...` token before logging, persisting to Volume JSON, or returning error text."""
    raw = str(text or "")
    if not raw:
        return ""
    return HF_TOKEN_SCRUB_RE.sub("hf_[REDACTED]", raw)


def sanitize_hf_token(raw_token: Any) -> Optional[str]:
    """Validate optional browser/env HuggingFace token (`hf_...`); never log or persist to disk."""
    if not isinstance(raw_token, str):
        return None
    cleaned = raw_token.strip()
    if not cleaned:
        return None
    if not HF_TOKEN_RE.match(cleaned):
        return None
    return cleaned


def extract_request_hf_token(payload: Any) -> str:
    if not isinstance(payload, dict):
        return ""
    return sanitize_hf_token(payload.get("hf_token")) or ""


def resolve_effective_hf_token(
    request_token: Any = None,
    env: Optional[Dict[str, str]] = None,
) -> Optional[str]:
    """Prefer browser-supplied `hf_token` over Modal secret `HF_TOKEN`."""
    tok = sanitize_hf_token(request_token)
    if tok:
        return tok
    source_env = env if env is not None else os.environ
    return sanitize_hf_token(source_env.get("HF_TOKEN", ""))


def _strip_data_uri_b64(raw_b64: str) -> Tuple[Optional[bytes], str]:
    """Decode base64 or data:audio/...;base64,... string safely within size bounds."""
    text = str(raw_b64 or "").strip()
    if not text or len(text) > MAX_REF_AUDIO_B64_CHARS:
        return None, ""
    mime = "audio/mpeg"
    if text.startswith("data:"):
        comma = text.find(",")
        if comma == -1:
            return None, ""
        header = text[5:comma]
        if ";" in header:
            mime = header.split(";", 1)[0].strip() or mime
        text = text[comma + 1 :].strip()
    try:
        data = base64.b64decode(text, validate=False)
    except Exception:
        return None, ""
    if not data or len(data) > 12 * 1024 * 1024:
        return None, ""
    return data, mime[:64]


def sanitize_generation_request(payload: dict) -> dict:
    slice_id = safe_slug(payload.get("slice_id"), default="psychedailies")
    raw_mode = str(payload.get("input_mode") or "").strip()
    input_mode = raw_mode if raw_mode in ("ref_track", "audio2audio", "inpaint") else "prompt_only"
    prompt = str(payload.get("prompt") or "").strip()[:1000]
    try:
        bpm = max(55, min(185, int(round(float(payload.get("bpm", 120))))))
    except (TypeError, ValueError):
        bpm = 120
    try:
        duration_sec = max(10, min(600, int(round(float(payload.get("duration_sec", 30))))))
    except (TypeError, ValueError):
        duration_sec = 30

    ref = payload.get("reference_track")
    clean_ref = None
    embedded_b64 = ""
    if isinstance(ref, dict) and ref.get("id"):
        raw_stream = str(ref.get("stream_url") or "").strip()
        safe_stream = ""
        if raw_stream.startswith("data:audio/"):
            embedded_b64 = raw_stream
        elif is_allowed_audio_url(raw_stream):
            safe_stream = raw_stream[:512]
        if not embedded_b64 and ref.get("audio_b64"):
            embedded_b64 = str(ref.get("audio_b64") or "")
        try:
            win_start = max(0, int(round(float(ref.get("window_start_sec") or 0))))
        except (TypeError, ValueError):
            win_start = 0
        try:
            win_sec = max(5, min(30, int(round(float(ref.get("window_sec") or 20)))))
        except (TypeError, ValueError):
            win_sec = 20
        clean_ref = {
            "id": safe_slug(ref.get("id"), default="custom_ref"),
            "title": str(ref.get("title") or "")[:160],
            "stream_url": safe_stream,
            "window_start_sec": win_start,
            "window_sec": win_sec,
        }
        if ref.get("audio_b64"):
            ref_decoded, ref_inferred_mime = _strip_data_uri_b64(str(ref.get("audio_b64") or ""))
            if ref_decoded is not None:
                clean_ref["audio_b64"] = base64.b64encode(ref_decoded).decode("ascii")
                clean_ref["audio_mime"] = str(ref.get("audio_mime") or ref_inferred_mime or "audio/wav")[:80]

    raw_b64 = str(payload.get("reference_audio_b64") or embedded_b64 or "").strip()
    clean_b64 = None
    clean_mime = ""
    clean_name = ""
    if raw_b64:
        decoded, inferred_mime = _strip_data_uri_b64(raw_b64)
        if decoded is not None:
            clean_b64 = base64.b64encode(decoded).decode("ascii")
            clean_mime = str(payload.get("reference_audio_mime") or inferred_mime or "audio/mpeg").strip()[:80]
            clean_name = str(payload.get("reference_audio_name") or "").strip()[:180]

    all_lane_ids = [d["lane_id"] for d in LANE_DEFS]
    raw_enabled = payload.get("enabled_lanes")
    if isinstance(raw_enabled, list):
        wanted = {str(x or "").strip() for x in raw_enabled}
        enabled_lanes = [lid for lid in all_lane_ids if lid in wanted]
        if not enabled_lanes:
            enabled_lanes = ["lane_1_acestep_lora"]
    else:
        enabled_lanes = list(all_lane_ids)

    has_hf_token = bool(payload.get("has_hf_token")) or bool(resolve_effective_hf_token(payload.get("hf_token")))

    return {
        "slice_id": slice_id,
        "input_mode": input_mode,
        "prompt": prompt,
        "bpm": bpm,
        "duration_sec": duration_sec,
        "enabled_lanes": enabled_lanes,
        "has_hf_token": has_hf_token,
        "reference_track": clean_ref,
        "reference_audio_b64": clean_b64,
        "reference_audio_mime": clean_mime,
        "reference_audio_name": clean_name,
    }


def estimate_lane_seconds(lane_id: str, duration_sec: int, hf_token_set: Optional[bool] = None) -> float:
    has_hf = bool(resolve_effective_hf_token()) if hf_token_set is None else bool(hf_token_set)
    dur = max(10, int(duration_sec or 45))
    if lane_id == "lane_1_acestep_lora":
        return round(6.0 + min(dur, 600) * 0.16, 1)
    if lane_id == "lane_2_stable_audio_lora":
        return 12.0 if has_hf else 0.5
    if lane_id == "lane_3_zero_shot_dual":
        return round(14.0 + min(dur, 45) * 0.45, 1)
    if lane_id == "lane_4_musicgen_style":
        return round(3.5 + min(dur, 30) * 0.28, 1)
    return 10.0


def load_manifest() -> dict:
    for candidate in (MANIFEST_PATH, CONTAINER_MANIFEST_PATH):
        if candidate.exists():
            return json.loads(candidate.read_text(encoding="utf-8"))
    cached = models_root() / "studio_manifest.json"
    if cached.exists():
        return json.loads(cached.read_text(encoding="utf-8"))
    req = urllib.request.Request(PUBLIC_MANIFEST_URL, headers={"User-Agent": "personal-style-studio/1.0"})
    with urllib.request.urlopen(req, timeout=15) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    try:
        cached.parent.mkdir(parents=True, exist_ok=True)
        cached.write_text(json.dumps(data), encoding="utf-8")
    except OSError:
        pass
    return data


_VOLUME_RELOAD_LOCK = threading.Lock()
_VOLUME_LAST_RELOAD_MONO: Dict[int, float] = {}
_ASYNC_RELOAD_LOCKS: Dict[int, asyncio.Lock] = {}
_VOLUME_LAST_ASYNC_RELOAD_MONO: Dict[int, float] = {}


async def _call_modal_aio(fn: Any, *args: Any, **kwargs: Any) -> Any:
    """Prefer Modal's native `.aio(...)` async interface in `async def` routes (0 `AsyncUsageWarning`s)."""
    aio = getattr(fn, "aio", None)
    if callable(aio):
        return await aio(*args, **kwargs)
    res = fn(*args, **kwargs)
    if inspect.isawaitable(res):
        return await res
    return res


async def _reload_volume_async(volume: Any, min_interval_sec: float = 1.5) -> bool:
    """Non-blocking, debounced `await volume.reload.aio()` for FastAPI routes."""
    if volume is None or not hasattr(volume, "reload"):
        return False
    loop_id = id(asyncio.get_running_loop())
    lock = _ASYNC_RELOAD_LOCKS.get(loop_id)
    if lock is None:
        lock = asyncio.Lock()
        _ASYNC_RELOAD_LOCKS[loop_id] = lock
    async with lock:
        vid = id(volume)
        now_mono = time.monotonic()
        last = _VOLUME_LAST_ASYNC_RELOAD_MONO.get(vid, -9999.0)
        if min_interval_sec > 0.0 and (now_mono - last) < min_interval_sec:
            return False
        try:
            await _call_modal_aio(volume.reload)
            _VOLUME_LAST_ASYNC_RELOAD_MONO[vid] = time.monotonic()
            return True
        except Exception:
            return False


async def _commit_volume_async(volume: Any) -> bool:
    """Non-blocking `await volume.commit.aio()` for FastAPI routes."""
    if volume is None or not hasattr(volume, "commit"):
        return False
    try:
        await _call_modal_aio(volume.commit)
        return True
    except Exception:
        return False


def reload_volume_safe(volume: Any, min_interval_sec: float = 1.0) -> bool:
    """Thread-safe, debounced Modal Volume reload so concurrent status polls never block or lock-race."""
    if volume is None or not hasattr(volume, "reload"):
        return False
    with _VOLUME_RELOAD_LOCK:
        vid = id(volume)
        now_mono = time.monotonic()
        last = _VOLUME_LAST_RELOAD_MONO.get(vid, -9999.0)
        if min_interval_sec > 0.0 and (now_mono - last) < min_interval_sec:
            return False
        try:
            volume.reload()
            _VOLUME_LAST_RELOAD_MONO[vid] = time.monotonic()
            return True
        except Exception:
            return False


def atomic_write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}.{threading.get_ident()}")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, path)


def make_generate_job_id() -> str:
    return f"gen_{int(time.time())}_{secrets.token_hex(6)}"


def is_valid_job_id(job_id: Any) -> bool:
    return bool(isinstance(job_id, str) and JOB_ID_RE.match(job_id.strip()))


def cleanup_old_generate_jobs(root: Optional[Path] = None, max_age_sec: int = GENERATE_JOB_TTL_SEC) -> int:
    """Remove job status JSON files older than max_age_sec (default 1 hour) from `/models/jobs`."""
    jobs_dir = (root or models_root()) / "jobs"
    if not jobs_dir.exists():
        return 0
    cutoff = time.time() - max(60, int(max_age_sec))
    removed = 0
    for entry in jobs_dir.iterdir():
        if not entry.is_file():
            continue
        if not (entry.suffix == ".json" or ".tmp." in entry.name):
            continue
        try:
            if entry.stat().st_mtime < cutoff:
                entry.unlink(missing_ok=True)
                removed += 1
        except OSError:
            continue
    return removed


def _compact_ts_from_iso(iso_str: Optional[str]) -> str:
    s = re.sub(r"[^0-9]", "", str(iso_str or ""))
    return (s[:8] + "_" + s[8:14]) if len(s) >= 14 else datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S")


def _find_render_dir_for_job(job_id: str, root: Optional[Path] = None) -> Optional[Path]:
    if not is_valid_job_id(job_id):
        return None
    renders_root = (root or models_root()) / "renders"
    if not renders_root.exists():
        return None
    suffix = f"_{job_id.strip()}"
    for entry in renders_root.iterdir():
        if entry.is_dir() and entry.name.endswith(suffix):
            return entry
    return None


def prune_old_render_bundles(root: Optional[Path] = None, max_bundles: int = MAX_RENDER_BUNDLES) -> int:
    renders_root = (root or models_root()) / "renders"
    if not renders_root.exists():
        return 0
    dirs = [d for d in renders_root.iterdir() if d.is_dir()]
    if len(dirs) <= max_bundles:
        return 0
    dirs.sort(key=lambda d: d.name, reverse=True)
    removed = 0
    for old_dir in dirs[max_bundles:]:
        try:
            shutil.rmtree(old_dir, ignore_errors=True)
            removed += 1
        except OSError:
            continue
    return removed


def persist_render_bundle(
    job_id: str,
    *,
    status: str,
    stage: str,
    clean_req: dict,
    lanes: List[dict],
    created_at: str,
    updated_at: str,
    updated_epoch: float,
    pretrained: bool,
    profiles_ready: List[str],
    error: Optional[str] = None,
    root: Optional[Path] = None,
) -> Tuple[str, List[dict]]:
    """Save generated `.mp3`/`.wav` files + `metadata.json` under `/models/renders/<ts>_<slice>_<job_id>/`."""
    base = root or models_root()
    sid = safe_slug(clean_req.get("slice_id"), default="psychedailies")
    existing_dir = _find_render_dir_for_job(job_id, root=base)
    if existing_dir is not None:
        rdir = existing_dir
    else:
        ts_slug = _compact_ts_from_iso(created_at)
        rdir = base / "renders" / f"{ts_slug}_{sid}_{job_id.strip()}"
    rdir.mkdir(parents=True, exist_ok=True)

    enriched_lanes: List[dict] = []
    meta_lanes: List[dict] = []
    for idx, item in enumerate(lanes, start=1):
        if not isinstance(item, dict) or not item.get("lane_id"):
            continue
        lane_copy = dict(item)
        lid = str(item["lane_id"])
        slug = LANE_FILE_SLUGS.get(lid, f"0{idx}_{safe_slug(lid, 'lane')}")
        audio_uri = str(item.get("audio_url") or "")
        fname = ""
        if audio_uri:
            ext = ".wav" if audio_uri.startswith("data:audio/wav") or audio_uri.startswith("data:audio/x-wav") else ".mp3"
            fname = f"{sid}_{slug}{ext}"
            fpath = rdir / fname
            if not fpath.exists():
                raw_bytes, _ = _strip_data_uri_b64(audio_uri)
                if raw_bytes:
                    tmp_audio = rdir / f".{fname}.tmp.{os.getpid()}.{threading.get_ident()}"
                    tmp_audio.write_bytes(raw_bytes)
                    os.replace(tmp_audio, fpath)
        lane_copy["file_name"] = fname
        lane_copy["render_dir"] = rdir.name
        enriched_lanes.append(lane_copy)
        meta_lanes.append({
            "lane_id": lid,
            "title": lane_copy.get("title", lid),
            "duration_sec": lane_copy.get("duration_sec", 0),
            "pretrained_lora": bool(lane_copy.get("pretrained_lora")),
            "file_name": fname,
            "status": str(lane_copy.get("status") or ("ready" if fname else "error")),
            "needs_hf_token": bool(lane_copy.get("needs_hf_token")),
            "notice": scrub_secrets(lane_copy.get("notice") or ""),
        })

    enabled_lanes = list(clean_req.get("enabled_lanes") or [d["lane_id"] for d in LANE_DEFS])
    meta_payload = {
        "ok": status != "error",
        "job_id": job_id.strip(),
        "render_dir": rdir.name,
        "status": status,
        "stage": stage,
        "lanes_completed": len(meta_lanes),
        "lanes_total": len(enabled_lanes),
        "enabled_lanes": enabled_lanes,
        "created_at": created_at,
        "updated_at": updated_at,
        "updated_epoch": updated_epoch,
        "backend": "modal",
        "gpu": "L4",
        "slice_id": sid,
        "input_mode": clean_req.get("input_mode", "prompt_only"),
        "prompt": clean_req.get("prompt", ""),
        "bpm": clean_req.get("bpm", 120),
        "duration_sec": clean_req.get("duration_sec", 45),
        "pretrained": pretrained,
        "profiles_ready": profiles_ready,
        "lanes": meta_lanes,
        "error": scrub_secrets(error) if error else None,
    }
    atomic_write_json(rdir / "metadata.json", meta_payload)
    prune_old_render_bundles(root=base, max_bundles=MAX_RENDER_BUNDLES)
    return rdir.name, enriched_lanes


def _hydrate_job_from_render_dir(rdir: Path) -> Optional[dict]:
    meta_file = rdir / "metadata.json"
    if not meta_file.exists():
        return None
    try:
        meta = json.loads(meta_file.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(meta, dict):
        return None
    hydrated_lanes: List[dict] = []
    for lm in meta.get("lanes") or []:
        fname = str(lm.get("file_name") or "")
        if not fname and (lm.get("needs_hf_token") or lm.get("notice") or lm.get("status") == "error"):
            hydrated_lanes.append({
                "lane_id": lm.get("lane_id"),
                "title": lm.get("title"),
                "duration_sec": 0,
                "pretrained_lora": False,
                "file_name": "",
                "render_dir": rdir.name,
                "audio_url": None,
                "status": str(lm.get("status") or "error"),
                "needs_hf_token": bool(lm.get("needs_hf_token")),
                "notice": scrub_secrets(lm.get("notice") or ""),
            })
            continue
        if not RENDER_FILE_RE.match(fname):
            continue
        fpath = rdir / fname
        if not fpath.exists():
            continue
        mime = "audio/wav" if fname.endswith(".wav") else "audio/mpeg"
        b64 = base64.b64encode(fpath.read_bytes()).decode("ascii")
        hydrated_lanes.append({
            "lane_id": lm.get("lane_id"),
            "title": lm.get("title"),
            "duration_sec": lm.get("duration_sec", 0),
            "pretrained_lora": bool(lm.get("pretrained_lora")),
            "file_name": fname,
            "render_dir": rdir.name,
            "audio_url": f"data:{mime};base64,{b64}",
        })
    out = dict(meta)
    out["async_job"] = True
    out["active_lane_id"] = None
    out["lanes"] = hydrated_lanes
    out["lanes_completed"] = len(hydrated_lanes)
    return out


def read_render_file_bytes(job_id: str, file_name: str, root: Optional[Path] = None) -> Optional[Tuple[bytes, str, str]]:
    if not is_valid_job_id(job_id) or not RENDER_FILE_RE.match(str(file_name or "")):
        return None
    rdir = _find_render_dir_for_job(job_id, root=root)
    if rdir is None:
        return None
    resolved_dir = rdir.resolve()
    target = (rdir / file_name).resolve()
    if target.parent != resolved_dir or not target.is_file():
        return None
    media_type = (
        "audio/wav"
        if file_name.endswith(".wav")
        else ("application/json" if file_name.endswith(".json") else "audio/mpeg")
    )
    return target.read_bytes(), media_type, file_name


def build_generate_zip_bytes(
    job_id: str,
    *,
    blind_shuffle: bool = False,
    lane_order: Optional[List[int]] = None,
    root: Optional[Path] = None,
) -> Tuple[Optional[bytes], str, str]:
    """Pack all ready rendered audio lanes + `audition_info.json` into a store ZIP archive.

    Supports both durable `/models/renders/<dir>/*.wav|*.mp3` files and legacy/in-flight
    `/models/jobs/<job_id>.json` base64 `data:` URIs.
    Returns `(zip_bytes_or_none, zip_filename, error_message_if_none)`.
    """
    import zipfile

    if not is_valid_job_id(job_id):
        return None, "", "Invalid job_id parameter."
    base = root or models_root()
    job = read_generate_job_status(job_id, root=base)
    if job is None:
        return None, "", "Generate job not found or expired."

    slice_slug = safe_slug(job.get("slice_id"), default="studio")
    ts_slug = _compact_ts_from_iso(job.get("created_at"))
    lanes_raw = [x for x in (job.get("lanes") or []) if isinstance(x, dict) and x.get("lane_id")]
    by_lane_id: Dict[str, dict] = {str(x["lane_id"]): x for x in lanes_raw}

    ordered_defs: List[dict] = []
    if isinstance(lane_order, list) and lane_order:
        seen_idx = set()
        for raw_idx in lane_order:
            try:
                idx = int(raw_idx)
            except (TypeError, ValueError):
                continue
            if 0 <= idx < len(LANE_DEFS) and idx not in seen_idx:
                seen_idx.add(idx)
                ordered_defs.append(LANE_DEFS[idx])
    for d in LANE_DEFS:
        if d not in ordered_defs:
            ordered_defs.append(d)

    entries: List[Tuple[str, bytes]] = []
    for display_pos, d in enumerate(ordered_defs):
        lid = d["lane_id"]
        lm = by_lane_id.get(lid)
        if not lm:
            continue
        raw_audio: Optional[bytes] = None
        ext = ".wav"
        fname_meta = str(lm.get("file_name") or "").strip()
        if fname_meta and RENDER_FILE_RE.match(fname_meta):
            found = read_render_file_bytes(job_id, fname_meta, root=base)
            if found is not None:
                raw_audio = found[0]
                ext = ".wav" if fname_meta.endswith(".wav") else ".mp3"
        if raw_audio is None and lm.get("audio_url"):
            decoded_bytes, mime = _strip_data_uri_b64(str(lm.get("audio_url") or ""))
            if decoded_bytes:
                raw_audio = decoded_bytes
                ext = ".wav" if "wav" in (mime or "").lower() else ".mp3"
        if not raw_audio:
            continue

        if blind_shuffle:
            track_letter = chr(97 + (display_pos % 26))
            model_slug = f"{display_pos + 1:02d}_track_{track_letter}"
        else:
            model_slug = LANE_FILE_SLUGS.get(lid, f"{display_pos + 1:02d}_{safe_slug(lid, 'lane')}")
        arc_name = f"{slice_slug}_{model_slug}{ext}"
        entries.append((arc_name, raw_audio))

    if not entries:
        return None, "", "No rendered audio files found for this run."

    meta_info = {
        "slice_id": job.get("slice_id") or slice_slug,
        "job_id": job_id.strip(),
        "created_at": job.get("created_at") or utc_now_iso(),
        "bpm": job.get("bpm", 120),
        "prompt": str(job.get("prompt") or ""),
        "blind_shuffle": bool(blind_shuffle),
        "files": [name for name, _ in entries],
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_STORED) as zf:
        for arc_name, raw_audio in entries:
            zf.writestr(arc_name, raw_audio)
        zf.writestr("audition_info.json", json.dumps(meta_info, indent=2) + "\n")

    zip_filename = f"{slice_slug}_audition_{ts_slug}.zip"
    return buf.getvalue(), zip_filename, ""


def list_recent_generate_runs(limit: int = 15, root: Optional[Path] = None) -> dict:
    base = root or models_root()
    by_id: Dict[str, dict] = {}

    renders_root = base / "renders"
    if renders_root.exists():
        for entry in renders_root.iterdir():
            meta_file = entry / "metadata.json"
            if not entry.is_dir() or not meta_file.exists():
                continue
            try:
                meta = json.loads(meta_file.read_text(encoding="utf-8"))
            except Exception:
                continue
            jid = str(meta.get("job_id") or "")
            if not is_valid_job_id(jid):
                continue
            by_id[jid] = {
                "job_id": jid,
                "render_dir": entry.name,
                "status": meta.get("status", "ready"),
                "stage": meta.get("stage", ""),
                "created_at": meta.get("created_at"),
                "updated_at": meta.get("updated_at"),
                "updated_epoch": float(meta.get("updated_epoch") or 0.0),
                "slice_id": meta.get("slice_id", "psychedailies"),
                "prompt": str(meta.get("prompt") or "")[:160],
                "bpm": meta.get("bpm", 120),
                "duration_sec": meta.get("duration_sec", 45),
                "lanes_completed": int(meta.get("lanes_completed") or len(meta.get("lanes") or [])),
                "lanes_total": int(meta.get("lanes_total") or len(LANE_DEFS)),
                "files": [str(l.get("file_name")) for l in (meta.get("lanes") or []) if l.get("file_name")],
            }

    jobs_dir = base / "jobs"
    if jobs_dir.exists():
        for jfile in jobs_dir.glob("gen_*.json"):
            try:
                jdata = json.loads(jfile.read_text(encoding="utf-8"))
            except Exception:
                continue
            jid = str(jdata.get("job_id") or "")
            if not is_valid_job_id(jid):
                continue
            st = str(jdata.get("status") or "")
            epoch = float(jdata.get("updated_epoch") or 0.0)
            if st in ("queued", "running") and (time.time() - epoch) > GENERATE_JOB_STALE_SEC:
                st = "error"
            prev = by_id.get(jid) or {}
            if not prev or epoch >= float(prev.get("updated_epoch") or 0.0):
                by_id[jid] = {
                    "job_id": jid,
                    "render_dir": jdata.get("render_dir") or prev.get("render_dir") or "",
                    "status": st,
                    "stage": jdata.get("stage", ""),
                    "created_at": jdata.get("created_at") or prev.get("created_at"),
                    "updated_at": jdata.get("updated_at") or prev.get("updated_at"),
                    "updated_epoch": epoch,
                    "slice_id": jdata.get("slice_id", prev.get("slice_id", "psychedailies")),
                    "prompt": str(jdata.get("prompt") or prev.get("prompt") or "")[:160],
                    "bpm": jdata.get("bpm", prev.get("bpm", 120)),
                    "duration_sec": jdata.get("duration_sec", prev.get("duration_sec", 45)),
                    "lanes_completed": int(jdata.get("lanes_completed") or len(jdata.get("lanes") or [])),
                    "lanes_total": int(jdata.get("lanes_total") or len(LANE_DEFS)),
                    "files": [
                        str(l.get("file_name"))
                        for l in (jdata.get("lanes") or [])
                        if isinstance(l, dict) and l.get("file_name")
                    ] or prev.get("files", []),
                }

    runs = sorted(
        by_id.values(),
        key=lambda r: (float(r.get("updated_epoch") or 0.0), str(r.get("created_at") or "")),
        reverse=True,
    )
    active_job_id = next((r["job_id"] for r in runs if r.get("status") in ("queued", "running")), None)
    latest_ready_job_id = next(
        (r["job_id"] for r in runs if r.get("status") == "ready" and int(r.get("lanes_completed") or 0) > 0),
        None,
    )
    return {
        "ok": True,
        "active_job_id": active_job_id,
        "latest_ready_job_id": latest_ready_job_id,
        "runs": runs[: max(1, min(25, int(limit)))],
    }


def read_generate_job_status(job_id: str, root: Optional[Path] = None) -> Optional[dict]:
    if not is_valid_job_id(job_id):
        return None
    base = root or models_root()
    job_path = base / "jobs" / f"{job_id.strip()}.json"
    if not job_path.exists():
        rdir = _find_render_dir_for_job(job_id, root=base)
        if rdir is not None:
            return _hydrate_job_from_render_dir(rdir)
        return None
    try:
        data = json.loads(job_path.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    if data.get("status") in ("queued", "running"):
        age_sec = time.time() - float(data.get("updated_epoch") or 0.0)
        if age_sec > GENERATE_JOB_STALE_SEC:
            data = dict(data)
            data["ok"] = False
            data["status"] = "error"
            data["stage"] = "Timed out"
            data["active_lane_id"] = None
            data["error"] = "GPU worker timed out or restarted — tap Generate to retry."
    return data


def write_generate_job_status(
    job_id: str,
    *,
    status: str,
    stage: str,
    clean_req: dict,
    lanes: Optional[List[dict]] = None,
    active_lane_id: Optional[str] = None,
    pretrained: Optional[bool] = None,
    profiles_ready: Optional[List[str]] = None,
    error: Optional[str] = None,
    created_at: Optional[str] = None,
    root: Optional[Path] = None,
    volume: Any = None,
) -> dict:
    if not is_valid_job_id(job_id):
        raise ValueError(f"Invalid job_id: {job_id!r}")
    base = root or models_root()
    job_path = base / "jobs" / f"{job_id.strip()}.json"
    prev_created = None
    prev_render_dir = ""
    if job_path.exists():
        try:
            prev_obj = json.loads(job_path.read_text(encoding="utf-8"))
            prev_created = prev_obj.get("created_at")
            prev_render_dir = str(prev_obj.get("render_dir") or "")
        except Exception:
            prev_created = None

    now_iso = utc_now_iso()
    now_epoch = time.time()
    effective_created = created_at or prev_created or now_iso
    ready_list = profiles_ready if profiles_ready is not None else list_ready_profiles(base)
    lanes_list = list(lanes or [])
    sid = clean_req.get("slice_id", "psychedailies")
    pretrained_flag = bool(pretrained) if pretrained is not None else (sid in ready_list)

    render_dir_name = prev_render_dir
    if lanes_list or render_dir_name:
        render_dir_name, lanes_list = persist_render_bundle(
            job_id,
            status=status,
            stage=stage,
            clean_req=clean_req,
            lanes=lanes_list,
            created_at=effective_created,
            updated_at=now_iso,
            updated_epoch=now_epoch,
            pretrained=pretrained_flag,
            profiles_ready=ready_list,
            error=error,
            root=base,
        )

    enabled_lanes = list(clean_req.get("enabled_lanes") or [d["lane_id"] for d in LANE_DEFS])
    dur_req = int(clean_req.get("duration_sec", 45) or 45)
    hf_set = bool(clean_req.get("has_hf_token")) or bool(resolve_effective_hf_token())
    done_ids = {str(x.get("lane_id") or "") for x in lanes_list if isinstance(x, dict)}
    est_total = round(7.0 + sum(estimate_lane_seconds(lid, dur_req, hf_token_set=hf_set) for lid in enabled_lanes), 1)
    if status in ("ready", "error"):
        est_rem = 0.0
    else:
        wake_pad = 7.0 if status == "queued" else 0.0
        est_rem = round(
            wake_pad
            + sum(
                estimate_lane_seconds(lid, dur_req, hf_token_set=hf_set)
                for lid in enabled_lanes
                if lid not in done_ids
            ),
            1,
        )

    payload = {
        "ok": status != "error",
        "async_job": True,
        "job_id": job_id.strip(),
        "render_dir": render_dir_name,
        "status": status,
        "stage": stage,
        "active_lane_id": active_lane_id,
        "lanes_completed": len(lanes_list),
        "lanes_total": len(enabled_lanes),
        "enabled_lanes": enabled_lanes,
        "estimated_total_sec": est_total,
        "estimated_remaining_sec": est_rem,
        "created_at": effective_created,
        "updated_at": now_iso,
        "updated_epoch": now_epoch,
        "backend": "modal",
        "gpu": "L4",
        "slice_id": sid,
        "prompt": clean_req.get("prompt", ""),
        "bpm": clean_req.get("bpm", 120),
        "duration_sec": dur_req,
        "pretrained": pretrained_flag,
        "profiles_ready": ready_list,
        "lanes": lanes_list,
        "error": scrub_secrets(error) if error else None,
    }
    atomic_write_json(job_path, payload)
    if volume is not None and hasattr(volume, "commit"):
        try:
            volume.commit()
        except Exception:
            pass
    return payload


def is_profile_pretrained(base: Path, pid: str) -> bool:
    pdir = base / "profiles" / pid
    has_artifacts = (
        (pdir / "style_bank.pt").exists()
        and (pdir / "ace_step_lora" / "pytorch_lora_weights.safetensors").exists()
        and (pdir / "musicgen_lora" / "adapter_config.json").exists()
    )
    if has_artifacts:
        return True
    meta_path = pdir / "profile_meta.json"
    if meta_path.exists() and os.environ.get("STUDIO_SYNTH_FALLBACK") == "1":
        try:
            meta = json.loads(meta_path.read_text(encoding="utf-8"))
            return bool(meta.get("ready"))
        except Exception:
            return False
    return False


def is_sao_lora_ready(base: Path, pid: str) -> bool:
    return (base / "profiles" / pid / "sao_lora" / "adapter_config.json").exists()


def list_sao_ready_profiles(root: Optional[Path] = None) -> List[str]:
    base = root or models_root()
    return [pid for pid in PROFILE_ORDER if is_sao_lora_ready(base, pid)]


def list_ready_profiles(root: Optional[Path] = None) -> List[str]:
    base = root or models_root()
    ready: List[str] = []
    for pid in PROFILE_ORDER:
        if is_profile_pretrained(base, pid):
            ready.append(pid)
    return ready


def read_pretrain_status(root: Optional[Path] = None) -> dict:
    base = root or models_root()
    status_path = base / "status" / "pretrain_status.json"
    ready = list_ready_profiles(base)
    sao_ready = list_sao_ready_profiles(base)
    tracks_dir = base / "tracks"
    ingested_count = len(list(tracks_dir.glob("*.wav"))) if tracks_dir.exists() else 0
    total_profiles = len(PROFILE_ORDER)
    missing_count = max(0, total_profiles - len(ready))

    default_status = {
        "state": "ready" if missing_count == 0 else "idle",
        "phase": "complete" if missing_count == 0 else "idle",
        "started_at": None,
        "updated_at": utc_now_iso(),
        "updated_epoch": 0.0,
        "tracks_ingested": ingested_count,
        "tracks_total": 52,
        "profiles_completed": ready,
        "sao_lora_completed": sao_ready,
        "profiles_total": total_profiles,
        "active_profile": None,
        "estimated_remaining_sec": 0 if missing_count == 0 else missing_count * 115,
        "detail": f"{len(ready)} / {total_profiles} style profiles ready.",
        "error": None,
    }
    if not status_path.exists():
        return default_status
    try:
        saved = json.loads(status_path.read_text(encoding="utf-8"))
    except Exception:
        return default_status

    merged = dict(default_status)
    merged.update(saved)
    merged["profiles_total"] = total_profiles
    merged["profiles_completed"] = ready
    merged["sao_lora_completed"] = sao_ready
    merged["tracks_ingested"] = max(int(merged.get("tracks_ingested") or 0), ingested_count)
    is_live = merged.get("state") in ("running", "queued")
    if len(ready) >= total_profiles and not is_live:
        merged["state"] = "ready"
        merged["phase"] = "complete"
        merged["estimated_remaining_sec"] = 0
        merged["detail"] = f"{len(ready)} / {total_profiles} style profiles ready."
    elif len(ready) < total_profiles and merged.get("state") == "ready":
        merged["state"] = "idle"
        merged["phase"] = "partial"
        merged["estimated_remaining_sec"] = missing_count * 115
        merged["detail"] = f"{len(ready)} / {total_profiles} style profiles ready."
    elif not is_live:
        merged["estimated_remaining_sec"] = missing_count * 115
    return merged


def write_pretrain_status(
    state: str,
    phase: str,
    detail: str,
    *,
    active_profile: Optional[str] = None,
    tracks_ingested: Optional[int] = None,
    tracks_total: int = 52,
    started_at: Optional[str] = None,
    estimated_remaining_sec: Optional[float] = None,
    error: Optional[str] = None,
    root: Optional[Path] = None,
    volume: Any = None,
) -> dict:
    base = root or models_root()
    prev = read_pretrain_status(base)
    ready = list_ready_profiles(base)
    sao_ready = list_sao_ready_profiles(base)
    total_profiles = len(PROFILE_ORDER)
    missing_count = max(0, total_profiles - len(ready))
    if estimated_remaining_sec is None:
        if state in ("ready", "error"):
            est_rem = 0.0
        elif state == "queued":
            est_rem = float(max(1, missing_count) * 115 + 8)
        else:
            phase_rem = 95.0 if phase == "clap_bank" else (70.0 if phase == "ace_step_lora" else 35.0)
            est_rem = float(max(0, missing_count - 1) * 115 + phase_rem)
    else:
        est_rem = max(0.0, round(float(estimated_remaining_sec), 1))
    now_iso = utc_now_iso()
    payload = {
        "state": state,
        "phase": phase,
        "started_at": started_at or prev.get("started_at") or now_iso,
        "updated_at": now_iso,
        "updated_epoch": time.time(),
        "tracks_ingested": tracks_ingested if tracks_ingested is not None else prev.get("tracks_ingested", 0),
        "tracks_total": tracks_total,
        "profiles_completed": ready,
        "sao_lora_completed": sao_ready,
        "profiles_total": total_profiles,
        "active_profile": active_profile,
        "estimated_remaining_sec": round(est_rem, 1),
        "detail": detail,
        "error": error,
    }
    atomic_write_json(base / "status" / "pretrain_status.json", payload)
    if volume is not None and hasattr(volume, "commit"):
        try:
            volume.commit()
        except Exception:
            pass
    return payload


def decode_audio_to_wav(
    src_path: Path,
    dst_wav: Path,
    sample_rate: int = 44100,
    channels: int = 2,
    start_sec: Optional[float] = None,
    duration_sec: Optional[float] = None,
) -> Path:
    """Decode any audio container (.m4a, .mp3, .flac, .wav, .aif, .ogg) to PCM 16-bit WAV via ffmpeg."""
    dst_wav.parent.mkdir(parents=True, exist_ok=True)
    ffmpeg_bin = shutil.which("ffmpeg")
    if ffmpeg_bin:
        cmd = [ffmpeg_bin, "-nostdin", "-y", "-v", "error"]
        if start_sec is not None and start_sec > 0:
            cmd += ["-ss", f"{start_sec:.3f}"]
        cmd += ["-i", str(src_path)]
        if duration_sec is not None and duration_sec > 0:
            cmd += ["-t", f"{duration_sec:.3f}"]
        cmd += ["-vn", "-ac", str(channels), "-ar", str(sample_rate), "-acodec", "pcm_s16le", str(dst_wav)]
        subprocess.run(cmd, check=True)
        return dst_wav

    # Fallback when ffmpeg is absent (e.g. minimal WAV-only unit tests)
    shutil.copyfile(src_path, dst_wav)
    return dst_wav


def encode_wav_bytes_to_data_uri(wav_bytes: bytes, prefer_mp3: bool = True) -> str:
    """Encode generated WAV bytes to compact 192 kbps MP3 data URI (or WAV fallback) for snappy HTTPS payloads."""
    ffmpeg_bin = shutil.which("ffmpeg")
    if prefer_mp3 and ffmpeg_bin:
        try:
            proc = subprocess.run(
                [
                    ffmpeg_bin,
                    "-nostdin",
                    "-v",
                    "error",
                    "-i",
                    "pipe:0",
                    "-vn",
                    "-codec:a",
                    "libmp3lame",
                    "-b:a",
                    "192k",
                    "-f",
                    "mp3",
                    "pipe:1",
                ],
                input=wav_bytes,
                capture_output=True,
                check=True,
            )
            if proc.stdout:
                b64 = base64.b64encode(proc.stdout).decode("ascii")
                return f"data:audio/mpeg;base64,{b64}"
        except Exception:
            pass
    b64 = base64.b64encode(wav_bytes).decode("ascii")
    return f"data:audio/wav;base64,{b64}"


def waveform_array_to_data_uri_and_duration(audio_np: Any, sample_rate: int, prefer_mp3: bool = True) -> Tuple[str, float]:
    """Convert float32 numpy array into normalized stereo data URI + exact measured duration_sec."""
    import numpy as np

    arr = np.asarray(audio_np, dtype=np.float32)
    if arr.ndim == 1:
        arr = np.stack([arr, arr], axis=0)
    elif arr.ndim == 2 and arr.shape[0] > 2 and arr.shape[1] <= 2:
        arr = arr.T
    if arr.shape[0] == 1:
        arr = np.repeat(arr, 2, axis=0)
    elif arr.shape[0] > 2:
        arr = arr[:2]

    peak = float(np.max(np.abs(arr))) if arr.size else 0.0
    if peak > 1e-5:
        arr = arr * min(1.0 / peak * 0.92, 3.0)
    pcm = np.clip(arr.T * 32767.0, -32767, 32767).astype("<i2")
    exact_sec = round(float(pcm.shape[0]) / float(max(1, int(sample_rate))), 2)

    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(2)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm.tobytes())
    return encode_wav_bytes_to_data_uri(buf.getvalue(), prefer_mp3=prefer_mp3), exact_sec


def waveform_array_to_data_uri(audio_np: Any, sample_rate: int, prefer_mp3: bool = True) -> str:
    uri, _ = waveform_array_to_data_uri_and_duration(audio_np, sample_rate=sample_rate, prefer_mp3=prefer_mp3)
    return uri


def synth_warm_chord_wav_data_uri(root_hz: float, bpm: int, seconds: float = 3.0, sr: int = 22050) -> str:
    """Deterministic stereo pad used strictly for offline/CPU smoke tests (`STUDIO_SYNTH_FALLBACK=1`)."""
    actual_seconds = max(1.0, float(seconds))
    n_samples = int(sr * actual_seconds)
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
            env = min(1.0, t / 0.18) * min(1.0, (actual_seconds - t) / 0.45)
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


def catalog_training_tracks(manifest: dict) -> Dict[str, dict]:
    """Return {track_id: metadata_with_stream_url} across all 52 training tracks."""
    out: Dict[str, dict] = {}
    for item in manifest.get("training_tracks") or []:
        tid = item.get("id")
        if tid:
            out[tid] = dict(item)
    for item in manifest.get("picker_tracks") or []:
        tid = item.get("id")
        if tid and tid not in out:
            out[tid] = {
                "id": tid,
                "music_map_id": tid,
                "title": item.get("title", tid),
                "album": item.get("album", ""),
                "duration_sec": item.get("duration_sec", 180.0),
                "bpm": item.get("bpm", 120.0),
                "key_label": item.get("key_label", ""),
                "style_tags": item.get("style_tags") or [],
                "stream_url": item.get("stream_url", ""),
                "preview_url": item.get("preview_url", ""),
                "caption": ", ".join(
                    p
                    for p in [
                        item.get("album", ""),
                        item.get("cluster_label", ""),
                        ", ".join((item.get("style_tags") or [])[:5]),
                        f"{int(round(float(item.get('bpm') or 120)))} BPM",
                        item.get("key_label", ""),
                    ]
                    if p
                ),
            }
    return out


def match_local_audio_files(tracks_dir: Path, training_catalog: Dict[str, dict]) -> Dict[str, Path]:
    """Match local lossless/master files (--tracks-dir on MacBook) to canonical track IDs."""
    exts = {".flac", ".wav", ".aif", ".aiff", ".m4a", ".mp3"}
    priority = {".flac": 0, ".wav": 1, ".aif": 2, ".aiff": 2, ".m4a": 3, ".mp3": 4}
    candidates = [p for p in tracks_dir.rglob("*") if p.is_file() and p.suffix.lower() in exts]

    def _norm(s: str) -> str:
        return re.sub(r"[^a-z0-9]+", "", s.lower())

    matched: Dict[str, Path] = {}
    for tid, meta in training_catalog.items():
        id_norm = _norm(tid)
        title_norm = _norm(meta.get("title") or "")
        if tid == "flowing_wave_27":
            keys = ["flowingwave27", "flowingwave"]
        else:
            keys = [k for k in (id_norm, title_norm) if len(k) >= 4]
        hits: List[Path] = []
        for cand in candidates:
            stem_norm = _norm(cand.stem)
            if any(k in stem_norm for k in keys):
                hits.append(cand)
        if hits:
            hits.sort(key=lambda p: (priority.get(p.suffix.lower(), 9), len(p.name)))
            matched[tid] = hits[0]
    return matched


def ingest_missing_tracks_from_urls(
    manifest: dict,
    *,
    root: Optional[Path] = None,
    volume: Any = None,
    force: bool = False,
) -> Dict[str, Path]:
    """Download any missing training tracks from verified BillTribble/music-map GitHub Release URLs and decode to WAV."""
    base = root or models_root()
    tracks_out = base / "tracks"
    tracks_out.mkdir(parents=True, exist_ok=True)
    catalog = catalog_training_tracks(manifest)
    required_ids = sorted({tid for sl in manifest.get("lora_slices", []) for tid in sl.get("track_ids", [])})

    existing: Dict[str, Path] = {}
    to_fetch: List[Tuple[str, str]] = []
    for tid in required_ids:
        safe_id = safe_slug(tid, default="")
        if not safe_id:
            continue
        wav_path = tracks_out / f"{safe_id}.wav"
        if wav_path.exists() and wav_path.stat().st_size > 4096 and not force:
            existing[safe_id] = wav_path
            continue
        meta = catalog.get(safe_id) or {}
        url = meta.get("stream_url") or meta.get("preview_url") or ""
        if url and is_allowed_audio_url(url):
            to_fetch.append((safe_id, url))

    total = len(required_ids)
    write_pretrain_status(
        "running",
        "ingest",
        f"Ingesting tracks onto Modal Volume ({len(existing)}/{total} cached)…",
        tracks_ingested=len(existing),
        tracks_total=total,
        root=base,
        volume=volume,
    )

    def _download_one(pair: Tuple[str, str]) -> Tuple[str, Path]:
        tid, url = pair
        dst_wav = tracks_out / f"{tid}.wav"
        suffix = Path(urllib.parse.urlparse(url).path).suffix or ".m4a"
        with tempfile.TemporaryDirectory() as td:
            raw_file = Path(td) / f"{tid}{suffix}"
            req = urllib.request.Request(url, headers={"User-Agent": "personal-style-studio/1.0"})
            with urllib.request.urlopen(req, timeout=90) as resp:
                raw_file.write_bytes(resp.read())
            tmp_wav = dst_wav.with_name(f".{tid}.tmp.{os.getpid()}.wav")
            decode_audio_to_wav(raw_file, tmp_wav, sample_rate=44100, channels=2)
            os.replace(tmp_wav, dst_wav)
        return tid, dst_wav

    if to_fetch:
        with ThreadPoolExecutor(max_workers=6) as pool:
            for idx, (tid, dst_wav) in enumerate(pool.map(_download_one, to_fetch), start=1):
                existing[tid] = dst_wav
                if idx % 4 == 0 or idx == len(to_fetch):
                    write_pretrain_status(
                        "running",
                        "ingest",
                        f"Ingested {len(existing)}/{total} full-length tracks onto Modal Volume…",
                        tracks_ingested=len(existing),
                        tracks_total=total,
                        root=base,
                        volume=volume,
                    )
    return existing


def build_slice_windows(
    slice_def: dict,
    track_wavs: Dict[str, Path],
    catalog: Dict[str, dict],
    max_windows: int = 36,
) -> List[dict]:
    """Build evenly spaced non-silent training windows + section-aware captions across all tracks in a profile."""
    import numpy as np
    import soundfile as sf

    win_sec = float(slice_def.get("training_recipe", {}).get("window_sec", 20))
    slice_notes = slice_def.get("training_recipe", {}).get("notes", "")
    slice_name = slice_def.get("name", slice_def["id"])
    track_ids = [t for t in slice_def.get("track_ids", []) if t in track_wavs]
    if not track_ids:
        return []

    per_track = max(1, math.ceil(max_windows / len(track_ids)))
    windows: List[dict] = []

    arc_labels = [
        "opening atmospheric intro",
        "developing rhythmic groove",
        "mid-set harmonic flow",
        "peak dynamic section",
        "spacious resolving outro",
    ]

    for tid in track_ids:
        wav_path = track_wavs[tid]
        info = sf.info(str(wav_path))
        total_sec = float(info.frames) / float(max(1, info.samplerate))
        meta = catalog.get(tid) or {}
        base_caption = meta.get("caption") or f"{slice_name}, {slice_notes}"

        if total_sec <= win_sec + 2.0:
            starts = [0.0]
        else:
            usable_start = min(8.0, total_sec * 0.05)
            usable_end = max(usable_start + 0.1, total_sec - win_sec - min(6.0, total_sec * 0.04))
            if per_track == 1:
                starts = [round((usable_start + usable_end) * 0.45, 2)]
            else:
                step = (usable_end - usable_start) / float(max(1, per_track - 1))
                starts = [round(usable_start + i * step, 2) for i in range(per_track)]

        for idx, st in enumerate(starts):
            frame_start = int(st * info.samplerate)
            frame_count = int(min(win_sec, total_sec - st) * info.samplerate)
            if frame_count < int(4.0 * info.samplerate):
                continue
            chunk, _ = sf.read(str(wav_path), start=frame_start, frames=frame_count, dtype="float32", always_2d=True)
            rms = float(np.sqrt(np.mean(np.square(chunk)))) if chunk.size else 0.0
            if rms < 0.0025:
                continue
            caption = base_caption
            if tid == "flowing_wave_27" and len(starts) > 1:
                arc = arc_labels[min(len(arc_labels) - 1, int(idx * len(arc_labels) / len(starts)))]
                caption = f"{base_caption}, {arc}"
            windows.append({
                "track_id": tid,
                "wav_path": str(wav_path),
                "start_sec": st,
                "dur_sec": round(frame_count / float(info.samplerate), 2),
                "bpm": float(meta.get("bpm") or 120.0),
                "key_label": str(meta.get("key_label") or ""),
                "caption": f"{slice_name} style, {caption}",
            })
            if len(windows) >= max_windows:
                break
        if len(windows) >= max_windows:
            break
    return windows


def _load_window_tensor(win: dict, target_sr: int, max_sec: float) -> Any:
    import soundfile as sf
    import torch
    import torchaudio

    info = sf.info(win["wav_path"])
    start_frame = int(float(win["start_sec"]) * info.samplerate)
    frames = int(min(float(win["dur_sec"]), max_sec) * info.samplerate)
    data, sr = sf.read(win["wav_path"], start=start_frame, frames=frames, dtype="float32", always_2d=True)
    wav = torch.from_numpy(data.T).contiguous()  # (channels, samples)
    if wav.shape[0] == 1:
        wav = wav.repeat(2, 1)
    elif wav.shape[0] > 2:
        wav = wav[:2]
    if sr != target_sr:
        wav = torchaudio.functional.resample(wav, sr, target_sr)
    return wav


def extract_clap_style_bank(
    slice_def: dict,
    windows: List[dict],
    profile_dir: Path,
    device: str,
) -> dict:
    """Compute 512-dim CLAP audio embeddings across profile windows and export the medoid 20s reference stem."""
    import torch
    from transformers import ClapModel, ClapProcessor

    cache_key = "clap_htsat"
    if cache_key not in _MODEL_RAM_CACHE:
        processor = ClapProcessor.from_pretrained("laion/clap-htsat-unfused")
        model = ClapModel.from_pretrained("laion/clap-htsat-unfused").eval()
        _MODEL_RAM_CACHE[cache_key] = (processor, model)
    processor, model = _MODEL_RAM_CACHE[cache_key]
    model.to(device)

    embs = []
    for win in windows:
        wav_48k = _load_window_tensor(win, target_sr=48000, max_sec=15.0)
        mono = wav_48k.mean(dim=0).numpy()
        inputs = processor(audios=mono, sampling_rate=48000, return_tensors="pt")
        inputs = {k: v.to(device) for k, v in inputs.items()}
        with torch.no_grad():
            feat = model.get_audio_features(**inputs)
            feat = torch.nn.functional.normalize(feat, dim=-1)
        embs.append(feat.cpu()[0])

    emb_matrix = torch.stack(embs, dim=0)  # (N, 512)
    centroid = torch.nn.functional.normalize(emb_matrix.mean(dim=0, keepdim=True), dim=-1)[0]
    sims = torch.mv(emb_matrix, centroid)
    medoid_idx = int(torch.argmax(sims).item())
    medoid_win = windows[medoid_idx]

    medoid_wav = profile_dir / "medoid_ref.wav"
    decode_audio_to_wav(
        Path(medoid_win["wav_path"]),
        medoid_wav,
        sample_rate=44100,
        channels=2,
        start_sec=float(medoid_win["start_sec"]),
        duration_sec=min(20.0, float(medoid_win["dur_sec"])),
    )

    serializable_wins = [
        {
            "track_id": w["track_id"],
            "start_sec": w["start_sec"],
            "dur_sec": w["dur_sec"],
            "bpm": w["bpm"],
            "key_label": w["key_label"],
            "caption": w["caption"],
        }
        for w in windows
    ]
    bank_path = profile_dir / "style_bank.pt"
    torch.save(
        {
            "slice_id": slice_def["id"],
            "embeddings": emb_matrix,
            "centroid": centroid,
            "medoid_index": medoid_idx,
            "windows": serializable_wins,
        },
        str(bank_path),
    )
    model.to("cpu")
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    return {"medoid_index": medoid_idx, "windows_embedded": len(windows), "medoid_track": medoid_win["track_id"]}


def train_ace_step_profile_lora(
    slice_def: dict,
    windows: List[dict],
    profile_dir: Path,
    device: str,
    *,
    steps_scale: float = 1.0,
    status_cb: Any = None,
) -> dict:
    """Fine-tune a real flow-matching LoRA on ACEStepTransformer2DModel and save pytorch_lora_weights.safetensors."""
    from acestep.pipeline_ace_step import ACEStepPipeline
    from acestep.schedulers.scheduling_flow_match_euler_discrete import FlowMatchEulerDiscreteScheduler
    from peft import LoraConfig
    import torch
    import torch.nn.functional as F

    rec = slice_def.get("training_recipe") or {}
    rank_dim = int(rec.get("rank_dim", 16))
    alpha = int(rec.get("alpha", rank_dim))
    lr = float(rec.get("lr", 1e-4))
    raw_steps = int(rec.get("steps_ace_step", 160))
    max_steps = max(20, min(240, int(round(raw_steps * 0.45 * steps_scale))))

    ckpt_dir = str(models_root() / "hf_cache" / "ace_step")
    pipe = ACEStepPipeline(checkpoint_dir=ckpt_dir, dtype="bfloat16" if device == "cuda" else "float32")
    pipe.load_checkpoint(pipe.checkpoint_dir)

    dtype = torch.bfloat16 if device == "cuda" else torch.float32
    dcae = pipe.music_dcae.to(device=device, dtype=torch.float32).eval()
    dcae.requires_grad_(False)
    text_enc = pipe.text_encoder_model.to(device=device, dtype=dtype).eval()
    text_enc.requires_grad_(False)
    tokenizer = pipe.text_tokenizer

    encoded_items = []
    for win in windows[:24]:
        wav_48k = _load_window_tensor(win, target_sr=48000, max_sec=16.0).unsqueeze(0).to(device=device, dtype=torch.float32)
        wav_lengths = torch.tensor([wav_48k.shape[-1]], device=device, dtype=torch.long)
        with torch.no_grad():
            latents, _ = dcae.encode(wav_48k, wav_lengths)
            tok = tokenizer(
                [win["caption"]],
                return_tensors="pt",
                padding=True,
                truncation=True,
                max_length=256,
            )
            tok_dev = {k: v.to(device) for k, v in tok.items()}
            text_hidden = text_enc(**tok_dev).last_hidden_state
        encoded_items.append({
            "latents": latents.detach().cpu().to(dtype),
            "text_hidden": text_hidden.detach().cpu().to(dtype),
            "text_mask": tok_dev["attention_mask"].detach().cpu(),
        })

    dcae.to("cpu")
    text_enc.to("cpu")
    if torch.cuda.is_available():
        torch.cuda.empty_cache()

    transformer = pipe.ace_step_transformer.to(device=device, dtype=dtype)
    transformer.requires_grad_(False)
    transformer.enable_gradient_checkpointing()

    lora_cfg = LoraConfig(
        r=rank_dim,
        lora_alpha=alpha,
        target_modules=[
            "speaker_embedder",
            "linear_q",
            "linear_k",
            "linear_v",
            "to_q",
            "to_k",
            "to_v",
            "to_out.0",
        ],
        use_rslora=True,
    )
    transformer.add_adapter(adapter_config=lora_cfg, adapter_name="ace_step_lora")
    transformer.train()

    trainable = [p for p in transformer.parameters() if p.requires_grad]
    optimizer = torch.optim.AdamW(trainable, lr=lr, betas=(0.9, 0.99), weight_decay=1e-2)
    scheduler = FlowMatchEulerDiscreteScheduler(num_train_timesteps=1000, shift=3.0)
    sched_timesteps = scheduler.timesteps.to(device)
    sched_sigmas = scheduler.sigmas.to(device=device, dtype=dtype)

    final_loss = 0.0
    for step in range(1, max_steps + 1):
        item = encoded_items[(step - 1) % len(encoded_items)]
        target_latents = item["latents"].to(device=device, dtype=dtype)
        enc_text = item["text_hidden"].to(device=device, dtype=dtype)
        text_mask = item["text_mask"].to(device=device)

        if torch.rand(()) < 0.12:
            enc_text = torch.zeros_like(enc_text)

        u = torch.sigmoid(torch.randn((1,)))
        idx = int(torch.clamp((u * 1000).long(), 0, 999).item())
        t_val = sched_timesteps[idx : idx + 1].to(dtype)
        sigma = sched_sigmas[idx].view(1, 1, 1, 1)

        noise = torch.randn_like(target_latents)
        noisy = sigma * noise + (1.0 - sigma) * target_latents
        attn_mask = torch.ones((1, target_latents.shape[-1]), device=device, dtype=dtype)
        speaker_embeds = torch.zeros((1, 512), device=device, dtype=dtype)
        lyric_ids = torch.zeros((1, 1), device=device, dtype=torch.long)
        lyric_mask = torch.zeros((1, 1), device=device, dtype=dtype)

        optimizer.zero_grad(set_to_none=True)
        out = transformer(
            hidden_states=noisy,
            attention_mask=attn_mask,
            encoder_text_hidden_states=enc_text,
            text_attention_mask=text_mask,
            speaker_embeds=speaker_embeds,
            lyric_token_idx=lyric_ids,
            lyric_mask=lyric_mask,
            timestep=t_val,
            ssl_hidden_states=[],
        )
        pred_x0 = out.sample * (-sigma) + noisy
        loss = F.mse_loss(pred_x0.float(), target_latents.float())
        loss.backward()
        torch.nn.utils.clip_grad_norm_(trainable, 1.0)
        optimizer.step()
        final_loss = float(loss.detach().item())

        if status_cb and (step % 25 == 0 or step == max_steps):
            status_cb(step, max_steps, final_loss)

    out_dir = profile_dir / "ace_step_lora"
    out_dir.mkdir(parents=True, exist_ok=True)
    transformer.save_lora_adapter(str(out_dir), adapter_name="ace_step_lora")

    del transformer
    del pipe
    if torch.cuda.is_available():
        torch.cuda.empty_cache()

    return {"steps": max_steps, "rank_dim": rank_dim, "final_loss": round(final_loss, 5), "path": str(out_dir)}


def train_musicgen_profile_lora(
    slice_def: dict,
    windows: List[dict],
    profile_dir: Path,
    device: str,
    *,
    steps_scale: float = 1.0,
    status_cb: Any = None,
) -> dict:
    """Fine-tune a peft LoRA on MusicgenForConditionalGeneration's decoder over delayed EnCodec stereo codebooks."""
    from peft import LoraConfig, get_peft_model
    import torch
    from transformers import AutoProcessor, MusicgenForConditionalGeneration

    processor = AutoProcessor.from_pretrained("facebook/musicgen-stereo-small")
    model = MusicgenForConditionalGeneration.from_pretrained("facebook/musicgen-stereo-small")
    model.to(device)
    model.requires_grad_(False)

    num_codebooks = int(model.decoder.num_codebooks)
    pad_id = int(model.config.decoder.pad_token_id)
    enc_channels = int(getattr(model.audio_encoder.config, "audio_channels", 1))
    dec_channels = int(getattr(model.decoder.config, "audio_channels", 2))

    encoded_batches = []
    for win in windows[:24]:
        wav_32k = _load_window_tensor(win, target_sr=32000, max_sec=10.0)  # (2, samples)
        with torch.no_grad():
            if enc_channels == 1 and dec_channels == 2:
                wav_lr = wav_32k.unsqueeze(1).to(device)  # (2, 1, samples) -> [Left, Right]
                enc_audio = model.audio_encoder.encode(wav_lr)
                codes_lr = enc_audio.audio_codes[0]  # (2, 4, seq_len)
                seq_len = codes_lr.shape[-1]
                codes = torch.stack([codes_lr[0], codes_lr[1]], dim=2).reshape(1, num_codebooks, seq_len)
            else:
                enc_audio = model.audio_encoder.encode(wav_32k.unsqueeze(0).to(device))
                codes = enc_audio.audio_codes[0]
                seq_len = codes.shape[-1]

            channel_codebooks = (num_codebooks // 2) if dec_channels == 2 else num_codebooks
            t_delayed = seq_len + channel_codebooks
            delayed = torch.full((1, num_codebooks, t_delayed), pad_id, dtype=torch.long, device="cpu")
            codes_cpu = codes.cpu()
            for k in range(num_codebooks):
                offset = (k // 2) if dec_channels == 2 else k
                delayed[:, k, offset : offset + seq_len] = codes_cpu[:, k, :]
            labels_seq = delayed.transpose(1, 2).contiguous()  # (1, t_delayed, num_codebooks)

            text_inputs = processor(text=[win["caption"]], padding=True, return_tensors="pt")
            text_dev = {k: v.to(device) for k, v in text_inputs.items()}
            enc_out = model.text_encoder(**text_dev).last_hidden_state.detach().cpu()

        encoded_batches.append({
            "labels": labels_seq,
            "enc_hidden": enc_out,
            "attn_mask": text_inputs["attention_mask"],
        })

    model.audio_encoder.to("cpu")
    model.text_encoder.to("cpu")
    if torch.cuda.is_available():
        torch.cuda.empty_cache()

    lora_cfg = LoraConfig(
        r=16,
        lora_alpha=16,
        target_modules=["q_proj", "v_proj"],
        lora_dropout=0.05,
        bias="none",
    )
    model.decoder = get_peft_model(model.decoder, lora_cfg)
    model.decoder.to(device)
    model.decoder.train()

    max_steps = max(20, min(180, int(round(120 * steps_scale))))
    trainable = [p for p in model.decoder.parameters() if p.requires_grad]
    optimizer = torch.optim.AdamW(trainable, lr=1.5e-4, weight_decay=1e-2)

    final_loss = 0.0
    for step in range(1, max_steps + 1):
        item = encoded_batches[(step - 1) % len(encoded_batches)]
        labels = item["labels"].to(device)  # (1, t_delayed, num_codebooks)

        enc_hidden = item["enc_hidden"].to(device)
        if (
            model.text_encoder.config.hidden_size != model.decoder.config.hidden_size
            and model.decoder.config.cross_attention_hidden_size is None
        ):
            enc_hidden = model.enc_to_dec_proj.to(device)(enc_hidden)
        attn_mask = item["attn_mask"].to(device)
        enc_hidden = enc_hidden * attn_mask[..., None]

        optimizer.zero_grad(set_to_none=True)
        out = model.decoder(
            encoder_hidden_states=enc_hidden,
            encoder_attention_mask=attn_mask,
            labels=labels,
            return_dict=True,
        )
        loss = out.loss
        loss.backward()
        torch.nn.utils.clip_grad_norm_(trainable, 1.0)
        optimizer.step()
        final_loss = float(loss.detach().item())

        if status_cb and (step % 25 == 0 or step == max_steps):
            status_cb(step, max_steps, final_loss)

    out_dir = profile_dir / "musicgen_lora"
    out_dir.mkdir(parents=True, exist_ok=True)
    model.decoder.save_pretrained(str(out_dir))

    del model
    if torch.cuda.is_available():
        torch.cuda.empty_cache()

    return {"steps": max_steps, "rank_dim": 16, "final_loss": round(final_loss, 5), "path": str(out_dir)}


def train_sao_profile_lora(
    slice_def: dict,
    windows: List[dict],
    profile_dir: Path,
    device: str,
    *,
    hf_token: str,
    steps_scale: float = 1.0,
    status_cb: Any = None,
) -> dict:
    """Fine-tune a real cosine v-prediction peft LoRA on StableAudioDiTModel over 44.1 kHz stereo Oobleck latents."""
    from diffusers import StableAudioPipeline
    from diffusers.models.embeddings import get_1d_rotary_pos_embed
    from peft import LoraConfig, get_peft_model
    import torch
    import torch.nn.functional as F

    rec = slice_def.get("training_recipe") or {}
    rank_dim = int(rec.get("rank_dim", 16))
    alpha = int(rec.get("alpha", rank_dim))
    lr = float(rec.get("lr", 8e-5))
    raw_steps = int(rec.get("steps_sao", 140))
    max_steps = max(20, min(200, int(round(raw_steps * 0.45 * steps_scale))))

    pipe = StableAudioPipeline.from_pretrained(
        SAO_REPO_ID,
        torch_dtype=torch.float32,
        token=hf_token,
    )
    vae = pipe.vae.to(device=device, dtype=torch.float32).eval()
    vae.requires_grad_(False)
    pipe.text_encoder.to(device=device, dtype=torch.float32).eval()
    pipe.text_encoder.requires_grad_(False)
    pipe.projection_model.to(device=device, dtype=torch.float32).eval()
    pipe.projection_model.requires_grad_(False)

    target_sr = int(getattr(vae, "sampling_rate", 44100))
    encoded_items = []
    for win in windows[:24]:
        clip_dur = min(float(win["dur_sec"]), 16.0)
        wav_44k = _load_window_tensor(win, target_sr=target_sr, max_sec=16.0).unsqueeze(0).to(
            device=device, dtype=torch.float32
        )
        with torch.no_grad():
            latents = vae.encode(wav_44k).latent_dist.mode()
            prompt_embeds = pipe.encode_prompt(
                prompt=win["caption"],
                device=device,
                do_classifier_free_guidance=False,
            )
            sec_start_hs, sec_end_hs = pipe.encode_duration(
                0.0,
                clip_dur,
                device,
                False,
                1,
            )
            enc_hs = torch.cat([prompt_embeds, sec_start_hs, sec_end_hs], dim=1)
            global_hs = torch.cat([sec_start_hs, sec_end_hs], dim=2)
        encoded_items.append({
            "latents": latents.detach().cpu().to(torch.float32),
            "enc_hs": enc_hs.detach().cpu().to(torch.float32),
            "global_hs": global_hs.detach().cpu().to(torch.float32),
        })

    vae.to("cpu")
    pipe.text_encoder.to("cpu")
    pipe.projection_model.to("cpu")
    if torch.cuda.is_available():
        torch.cuda.empty_cache()

    dtype = torch.bfloat16 if (device == "cuda" and torch.cuda.is_bf16_supported()) else torch.float32
    transformer = pipe.transformer.to(device=device, dtype=dtype)
    transformer.requires_grad_(False)
    if hasattr(transformer, "enable_gradient_checkpointing"):
        try:
            transformer.enable_gradient_checkpointing()
        except Exception:
            pass

    lora_cfg = LoraConfig(
        r=rank_dim,
        lora_alpha=alpha,
        target_modules=["to_q", "to_k", "to_v", "to_out.0"],
        lora_dropout=0.05,
        bias="none",
    )
    transformer = get_peft_model(transformer, lora_cfg)
    transformer.to(device=device, dtype=dtype)
    transformer.train()

    rotary_embed_dim = int(getattr(pipe, "rotary_embed_dim", transformer.config.attention_head_dim // 2))
    trainable = [p for p in transformer.parameters() if p.requires_grad]
    optimizer = torch.optim.AdamW(trainable, lr=lr, betas=(0.9, 0.99), weight_decay=1e-2)

    final_loss = 0.0
    for step in range(1, max_steps + 1):
        item = encoded_items[(step - 1) % len(encoded_items)]
        x_0 = item["latents"].to(device=device, dtype=dtype)
        enc_hs = item["enc_hs"].to(device=device, dtype=dtype)
        global_hs = item["global_hs"].to(device=device, dtype=dtype)

        if torch.rand(()) < 0.12 and enc_hs.shape[1] > 2:
            enc_hs = enc_hs.clone()
            enc_hs[:, :-2, :] = 0.0

        t = torch.empty((x_0.shape[0],), device=device, dtype=torch.float32).uniform_(0.02, 0.98)
        angle = 0.5 * math.pi * t
        alpha_t = torch.cos(angle).view(-1, 1, 1).to(dtype)
        sigma_t = torch.sin(angle).view(-1, 1, 1).to(dtype)

        eps = torch.randn_like(x_0)
        z_t = alpha_t * x_0 + sigma_t * eps
        v_target = alpha_t * eps - sigma_t * x_0

        rotary_emb = get_1d_rotary_pos_embed(
            rotary_embed_dim,
            z_t.shape[2] + global_hs.shape[1],
            use_real=True,
            repeat_interleave_real=False,
        )
        rotary_dev = tuple(r.to(device=device, dtype=dtype) for r in rotary_emb)

        optimizer.zero_grad(set_to_none=True)
        v_pred = transformer(
            hidden_states=z_t,
            timestep=t.to(dtype),
            encoder_hidden_states=enc_hs,
            global_hidden_states=global_hs,
            rotary_embedding=rotary_dev,
            return_dict=False,
        )[0]
        loss = F.mse_loss(v_pred.float(), v_target.float())
        loss.backward()
        torch.nn.utils.clip_grad_norm_(trainable, 1.0)
        optimizer.step()
        final_loss = float(loss.detach().item())

        if status_cb and (step % 25 == 0 or step == max_steps):
            status_cb(step, max_steps, final_loss)

    out_dir = profile_dir / "sao_lora"
    out_dir.mkdir(parents=True, exist_ok=True)
    transformer.save_pretrained(str(out_dir))

    del transformer
    del pipe
    if torch.cuda.is_available():
        torch.cuda.empty_cache()

    return {"steps": max_steps, "rank_dim": rank_dim, "final_loss": round(final_loss, 5), "path": str(out_dir)}


def execute_pretrain_pipeline(
    *,
    slice_filter: str = "",
    steps_scale: float = 1.0,
    force: bool = False,
    hf_token: str = "",
    root: Optional[Path] = None,
    volume: Any = None,
) -> dict:
    """End-to-end pre-training job: ingest 52 tracks -> CLAP banks -> ACE-Step, MusicGen & optional Stable Audio DiT LoRAs."""
    import torch

    base = root or models_root()
    os.environ["HF_HOME"] = str(base / "hf_cache")
    (base / "hf_cache").mkdir(parents=True, exist_ok=True)

    effective_hf_token = resolve_effective_hf_token(hf_token)
    started_at = utc_now_iso()
    manifest = load_manifest()
    catalog = catalog_training_tracks(manifest)
    device = "cuda" if torch.cuda.is_available() else "cpu"

    try:
        track_wavs = ingest_missing_tracks_from_urls(manifest, root=base, volume=volume, force=False)
        slices = [
            s for s in manifest.get("lora_slices", [])
            if not slice_filter or s["id"] == slice_filter
        ]

        results = {}
        pending_slices = []
        for s in slices:
            sid = s["id"]
            base_ready = is_profile_pretrained(base, sid)
            needs_sao = bool(effective_hf_token) and (force or not is_sao_lora_ready(base, sid))
            if force or not base_ready or needs_sao:
                pending_slices.append(s)
            else:
                meta_file = base / "profiles" / sid / "profile_meta.json"
                existing_meta = {"slice_id": sid, "slice_name": s["name"], "ready": True}
                if meta_file.exists():
                    try:
                        existing_meta = json.loads(meta_file.read_text(encoding="utf-8"))
                    except Exception:
                        pass
                else:
                    atomic_write_json(meta_file, existing_meta)
                results[sid] = existing_meta

        per_profile_est = 155.0 if effective_hf_token else 115.0
        for run_idx, sl in enumerate(pending_slices, start=1):
            sid = sl["id"]
            sname = sl["name"]
            pdir = base / "profiles" / sid
            meta_file = pdir / "profile_meta.json"
            pdir.mkdir(parents=True, exist_ok=True)

            existing_meta: dict = {}
            if meta_file.exists():
                try:
                    existing_meta = json.loads(meta_file.read_text(encoding="utf-8"))
                except Exception:
                    existing_meta = {}

            base_already_done = (not force) and is_profile_pretrained(base, sid)
            sao_needed = bool(effective_hf_token) and (force or not is_sao_lora_ready(base, sid))
            sao_pad = 40.0 if sao_needed else 0.0
            rem_after_this = max(0, len(pending_slices) - run_idx) * (40.0 if base_already_done else per_profile_est)

            windows = build_slice_windows(sl, track_wavs, catalog, max_windows=36)
            if not windows:
                raise RuntimeError(f"No valid audio windows decoded for profile '{sid}'.")

            if not base_already_done:
                write_pretrain_status(
                    "running",
                    "clap_bank",
                    f"Extracting CLAP bank for {sname} ({run_idx}/{len(pending_slices)})…",
                    active_profile=sid,
                    tracks_ingested=len(track_wavs),
                    started_at=started_at,
                    estimated_remaining_sec=rem_after_this + sao_pad + 105.0,
                    root=base,
                    volume=volume,
                )
                clap_info = extract_clap_style_bank(sl, windows, pdir, device=device)

                def _ace_cb(step: int, total_steps: int, loss_val: float, _rem_after: float = rem_after_this, _sao: float = sao_pad) -> None:
                    frac_left = max(0.0, 1.0 - (float(step) / float(max(1, total_steps))))
                    write_pretrain_status(
                        "running",
                        "ace_step_lora",
                        f"Training ACE-Step LoRA on {sname} ({step}/{total_steps})…",
                        active_profile=sid,
                        tracks_ingested=len(track_wavs),
                        started_at=started_at,
                        estimated_remaining_sec=_rem_after + _sao + 45.0 + 55.0 * frac_left,
                        root=base,
                        volume=volume,
                    )

                ace_info = train_ace_step_profile_lora(
                    sl, windows, pdir, device=device, steps_scale=steps_scale, status_cb=_ace_cb
                )

                def _mg_cb(step: int, total_steps: int, loss_val: float, _rem_after: float = rem_after_this, _sao: float = sao_pad) -> None:
                    frac_left = max(0.0, 1.0 - (float(step) / float(max(1, total_steps))))
                    write_pretrain_status(
                        "running",
                        "musicgen_lora",
                        f"Training MusicGen LoRA on {sname} ({step}/{total_steps})…",
                        active_profile=sid,
                        tracks_ingested=len(track_wavs),
                        started_at=started_at,
                        estimated_remaining_sec=_rem_after + _sao + 45.0 * frac_left,
                        root=base,
                        volume=volume,
                    )

                mg_info = train_musicgen_profile_lora(
                    sl, windows, pdir, device=device, steps_scale=steps_scale, status_cb=_mg_cb
                )
            else:
                clap_info = existing_meta.get("clap") or {"reused": True}
                ace_info = existing_meta.get("ace_step_lora") or {"reused": True}
                mg_info = existing_meta.get("musicgen_lora") or {"reused": True}

            sao_info = existing_meta.get("sao_lora")
            sao_err = None
            if sao_needed and effective_hf_token:
                def _sao_cb(step: int, total_steps: int, loss_val: float, _rem_after: float = rem_after_this) -> None:
                    frac_left = max(0.0, 1.0 - (float(step) / float(max(1, total_steps))))
                    write_pretrain_status(
                        "running",
                        "sao_lora",
                        f"Training Stable Audio DiT LoRA on {sname} ({step}/{total_steps})…",
                        active_profile=sid,
                        tracks_ingested=len(track_wavs),
                        started_at=started_at,
                        estimated_remaining_sec=_rem_after + 40.0 * frac_left,
                        root=base,
                        volume=volume,
                    )

                try:
                    sao_info = train_sao_profile_lora(
                        sl,
                        windows,
                        pdir,
                        device=device,
                        hf_token=effective_hf_token,
                        steps_scale=steps_scale,
                        status_cb=_sao_cb,
                    )
                except Exception as sao_exc:
                    sao_err = scrub_secrets(f"{type(sao_exc).__name__}: {sao_exc}")[:240]

            profile_meta = {
                "slice_id": sid,
                "slice_name": sname,
                "ready": True,
                "trained_at": utc_now_iso(),
                "tracks_count": len(sl.get("track_ids", [])),
                "windows_count": len(windows),
                "clap": clap_info,
                "ace_step_lora": ace_info,
                "musicgen_lora": mg_info,
            }
            if sao_info is not None:
                profile_meta["sao_lora"] = sao_info
            if sao_err is not None:
                profile_meta["sao_lora_error"] = sao_err
            atomic_write_json(meta_file, profile_meta)
            if volume is not None and hasattr(volume, "commit"):
                volume.commit()
            results[sid] = profile_meta

        sao_done = list_sao_ready_profiles(base)
        ready_done = list_ready_profiles(base)
        detail_msg = (
            f"{len(ready_done)} / {len(PROFILE_ORDER)} style profiles ready"
            + (f" ({len(sao_done)}/{len(PROFILE_ORDER)} Stable Audio LoRAs)." if sao_done else ".")
        )
        final_status = write_pretrain_status(
            "ready",
            "complete",
            detail_msg,
            active_profile=None,
            tracks_ingested=len(track_wavs),
            started_at=started_at,
            estimated_remaining_sec=0.0,
            root=base,
            volume=volume,
        )
        return {"ok": True, "status": final_status, "profiles": results}
    except Exception as exc:
        err_msg = f"{type(exc).__name__}: {exc}"
        write_pretrain_status(
            "error",
            "error",
            f"Pre-training failed: {err_msg}",
            error=err_msg,
            started_at=started_at,
            root=base,
            volume=volume,
        )
        raise


def _wav_duration_sec(wav_path: Path) -> float:
    try:
        with wave.open(str(wav_path), "rb") as wf:
            sr = wf.getframerate()
            return float(wf.getnframes()) / float(sr) if sr > 0 else 0.0
    except Exception:
        return 0.0


def _find_bundled_flowing_wave_ref_clip() -> Optional[Path]:
    for cand in (CONTAINER_FLOWING_WAVE_27_REF_PATH, FLOWING_WAVE_27_REF_LOCAL_PATH):
        if cand.is_file() and cand.stat().st_size > 1024:
            return cand
    return None


def build_flowing_wave_eval_ref_request(manifest: dict) -> dict:
    """Build Eval Suite Sweep 2 reference request using the 34:09-34:39 beats+vocals climax of Flowing Wave 27."""
    fw_master = manifest.get("flowing_wave_27_master") or {}
    try:
        ref_start = int(round(float(fw_master.get("ref_start_sec") or FLOWING_WAVE_27_REF_START_SEC)))
    except (TypeError, ValueError):
        ref_start = int(round(FLOWING_WAVE_27_REF_START_SEC))
    if ref_start < 180:
        ref_start = int(round(FLOWING_WAVE_27_REF_START_SEC))
    try:
        ref_dur = max(5, min(30, int(round(float(fw_master.get("ref_duration_sec") or FLOWING_WAVE_27_REF_DURATION_SEC)))))
    except (TypeError, ValueError):
        ref_dur = int(round(FLOWING_WAVE_27_REF_DURATION_SEC))
    ref_url = str(fw_master.get("ref_public_url") or FLOWING_WAVE_27_REF_PUBLIC_URL)
    return {
        "slice_id": "flowing_wave_27",
        "input_mode": "ref_track",
        "prompt": "",
        "bpm": 118,
        "duration_sec": 30,
        "reference_track": {
            "id": "flowing_wave_27",
            "title": "Flowing Wave 27",
            "stream_url": ref_url,
            "window_start_sec": ref_start,
            "window_sec": ref_dur,
        },
    }


def _resolve_reference_wav_for_request(
    clean: dict,
    manifest: dict,
    temp_dir: Path,
    base: Path,
) -> Optional[Path]:
    """Resolve active reference audio WAV from (1) uploaded b64 MP3, (2) selected reference_track, or (3) CLAP profile bank."""
    temp_dir.mkdir(parents=True, exist_ok=True)
    # 1. Custom uploaded style/reference audio (task-1171 `reference_audio_b64`)
    if clean.get("reference_audio_b64"):
        raw_bytes, mime = _strip_data_uri_b64(clean["reference_audio_b64"])
        if raw_bytes:
            ext = ".mp3"
            if "wav" in mime:
                ext = ".wav"
            elif "flac" in mime:
                ext = ".flac"
            elif "mp4" in mime or "m4a" in mime:
                ext = ".m4a"
            elif "ogg" in mime:
                ext = ".ogg"
            ref_meta = clean.get("reference_track") if isinstance(clean.get("reference_track"), dict) else {}
            up_dur = min(30.0, max(5.0, float(ref_meta.get("window_sec") or 20.0)))
            raw_in = temp_dir / f"uploaded_ref{ext}"
            raw_in.write_bytes(raw_bytes)
            out_wav = temp_dir / "uploaded_ref_20s.wav"
            return decode_audio_to_wav(raw_in, out_wav, sample_rate=44100, channels=2, start_sec=0.0, duration_sec=up_dur)

    # 2. Explicit catalog or custom uploaded reference_track / audio2audio / inpaint window
    ref = clean.get("reference_track")
    if clean.get("input_mode") in ("ref_track", "audio2audio", "inpaint") and isinstance(ref, dict):
        win_start = float(ref.get("window_start_sec") or 0.0)
        win_sec = float(ref.get("window_sec") or 20.0)
        if ref.get("audio_b64"):
            raw_bytes, mime = _strip_data_uri_b64(ref["audio_b64"])
            if raw_bytes:
                ext = ".wav" if "wav" in (ref.get("audio_mime") or mime) else ".mp3"
                raw_in = temp_dir / f"custom_ref_track{ext}"
                raw_in.write_bytes(raw_bytes)
                out_wav = temp_dir / "catalog_ref_20s.wav"
                return decode_audio_to_wav(raw_in, out_wav, sample_rate=44100, channels=2, start_sec=0.0, duration_sec=win_sec)
        tid = safe_slug(ref.get("id"), default="")
        cached_track = base / "tracks" / f"{tid}.wav"
        if tid == "flowing_wave_27":
            eff_start = win_start if win_start >= 180.0 else FLOWING_WAVE_27_REF_START_SEC
            eff_sec = max(5.0, min(30.0, win_sec if win_sec >= 25.0 else FLOWING_WAVE_27_REF_DURATION_SEC))
            if cached_track.exists() and _wav_duration_sec(cached_track) >= eff_start + 5.0:
                out_wav = temp_dir / "catalog_ref_30s.wav"
                return decode_audio_to_wav(
                    cached_track, out_wav, sample_rate=44100, channels=2, start_sec=eff_start, duration_sec=eff_sec
                )
            bundled_fw = _find_bundled_flowing_wave_ref_clip()
            if bundled_fw is not None:
                out_wav = temp_dir / "catalog_ref_30s.wav"
                return decode_audio_to_wav(
                    bundled_fw, out_wav, sample_rate=44100, channels=2, start_sec=0.0, duration_sec=eff_sec
                )
            url = ref.get("stream_url") or FLOWING_WAVE_27_REF_PUBLIC_URL
            if url and is_allowed_audio_url(url):
                suffix = Path(urllib.parse.urlparse(url).path).suffix or ".mp3"
                dl_path = temp_dir / f"dl_ref{suffix}"
                req = urllib.request.Request(url, headers={"User-Agent": "personal-style-studio/1.0"})
                with urllib.request.urlopen(req, timeout=45) as resp:
                    dl_path.write_bytes(resp.read())
                out_wav = temp_dir / "catalog_ref_30s.wav"
                is_presliced = "flowing_wave_27_beats_vocals" in url
                return decode_audio_to_wav(
                    dl_path,
                    out_wav,
                    sample_rate=44100,
                    channels=2,
                    start_sec=0.0 if is_presliced else eff_start,
                    duration_sec=eff_sec,
                )
        if tid and tid != "flowing_wave_27" and cached_track.exists():
            out_wav = temp_dir / "catalog_ref_20s.wav"
            return decode_audio_to_wav(cached_track, out_wav, sample_rate=44100, channels=2, start_sec=win_start, duration_sec=win_sec)
        url = ref.get("stream_url") or ""
        if url and is_allowed_audio_url(url):
            suffix = Path(urllib.parse.urlparse(url).path).suffix or ".m4a"
            dl_path = temp_dir / f"dl_ref{suffix}"
            req = urllib.request.Request(url, headers={"User-Agent": "personal-style-studio/1.0"})
            with urllib.request.urlopen(req, timeout=45) as resp:
                dl_path.write_bytes(resp.read())
            out_wav = temp_dir / "catalog_ref_20s.wav"
            return decode_audio_to_wav(dl_path, out_wav, sample_rate=44100, channels=2, start_sec=win_start, duration_sec=win_sec)

    # 3. Pre-trained CLAP style bank prompt-to-stem retrieval (or profile medoid stem)
    sid = clean.get("slice_id") or "psychedailies"
    if sid != "none_base":
        pdir = base / "profiles" / sid
        bank_path = pdir / "style_bank.pt"
        medoid_wav = pdir / "medoid_ref.wav"
        if bank_path.exists():
            try:
                import torch
                from transformers import ClapModel, ClapProcessor

                bank = torch.load(str(bank_path), map_location="cpu", weights_only=False)
                prompt_text = clean.get("prompt") or ""
                if prompt_text and "embeddings" in bank and len(bank.get("windows") or []) > 0:
                    cache_key = "clap_htsat"
                    if cache_key not in _MODEL_RAM_CACHE:
                        _MODEL_RAM_CACHE[cache_key] = (
                            ClapProcessor.from_pretrained("laion/clap-htsat-unfused"),
                            ClapModel.from_pretrained("laion/clap-htsat-unfused").eval(),
                        )
                    proc, clap_model = _MODEL_RAM_CACHE[cache_key]
                    tok = proc(text=[prompt_text], return_tensors="pt", padding=True)
                    with torch.no_grad():
                        t_emb = torch.nn.functional.normalize(clap_model.get_text_features(**tok), dim=-1)[0]
                    sims = torch.mv(bank["embeddings"].float(), t_emb.float())
                    best_idx = int(torch.argmax(sims).item())
                    best_win = bank["windows"][best_idx]
                    src_wav = base / "tracks" / f"{best_win['track_id']}.wav"
                    if src_wav.exists():
                        out_wav = temp_dir / "clap_matched_ref.wav"
                        return decode_audio_to_wav(
                            src_wav,
                            out_wav,
                            sample_rate=44100,
                            channels=2,
                            start_sec=float(best_win["start_sec"]),
                            duration_sec=min(20.0, float(best_win["dur_sec"])),
                        )
            except Exception:
                pass
        if medoid_wav.exists():
            return medoid_wav
    return None


def _compose_conditioned_prompt(clean: dict, manifest: dict) -> str:
    user_prompt = clean.get("prompt") or "Atmospheric electronic instrumental groove"
    bpm = clean["bpm"]
    sid = clean.get("slice_id") or "psychedailies"
    if sid == "none_base":
        return f"{user_prompt}, {bpm} BPM, high-fidelity stereo production"
    for sl in manifest.get("lora_slices") or []:
        if sl.get("id") == sid:
            notes = sl.get("training_recipe", {}).get("notes", "")
            return f"{user_prompt}, {sl.get('name', sid)} aesthetic, {notes}, {bpm} BPM"
    return f"{user_prompt}, {bpm} BPM"


def _hf_repo_cached(base: Path, repo_id: str) -> bool:
    snap_dir = base / "hf_cache" / "hub" / f"models--{repo_id.replace('/', '--')}" / "snapshots"
    if not snap_dir.exists():
        return False
    try:
        return any(snap_dir.iterdir())
    except OSError:
        return False


def _acestep_cached(base: Path) -> bool:
    ckpt_dir = base / "hf_cache" / "ace_step"
    if not ckpt_dir.exists():
        return False
    try:
        return any(ckpt_dir.rglob("*.safetensors"))
    except OSError:
        return False


def _safetensors_index_complete(folder: Path) -> bool:
    idx_file = folder / "model.safetensors.index.json"
    cfg_file = folder / "config.json"
    if not cfg_file.is_file():
        return False
    if idx_file.is_file():
        try:
            idx = json.loads(idx_file.read_text(encoding="utf-8"))
            shards = sorted(set((idx.get("weight_map") or {}).values()))
            if not shards:
                return False
            return all((folder / s).is_file() and (folder / s).stat().st_size > 1024 for s in shards)
        except Exception:
            return False
    single = folder / "model.safetensors"
    return single.is_file() and single.stat().st_size > 1024


def _heartmula_cached(base: Path) -> bool:
    ckpt_dir = base / "hf_cache" / "heartmula"
    return (
        (ckpt_dir / "tokenizer.json").is_file()
        and (ckpt_dir / "gen_config.json").is_file()
        and _safetensors_index_complete(ckpt_dir / "HeartMuLa-oss-3B")
        and _safetensors_index_complete(ckpt_dir / "HeartCodec-oss")
    )


def format_heartmula_tags(
    prompt: str,
    slice_id: str,
    bpm: int,
    manifest: Optional[dict] = None,
    ref_track_id: str = "",
) -> str:
    """Build comma-separated lowercase style tags for HeartMuLaGenPipeline `<tag>...</tag>`."""
    raw_parts: List[str] = ["instrumental", "electronic"]
    if bpm:
        raw_parts.append(f"{int(round(float(bpm)))} bpm")
    if manifest and slice_id and slice_id != "none_base":
        for sl in manifest.get("lora_slices") or []:
            if sl.get("id") == slice_id:
                raw_parts.append(str(sl.get("name", slice_id)))
                notes = str(sl.get("training_recipe", {}).get("notes", ""))
                for chunk in re.split(r"[,;/]+", notes):
                    c = chunk.strip()
                    if c:
                        raw_parts.append(c)
                break
    if manifest and ref_track_id:
        for tr in manifest.get("picker_tracks") or []:
            if tr.get("id") == ref_track_id:
                for st in (tr.get("style_tags") or [])[:4]:
                    if st:
                        raw_parts.append(str(st))
                if tr.get("harmony_tag"):
                    raw_parts.append(str(tr["harmony_tag"]))
                if tr.get("rhythm_tag"):
                    raw_parts.append(str(tr["rhythm_tag"]))
                break
    for chunk in re.split(r"[,;.]+", str(prompt or "")):
        c = chunk.strip()
        if c:
            raw_parts.append(c)

    seen = set()
    deduped: List[str] = []
    for part in raw_parts:
        clean_part = re.sub(r"\s+", " ", part.strip().lower())
        if not clean_part or clean_part in seen:
            continue
        seen.add(clean_part)
        deduped.append(clean_part)
        if len(deduped) >= 14:
            break
    return ",".join(deduped)


def format_heartmula_instrumental_lyrics(duration_sec: float, prompt: str = "") -> str:
    """Preserve explicit vocal sections if written; otherwise emit pure non-vocal instrumental markers."""
    raw = str(prompt or "").strip()
    m = re.search(r"\[(intro|verse|prechorus|chorus|bridge|interlude|outro)\]", raw, flags=re.IGNORECASE)
    if m and re.search(r"\[(verse|prechorus|chorus)\]", raw, flags=re.IGNORECASE):
        return raw[m.start() :].strip()
    dur = max(10.0, float(duration_sec or 30.0))
    if dur <= 22.0:
        return "[Intro]\n\n[Interlude]"
    if dur <= 50.0:
        return "[Intro]\n\n[Interlude]\n\n[Outro]"
    return "[Intro]\n\n[Interlude]\n\n[Bridge]\n\n[Interlude]\n\n[Outro]"


def _ensure_heartmula_checkpoints(base: Path, *, volume: Any = None) -> Path:
    """Download public Apache-2.0 HeartMuLa-oss-3B + HeartCodec-oss-20260123 + tokenizer onto `/models/hf_cache/heartmula`."""
    from huggingface_hub import snapshot_download

    ckpt_dir = base / "hf_cache" / "heartmula"
    ckpt_dir.mkdir(parents=True, exist_ok=True)
    downloaded = False
    if not ((ckpt_dir / "tokenizer.json").is_file() and (ckpt_dir / "gen_config.json").is_file()):
        snapshot_download(repo_id=HEARTMULA_GEN_REPO, local_dir=str(ckpt_dir))
        downloaded = True
    mula_dir = ckpt_dir / "HeartMuLa-oss-3B"
    if not _safetensors_index_complete(mula_dir):
        snapshot_download(repo_id=HEARTMULA_OSS_3B_REPO, local_dir=str(mula_dir))
        downloaded = True
    codec_dir = ckpt_dir / "HeartCodec-oss"
    if not _safetensors_index_complete(codec_dir):
        snapshot_download(repo_id=HEARTCODEC_OSS_REPO, local_dir=str(codec_dir))
        downloaded = True
    if downloaded and volume is not None and hasattr(volume, "commit"):
        try:
            volume.commit()
        except Exception:
            pass
    return ckpt_dir


def setup_heartmula_resized_caches(mula: Any, max_batch_size: int, max_seq_len: int) -> int:
    """Resize HeartMuLa's torchtune KV cache to the request length (~2.8x faster than full 8192 context)."""
    from heartlib.heartmula.modeling_heartmula import _create_causal_mask
    from torchtune.modules.common_utils import delete_kv_caches

    dtype = next(mula.parameters()).dtype
    device = next(mula.parameters()).device
    max_ctx = int(getattr(mula.backbone, "max_seq_len", 8192))
    rounded = max(128, min(((int(max_seq_len) + 127) // 128) * 128, max_ctx))
    if mula.backbone.caches_are_enabled():
        delete_kv_caches(mula.backbone)
    if mula.decoder.caches_are_enabled():
        delete_kv_caches(mula.decoder)
    with device:
        mula.backbone.setup_caches(max_batch_size, dtype, decoder_max_seq_len=rounded)
        mula.decoder.setup_caches(
            max_batch_size,
            dtype,
            decoder_max_seq_len=int(mula.config.audio_num_codebooks),
        )
    mula.register_buffer("backbone_causal_mask", _create_causal_mask(rounded, device), persistent=False)
    mula.register_buffer(
        "decoder_causal_mask",
        _create_causal_mask(int(mula.config.audio_num_codebooks), device),
        persistent=False,
    )
    return rounded


def extract_muq_reference_embed(
    ref_wav_path: Path,
    device: str,
    model_cache: Optional[Dict[str, Any]] = None,
) -> Optional[Any]:
    """Compute L2-normalized 512-dim OpenMuQ/MuQ-MuLan-large audio embedding at 24 kHz for HeartMuLa `muq_linear`."""
    import soundfile as sf
    import torch
    import torch.nn.functional as F
    import torchaudio

    if not ref_wav_path.is_file():
        return None
    cache = model_cache if model_cache is not None else _MODEL_RAM_CACHE
    try:
        from muq import MuQMuLan  # type: ignore[import-not-found]

        if "muq_mulan" not in cache:
            cache["muq_mulan"] = MuQMuLan.from_pretrained("OpenMuQ/MuQ-MuLan-large")
        mulan = cache["muq_mulan"].to(device).eval()

        wav_np, sr = sf.read(str(ref_wav_path), dtype="float32", always_2d=True)
        mono = torch.from_numpy(wav_np.mean(axis=1)).float()
        target_sr = 24000
        if int(sr) != target_sr:
            mono = torchaudio.functional.resample(mono, int(sr), target_sr)
        seg_len = target_sr * 10
        if mono.numel() >= seg_len:
            start = (mono.numel() - seg_len) // 2
            mono = mono[start : start + seg_len]
        else:
            mono = F.pad(mono, (0, seg_len - mono.numel()))

        with torch.no_grad():
            emb = mulan(wavs=mono.unsqueeze(0).to(device))
            if isinstance(emb, (tuple, list)):
                emb = emb[0]
            emb = emb.detach().float()
            if emb.ndim == 2:
                emb = emb[0]
            if emb.numel() != 512:
                return None
            emb = F.normalize(emb, p=2, dim=-1).cpu()
        mulan.to("cpu")
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
        return emb
    except Exception:
        return None


def prepare_sao_initial_audio_tensor(
    ref_wav: Path,
    *,
    target_sr: int,
    device: str,
    dtype: Any,
) -> Any:
    """Load stereo reference WAV, resample to `target_sr`, and return 3D `(1, 2, T)` tensor on `(device, dtype)`."""
    import soundfile as sf
    import torch
    import torchaudio

    ref_np, ref_sr = sf.read(str(ref_wav), dtype="float32", always_2d=True)
    ref_t = torch.from_numpy(ref_np.T).contiguous().float()
    if ref_t.ndim == 1:
        ref_t = ref_t.unsqueeze(0)
    if ref_t.shape[0] == 1:
        ref_t = ref_t.repeat(2, 1)
    elif ref_t.shape[0] > 2:
        ref_t = ref_t[:2]
    if int(ref_sr) != int(target_sr):
        ref_t = torchaudio.functional.resample(ref_t, int(ref_sr), int(target_sr))
    return ref_t.unsqueeze(0).to(device=device, dtype=dtype)


def execute_heartmula_lane(
    request: dict,
    *,
    ref_wav_bytes: Optional[bytes] = None,
    root: Optional[Path] = None,
    volume: Any = None,
) -> dict:
    """Run real HeartMuLa-oss-3B (`bf16`) + HeartCodec-oss-20260123 (`fp32` `48 kHz` stereo) + MuQ-MuLan ref conditioning."""
    from heartlib.heartcodec.modeling_heartcodec import HeartCodec
    from heartlib.heartmula.modeling_heartmula import HeartMuLa
    from heartlib.pipelines.music_generation import HeartMuLaGenConfig, HeartMuLaGenPipeline
    from tokenizers import Tokenizer
    import torch

    base = root or models_root()
    reload_volume_safe(volume, min_interval_sec=0.0)
    os.environ["HF_HOME"] = str(base / "hf_cache")
    (base / "hf_cache").mkdir(parents=True, exist_ok=True)

    clean = sanitize_generation_request(request)
    manifest = load_manifest()
    sid = clean["slice_id"]
    bpm = clean["bpm"]
    req_dur = float(min(clean["duration_sec"], 240))
    ref_obj = (
        clean.get("reference_track")
        if clean.get("input_mode") in ("ref_track", "audio2audio", "inpaint")
        else None
    )
    ref_tid = str(ref_obj.get("id") or "") if isinstance(ref_obj, dict) else ""

    tags = format_heartmula_tags(
        prompt=clean.get("prompt") or "",
        slice_id=sid,
        bpm=bpm,
        manifest=manifest,
        ref_track_id=ref_tid,
    )
    lyrics = format_heartmula_instrumental_lyrics(req_dur, prompt=clean.get("prompt") or "")
    ckpt_dir = _ensure_heartmula_checkpoints(base, volume=volume)

    use_cuda = torch.cuda.is_available()
    dev_str = "cuda" if use_cuda else "cpu"
    dev = torch.device(dev_str)
    mula_dtype = torch.bfloat16 if use_cuda else torch.float32
    codec_dtype = torch.float32  # HeartCodec requires fp32 for full 48 kHz reconstruction fidelity

    with tempfile.TemporaryDirectory() as td:
        temp_dir = Path(td)
        ref_path: Optional[Path] = None
        if ref_wav_bytes:
            ref_path = temp_dir / "heartmula_ref.wav"
            ref_path.write_bytes(ref_wav_bytes)
        elif sid != "none_base":
            medoid = base / "profiles" / sid / "medoid_ref.wav"
            if medoid.is_file():
                ref_path = medoid

        muq_emb = (
            extract_muq_reference_embed(ref_path, device=dev_str, model_cache=_MODEL_RAM_CACHE)
            if ref_path is not None
            else None
        )

        if "heartmula_bundle" not in _MODEL_RAM_CACHE:
            tokenizer = Tokenizer.from_file(str(ckpt_dir / "tokenizer.json"))
            gen_config = HeartMuLaGenConfig.from_file(str(ckpt_dir / "gen_config.json"))
            # Load directly via .from_pretrained(..., dtype=...) without accelerate `device_map`
            # (prevents upstream HeartCodec `cond_feature_emb.bias` meta-tensor crash).
            mula = HeartMuLa.from_pretrained(
                str(ckpt_dir / "HeartMuLa-oss-3B"),
                dtype=mula_dtype,
            ).eval()
            codec = HeartCodec.from_pretrained(
                str(ckpt_dir / "HeartCodec-oss"),
                dtype=codec_dtype,
            ).eval()
            helper_pipe = HeartMuLaGenPipeline(
                heartmula_path=str(ckpt_dir / "HeartMuLa-oss-3B"),
                heartcodec_path=str(ckpt_dir / "HeartCodec-oss"),
                heartmula_device=dev,
                heartcodec_device=dev,
                heartmula_dtype=mula_dtype,
                heartcodec_dtype=codec_dtype,
                lazy_load=True,
                muq_mulan=None,
                text_tokenizer=tokenizer,
                config=gen_config,
            )
            _MODEL_RAM_CACHE["heartmula_bundle"] = {
                "mula": mula,
                "codec": codec,
                "pipe": helper_pipe,
                "config": gen_config,
            }

        bundle = _MODEL_RAM_CACHE["heartmula_bundle"]
        mula = bundle["mula"]
        codec = bundle["codec"]
        helper_pipe = bundle["pipe"]
        gen_config = bundle["config"]

        cfg_scale = 1.5
        topk = 50
        temperature = 1.0
        model_inputs = helper_pipe.preprocess({"tags": tags, "lyrics": lyrics}, cfg_scale=cfg_scale)
        bs_size = int(model_inputs["tokens"].shape[0])
        if muq_emb is not None:
            model_inputs["muq_embed"] = muq_emb.to(dtype=mula_dtype).unsqueeze(0).repeat(bs_size, 1)

        prompt_tokens = model_inputs["tokens"].to(dev)
        prompt_tokens_mask = model_inputs["tokens_mask"].to(dev)
        continuous_segment = model_inputs["muq_embed"].to(dev, dtype=mula_dtype)
        starts = model_inputs["muq_idx"]
        prompt_pos = model_inputs["pos"].to(dev)

        max_audio_length_ms = int(round(req_dur * 1000.0))
        max_audio_frames = max(16, max_audio_length_ms // 80)
        parallel_number = int(codec.config.num_quantizers) + 1

        mula.to(dev).eval()
        setup_heartmula_resized_caches(
            mula,
            bs_size,
            max_seq_len=int(prompt_tokens.shape[1]) + max_audio_frames + 8,
        )

        frames = []
        use_autocast = mula_dtype != torch.float32
        with torch.no_grad(), torch.autocast(
            device_type=dev.type,
            dtype=mula_dtype if use_autocast else torch.bfloat16,
            enabled=use_autocast,
        ):
            curr_token = mula.generate_frame(
                tokens=prompt_tokens,
                tokens_mask=prompt_tokens_mask,
                input_pos=prompt_pos,
                temperature=temperature,
                topk=topk,
                cfg_scale=cfg_scale,
                continuous_segments=continuous_segment,
                starts=starts,
            )
            frames.append(curr_token[0:1,].detach().cpu())

            for step_idx in range(max_audio_frames - 1):
                padded_token = torch.full(
                    (curr_token.shape[0], 1, parallel_number),
                    int(gen_config.empty_id),
                    device=dev,
                    dtype=torch.long,
                )
                padded_token[:, 0, :-1] = curr_token
                padded_mask = torch.ones_like(padded_token, dtype=torch.bool)
                padded_mask[..., -1] = False

                curr_token = mula.generate_frame(
                    tokens=padded_token,
                    tokens_mask=padded_mask,
                    input_pos=prompt_pos[..., -1:] + step_idx + 1,
                    temperature=temperature,
                    topk=topk,
                    cfg_scale=cfg_scale,
                    continuous_segments=None,
                    starts=None,
                )
                if torch.any(curr_token[0:1, :] >= int(gen_config.audio_eos_id)):
                    break
                frames.append(curr_token[0:1,].detach().cpu())

        mula.to("cpu")
        if use_cuda:
            torch.cuda.empty_cache()

        codebook_limit = int(getattr(codec.config, "codebook_size", 8192))
        frames_tensor = torch.stack(frames).permute(1, 2, 0).squeeze(0).clamp(0, codebook_limit - 1)
        codec.to(dev, dtype=codec_dtype).eval()
        with torch.no_grad():
            wav_48k = codec.detokenize(frames_tensor.to(dev), disable_progress=True)
        codec_sr = int(getattr(codec, "sample_rate", 48000))
        codec.to("cpu")
        if use_cuda:
            torch.cuda.empty_cache()

        wav_np = wav_48k.detach().cpu().float().numpy()
        audio_uri, exact_sec = waveform_array_to_data_uri_and_duration(wav_np, sample_rate=codec_sr)

    return {
        "lane_id": "lane_3_zero_shot_dual",
        "title": "HeartMuLa 3B",
        "duration_sec": exact_sec,
        "pretrained_lora": bool(muq_emb is not None),
        "muq_conditioned": bool(muq_emb is not None),
        "audio_url": audio_uri,
    }


def _invoke_heartmula_worker(clean: dict, *, ref_wav_bytes: Optional[bytes] = None) -> dict:
    remote_fn = globals().get("render_heartmula_lane")
    if remote_fn is not None and hasattr(remote_fn, "remote"):
        return remote_fn.remote(clean, ref_wav_bytes=ref_wav_bytes)
    return execute_heartmula_lane(clean, ref_wav_bytes=ref_wav_bytes)


def _generate_4_lanes_gpu(
    clean: dict,
    progress_cb: Optional[Callable[[str, Optional[str], List[dict]], None]] = None,
    *,
    hf_token: str = "",
) -> dict:
    """Run enabled-lane neural generation on NVIDIA L4, loading pre-trained Volume LoRAs & reference stems."""
    import soundfile as sf
    import torch

    base = models_root()
    os.environ["HF_HOME"] = str(base / "hf_cache")
    (base / "hf_cache").mkdir(parents=True, exist_ok=True)

    def _emit(stage_msg: str, active_lane: Optional[str], lanes_so_far: List[dict]) -> None:
        if progress_cb is not None:
            progress_cb(stage_msg, active_lane, lanes_so_far)

    manifest = load_manifest()
    device = "cuda" if torch.cuda.is_available() else "cpu"
    sid = clean["slice_id"]
    bpm = clean["bpm"]
    req_dur = clean["duration_sec"]
    enabled_lanes = list(clean.get("enabled_lanes") or [d["lane_id"] for d in LANE_DEFS])
    enabled_set = set(enabled_lanes)
    total_enabled = len(enabled_lanes)
    full_prompt = _compose_conditioned_prompt(clean, manifest)
    effective_hf_token = resolve_effective_hf_token(hf_token)

    def _lane_pos(lid: str) -> int:
        return (enabled_lanes.index(lid) + 1) if lid in enabled_lanes else 1

    def _next_enabled_after(lid: str) -> Optional[str]:
        if lid not in enabled_lanes:
            return enabled_lanes[0] if enabled_lanes else None
        idx = enabled_lanes.index(lid)
        return enabled_lanes[idx + 1] if (idx + 1) < len(enabled_lanes) else None

    pdir = base / "profiles" / sid
    ace_lora_dir = pdir / "ace_step_lora"
    ace_lora_ready = sid != "none_base" and (ace_lora_dir / "pytorch_lora_weights.safetensors").exists()
    sao_lora_dir = pdir / "sao_lora"
    sao_lora_ready = sid != "none_base" and (sao_lora_dir / "adapter_config.json").exists()
    mg_lora_dir = pdir / "musicgen_lora"
    mg_lora_ready = sid != "none_base" and (mg_lora_dir / "adapter_config.json").exists()

    lanes_out: List[dict] = []
    with tempfile.TemporaryDirectory() as td:
        temp_dir = Path(td)
        first_lid = enabled_lanes[0] if enabled_lanes else "lane_1_acestep_lora"
        _emit("Preparing reference & style adapters…", first_lid, lanes_out)
        ref_wav = _resolve_reference_wav_for_request(clean, manifest, temp_dir, base)
        has_explicit_ref = bool(
            clean.get("reference_audio_b64")
            or clean.get("input_mode") in ("ref_track", "audio2audio", "inpaint")
        )
        hm_ref_bytes = ref_wav.read_bytes() if (ref_wav is not None and ref_wav.exists()) else None
        hm_call = None
        if "lane_3_zero_shot_dual" in enabled_set and len(enabled_set) > 1:
            remote_hm = globals().get("render_heartmula_lane")
            if remote_hm is not None and hasattr(remote_hm, "spawn"):
                try:
                    hm_call = remote_hm.spawn(clean, ref_wav_bytes=hm_ref_bytes)
                except Exception:
                    hm_call = None

        # Lane 1: ACE-Step 1.5 (+ personal LoRA + optional audio2audio reference conditioning)
        if "lane_1_acestep_lora" in enabled_set:
            pos1 = _lane_pos("lane_1_acestep_lora")
            l1_dur = float(min(req_dur, 600))
            from acestep.pipeline_ace_step import ACEStepPipeline

            if "ace_step_pipe" not in _MODEL_RAM_CACHE:
                if not _acestep_cached(base):
                    _emit("Downloading ACE-Step weights (first run only)…", "lane_1_acestep_lora", lanes_out)
                else:
                    _emit("Loading ACE-Step 1.5 onto L4 GPU…", "lane_1_acestep_lora", lanes_out)
                ckpt_dir = str(base / "hf_cache" / "ace_step")
                p = ACEStepPipeline(checkpoint_dir=ckpt_dir, dtype="bfloat16" if device == "cuda" else "float32")
                p.load_checkpoint(p.checkpoint_dir)
                _MODEL_RAM_CACHE["ace_step_pipe"] = p
            _emit(f"Rendering {pos1}/{total_enabled}: ACE-Step 1.5…", "lane_1_acestep_lora", lanes_out)
            ace_pipe = _MODEL_RAM_CACHE["ace_step_pipe"]
            if not ace_lora_ready and getattr(ace_pipe, "lora_path", "none") != "none":
                try:
                    ace_pipe.ace_step_transformer.unload_lora()
                except Exception:
                    pass
                ace_pipe.lora_path = "none"
            ace_out_wav = temp_dir / "lane1_acestep.wav"
            ace_pipe(
                format="wav",
                audio_duration=l1_dur,
                prompt=full_prompt,
                lyrics="[inst]",
                infer_step=35,
                guidance_scale=15.0,
                scheduler_type="euler",
                cfg_type="apg",
                omega_scale=10.0,
                lora_name_or_path=str(ace_lora_dir) if ace_lora_ready else "none",
                lora_weight=0.85 if ace_lora_ready else 1.0,
                audio2audio_enable=bool(has_explicit_ref and ref_wav is not None),
                ref_audio_strength=0.45,
                ref_audio_input=str(ref_wav) if (has_explicit_ref and ref_wav is not None) else None,
                save_path=str(ace_out_wav),
            )
            if not ace_lora_ready:
                ace_pipe.lora_path = "none"
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
            ace_info = sf.info(str(ace_out_wav))
            exact_l1_sec = round(float(ace_info.frames) / float(max(1, ace_info.samplerate)), 2)
            lanes_out.append({
                "lane_id": "lane_1_acestep_lora",
                "title": "ACE-Step 1.5",
                "duration_sec": exact_l1_sec,
                "pretrained_lora": ace_lora_ready,
                "audio_url": encode_wav_bytes_to_data_uri(ace_out_wav.read_bytes(), prefer_mp3=True),
            })
            nxt = _next_enabled_after("lane_1_acestep_lora")
            if nxt:
                _emit(f"Preparing {nxt}…", nxt, lanes_out)

        # Lane 2: Real Stable Audio Open 1.0 (44.1 kHz stereo + DiT peft LoRA + dpmsolver++ — zero stand-ins)
        if "lane_2_stable_audio_lora" in enabled_set:
            pos2 = _lane_pos("lane_2_stable_audio_lora")
            l2_dur = float(min(req_dur, 47))
            l2_audio_uri = None
            exact_l2_sec = 0.0
            l2_lora_used = False
            l2_needs_hf = False
            l2_notice = ""
            if not effective_hf_token:
                l2_needs_hf = True
                l2_notice = "Paste HF_TOKEN in Modal settings (or Modal secret) for 44.1 kHz Stable Audio Open"
            else:
                try:
                    from diffusers import CosineDPMSolverMultistepScheduler, StableAudioPipeline
                    from peft import PeftModel

                    sao_dtype = (
                        torch.bfloat16
                        if (device == "cuda" and torch.cuda.is_bf16_supported())
                        else (torch.float16 if device == "cuda" else torch.float32)
                    )
                    if "sao_bundle" not in _MODEL_RAM_CACHE:
                        if not _hf_repo_cached(base, SAO_REPO_ID):
                            _emit(
                                "Downloading Stable Audio Open 1.0 weights (first run only)…",
                                "lane_2_stable_audio_lora",
                                lanes_out,
                            )
                        sao_p = StableAudioPipeline.from_pretrained(
                            SAO_REPO_ID,
                            torch_dtype=sao_dtype,
                            token=effective_hf_token,
                        )
                        sao_p.scheduler = CosineDPMSolverMultistepScheduler.from_config(
                            sao_p.scheduler.config,
                            solver_order=2,
                            prediction_type="v_prediction",
                            solver_type="midpoint",
                            final_sigmas_type="zero",
                            sigma_min=0.3,
                            sigma_max=500.0,
                            sigma_data=1.0,
                        )
                        _MODEL_RAM_CACHE["sao_bundle"] = {"pipe": sao_p, "loaded_adapters": set()}

                    _emit(f"Rendering {pos2}/{total_enabled}: Stable Audio Open…", "lane_2_stable_audio_lora", lanes_out)
                    sao_entry = _MODEL_RAM_CACHE["sao_bundle"]
                    sao_pipe = sao_entry["pipe"]
                    if sao_lora_ready:
                        sao_key = f"sao_{sid}"
                        if not hasattr(sao_pipe.transformer, "peft_config"):
                            sao_pipe.transformer = PeftModel.from_pretrained(
                                sao_pipe.transformer, str(sao_lora_dir), adapter_name=sao_key
                            )
                            sao_entry["loaded_adapters"].add(sao_key)
                        else:
                            if sao_key not in sao_entry["loaded_adapters"]:
                                sao_pipe.transformer.load_adapter(str(sao_lora_dir), adapter_name=sao_key)
                                sao_entry["loaded_adapters"].add(sao_key)
                            sao_pipe.transformer.set_adapter(sao_key)
                        sao_pipe.transformer.enable_adapter_layers()
                        l2_lora_used = True
                    elif hasattr(sao_pipe.transformer, "disable_adapter_layers"):
                        sao_pipe.transformer.disable_adapter_layers()

                    sao_pipe.transformer.to(device=device, dtype=sao_dtype)
                    sao_pipe.to(device)
                    sao_sr = int(getattr(sao_pipe.vae, "sampling_rate", 44100))
                    sao_kwargs: Dict[str, Any] = {
                        "prompt": full_prompt,
                        "negative_prompt": "low quality, average quality, muffled, clipping, distortion, static, harsh noise, spoken dialogue",
                        "num_inference_steps": 100,
                        "guidance_scale": 7.0,
                        "audio_start_in_s": 0.0,
                        "audio_end_in_s": l2_dur,
                    }
                    if has_explicit_ref and ref_wav is not None and ref_wav.exists():
                        vae_dtype = getattr(sao_pipe.vae, "dtype", sao_dtype)
                        sao_kwargs["initial_audio_waveforms"] = prepare_sao_initial_audio_tensor(
                            ref_wav,
                            target_sr=sao_sr,
                            device=device,
                            dtype=vae_dtype,
                        )
                        sao_kwargs["initial_audio_sampling_rate"] = sao_sr

                    with torch.no_grad():
                        sao_res = sao_pipe(**sao_kwargs)
                    wav_sao = sao_res.audios[0].detach().cpu().float().numpy()
                    sao_pipe.to("cpu")
                    if torch.cuda.is_available():
                        torch.cuda.empty_cache()
                    l2_audio_uri, exact_l2_sec = waveform_array_to_data_uri_and_duration(
                        wav_sao, sample_rate=sao_sr
                    )
                except Exception as sao_exc:
                    l2_audio_uri = None
                    l2_lora_used = False
                    exc_text = scrub_secrets(f"{type(sao_exc).__name__}: {sao_exc}")
                    low_exc = exc_text.lower()
                    if any(k in low_exc for k in ("401", "403", "gated", "token", "authorized", "access to model")):
                        l2_needs_hf = True
                        l2_notice = "Accept stabilityai/stable-audio-open-1.0 license on HuggingFace and verify HF_TOKEN"
                    else:
                        l2_needs_hf = False
                        l2_notice = f"Stable Audio Open error: {exc_text}"[:150]

            lanes_out.append({
                "lane_id": "lane_2_stable_audio_lora",
                "title": "Stable Audio Open",
                "duration_sec": exact_l2_sec,
                "pretrained_lora": l2_lora_used,
                "audio_url": l2_audio_uri,
                "needs_hf_token": l2_needs_hf,
                "notice": l2_notice,
            })
            nxt = _next_enabled_after("lane_2_stable_audio_lora")
            if nxt:
                _emit(f"Preparing {nxt}…", nxt, lanes_out)

        # Lane 3: Real HeartMuLa-oss-3B + HeartCodec-oss (48 kHz stereo via isolated `heartmula_image` L4 worker)
        if "lane_3_zero_shot_dual" in enabled_set:
            pos3 = _lane_pos("lane_3_zero_shot_dual")
            if not _heartmula_cached(base):
                _emit(
                    "Downloading HeartMuLa-oss-3B weights (first run only)…",
                    "lane_3_zero_shot_dual",
                    lanes_out,
                )
            else:
                _emit(f"Rendering {pos3}/{total_enabled}: HeartMuLa 3B…", "lane_3_zero_shot_dual", lanes_out)
            if volume_ref := globals().get("models_volume"):
                if hasattr(volume_ref, "commit"):
                    try:
                        volume_ref.commit()
                    except Exception:
                        pass
            try:
                if hm_call is not None:
                    hm_lane = hm_call.get(timeout=780)
                else:
                    hm_lane = _invoke_heartmula_worker(clean, ref_wav_bytes=hm_ref_bytes)
            except Exception as hm_exc:
                hm_err = scrub_secrets(f"{type(hm_exc).__name__}: {hm_exc}")
                hm_lane = {
                    "lane_id": "lane_3_zero_shot_dual",
                    "title": "HeartMuLa 3B",
                    "duration_sec": 0.0,
                    "pretrained_lora": False,
                    "audio_url": None,
                    "status": "error",
                    "notice": f"HeartMuLa error: {hm_err}"[:160],
                }
            lanes_out.append(hm_lane)
            nxt = _next_enabled_after("lane_3_zero_shot_dual")
            if nxt:
                _emit(f"Preparing {nxt}…", nxt, lanes_out)

        # Lane 4: MusicGen-Style (+ personal pre-trained decoder LoRA adapter)
        if "lane_4_musicgen_style" in enabled_set:
            pos4 = _lane_pos("lane_4_musicgen_style")
            l4_dur = float(min(req_dur, 30))
            from peft import PeftModel
            from transformers import AutoProcessor, MusicgenForConditionalGeneration

            if "musicgen_small_pipe" not in _MODEL_RAM_CACHE:
                if not _hf_repo_cached(base, "facebook/musicgen-stereo-small"):
                    _emit("Downloading MusicGen weights (first run only)…", "lane_4_musicgen_style", lanes_out)
                _MODEL_RAM_CACHE["musicgen_small_pipe"] = {
                    "proc": AutoProcessor.from_pretrained("facebook/musicgen-stereo-small"),
                    "model": MusicgenForConditionalGeneration.from_pretrained(
                        "facebook/musicgen-stereo-small",
                        torch_dtype=torch.float16 if device == "cuda" else torch.float32,
                    ),
                    "loaded_adapters": set(),
                }
            _emit(f"Rendering {pos4}/{total_enabled}: MusicGen-Style…", "lane_4_musicgen_style", lanes_out)
            mg_entry = _MODEL_RAM_CACHE["musicgen_small_pipe"]
            mg_proc = mg_entry["proc"]
            mg_base = mg_entry["model"]
            if mg_lora_ready:
                adapter_key = f"lora_{sid}"
                if not hasattr(mg_base.decoder, "peft_config"):
                    mg_base.decoder = PeftModel.from_pretrained(mg_base.decoder, str(mg_lora_dir), adapter_name=adapter_key)
                    mg_entry["loaded_adapters"].add(adapter_key)
                else:
                    if adapter_key not in mg_entry["loaded_adapters"]:
                        mg_base.decoder.load_adapter(str(mg_lora_dir), adapter_name=adapter_key)
                        mg_entry["loaded_adapters"].add(adapter_key)
                    mg_base.decoder.set_adapter(adapter_key)
                mg_base.decoder.enable_adapter_layers()
            elif hasattr(mg_base.decoder, "disable_adapter_layers"):
                mg_base.decoder.disable_adapter_layers()

            mg_base.to(device).eval()
            mg_inputs = mg_proc(text=[full_prompt], padding=True, return_tensors="pt")
            mg_inputs = {k: v.to(device) for k, v in mg_inputs.items()}
            max_new_tokens_l4 = max(128, int(round(l4_dur * 50)) + 8)
            with torch.no_grad():
                mg_out = mg_base.generate(**mg_inputs, do_sample=True, guidance_scale=3.0, max_new_tokens=max_new_tokens_l4)
            mg_wav = mg_out[0].detach().cpu().float().numpy()
            mg_sr = int(mg_base.config.audio_encoder.sampling_rate)
            mg_base.to("cpu")
            if torch.cuda.is_available():
                torch.cuda.empty_cache()

            l4_uri, exact_l4_sec = waveform_array_to_data_uri_and_duration(mg_wav, sample_rate=mg_sr)
            lanes_out.append({
                "lane_id": "lane_4_musicgen_style",
                "title": "MusicGen-Style",
                "duration_sec": exact_l4_sec,
                "pretrained_lora": mg_lora_ready,
                "audio_url": l4_uri,
            })

    return {
        "ok": True,
        "backend": "modal",
        "gpu": "L4",
        "slice_id": sid,
        "bpm": bpm,
        "duration_sec": req_dur,
        "enabled_lanes": enabled_lanes,
        "pretrained": bool(ace_lora_ready or sao_lora_ready or mg_lora_ready),
        "profiles_ready": list_ready_profiles(base),
        "lanes": lanes_out,
    }


def render_audition_local_or_gpu(
    request: dict,
    volume: Any = None,
    progress_cb: Optional[Callable[[str, Optional[str], List[dict]], None]] = None,
    *,
    hf_token: str = "",
) -> dict:
    req_hf_token = hf_token or extract_request_hf_token(request)
    clean = sanitize_generation_request(request)
    if req_hf_token:
        clean["has_hf_token"] = True
    reload_volume_safe(volume, min_interval_sec=0.0)

    if os.environ.get("STUDIO_SYNTH_FALLBACK") == "1":
        req_dur = clean["duration_sec"]
        bpm = clean["bpm"]
        ready = list_ready_profiles()
        sao_ready = list_sao_ready_profiles()
        enabled_lanes = list(clean.get("enabled_lanes") or [d["lane_id"] for d in LANE_DEFS])
        selected_defs = [d for d in LANE_DEFS if d["lane_id"] in set(enabled_lanes)]
        lanes_out: List[dict] = []
        effective_hf = resolve_effective_hf_token(req_hf_token)
        simulate_no_hf = os.environ.get("STUDIO_SIMULATE_MISSING_HF_TOKEN") == "1" and not effective_hf
        for idx, lane in enumerate(selected_defs, start=1):
            if progress_cb is not None:
                progress_cb(f"Rendering {idx}/{len(selected_defs)}: {lane['title']}…", lane["lane_id"], lanes_out)
            if lane["lane_id"] == "lane_2_stable_audio_lora" and simulate_no_hf:
                lanes_out.append({
                    "lane_id": lane["lane_id"],
                    "title": lane["title"],
                    "duration_sec": 0.0,
                    "pretrained_lora": False,
                    "audio_url": None,
                    "needs_hf_token": True,
                    "notice": "Paste HF_TOKEN in Modal settings (or Modal secret) for 44.1 kHz Stable Audio Open",
                })
            else:
                clip_sec = min(req_dur, lane["max_duration_sec"])
                synth_dur = float(min(clip_sec, 6))
                exact_synth_sec = round(float(int(22050 * synth_dur)) / 22050.0, 2)
                is_lora = (
                    (clean["slice_id"] in sao_ready)
                    if lane["lane_id"] == "lane_2_stable_audio_lora"
                    else (False if lane["lane_id"] == "lane_3_zero_shot_dual" else (clean["slice_id"] in ready))
                )
                lanes_out.append({
                    "lane_id": lane["lane_id"],
                    "title": lane["title"],
                    "duration_sec": exact_synth_sec,
                    "pretrained_lora": is_lora,
                    "audio_url": synth_warm_chord_wav_data_uri(lane["root_hz"], bpm, seconds=synth_dur, sr=22050),
                })
            if progress_cb is not None and idx < len(selected_defs):
                next_lane = selected_defs[idx]
                progress_cb(
                    f"Rendering {idx + 1}/{len(selected_defs)}: {next_lane['title']}…",
                    next_lane["lane_id"],
                    lanes_out,
                )
        result = {
            "ok": True,
            "backend": "modal",
            "gpu": "L4",
            "slice_id": clean["slice_id"],
            "bpm": bpm,
            "duration_sec": req_dur,
            "enabled_lanes": enabled_lanes,
            "pretrained": clean["slice_id"] in ready,
            "profiles_ready": ready,
            "lanes": lanes_out,
        }
    else:
        result = _generate_4_lanes_gpu(clean, progress_cb=progress_cb, hf_token=req_hf_token)

    if progress_cb is None and result.get("lanes"):
        sync_job_id = make_generate_job_id()
        now_iso = utc_now_iso()
        rdir_name, enriched_lanes = persist_render_bundle(
            sync_job_id,
            status="ready",
            stage=f"All {len(result['lanes'])} lanes ready.",
            clean_req=clean,
            lanes=result["lanes"],
            created_at=now_iso,
            updated_at=now_iso,
            updated_epoch=time.time(),
            pretrained=bool(result.get("pretrained")),
            profiles_ready=list(result.get("profiles_ready") or []),
        )
        result["job_id"] = sync_job_id
        result["render_dir"] = rdir_name
        result["lanes"] = enriched_lanes

    if volume is not None and hasattr(volume, "commit"):
        try:
            volume.commit()
        except Exception:
            pass
    return result


def execute_generate_job(
    job_id: str,
    request: dict,
    *,
    hf_token: str = "",
    root: Optional[Path] = None,
    volume: Any = None,
) -> dict:
    """Run async enabled-lane generation and commit progressive per-lane updates to `/models/jobs/<job_id>.json`."""
    base = root or models_root()
    reload_volume_safe(volume, min_interval_sec=0.0)
    cleanup_old_generate_jobs(root=base)
    req_hf_token = hf_token or extract_request_hf_token(request)
    clean = sanitize_generation_request(request)
    if req_hf_token:
        clean["has_hf_token"] = True
    latest_lanes: List[dict] = []
    first_lid = (clean.get("enabled_lanes") or [LANE_DEFS[0]["lane_id"]])[0]

    def _on_progress(stage_msg: str, active_lane: Optional[str], lanes_so_far: List[dict]) -> None:
        latest_lanes[:] = list(lanes_so_far)
        write_generate_job_status(
            job_id,
            status="running",
            stage=stage_msg,
            clean_req=clean,
            lanes=latest_lanes,
            active_lane_id=active_lane,
            root=base,
            volume=volume,
        )

    try:
        _on_progress("Preparing L4 GPU pipeline…", first_lid, [])
        result = render_audition_local_or_gpu(
            clean, volume=volume, progress_cb=_on_progress, hf_token=req_hf_token
        )
        return write_generate_job_status(
            job_id,
            status="ready",
            stage=f"All {len(result['lanes'])} lanes ready.",
            clean_req=clean,
            lanes=result["lanes"],
            active_lane_id=None,
            pretrained=result["pretrained"],
            profiles_ready=result["profiles_ready"],
            root=base,
            volume=volume,
        )
    except Exception as exc:
        err_msg = f"{type(exc).__name__}: {exc}"
        write_generate_job_status(
            job_id,
            status="error",
            stage="Generation failed.",
            clean_req=clean,
            lanes=latest_lanes,
            active_lane_id=None,
            error=err_msg,
            root=base,
            volume=volume,
        )
        raise


def make_eval_id() -> str:
    return f"eval_{int(time.time())}_{secrets.token_hex(3)}"


def is_valid_eval_id(eval_id: Any) -> bool:
    return bool(isinstance(eval_id, str) and EVAL_ID_RE.match(eval_id.strip()))


def _find_eval_dir_for_id(eval_id: str, root: Optional[Path] = None) -> Optional[Path]:
    if not is_valid_eval_id(eval_id):
        return None
    evals_dir = (root or models_root()) / "evals"
    if not evals_dir.exists():
        return None
    clean_id = eval_id.strip()
    suffix = f"_{clean_id}"
    try:
        for entry in sorted(evals_dir.iterdir(), key=lambda p: p.name, reverse=True):
            if entry.is_dir() and (entry.name == clean_id or entry.name.endswith(suffix)):
                return entry
    except OSError:
        return None
    return None


def prune_old_eval_bundles(root: Optional[Path] = None, max_bundles: int = MAX_EVAL_BUNDLES) -> int:
    evals_dir = (root or models_root()) / "evals"
    if not evals_dir.exists():
        return 0
    try:
        dirs = sorted([d for d in evals_dir.iterdir() if d.is_dir()], key=lambda p: p.name, reverse=True)
    except OSError:
        return 0
    removed = 0
    for stale_dir in dirs[max_bundles:]:
        try:
            shutil.rmtree(stale_dir, ignore_errors=True)
            removed += 1
        except OSError:
            pass
    return removed


def compute_wav_peaks_from_file(wav_path: Path, bars: int = 48) -> Tuple[float, List[int]]:
    """Extract `(exact_duration_sec, normalized_48_bar_peaks)` from any WAV file."""
    try:
        import numpy as np
        import soundfile as sf

        data, sr = sf.read(str(wav_path), dtype="float32", always_2d=True)
        frames = int(data.shape[0])
        dur_sec = round(float(frames) / float(max(1, sr)), 2)
        if frames <= 0:
            return 0.0, [20] * bars
        mono = np.abs(data).mean(axis=1)
        peak_global = float(mono.max()) or 1.0
        chunk = max(1, frames // bars)
        peaks: List[int] = []
        for b in range(bars):
            start = b * chunk
            end = frames if b == bars - 1 else min(frames, (b + 1) * chunk)
            seg = mono[start:end]
            val = float(seg.max()) / peak_global if seg.size > 0 else 0.12
            peaks.append(max(12, min(100, int(round(12 + val * 88)))))
        return dur_sec, peaks
    except Exception:
        pass

    try:
        import array

        with wave.open(str(wav_path), "rb") as wf:
            sr = max(1, wf.getframerate())
            n_frames = wf.getnframes()
            n_ch = max(1, wf.getnchannels())
            sampwidth = wf.getsampwidth()
            raw = wf.readframes(n_frames)
        dur_sec = round(float(n_frames) / float(sr), 2)
        if sampwidth == 2 and len(raw) >= 2:
            samples = array.array("h")
            samples.frombytes(raw[: (len(raw) // 2) * 2])
            total_s = len(samples)
            step = max(1, total_s // bars)
            raw_peaks = []
            for b in range(bars):
                seg = samples[b * step : min(total_s, (b + 1) * step) : n_ch]
                raw_peaks.append(max((abs(int(x)) for x in seg), default=0))
            max_p = max(raw_peaks) or 1
            return dur_sec, [max(12, min(100, int(round(12 + (p / max_p) * 88)))) for p in raw_peaks]
        return dur_sec, [36] * bars
    except Exception:
        return 0.0, [36] * bars


def encode_wav_file_to_eval_asset(src_wav: Path, dst_stem: Path) -> Tuple[Path, float, List[int]]:
    """Measure exact duration + 48 peaks and encode to compact ~190kbps MP3 (with atomic WAV fallback)."""
    dur_sec, peaks = compute_wav_peaks_from_file(src_wav, bars=48)
    dst_stem.parent.mkdir(parents=True, exist_ok=True)
    if os.environ.get("STUDIO_SYNTH_FALLBACK") != "1" and shutil.which("ffmpeg"):
        mp3_path = dst_stem.with_suffix(".mp3")
        tmp_mp3 = dst_stem.parent / f".{mp3_path.name}.tmp.{os.getpid()}.{threading.get_ident()}"
        proc = subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-i",
                str(src_wav),
                "-vn",
                "-codec:a",
                "libmp3lame",
                "-qscale:a",
                "2",
                str(tmp_mp3),
            ],
            capture_output=True,
            check=False,
        )
        if proc.returncode == 0 and tmp_mp3.exists() and tmp_mp3.stat().st_size > 0:
            os.replace(tmp_mp3, mp3_path)
            return mp3_path, dur_sec, peaks
        try:
            tmp_mp3.unlink(missing_ok=True)
        except OSError:
            pass

    wav_path = dst_stem.with_suffix(".wav")
    tmp_wav = dst_stem.parent / f".{wav_path.name}.tmp.{os.getpid()}.{threading.get_ident()}"
    shutil.copyfile(src_wav, tmp_wav)
    os.replace(tmp_wav, wav_path)
    return wav_path, dur_sec, peaks


def sanitize_eval_request(payload: dict) -> dict:
    valid_sweeps = [d["id"] for d in EVAL_SWEEP_DEFS]
    raw_sweeps = payload.get("sweeps")
    if isinstance(raw_sweeps, list):
        wanted = {str(x or "").strip() for x in raw_sweeps}
        sweeps = [sid for sid in valid_sweeps if sid in wanted]
        if not sweeps:
            sweeps = list(valid_sweeps)
    else:
        sweeps = list(valid_sweeps)
    try:
        dur = max(10.0, min(60.0, round(float(payload.get("duration_sec", 30.0)), 1)))
    except (TypeError, ValueError):
        dur = 30.0
    return {"sweeps": sweeps, "duration_sec": dur}


def build_eval_suite_plan(manifest: dict, sweeps: Optional[List[str]] = None, duration_sec: float = 30.0) -> List[dict]:
    """Build the 21-row ACE-Step 3-sweep evaluation matrix (7 style targets x 3 sweeps at 30.0s)."""
    wanted_sweeps = sweeps or [d["id"] for d in EVAL_SWEEP_DEFS]
    sweep_map = {d["id"]: d for d in EVAL_SWEEP_DEFS}
    slices_by_id = {s["id"]: s for s in manifest.get("lora_slices") or []}
    presets = manifest.get("prompt_presets") or []

    fw_preset = next(
        (p for p in presets if p.get("id") == "flowing_wave_arc" or p.get("slice_id") == "flowing_wave_27"),
        {
            "prompt": "Warm ecstatic dance pulse, rolling sub-bass groove, organic hand percussion, evolving analog pad lift and lush hall tail",
            "bpm": 118,
        },
    )
    matched_by_slice: Dict[str, dict] = {}
    for p in presets:
        psid = str(p.get("slice_id") or "")
        if psid and psid not in matched_by_slice:
            matched_by_slice[psid] = p

    rows: List[dict] = []
    row_idx = 0
    for sw_id in wanted_sweeps:
        sw_def = sweep_map.get(sw_id)
        if not sw_def:
            continue
        for sid in EVAL_STYLE_ORDER:
            if sid != "none_base" and sid not in slices_by_id:
                continue
            row_idx += 1
            style_label = "Base models" if sid == "none_base" else slices_by_id[sid]["name"]
            use_ref = sw_id == "flowing_wave_ref"
            if sw_id == "matched_style_prompt" and sid in matched_by_slice:
                pr = matched_by_slice[sid]
                prompt_text = str(pr.get("prompt") or fw_preset["prompt"])
                bpm_val = int(pr.get("bpm") or 118)
            else:
                prompt_text = str(fw_preset["prompt"])
                bpm_val = int(fw_preset.get("bpm") or 118)

            rows.append({
                "row_index": row_idx,
                "row_id": f"r{row_idx:02d}_{sw_def['short_slug']}_{sid}",
                "sweep_id": sw_id,
                "sweep_label": sw_def["label"],
                "sweep_short": sw_def["short_slug"],
                "slice_id": sid,
                "style_label": style_label,
                "engine": "ACE-Step 1.5",
                "input_mode": "ref_track" if use_ref else "prompt_only",
                "ref_track_id": "flowing_wave_27" if use_ref else "",
                "ref_label": "Flowing Wave 27" if use_ref else "None",
                "prompt": prompt_text,
                "bpm": bpm_val,
                "target_duration_sec": round(float(duration_sec), 1),
                "status": "pending",
                "duration_sec": 0.0,
                "render_sec": 0.0,
                "pretrained_lora": False,
                "file_name": "",
                "peaks": [],
            })
    return rows


def _missing_eval_ace_loras(rows: List[dict], base: Path) -> List[str]:
    missing: List[str] = []
    seen = set()
    for r in rows:
        sid = str(r.get("slice_id") or "")
        if not sid or sid == "none_base" or sid in seen:
            continue
        seen.add(sid)
        lora_file = base / "profiles" / sid / "ace_step_lora" / "pytorch_lora_weights.safetensors"
        if not lora_file.exists() and not (
            os.environ.get("STUDIO_SYNTH_FALLBACK") == "1" and is_profile_pretrained(base, sid)
        ):
            missing.append(sid)
    return missing


def write_eval_status(
    eval_id: str,
    *,
    status: str,
    stage: str,
    rows: List[dict],
    sweeps: List[str],
    duration_sec: float,
    active_row_id: Optional[str] = None,
    avg_clip_sec: float = 7.5,
    auto_train_remaining_sec: float = 0.0,
    created_at: Optional[str] = None,
    error: Optional[str] = None,
    root: Optional[Path] = None,
    volume: Any = None,
) -> dict:
    if not is_valid_eval_id(eval_id):
        raise ValueError(f"Invalid eval_id: {eval_id!r}")
    base = root or models_root()
    existing_dir = _find_eval_dir_for_id(eval_id, root=base)
    now_iso = utc_now_iso()
    now_epoch = time.time()
    effective_created = created_at or now_iso
    if existing_dir is not None:
        edir = existing_dir
        meta_file = edir / "metadata.json"
        if meta_file.exists() and not created_at:
            try:
                prev = json.loads(meta_file.read_text(encoding="utf-8"))
                effective_created = prev.get("created_at") or effective_created
            except Exception:
                pass
    else:
        ts_slug = _compact_ts_from_iso(effective_created)
        edir = base / "evals" / f"{ts_slug}_{eval_id.strip()}"
    edir.mkdir(parents=True, exist_ok=True)

    completed_rows = sum(1 for r in rows if r.get("status") == "ready")
    total_rows = len(rows)
    remaining_rows = max(0, total_rows - completed_rows)
    if status in ("ready", "error"):
        est_rem = 0.0
    else:
        wake_pad = 9.0 if status == "queued" else 0.0
        est_rem = round(wake_pad + float(auto_train_remaining_sec) + remaining_rows * float(avg_clip_sec), 1)

    payload = {
        "ok": status != "error",
        "eval_id": eval_id.strip(),
        "eval_dir": edir.name,
        "status": status,
        "stage": stage,
        "engine": "ACE-Step 1.5",
        "sweeps": sweeps,
        "duration_sec": duration_sec,
        "active_row_id": active_row_id,
        "completed_rows": completed_rows,
        "total_rows": total_rows,
        "avg_clip_sec": round(float(avg_clip_sec), 2),
        "estimated_remaining_sec": est_rem,
        "created_at": effective_created,
        "updated_at": now_iso,
        "updated_epoch": now_epoch,
        "profiles_ready": list_ready_profiles(base),
        "rows": rows,
        "error": error,
    }
    atomic_write_json(edir / "metadata.json", payload)
    prune_old_eval_bundles(root=base, max_bundles=MAX_EVAL_BUNDLES)
    if volume is not None and hasattr(volume, "commit"):
        try:
            volume.commit()
        except Exception:
            pass
    return payload


def init_eval_suite_bundle(eval_id: str, clean_eval: dict, root: Optional[Path] = None) -> dict:
    base = root or models_root()
    manifest = load_manifest()
    rows = build_eval_suite_plan(manifest, sweeps=clean_eval["sweeps"], duration_sec=clean_eval["duration_sec"])
    missing_loras = _missing_eval_ace_loras(rows, base)
    auto_train_sec = len(missing_loras) * 85.0
    return write_eval_status(
        eval_id,
        status="queued",
        stage="Waking L4 GPU for ACE-Step eval…",
        rows=rows,
        sweeps=clean_eval["sweeps"],
        duration_sec=clean_eval["duration_sec"],
        active_row_id=rows[0]["row_id"] if rows else None,
        avg_clip_sec=7.5,
        auto_train_remaining_sec=auto_train_sec,
        root=base,
        volume=None,
    )


def read_eval_status(eval_id: str, root: Optional[Path] = None) -> Optional[dict]:
    edir = _find_eval_dir_for_id(eval_id, root=root)
    if edir is None:
        return None
    meta_file = edir / "metadata.json"
    if not meta_file.exists():
        return None
    try:
        data = json.loads(meta_file.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(data, dict):
        return None
    if data.get("status") in ("queued", "running"):
        age_sec = time.time() - float(data.get("updated_epoch") or 0.0)
        if age_sec > EVAL_JOB_STALE_SEC:
            data = dict(data)
            data["ok"] = False
            data["status"] = "error"
            data["stage"] = "Timed out"
            data["active_row_id"] = None
            data["estimated_remaining_sec"] = 0.0
            data["error"] = "Eval worker timed out — click Run 30s eval to retry."
    return data


def read_eval_file_bytes(eval_id: str, file_name: str, root: Optional[Path] = None) -> Optional[Tuple[bytes, str, str]]:
    if not is_valid_eval_id(eval_id) or not RENDER_FILE_RE.match(str(file_name or "")):
        return None
    edir = _find_eval_dir_for_id(eval_id, root=root)
    if edir is None:
        return None
    resolved_dir = edir.resolve()
    target = (edir / file_name).resolve()
    if target.parent != resolved_dir or not target.is_file():
        return None
    media_type = (
        "audio/wav"
        if file_name.endswith(".wav")
        else ("application/json" if file_name.endswith(".json") else "audio/mpeg")
    )
    return target.read_bytes(), media_type, file_name


def list_recent_eval_runs(limit: int = 12, root: Optional[Path] = None) -> dict:
    base = root or models_root()
    evals_dir = base / "evals"
    runs: List[dict] = []
    if evals_dir.exists():
        try:
            dirs = sorted([d for d in evals_dir.iterdir() if d.is_dir()], key=lambda p: p.name, reverse=True)
        except OSError:
            dirs = []
        for edir in dirs[: max(1, min(30, int(limit or 12)))]:
            meta_file = edir / "metadata.json"
            if not meta_file.exists():
                continue
            try:
                meta = json.loads(meta_file.read_text(encoding="utf-8"))
            except Exception:
                continue
            if not isinstance(meta, dict) or not meta.get("eval_id"):
                continue
            st = str(meta.get("status") or "ready")
            if st in ("queued", "running") and (time.time() - float(meta.get("updated_epoch") or 0.0)) > EVAL_JOB_STALE_SEC:
                st = "error"
            runs.append({
                "eval_id": meta["eval_id"],
                "status": st,
                "stage": meta.get("stage", ""),
                "completed_rows": int(meta.get("completed_rows") or 0),
                "total_rows": int(meta.get("total_rows") or 0),
                "duration_sec": meta.get("duration_sec", 30.0),
                "created_at": meta.get("created_at", ""),
                "updated_at": meta.get("updated_at", ""),
            })

    active_eval_id = next((r["eval_id"] for r in runs if r["status"] in ("queued", "running")), None)
    latest_ready_eval_id = next((r["eval_id"] for r in runs if r["status"] == "ready" and r["completed_rows"] > 0), None)
    return {
        "ok": True,
        "active_eval_id": active_eval_id,
        "latest_ready_eval_id": latest_ready_eval_id,
        "runs": runs,
    }


def execute_eval_suite_job(
    eval_id: str,
    request: dict,
    *,
    root: Optional[Path] = None,
    volume: Any = None,
) -> dict:
    """Run 21-clip 30s ACE-Step 1.5 3-sweep eval suite on L4 GPU, streaming rows to `/models/evals/<eval_id>/`."""
    base = root or models_root()
    reload_volume_safe(volume, min_interval_sec=0.0)
    clean_eval = sanitize_eval_request(request)
    manifest = load_manifest()

    existing = read_eval_status(eval_id, root=base)
    rows = list(existing["rows"]) if existing and isinstance(existing.get("rows"), list) and existing["rows"] else build_eval_suite_plan(
        manifest, sweeps=clean_eval["sweeps"], duration_sec=clean_eval["duration_sec"]
    )
    created_at = (existing or {}).get("created_at") or utc_now_iso()
    edir = _find_eval_dir_for_id(eval_id, root=base)
    if edir is None:
        edir = base / "evals" / f"{_compact_ts_from_iso(created_at)}_{eval_id.strip()}"
    edir.mkdir(parents=True, exist_ok=True)

    measured_times: List[float] = []

    def _avg_sec() -> float:
        return sum(measured_times) / len(measured_times) if measured_times else 7.5

    try:
        if os.environ.get("STUDIO_SYNTH_FALLBACK") == "1":
            ready_set = set(list_ready_profiles(base))
            with tempfile.TemporaryDirectory() as td:
                tdir = Path(td)
                for idx, row in enumerate(rows):
                    row["status"] = "running"
                    write_eval_status(
                        eval_id,
                        status="running",
                        stage=f"Rendering {idx + 1}/{len(rows)}: {row['style_label']}…",
                        rows=rows,
                        sweeps=clean_eval["sweeps"],
                        duration_sec=clean_eval["duration_sec"],
                        active_row_id=row["row_id"],
                        avg_clip_sec=0.4,
                        created_at=created_at,
                        root=base,
                        volume=volume,
                    )
                    t0 = time.monotonic()
                    synth_sec = float(min(clean_eval["duration_sec"], 4.0))
                    root_hz = 130.81 + (idx % 7) * 18.5 + (8.0 if row["input_mode"] == "ref_track" else 0.0)
                    uri = synth_warm_chord_wav_data_uri(root_hz, int(row["bpm"]), seconds=synth_sec, sr=22050)
                    raw_wav, _ = _strip_data_uri_b64(uri)
                    assert raw_wav is not None
                    tmp_wav = tdir / f"synth_{idx + 1:02d}.wav"
                    tmp_wav.write_bytes(raw_wav)
                    stem = edir / f"{row['row_index']:02d}_{row['sweep_short']}_{row['slice_id']}"
                    final_file, exact_sec, peaks = encode_wav_file_to_eval_asset(tmp_wav, stem)
                    row["status"] = "ready"
                    row["duration_sec"] = exact_sec
                    row["render_sec"] = round(max(0.05, time.monotonic() - t0), 2)
                    row["pretrained_lora"] = row["slice_id"] in ready_set
                    row["file_name"] = final_file.name
                    row["peaks"] = peaks
                    measured_times.append(row["render_sec"])
                    write_eval_status(
                        eval_id,
                        status="running",
                        stage=f"Rendered {idx + 1}/{len(rows)} clips…",
                        rows=rows,
                        sweeps=clean_eval["sweeps"],
                        duration_sec=clean_eval["duration_sec"],
                        active_row_id=rows[idx + 1]["row_id"] if (idx + 1) < len(rows) else None,
                        avg_clip_sec=_avg_sec(),
                        created_at=created_at,
                        root=base,
                        volume=volume,
                    )

            return write_eval_status(
                eval_id,
                status="ready",
                stage=f"All {len(rows)} eval clips ready.",
                rows=rows,
                sweeps=clean_eval["sweeps"],
                duration_sec=clean_eval["duration_sec"],
                active_row_id=None,
                avg_clip_sec=_avg_sec(),
                created_at=created_at,
                root=base,
                volume=volume,
            )

        import torch
        from acestep.pipeline_ace_step import ACEStepPipeline

        os.environ["HF_HOME"] = str(base / "hf_cache")
        (base / "hf_cache").mkdir(parents=True, exist_ok=True)
        device = "cuda" if torch.cuda.is_available() else "cpu"

        # 1. Auto-train any missing ACE-Step LoRAs (e.g. lucid_crystal_temple) so all 6 styles evaluate authentically!
        missing_loras = _missing_eval_ace_loras(rows, base)
        if missing_loras:
            catalog = catalog_training_tracks(manifest)
            track_wavs = ingest_missing_tracks_from_urls(manifest, root=base, volume=volume, force=False)
            slices_by_id = {s["id"]: s for s in manifest.get("lora_slices") or []}
            for m_idx, m_sid in enumerate(missing_loras, start=1):
                sl = slices_by_id.get(m_sid)
                if not sl:
                    continue
                pdir = base / "profiles" / m_sid
                pdir.mkdir(parents=True, exist_ok=True)
                rem_train = max(0, len(missing_loras) - m_idx) * 85.0
                write_eval_status(
                    eval_id,
                    status="running",
                    stage=f"Auto-training {sl['name']} LoRA ({m_idx}/{len(missing_loras)})…",
                    rows=rows,
                    sweeps=clean_eval["sweeps"],
                    duration_sec=clean_eval["duration_sec"],
                    active_row_id=rows[0]["row_id"] if rows else None,
                    avg_clip_sec=7.5,
                    auto_train_remaining_sec=rem_train + 80.0,
                    created_at=created_at,
                    root=base,
                    volume=volume,
                )
                windows = build_slice_windows(sl, track_wavs, catalog, max_windows=36)
                if windows:
                    if not (pdir / "style_bank.pt").exists():
                        extract_clap_style_bank(sl, windows, pdir, device=device)
                    train_ace_step_profile_lora(sl, windows, pdir, device=device, steps_scale=1.0)
                    if volume is not None and hasattr(volume, "commit"):
                        volume.commit()

        # 2. Load ACE-Step 1.5 once into L4 GPU VRAM and decode Flowing Wave 27 reference window once
        write_eval_status(
            eval_id,
            status="running",
            stage="Loading ACE-Step 1.5 onto L4 GPU…",
            rows=rows,
            sweeps=clean_eval["sweeps"],
            duration_sec=clean_eval["duration_sec"],
            active_row_id=rows[0]["row_id"] if rows else None,
            avg_clip_sec=7.5,
            created_at=created_at,
            root=base,
            volume=volume,
        )
        if "ace_step_pipe" not in _MODEL_RAM_CACHE:
            ckpt_dir = str(base / "hf_cache" / "ace_step")
            p = ACEStepPipeline(checkpoint_dir=ckpt_dir, dtype="bfloat16" if device == "cuda" else "float32")
            p.load_checkpoint(p.checkpoint_dir)
            _MODEL_RAM_CACHE["ace_step_pipe"] = p
        ace_pipe = _MODEL_RAM_CACHE["ace_step_pipe"]

        with tempfile.TemporaryDirectory() as td:
            tdir = Path(td)
            fw_ref_req = build_flowing_wave_eval_ref_request(manifest)
            fw_ref_wav = _resolve_reference_wav_for_request(fw_ref_req, manifest, tdir, base)

            for idx, row in enumerate(rows):
                sid = row["slice_id"]
                row["status"] = "running"
                write_eval_status(
                    eval_id,
                    status="running",
                    stage=f"Rendering {idx + 1}/{len(rows)}: {row['style_label']}…",
                    rows=rows,
                    sweeps=clean_eval["sweeps"],
                    duration_sec=clean_eval["duration_sec"],
                    active_row_id=row["row_id"],
                    avg_clip_sec=_avg_sec(),
                    created_at=created_at,
                    root=base,
                    volume=volume,
                )
                t0 = time.monotonic()
                ace_lora_dir = base / "profiles" / sid / "ace_step_lora"
                ace_lora_ready = sid != "none_base" and (ace_lora_dir / "pytorch_lora_weights.safetensors").exists()
                if not ace_lora_ready and getattr(ace_pipe, "lora_path", "none") != "none":
                    try:
                        ace_pipe.ace_step_transformer.unload_lora()
                    except Exception:
                        pass
                    ace_pipe.lora_path = "none"

                cond_prompt = _compose_conditioned_prompt(
                    {"slice_id": sid, "prompt": row["prompt"], "bpm": row["bpm"]},
                    manifest,
                )
                use_ref = bool(row["input_mode"] == "ref_track" and fw_ref_wav is not None and fw_ref_wav.exists())
                tmp_out_wav = tdir / f"eval_row_{row['row_index']:02d}.wav"
                ace_pipe(
                    format="wav",
                    audio_duration=float(clean_eval["duration_sec"]),
                    prompt=cond_prompt,
                    lyrics="[inst]",
                    infer_step=35,
                    guidance_scale=15.0,
                    scheduler_type="euler",
                    cfg_type="apg",
                    omega_scale=10.0,
                    lora_name_or_path=str(ace_lora_dir) if ace_lora_ready else "none",
                    lora_weight=0.85 if ace_lora_ready else 1.0,
                    audio2audio_enable=use_ref,
                    ref_audio_strength=0.45,
                    ref_audio_input=str(fw_ref_wav) if use_ref else None,
                    save_path=str(tmp_out_wav),
                )
                if not ace_lora_ready:
                    ace_pipe.lora_path = "none"
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()

                stem = edir / f"{row['row_index']:02d}_{row['sweep_short']}_{sid}"
                final_file, exact_sec, peaks = encode_wav_file_to_eval_asset(tmp_out_wav, stem)
                row["status"] = "ready"
                row["duration_sec"] = exact_sec
                row["render_sec"] = round(max(0.1, time.monotonic() - t0), 2)
                row["pretrained_lora"] = ace_lora_ready
                row["file_name"] = final_file.name
                row["peaks"] = peaks
                measured_times.append(row["render_sec"])

                write_eval_status(
                    eval_id,
                    status="running",
                    stage=f"Rendered {idx + 1}/{len(rows)} clips…",
                    rows=rows,
                    sweeps=clean_eval["sweeps"],
                    duration_sec=clean_eval["duration_sec"],
                    active_row_id=rows[idx + 1]["row_id"] if (idx + 1) < len(rows) else None,
                    avg_clip_sec=_avg_sec(),
                    created_at=created_at,
                    root=base,
                    volume=volume,
                )

        return write_eval_status(
            eval_id,
            status="ready",
            stage=f"All {len(rows)} eval clips ready.",
            rows=rows,
            sweeps=clean_eval["sweeps"],
            duration_sec=clean_eval["duration_sec"],
            active_row_id=None,
            avg_clip_sec=_avg_sec(),
            created_at=created_at,
            root=base,
            volume=volume,
        )
    except Exception as exc:
        err_msg = f"{type(exc).__name__}: {exc}"
        write_eval_status(
            eval_id,
            status="error",
            stage="Eval suite failed.",
            rows=rows,
            sweeps=clean_eval["sweeps"],
            duration_sec=clean_eval["duration_sec"],
            active_row_id=None,
            avg_clip_sec=_avg_sec(),
            created_at=created_at,
            error=err_msg,
            root=base,
            volume=volume,
        )
        raise


def load_summary() -> dict:
    if MANIFEST_PATH.exists():
        manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
        total_min = sum(a["est_train_min_l4"] for a in manifest["adapters"])
        adapters_count = len(manifest["adapters"])
        lanes = [l["title"] for l in manifest["lanes"]]
        tracks_count = len(manifest.get("training_tracks") or manifest.get("picker_tracks") or [])
    else:
        total_min = 70
        adapters_count = 10
        lanes = [l["title"] for l in LANE_DEFS]
        tracks_count = 52
    return {
        "app_name": "personal-style-studio",
        "gpu": "L4",
        "secret_name": SECRET_NAME,
        "volume_name": VOLUME_NAME,
        "training_tracks": tracks_count,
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
    if MANIFEST_PATH.exists() and hasattr(gateway_image, "add_local_file"):
        gateway_image = gateway_image.add_local_file(
            str(MANIFEST_PATH), remote_path="/app/manifests/studio_manifest.json"
        )

    studio_image = (
        modal.Image.debian_slim(python_version="3.11")
        .apt_install("ffmpeg", "libsndfile1", "git", "build-essential")
        .pip_install(
            "torch==2.6.0",
            "torchaudio==2.6.0",
            "torchvision==0.21.0",
            "diffusers==0.33.1",
            "huggingface_hub>=0.27.0,<1.0.0",
            "git+https://github.com/ace-step/ACE-Step.git@1bee4c9f5b43e30995f8d4d33b3919197ce1bd68",
            "peft==0.15.2",
            "torchsde",
            "scipy",
            "sentencepiece",
            "protobuf",
            "safetensors",
        )
    )
    if MANIFEST_PATH.exists() and hasattr(studio_image, "add_local_file"):
        studio_image = studio_image.add_local_file(
            str(MANIFEST_PATH), remote_path="/app/manifests/studio_manifest.json"
        )
    if FLOWING_WAVE_27_REF_LOCAL_PATH.exists() and hasattr(studio_image, "add_local_file"):
        studio_image = studio_image.add_local_file(
            str(FLOWING_WAVE_27_REF_LOCAL_PATH),
            remote_path=str(CONTAINER_FLOWING_WAVE_27_REF_PATH),
        )

    heartmula_image = (
        modal.Image.debian_slim(python_version="3.11")
        .apt_install("ffmpeg", "libsndfile1", "git", "build-essential")
        .pip_install(*HEARTMULA_IMAGE_PACKAGES)
    )
    if MANIFEST_PATH.exists() and hasattr(heartmula_image, "add_local_file"):
        heartmula_image = heartmula_image.add_local_file(
            str(MANIFEST_PATH), remote_path="/app/manifests/studio_manifest.json"
        )
    if FLOWING_WAVE_27_REF_LOCAL_PATH.exists() and hasattr(heartmula_image, "add_local_file"):
        heartmula_image = heartmula_image.add_local_file(
            str(FLOWING_WAVE_27_REF_LOCAL_PATH),
            remote_path=str(CONTAINER_FLOWING_WAVE_27_REF_PATH),
        )

    models_volume = modal.Volume.from_name(VOLUME_NAME, create_if_missing=True)

    @app.function(
        image=studio_image,
        volumes={"/models": models_volume},
        timeout=600,
    )
    def upload_local_track(track_id: str, ext: str, raw_bytes: bytes) -> dict:
        """Decode an optional local lossless master (--tracks-dir on MacBook) onto the private Modal Volume."""
        safe_id = safe_slug(track_id, default="")
        if not safe_id:
            raise ValueError(f"Invalid track_id: {track_id!r}")
        clean_ext = ext if ext.startswith(".") and len(ext) <= 8 else ".flac"
        dst_wav = models_root() / "tracks" / f"{safe_id}.wav"
        with tempfile.TemporaryDirectory() as td:
            src = Path(td) / f"{safe_id}{clean_ext}"
            src.write_bytes(raw_bytes)
            decode_audio_to_wav(src, dst_wav, sample_rate=44100, channels=2)
        models_volume.commit()
        return {"track_id": safe_id, "bytes": dst_wav.stat().st_size}

    @app.function(
        image=heartmula_image,
        gpu="L4",
        volumes={"/models": models_volume},
        scaledown_window=120,
        timeout=900,
    )
    def render_heartmula_lane(request: dict, ref_wav_bytes: Optional[bytes] = None) -> dict:
        """Isolated L4 GPU worker (`transformers==4.57.0` + `heartlib`) rendering real HeartMuLa-oss-3B at 48 kHz."""
        return execute_heartmula_lane(request, ref_wav_bytes=ref_wav_bytes, volume=models_volume)

    @app.function(
        image=studio_image,
        gpu="L4",
        secrets=[modal.Secret.from_name(SECRET_NAME)],
        volumes={"/models": models_volume},
        scaledown_window=60,
        timeout=7200,
    )
    def run_pretrain_job(
        slice_id: str = "",
        steps_scale: float = 1.0,
        force: bool = False,
        hf_token: str = "",
    ) -> dict:
        """One-time L4 GPU pre-training across all 52 tracks & 6 style profiles onto `personal-style-studio-models`."""
        models_volume.reload()
        clean_slice = safe_slug(slice_id, default="") if slice_id else ""
        scale = max(0.15, min(2.0, float(steps_scale or 1.0)))
        return execute_pretrain_pipeline(
            slice_filter=clean_slice,
            steps_scale=scale,
            force=bool(force),
            hf_token=sanitize_hf_token(hf_token) or "",
            volume=models_volume,
        )

    @app.function(
        image=studio_image,
        gpu="L4",
        secrets=[modal.Secret.from_name(SECRET_NAME)],
        volumes={"/models": models_volume},
        scaledown_window=120,
        timeout=1200,
    )
    def run_generate_job(job_id: str, request: dict, hf_token: str = "") -> dict:
        """Async background L4 worker that writes progressive per-lane audio to `/models/jobs/<job_id>.json`."""
        return execute_generate_job(
            job_id,
            request,
            hf_token=sanitize_hf_token(hf_token) or "",
            volume=models_volume,
        )

    @app.function(
        image=studio_image,
        gpu="L4",
        secrets=[modal.Secret.from_name(SECRET_NAME)],
        volumes={"/models": models_volume},
        scaledown_window=60,
        timeout=900,
    )
    def render_audition(request: dict, hf_token: str = "") -> dict:
        """Serverless 4-lane audition worker on NVIDIA L4 (loads pre-trained Volume adapters, scales to 0 idle)."""
        return render_audition_local_or_gpu(
            request,
            volume=models_volume,
            hf_token=sanitize_hf_token(hf_token) or "",
        )

    @app.function(
        image=studio_image,
        gpu="L4",
        volumes={"/models": models_volume},
        scaledown_window=120,
        timeout=1800,
    )
    def run_eval_suite_job(eval_id: str, request: dict) -> dict:
        """Async L4 worker running the 21-clip 30s ACE-Step 3-sweep eval suite onto `/models/evals/<eval_id>/`."""
        return execute_eval_suite_job(eval_id, request, volume=models_volume)

    @app.function(
        image=gateway_image,
        secrets=[modal.Secret.from_name(SECRET_NAME)],
        volumes={"/models": models_volume},
        scaledown_window=60,
    )
    @modal.asgi_app()
    def api():
        from fastapi import FastAPI, Request as FastAPIRequest
        from fastapi.middleware.cors import CORSMiddleware
        from fastapi.responses import JSONResponse, Response

        globals()["Request"] = FastAPIRequest

        web_app = FastAPI(title="Personal Style Studio Modal Gateway", docs_url=None, redoc_url=None)
        web_app.add_middleware(
            CORSMiddleware,
            allow_origins=allowed_cors_origins(),
            allow_origin_regex=DEFAULT_CORS_ORIGIN_REGEX,
            allow_methods=["GET", "POST", "OPTIONS"],
            allow_headers=["Authorization", "Content-Type"],
            expose_headers=["Content-Disposition"],
            max_age=86400,
        )

        @web_app.exception_handler(Exception)
        async def _unhandled_exception_handler(_req: FastAPIRequest, exc: Exception):
            safe_msg = scrub_secrets(str(exc))
            return JSONResponse({"ok": False, "error": safe_msg, "detail": safe_msg}, status_code=500)

        def _check_auth(req: FastAPIRequest) -> Optional[JSONResponse]:
            ok, status, detail = verify_bearer_passkey(
                req.headers.get("authorization"),
                os.environ.get("STUDIO_PASSKEY"),
            )
            if not ok:
                return JSONResponse({"ok": False, "error": detail}, status_code=status)
            return None

        async def _fresh_status() -> dict:
            await _reload_volume_async(models_volume, 1.5)
            return await asyncio.to_thread(read_pretrain_status)

        @web_app.get("/")
        async def root():
            return {"ok": True, "app": "personal-style-studio", "status": "ready"}

        @web_app.get("/health")
        async def health(req: FastAPIRequest):
            denied = _check_auth(req)
            if denied is not None:
                return denied
            try:
                st = await _fresh_status()
                return {
                    "ok": True,
                    "app": "personal-style-studio",
                    "gpu": "L4",
                    "pretrain": st,
                }
            except Exception as exc:
                return JSONResponse({"ok": False, "error": str(exc), "detail": str(exc)}, status_code=502)

        @web_app.get("/pretrain/status")
        async def pretrain_status(req: FastAPIRequest):
            denied = _check_auth(req)
            if denied is not None:
                return denied
            try:
                return {"ok": True, "pretrain": await _fresh_status()}
            except Exception as exc:
                return JSONResponse({"ok": False, "error": str(exc), "detail": str(exc)}, status_code=502)

        @web_app.post("/pretrain")
        async def pretrain_trigger(req: FastAPIRequest):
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

            force = bool(body.get("force", False))
            slice_id = safe_slug(body.get("slice_id"), default="") if body.get("slice_id") else ""
            req_hf_token = extract_request_hf_token(body)
            try:
                steps_scale = max(0.15, min(2.0, float(body.get("steps_scale", 1.0))))
            except (TypeError, ValueError):
                steps_scale = 1.0

            try:
                current = await _fresh_status()
                age_sec = time.time() - float(current.get("updated_epoch") or 0.0)
                if current.get("state") in ("queued", "running") and age_sec < 240 and not force:
                    return {"ok": True, "already_running": True, "pretrain": current}

                queued = await asyncio.to_thread(
                    lambda: write_pretrain_status(
                        "queued",
                        "queued",
                        "Starting L4 GPU pre-training across all 52 released tracks…",
                        active_profile=slice_id or PROFILE_ORDER[0],
                        started_at=utc_now_iso(),
                        volume=None,
                    )
                )
                await _commit_volume_async(models_volume)
                await _call_modal_aio(
                    run_pretrain_job.spawn,
                    slice_id=slice_id,
                    steps_scale=steps_scale,
                    force=force,
                    hf_token=req_hf_token,
                )
                return {"ok": True, "spawned": True, "pretrain": queued}
            except Exception as exc:
                return JSONResponse({"ok": False, "error": str(exc), "detail": str(exc)}, status_code=502)

        @web_app.get("/generate/status")
        async def generate_status(req: FastAPIRequest):
            denied = _check_auth(req)
            if denied is not None:
                return denied
            job_id = str(req.query_params.get("job_id") or "").strip()
            if not is_valid_job_id(job_id):
                return JSONResponse({"ok": False, "error": "Invalid or missing job_id."}, status_code=400)
            try:
                await _reload_volume_async(models_volume, 0.8)
                job = await asyncio.to_thread(read_generate_job_status, job_id)
                if job is None:
                    return JSONResponse({"ok": False, "error": "Generate job not found or expired."}, status_code=404)
                return job
            except Exception as exc:
                return JSONResponse({"ok": False, "error": str(exc), "detail": str(exc)}, status_code=502)

        @web_app.get("/generate/recent")
        async def generate_recent(req: FastAPIRequest):
            denied = _check_auth(req)
            if denied is not None:
                return denied
            try:
                limit = int(req.query_params.get("limit") or 15)
            except (TypeError, ValueError):
                limit = 15
            try:
                await _reload_volume_async(models_volume, 1.0)
                return await asyncio.to_thread(list_recent_generate_runs, limit)
            except Exception as exc:
                return JSONResponse({"ok": False, "error": str(exc), "detail": str(exc)}, status_code=502)

        @web_app.get("/generate/file")
        async def generate_file(req: FastAPIRequest):
            denied = _check_auth(req)
            if denied is not None:
                return denied
            job_id = str(req.query_params.get("job_id") or "").strip()
            file_name = str(req.query_params.get("file") or "").strip()
            if not is_valid_job_id(job_id) or not RENDER_FILE_RE.match(file_name):
                return JSONResponse({"ok": False, "error": "Invalid job_id or file parameter."}, status_code=400)
            try:
                await _reload_volume_async(models_volume, 1.0)
                found = await asyncio.to_thread(read_render_file_bytes, job_id, file_name)
                if found is None:
                    await _reload_volume_async(models_volume, 0.0)
                    found = await asyncio.to_thread(read_render_file_bytes, job_id, file_name)
                if found is None:
                    return JSONResponse({"ok": False, "error": "Render file not found."}, status_code=404)
                raw_bytes, media_type, safe_name = found
                return Response(
                    content=raw_bytes,
                    media_type=media_type,
                    headers={"Content-Disposition": f'attachment; filename="{safe_name}"'},
                )
            except Exception as exc:
                safe_err = scrub_secrets(str(exc))
                return JSONResponse({"ok": False, "error": safe_err, "detail": safe_err}, status_code=502)

        @web_app.post("/generate/zip")
        async def generate_zip(req: FastAPIRequest):
            denied = _check_auth(req)
            if denied is not None:
                return denied
            try:
                raw = await req.body()
                body = json.loads(raw.decode("utf-8")) if raw else {}
            except Exception:
                return JSONResponse({"ok": False, "error": "Invalid JSON body."}, status_code=400)
            if not isinstance(body, dict):
                return JSONResponse({"ok": False, "error": "JSON object expected."}, status_code=400)
            job_id = str(body.get("job_id") or "").strip()
            if not is_valid_job_id(job_id):
                return JSONResponse({"ok": False, "error": "Invalid job_id parameter."}, status_code=400)
            blind_shuffle = bool(body.get("blind_shuffle", False))
            raw_order = body.get("lane_order")
            lane_order = raw_order if isinstance(raw_order, list) else None
            try:
                await _reload_volume_async(models_volume, 0.0)
                zip_bytes, zip_name, err_msg = await asyncio.to_thread(
                    lambda: build_generate_zip_bytes(
                        job_id,
                        blind_shuffle=blind_shuffle,
                        lane_order=lane_order,
                    )
                )
                if zip_bytes is None:
                    return JSONResponse(
                        {"ok": False, "error": err_msg or "Generate run not found."},
                        status_code=404,
                    )
                return Response(
                    content=zip_bytes,
                    media_type="application/zip",
                    headers={"Content-Disposition": f'attachment; filename="{zip_name}"'},
                )
            except Exception as exc:
                safe_err = scrub_secrets(str(exc))
                return JSONResponse({"ok": False, "error": safe_err, "detail": safe_err}, status_code=502)

        @web_app.post("/")
        @web_app.post("/generate")
        @web_app.post("/generate/async")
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
            req_hf_token = extract_request_hf_token(body)
            want_async = req.url.path.rstrip("/").endswith("/generate/async") or bool(body.get("async_job"))
            try:
                if want_async:
                    job_id = make_generate_job_id()

                    def _init_job() -> dict:
                        cleanup_old_generate_jobs()
                        first_lid = (clean.get("enabled_lanes") or [LANE_DEFS[0]["lane_id"]])[0]
                        return write_generate_job_status(
                            job_id,
                            status="queued",
                            stage="Waking L4 GPU…",
                            clean_req=clean,
                            lanes=[],
                            active_lane_id=first_lid,
                            volume=None,
                        )

                    queued_job = await asyncio.to_thread(_init_job)
                    await _commit_volume_async(models_volume)
                    await _call_modal_aio(
                        run_generate_job.spawn,
                        job_id=job_id,
                        request=clean,
                        hf_token=req_hf_token,
                    )
                    return queued_job

                result = await _call_modal_aio(render_audition.remote, clean, hf_token=req_hf_token)
                return result
            except Exception as exc:
                return JSONResponse({"ok": False, "error": str(exc), "detail": str(exc)}, status_code=502)

        @web_app.post("/eval/run")
        async def eval_run(req: FastAPIRequest):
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
            clean_eval = sanitize_eval_request(body)
            force_new = bool(body.get("force", False))
            try:
                await _reload_volume_async(models_volume, 0.8)
                if not force_new:
                    recent_info = await asyncio.to_thread(list_recent_eval_runs, 5)
                    active_id = recent_info.get("active_eval_id")
                    if active_id:
                        active_st = await asyncio.to_thread(read_eval_status, active_id)
                        if active_st and (time.time() - float(active_st.get("updated_epoch") or 0.0)) < 240:
                            active_st = dict(active_st)
                            active_st["already_running"] = True
                            return active_st

                eval_id = make_eval_id()
                queued_eval = await asyncio.to_thread(init_eval_suite_bundle, eval_id, clean_eval)
                await _commit_volume_async(models_volume)
                await _call_modal_aio(run_eval_suite_job.spawn, eval_id=eval_id, request=clean_eval)
                return queued_eval
            except Exception as exc:
                return JSONResponse({"ok": False, "error": str(exc), "detail": str(exc)}, status_code=502)

        @web_app.get("/eval/status")
        @web_app.get("/eval/status/{eval_id_path}")
        async def eval_status(req: FastAPIRequest, eval_id_path: str = ""):
            denied = _check_auth(req)
            if denied is not None:
                return denied
            eval_id = str(eval_id_path or req.query_params.get("eval_id") or "").strip()
            if not is_valid_eval_id(eval_id):
                return JSONResponse({"ok": False, "error": "Invalid or missing eval_id."}, status_code=400)
            try:
                await _reload_volume_async(models_volume, 0.8)
                ev = await asyncio.to_thread(read_eval_status, eval_id)
                if ev is None:
                    return JSONResponse({"ok": False, "error": "Eval suite not found."}, status_code=404)
                return ev
            except Exception as exc:
                return JSONResponse({"ok": False, "error": str(exc), "detail": str(exc)}, status_code=502)

        @web_app.get("/eval/recent")
        async def eval_recent(req: FastAPIRequest):
            denied = _check_auth(req)
            if denied is not None:
                return denied
            try:
                limit = int(req.query_params.get("limit") or 12)
            except (TypeError, ValueError):
                limit = 12
            try:
                await _reload_volume_async(models_volume, 1.0)
                return await asyncio.to_thread(list_recent_eval_runs, limit)
            except Exception as exc:
                return JSONResponse({"ok": False, "error": str(exc), "detail": str(exc)}, status_code=502)

        @web_app.get("/eval/file")
        async def eval_file(req: FastAPIRequest):
            denied = _check_auth(req)
            if denied is not None:
                return denied
            eval_id = str(req.query_params.get("eval_id") or "").strip()
            file_name = str(req.query_params.get("file") or "").strip()
            if not is_valid_eval_id(eval_id) or not RENDER_FILE_RE.match(file_name):
                return JSONResponse({"ok": False, "error": "Invalid eval_id or file parameter."}, status_code=400)
            try:
                await _reload_volume_async(models_volume, 1.0)
                found = await asyncio.to_thread(read_eval_file_bytes, eval_id, file_name)
                if found is None:
                    await _reload_volume_async(models_volume, 0.0)
                    found = await asyncio.to_thread(read_eval_file_bytes, eval_id, file_name)
                if found is None:
                    return JSONResponse({"ok": False, "error": "Eval audio file not found."}, status_code=404)
                raw_bytes, media_type, safe_name = found
                return Response(
                    content=raw_bytes,
                    media_type=media_type,
                    headers={"Content-Disposition": f'attachment; filename="{safe_name}"'},
                )
            except Exception as exc:
                safe_err = scrub_secrets(str(exc))
                return JSONResponse({"ok": False, "error": safe_err, "detail": safe_err}, status_code=502)

        @web_app.post("/eval/zip")
        async def eval_zip(req: FastAPIRequest):
            denied = _check_auth(req)
            if denied is not None:
                return denied
            try:
                raw = await req.body()
                body = json.loads(raw.decode("utf-8")) if raw else {}
            except Exception:
                return JSONResponse({"ok": False, "error": "Invalid JSON body."}, status_code=400)
            if not isinstance(body, dict):
                return JSONResponse({"ok": False, "error": "JSON object expected."}, status_code=400)
            eval_id = str(body.get("eval_id") or "").strip()
            if not is_valid_eval_id(eval_id):
                return JSONResponse({"ok": False, "error": "Invalid eval_id parameter."}, status_code=400)
            wanted_ids = body.get("row_ids")
            wanted_set = {str(x) for x in wanted_ids} if isinstance(wanted_ids, list) and wanted_ids else None
            starred_raw = body.get("starred_ids")
            starred_set = {str(x) for x in starred_raw} if isinstance(starred_raw, list) else set()
            filter_view = str(body.get("filter_view") or "all").strip()[:32]

            def _build_zip() -> Tuple[Optional[bytes], str]:
                import zipfile

                st = read_eval_status(eval_id)
                if st is None:
                    return None, "Eval run not found."
                rows = [
                    r for r in (st.get("rows") or [])
                    if r.get("status") == "ready"
                    and r.get("file_name")
                    and (wanted_set is None or r.get("row_id") in wanted_set)
                ]
                audio_entries: List[Tuple[str, bytes, dict]] = []
                for r in rows:
                    fname = str(r.get("file_name") or "")
                    if not RENDER_FILE_RE.match(fname):
                        continue
                    found = read_eval_file_bytes(eval_id, fname)
                    if found is not None:
                        audio_entries.append((found[2], found[0], r))
                if not audio_entries:
                    return None, "No ready eval audio clips found to export."

                exported_rows = [item[2] for item in audio_entries]
                buf = io.BytesIO()
                with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_STORED) as zf:
                    manifest_doc = {
                        "eval_id": eval_id,
                        "filter_view": filter_view,
                        "exported_count": len(audio_entries),
                        "rows": [
                            {
                                **{k: v for k, v in r.items() if k != "audio_url"},
                                "starred": str(r.get("row_id") or "") in starred_set,
                            }
                            for r in exported_rows
                        ],
                    }
                    summary_doc = {
                        "eval_id": eval_id,
                        "filter_view": filter_view,
                        "exported_clips": len(audio_entries),
                        "rows": [
                            {
                                "row_index": r.get("row_index"),
                                "sweep": r.get("sweep_label"),
                                "style": r.get("style_label"),
                                "reference": r.get("ref_label"),
                                "prompt": r.get("prompt"),
                                "bpm": r.get("bpm"),
                                "starred": str(r.get("row_id") or "") in starred_set,
                            }
                            for r in exported_rows
                        ],
                    }
                    zf.writestr("eval_manifest.json", json.dumps(manifest_doc, indent=2) + "\n")
                    zf.writestr("eval_summary.json", json.dumps(summary_doc, indent=2) + "\n")
                    for arc_name, raw_bytes, _ in audio_entries:
                        zf.writestr(arc_name, raw_bytes)
                return buf.getvalue(), ""

            try:
                await _reload_volume_async(models_volume, 0.0)
                zip_bytes, err_msg = await asyncio.to_thread(_build_zip)
                if zip_bytes is None:
                    return JSONResponse({"ok": False, "error": err_msg or "Eval run not found."}, status_code=404)
                return Response(
                    content=zip_bytes,
                    media_type="application/zip",
                    headers={"Content-Disposition": f'attachment; filename="style_studio_eval_{eval_id}.zip"'},
                )
            except Exception as exc:
                safe_err = scrub_secrets(str(exc))
                return JSONResponse({"ok": False, "error": safe_err, "detail": safe_err}, status_code=502)

        return web_app

    @app.local_entrypoint()
    def pretrain_all(
        tracks_dir: str = "",
        slice_id: str = "",
        steps_scale: float = 1.0,
        force: bool = False,
        hf_token: str = "",
    ) -> None:
        """CLI entrypoint (`modal run backends/modal_worker.py::pretrain_all`):
        1. Optionally uploads local lossless masters from `--tracks-dir` (MacBook Dropbox) onto the Modal Volume.
        2. Automatically pulls any remaining tracks from `BillTribble/music-map` public GitHub Releases inside Modal.
        3. Extracts CLAP style banks + trains ACE-Step, MusicGen & optional Stable Audio DiT LoRAs across all 6 profiles.
        """
        manifest = load_manifest()
        catalog = catalog_training_tracks(manifest)
        if tracks_dir:
            local_root = Path(tracks_dir).expanduser().resolve()
            if not local_root.exists():
                raise SystemExit(f"--tracks-dir does not exist: {local_root}")
            matched = match_local_audio_files(local_root, catalog)
            print(f"Matched {len(matched)}/{len(catalog)} local master audio files in {local_root}:")
            for idx, (tid, path) in enumerate(sorted(matched.items()), start=1):
                print(f"  [{idx}/{len(matched)}] Uploading {tid} <- {path.name} …")
                upload_local_track.remote(tid, path.suffix.lower(), path.read_bytes())

        effective_cli_hf = resolve_effective_hf_token(hf_token) or ""
        print("Running L4 GPU pre-training job on Modal Volume 'personal-style-studio-models'…")
        summary = run_pretrain_job.remote(
            slice_id=slice_id,
            steps_scale=steps_scale,
            force=force,
            hf_token=effective_cli_hf,
        )
        print(json.dumps(summary["status"], indent=2))

    @app.local_entrypoint()
    def check() -> None:
        info = load_summary()
        print(
            f"Modal app '{info['app_name']}' ready "
            f"({info['training_tracks']} tracks, {info['adapters_queued']} adapters, Volume={info['volume_name']}, GPU={info['gpu']})."
        )


def main() -> None:
    ap = argparse.ArgumentParser(description="Modal serverless L4 GPU backend & pre-training check (dry-run by default)")
    ap.add_argument("--dry-run", action="store_true", default=True)
    args = ap.parse_args()

    info = load_summary()
    print(f"Modal app      : {info['app_name']} (GPU: {info['gpu']}, 0 idle replicas)")
    print(f"Models volume  : {info['volume_name']} (52 public Music Map tracks + optional local lossless masters)")
    print(f"Auth secret    : {info['secret_name']} (Authorization: Bearer <STUDIO_PASSKEY>)")
    print(f"CORS origins   : {', '.join(allowed_cors_origins()[:2])}")
    print(f"Adapters ready : {info['adapters_queued']} (~{info['est_train_min_l4']} min L4 budget)")
    print(f"Engines        : {', '.join(info['lanes'])}")
    if args.dry_run:
        print("Status         : Dry-run OK (0 cloud spend).")


if __name__ == "__main__":
    main()


