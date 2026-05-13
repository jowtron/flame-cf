import { Hono } from "hono";
import type { Env } from "../types";
import { runHandler } from "../lib/wharf";

export const favicon = new Hono<{ Bindings: Env }>();

// The picker UI flow:
//   GET  /api/favicon/all   → wharf:list_favicons   → candidate grid
//   GET  /api/favicon/proxy → wharf:proxy_favicon   → thumbnail bytes
//   POST /api/favicon/save  → wharf:proxy_favicon + R2.put → returns
//                              /api/icon/<key> path for AppForm
//
// All three reach the open internet (and self-signed local services) via
// wharf because the Worker can't run `curl -k`. /proxy + /save share the
// same proxy_favicon handler — different post-processing in the Worker.

interface ProxyResult {
  found: boolean;
  mime?: string;
  data_b64?: string;
  error?: string;
}

interface ListResult {
  favicons: Array<{
    url: string;
    type: string;
    name: string;
    size: number | null;
    mimeType: string | null;
    width: number | null;
    height: number | null;
  }>;
  domain?: string;
  isLocal?: boolean;
}

const EXT_BY_MIME: Record<string, string> = {
  "image/svg+xml": "svg",
  "image/png": "png",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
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

// GET /api/favicon/all?url=<page-url>
// Returns the picker's candidate list. Pure pass-through of list_favicons.
favicon.get("/all", async (c) => {
  const url = c.req.query("url");
  if (!url) return c.json({ error: "url parameter required" }, 400);

  try {
    const result = await runHandler<ListResult>(
      c.env,
      "list_favicons",
      { url },
      { maxWaitMs: 25_000 },
    );
    return c.json(result);
  } catch (err) {
    console.error("list_favicons failed:", err);
    return c.json({ favicons: [], error: String(err) }, 500);
  }
});

// GET /api/favicon/proxy?url=<favicon-url>
// Streams the favicon bytes through the Worker (browser can't follow self-
// signed certs; wharf can). Used for thumbnail previews in the picker grid.
favicon.get("/proxy", async (c) => {
  const url = c.req.query("url");
  if (!url) return c.json({ error: "url parameter required" }, 400);

  try {
    const result = await runHandler<ProxyResult>(
      c.env,
      "proxy_favicon",
      { url },
      { maxWaitMs: 15_000 },
    );
    if (!result.found || !result.data_b64 || !result.mime) {
      return c.json({ error: result.error ?? "fetch failed" }, 404);
    }
    const bytes = b64ToBytes(result.data_b64);
    return new Response(bytes, {
      headers: {
        "content-type": result.mime,
        // Picker is admin-only & low-frequency. 1 day is plenty; if the
        // user wants a fresh probe, they re-open the modal.
        "cache-control": "public, max-age=86400",
      },
    });
  } catch (err) {
    console.error("proxy_favicon failed:", err);
    return c.json({ error: String(err) }, 500);
  }
});

// POST /api/favicon/save { faviconUrl }
// User picked a candidate. Fetch its bytes through wharf, store in R2,
// return the /api/icon/<key> path. The AppForm then submits that path as
// `faviconUrl` on the new/updated app row.
//
// The key is hash-only (not appId-prefixed) because at picker time the
// app may not have an id yet (creating a new one). Content-addressed
// either way — duplicate icons collapse onto the same key.
favicon.post("/save", async (c) => {
  const { faviconUrl } = await c.req.json<{ faviconUrl?: string }>();
  if (!faviconUrl) return c.json({ error: "faviconUrl required" }, 400);

  try {
    const result = await runHandler<ProxyResult>(
      c.env,
      "proxy_favicon",
      { url: faviconUrl },
      { maxWaitMs: 15_000 },
    );
    if (!result.found || !result.data_b64 || !result.mime) {
      return c.json({ error: result.error ?? "fetch failed" }, 400);
    }

    const bytes = b64ToBytes(result.data_b64);
    const hash = await hashHex12(bytes);
    const ext = EXT_BY_MIME[result.mime] ?? "ico";
    const key = `icons/picked-${hash}.${ext}`;

    await c.env.ICONS.put(key, bytes, {
      httpMetadata: { contentType: result.mime },
    });

    // Match upstream's contract: client sets formData.faviconUrl to this
    // and the AppForm POSTs it back on save.
    return c.json({ path: `/api/icon/${key}` });
  } catch (err) {
    console.error("favicon save failed:", err);
    return c.json({ error: String(err) }, 500);
  }
});
