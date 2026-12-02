#!/usr/bin/env python3
"""Unit & FastAPI ASGI tests for async Modal generation, progressive lane polling, and render persistence."""

import asyncio
import base64
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import types
import wave

REPO_ROOT = Path(__file__).resolve().parent.parent


def build_strict_async_fake_modal():
    """Fake `modal` SDK that tracks `.aio` vs sync calls and fails if sync is called on a running event loop."""
    fake = types.ModuleType("modal")
    fake.pip_packages = []

    def _assert_not_in_event_loop(label: str) -> None:
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return
        raise AssertionError(f"AsyncUsageWarning simulation: sync {label}() called inside running event loop!")

    class DualMethod:
        def __init__(self, label: str, impl):
            self.label = label
            self._impl = impl
            self.sync_calls = 0
            self.aio_calls = 0

        def __call__(self, *args, **kwargs):
            _assert_not_in_event_loop(self.label)
            self.sync_calls += 1
            return self._impl(*args, **kwargs)

        async def aio(self, *args, **kwargs):
            self.aio_calls += 1
            return self._impl(*args, **kwargs)

    class FakeImage:
        def __init__(self):
            self.pip_packages = []

        @classmethod
        def debian_slim(cls, **kwargs):
            return cls()

        def apt_install(self, *args, **kwargs):
            return self

        def pip_install(self, *args, **kwargs):
            self.pip_packages.extend(args)
            fake.pip_packages.extend(args)
            return self

        def add_local_file(self, *args, **kwargs):
            return self

    class FakeVolume:
        def __init__(self):
            self.fail_reload = False
            self.commit = DualMethod("volume.commit", self._commit_impl)
            self.reload = DualMethod("volume.reload", self._reload_impl)

        def _commit_impl(self):
            return None

        def _reload_impl(self):
            if self.fail_reload:
                raise RuntimeError("Simulated transient volume reload lock")
            return None

        @classmethod
        def from_name(cls, name, create_if_missing=False):
            return cls()

    class FakeSecret:
        @staticmethod
        def from_name(name):
            return name

    class RemoteFunctionWrapper:
        def __init__(self, fn, fn_kwargs=None):
            self._fn = fn
            self._fn_kwargs = dict(fn_kwargs or {})
            self.spawn_records = []
            self.raise_exc = None

            def _remote_impl(*a, **kw):
                if self.raise_exc is not None:
                    raise self.raise_exc
                return fn(*a, **kw)

            def _spawn_impl(*a, **kw):
                self.spawn_records.append((a, kw))
                return {"call_id": f"fc-{len(self.spawn_records)}"}

            self.remote = DualMethod(f"{fn.__name__}.remote", _remote_impl)
            self.spawn = DualMethod(f"{fn.__name__}.spawn", _spawn_impl)

        def __call__(self, *a, **kw):
            return self._fn(*a, **kw)

    class FakeApp:
        def __init__(self, name):
            self.name = name

        def function(self, **kwargs):
            def deco(fn):
                if getattr(fn, "_is_asgi", False):
                    return fn
                return RemoteFunctionWrapper(fn, kwargs)

            return deco

        def local_entrypoint(self):
            def deco(fn):
                return fn

            return deco

    def asgi_app():
        def deco(fn):
            fn._is_asgi = True
            return fn

        return deco

    fake.Image = FakeImage
    fake.Volume = FakeVolume
    fake.Secret = FakeSecret
    fake.App = FakeApp
    fake.asgi_app = asgi_app
    return fake


def main() -> None:
    from fastapi.testclient import TestClient

    with tempfile.TemporaryDirectory() as td:
        os.environ["STUDIO_MODELS_DIR"] = td
        os.environ["STUDIO_PASSKEY"] = "test-passkey-1174"
        os.environ["STUDIO_SYNTH_FALLBACK"] = "1"
        sys.modules["modal"] = build_strict_async_fake_modal()

        spec = importlib.util.spec_from_file_location("modal_worker", REPO_ROOT / "backends" / "modal_worker.py")
        assert spec and spec.loader
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)

        # 1. Verify studio_image package pins remain untouched for instant cached Modal deploy
        fake_modal = sys.modules["modal"]
        for pkg in (
            "torch==2.6.0",
            "torchaudio==2.6.0",
            "torchvision==0.21.0",
            "diffusers==0.33.1",
            "huggingface_hub>=0.27.0,<1.0.0",
            "git+https://github.com/ace-step/ACE-Step.git@1bee4c9f5b43e30995f8d4d33b3919197ce1bd68",
            "peft==0.15.2",
            "torchsde",
        ):
            assert pkg in fake_modal.pip_packages, f"Missing expected image dependency {pkg}"

        # 2. Direct unit test of _call_modal_aio preferring .aio over sync __call__
        calls = []

        class MockModalCallable:
            def __call__(self, x):
                calls.append(("sync", x))
                return x * 2

            async def aio(self, x):
                calls.append(("aio", x))
                return x * 3

        out_val = asyncio.run(mod._call_modal_aio(MockModalCallable(), 7))
        assert out_val == 21 and calls == [("aio", 7)], calls

        web_app = mod.api()
        client = TestClient(web_app)
        headers = {
            "Authorization": "Bearer test-passkey-1174",
            "Origin": "https://billtribble.github.io",
        }

        # 3. Auth checks across all new & existing endpoints
        assert client.get("/generate/status?job_id=gen_1234567890_abcdef").status_code == 401
        assert client.get("/generate/recent").status_code == 401
        assert client.get("/generate/file?job_id=gen_1234567890_abcdef&file=a.mp3").status_code == 401
        assert client.post("/generate/async", json={}).status_code == 401

        # 4. Async spawn via POST /generate {"async_job": true} (returns queued in <300ms, uses .aio strictly)
        t0 = time.monotonic()
        r_spawn = client.post(
            "/generate",
            headers=headers,
            json={
                "async_job": True,
                "slice_id": "psychedailies",
                "prompt": "Dusty breakbeats and tape dub",
                "bpm": 126,
                "duration_sec": 45,
            },
        )
        elapsed_ms = (time.monotonic() - t0) * 1000.0
        assert r_spawn.status_code == 200, r_spawn.text
        assert elapsed_ms < 500.0, f"Async spawn took too long: {elapsed_ms:.1f}ms"
        q_data = r_spawn.json()
        job_id = q_data["job_id"]
        assert q_data["status"] == "queued"
        assert q_data["async_job"] is True
        assert q_data["lanes"] == []
        assert q_data["active_lane_id"] == "lane_1_acestep_lora"
        assert mod.run_generate_job.spawn.aio_calls == 1
        assert mod.run_generate_job.spawn.sync_calls == 0
        assert mod.models_volume.commit.aio_calls >= 1
        assert mod.models_volume.commit.sync_calls == 0

        # Before worker starts, /generate/recent reports active_job_id == job_id
        r_rec_queued = client.get("/generate/recent", headers=headers)
        assert r_rec_queued.status_code == 200
        assert r_rec_queued.json()["active_job_id"] == job_id

        # 5. Capture progressive per-lane updates written during execute_generate_job
        progressive_snapshots = []
        orig_write = mod.write_generate_job_status

        def spy_write(jid, **kwargs):
            res = orig_write(jid, **kwargs)
            progressive_snapshots.append((res["status"], len(res["lanes"]), res.get("active_lane_id"), res["stage"]))
            return res

        mod.write_generate_job_status = spy_write
        try:
            spawned_args, spawned_kwargs = mod.run_generate_job.spawn_records[0]
            mod.execute_generate_job(
                spawned_kwargs["job_id"],
                spawned_kwargs["request"],
                volume=mod.models_volume,
            )
        finally:
            mod.write_generate_job_status = orig_write

        counts_seen = [snap[1] for snap in progressive_snapshots]
        assert 0 in counts_seen and 1 in counts_seen and 2 in counts_seen and 3 in counts_seen and 4 in counts_seen, (
            f"Expected progressive lane counts 0..4, got {progressive_snapshots}"
        )
        assert progressive_snapshots[-1][0] == "ready"
        assert progressive_snapshots[-1][2] is None

        # 6. Poll completed GET /generate/status & verify true WAV duration + render files on Volume
        r_done = client.get(f"/generate/status?job_id={job_id}", headers=headers)
        assert r_done.status_code == 200
        done_json = r_done.json()
        assert done_json["status"] == "ready"
        assert len(done_json["lanes"]) == 4
        render_dir_name = done_json["render_dir"]
        assert render_dir_name.endswith(f"_{job_id}")
        render_dir_path = Path(td) / "renders" / render_dir_name
        assert (render_dir_path / "metadata.json").is_file()

        for lane in done_json["lanes"]:
            fname = lane["file_name"]
            assert (render_dir_path / fname).is_file(), fname
            raw_wav = base64.b64decode(lane["audio_url"].split(",", 1)[1])
            with wave.open(io.BytesIO(raw_wav), "rb") as wf:
                assert round(wf.getnframes() / float(wf.getframerate()), 2) == lane["duration_sec"] == 6.0

            # Verify GET /generate/file streams the exact saved file
            r_file = client.get(f"/generate/file?job_id={job_id}&file={fname}", headers=headers)
            assert r_file.status_code == 200
            assert r_file.content == raw_wav
            assert fname in r_file.headers.get("content-disposition", "")

        # Security: path traversal rejected on /generate/status and /generate/file
        assert client.get("/generate/status?job_id=../../etc/passwd", headers=headers).status_code == 400
        assert client.get(f"/generate/file?job_id={job_id}&file=../../etc/passwd", headers=headers).status_code == 400

        # 7. Simulate >1hr job file TTL cleanup and verify /generate/status rehydrates from /models/renders/!
        job_json_path = Path(td) / "jobs" / f"{job_id}.json"
        assert job_json_path.is_file()
        old_mtime = time.time() - 7200
        os.utime(job_json_path, (old_mtime, old_mtime))
        removed = mod.cleanup_old_generate_jobs(max_age_sec=3600)
        assert removed == 1 and not job_json_path.exists()

        r_rehydrated = client.get(f"/generate/status?job_id={job_id}", headers=headers)
        assert r_rehydrated.status_code == 200
        rehyd = r_rehydrated.json()
        assert rehyd["status"] == "ready"
        assert len(rehyd["lanes"]) == 4
        assert all(l["audio_url"].startswith("data:audio/wav;base64,") for l in rehyd["lanes"])

        # 8. Resilient /pretrain/status even if models_volume.reload.aio raises transient lock error
        mod._VOLUME_LAST_ASYNC_RELOAD_MONO.clear()
        mod.models_volume.fail_reload = True
        r_pt = client.get("/pretrain/status", headers=headers)
        assert r_pt.status_code == 200
        assert r_pt.json()["ok"] is True
        mod.models_volume.fail_reload = False

        # 9. Synchronous backward-compatible POST /generate (when async_job omitted/false)
        r_sync = client.post("/generate", headers=headers, json={"slice_id": "spirit_guides", "bpm": 118})
        assert r_sync.status_code == 200
        sync_data = r_sync.json()
        assert len(sync_data["lanes"]) == 4
        assert sync_data["job_id"].startswith("gen_")
        assert mod.render_audition.remote.aio_calls == 1
        assert mod.render_audition.remote.sync_calls == 0

        r_recent_after = client.get("/generate/recent", headers=headers).json()
        assert len(r_recent_after["runs"]) >= 2
        assert r_recent_after["latest_ready_job_id"] == sync_data["job_id"]

        # 10. CORS header preserved on 502 exception
        mod.render_audition.raise_exc = RuntimeError("Simulated GPU quota error")
        r_502 = client.post("/generate", headers=headers, json={"slice_id": "psychedailies"})
        assert r_502.status_code == 502
        assert r_502.headers.get("access-control-allow-origin") == "https://billtribble.github.io"
        mod.render_audition.raise_exc = None

        # 11. Manifest & zero-mulch invariants: Flowing Wave 27 ref, Lucid Crystal Temple style, 30s default, 0 audioldm2
        worker_src = (REPO_ROOT / "backends" / "modal_worker.py").read_text(encoding="utf-8")
        assert "audioldm2" not in worker_src.lower(), "16 kHz audioldm2 fallback must be completely removed"
        manifest = mod.load_manifest()
        assert mod.sanitize_generation_request({})["duration_sec"] == 30
        picker_ids = {t["id"] for t in manifest["picker_tracks"]}
        assert "flowing_wave_27" in picker_ids, "Flowing Wave 27 must be in picker_tracks"
        slice_ids = [s["id"] for s in manifest["lora_slices"]]
        assert "lucid_crystal_temple" in slice_ids and len(slice_ids) == 6, slice_ids
        preset_ids = {p["id"] for p in manifest["prompt_presets"]}
        assert "flowing_wave_arc" in preset_ids and "crystal_temple_bells" in preset_ids, preset_ids

        # 12. Per-model enabled_lanes checkboxes + honest HF_TOKEN notice for Stable Audio Open
        os.environ.pop("HF_TOKEN", None)
        os.environ["STUDIO_SIMULATE_MISSING_HF_TOKEN"] = "1"
        r_subset = client.post(
            "/generate",
            headers=headers,
            json={
                "slice_id": "lucid_crystal_temple",
                "duration_sec": 30,
                "enabled_lanes": ["lane_1_acestep_lora", "lane_2_stable_audio_lora"],
            },
        )
        os.environ.pop("STUDIO_SIMULATE_MISSING_HF_TOKEN", None)
        assert r_subset.status_code == 200, r_subset.text
        sub_json = r_subset.json()
        assert [l["lane_id"] for l in sub_json["lanes"]] == [
            "lane_1_acestep_lora",
            "lane_2_stable_audio_lora",
        ]
        lane2 = sub_json["lanes"][1]
        assert lane2["needs_hf_token"] is True
        assert lane2.get("audio_url") in (None, "")
        assert "HF_TOKEN" in lane2.get("notice", "")

        # 13. Incremental pre-train readiness detection (5/6 ready -> only lucid_crystal_temple pending)
        for sid in slice_ids:
            if sid == "lucid_crystal_temple":
                continue
            pdir = Path(td) / "profiles" / sid
            (pdir / "ace_step_lora").mkdir(parents=True, exist_ok=True)
            (pdir / "musicgen_lora").mkdir(parents=True, exist_ok=True)
            (pdir / "style_bank.pt").write_bytes(b"pt")
            (pdir / "ace_step_lora" / "pytorch_lora_weights.safetensors").write_bytes(b"st")
            (pdir / "musicgen_lora" / "adapter_config.json").write_text("{}", encoding="utf-8")
            assert mod.is_profile_pretrained(Path(td), sid) is True
        assert mod.is_profile_pretrained(Path(td), "lucid_crystal_temple") is False
        pt_stat = client.get("/pretrain/status", headers=headers).json()["pretrain"]
        assert len(pt_stat["profiles_completed"]) == 5 and pt_stat["profiles_total"] == 6, pt_stat
        assert pt_stat["estimated_remaining_sec"] == 115, pt_stat

        # 14. Eval Suite auth & security guards
        assert client.get("/eval/recent").status_code == 401
        assert client.get("/eval/status?eval_id=eval_1234567890_abcdef").status_code == 401
        assert client.post("/eval/run", json={}).status_code == 401
        assert client.get("/eval/file?eval_id=eval_1234567890_abcdef&file=a.wav").status_code == 401
        assert client.post("/eval/zip", json={"eval_id": "eval_1234567890_abcdef"}).status_code == 401
        assert client.get("/eval/status?eval_id=../../etc/passwd", headers=headers).status_code == 400
        assert client.get("/eval/file?eval_id=eval_1234567890_abcdef&file=../../etc/passwd", headers=headers).status_code == 400

        # 15. Full 21-row ACE-Step 3-Sweep Batch Eval Suite spawn, progressive execution, status, file & filtered ZIP
        eval_plan = mod.build_eval_suite_plan(manifest, duration_sec=30.0)
        assert len(eval_plan) == 21, len(eval_plan)
        sweeps_count = {}
        for row in eval_plan:
            sweeps_count[row["sweep_id"]] = sweeps_count.get(row["sweep_id"], 0) + 1
            assert row["target_duration_sec"] == 30.0
        assert sweeps_count == {
            "flowing_wave_prompt": 7,
            "flowing_wave_ref": 7,
            "matched_style_prompt": 7,
        }, sweeps_count
        crystal_matched = [
            r for r in eval_plan
            if r["sweep_id"] == "matched_style_prompt" and r["slice_id"] == "lucid_crystal_temple"
        ]
        assert len(crystal_matched) == 1 and "crystal" in crystal_matched[0]["prompt"].lower(), crystal_matched

        r_eval_spawn = client.post("/eval/run", headers=headers, json={"duration_sec": 30})
        assert r_eval_spawn.status_code == 200, r_eval_spawn.text
        eval_q = r_eval_spawn.json()
        eval_id = eval_q["eval_id"]
        assert eval_q["status"] == "queued"
        assert eval_q["total_rows"] == 21
        assert eval_q["completed_rows"] == 0
        assert eval_q["estimated_remaining_sec"] > 0
        assert mod.run_eval_suite_job.spawn.aio_calls == 1
        assert mod.run_eval_suite_job.spawn.sync_calls == 0

        # Execute the spawned eval worker and verify progressive row streaming + countdown calibration
        eval_snaps = []
        orig_eval_write = mod.write_eval_status

        def spy_eval_write(eid, **kw):
            out = orig_eval_write(eid, **kw)
            eval_snaps.append((out["status"], out["completed_rows"], out["estimated_remaining_sec"]))
            return out

        mod.write_eval_status = spy_eval_write
        try:
            _, eval_spawn_kw = mod.run_eval_suite_job.spawn_records[0]
            mod.execute_eval_suite_job(
                eval_spawn_kw["eval_id"],
                eval_spawn_kw["request"],
                volume=mod.models_volume,
            )
        finally:
            mod.write_eval_status = orig_eval_write

        completed_seq = [s[1] for s in eval_snaps]
        assert 0 in completed_seq and 1 in completed_seq and 10 in completed_seq and 21 in completed_seq
        assert eval_snaps[-1][0] == "ready" and eval_snaps[-1][2] == 0.0

        r_eval_done = client.get(f"/eval/status?eval_id={eval_id}", headers=headers)
        assert r_eval_done.status_code == 200
        eval_done = r_eval_done.json()
        assert eval_done["status"] == "ready"
        assert eval_done["completed_rows"] == 21
        assert len(eval_done["rows"]) == 21
        first_row = eval_done["rows"][0]
        assert first_row["status"] == "ready" and first_row["file_name"]

        r_eval_file = client.get(
            f"/eval/file?eval_id={eval_id}&file={first_row['file_name']}",
            headers=headers,
        )
        assert r_eval_file.status_code == 200 and len(r_eval_file.content) > 100

        # Filtered ZIP bundle download (only 2 kept/starred rows)
        kept_ids = [eval_done["rows"][0]["row_id"], eval_done["rows"][7]["row_id"]]
        r_zip = client.post(
            "/eval/zip",
            headers=headers,
            json={"eval_id": eval_id, "row_ids": kept_ids},
        )
        assert r_zip.status_code == 200
        import zipfile
        with zipfile.ZipFile(io.BytesIO(r_zip.content), "r") as zf:
            names = zf.namelist()
            wav_entries = [n for n in names if n.endswith(".wav") or n.endswith(".mp3")]
            assert len(wav_entries) == 2 and "eval_manifest.json" in names, names

        r_eval_recent = client.get("/eval/recent", headers=headers).json()
        assert r_eval_recent["latest_ready_eval_id"] == eval_id
        assert len(r_eval_recent["runs"]) >= 1

        # 16. Isolated `heartmula_image` vs untouched `studio_image` Modal container separation
        assert "transformers==4.57.0" not in mod.studio_image.pip_packages
        assert "diffusers==0.33.1" in mod.studio_image.pip_packages
        assert "transformers==4.57.0" in mod.heartmula_image.pip_packages
        assert mod.HEARTLIB_GIT_PIN in mod.heartmula_image.pip_packages
        assert "torchao==0.9.0" in mod.heartmula_image.pip_packages
        assert "torchtune==0.4.0" in mod.heartmula_image.pip_packages
        assert "accelerate==1.12.0" in mod.heartmula_image.pip_packages
        assert "tokenizers==0.22.1" in mod.heartmula_image.pip_packages
        assert "bitsandbytes==0.49.0" in mod.heartmula_image.pip_packages
        assert mod.render_heartmula_lane._fn_kwargs.get("image") is mod.heartmula_image
        assert mod.run_generate_job._fn_kwargs.get("image") is mod.studio_image
        assert mod.run_pretrain_job._fn_kwargs.get("image") is mod.studio_image

        # 17. Zero silent stand-ins: 0 audioldm2 & 0 musicgen-stereo-melody; Lane 3 is HeartMuLa 3B
        assert "musicgen-stereo-melody" not in worker_src.lower()
        assert "musicgenmelody" not in worker_src.lower()
        lane3_def = [d for d in mod.LANE_DEFS if d["lane_id"] == "lane_3_zero_shot_dual"][0]
        lane3_man = [d for d in manifest["lanes"] if d["lane_id"] == "lane_3_zero_shot_dual"][0]
        assert lane3_def["title"] == "HeartMuLa 3B" and lane3_man["title"] == "HeartMuLa 3B"

        # 18. Browser `hf_token` pass-through on /generate & /pretrain + zero disk persistence of secret token
        os.environ.pop("HF_TOKEN", None)
        os.environ["STUDIO_SIMULATE_MISSING_HF_TOKEN"] = "1"
        secret_browser_tok = "hf_secret_browser_tok_998877"
        r_with_tok = client.post(
            "/generate",
            headers=headers,
            json={
                "slice_id": "lucid_crystal_temple",
                "duration_sec": 30,
                "enabled_lanes": ["lane_2_stable_audio_lora"],
                "hf_token": secret_browser_tok,
            },
        )
        os.environ.pop("STUDIO_SIMULATE_MISSING_HF_TOKEN", None)
        assert r_with_tok.status_code == 200, r_with_tok.text
        l2_with_tok = r_with_tok.json()["lanes"][0]
        assert not l2_with_tok.get("needs_hf_token"), l2_with_tok
        assert l2_with_tok["audio_url"].startswith("data:audio/wav;base64,")

        r_async_tok = client.post(
            "/generate",
            headers=headers,
            json={
                "async_job": True,
                "slice_id": "psychedailies",
                "enabled_lanes": ["lane_2_stable_audio_lora"],
                "hf_token": secret_browser_tok,
            },
        )
        assert r_async_tok.status_code == 200
        _, last_gen_kw = mod.run_generate_job.spawn_records[-1]
        assert last_gen_kw["hf_token"] == secret_browser_tok
        assert "hf_token" not in last_gen_kw["request"]

        r_pt_tok = client.post(
            "/pretrain",
            headers=headers,
            json={"force": False, "hf_token": secret_browser_tok},
        )
        assert r_pt_tok.status_code == 200
        _, last_pt_kw = mod.run_pretrain_job.spawn_records[-1]
        assert last_pt_kw["hf_token"] == secret_browser_tok

        for json_file in Path(td).rglob("*.json"):
            raw_txt = json_file.read_text(encoding="utf-8")
            assert secret_browser_tok not in raw_txt, f"Leaked hf_token into {json_file}"

        # 19. Real StableAudioDiTModel + AutoencoderOobleck + CosineDPMSolverMultistepScheduler + peft LoRA train & 44.1 kHz inference
        import numpy as np
        import soundfile as sf
        import torch
        from diffusers import AutoencoderOobleck, CosineDPMSolverMultistepScheduler
        from diffusers.models.transformers.stable_audio_transformer import StableAudioDiTModel

        tiny_vae = AutoencoderOobleck(
            encoder_hidden_size=16,
            downsampling_ratios=[2, 4, 4, 8],
            channel_multiples=[1, 2, 2, 4],
            decoder_channels=16,
            decoder_input_channels=8,
            audio_channels=2,
            sampling_rate=44100,
        ).eval()
        tiny_dit = StableAudioDiTModel(
            sample_size=64,
            in_channels=8,
            num_layers=2,
            attention_head_dim=16,
            num_attention_heads=2,
            num_key_value_attention_heads=2,
            out_channels=8,
            cross_attention_dim=32,
            time_proj_dim=32,
            global_states_input_dim=64,
            cross_attention_input_dim=32,
        )
        tiny_sched = CosineDPMSolverMultistepScheduler(
            sigma_min=0.3,
            sigma_max=500.0,
            sigma_data=1.0,
            prediction_type="v_prediction",
            solver_order=2,
        )

        class FakeStableAudioPipe:
            def __init__(self):
                self.vae = tiny_vae
                self.transformer = StableAudioDiTModel(
                    sample_size=64,
                    in_channels=8,
                    num_layers=2,
                    attention_head_dim=16,
                    num_attention_heads=2,
                    num_key_value_attention_heads=2,
                    out_channels=8,
                    cross_attention_dim=32,
                    time_proj_dim=32,
                    global_states_input_dim=64,
                    cross_attention_input_dim=32,
                )
                self.scheduler = CosineDPMSolverMultistepScheduler(
                    sigma_min=0.3,
                    sigma_max=500.0,
                    sigma_data=1.0,
                    prediction_type="v_prediction",
                    solver_order=2,
                )
                self.text_encoder = torch.nn.Linear(4, 4)
                self.projection_model = torch.nn.Linear(4, 4)
                self.rotary_embed_dim = self.transformer.config.attention_head_dim // 2

            def to(self, _dev):
                return self

            def encode_prompt(self, prompt, device, do_classifier_free_guidance=False):
                bsz = 2 if do_classifier_free_guidance else 1
                return torch.ones((bsz, 6, 32), device=device, dtype=torch.float32) * 0.15

            def encode_duration(self, start_s, end_s, device, do_cfg, batch_size):
                bsz = batch_size * (2 if do_cfg else 1)
                s0 = torch.full((bsz, 1, 32), float(start_s) * 0.01, device=device, dtype=torch.float32)
                s1 = torch.full((bsz, 1, 32), float(end_s) * 0.01, device=device, dtype=torch.float32)
                return s0, s1

            def __call__(self, prompt, negative_prompt="", num_inference_steps=8, guidance_scale=7.0, audio_start_in_s=0.0, audio_end_in_s=1.0, initial_audio_waveforms=None, initial_audio_sampling_rate=None, **kw):
                from diffusers.models.embeddings import get_1d_rotary_pos_embed
                from diffusers.pipelines.stable_audio.pipeline_stable_audio import StableAudioPipeline as RealSAP

                self.scheduler.set_timesteps(4, device="cpu")
                # Exercise real `diffusers` `StableAudioPipeline.prepare_latents` shape/device/VAE path!
                latents = RealSAP.prepare_latents(
                    self,
                    batch_size=1,
                    num_channels_vae=8,
                    sample_size=int(self.transformer.config.sample_size),
                    dtype=torch.float32,
                    device=torch.device("cpu"),
                    generator=None,
                    latents=None,
                    initial_audio_waveforms=initial_audio_waveforms,
                    num_waveforms_per_prompt=1,
                    audio_channels=2,
                )
                p_emb = self.encode_prompt(prompt, "cpu", True)
                s0, s1 = self.encode_duration(audio_start_in_s, audio_end_in_s, "cpu", True, 1)
                enc_hs = torch.cat([p_emb, s0, s1], dim=1)
                glob_hs = torch.cat([s0, s1], dim=2)
                rot = get_1d_rotary_pos_embed(self.rotary_embed_dim, latents.shape[2] + glob_hs.shape[1], use_real=True, repeat_interleave_real=False)
                for t_val in self.scheduler.timesteps:
                    inp = torch.cat([latents] * 2)
                    inp = self.scheduler.scale_model_input(inp, t_val)
                    pred = self.transformer(inp, t_val.unsqueeze(0), encoder_hidden_states=enc_hs, global_hidden_states=glob_hs, rotary_embedding=rot, return_dict=False)[0]
                    u_pred, c_pred = pred.chunk(2)
                    latents = self.scheduler.step(u_pred + guidance_scale * (c_pred - u_pred), t_val, latents).prev_sample
                wav = self.vae.decode(latents).sample
                return types.SimpleNamespace(audios=wav)

        import diffusers as real_diffusers
        orig_sao_cls = getattr(real_diffusers, "StableAudioPipeline", None)
        FakeSAPCls = types.SimpleNamespace(from_pretrained=lambda *a, **kw: FakeStableAudioPipe())
        real_diffusers.StableAudioPipeline = FakeSAPCls
        try:
            sample_wav = Path(td) / "tracks" / "lucid_crystal_1.wav"
            sample_wav.parent.mkdir(parents=True, exist_ok=True)
            t_axis = np.linspace(0.0, 5.0, 44100 * 5, endpoint=False, dtype=np.float32)
            stereo_sig = np.stack([0.25 * np.sin(2 * np.pi * 220.0 * t_axis), 0.25 * np.cos(2 * np.pi * 330.0 * t_axis)], axis=1)
            sf.write(str(sample_wav), stereo_sig, 44100)

            crystal_slice = [s for s in manifest["lora_slices"] if s["id"] == "lucid_crystal_temple"][0]
            crystal_pdir = Path(td) / "profiles" / "lucid_crystal_temple"
            sao_meta = mod.train_sao_profile_lora(
                crystal_slice,
                [{"track_id": "lucid_crystal_1", "wav_path": str(sample_wav), "start_sec": 0.0, "dur_sec": 1.2, "bpm": 108.0, "key_label": "D", "caption": "Crystal temple bells"}],
                crystal_pdir,
                device="cpu",
                hf_token="hf_unit_test_123456",
                steps_scale=0.15,
            )
            assert sao_meta["steps"] >= 20 and (crystal_pdir / "sao_lora" / "adapter_config.json").is_file()
            assert mod.is_sao_lora_ready(Path(td), "lucid_crystal_temple") is True

            mod._MODEL_RAM_CACHE.clear()
            gpu_l2 = mod._generate_4_lanes_gpu(
                {
                    "slice_id": "lucid_crystal_temple",
                    "input_mode": "prompt_only",
                    "prompt": "Microtonal crystal harmonics",
                    "bpm": 108,
                    "duration_sec": 10,
                    "enabled_lanes": ["lane_2_stable_audio_lora"],
                },
                hf_token="hf_unit_test_123456",
            )
            assert len(gpu_l2["lanes"]) == 1
            l2_res = gpu_l2["lanes"][0]
            assert l2_res["pretrained_lora"] is True, l2_res
            assert l2_res["needs_hf_token"] is False
            assert l2_res["audio_url"] and l2_res["duration_sec"] > 0

            # 20b. Lane 2 `audio2audio` / `ref_track` passes 3D `(1, 2, T)` `initial_audio_waveforms` through real `prepare_latents`
            mono_22k_wav = Path(td) / "mono_22k.wav"
            sf.write(str(mono_22k_wav), 0.2 * np.sin(2 * np.pi * 220.0 * np.linspace(0, 1.0, 22050, dtype=np.float32)), 22050)
            init_tensor = mod.prepare_sao_initial_audio_tensor(
                mono_22k_wav, target_sr=44100, device="cpu", dtype=torch.bfloat16
            )
            assert init_tensor.ndim == 3 and tuple(init_tensor.shape[:2]) == (1, 2), init_tensor.shape
            assert init_tensor.dtype == torch.bfloat16

            ref_b64 = base64.b64encode(mono_22k_wav.read_bytes()).decode("ascii")
            clean_a2a = mod.sanitize_generation_request({
                "slice_id": "lucid_crystal_temple",
                "input_mode": "audio2audio",
                "prompt": "Crystal harmonic continuation",
                "bpm": 108,
                "duration_sec": 10,
                "reference_audio_b64": ref_b64,
                "reference_audio_mime": "audio/wav",
                "enabled_lanes": ["lane_2_stable_audio_lora"],
            })
            assert clean_a2a["input_mode"] == "audio2audio"
            gpu_l2_a2a = mod._generate_4_lanes_gpu(clean_a2a, hf_token="hf_unit_test_123456")
            assert gpu_l2_a2a["lanes"][0]["audio_url"] and gpu_l2_a2a["lanes"][0]["duration_sec"] > 0, gpu_l2_a2a

            # 20. Incremental `sao_lora` backfill skips already-trained CLAP/ACE-Step/MusicGen
            (crystal_pdir / "ace_step_lora").mkdir(parents=True, exist_ok=True)
            (crystal_pdir / "musicgen_lora").mkdir(parents=True, exist_ok=True)
            (crystal_pdir / "style_bank.pt").write_bytes(b"pt")
            (crystal_pdir / "ace_step_lora" / "pytorch_lora_weights.safetensors").write_bytes(b"st")
            (crystal_pdir / "musicgen_lora" / "adapter_config.json").write_text("{}", encoding="utf-8")

            p_sg = Path(td) / "profiles" / "spirit_guides"
            sg_track = Path(td) / "tracks" / "spirit_guides_1.wav"
            sf.write(str(sg_track), stereo_sig, 44100)
            called_stages = []
            orig_ingest = mod.ingest_missing_tracks_from_urls
            orig_ace_tr = mod.train_ace_step_profile_lora
            orig_mg_tr = mod.train_musicgen_profile_lora
            mod.ingest_missing_tracks_from_urls = lambda *a, **kw: {"spirit_guides_1": sg_track}
            mod.train_ace_step_profile_lora = lambda *a, **kw: called_stages.append("ace") or {}
            mod.train_musicgen_profile_lora = lambda *a, **kw: called_stages.append("mg") or {}
            try:
                inc_out = mod.execute_pretrain_pipeline(
                    slice_filter="spirit_guides",
                    steps_scale=0.15,
                    force=False,
                    hf_token="hf_unit_test_123456",
                    root=Path(td),
                )
            finally:
                mod.ingest_missing_tracks_from_urls = orig_ingest
                mod.train_ace_step_profile_lora = orig_ace_tr
                mod.train_musicgen_profile_lora = orig_mg_tr

            assert called_stages == [], f"Expected 0 ACE/MusicGen re-trains on ready profile, got {called_stages}"
            assert mod.is_sao_lora_ready(Path(td), "spirit_guides") is True
            assert "spirit_guides" in inc_out["status"]["sao_lora_completed"]
        finally:
            if orig_sao_cls is not None:
                real_diffusers.StableAudioPipeline = orig_sao_cls

        # 21. HeartMuLa-oss-3B pins, HF repos, `heartmula_image` pip parity, `fp32` HeartCodec, MuQ injection & fault isolation
        assert mod.HEARTLIB_GIT_PIN == "git+https://github.com/HeartMuLa/heartlib.git@164788308875289016d2f7ab46dba7f77a649cf8"
        assert mod.HEARTMULA_GEN_REPO == "HeartMuLa/HeartMuLaGen"
        assert mod.HEARTMULA_OSS_3B_REPO == "HeartMuLa/HeartMuLa-oss-3B-happy-new-year"
        assert mod.HEARTCODEC_OSS_REPO == "HeartMuLa/HeartCodec-oss-20260123"
        hm_pkgs = set(mod.HEARTMULA_IMAGE_PACKAGES)
        for req_pin in (
            "transformers==4.57.0",
            "tokenizers==0.22.1",
            "accelerate==1.12.0",
            "torchtune==0.4.0",
            "torchao==0.9.0",
            "bitsandbytes==0.49.0",
            "tqdm==4.67.1",
            "einops==0.8.1",
            "vector-quantize-pytorch==1.27.15",
            "numpy==2.0.2",
            "librosa==0.11.0",
            "muq==0.1.0",
            mod.HEARTLIB_GIT_PIN,
        ):
            assert req_pin in hm_pkgs, f"Missing {req_pin} in HEARTMULA_IMAGE_PACKAGES"

        l2_manifest_def = [l for l in manifest["lanes"] if l["lane_id"] == "lane_2_stable_audio_lora"][0]
        assert l2_manifest_def["role"] == "44.1 kHz stereo LoRA", l2_manifest_def
        assert l2_manifest_def["base_role"] == "44.1 kHz stereo", l2_manifest_def

        tags_str = mod.format_heartmula_tags(
            prompt="Microtonal crystal bells, warm hall reverb",
            slice_id="lucid_crystal_temple",
            bpm=108,
            manifest=manifest,
            ref_track_id="flowing_wave_27",
        )
        assert "108 bpm" in tags_str and "lucid crystal temple" in tags_str, tags_str
        lyrics_str = mod.format_heartmula_instrumental_lyrics(30.0)
        assert "[Intro]" in lyrics_str and "[Interlude]" in lyrics_str and "[Verse]" not in lyrics_str

        hm_recorded = {}

        class _FakeSubCache:
            max_seq_len = 8192

            def caches_are_enabled(self):
                return False

            def setup_caches(self, bs, dt, decoder_max_seq_len=128):
                hm_recorded["cache_len"] = decoder_max_seq_len

        class _FakeHeartMuLa(torch.nn.Module):
            def __init__(self, dtype):
                super().__init__()
                self.w = torch.nn.Parameter(torch.ones(1, dtype=dtype))
                self.config = types.SimpleNamespace(audio_num_codebooks=8)
                self.backbone = _FakeSubCache()
                self.decoder = _FakeSubCache()
                self._step = 0

            def generate_frame(self, tokens, tokens_mask, input_pos, temperature, topk, cfg_scale, continuous_segments=None, starts=None):
                if continuous_segments is not None:
                    hm_recorded["continuous_shape"] = tuple(continuous_segments.shape)
                    hm_recorded["starts"] = starts
                self._step += 1
                if self._step > 3:
                    return torch.full((tokens.shape[0], 8), 8193, dtype=torch.long)
                return torch.ones((tokens.shape[0], 8), dtype=torch.long) * 42

        class _FakeHeartCodec(torch.nn.Module):
            def __init__(self, dtype):
                super().__init__()
                hm_recorded["codec_init_dtype"] = dtype
                self.w = torch.nn.Parameter(torch.ones(1, dtype=dtype))
                self.config = types.SimpleNamespace(num_quantizers=8, codebook_size=8192)
                self.sample_rate = 48000

            def to(self, *args, **kwargs):
                if "dtype" in kwargs and kwargs["dtype"] is not None:
                    hm_recorded["codec_to_dtype"] = kwargs["dtype"]
                return super().to(*args, **kwargs)

            def detokenize(self, frames_tensor, disable_progress=True):
                hm_recorded["frames_shape"] = tuple(frames_tensor.shape)
                t_hm = torch.linspace(0.0, 2.5, int(48000 * 2.5), dtype=torch.float32)
                return torch.stack([0.2 * torch.sin(2 * np.pi * 196.0 * t_hm), 0.2 * torch.cos(2 * np.pi * 294.0 * t_hm)], dim=0)

        class _FakeHelperPipe:
            def __init__(self, **kw):
                hm_recorded["pipe_codec_dtype"] = kw.get("heartcodec_dtype")

            def preprocess(self, inputs, cfg_scale=1.5):
                hm_recorded["preprocess_inputs"] = inputs
                return {
                    "tokens": torch.ones((2, 12, 9), dtype=torch.long),
                    "tokens_mask": torch.ones((2, 12, 9), dtype=torch.bool),
                    "muq_embed": torch.zeros((2, 512), dtype=torch.float32),
                    "muq_idx": [5, 5],
                    "pos": torch.arange(12, dtype=torch.long).unsqueeze(0).repeat(2, 1),
                }

        fake_hm_pkg = types.ModuleType("heartlib")
        fake_hm_mula = types.ModuleType("heartlib.heartmula")
        fake_hm_mula_mod = types.ModuleType("heartlib.heartmula.modeling_heartmula")
        fake_hm_mula_mod.HeartMuLa = types.SimpleNamespace(from_pretrained=lambda path, dtype=torch.float32: _FakeHeartMuLa(dtype))
        fake_hm_mula_mod._create_causal_mask = lambda seq_len, dev: torch.ones((seq_len, seq_len), dtype=torch.bool, device=dev)
        fake_hm_codec = types.ModuleType("heartlib.heartcodec")
        fake_hm_codec_mod = types.ModuleType("heartlib.heartcodec.modeling_heartcodec")
        fake_hm_codec_mod.HeartCodec = types.SimpleNamespace(from_pretrained=lambda path, dtype=torch.float32: _FakeHeartCodec(dtype))
        fake_hm_pipes = types.ModuleType("heartlib.pipelines")
        fake_hm_pipes_mg = types.ModuleType("heartlib.pipelines.music_generation")
        fake_hm_pipes_mg.HeartMuLaGenConfig = types.SimpleNamespace(
            from_file=lambda p: types.SimpleNamespace(empty_id=0, audio_eos_id=8193)
        )
        fake_hm_pipes_mg.HeartMuLaGenPipeline = _FakeHelperPipe
        fake_torchtune = types.ModuleType("torchtune")
        fake_torchtune_m = types.ModuleType("torchtune.modules")
        fake_torchtune_cu = types.ModuleType("torchtune.modules.common_utils")
        fake_torchtune_cu.delete_kv_caches = lambda m: None
        fake_tokenizers = types.ModuleType("tokenizers")
        fake_tokenizers.Tokenizer = types.SimpleNamespace(from_file=lambda p: object())

        saved_mods = {}
        injected = {
            "heartlib": fake_hm_pkg,
            "heartlib.heartmula": fake_hm_mula,
            "heartlib.heartmula.modeling_heartmula": fake_hm_mula_mod,
            "heartlib.heartcodec": fake_hm_codec,
            "heartlib.heartcodec.modeling_heartcodec": fake_hm_codec_mod,
            "heartlib.pipelines": fake_hm_pipes,
            "heartlib.pipelines.music_generation": fake_hm_pipes_mg,
            "torchtune": fake_torchtune,
            "torchtune.modules": fake_torchtune_m,
            "torchtune.modules.common_utils": fake_torchtune_cu,
            "tokenizers": fake_tokenizers,
        }
        for k, v in injected.items():
            saved_mods[k] = sys.modules.get(k)
            sys.modules[k] = v

        orig_ensure_hm = mod._ensure_heartmula_checkpoints
        orig_muq = mod.extract_muq_reference_embed
        mod._ensure_heartmula_checkpoints = lambda base_dir, **kw: base_dir / "hf_cache" / "heartmula"
        mod.extract_muq_reference_embed = lambda *a, **kw: torch.ones(512, dtype=torch.float32) * 0.1
        mod._MODEL_RAM_CACHE.pop("heartmula_bundle", None)
        try:
            hm_res = mod.execute_heartmula_lane(
                {
                    "slice_id": "lucid_crystal_temple",
                    "input_mode": "ref_track",
                    "reference_track": {"id": "flowing_wave_27", "title": "Flowing Wave 27"},
                    "prompt": "Warm crystal temple pulse",
                    "bpm": 108,
                    "duration_sec": 30,
                },
                ref_wav_bytes=mono_22k_wav.read_bytes(),
                root=Path(td),
            )
            assert hm_res["lane_id"] == "lane_3_zero_shot_dual"
            assert hm_res["title"] == "HeartMuLa 3B"
            assert hm_res["duration_sec"] == 2.5
            assert hm_res["muq_conditioned"] is True
            assert hm_res["audio_url"].startswith("data:audio/")
            assert hm_recorded["codec_init_dtype"] == torch.float32
            assert hm_recorded["codec_to_dtype"] == torch.float32
            assert hm_recorded["pipe_codec_dtype"] == torch.float32
            assert hm_recorded["continuous_shape"] == (2, 512)
            assert "ref_audio" not in hm_recorded["preprocess_inputs"]
        finally:
            mod._ensure_heartmula_checkpoints = orig_ensure_hm
            mod.extract_muq_reference_embed = orig_muq
            for k, prev in saved_mods.items():
                if prev is None:
                    sys.modules.pop(k, None)
                else:
                    sys.modules[k] = prev

        # 22. Lane 3 (`hm_call.get()` & `_invoke_heartmula_worker`) fault isolation preserves sibling lanes & scrubs tokens
        class _FailingCall:
            def get(self, timeout=780):
                raise TimeoutError("HeartMuLa worker timed out with hf_SuperSecretToken999999")

        class _FailingRemoteHm:
            def spawn(self, *a, **kw):
                return _FailingCall()

        orig_remote_hm = getattr(mod, "render_heartmula_lane", None)
        orig_sao_cls2 = getattr(real_diffusers, "StableAudioPipeline", None)
        mod.render_heartmula_lane = _FailingRemoteHm()
        real_diffusers.StableAudioPipeline = FakeSAPCls
        mod._MODEL_RAM_CACHE.clear()
        try:
            iso_out = mod._generate_4_lanes_gpu(
                {
                    "slice_id": "lucid_crystal_temple",
                    "input_mode": "prompt_only",
                    "prompt": "Fault isolation check",
                    "bpm": 108,
                    "duration_sec": 10,
                    "enabled_lanes": ["lane_2_stable_audio_lora", "lane_3_zero_shot_dual"],
                },
                hf_token="hf_unit_test_123456",
            )
            assert len(iso_out["lanes"]) == 2
            assert iso_out["lanes"][0]["lane_id"] == "lane_2_stable_audio_lora"
            assert iso_out["lanes"][0]["audio_url"] is not None, "Lane 2 audio must survive Lane 3 failure!"
            l3_err = iso_out["lanes"][1]
            assert l3_err["lane_id"] == "lane_3_zero_shot_dual"
            assert l3_err["status"] == "error" and l3_err["audio_url"] is None
            assert "hf_SuperSecretToken999999" not in l3_err["notice"]
            assert "hf_[REDACTED]" in l3_err["notice"]
        finally:
            if orig_remote_hm is None:
                mod.__dict__.pop("render_heartmula_lane", None)
            else:
                mod.render_heartmula_lane = orig_remote_hm
            if orig_sao_cls2 is not None:
                real_diffusers.StableAudioPipeline = orig_sao_cls2

        # 23. `POST /generate/zip` (auth, durable render bundle, legacy base64-only job JSON, blind shuffle, CORS Content-Disposition)
        assert client.post("/generate/zip", json={"job_id": "gen_1234567890_abcdef"}).status_code == 401
        assert client.post("/generate/zip", headers=headers, json={"job_id": "bad_id"}).status_code == 400
        assert client.post("/generate/zip", headers=headers, json={"job_id": "gen_9999999999_missing"}).status_code == 404

        recent_gen = client.get("/generate/recent", headers=headers).json()
        ready_job_id = recent_gen["latest_ready_job_id"]
        assert ready_job_id
        reloads_before_gen_zip = mod.models_volume.reload.aio_calls
        r_gen_zip = client.post(
            "/generate/zip",
            headers={**headers, "Origin": "https://billtribble.github.io"},
            json={"job_id": ready_job_id, "blind_shuffle": False, "lane_order": [0, 1, 2, 3]},
        )
        assert r_gen_zip.status_code == 200, r_gen_zip.text
        assert mod.models_volume.reload.aio_calls == reloads_before_gen_zip + 1, "POST /generate/zip must force un-debounced reload.aio()"
        assert r_gen_zip.headers.get("access-control-allow-origin") == "https://billtribble.github.io"
        assert "content-disposition" in (r_gen_zip.headers.get("access-control-expose-headers") or "").lower()
        with zipfile.ZipFile(io.BytesIO(r_gen_zip.content), "r") as zf:
            g_names = zf.namelist()
            g_audio = [n for n in g_names if n.endswith(".wav") or n.endswith(".mp3")]
            assert len(g_audio) >= 1 and "audition_info.json" in g_names, g_names
            info_doc = json.loads(zf.read("audition_info.json").decode("utf-8"))
            assert info_doc["job_id"] == ready_job_id and info_doc["files"] == g_audio

        # Blind-shuffle naming check + legacy base64-only job JSON (no `/models/renders/` directory)
        legacy_job_id = "gen_1700000000_legacyb64"
        legacy_uri = mod.synth_warm_chord_wav_data_uri(220.0, 120, seconds=1.0, sr=22050)
        legacy_job_doc = {
            "ok": True,
            "job_id": legacy_job_id,
            "status": "ready",
            "stage": "Done",
            "slice_id": "flowing_wave_27",
            "created_at": "2026-12-02T06:55:00Z",
            "updated_epoch": time.time(),
            "bpm": 118,
            "prompt": "Legacy base64-only render check",
            "lanes": [
                {
                    "lane_id": "lane_1_acestep_lora",
                    "title": "ACE-Step 1.5",
                    "duration_sec": 1.0,
                    "audio_url": legacy_uri,
                }
            ],
        }
        (Path(td) / "jobs").mkdir(parents=True, exist_ok=True)
        (Path(td) / "jobs" / f"{legacy_job_id}.json").write_text(json.dumps(legacy_job_doc), encoding="utf-8")
        r_legacy_zip = client.post(
            "/generate/zip",
            headers=headers,
            json={"job_id": legacy_job_id, "blind_shuffle": True, "lane_order": [0, 1, 2, 3]},
        )
        assert r_legacy_zip.status_code == 200, r_legacy_zip.text
        with zipfile.ZipFile(io.BytesIO(r_legacy_zip.content), "r") as zf:
            l_names = zf.namelist()
            assert "flowing_wave_27_01_track_a.wav" in l_names and "audition_info.json" in l_names, l_names

        # 24. `POST /eval/zip` forces un-debounced reload.aio(), includes `eval_manifest.json` + `eval_summary.json` + `starred_ids`, and returns 404 (not empty 0-clip ZIP) when no audio files match
        reloads_before_eval_zip = mod.models_volume.reload.aio_calls
        r_eval_starred = client.post(
            "/eval/zip",
            headers={**headers, "Origin": "https://billtribble.github.io"},
            json={
                "eval_id": eval_id,
                "row_ids": kept_ids,
                "starred_ids": [kept_ids[0]],
                "filter_view": "starred",
            },
        )
        assert r_eval_starred.status_code == 200
        assert mod.models_volume.reload.aio_calls == reloads_before_eval_zip + 1, "POST /eval/zip must force un-debounced reload.aio()"
        with zipfile.ZipFile(io.BytesIO(r_eval_starred.content), "r") as zf:
            es_names = zf.namelist()
            assert "eval_manifest.json" in es_names and "eval_summary.json" in es_names, es_names
            es_summary = json.loads(zf.read("eval_summary.json").decode("utf-8"))
            assert es_summary["exported_clips"] == 2 and es_summary["filter_view"] == "starred"
            assert [row["starred"] for row in es_summary["rows"]] == [True, False]

        r_eval_empty = client.post(
            "/eval/zip",
            headers=headers,
            json={"eval_id": eval_id, "row_ids": ["nonexistent_row_99"]},
        )
        assert r_eval_empty.status_code == 404, "0 matching audio files must return 404 JSON rather than an empty ZIP!"

        # 25. `GET /eval/file` & `GET /generate/file` force un-debounced `reload.aio(0.0)` retry on initial miss
        reloads_before_miss = mod.models_volume.reload.aio_calls
        r_miss_eval = client.get(
            f"/eval/file?eval_id={eval_id}&file=99_missing_clip.wav",
            headers=headers,
        )
        assert r_miss_eval.status_code == 404
        assert mod.models_volume.reload.aio_calls >= reloads_before_miss + 1, "Initial file miss must force un-debounced volume reload!"

        # 26. `flowing_wave_27` late-track beats+vocals reference excerpt (`34:09-34:39`, `2049.0s`, `30.0s`) across manifest, generate & eval Sweep 2 (task-1183)
        fw_master_meta = manifest["flowing_wave_27_master"]
        fw_picker_meta = next(t for t in manifest["picker_tracks"] if t["id"] == "flowing_wave_27")
        assert fw_master_meta["ref_start_sec"] == 2049.0 and fw_master_meta["ref_duration_sec"] == 30.0, fw_master_meta
        assert fw_picker_meta["ref_start_sec"] == 2049.0 and fw_picker_meta["ref_duration_sec"] == 30.0, fw_picker_meta
        assert fw_picker_meta["preview_start_sec"] == 2049.0 and fw_picker_meta["preview_dur_sec"] == 30.0, fw_picker_meta
        assert fw_picker_meta["preview_url"] == "./assets/refs/flowing_wave_27_beats_vocals.mp3"
        assert fw_picker_meta["ref_clip_url"] == "./assets/refs/flowing_wave_27_beats_vocals.mp3"

        committed_fw_mp3 = REPO_ROOT / "assets" / "refs" / "flowing_wave_27_beats_vocals.mp3"
        assert committed_fw_mp3.is_file() and committed_fw_mp3.stat().st_size > 500_000, committed_fw_mp3

        fw_eval_req = mod.build_flowing_wave_eval_ref_request(manifest)
        assert fw_eval_req["reference_track"]["window_start_sec"] == 2049, fw_eval_req
        assert fw_eval_req["reference_track"]["window_sec"] == 30, fw_eval_req
        assert "flowing_wave_27_beats_vocals.mp3" in fw_eval_req["reference_track"]["stream_url"], fw_eval_req

        with tempfile.TemporaryDirectory() as ref_td:
            ref_tdir = Path(ref_td)
            # Simulate a short/stale 8s `flowing_wave_27.wav` on Volume (< 2054s): resolver must skip it and decode the 30.0s beats+vocals clip!
            tracks_dir = Path(td) / "tracks"
            tracks_dir.mkdir(parents=True, exist_ok=True)
            stale_vol_wav = tracks_dir / "flowing_wave_27.wav"
            stale_raw = base64.b64decode(mod.synth_warm_chord_wav_data_uri(220.0, 100, seconds=8.0, sr=22050).split(",", 1)[1])
            stale_vol_wav.write_bytes(stale_raw)

            resolved_eval_wav = mod._resolve_reference_wav_for_request(fw_eval_req, manifest, ref_tdir, Path(td))
            assert resolved_eval_wav is not None and resolved_eval_wav.is_file()
            eval_wav_dur = mod._wav_duration_sec(resolved_eval_wav)
            assert 29.8 <= eval_wav_dur <= 30.2, f"Expected ~30.0s beats+vocals WAV, got {eval_wav_dur:.2f}s"
            wav_arr, wav_sr = sf.read(str(resolved_eval_wav), dtype="float32", always_2d=True)
            assert wav_sr == 44100 and wav_arr.shape[1] == 2
            # Confirm strong energy across start, middle, and end (no intro silence, no outro fade-out)
            for seg_label, s0, s1 in (("head", 1, 6), ("mid", 12, 18), ("tail", 24, 29)):
                seg_rms = float(np.sqrt(np.mean(wav_arr[s0 * wav_sr : s1 * wav_sr] ** 2)))
                assert seg_rms > 0.12, f"Expected energetic beats+vocals in {seg_label}, got RMS={seg_rms:.4f}"

            # Verify browser `audio_b64` pass-through with `window_start_sec=2049, window_sec=30` preserves full 30.0s clip
            b64_mp3 = base64.b64encode(committed_fw_mp3.read_bytes()).decode("ascii")
            clean_browser_fw = mod.sanitize_generation_request({
                "slice_id": "flowing_wave_27",
                "input_mode": "ref_track",
                "duration_sec": 30,
                "reference_track": {
                    "id": "flowing_wave_27",
                    "title": "Flowing Wave 27",
                    "stream_url": fw_picker_meta["ref_public_url"],
                    "window_start_sec": 2049,
                    "window_sec": 30,
                    "audio_b64": b64_mp3,
                    "audio_mime": "audio/mpeg",
                },
            })
            assert clean_browser_fw["reference_track"]["window_start_sec"] == 2049
            assert clean_browser_fw["reference_track"]["window_sec"] == 30
            resolved_browser_wav = mod._resolve_reference_wav_for_request(
                clean_browser_fw, manifest, ref_tdir / "browser", Path(td)
            )
            assert resolved_browser_wav is not None and 29.8 <= mod._wav_duration_sec(resolved_browser_wav) <= 30.2

            # Verify a full-length (>= 2100s) master WAV on Volume slices at `start_sec=2049.0, duration_sec=30.0` (never 0.0s)
            decode_calls = []
            orig_decode = mod.decode_audio_to_wav
            orig_wav_dur = mod._wav_duration_sec
            try:
                mod._wav_duration_sec = lambda p: 2123.7 if Path(p).name == "flowing_wave_27.wav" else orig_wav_dur(p)

                def spy_decode(src_path, dst_wav, sample_rate=44100, channels=2, start_sec=None, duration_sec=None):
                    decode_calls.append((Path(src_path).name, start_sec, duration_sec))
                    return orig_decode(committed_fw_mp3, dst_wav, sample_rate=sample_rate, channels=channels, start_sec=0.0, duration_sec=duration_sec)

                mod.decode_audio_to_wav = spy_decode
                mod._resolve_reference_wav_for_request(fw_eval_req, manifest, ref_tdir / "full_vol", Path(td))
            finally:
                mod.decode_audio_to_wav = orig_decode
                mod._wav_duration_sec = orig_wav_dur
            assert decode_calls == [("flowing_wave_27.wav", 2049.0, 30.0)], decode_calls

    print("ALL 27 ASYNC, FLOWING WAVE 27 BEATS+VOCALS REF, ZIP DOWNLOAD, REAL HEARTMULA-3B, STABLE AUDIO DIT LORA & EVAL CHECKS PASSED!")


if __name__ == "__main__":
    main()
