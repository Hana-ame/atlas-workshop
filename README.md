# Atlas Workshop — Single-Container, Single-Port Suite

Single Docker image & container bundling all three services behind an internal Nginx reverse proxy exposing **only port `8080`**, preserving each service's **original unprefixed URL paths** (plus optional subdomain virtual-host routing on the same port).

| Service | Original Paths on Port `8080` | Optional Virtual Host (`Host:`) | Internal Bind | Persistent Data (`/data`) |
| --- | --- | --- | --- | --- |
| [**atlas-hybrid-canvas**](https://github.com/Hana-ame/atlas-hybrid-canvas) | `/`, `/assets/*`, `/api/*`, `/ws*`, `/room/*`, `/r/*` | default host | `127.0.0.1:8787` | `/data/atlas` |
| [**elyfn**](https://github.com/Hana-ame/elyfn) | `/manage/*`, `PUT/GET /:folder/:file.{js,ts}`, `POST /:folder/:fn` | `fn.*` / `elyfn.*` (incl. `/`) | `127.0.0.1:3000` | `/data/elyfn` |
| [**git-gateway**](https://github.com/Hana-ame/git-gateway) | `/health`, `/admin/*`, `/<owner>/<repo>`, `/<repo>/todo`, `/<repo>.git/*`, `/<repo>/patches`, `/<repo>/prs/*` | `git.*` / `git-gateway.*` (incl. `/`) | `127.0.0.1:8000` | `/data/git-gateway` |

---

## Quick Start

```bash
cp .env.example .env
# Edit secrets in .env (BLUEPRINT_SAVE_KEY, AGENT_API_KEY, ELYFN_ADMIN_KEY, GIT_GATEWAY_ADMIN_TOKEN, etc.)

docker compose up -d --build
```

Verify all three services through the single exposed port:

```bash
./scripts/smoke-test.sh http://127.0.0.1:8080
```

---

## Routing Overview (Zero Prefix Modification)

All traffic enters container port `8080` (`nginx`, running rootless as UID `1000` / `node`):

* **Single-host mode** (works directly on `localhost:8080` or single-hostname proxies like Cloud Shell Web Preview):
  * `GET /`, `/assets/*`, `/api/*`, `/ws*`, `/room/*`, `/r/*` → **Atlas Hybrid Canvas**
  * `/manage/*`, `PUT|GET /:folder/:file.(js|ts)`, `POST /:folder/:fn` → **elyfn**
  * `/health`, `/admin/*`, `git clone .../<owner>/<repo>.git`, `/<owner>/<repo>/{todo,patches,prs/*}`, `GET /<owner>/<repo>` (non-HTML / `?format=...`) → **git-gateway**
  * Browser HTML navigation (`Accept: text/html`) to `/<seg1>/<seg2>` without `?format=` routes to **Atlas Hybrid Canvas** rooms; use `/room/<owner>/<repo>` if accessing an Atlas room matching a repo name, or `?format=md` / `?format=json` to view `git-gateway` pages in a browser.
* **Subdomain virtual-host mode** (same port `8080`, zero collisions including `GET /`):
  * `Host: fn.*` / `elyfn.*` → **elyfn** (all paths including `/`)
  * `Host: git.*` / `git-gateway.*` → **git-gateway** (all paths including `/`)

---

## Configuration Notes

* **Atlas Frontend Backend Mode (`VITE_BACKEND_WS_URL`)**:
  `VITE_BACKEND_WS_URL` is injected at frontend build time. By default it is empty (local IndexedDB demo mode in the browser; users can still enter `ws://<host>:8080/ws` or `wss://<host>/ws` in the Room modal).
  To make the browser auto-connect to the Node backend and use `BLUEPRINT_SAVE_KEY` by default, set `VITE_BACKEND_WS_URL` in `.env` and rebuild:
  ```bash
  VITE_BACKEND_WS_URL=wss://your-domain.example/ws docker compose build
  ```
* **`git-gateway` Base URL & Repo Rules**:
  Leave `GIT_GATEWAY_PUBLIC_URL` empty to auto-infer the scheme & host from request headers (`TRUST_PROXY_HEADERS=true`), or set it explicitly (without any `/git` suffix).
  Default repo rules are seeded from [config/repos.txt](config/repos.txt) to `/data/git-gateway/repos.txt` on first boot.
* **`gh` CLI Auth for `git-gateway`**:
  Set `GITHUB_TOKEN` in `.env`, or uncomment the read-only `~/.config/gh` mount in [docker-compose.yml](docker-compose.yml).
* **Atlas MCP Server (stdio)**:
  Run the bundled MCP server inside the running container:
  ```bash
  docker exec -i atlas-workshop \
    env ATLAS_BASE_URL=http://127.0.0.1:8787 \
        AGENT_API_KEY=change-me-agent-key \
        ATLAS_DEFAULT_ROOM=atlas-main \
    node /app/atlas/dist-server/mcp-server.mjs
  ```
