#!/usr/bin/env python3
"""
proxy_favicon — fetch a specific favicon URL and return raw bytes.

stdin (JSON):
  {"url": "https://tailscale.com/favicon.png"}
   — or a data: URI

stdout (JSON):
  {"found": true, "mime": "image/png", "data_b64": "..."}
  {"found": false, "error": "..."}

Used by the Worker for two flows:
- GET  /api/favicon/proxy — render a single thumbnail in the picker grid.
- POST /api/favicon/save  — persist a user-picked favicon to R2.

Same SSL-bypass (curl -k) + `file --mime-type` validation as
extract_favicon, but takes the favicon URL directly instead of resolving
it from a page URL.
"""
from __future__ import annotations

import base64
import json
import re
import subprocess
import sys
import tempfile
import urllib.parse
from pathlib import Path

USER_AGENT = "Mozilla/5.0"
ACCEPT = "image/svg+xml,image/png,image/x-icon,image/*,*/*"


def file_mime(p: Path) -> str | None:
    try:
        out = subprocess.run(
            ["file", "-b", "--mime-type", str(p)],
            capture_output=True, text=True, timeout=3, check=True,
        ).stdout.strip()
    except (subprocess.SubprocessError, OSError):
        return None
    if out.startswith("image/"):
        return out
    # `file` reports text/html for SVGs that lack an <?xml prolog (common
    # — Tailscale's favicon.svg is one). Peek at the first bytes for an
    # <svg root and override.
    if out in ("text/html", "text/xml", "application/xml", "text/plain"):
        try:
            head = p.read_bytes()[:512].lstrip()
            if head.lower().startswith(b"<svg") or b"<svg" in head[:200].lower():
                return "image/svg+xml"
        except OSError:
            pass
    return None


def fetch_url(url: str, out_path: Path, timeout_s: int = 10) -> bool:
    try:
        subprocess.run(
            ["curl", "-L", "-k", "-s", "-m", str(timeout_s),
             "-A", USER_AGENT, "-H", f"Accept: {ACCEPT}",
             "-o", str(out_path), url],
            check=False, timeout=timeout_s + 2,
        )
    except (subprocess.SubprocessError, OSError):
        return False
    return out_path.exists() and out_path.stat().st_size > 0


def decode_data_uri(url: str) -> tuple[bytes, str] | None:
    # data:[<mediatype>][;base64],<data>
    m = re.match(r"^data:([^;,]+)?(;base64)?,(.*)$", url, re.S)
    if not m:
        return None
    mime = (m.group(1) or "image/png").lower()
    if m.group(2):
        try:
            return base64.b64decode(m.group(3)), mime
        except Exception:
            return None
    return urllib.parse.unquote(m.group(3)).encode(), mime


def main() -> None:
    args = json.load(sys.stdin)
    url = args.get("url", "")
    if not url:
        json.dump({"found": False, "error": "url required"}, sys.stdout)
        return

    if url.startswith("data:"):
        got = decode_data_uri(url)
        if not got:
            json.dump({"found": False, "error": "invalid data uri"}, sys.stdout)
            return
        data, mime = got
        json.dump({
            "found": True,
            "mime": mime,
            "data_b64": base64.b64encode(data).decode(),
        }, sys.stdout)
        return

    with tempfile.TemporaryDirectory() as td:
        out = Path(td) / "icon"
        if not fetch_url(url, out):
            json.dump({"found": False, "error": "fetch failed"}, sys.stdout)
            return
        mime = file_mime(out)
        if not mime:
            json.dump({"found": False, "error": "not an image"}, sys.stdout)
            return
        json.dump({
            "found": True,
            "mime": mime,
            "data_b64": base64.b64encode(out.read_bytes()).decode(),
        }, sys.stdout)


if __name__ == "__main__":
    main()
