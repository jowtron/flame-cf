import { Hono } from "hono";
import type { Env } from "./types";
import { apps } from "./routes/apps";
import { auth } from "./routes/auth";
import { config } from "./routes/config";
import { favicon } from "./routes/favicon";
import { icon } from "./routes/icon";

const app = new Hono<{ Bindings: Env }>();

app.get("/api/health", (c) => c.json({ ok: true }));

app.route("/api/apps", apps);
app.route("/api/auth", auth);
app.route("/api/config", config);
app.route("/api/favicon", favicon);
app.route("/api/icon", icon);

app.onError((err, c) => {
  console.error(err);
  return c.json({ error: err.message ?? "internal error" }, 500);
});

app.notFound((c) => c.json({ error: "not found" }, 404));

export default app;
