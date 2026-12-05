# orca-devcontainer

Persistent **Debian Trixie** devcontainer runtime bundling headless [Orca](https://github.com/stablyai/orca) (`:6768`), the [`proj`](tools/proj/proj) workspace/skill/web-daemon CLI, the [`kb`](tools/kb/bin/kb.mjs) SQLite FTS5 & dual-MCP Knowledge Vault (`:6770`), and userspace [Tailscale](docs/remote-access.md) mesh access (`:16768`) over four parent-before-child persistent Docker named volumes.

- **Documentation (English)**: https://lance-r17.github.io/orca-devcontainer/
- **文档（简体中文）**: https://lance-r17.github.io/orca-devcontainer/zh-cn/

## Quickstart

Substitute uppercase placeholders (`YOUR_GITHUB_USER`, `YOUR_HOST_ADDRESS`, `YOUR_TAILNET`) with your own values before running commands:

```bash
git clone https://github.com/YOUR_GITHUB_USER/orca-devcontainer.git
cd orca-devcontainer
cp .devcontainer/.env.example .devcontainer/.env
```

Fill in `.devcontainer/.env` (`GH_TOKEN`, optional `KB_REMOTE`) before opening the repository in Dev Containers — Docker fails to boot if `.devcontainer/.env` does not exist. Note that `.devcontainer/devcontainer.json` sets `remoteEnv.ORCA_PAIRING_ADDRESS` to `127.0.0.1` for lifecycle startup, so use `proj server pair-url YOUR_HOST_ADDRESS` for one-off remote pairing or edit `remoteEnv` to override the startup default.

## Persistent Architecture

| Component | Port / Mount | Description |
| :--- | :--- | :--- |
| `orca-ide serve` | `:6768` | Headless Orca server (`forwardPorts: [6768]`) with pairing keys in `orca-server-data`. |
| `proj` CLI / TUI | `/workspaces/projects` | Manages 6 repo categories (`experiments`, `learning`, `oss`, `personal`, `tools`, `work`), Agent Skills, and persistent web daemons. |
| `kb` Vault & MCP | `:6770` | Git-backed Markdown vault with SQLite FTS5 indexing, `stdio` + HTTP `/mcp`, and Web Reader. |
| Tailnet Healthcheck | `:16768` | Userspace `tailscaled` node (`--tun=userspace-networking`) reachable at `http://orca-devcontainer.YOUR_TAILNET.ts.net:16768`. |
| Named Volumes | `/home/node`, `.pi`, `.config/orca`, `/workspaces` | Four layered Docker volumes (`orca-node-home`, `orca-pi-home`, `orca-server-data`, `orca-workspaces`). |

## Docs Site Development

The bilingual Astro + Starlight site lives in [`site/`](site/):

```bash
cd site
npm ci
npm run check
```
