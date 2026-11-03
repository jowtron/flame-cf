# flame-cf

Flame port to Cloudflare Workers + D1 + R2, with a wharf daemon handling outbound HTTP (favicon extraction, picker, etc.) so Workers can reach Tailnet/LAN-only services.

Wharf is a small Go daemon that runs sandboxed handler scripts on a node and exposes them over HTTP. Since 2026-11-02 the Worker calls it through **wharf-router**, a separate Worker reached by a `[[services]]` binding (`WHARF_ROUTER`), which picks a node from a failover chain and authenticates with a router token scoped to the `flame` project (`ROUTER_TOKEN`). Job ids come back as `<node>.<uuid>` and are treated as opaque. The original direct path, a Workers VPC service binding to one node (`WHARF` + `WHARF_TOKEN`), is still configured but unused, kept for rollback: swap the three `WharfClient` fields in `worker/src/lib/wharf.ts` back and redeploy. The router itself is documented in the wharf repo, not here. See `wharf-handlers/` for the three Python scripts this project ships.

**Account:** this Worker moved Cloudflare accounts on 2026-09-12 and is served on a custom domain. The reason for the move is the one constraint worth internalising: **a Worker's VPC binding can only reach wharf nodes registered in its own Cloudflare account.** The wharf fleet lived on a different account from the Worker, and no amount of config gets across that boundary. Real account id and hostname are in `README.local.md`.

**Wharf node:** the favicon backend moved off the original VPS on 2026-09-12 onto a node that sits on the same LAN as the indexed services, so it reaches them directly rather than only over the tailnet. **Check the node's wharfd port before wiring anything** — it is not consistent across the fleet, and a port mismatch presents as a healthy box reading as unreachable. The credential is `flame-worker`, scoped to the `flame` project with builtins disabled. Node identity, access and ports are in `README.local.md`.

**Favicons take one of two paths, chosen per host.** Public web hosts resolve entirely in the Worker (`worker/src/lib/favicon.ts`), probing the eight candidate paths concurrently from the edge. LAN and tailnet hosts still go to wharf, which is the only path that can route to them or skip TLS verification for self-signed certs. The classifier is `isLocalHost()`, the same rule the Python handlers use, so a host that worked before still reaches a backend that can serve it. The edge path measured 4-7x faster than wharf on public domains, most of which is parallelism: the Python handler probes serially with a 3s timeout per candidate, and the Worker then polls wharf for the result every 2s on top.

**The edge path is an SSRF sink and is guarded as one.** It fetches caller-supplied URLs, so it refuses private ranges, loopback, link-local, CGNAT, `.local`, `.ts.net` and bare hostnames, re-checking after every redirect hop because a public URL redirecting into private space is the standard bypass. Refusals surface as `SsrfRefusal` rather than being folded into a generic fetch error. One limit is documented in the module and worth repeating: the check matches hostname strings, and a Worker cannot resolve DNS, so a public-looking name pointing at a private address is caught only by Cloudflare having no route there. That module must not be reused inside a private network without address-level validation.

**v1 scope:** apps + config + favicon. Bookmarks, categories, themes,
queries, weather, and the weather WebSocket are deliberately out — their
API endpoints 404 silently and the corresponding UI sections stay empty.

## Architecture

```
browser ── <app-hostname> ── Worker (HMAC password auth)
                                      │  /api/* and SPA assets
                                      ├── D1   (apps, config)
                                      ├── R2   (icon blobs, content-addressed, 1y immutable)
                                      │
                                      ├── favicon lookups, routed by host:
                                      │   │
                                      │   ├── public web ──> lib/favicon.ts
                                      │   │   fetched from the edge, 8 candidate
                                      │   │   paths probed in PARALLEL
                                      │   │
                                      │   └── LAN / tailnet ──> env.WHARF_ROUTER.fetch(...)
                                      │       (service binding ──> wharf-router ──>
                                      │        first healthy node in the chain)
                                      │           ├── extract_favicon.py
                                      │           ├── list_favicons.py
                                      │           └── proxy_favicon.py
```

**Stale below this line:** Cloudflare Access was retired in favour of public-read / admin-write using HMAC-signed JWTs. `worker/src/routes/auth.ts` does a real password check against the `ADMIN_PASSWORD` secret, which doubles as the HMAC signing key, so rotating it invalidates every issued token. The paragraphs that follow still describe the Access model and need rewriting.

The site is kept out of search indexes three ways: `client/public/robots.txt`, a `noindex` meta tag in `client/index.html`, and an `X-Robots-Tag` response header from a zone-level response transform rule scoped to this hostname. `workers_dev` is off so there is no second public URL for crawlers to find.

`POST /api/auth` is throttled by the Workers native rate limiting binding (`[[ratelimits]]` in `worker/wrangler.toml`, 5 requests per 60s keyed on `cf-connecting-ip`; `period` must be 10 or 60). Counting is per Cloudflare location and best-effort, so the cutoff is fuzzy and some attempts leak through. It blunts brute force rather than preventing it, so a high-entropy `ADMIN_PASSWORD` is still doing most of the work.

## Layout

```
flame-cf/
├── schema.sql               D1 schema (apps + config seed)
├── client/                  Vite React (forked from flame/client/)
│   ├── src/...
│   └── dist/                Vite build output, served via [assets]
├── worker/
│   ├── wrangler.toml        D1, R2, router + VPC bindings, [assets] config
│   ├── package.json
│   ├── tsconfig.json
│   └── src/
│       ├── index.ts         Hono app, route mounting
│       ├── types.ts         Env + AppRow (snake_case) + App (camelCase)
│       ├── lib/
│       │   ├── auth.ts      HMAC-signed JWTs + requireAuth middleware
│       │   ├── db.ts        D1 helpers + rowToApp mapper
│       │   ├── favicon.ts   edge favicon discovery, SSRF guard, MIME sniffing, icon response headers
│       │   └── wharf.ts     wharf-client runAndWait wrapper
│       └── routes/
│           ├── apps.ts      GET/POST/PUT/DELETE/reorder
│           ├── auth.ts      password check → JWT, rate limited; token validate
│           ├── config.ts    GET/PUT
│           ├── favicon.ts   picker endpoints, routes each host to the edge or wharf
│           └── icon.ts      serve R2, upload, extract, content-addressed keys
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
| GET    | `/api/icon/:key{.+}` | serve R2 blob (1y immutable), with a sandboxing CSP + `nosniff` (see below) |
| POST   | `/api/icon/upload`   | `multipart/form-data` `file` + optional `appId`; type sniffed from the bytes, non-images rejected |
| POST   | `/api/icon/extract`  | `{appId, url}` — re-run extraction (edge or wharf by host) |
| GET    | `/api/favicon/all`   | candidate list — edge, or `wharf:list_favicons` for LAN hosts |
| GET    | `/api/favicon/proxy` | thumbnail bytes — edge, or `wharf:proxy_favicon` for LAN hosts |
| POST   | `/api/favicon/save`  | persist a picked favicon to R2 |
| POST   | `/api/auth`          | real password check against `ADMIN_PASSWORD` → HMAC-signed JWT; rate limited to 5/min per IP |
| POST   | `/api/auth/validate` | 200 if the token's HMAC verifies, else 401 |
| GET    | `/*` (everything else) | SPA assets from `client/dist`; SPA fallback for client-router paths |

**Icon responses carry `Content-Security-Policy: default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox` and `X-Content-Type-Options: nosniff`.** Stored favicons include SVGs fetched from arbitrary sites, and an SVG can contain script. It never runs inside an `<img>`, but opening the icon URL directly would run it on this origin, where the admin token lives in `localStorage`. The `sandbox` directive blocks that while icons still render. Don't remove these headers, and apply `ICON_RESPONSE_HEADERS` to any new route that returns icon bytes.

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

### 2. Wharf on the node

Node identity and SSH details are in `README.local.md`. Two things that generalise: the node may not let you in as root (ours is key-only as an unprivileged user with passwordless sudo), and `/srv/wharf/projects` is owned by `wharf`, so every command below needs `sudo`.

The commands below are written for the original `root@<vps>` layout. Adjust the user and add `sudo`. Two gotchas that cost time the first go:

- **`wharf cred add` under sudo writes a root-owned yaml the daemon then refuses to load** (`permission denied; check daemon logs`). Follow it with `sudo chown wharf:wharf` + `sudo chmod 600` on the credential file, then `reload-credentials`.
- **Reload, never restart.** `reload-projects` picks up a new project directory; restarting wharfd kills in-flight jobs. Check what else the node runs before touching it — wharf nodes here are shared, not dedicated.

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

*This is the original direct path, now kept only for rollback; production goes through wharf-router (see the top of this README).*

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

### 4. Cloudflare Access — RETIRED, skip this section

Kept only as history. Access was dropped in favour of the password auth described above; there is no team domain or Access application in front of flame-cf any more.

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
