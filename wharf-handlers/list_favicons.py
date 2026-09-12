#!/usr/bin/env python3
"""
list_favicons — enumerate every favicon candidate for a URL.

stdin (JSON):
  {"url": "https://example.com/admin"}

stdout (JSON):
  {"favicons": [
    {"url": "...", "type": "svg", "name": "SVG Favicon",
     "size": 4096, "mimeType": "image/svg+xml",
     "width": null, "height": null},
    ...
  ]}

Same probe set as extract_favicon, but returns all hits instead of the
first. Sister handler to extract_favicon — the picker UI uses this for the
candidate grid, then POST /api/favicon/save fetches a chosen one via
proxy_favicon.

Image dimensions are reported as null. The upstream Node version uses
`sips` (macOS-only) to read pixel size; Linux has no equivalent without a
Python image lib, and the picker grid works fine without it.
"""
from __future__ import annotations

import json
import re
import subprocess
import sys
import urllib.parse

USER_AGENT = "Mozilla/5.0"
ACCEPT = "image/svg+xml,image/png,image/x-icon,image/*,*/*"

COMMON_PATHS = [
    ("/favicon.svg",                       "svg",                       "SVG Favicon"),
    ("/favicon.png",                       "png",                       "PNG Favicon"),
    ("/apple-touch-icon.png",              "apple-touch-icon",          "Apple Touch Icon"),
    ("/apple-touch-icon-180x180.png",      "apple-touch-icon-180",      "Apple Touch Icon 180x180"),
    ("/apple-touch-icon-152x152.png",      "apple-touch-icon-152",      "Apple Touch Icon 152x152"),
    ("/apple-touch-icon-120x120.png",      "apple-touch-icon-120",      "Apple Touch Icon 120x120"),
    ("/apple-touch-icon-precomposed.png",  "apple-touch-precomposed",   "Apple Touch Icon (Precomposed)"),
    ("/favicon.ico",                       "ico",                       "ICO Favicon"),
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


def curl_head(url: str) -> tuple[int, str, int | None]:
    """Returns (status, content-type, content-length)."""
    try:
        out = subprocess.run(
            ["curl", "-I", "-L", "-k", "-s", "-m", "3",
             "-A", USER_AGENT, "-H", f"Accept: {ACCEPT}", url],
            capture_output=True, text=True, timeout=5,
        ).stdout
    except (subprocess.SubprocessError, OSError):
        return 0, "", None
    status = 0
    ctype = ""
    clen: int | None = None
    for line in out.splitlines():
        m = re.match(r"HTTP/[12](?:\.\d)?\s+(\d+)", line)
        if m:
            status = int(m.group(1))
        m = re.match(r"content-type:\s*([^\r\n]+)", line, re.I)
        if m:
            ctype = m.group(1).strip()
        m = re.match(r"content-length:\s*(\d+)", line, re.I)
        if m:
            try:
                clen = int(m.group(1))
            except ValueError:
                pass
    return status, ctype, clen


_URL_EFFECTIVE_MARKER = "\n@@URL_EFFECTIVE@@"


def fetch_html(url: str) -> tuple[str, str]:
    """Fetch HTML and return (body, final_url) where final_url is the
    post-redirect URL — needed because a relative <link rel=icon href=
    "./foo"> on a page that 301'd from /bar to /bar/ has to be resolved
    against /bar/, not /bar (urljoin treats the no-trailing-slash form
    as a file and produces a sibling URL instead of a child)."""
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


def html_candidates(html: str, base_url: str):
    """Yields (rel, href) for each icon-related <link> tag."""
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
        yield rel, href


def main() -> None:
    args = json.load(sys.stdin)
    url = args.get("url", "")
    if not url:
        json.dump({"favicons": [], "error": "url required"}, sys.stdout)
        return

    host, path, user_proto = parse_url(url)
    if not host:
        json.dump({"favicons": [], "error": "invalid url"}, sys.stdout)
        return

    local = is_local(host)
    proto = user_proto or ("http" if local else "https")
    seen: set[str] = set()
    favicons: list[dict] = []

    # 1. Common static paths.
    for p, type_id, name in COMMON_PATHS:
        candidate = f"{proto}://{host}{p}"
        status, ctype, clen = curl_head(candidate)
        if status == 200 and ctype.lower().startswith("image/"):
            seen.add(candidate)
            favicons.append({
                "url": candidate,
                "type": type_id,
                "name": name,
                "size": clen,
                "mimeType": ctype,
                "width": None,
                "height": None,
            })

    # 2. HTML <link> tag candidates. Use the final URL after redirects
    # as the urljoin base so relative hrefs on a redirected page resolve
    # correctly (e.g. /container-station → /container-station/).
    html_url = f"{proto}://{host}{path or '/'}"
    html, final_html_url = fetch_html(html_url)
    for rel, candidate in html_candidates(html, final_html_url):
        if candidate in seen:
            continue
        seen.add(candidate)

        if rel == "shortcut icon":
            type_id = "shortcut-icon"
            label = "Shortcut Icon"
        elif "apple-touch" in rel:
            type_id = "apple-touch-icon-html"
            label = "Apple Touch Icon"
        else:
            type_id = "icon"
            label = "Icon"

        if candidate.startswith("data:"):
            mime_m = re.match(r"^data:([^;,]+)", candidate)
            mime = mime_m.group(1) if mime_m else "image/png"
            favicons.append({
                "url": candidate,
                "type": type_id,
                "name": f"{label} (from HTML — Data URI)",
                "size": len(candidate),
                "mimeType": mime,
                "width": None,
                "height": None,
            })
            continue

        status, ctype, clen = curl_head(candidate)
        if status == 200 and ctype.lower().startswith("image/"):
            favicons.append({
                "url": candidate,
                "type": type_id,
                "name": f"{label} (from HTML)",
                "size": clen,
                "mimeType": ctype,
                "width": None,
                "height": None,
            })

    json.dump({"favicons": favicons, "domain": host, "isLocal": local}, sys.stdout)


if __name__ == "__main__":
    main()
