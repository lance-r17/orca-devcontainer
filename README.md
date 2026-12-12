# orca-devcontainer

Persistent **Debian Trixie** devcontainer runtime bundling headless [Orca](https://github.com/stablyai/orca) (`:6768`), the [`proj`](tools/proj/proj) workspace/skill/web-daemon CLI, the [`kb`](tools/kb/bin/kb.mjs) SQLite FTS5 & dual-MCP Knowledge Vault (`:6770`), the [`quota`](tools/quota/bin/quota.mjs) P75 Quota Broker & Bento UI (`:6771`), and userspace [Tailscale](docs/remote-access.md) mesh access (`:16768`) over four parent-before-child persistent Docker named volumes.

- **Documentation (English)**: https://lance-r17.github.io/orca-devcontainer/
- **文档（简体中文）**: https://lance-r17.github.io/orca-devcontainer/zh-cn/
- **Orca Bots Playbook**: [EN](https://lance-r17.github.io/orca-devcontainer/bot-playbook/) · [简体中文](https://lance-r17.github.io/orca-devcontainer/zh-cn/bot-playbook/) — 5 repo-agnostic bot topologies (`proj bot-team`), `orca-bot-playbook` skill, and `G1`–`G10` Software Factory guardrails.

## Quickstart

Substitute uppercase placeholders (`YOUR_GITHUB_USER`, `YOUR_HOST_ADDRESS`, `YOUR_TAILNET`) with your own values before running commands:

```bash
git clone https://github.com/YOUR_GITHUB_USER/orca-devcontainer.git
cd orca-devcontainer
```

Opening the repository in Dev Containers auto-bootstraps gitignored `.devcontainer/.env` (`0600`) from `.devcontainer/.env.example` via `initializeCommand` when absent (`KB_REMOTE` remains opt-in and no secrets are pre-populated; existing `.env` files are never overwritten). **Host prerequisite:** automatic bootstrap requires POSIX `sh` and `python3` on the host (macOS, Linux, WSL, or Git Bash). On native Windows hosts without `sh`/`python3`, manually bypass `initializeCommand` before opening by: (1) copying `.devcontainer/.env.example` to `.devcontainer/.env` and restricting file permissions, **and** (2) removing `"initializeCommand"` from `.devcontainer/devcontainer.json`. Edit `.devcontainer/.env` if you want to set `GH_TOKEN` or `KB_REMOTE`. Note that `.devcontainer/devcontainer.json` sets `remoteEnv.ORCA_PAIRING_ADDRESS` to `127.0.0.1` for lifecycle startup, so use `proj server pair-url YOUR_HOST_ADDRESS` for one-off remote pairing; for a permanent startup override, edit/remove `remoteEnv` in `.devcontainer/devcontainer.json` (and update `.devcontainer/.env` if desired) and rebuild/reopen the Dev Container so Dev Containers reapplies the environment.

## Persistent Architecture

| Component | Port / Mount | Description |
| :--- | :--- | :--- |
| `orca-ide serve` | `:6768` | Headless Orca server (`forwardPorts: [6768]`) with pairing keys in `orca-server-data`. |
| `proj` CLI / TUI | `/workspaces/projects` | Manages 6 repo categories (`experiments`, `learning`, `oss`, `personal`, `tools`, `work`), Agent Skills, and persistent web daemons. |
| `kb` Vault & MCP | `:6770` | Git-backed Markdown vault with SQLite FTS5 indexing, `stdio` + HTTP `/mcp`, and Web Reader. |
| `quota` Broker & MCP | `:6771` | Multi-provider quota ledger (`$HOME/.config/quota/quota.sqlite`), `P75` anti-waste router, `stdio` + HTTP `/mcp`, passive Claude `statusLine` receiver, and loopback-default `127.0.0.1:6771` v8.4 Bento UI. |
| Tailnet Healthcheck | `:16768` | Userspace `tailscaled` node (`--tun=userspace-networking`) reachable at `http://orca-devcontainer.YOUR_TAILNET.ts.net:16768`. |
| Named Volumes | `/home/node`, `.pi`, `.config/orca`, `/workspaces` | Four layered Docker volumes (`orca-node-home`, `orca-pi-home`, `orca-server-data`, `orca-workspaces`). |

## Docs Site Development

The bilingual Astro + Starlight site lives in [`site/`](site/). The default `npm run check` builds with `BASE_PATH=/orca-devcontainer` for GitHub Pages subpath deployment:

```bash
cd site
npm ci
npm run check
```

To preview `site/dist` locally or over Tailnet at `/` with `python3 -m http.server`, rebuild with `BASE_PATH=/` first so stylesheets and links resolve at `/` instead of `/orca-devcontainer/...`:

```bash
cd site
npm ci
BASE_PATH=/ npm run check
python3 -m http.server 3000 --directory /workspaces/orca/site/dist
```

## License

Released under the [MIT License](LICENSE).
