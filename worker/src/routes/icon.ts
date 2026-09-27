import { Hono } from "hono";
import type { Env } from "../types";
import { getApp, updateApp } from "../lib/db";
import { extractFavicon } from "./favicon";
import { requireAuth } from "../lib/auth";
import { ICON_RESPONSE_HEADERS, sniffImageMime } from "../lib/favicon";

export const icon = new Hono<{ Bindings: Env }>();

const EXT_BY_MIME: Record<string, string> = {
  "image/svg+xml": "svg",
  "image/png": "png",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

function extForMime(mime: string): string {
  return EXT_BY_MIME[mime] ?? "ico";
}

// 12-hex-char prefix of SHA-256 — 48 bits, ample for our scale, keeps
// URLs short. Collision risk for a single app's icon history is
// effectively nil.
async function hashBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 6; i++) hex += view[i]!.toString(16).padStart(2, "0");
  return hex;
}

// Content-addressed R2 key. Format: `icons/<appId>-<hash12>.<ext>`.
// Stable for the same bytes; changes when an app's icon changes, which
// lets us send `Cache-Control: max-age=1y, immutable` without ever
// serving a stale icon.
async function putAppIcon(
  env: Env,
  appId: number,
  bytes: Uint8Array,
  mime: string,
): Promise<string> {
  const hash = await hashBytes(bytes);
  const ext = extForMime(mime);
  const key = `icons/${appId}-${hash}.${ext}`;

  const existing = await getApp(env, appId);
  const oldKey = existing?.iconR2Key ?? null;
  if (oldKey === key) return key;

  await env.ICONS.put(key, bytes, {
    httpMetadata: { contentType: mime },
  });

  // Best-effort cleanup of the previous icon. R2 has no "rename" so the
  // delete is separate; .catch swallows the rare case where the object
  // was already gone.
  if (oldKey) {
    await env.ICONS.delete(oldKey).catch(() => {});
  }

  return key;
}

// Serve a stored icon. R2 keys are content-addressed, so we serve with
// year-long immutable caching — the URL changes whenever the icon does.
icon.get("/:key{.+}", async (c) => {
  const key = c.req.param("key");
  const obj = await c.env.ICONS.get(key);
  if (!obj) return c.json({ error: "not found" }, 404);

  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("cache-control", "public, max-age=31536000, immutable");
  for (const [k, v] of Object.entries(ICON_RESPONSE_HEADERS)) headers.set(k, v);
  return new Response(obj.body, { headers });
});

// Manual upload — user-selected file from the icon picker UI.
icon.post("/upload", requireAuth, async (c) => {
  const form = await c.req.formData();
  const file = form.get("file");
  const appIdRaw = form.get("appId");
  if (!file || typeof file === "string" || typeof (file as Blob).stream !== "function") {
    return c.json({ error: "file required" }, 400);
  }

  // The browser-supplied type is whatever the file picker says. Sniff instead,
  // so nothing that isn't an image ever gets stored and served on our origin.
  const bytes = new Uint8Array(await (file as Blob).arrayBuffer());
  const mime = sniffImageMime(bytes);
  if (!mime) return c.json({ error: "not an image" }, 400);

  if (appIdRaw) {
    const appId = Number(appIdRaw);
    const key = await putAppIcon(c.env, appId, bytes, mime);
    await updateApp(c.env, appId, { iconR2Key: key, icon: key });
    return c.json({ data: { key } });
  }

  // Orphan upload (no app row to attach to yet) — fall back to a
  // hash-only key. Caller is responsible for persisting the key.
  const ext = extForMime(mime);
  const hash = await hashBytes(bytes);
  const key = `icons/orphan-${hash}.${ext}`;
  await c.env.ICONS.put(key, bytes, { httpMetadata: { contentType: mime } });
  return c.json({ data: { key } });
});

// Worker-internal helper invoked from POST /api/apps after a successful insert.
//
// extractFavicon() picks its own backend per host: public web resolves at the
// edge in parallel, LAN/tailnet goes to wharf. See routes/favicon.ts.
export async function extractAndStoreFavicon(
  env: Env,
  appId: number,
  url: string,
): Promise<void> {
  const got = await extractFavicon(env, url);
  if (!got.found || !got.bytes || !got.mime) return;

  const key = await putAppIcon(env, appId, got.bytes, got.mime);

  await updateApp(env, appId, {
    iconR2Key: key,
    icon: key,
    faviconUrl: got.sourceUrl ?? null,
  });
}

// Manual re-extract — useful when the user updates an app's URL.
icon.post("/extract", requireAuth, async (c) => {
  const { appId, url } = await c.req.json<{ appId: number; url: string }>();
  if (!appId || !url) return c.json({ error: "appId and url required" }, 400);

  await extractAndStoreFavicon(c.env, appId, url);
  return c.json({ data: { ok: true } });
});
