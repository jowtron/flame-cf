#!/usr/bin/env python3
"""
extract_favicon — find the best favicon for a URL and return it as base64.

stdin (JSON):
  {"url": "https://example.com/admin"}

stdout (JSON):
  {"found": true, "mime": "image/svg+xml", "data_b64": "...", "source_url": "https://..."}
  {"found": false}

Mirrors Flame's existing routes/favicon.js logic without the Node/Express plumbing:
- SSL bypass via curl -k for local/weird certs
- Common-path probe (SVG > PNG > apple-touch > ICO)
- HTML <link rel="icon"> parse fallback
- file --mime-type validation on actual bytes (never trust Content-Type alone)
- Local-IP detection skips Google's s2 service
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

COMMON_PATHS = [
    "/favicon.svg",
    "/favicon.png",
    "/apple-touch-icon.png",
    "/apple-touch-icon-180x180.png",
    "/apple-touch-icon-152x152.png",
    "/apple-touch-icon-precomposed.png",
    "/favicon.ico",
]

_LOCAL_PRIVATE_RE = re.compile(
    r"^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.|"
    r"100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.)"
)


def is_local(host: str) -> bool:
    h = host.split(":", 1)[0]
    if h in ("localhost", "127.0.0.1"):
        return True
    if _LOCAL_PRIVATE_RE.match(h):
        return True
    if h.endswith(".local") or h.endswith(".ts.net"):
        return True
    if "." not in h:
        return True
    return False


def parse_url(raw: str):
    if not raw.startswith(("http://", "https://")):
        raw = "https://" + raw
    u = urllib.parse.urlparse(raw)
    host = u.hostname or ""
    if u.port and u.port not in (80, 443):
        host = f"{host}:{u.port}"
    path = u.path if u.path and u.path != "/" else None
    proto = u.scheme or "https"
    return host, path, proto


def curl_head(url: str) -> tuple[int, str]:
    """Returns (status, content-type) or (0, '') on failure."""
    try:
        out = subprocess.run(
            ["curl", "-I", "-L", "-k", "-s", "-m", "3",
             "-A", USER_AGENT, "-H", f"Accept: {ACCEPT}", url],
            capture_output=True, text=True, timeout=5,
        ).stdout
    except (subprocess.SubprocessError, OSError):
        return 0, ""
    status = 0
    ctype = ""
    for line in out.splitlines():
        m = re.match(r"HTTP/[12](?:\.\d)?\s+(\d+)", line)
        if m:
            status = int(m.group(1))
        m = re.match(r"content-type:\s*([^\r\n]+)", line, re.I)
        if m:
            ctype = m.group(1).strip().lower()
    return status, ctype


def curl_get(url: str, out_path: Path, timeout_s: int = 10) -> bool:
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


_URL_EFFECTIVE_MARKER = "\n@@URL_EFFECTIVE@@"


def fetch_html(url: str) -> tuple[str, str]:
    """Fetch HTML and return (body, final_url) where final_url is the
    post-redirect URL — needed because relative <link rel=icon href=
    "./foo"> on a page that 301'd from /bar to /bar/ has to be resolved
    against /bar/, not /bar."""
    try:
        r = subprocess.run(
            ["curl", "-L", "-k", "-s", "-m", "5",
             "-w", _URL_EFFECTIVE_MARKER + "%{url_effective}",
             "-A", USER_AGENT, url],
            capture_output=True, text=True, timeout=7,
        )
    except (subprocess.SubprocessError, OSError):
        return "", url
    body = r.stdout
    final_url = url
    idx = body.rfind(_URL_EFFECTIVE_MARKER)
    if idx != -1:
        final_url = body[idx + len(_URL_EFFECTIVE_MARKER):].strip() or url
        body = body[:idx]
    return body, final_url


_LINK_RE = re.compile(r"<link\s+([^>]+?)>", re.I)
_REL_RE = re.compile(r'rel=["\']([^"\']+)["\']', re.I)
_HREF_RE = re.compile(r'href=["\']([^"\']+)["\']', re.I)


def candidates_from_html(html: str, base_url: str) -> list[str]:
    found: list[tuple[int, str]] = []
    for m in _LINK_RE.finditer(html):
        attrs = m.group(1)
        rel_m = _REL_RE.search(attrs)
        if not rel_m:
            continue
        rel = rel_m.group(1).lower()
        if "icon" not in rel:
            continue
        href_m = _HREF_RE.search(attrs)
        if not href_m:
            continue
        href = href_m.group(1)
        if not (href.startswith("http") or href.startswith("data:")):
            href = urllib.parse.urljoin(base_url, href)
        priority = 1 if rel == "icon" else 2 if rel == "shortcut icon" else 3
        found.append((priority, href))
    found.sort(key=lambda t: t[0])
    return [u for _, u in found]


def try_download(url: str, tmpdir: Path) -> tuple[bytes, str] | None:
    out = tmpdir / "icon"
    if url.startswith("data:"):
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

    if not curl_get(url, out):
        return None
    mime = file_mime(out)
    if not mime:
        return None
    return out.read_bytes(), mime


def main() -> None:
    args = json.load(sys.stdin)
    url = args.get("url", "")
    if not url:
        json.dump({"found": False, "error": "url required"}, sys.stdout)
        return

    host, path, user_proto = parse_url(url)
    if not host:
        json.dump({"found": False, "error": "invalid url"}, sys.stdout)
        return

    local = is_local(host)
    proto = user_proto or ("http" if local else "https")

    with tempfile.TemporaryDirectory() as td:
        tmpdir = Path(td)

        # 1. Common paths in priority order.
        for p in COMMON_PATHS:
            candidate = f"{proto}://{host}{p}"
            status, ctype = curl_head(candidate)
            if status == 200 and ctype.startswith("image/"):
                got = try_download(candidate, tmpdir)
                if got:
                    data, mime = got
                    json.dump({
                        "found": True,
                        "mime": mime,
                        "data_b64": base64.b64encode(data).decode(),
                        "source_url": candidate,
                    }, sys.stdout)
                    return

        # 2. HTML <link rel="icon"> fallback. Use the post-redirect URL
        # as the urljoin base so a 301 from /foo to /foo/ doesn't break
        # relative hrefs.
        html_url = f"{proto}://{host}{path or '/'}"
        html, final_html_url = fetch_html(html_url)
        for candidate in candidates_from_html(html, final_html_url):
            got = try_download(candidate, tmpdir)
            if got:
                data, mime = got
                json.dump({
                    "found": True,
                    "mime": mime,
                    "data_b64": base64.b64encode(data).decode(),
                    "source_url": candidate,
                }, sys.stdout)
                return

        # 3. Google's s2 service — public hosts only.
        if not local:
            google = f"https://www.google.com/s2/favicons?domain={host}&sz=128"
            got = try_download(google, tmpdir)
            if got:
                data, mime = got
                json.dump({
                    "found": True,
                    "mime": mime,
                    "data_b64": base64.b64encode(data).decode(),
                    "source_url": google,
                }, sys.stdout)
                return

    json.dump({"found": False}, sys.stdout)


if __name__ == "__main__":
    main()
