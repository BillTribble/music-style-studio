#!/usr/bin/env python3
"""Optional local development HTTP server for Personal Style Studio."""

from __future__ import annotations

import argparse
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
from urllib.parse import urlparse

STUDIO_DIR = Path(__file__).resolve().parent
MANIFEST_PATH = STUDIO_DIR / "manifests" / "studio_manifest.json"


class DualStackHTTPServer(ThreadingHTTPServer):
    address_family = socket.AF_INET6
    allow_reuse_address = True

    def server_bind(self) -> None:
        self.socket.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
        super().server_bind()


class ReusableIPv4HTTPServer(ThreadingHTTPServer):
    allow_reuse_address = True


class StudioHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STUDIO_DIR), **kwargs)

    def log_message(self, fmt: str, *args) -> None:
        pass

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        super().end_headers()

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        if parsed.path == "/api/status":
            manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
            psych_album = next((a for a in manifest["picker_albums"] if a["id"] == "psychedailies"), None)
            modal_configured = bool(
                os.environ.get("MODAL_TOKEN_ID") or (Path.home() / ".modal.toml").exists()
            )
            body = json.dumps({
                "ok": True,
                "gpu_backend": os.environ.get("STUDIO_GPU_BACKEND", "modal"),
                "supported_gpu_backends": [g["id"] for g in manifest.get("gpu_backends", [{"id": "modal"}])],
                "modal_configured": modal_configured,
                "adapters_total": len(manifest["adapters"]),
                "default_picker_tracks": manifest["excluded_summary"]["default_released_tracks"],
                "catalog_picker_tracks": manifest["excluded_summary"]["total_catalog_released_tracks"],
                "psychedailies_default_enabled": bool(psych_album and psych_album["default_enabled"]),
                "prompt_presets_total": len(manifest.get("prompt_presets", [])),
            }).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="::")
    ap.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8847")))
    args = ap.parse_args()
    server_cls = DualStackHTTPServer if ":" in args.host else ReusableIPv4HTTPServer
    httpd = server_cls((args.host, args.port), StudioHandler)
    print(f"Serving Music Style Studio on [{args.host}]:{args.port}", flush=True)
    httpd.serve_forever()


if __name__ == "__main__":
    main()

