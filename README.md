# Personal style studio

Static 4-engine music audition deck, 6-profile personal style workbench, and 21-clip `ACE-Step 1.5` evaluation suite hosted on GitHub Pages, backed by a passkey-protected serverless NVIDIA L4 GPU worker and persistent `personal-style-studio-models` Volume on Modal (`$0/hr` when idle).

## 1. Deploy Modal GPU gateway (MacBook or GitHub Codespaces)

```bash
git clone https://github.com/BillTribble/music-style-studio.git && cd music-style-studio
python3 -m venv .venv && .venv/bin/pip install modal
.venv/bin/modal setup
.venv/bin/modal secret create --force personal-style-studio-auth STUDIO_PASSKEY="choose-a-strong-passkey"
.venv/bin/modal deploy backends/modal_worker.py
```

Open the GitHub Pages app, click **Modal · Setup**, and paste your deployed `https://…modal.run` URL and passkey (stored strictly in your browser's `localStorage`).

## 2. Pre-train all 6 style profiles (incremental, zero retraining on Generate)

All 52 full-length released Music Map tracks (`135.6 MiB`) are pulled directly inside Modal's cloud container onto your private `personal-style-studio-models` Volume to build CLAP style banks + `ACE-Step` and `MusicGen` LoRA adapters (skipping already-trained profiles automatically unless `--force` is passed):

- **1-click in the browser:** Click **Modal · Ready** in the top bar and click **Pre-train profiles** (or **Train missing (1)** when a new profile is added).
- **Or 1-line CLI (detached in cloud):**
  ```bash
  .venv/bin/modal run --detach backends/modal_worker.py::pretrain_all
  ```
- **Optional lossless override (from MacBook Dropbox `.flac` / `.wav` masters):**
  ```bash
  .venv/bin/modal run backends/modal_worker.py::pretrain_all --tracks-dir "/path/to/Dropbox/Music"
  ```

Once pre-trained, every **Generate** tap runs only your ticked engine lanes with calibrated countdowns, while **Eval suite → Run 30s eval** keeps `ACE-Step 1.5` warm on L4 across all 21 clips (`Flowing Wave` prompt, `Flowing Wave + Ref`, and `Matched prompt` across all 6 personal styles + `Base models`) and streams rows live into a filterable spreadsheet with durable `/models/evals/` storage and `.zip` export.
