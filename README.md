# Personal style studio

Static 4-engine music audition deck and 10-adapter LoRA workbench hosted on GitHub Pages, backed by a passkey-protected serverless NVIDIA L4 GPU endpoint on Modal (`$0/hr` when idle).

## Setup (MacBook or GitHub Codespaces)

```bash
git clone https://github.com/BillTribble/music-style-studio.git && cd music-style-studio
python3 -m venv .venv && .venv/bin/pip install modal
.venv/bin/modal setup
.venv/bin/modal secret create --force personal-style-studio-auth STUDIO_PASSKEY="choose-a-strong-passkey"
.venv/bin/modal deploy backends/modal_worker.py
```

Open the GitHub Pages app, click **Modal · Setup**, and paste your deployed `https://…modal.run` URL and passkey (stored strictly in your browser's `localStorage`).
