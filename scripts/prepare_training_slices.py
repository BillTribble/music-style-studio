#!/usr/bin/env python3
"""Emit 10-adapter LoRA training configs for Modal serverless L4 GPU.

Defaults to `--dry-run` (zero cloud spend).
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

STUDIO_DIR = Path(__file__).resolve().parent.parent
MANIFEST_PATH = STUDIO_DIR / "manifests" / "studio_manifest.json"
CONFIG_OUT_DIR = STUDIO_DIR / "manifests" / "adapter_configs"


def emit_adapter_configs(manifest: dict, out_dir: Path) -> list[Path]:
    out_dir.mkdir(parents=True, exist_ok=True)
    slices_by_id = {s["id"]: s for s in manifest["lora_slices"]}
    written: list[Path] = []

    for ad in manifest["adapters"]:
        sl = slices_by_id[ad["slice_id"]]
        rec = sl["training_recipe"]
        cfg = {
            "adapter_id": ad["adapter_id"],
            "engine": ad["engine"],
            "engine_label": ad["engine_label"],
            "slice_id": sl["id"],
            "slice_name": sl["name"],
            "track_count": sl["track_count"],
            "duration_sec": sl["duration_sec"],
            "duration_label": sl["duration_label"],
            "lossless_summary": sl["lossless_summary"],
            "track_ids": sl["track_ids"],
            "sample_rate_hz": ad["sample_rate_hz"],
            "window_sec": rec["window_sec"],
            "lora": {
                "type": "lokr" if ad["engine"] == "ace_step_1_5" else "lora",
                "rank_dim": rec["rank_dim"],
                "alpha": rec["alpha"],
                "learning_rate": rec["lr"],
                "max_steps": ad["steps"],
                "random_crop": True,
                "section_aware_captions": sl["id"] == "flowing_wave_27",
            },
            "supported_targets": ["modal"],
        }
        p = out_dir / f"{ad['adapter_id']}.json"
        p.write_text(json.dumps(cfg, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        written.append(p)
    return written


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", type=Path, default=MANIFEST_PATH)
    ap.add_argument("--target", choices=["modal"], default="modal")
    ap.add_argument("--dry-run", action="store_true", default=True)
    args = ap.parse_args()

    manifest = json.loads(args.manifest.read_text(encoding="utf-8"))
    written = emit_adapter_configs(manifest, CONFIG_OUT_DIR)
    total_min = sum(a["est_train_min_l4"] for a in manifest["adapters"])
    print(f"Generated {len(written)} adapter training configs in {CONFIG_OUT_DIR}")
    print(f"Estimated total GPU time across all 10 adapters on Modal 1x L4 (24 GB): ~{total_min} min (zero cloud spend in dry-run).")


if __name__ == "__main__":
    main()
