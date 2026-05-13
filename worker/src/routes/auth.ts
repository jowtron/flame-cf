import { Hono } from "hono";
import type { Env } from "../types";

export const auth = new Hono<{ Bindings: Env }>();

// flame-cf's security model is "Cloudflare Access in front of the Worker."
// The Worker itself does NOT verify auth on its data endpoints —
// /api/apps, /api/config, /api/icon/* are all open at the Worker level.
// Whoever reaches the Worker has already cleared Access.
//
// The original Flame React client has its own password gate that hides
// admin UI behind an "isAuthenticated" flag. Without an auth backend
// that flag stays false and the Settings panel stays locked. These
// stubs satisfy the client's auth shape so the admin UI unlocks.
//
// SECURITY NOTE: deploy Cloudflare Access before relying on this. With
// Access in front + email-allowlist policy, only authorized users ever
// reach this Worker, so accepting any password is harmless. Without
// Access, the URL is open to the internet and anyone who guesses or
// finds it can flip the admin gate.

// Build a non-signed JWT-shaped token so the client's `jwt-decode` +
// expiration interval check (App.tsx) is happy. Format:
// `header.payload.` (alg: "none", far-future exp). Three dot-separated
// base64 segments — the trailing empty signature is intentional.
function issueToken(durationDays = 30): string {
  const now = Math.floor(Date.now() / 1000);
  const enc = (obj: unknown): string =>
    btoa(JSON.stringify(obj))
      .replace(/=+$/, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");

  const header = enc({ alg: "none", typ: "JWT" });
  const payload = enc({
    app: "flame-cf",
    iat: now,
    exp: now + durationDays * 86400,
  });
  return `${header}.${payload}.`;
}

// POST /api/auth — original Flame's login. Any password is accepted.
auth.post("/", async (c) => {
  return c.json({ data: { token: issueToken() } });
});

// POST /api/auth/validate — original Flame's auto-login on page load.
// Returns 200 unconditionally so the client treats the stored token as
// valid and immediately fetches admin-only data.
auth.post("/validate", async (c) => {
  return c.json({ data: { token: { isValid: true } } });
});
