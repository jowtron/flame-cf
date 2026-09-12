import { Hono } from "hono";
import type { Env, AppInput } from "../types";
import { createApp, deleteApp, getApp, listApps, reorderApps, updateApp } from "../lib/db";
import { extractAndStoreFavicon } from "./icon";
import { requireAuth } from "../lib/auth";

export const apps = new Hono<{ Bindings: Env }>();

apps.get("/", async (c) => {
  return c.json({ data: await listApps(c.env) });
});

apps.get("/:id{[0-9]+}", async (c) => {
  const id = Number(c.req.param("id"));
  const app = await getApp(c.env, id);
  if (!app) return c.json({ error: "not found" }, 404);
  return c.json({ data: app });
});

apps.post("/", requireAuth, async (c) => {
  const body = await c.req.json<AppInput & { autoFetchIcon?: boolean }>();
  if (!body?.name || !body?.url) {
    return c.json({ error: "name and url required" }, 400);
  }

  // If the picker UI already stored an icon via POST /api/favicon/save, the
  // form arrives with faviconUrl = "/api/icon/icons/picked-<hash>.<ext>".
  // Hoist the R2 key into the `icon` and `iconR2Key` columns so AppCard's
  // image-render branch handles it the same way as auto-extract.
  const pickedKey = pickedR2Key(body.faviconUrl);
  if (pickedKey) {
    body.icon = pickedKey;
    body.iconR2Key = pickedKey;
  }

  const created = await createApp(c.env, body);

  // Fire-and-forget favicon extraction so the create response is snappy.
  // Skip it if the picker already chose one — re-extracting would clobber
  // the user's choice.
  if (body.autoFetchIcon !== false && !pickedKey) {
    c.executionCtx.waitUntil(
      extractAndStoreFavicon(c.env, created.id, created.url).catch((err) => {
        console.error(`favicon extract failed for app ${created.id}:`, err);
      }),
    );
  }

  return c.json({ data: created }, 201);
});

// /api/favicon/save returns paths like "/api/icon/icons/picked-<hash>.<ext>".
// Return the R2 key portion ("icons/picked-...") if the input matches that
// shape, otherwise null (which means the faviconUrl is an external URL or
// a user-typed value we shouldn't touch).
function pickedR2Key(faviconUrl: string | null | undefined): string | null {
  if (!faviconUrl) return null;
  const m = faviconUrl.match(/^\/api\/icon\/(icons\/[A-Za-z0-9._-]+)$/);
  return m?.[1] ?? null;
}

apps.put("/reorder", requireAuth, async (c) => {
  const body = await c.req.json<{ ids: number[] }>();
  if (!Array.isArray(body?.ids)) return c.json({ error: "ids array required" }, 400);
  await reorderApps(c.env, body.ids);
  return c.json({ data: { ok: true } });
});

apps.put("/:id{[0-9]+}", requireAuth, async (c) => {
  const id = Number(c.req.param("id"));
  const patch = await c.req.json<Partial<AppInput>>();

  // Same hoist as POST: if the picker chose a favicon, the form arrives
  // with faviconUrl = "/api/icon/icons/picked-<hash>.<ext>". AppCard's
  // render order checks `icon` first, so unless we copy the R2 key into
  // `icon` + `iconR2Key`, the card keeps showing the old icon (typically
  // the "cancel" Materialize glyph placeholder) and ignores the new
  // favicon entirely.
  const pickedKey = pickedR2Key(patch.faviconUrl);
  if (pickedKey) {
    patch.icon = pickedKey;
    patch.iconR2Key = pickedKey;
  }

  const updated = await updateApp(c.env, id, patch);
  if (!updated) return c.json({ error: "not found" }, 404);
  return c.json({ data: updated });
});

apps.delete("/:id{[0-9]+}", requireAuth, async (c) => {
  const id = Number(c.req.param("id"));
  const removed = await deleteApp(c.env, id);
  if (!removed) return c.json({ error: "not found" }, 404);

  // Best-effort cleanup of R2 icon blob if one was stored.
  if (removed.iconR2Key) {
    c.executionCtx.waitUntil(c.env.ICONS.delete(removed.iconR2Key).catch(() => {}));
  }

  return c.json({ data: removed });
});
