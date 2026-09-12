import { Hono } from "hono";
import type { Env } from "../types";
import { getConfig, setConfig } from "../lib/db";
import { requireAuth } from "../lib/auth";

export const config = new Hono<{ Bindings: Env }>();

config.get("/", async (c) => {
  return c.json({ data: await getConfig(c.env) });
});

config.put("/", requireAuth, async (c) => {
  const patch = await c.req.json<Record<string, unknown>>();
  if (!patch || typeof patch !== "object") {
    return c.json({ error: "object body required" }, 400);
  }
  await setConfig(c.env, patch);
  return c.json({ data: await getConfig(c.env) });
});
