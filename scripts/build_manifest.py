#!/usr/bin/env python3
"""Build canonical dataset, finished-release picker & 10-adapter LoRA manifest.

Reads ~/music-map/js/data.js and ~/music-map/scripts/release_catalog.py (without
mutating either) and writes manifests/studio_manifest.json:
  1. Clean Track Picker restricted strictly to finished/released albums & EPs
     (ignoring recent WIPs, sketches, demos, and AI experiments).
  2. Locked 5 LoRA training slices using lossless `Flowing wave 27.flac` (35m 24s).
  3. All 10 hot-swappable adapters (5 slices x ACE-Step 1.5 + 5 x Stable Audio Open 1.0).
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
from pathlib import Path

STUDIO_DIR = Path(__file__).resolve().parent.parent
DEFAULT_MUSIC_MAP = Path(os.environ.get("MUSIC_MAP_DIR", Path.home() / "music-map"))
DEFAULT_OUT = STUDIO_DIR / "manifests" / "studio_manifest.json"

FLOWING_WAVE_27_MASTER = {
    "id": "flowing_wave_27",
    "music_map_id": "ecstatic_wave_1",
    "title": "Flowing Wave 27 (Pure-Human Lossless Set)",
    "album": "Ecstatic Wave (Core Master)",
    "era": "ecstatic_wave",
    "year": 2026,
    "rendered_at": "2026-11-16",
    "duration_sec": 2123.70,
    "format": "FLAC 44.1 kHz / 16-bit stereo",
    "size_mb": 216.0,
    "has_lossless": True,
}

EXTRA_CORE_SINGLES = {
    "sketches_2026_1": {
        "album": "2026 Core Singles",
        "format": "FLAC lossless",
    },
    "ecstatic_wave_4": {
        "album": "Ecstatic Wave (Core Master)",
        "format": "FLAC lossless",
    },
}

RELEASE_ALBUM_META = {
    "lucid_crystal": {
        "album": "Lucid Crystal Temple",
        "release_date": "2026-02-06",
        "release_year": 2026,
        "group": "recent_released",
        "default_enabled": True,
        "platforms": ["Bandcamp", "Spotify", "Apple Music", "YouTube"],
    },
    "spirit_guides": {
        "album": "Spirit Guides",
        "release_date": "2025-10-27",
        "release_year": 2025,
        "group": "recent_released",
        "default_enabled": True,
        "platforms": ["Bandcamp", "Spotify", "Apple Music", "YouTube"],
    },
    "le_garage": {
        "album": "Le Garage Hermétique",
        "release_date": "2023-05-23",
        "release_year": 2023,
        "group": "recent_released",
        "default_enabled": True,
        "platforms": ["Bandcamp", "Spotify", "Apple Music", "YouTube"],
    },
    "psychedailies": {
        "album": "Psychedailies",
        "release_date": "2021-01-21",
        "release_year": 2021,
        "group": "catalog_released",
        "default_enabled": True,
        "platforms": ["Actual Vibes", "YouTube", "SoundCloud"],
    },
    "nihon_forever": {
        "album": "Nihon Forever",
        "release_date": "2018-09-20",
        "release_year": 2018,
        "group": "catalog_released",
        "default_enabled": False,
        "platforms": ["Bandcamp", "Apple Music", "DistroKid"],
    },
}


def fmt_mmss(sec: float) -> str:
    total = int(round(sec))
    m, s = divmod(total, 60)
    return f"{m}:{s:02d}"


def load_music_map(music_map_dir: Path) -> tuple[dict, object]:
    data_js = (music_map_dir / "js" / "data.js").read_text(encoding="utf-8")
    payload = json.loads(data_js[data_js.index("{") : data_js.rfind("}") + 1])

    rc_path = music_map_dir / "scripts" / "release_catalog.py"
    spec = importlib.util.spec_from_file_location("release_catalog", rc_path)
    rc_mod = importlib.util.module_from_spec(spec)
    assert spec and spec.loader
    spec.loader.exec_module(rc_mod)
    return payload, rc_mod


def serialize_track(t: dict, rc_mod: object, album_override: str | None = None, group_override: str | None = None) -> dict:
    era = t["era"]
    meta = RELEASE_ALBUM_META.get(era, {})
    rel_match = rc_mod.match_released_track(t["title"], era=era) if hasattr(rc_mod, "match_released_track") else None
    stream_url = (
        t.get("stream_url")
        or f"https://github.com/BillTribble/music-map/releases/download/audio-streams-v1/{t['id']}.m4a"
    )
    tags = []
    for k in ("discogs_styles", "mood_tags", "instrument_tags"):
        for item in t.get(k) or []:
            if item not in tags:
                tags.append(item)
    return {
        "id": t["id"],
        "title": t["title"],
        "album": album_override or meta.get("album") or era,
        "era": era,
        "recorded_year": t.get("year"),
        "release_year": meta.get("release_year", t.get("year")),
        "release_date": meta.get("release_date"),
        "group": group_override or meta.get("group", "extra"),
        "default_in_picker": bool(meta.get("default_enabled", False)) if group_override is None else False,
        "released": bool(t.get("released") or era in RELEASE_ALBUM_META),
        "track_num": rel_match["track_num"] if rel_match else t.get("slot", 99),
        "duration_sec": round(float(t.get("full_duration_sec") or 0.0), 2),
        "duration_label": fmt_mmss(float(t.get("full_duration_sec") or 0.0)),
        "bpm": round(float(t.get("effective_bpm") or t.get("bpm") or 120.0), 1),
        "key_label": t.get("key_label") or "",
        "key_camelot": t.get("key_camelot") or "",
        "cluster_label": t.get("cluster_label") or "",
        "harmony_tag": t.get("harmony_tag") or "",
        "rhythm_tag": t.get("rhythm_tag") or "",
        "style_tags": tags[:8],
        "has_lossless": bool(t.get("has_lossless")),
        "preview_start_sec": round(float(t.get("preview_start_sec") or 0.0), 2),
        "preview_dur_sec": round(float(t.get("preview_dur_sec") or 20.0), 2),
        "preview_url": t.get("preview_release_url") or t.get("preview_url") or "",
        "stream_url": stream_url,
        "peaks": (t.get("peaks") or [])[:96],
    }


def build_manifest(music_map_dir: Path) -> dict:
    payload, rc_mod = load_music_map(music_map_dir)
    tracks = [t for t in payload["tracks"] if not t.get("is_ai")]
    by_id = {t["id"]: t for t in tracks}
    by_era: dict[str, list[dict]] = {}
    for t in tracks:
        by_era.setdefault(t["era"], []).append(t)

    # 1. Clean Finished / Released Track Picker
    picker_albums = []
    picker_tracks = []
    era_order = ["lucid_crystal", "spirit_guides", "le_garage", "psychedailies", "nihon_forever"]
    for era in era_order:
        meta = RELEASE_ALBUM_META[era]
        era_tracks = [serialize_track(t, rc_mod) for t in by_era.get(era, [])]
        era_tracks.sort(key=lambda x: (x["track_num"], x["id"]))
        dur_sec = sum(x["duration_sec"] for x in era_tracks)
        picker_albums.append({
            "id": era,
            "album": meta["album"],
            "release_date": meta["release_date"],
            "release_year": meta["release_year"],
            "group": meta["group"],
            "default_enabled": meta["default_enabled"],
            "platforms": meta["platforms"],
            "track_count": len(era_tracks),
            "duration_sec": round(dur_sec, 2),
            "duration_label": fmt_mmss(dur_sec),
        })
        picker_tracks.extend(era_tracks)

    # 2. Locked 5 LoRA Slices (with Flowing wave 27.flac = 2123.70s lossless)
    sg_tracks = sorted(by_era["spirit_guides"], key=lambda x: x["id"])
    lc_tracks = sorted(by_era["lucid_crystal"], key=lambda x: x["id"])
    lg_tracks = sorted(by_era["le_garage"], key=lambda x: x["id"])
    ps_tracks = sorted(by_era["psychedailies"], key=lambda x: x["id"])
    arcadian = by_id["sketches_2026_1"]
    great_spirit = by_id["ecstatic_wave_4"]

    fw27_dur = FLOWING_WAVE_27_MASTER["duration_sec"]
    sg_dur = sum(float(t["full_duration_sec"]) for t in sg_tracks)
    lc_dur = sum(float(t["full_duration_sec"]) for t in lc_tracks)
    lg_dur = sum(float(t["full_duration_sec"]) for t in lg_tracks)
    ps_dur = sum(float(t["full_duration_sec"]) for t in ps_tracks)
    core_dur = fw27_dur + sg_dur + lc_dur + float(arcadian["full_duration_sec"]) + float(great_spirit["full_duration_sec"])

    lora_slices = [
        {
            "id": "psychedailies",
            "name": "Psychedailies",
            "short_name": "Psychedailies",
            "subtitle": "31-piece daily collaborative breakbeat & psychedelic series",
            "track_count": len(ps_tracks),
            "duration_sec": round(ps_dur, 2),
            "duration_label": fmt_mmss(ps_dur),
            "lossless_summary": "29 / 31 lossless (.flac / .wav), 2 / 31 320k .mp3",
            "track_ids": [t["id"] for t in ps_tracks],
            "training_recipe": {
                "window_sec": 20,
                "rank_dim": 32,
                "alpha": 32,
                "steps_ace_step": 350,
                "steps_stable_audio": 500,
                "lr": 1e-4,
                "notes": "Chopped breaks, kinetic basslines, vintage cinema textures, and fast rhythmic energy.",
            },
        },
        {
            "id": "flowing_wave_27",
            "name": "Flowing Wave 27",
            "short_name": "Flowing Wave 27",
            "subtitle": "Pure-human Nov 16 lossless FLAC live set (35m 24s)",
            "track_count": 1,
            "duration_sec": round(fw27_dur, 2),
            "duration_label": fmt_mmss(fw27_dur),
            "lossless_summary": "1 / 1 lossless (.flac, 44.1 kHz / 16-bit)",
            "track_ids": ["flowing_wave_27"],
            "training_recipe": {
                "window_sec": 24,
                "rank_dim": 12,
                "alpha": 12,
                "steps_ace_step": 220,
                "steps_stable_audio": 300,
                "lr": 8e-5,
                "notes": "Lower rank (dim=12) + early-stopping + section-specific captions across the 35m 24s arc so it learns synth/drum/reverb timbre without memorising one chord loop.",
            },
        },
        {
            "id": "spirit_guides",
            "name": "Spirit Guides",
            "short_name": "Spirit Guides",
            "subtitle": "2025 ambient electronic album (-15 LUFS WAV masters)",
            "track_count": len(sg_tracks),
            "duration_sec": round(sg_dur, 2),
            "duration_label": fmt_mmss(sg_dur),
            "lossless_summary": "6 / 6 lossless (.wav)",
            "track_ids": [t["id"] for t in sg_tracks],
            "training_recipe": {
                "window_sec": 25,
                "rank_dim": 32,
                "alpha": 32,
                "steps_ace_step": 350,
                "steps_stable_audio": 500,
                "lr": 1e-4,
                "notes": "Hypnotic nocturnal pads, field recordings from Japan/Europe, and intimate vocal/reverb space.",
            },
        },
        {
            "id": "latest_core_mix",
            "name": "Latest Core Mix",
            "short_name": "Core Mix",
            "subtitle": "Flowing Wave 27 + Spirit Guides + Lucid Crystal Temple + Arcadian Sunrise + Great Spirit",
            "track_count": 1 + len(sg_tracks) + len(lc_tracks) + 2,
            "duration_sec": round(core_dur, 2),
            "duration_label": fmt_mmss(core_dur),
            "lossless_summary": "13 / 13 lossless (.flac / .wav)",
            "track_ids": (
                ["flowing_wave_27"]
                + [t["id"] for t in sg_tracks]
                + [t["id"] for t in lc_tracks]
                + ["sketches_2026_1", "ecstatic_wave_4"]
            ),
            "training_recipe": {
                "window_sec": 25,
                "rank_dim": 32,
                "alpha": 32,
                "steps_ace_step": 450,
                "steps_stable_audio": 600,
                "lr": 1e-4,
                "notes": "Balanced broad palette across meditative ecstatic dance, ambient vocals, and microtonal crystal bell/pad timbres.",
            },
        },
        {
            "id": "le_garage_hermetique",
            "name": "Le Garage Hermétique",
            "short_name": "Le Garage",
            "subtitle": "2023 Moebius tribute album (5/7-limit Just Intonation FLAC masters)",
            "track_count": len(lg_tracks),
            "duration_sec": round(lg_dur, 2),
            "duration_label": fmt_mmss(lg_dur),
            "lossless_summary": "8 / 8 lossless (.flac)",
            "track_ids": [t["id"] for t in lg_tracks],
            "training_recipe": {
                "window_sec": 25,
                "rank_dim": 32,
                "alpha": 32,
                "steps_ace_step": 350,
                "steps_stable_audio": 500,
                "lr": 1e-4,
                "notes": "5/7-limit Just Intonation bells, crystalline FM/modelling voices, and dub-hypnotic pulse.",
            },
        },
    ]

    # 3. All 10 Hot-Swappable Adapters (5 x ACE-Step 1.5 + 5 x Stable Audio Open 1.0)
    adapters = []
    for sl in lora_slices:
        rec = sl["training_recipe"]
        adapters.append({
            "adapter_id": f"acestep15_{sl['id']}",
            "slice_id": sl["id"],
            "slice_name": sl["name"],
            "engine": "ace_step_1_5",
            "engine_label": "ACE-Step 1.5 (SFT)",
            "format": "Side-Step LoKr (.safetensors)",
            "rank_dim": rec["rank_dim"],
            "steps": rec["steps_ace_step"],
            "sample_rate_hz": 48000,
            "est_size_mb": 48 if rec["rank_dim"] <= 16 else 96,
            "est_train_min_l4": 6 if rec["rank_dim"] <= 16 else 9,
            "status": "ready_to_train",
        })
        adapters.append({
            "adapter_id": f"sao10_{sl['id']}",
            "slice_id": sl["id"],
            "slice_name": sl["name"],
            "engine": "stable_audio_open_1_0",
            "engine_label": "Stable Audio Open 1.0",
            "format": "DiT LoRA (.safetensors)",
            "rank_dim": rec["rank_dim"],
            "steps": rec["steps_stable_audio"],
            "sample_rate_hz": 44100,
            "est_size_mb": 64 if rec["rank_dim"] <= 16 else 128,
            "est_train_min_l4": 5 if rec["rank_dim"] <= 16 else 8,
            "status": "ready_to_train",
        })

    default_enabled_count = sum(1 for t in picker_tracks if t["default_in_picker"])
    prompt_presets = [
        {
            "id": "psychedailies_breaks",
            "label": "Psychedailies breakbeat",
            "slice_id": "psychedailies",
            "bpm": 128,
            "prompt": "Chopped dusty breakbeats, kinetic rubbery bassline, vintage 60s cinema dialogue textures, psychedelic tape delay throws",
        },
        {
            "id": "psychedailies_acid_dub",
            "label": "Cinema dub",
            "slice_id": "psychedailies",
            "bpm": 116,
            "prompt": "Trippy hypnotic dub bass, liquid analogue filter sweeps, crisp syncopated percussion, colourful kaleidoscopic synth arps",
        },
        {
            "id": "flowing_wave_arc",
            "label": "Flowing Wave arc",
            "slice_id": "flowing_wave_27",
            "bpm": 118,
            "prompt": "Warm ecstatic dance pulse, rolling sub-bass groove, organic hand percussion, evolving analog pad lift and lush hall tail",
        },
        {
            "id": "spirit_guides_pad",
            "label": "Spirit Guides",
            "slice_id": "spirit_guides",
            "bpm": 92,
            "prompt": "Hypnotic nocturnal ambient pads, subtle rain and forest field texture, warm sub-harmonic drone, spacious vocal shimmer",
        },
        {
            "id": "crystal_temple_bells",
            "label": "Crystal bells",
            "slice_id": "latest_core_mix",
            "bpm": 108,
            "prompt": "Shimmering microtonal crystal bell harmonics, warm sub-bass foundation, gentle ceremonial pulse, wide sanctuary reverb",
        },
        {
            "id": "le_garage_ji",
            "label": "Le Garage dub",
            "slice_id": "le_garage_hermetique",
            "bpm": 112,
            "prompt": "5/7-limit Just Intonation FM bells, dub-hypnotic bass pulse, crystalline Moebius sci-fi synth voices, spring echo",
        },
    ]
    gpu_backends = [
        {
            "id": "modal",
            "label": "Modal",
            "runner": "backends/modal_worker.py",
        },
    ]
    return {
        "schema_version": "1.2",
        "active_gpu_backend": "modal",
        "excluded_summary": {
            "total_music_map_tracks": len(payload["tracks"]),
            "ai_sketches_excluded": sum(1 for t in payload["tracks"] if t.get("is_ai")),
            "unreleased_wips_and_archive_excluded_from_default_picker": len(payload["tracks"]) - default_enabled_count,
            "default_released_tracks": default_enabled_count,
            "default_recent_released_tracks": default_enabled_count,
            "total_catalog_released_tracks": len(picker_tracks),
        },
        "flowing_wave_27_master": FLOWING_WAVE_27_MASTER,
        "extra_core_singles": EXTRA_CORE_SINGLES,
        "picker_albums": picker_albums,
        "picker_tracks": picker_tracks,
        "prompt_presets": prompt_presets,
        "gpu_backends": gpu_backends,
        "lora_slices": lora_slices,
        "adapters": adapters,
        "lanes": [
            {
                "lane_id": "lane_1_acestep_lora",
                "title": "ACE-Step 1.5",
                "role": "Full track · Personal LoRA",
                "base_role": "Full track · Base weights",
                "supports_prompt_only": True,
                "supports_reference_audio": True,
                "max_duration_sec": 600,
                "license": "MIT",
            },
            {
                "lane_id": "lane_2_stable_audio_lora",
                "title": "Stable Audio Open",
                "role": "Synth & stems · Personal LoRA",
                "base_role": "Synth & stems · Base weights",
                "supports_prompt_only": True,
                "supports_reference_audio": True,
                "max_duration_sec": 47,
                "license": "Stability Community",
            },
            {
                "lane_id": "lane_3_zero_shot_dual",
                "title": "HeartMuLa",
                "role": "Zero-shot style match",
                "base_role": "Zero-shot style match",
                "supports_prompt_only": True,
                "supports_reference_audio": True,
                "max_duration_sec": 240,
                "license": "Apache 2.0 / MIT",
            },
            {
                "lane_id": "lane_4_musicgen_style",
                "title": "MusicGen-Style",
                "role": "30s stem sketch",
                "base_role": "30s stem sketch",
                "supports_prompt_only": True,
                "supports_reference_audio": True,
                "max_duration_sec": 30,
                "license": "CC-BY-NC 4.0",
            },
        ],
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--music-map-dir", type=Path, default=DEFAULT_MUSIC_MAP)
    ap.add_argument("--out", type=Path, default=DEFAULT_OUT)
    args = ap.parse_args()

    manifest = build_manifest(args.music_map_dir)
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    print(f"Wrote {args.out}")
    print(f"  Default enabled released tracks (incl. Psychedailies): {manifest['excluded_summary']['default_released_tracks']}")
    print(f"  All finished/released catalog tracks (+ optional Nihon Forever): {manifest['excluded_summary']['total_catalog_released_tracks']}")
    print(f"  LoRA slices: {len(manifest['lora_slices'])} | Total adapters: {len(manifest['adapters'])}")
    for s in manifest["lora_slices"]:
        print(f"    - {s['name']:24s}: {s['track_count']:2d} tracks | {s['duration_label']:>7s} | {s['lossless_summary']}")


if __name__ == "__main__":
    main()
