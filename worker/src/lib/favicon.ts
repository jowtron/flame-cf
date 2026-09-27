// Edge-native favicon discovery — the fast path for public web hosts.
//
// This is a port of wharf-handlers/{list,extract,proxy}_favicon.py that runs
// entirely inside the Worker. It exists because the wharf path is slow for
// public domains: the Python handler probes the eight candidate paths
// SEQUENTIALLY with a 3s curl timeout each, then the Worker polls wharf for
// the result every 2s on top. Measured on stereo-au: 4.5s for github.com,
// 6.8s for news.ycombinator.com, before the poll rounding.
//
// Here the same probe set runs concurrently from Cloudflare's edge.
//
// What this file deliberately CANNOT do, and why wharf is still wired up:
//   - reach LAN / tailnet / *.local hosts (no route, by design)
//   - skip TLS verification for self-signed certs (fetch() can't)
// Callers route on isLocalHost() and send those to wharf instead.
//
// SECURITY: every function here fetches a URL the caller supplied, from a
// position the caller doesn't have. That's a server-side request forgery
// sink. The guard is assertPublicTarget(), applied to the initial URL AND
// re-applied after every redirect hop — a public URL that 302s to
// 192.168.x.x is the standard bypass. Redirects are followed manually for
// exactly this reason; never switch these fetches back to redirect:"follow".
//
// KNOWN LIMIT: the guard matches on the hostname STRING, and a Worker can't
// resolve DNS itself, so a public-looking name that resolves to a private
// address (192-168-1-1.nip.io, or a rebinding attack) is not caught here.
// That's acceptable only because of where this runs: Cloudflare's network
// has no route to someone's RFC1918 LAN, so the fetch fails at connect. Do
// NOT lift this module into an environment that sits inside a private
// network — on a VPC-resident server the hostname check alone is not enough,
// and you would need to resolve and validate the address before connecting.

const USER_AGENT = "Mozilla/5.0";
const ACCEPT = "image/svg+xml,image/png,image/x-icon,image/*,*/*";

// Ordered best-first, same priority as the Python handler.
const COMMON_PATHS: ReadonlyArray<{ path: string; type: string; name: string }> = [
  { path: "/favicon.svg", type: "svg", name: "SVG Favicon" },
  { path: "/favicon.png", type: "png", name: "PNG Favicon" },
  { path: "/apple-touch-icon.png", type: "apple-touch-icon", name: "Apple Touch Icon" },
  { path: "/apple-touch-icon-180x180.png", type: "apple-touch-icon-180", name: "Apple Touch Icon 180x180" },
  { path: "/apple-touch-icon-152x152.png", type: "apple-touch-icon-152", name: "Apple Touch Icon 152x152" },
  { path: "/apple-touch-icon-120x120.png", type: "apple-touch-icon-120", name: "Apple Touch Icon 120x120" },
  { path: "/apple-touch-icon-precomposed.png", type: "apple-touch-precomposed", name: "Apple Touch Icon (Precomposed)" },
  { path: "/favicon.ico", type: "ico", name: "ICO Favicon" },
];

// Favicons are small. Anything past this is either not an icon or not one
// we want to hold in Worker memory, so the read is capped rather than
// trusting Content-Length (which can lie or be absent).
const MAX_ICON_BYTES = 1_048_576;
const MAX_HTML_BYTES = 2_097_152;
const MAX_REDIRECTS = 5;
const ICON_TIMEOUT_MS = 6_000;
const HTML_TIMEOUT_MS = 8_000;

export interface FaviconCandidate {
  url: string;
  type: string;
  name: string;
  size: number | null;
  mimeType: string | null;
  // Kept for wire-compatibility with the wharf handler's output, which the
  // picker UI already consumes. Neither implementation reads pixel sizes.
  width: null;
  height: null;
}

export interface FaviconBytes {
  found: boolean;
  mime?: string;
  bytes?: Uint8Array;
  sourceUrl?: string;
  error?: string;
}

// ---------------------------------------------------------------------------
// Host classification + SSRF guard
// ---------------------------------------------------------------------------

const PRIVATE_V4 =
  /^(10\.|127\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.|100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.)/;

// Mirrors is_local() in the Python handlers. True means "wharf's problem,
// not ours" — these are the hosts the edge has no route to.
export function isLocalHost(host: string): boolean {
  const h = (host.split(":", 1)[0] ?? "").toLowerCase();
  if (!h) return true;
  if (h === "localhost" || h === "127.0.0.1" || h === "::1") return true;
  if (PRIVATE_V4.test(h)) return true;
  if (h.endsWith(".local") || h.endsWith(".ts.net") || h.endsWith(".internal")) return true;
  // Bare hostnames with no dot ("ts-453be", "nas", "router") are LAN names.
  if (!h.includes(".")) return true;
  // IPv6 literals: loopback, link-local (fe80::/10) and unique-local (fc00::/7).
  const v6 = h.startsWith("[") ? h.slice(1, -1) : h;
  if (v6.includes(":")) {
    const lower = v6.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    if (/^f[cd]/.test(lower) || /^fe[89ab]/.test(lower)) return true;
    // ::ffff:192.168.0.1 style mapped addresses
    const mapped = lower.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped && PRIVATE_V4.test(mapped[1]!)) return true;
  }
  return false;
}

export interface Target {
  host: string; // includes :port when non-default
  path: string | null;
  proto: "http" | "https";
}

export function parseTarget(raw: string): Target | null {
  let candidate = raw.trim();
  if (!candidate) return null;
  if (!/^https?:\/\//i.test(candidate)) candidate = `https://${candidate}`;
  let u: URL;
  try {
    u = new URL(candidate);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  let host = u.hostname;
  if (!host) return null;
  if (u.port && u.port !== "80" && u.port !== "443") host = `${host}:${u.port}`;
  return {
    host,
    path: u.pathname && u.pathname !== "/" ? u.pathname : null,
    proto: u.protocol === "http:" ? "http" : "https",
  };
}

// Raised when the guard refuses a target. Distinct from a network failure so
// callers can report "refused" instead of burying it as "not an image" — a
// swallowed security refusal is indistinguishable from a broken origin, which
// makes both harder to debug.
export class SsrfRefusal extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "SsrfRefusal";
  }
}

// Throws on anything the edge must refuse to fetch. Applied per redirect hop.
function assertPublicTarget(rawUrl: string): URL {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    throw new SsrfRefusal("malformed url");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new SsrfRefusal(`refused scheme: ${u.protocol}`);
  }
  if (isLocalHost(u.hostname)) {
    throw new SsrfRefusal(`refused private host: ${u.hostname}`);
  }
  return u;
}

// ---------------------------------------------------------------------------
// Fetch with manual redirect following + per-hop SSRF re-check
// ---------------------------------------------------------------------------

interface Hopped {
  response: Response;
  finalUrl: string;
}

async function guardedFetch(
  rawUrl: string,
  init: { method?: string; timeoutMs: number },
): Promise<Hopped> {
  let current = assertPublicTarget(rawUrl).toString();

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetch(current, {
      method: init.method ?? "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(init.timeoutMs),
      headers: { "user-agent": USER_AGENT, accept: ACCEPT },
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get("location");
      // Drain so the connection isn't held open by an unread body.
      await res.body?.cancel();
      if (!location) throw new Error(`redirect with no location (${res.status})`);
      // Re-guard AFTER resolving: this is the hop that catches a public URL
      // redirecting into private space.
      current = assertPublicTarget(new URL(location, current).toString()).toString();
      continue;
    }

    return { response: res, finalUrl: current };
  }
  throw new Error("too many redirects");
}

// Read at most maxBytes, then stop. Avoids buffering an unbounded body into
// Worker memory when something serves a video at /favicon.ico.
async function readCapped(res: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error("response exceeds size cap");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

// ---------------------------------------------------------------------------
// MIME sniffing from magic bytes
// ---------------------------------------------------------------------------

function startsWith(bytes: Uint8Array, sig: number[]): boolean {
  if (bytes.length < sig.length) return false;
  return sig.every((b, i) => bytes[i] === b);
}

// Headers for every response that hands icon bytes back on our own origin.
// An SVG can carry <script>. Inside an <img> it never runs, but open the icon
// URL directly and it executes as flame.jderrick.app, where the admin JWT sits
// in localStorage. Any site owner whose favicon we store could then phish that
// token with a link. `sandbox` stops script even when the file is opened as a
// document; icons still render normally as images. Same fix Bitwarden's icon
// service uses, and orgwarden adopted in 3aec959.
export const ICON_RESPONSE_HEADERS: Record<string, string> = {
  "content-security-policy":
    "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox",
  "x-content-type-options": "nosniff",
};

// Never trust Content-Type alone. The Python handlers learned this via
// `file --mime-type`; the same lesson applies here. Tailscale serves an SVG
// with no <?xml prolog that plenty of tools call text/html.
export function sniffImageMime(bytes: Uint8Array): string | null {
  if (bytes.length === 0) return null;
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38])) return "image/gif"; // GIF8{7,9}a
  if (startsWith(bytes, [0x00, 0x00, 0x01, 0x00])) return "image/x-icon";
  if (startsWith(bytes, [0x42, 0x4d])) return "image/bmp";
  if (
    startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    bytes.length >= 12 &&
    bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  // SVG is text, so sniff the head for an <svg root.
  const head = new TextDecoder()
    .decode(bytes.subarray(0, 512))
    .trimStart()
    .toLowerCase();
  if (head.startsWith("<svg") || (head.startsWith("<?xml") && head.includes("<svg"))) {
    return "image/svg+xml";
  }
  if (head.startsWith("<!doctype svg") || head.startsWith("<!-- ") && head.includes("<svg")) {
    return "image/svg+xml";
  }
  return null;
}

// data:[<mediatype>][;base64],<data>
export function decodeDataUri(uri: string): { bytes: Uint8Array; mime: string } | null {
  const m = /^data:([^;,]+)?(;base64)?,([\s\S]*)$/i.exec(uri);
  if (!m) return null;
  const mime = (m[1] ?? "image/png").toLowerCase();
  const payload = m[3] ?? "";
  try {
    if (m[2]) {
      const bin = atob(payload);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return { bytes: out, mime };
    }
    return { bytes: new TextEncoder().encode(decodeURIComponent(payload)), mime };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// HTML <link rel="icon"> extraction
// ---------------------------------------------------------------------------

interface LinkHit {
  rel: string;
  href: string;
}

// HTMLRewriter instead of the Python side's regexes. It handles attribute
// quoting properly, which matters because data: URIs routinely contain
// spaces, quotes and '>' — the naive href regex once truncated a Cloudflare
// login page's inline SVG to "<svg xmlns=" and stored an 11-byte icon.
// rel is a space-separated token list, so match tokens rather than the whole
// string ("alternate icon", "icon shortcut") or a substring. A substring test
// admits "mask-icon", Safari's monochrome pinned-tab SVG, which renders as a
// solid black shape.
function isIconRel(rel: string): boolean {
  return rel
    .split(/\s+/)
    .some((t) => t === "icon" || t.startsWith("apple-touch-icon"));
}

async function linksFromHtml(res: Response): Promise<LinkHit[]> {
  const hits: LinkHit[] = [];
  const rewriter = new HTMLRewriter().on("link", {
    element(el) {
      const rel = el.getAttribute("rel")?.toLowerCase().trim();
      if (!rel || !isIconRel(rel)) return;
      const href = el.getAttribute("href");
      if (!href) return;
      hits.push({ rel, href });
    },
  });
  // The rewriter only runs as the body is consumed.
  const transformed = rewriter.transform(res);
  await readCapped(transformed, MAX_HTML_BYTES).catch(() => new Uint8Array(0));
  return hits;
}

function relPriority(rel: string): number {
  if (rel === "icon") return 1;
  if (rel === "shortcut icon") return 2;
  return 3;
}

function labelFor(rel: string): { type: string; label: string } {
  if (rel === "shortcut icon") return { type: "shortcut-icon", label: "Shortcut Icon" };
  if (rel.includes("apple-touch")) return { type: "apple-touch-icon-html", label: "Apple Touch Icon" };
  return { type: "icon", label: "Icon" };
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// Probe one candidate URL. Returns bytes only if the payload really is an
// image, regardless of what the server claimed.
async function probeIcon(url: string): Promise<{ bytes: Uint8Array; mime: string } | null> {
  try {
    const { response } = await guardedFetch(url, { timeoutMs: ICON_TIMEOUT_MS });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const bytes = await readCapped(response, MAX_ICON_BYTES);
    const mime = sniffImageMime(bytes);
    if (!mime) return null;
    return { bytes, mime };
  } catch (err) {
    if (err instanceof SsrfRefusal) throw err;
    // Ordinary probe failure: 404, timeout, TLS error, unreachable origin.
    // Expected for most of the eight candidates, so it stays quiet.
    return null;
  }
}

// GET, not HEAD. The Python handler HEADs each candidate, but plenty of
// servers mishandle HEAD, and a favicon is a few KB — one GET is both more
// reliable and no slower than HEAD-then-GET.
export async function listFaviconsEdge(
  rawUrl: string,
): Promise<{ favicons: FaviconCandidate[]; domain: string; isLocal: boolean }> {
  const target = parseTarget(rawUrl);
  if (!target) return { favicons: [], domain: "", isLocal: false };

  const origin = `${target.proto}://${target.host}`;
  const seen = new Set<string>();
  const favicons: FaviconCandidate[] = [];

  // All eight common paths at once. This is the whole performance story.
  const probes = await Promise.all(
    COMMON_PATHS.map(async (c) => {
      const url = `${origin}${c.path}`;
      const got = await probeIcon(url).catch(() => null);
      return got ? { ...c, url, ...got } : null;
    }),
  );
  for (const hit of probes) {
    if (!hit) continue;
    seen.add(hit.url);
    favicons.push({
      url: hit.url,
      type: hit.type,
      name: hit.name,
      size: hit.bytes.byteLength,
      mimeType: hit.mime,
      width: null,
      height: null,
    });
  }

  // HTML <link> candidates, resolved against the POST-redirect URL. Resolving
  // against the input URL is the bug the Python side already fixed: urljoin
  // treats a path with no trailing slash as a file, so "./assets/x.svg" on a
  // page that 301s /foo -> /foo/ resolves to a sibling, not a child.
  try {
    const htmlUrl = `${origin}${target.path ?? "/"}`;
    const { response, finalUrl } = await guardedFetch(htmlUrl, { timeoutMs: HTML_TIMEOUT_MS });
    if (response.ok) {
      const links = await linksFromHtml(response);
      links.sort((a, b) => relPriority(a.rel) - relPriority(b.rel));

      const resolved: Array<{ rel: string; url: string }> = [];
      for (const { rel, href } of links) {
        if (href.startsWith("data:")) {
          if (seen.has(href)) continue;
          seen.add(href);
          const decoded = decodeDataUri(href);
          const { type, label } = labelFor(rel);
          favicons.push({
            url: href,
            type,
            name: `${label} (from HTML — Data URI)`,
            size: decoded?.bytes.byteLength ?? href.length,
            mimeType: decoded?.mime ?? "image/png",
            width: null,
            height: null,
          });
          continue;
        }
        let abs: string;
        try {
          abs = new URL(href, finalUrl).toString();
        } catch {
          continue;
        }
        if (seen.has(abs)) continue;
        seen.add(abs);
        resolved.push({ rel, url: abs });
      }

      const htmlHits = await Promise.all(
        resolved.map(async (r) => {
          const got = await probeIcon(r.url).catch(() => null);
          return got ? { ...r, ...got } : null;
        }),
      );
      for (const hit of htmlHits) {
        if (!hit) continue;
        const { type, label } = labelFor(hit.rel);
        favicons.push({
          url: hit.url,
          type,
          name: `${label} (from HTML)`,
          size: hit.bytes.byteLength,
          mimeType: hit.mime,
          width: null,
          height: null,
        });
      }
    } else {
      await response.body?.cancel();
    }
  } catch {
    // No HTML is fine — the common-path hits above may already be enough.
  }

  return { favicons, domain: target.host, isLocal: false };
}

// Fetch one known favicon URL. Backs GET /api/favicon/proxy and the R2 save.
export async function proxyFaviconEdge(rawUrl: string): Promise<FaviconBytes> {
  if (rawUrl.startsWith("data:")) {
    const decoded = decodeDataUri(rawUrl);
    if (!decoded) return { found: false, error: "invalid data uri" };
    return { found: true, mime: decoded.mime, bytes: decoded.bytes };
  }
  try {
    const got = await probeIcon(rawUrl);
    if (!got) return { found: false, error: "not an image" };
    return { found: true, mime: got.mime, bytes: got.bytes, sourceUrl: rawUrl };
  } catch (err) {
    if (err instanceof SsrfRefusal) return { found: false, error: `refused: ${err.message}` };
    return { found: false, error: String(err) };
  }
}

// Best single favicon for a page URL. Backs the auto-extract on app save.
// Priority order matches the Python handler: common paths first (already in
// best-first order), then HTML links, then Google's s2 service.
export async function extractFaviconEdge(rawUrl: string): Promise<FaviconBytes> {
  const target = parseTarget(rawUrl);
  if (!target) return { found: false, error: "invalid url" };

  const listed = await listFaviconsEdge(rawUrl);
  for (const candidate of listed.favicons) {
    if (candidate.url.startsWith("data:")) {
      const decoded = decodeDataUri(candidate.url);
      if (decoded) {
        return { found: true, mime: decoded.mime, bytes: decoded.bytes, sourceUrl: candidate.url };
      }
      continue;
    }
    const got = await probeIcon(candidate.url).catch(() => null);
    if (got) {
      return { found: true, mime: got.mime, bytes: got.bytes, sourceUrl: candidate.url };
    }
  }

  // Last resort, public hosts only — which is all we ever handle here.
  const google = `https://www.google.com/s2/favicons?domain=${encodeURIComponent(target.host)}&sz=128`;
  const got = await probeIcon(google).catch(() => null);
  if (got) return { found: true, mime: got.mime, bytes: got.bytes, sourceUrl: google };

  return { found: false };
}
