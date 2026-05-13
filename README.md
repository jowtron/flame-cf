# flame-cf

Flame port to Cloudflare Workers + D1 + R2, with a wharf daemon on a VPS
handling outbound HTTP (favicon extraction, picker, etc.) so Workers can
reach Tailnet/LAN-only services.

Wharf is a small Go daemon that runs sandboxed handler scripts on a VPS
and exposes them over HTTP. The Worker calls it via a Cloudflare Workers
VPC service binding. See `wharf-handlers/` for the three Python scripts
this project ships.

**v1 scope:** apps + config + favicon. Bookmarks, categories, themes,
queries, weather, and the weather WebSocket are deliberately out — their
API endpoints 404 silently and the corresponding UI sections stay empty.

## Architecture

```
browser ── CF Access (Google IdP) ── Worker
                                      │  /api/* and SPA assets
                                      ├── D1   (apps, config)
                                      ├── R2   (icon blobs, content-addressed, 1y immutable)
                                      └── env.WHARF.fetch(...)   ← Workers VPC binding
                                          (CF edge ──> cloudflared tunnel
                                                  ──> wharfd on VPS :8091)
                                              ├── extract_favicon.py   (auto on app save)
                                              ├── list_favicons.py     (picker grid)
                                              └── proxy_favicon.py     (thumbnail + save)
```

The Worker has no auth on its data endpoints. Cloudflare Access is the
real gate; whoever reaches the Worker has already passed it. The
React client's "password gate" is satisfied by a stub in
`worker/src/routes/auth.ts` that accepts any password.

## Layout

```
flame-cf/
├── schema.sql               D1 schema (apps + config seed)
├── client/                  Vite React (forked from flame/client/)
│   ├── src/...
│   └── dist/                Vite build output, served via [assets]
├── worker/
│   ├── wrangler.toml        D1, R2, VPC binding, [assets] config
│   ├── package.json
│   ├── tsconfig.json
│   └── src/
│       ├── index.ts         Hono app, route mounting
│       ├── types.ts         Env + AppRow (snake_case) + App (camelCase)
│       ├── lib/
│       │   ├── db.ts        D1 helpers + rowToApp mapper
│       │   └── wharf.ts     /run-async + poll via env.WHARF.fetch
│       └── routes/
│           ├── apps.ts      GET/POST/PUT/DELETE/reorder
│           ├── auth.ts      stub: any password → JWT-shaped token
│           ├── config.ts    GET/PUT
│           └── icon.ts      serve R2, upload, extract via wharf, content-addressed keys
└── wharf-handlers/
    ├── extract_favicon.py   Python port of Flame's favicon route
    └── extract_favicon.yaml manifest (async-only, 25s timeout)
```

## Routes

| Method | Path | Notes |
|--------|------|-------|
| GET    | `/api/health`        | liveness |
| GET    | `/api/apps`          | list (camelCase, real booleans) |
| POST   | `/api/apps`          | create — fires favicon extract via `waitUntil` |
| GET    | `/api/apps/:id`      | single |
| PUT    | `/api/apps/:id`      | update |
| PUT    | `/api/apps/reorder`  | body `{ids: [...]}` |
| DELETE | `/api/apps/:id`      | also drops R2 icon |
| GET    | `/api/config`        | flat JSON object |
| PUT    | `/api/config`        | merge patch |
| GET    | `/api/icon/:key{.+}` | serve R2 blob (1y immutable) |
| POST   | `/api/icon/upload`   | `multipart/form-data` `file` + optional `appId` |
| POST   | `/api/icon/extract`  | `{appId, url}` — re-run wharf extraction |
| GET    | `/api/favicon/all`   | candidate list — `wharf:list_favicons` |
| GET    | `/api/favicon/proxy` | thumbnail bytes — `wharf:proxy_favicon` |
| POST   | `/api/favicon/save`  | persist a picked favicon to R2 |
| POST   | `/api/auth`          | stub: any password → JWT-shape token (Access is the real gate) |
| POST   | `/api/auth/validate` | stub: always 200 |
| GET    | `/*` (everything else) | SPA assets from `client/dist`; SPA fallback for client-router paths |

`run_worker_first = ["/api/*"]` in `wrangler.toml` ensures unknown
API paths return JSON 404 instead of the SPA shell.

## Setup

### 1. D1 + R2

```sh
cd worker
npm install
npx wrangler d1 create flame-cf
# copy database_id into wrangler.toml
npx wrangler r2 bucket create flame-cf-icons
npm run db:migrate
```

### 2. Wharf on the VPS

Assumes wharfd is already running (`/srv/wharf/bin/wharfd`, listening on
`:8091` as user `wharf`).

```sh
# Project + handlers
ssh root@<vps> 'mkdir -p /srv/wharf/projects/flame/handlers'
cat > /srv/wharf/projects/flame/project.toml <<'EOF'
name = "flame"
description = "favicon backend for flame-cf"
max_queue_depth = 16
[slots]
total = 2
EOF
scp wharf-handlers/*.py wharf-handlers/*.yaml \
    root@<vps>:/srv/wharf/projects/flame/handlers/
ssh root@<vps> '
  chmod +x /srv/wharf/projects/flame/handlers/*.py
  chown -R wharf:wharf /srv/wharf/projects/flame
  /srv/wharf/bin/wharf reload-projects
'

# Sole-project credential
ssh root@<vps> '/srv/wharf/bin/wharf cred add --name flame-worker --projects flame --notes "flame-cf Worker"'
# print "flame-worker.SECRETHERE" once — save it for step 3

# Cred file ownership gotcha — wharf cred add writes as SSH user; wharfd needs wharf:wharf
ssh root@<vps> '
  chown wharf:wharf /srv/wharf/state/credentials/flame-worker.yaml
  chmod 600 /srv/wharf/state/credentials/flame-worker.yaml
  /srv/wharf/bin/wharf reload-credentials
'
```

Optionally Tailscale subnet-router on the VPS so the handler can reach
home-LAN apps for favicons:

```sh
ssh root@<vps> 'tailscale up --advertise-routes=192.168.1.0/24'
# Then approve the route in the Tailscale admin console
```

### 3. VPC binding + secrets + deploy

The Worker reaches wharf via a Cloudflare Workers **VPC service**
binding — NOT a `[[services]]` binding (that's Worker-to-Worker).
Setup is a one-time step in the CF dashboard:

1. **Zero Trust → Networks → Tunnels → `<your-tunnel>` → register VPC service**,
   pointing at `http://localhost:8091`. Note the assigned UUID.
2. Put the UUID in `worker/wrangler.toml`:

   ```toml
   [[vpc_services]]
   binding    = "WHARF"
   service_id = "<uuid-from-dashboard>"
   remote     = true
   ```

   ⚠️ **Requires wrangler v4+.** v3 silently drops `vpc_services` as an
   unknown field, the deploy succeeds, and `env.WHARF` is undefined at
   runtime. The package.json here pins `wrangler@^4`.

3. Push the wharf token + deploy:

   ```sh
   cd worker
   npx wrangler secret put WHARF_TOKEN
   # paste flame-worker.SECRETHERE from step 2
   npx wrangler deploy
   ```

   The deploy output lists every binding; verify you see:
   `env.WHARF (<uuid>)  VPC Service`. If you don't, the binding didn't take.

### 4. Cloudflare Access

In the Zero Trust dashboard (one.dash.cloudflare.com):

1. **Settings → Team domain** — pick one if not yet set
   (e.g. `<your-team>.cloudflareaccess.com`)
2. **Access controls → Authentication → Login methods → Add new** → Google.
   - The "one-click Login with Google" preset has been removed; bring
     your own OAuth credentials from Google Cloud Console.
   - In Google Cloud Console: APIs & Services → Credentials → Create
     OAuth client ID (Web application). Redirect URI:
     `https://<team-domain>/cdn-cgi/access/callback`
   - Copy Client ID + Client Secret into Cloudflare's "App ID" and
     "Client secret" fields. Test.
   - For a single-user dashboard, **One-time PIN** is a simpler
     alternative — no Google Cloud Console required, code emailed
     on each fresh login.
3. **Access controls → Applications → Add → Self-hosted**:
   - Public hostname: `flame-cf.<your-account>.workers.dev`
   - Session duration: 24h or 7d (cookie lifetime → "instant new tab"
     window before re-login)
   - Identity providers: tick Google (or PIN)
4. **Add policy** on the application:
   - Action: Allow
   - Include → Emails → `you@example.com` (lowercase)

Test in incognito: visiting the Worker URL should redirect through
Access → Google → land on Flame.

### 5. Client

Already shipped. The Vite React app lives under `client/`. The
`worker/wrangler.toml` `[assets]` block serves `client/dist/` with
SPA fallback. To rebuild:

```sh
npm install --prefix client
npm run build --prefix client
cd worker && npx wrangler deploy
```

Client changes vs upstream `flame/client/`:

- `/uploads/${icon}` → `/api/icon/${icon}` in `AppCard`, `AppTable`,
  `BookmarkCard`, `BookmarksTable`.
- Otherwise unchanged. Bookmarks/categories/themes/queries/weather
  endpoints 404 silently and those sections stay empty.

## Smoke test

```sh
URL=https://flame-cf.<your-account>.workers.dev
curl "$URL/api/health"                                       # {"ok":true}
curl "$URL/api/apps"                                         # camelCase rows
curl -X POST "$URL/api/apps" -H 'content-type: application/json' \
  -d '{"name":"GitHub","url":"https://github.com"}'
sleep 10
curl "$URL/api/apps" | jq '.data[-1]'                        # iconR2Key should be populated
curl -sI "$URL/api/icon/$(curl -s "$URL/api/apps" | jq -r '.data[-1].iconR2Key')" \
  | grep -i cache-control                                    # max-age=31536000, immutable
```

Behind Access, requests need a `cf-access-...` cookie or a Service
Token; anonymous `curl`s will return a 302 to the Access login.

## Open items (deliberately out of v1 scope)

- Bookmarks + categories CRUD (their D1 schema + endpoints + UI are
  upstream Flame's; would re-enable those UI sections).
- Custom CSS (Flame's `getCSS`/`updateCSS`).
- One-time migration from a self-hosted Flame's `flame.db` SQLite file
  to D1.
- Cosmetic 200-with-empty stubs for `/api/bookmarks`, `/api/categories`,
  `/api/themes`, `/api/queries`, `/api/weather` (currently 404 — noisy
  in the browser console but not user-visible).
