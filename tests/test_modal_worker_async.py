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
        @classmethod
        def debian_slim(cls, **kwargs):
            return cls()

        def apt_install(self, *args, **kwargs):
            return self

        def pip_install(self, *args, **kwargs):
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
        def __init__(self, fn):
            self._fn = fn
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
                return RemoteFunctionWrapper(fn)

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

    print("ALL 15 ASYNC, INCREMENTAL PRETRAIN & 21-ROW EVAL SUITE CHECKS PASSED!")


if __name__ == "__main__":
    main()
