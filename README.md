# Atlas Workshop — Single-Container, Single-Port Suite

Single Docker image & container bundling all three services behind an internal Nginx reverse proxy exposing **only port `8080`**:

| Service | External Path (Port `8080`) | Internal Bind | Persistent Data (`/data`) |
| --- | --- | --- | --- |
| [**atlas-hybrid-canvas**](https://github.com/Hana-ame/atlas-hybrid-canvas) | `/`, `/api/*`, `/ws*` | `127.0.0.1:8787` | `/data/atlas` |
| [**elyfn**](https://github.com/Hana-ame/elyfn) | `/fn/*` | `127.0.0.1:3000` | `/data/elyfn` |
| [**git-gateway**](https://github.com/Hana-ame/git-gateway) | `/git/*` | `127.0.0.1:8000` | `/data/git-gateway` |

---

## Quick Start

```bash
cp .env.example .env
# Edit secrets in .env (BLUEPRINT_SAVE_KEY, AGENT_API_KEY, ELYFN_ADMIN_KEY, GIT_GATEWAY_ADMIN_TOKEN, etc.)

docker compose up -d --build
```

Or build and run directly with `docker`:

```bash
docker build -t atlas-workshop .
docker run -d \
  --name atlas-workshop \
  -p 8080:8080 \
  --env-file .env \
  -v workshop_data:/data \
  atlas-workshop
```

Verify all three services through the single exposed port:

```bash
./scripts/smoke-test.sh http://127.0.0.1:8080
```

---

## Routing Overview

All traffic enters container port `8080` (`nginx`, running rootless as UID `1000` / `node`):

* **`/`** → Atlas Hybrid Canvas UI (`dist/`) + REST API (`/api/*`)
* **`/ws`** → Atlas Hybrid Canvas real-time CRDT WebSocket rooms
* **`/fn/`** → `elyfn` FaaS engine (`PUT /fn/<folder>/<file>`, `POST /fn/<folder>/<fn>`, `GET /fn/manage/list`)
* **`/git/`** → `git-gateway` (`GET /git/<owner>/<repo>`, `git clone .../git/<owner>/<repo>.git`, `POST .../patches`)

---

## Configuration Notes

* **Atlas Frontend Backend Mode (`VITE_BACKEND_WS_URL`)**:
  `VITE_BACKEND_WS_URL` is injected at frontend build time. By default it is empty (local IndexedDB demo mode in the browser; users can still enter `ws://<host>:8080/ws` or `wss://<host>/ws` in the Room modal).
  To make the browser auto-connect to the Node backend and use `BLUEPRINT_SAVE_KEY` by default, set `VITE_BACKEND_WS_URL` in `.env` and rebuild:
  ```bash
  VITE_BACKEND_WS_URL=wss://your-domain.example/ws docker compose build
  ```
* **`git-gateway` Subpath URLs (`GIT_GATEWAY_PUBLIC_URL`)**:
  When mounted under `/git/`, set `GIT_GATEWAY_PUBLIC_URL=https://your-domain.example/git` in `.env` so generated clone/TODO/patch URLs include `/git`.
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
