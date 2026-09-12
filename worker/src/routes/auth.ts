import { Hono } from "hono";
import type { Env } from "../types";
import { signToken, verifyToken } from "../lib/auth";

export const auth = new Hono<{ Bindings: Env }>();

// flame-cf used to sit behind Cloudflare Access; the Worker accepted any
// password and minted an alg:none JWT. Now that Access is being retired
// in favour of public-read / admin-write, this route does the real check.
//
// Threat model: brute-force the password from the open internet. With a
// strong password and no rate limiting, that's still expensive — but
// adding fail2ban-style throttling later is a nice-to-have. The Worker
// itself has no per-IP state so any throttling needs a KV/D1 counter.

// POST /api/auth  { password, duration? }
//   200: { data: { token } }
//   401: bad password
auth.post("/", async (c) => {
  if (!c.env.ADMIN_PASSWORD) {
    return c.json({ error: "server missing ADMIN_PASSWORD secret" }, 500);
  }

  // Throttle before touching the password. Keyed on the client IP that
  // Cloudflare resolved, which a caller can't forge (unlike X-Forwarded-For).
  // Every attempt counts, success included — 5/min is far above what a human
  // login needs and far below what guessing needs.
  const ip = c.req.header("cf-connecting-ip") ?? "unknown";
  const { success: allowed } = await c.env.AUTH_RATE_LIMIT.limit({ key: ip });
  if (!allowed) {
    return c.json({ error: "too many attempts, wait a minute" }, 429);
  }

  const body = await c.req.json<{ password?: string; duration?: string }>();
  if (!body?.password || body.password !== c.env.ADMIN_PASSWORD) {
    return c.json({ error: "invalid password" }, 401);
  }
  // Client sends `duration: "14"` (days) from the login form. Default 30.
  const days = Number(body.duration ?? 30);
  const token = await signToken(
    c.env.ADMIN_PASSWORD,
    Number.isFinite(days) && days > 0 ? days : 30,
  );
  return c.json({ data: { token } });
});

// POST /api/auth/validate  { token }
// Used by the client's autoLogin on page load to check whether a stored
// token is still good. We respond identically to upstream Flame:
//   200 + { data: { token: { isValid: true } } } if valid
//   401                                          if not
auth.post("/validate", async (c) => {
  if (!c.env.ADMIN_PASSWORD) {
    return c.json({ error: "server missing ADMIN_PASSWORD secret" }, 500);
  }
  const body = await c.req.json<{ token?: string }>().catch(() => null);
  const token = body?.token ?? "";
  const payload = await verifyToken(c.env.ADMIN_PASSWORD, token);
  if (!payload) return c.json({ error: "invalid or expired token" }, 401);
  return c.json({ data: { token: { isValid: true } } });
});
