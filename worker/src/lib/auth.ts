// HMAC-signed JWT auth for flame-cf.
//
// The Worker holds one secret — env.ADMIN_PASSWORD. We use it as both:
//   1. the credential the user types into the login form
//   2. the HMAC key for signing tokens
//
// Consequence: rotating ADMIN_PASSWORD instantly invalidates every issued
// token (the signature recomputation will fail with the new key).
//
// Tokens are real JWTs (alg: HS256) so the client's `jwt-decode` still
// works for reading the expiry; the difference from before is that we
// now verify the signature on every gated request.

import type { Context, Next } from "hono";
import type { Env } from "../types";

interface TokenPayload {
  app: "flame-cf";
  iat: number; // issued-at (unix seconds)
  exp: number; // expiry   (unix seconds)
}

const HEADER_B64 = b64urlEncode(
  new TextEncoder().encode(JSON.stringify({ alg: "HS256", typ: "JWT" })),
);

// Mint a signed JWT for the admin.
export async function signToken(
  secret: string,
  durationDays: number,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const payload: TokenPayload = {
    app: "flame-cf",
    iat: now,
    exp: now + Math.max(1, Math.floor(durationDays)) * 86400,
  };
  const payloadB64 = b64urlEncode(
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  const signingInput = `${HEADER_B64}.${payloadB64}`;
  const sig = await hmacSign(secret, signingInput);
  return `${signingInput}.${b64urlEncode(sig)}`;
}

// Verify a token. Returns the payload if signature + expiry are valid,
// otherwise null. We never throw — callers decide how to react.
export async function verifyToken(
  secret: string,
  token: string,
): Promise<TokenPayload | null> {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

  // Recompute the signature over header.payload and constant-time compare.
  const expected = await hmacSign(secret, `${headerB64}.${payloadB64}`);
  const provided = b64urlDecode(sigB64);
  if (!constantTimeEqual(expected, provided)) return null;

  let payload: TokenPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(b64urlDecode(payloadB64)));
  } catch {
    return null;
  }
  if (payload.app !== "flame-cf") return null;
  if (typeof payload.exp !== "number") return null;
  if (Math.floor(Date.now() / 1000) >= payload.exp) return null;
  return payload;
}

// Hono middleware: read the bearer token off "Authorization-Flame"
// (client sends a custom header — see client/src/utility/applyAuth.ts),
// verify it, attach the payload to the request, or reject with 401.
//
// Why "Authorization-Flame" not "Authorization": upstream Flame
// convention; some proxies (incl. some CF configs) strip the standard
// header. Keeping the upstream name means zero client edits.
export async function requireAuth(
  c: Context<{ Bindings: Env }>,
  next: Next,
): Promise<Response | void> {
  if (!c.env.ADMIN_PASSWORD) {
    return c.json({ error: "server missing ADMIN_PASSWORD secret" }, 500);
  }
  const header =
    c.req.header("authorization-flame") ?? c.req.header("authorization") ?? "";
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (!m) return c.json({ error: "missing bearer token" }, 401);
  const token = m[1]!.trim();
  const payload = await verifyToken(c.env.ADMIN_PASSWORD, token);
  if (!payload) return c.json({ error: "invalid or expired token" }, 401);
  await next();
}

// --- base64url + hmac helpers ----------------------------------------

async function hmacSign(secret: string, input: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(input),
  );
  return new Uint8Array(sig);
}

function b64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function b64urlDecode(s: string): Uint8Array {
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}
