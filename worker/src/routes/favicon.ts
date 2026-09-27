import { Hono } from "hono";
import type { Env } from "../types";
import { runHandler } from "../lib/wharf";
import { requireAuth } from "../lib/auth";
import {
  ICON_RESPONSE_HEADERS,
  extractFaviconEdge,
  isLocalHost,
  listFaviconsEdge,
  parseTarget,
  proxyFaviconEdge,
  type FaviconBytes,
} from "../lib/favicon";

export const favicon = new Hono<{ Bindings: Env }>();

// Still gated. The edge path made these cheap but not free, and the wharf
// path still reaches a box on the home LAN — an anonymous caller must never
// be able to point that at arbitrary URLs.
favicon.use("*", requireAuth);

// Two backends, picked per request by host:
//
//   public web  → lib/favicon.ts, fetched straight from the edge, in parallel
//   LAN/tailnet → wharf handlers on a node that can actually route there
//
// The split exists because each can do something the other can't. The edge
// has no route to 192.168.x or *.ts.net and can't skip TLS verification for
// self-signed certs; wharf can do both, but pays a tunnel hop, a 2s result
// poll, and probes its eight candidate paths sequentially with a 3s timeout
// each. Measured against public domains the edge path is 4-7x faster.
//
// isLocalHost() is the same classification the Python handlers use, so a
// host that would have worked before still routes to the backend that can
// serve it.

const EXT_BY_MIME: Record<string, string> = {
  "image/svg+xml": "svg",
  "image/png": "png",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
};

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hashHex12(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 6; i++) hex += view[i]!.toString(16).padStart(2, "0");
  return hex;
}

// True when the URL names a host only wharf can reach. A URL we can't parse
// is treated as local so it takes the more capable path rather than being
// rejected outright.
function needsWharf(rawUrl: string): boolean {
  if (rawUrl.startsWith("data:")) return false;
  const target = parseTarget(rawUrl);
  if (!target) return true;
  return isLocalHost(target.host);
}

// Normalise the wharf handler's base64 reply into the same shape the edge
// helpers return, so callers below don't branch twice.
function fromWharf(result: {
  found?: boolean;
  mime?: string;
  data_b64?: string;
  source_url?: string;
  error?: string;
}): FaviconBytes {
  if (!result.found || !result.data_b64 || !result.mime) {
    return { found: false, error: result.error ?? "fetch failed" };
  }
  return {
    found: true,
    mime: result.mime,
    bytes: b64ToBytes(result.data_b64),
    sourceUrl: result.source_url,
  };
}

async function fetchFavicon(env: Env, url: string): Promise<FaviconBytes> {
  if (!needsWharf(url)) return proxyFaviconEdge(url);
  const result = await runHandler(env, "proxy_favicon", { url }, { maxWaitMs: 15_000 });
  return fromWharf(result);
}

// GET /api/favicon/all?url=<page-url>
// Candidate list for the picker grid.
favicon.get("/all", async (c) => {
  const url = c.req.query("url");
  if (!url) return c.json({ error: "url parameter required" }, 400);

  try {
    if (!needsWharf(url)) {
      return c.json(await listFaviconsEdge(url));
    }
    const result = await runHandler(c.env, "list_favicons", { url }, { maxWaitMs: 25_000 });
    return c.json(result);
  } catch (err) {
    console.error("list_favicons failed:", err);
    return c.json({ favicons: [], error: String(err) }, 500);
  }
});

// GET /api/favicon/proxy?url=<favicon-url>
// Thumbnail bytes for the picker grid.
favicon.get("/proxy", async (c) => {
  const url = c.req.query("url");
  if (!url) return c.json({ error: "url parameter required" }, 400);

  try {
    const got = await fetchFavicon(c.env, url);
    if (!got.found || !got.bytes || !got.mime) {
      return c.json({ error: got.error ?? "fetch failed" }, 404);
    }
    return new Response(got.bytes, {
      headers: {
        "content-type": got.mime,
        // Admin-only and low-frequency. A day is plenty; reopening the modal
        // re-probes anyway.
        "cache-control": "public, max-age=86400",
        ...ICON_RESPONSE_HEADERS,
      },
    });
  } catch (err) {
    console.error("proxy_favicon failed:", err);
    return c.json({ error: String(err) }, 500);
  }
});

// POST /api/favicon/save { faviconUrl }
// Persist a picked favicon to R2 and hand back the /api/icon/<key> path the
// AppForm submits as `faviconUrl`.
//
// Key is hash-only, not appId-prefixed: at picker time a new app has no id
// yet. Content-addressed either way, so duplicate icons collapse onto one key.
favicon.post("/save", async (c) => {
  const { faviconUrl } = await c.req.json<{ faviconUrl?: string }>();
  if (!faviconUrl) return c.json({ error: "faviconUrl required" }, 400);

  try {
    const got = await fetchFavicon(c.env, faviconUrl);
    if (!got.found || !got.bytes || !got.mime) {
      return c.json({ error: got.error ?? "fetch failed" }, 400);
    }

    const hash = await hashHex12(got.bytes);
    const ext = EXT_BY_MIME[got.mime] ?? "ico";
    const key = `icons/picked-${hash}.${ext}`;

    await c.env.ICONS.put(key, got.bytes, { httpMetadata: { contentType: got.mime } });

    return c.json({ path: `/api/icon/${key}` });
  } catch (err) {
    console.error("favicon save failed:", err);
    return c.json({ error: String(err) }, 500);
  }
});

// Shared by icon.ts for the auto-extract on app save.
export async function extractFavicon(env: Env, url: string): Promise<FaviconBytes> {
  if (!needsWharf(url)) return extractFaviconEdge(url);
  const result = await runHandler(env, "extract_favicon", { url }, { maxWaitMs: 20_000 });
  return fromWharf(result);
}
