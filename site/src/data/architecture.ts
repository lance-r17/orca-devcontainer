export interface BilingualText {
  en: string;
  'zh-cn': string;
}

export interface PortSpec {
  port: number;
  id: 'orcad' | 'kb-mcp' | 'quota-mcp' | 'tailnet-health';
  service: string;
  bind: string;
  envVar: string;
  logPath: string;
  protocol: string;
  summary: BilingualText;
}

export interface VolumeSpec {
  order: number;
  name: 'orca-node-home' | 'orca-pi-home' | 'orca-server-data' | 'orca-workspaces';
  mountPath: string;
  layer: 'parent' | 'child';
  parentPath?: string;
  stateDirNote: BilingualText;
  persistedContents: BilingualText;
  rebuildNote: BilingualText;
}

export interface CategorySpec {
  name: string;
  isDefault?: boolean;
  description: BilingualText;
}

export interface LifecycleStep {
  order: string;
  scriptOrCommand: string;
  targetPort?: number;
  logOrState: string;
  description: BilingualText;
}

export interface EnvVarSpec {
  name: string;
  defaultValue: string;
  requiredInEnvFile: boolean;
  sourceFile: string;
  description: BilingualText;
}

export interface ToolchainComponent {
  component: string;
  location: string;
  details: BilingualText;
}

export interface CliCommandSpec {
  command: string;
  description: BilingualText;
}

export interface KbPathSpec {
  pathPattern: string;
  gitStatus: BilingualText;
  purpose: BilingualText;
}

export interface KbEndpointSpec {
  endpoint: string;
  access: BilingualText;
  behavior: BilingualText;
}

export interface QuotaCollectorSpec {
  provider: string;
  method: string;
  tierAndPrecision: BilingualText;
  windowsAndPools: BilingualText;
  notes: BilingualText;
}

export interface QuotaPriorSpec {
  size: 'S' | 'M' | 'L' | 'XL';
  w5Prior: string;
  w7Prior: string;
  w30Prior: string;
  gate1Multipliers: string;
  profile: BilingualText;
}

export interface QuotaEndpointSpec {
  endpoint: string;
  access: BilingualText;
  behavior: BilingualText;
}

export interface QuotaMcpToolSpec {
  name: string;
  parameters: string;
  returns: BilingualText;
}

export interface MonolithPillar {
  id: string;
  indexLabel: string;
  codeLabel: string;
  shortTitle: BilingualText;
  accent: string;
  accentSoft: string;
  route: string;
  ctaLabel: BilingualText;
  command: string;
  summary: BilingualText;
  telemetry: Array<{
    label: BilingualText;
    value: string;
  }>;
  prism: {
    x: number;
    baseY: number;
    height: number;
    halfWidth: number;
    depthY: number;
  };
}

export interface EditorialIndexItem {
  numeral: string;
  slugLabel: string;
  route: string;
  meta: string;
  title: BilingualText;
  summary: BilingualText;
}

export const PLACEHOLDERS = {
  githubUser: 'YOUR_GITHUB_USER',
  githubToken: 'YOUR_GITHUB_TOKEN',
  tailnetHost: 'orca-devcontainer.YOUR_TAILNET.ts.net',
  hostAddress: 'YOUR_HOST_ADDRESS',
  pairingLink: 'YOUR_PAIRING_LINK',
  kbRemoteShorthand: 'YOUR_GITHUB_USER/knowledge',
  kbRemoteSsh: 'git@github.com:YOUR_GITHUB_USER/knowledge.git',
  previewDir: '/workspaces/orca/site/dist',
} as const;

export const REPO_SLUG = 'lance-r17/orca-devcontainer';
export const QUICK_CLONE_COMMAND = `git clone https://github.com/${PLACEHOLDERS.githubUser}/orca-devcontainer.git`;

export const BASE_IMAGE_SPEC = {
  image: 'mcr.microsoft.com/devcontainers/javascript-node:5-26-trixie',
  distro: 'Debian Trixie (glibc 2.41)',
  components: [
    {
      component: 'Devcontainer Features',
      location: 'docker-in-docker:4 (moby: false), go:1, python:1',
      details: {
        en: 'Declared in .devcontainer/devcontainer.json for Docker-in-Docker, Go, and Python toolchains.',
        'zh-cn': '在 .devcontainer/devcontainer.json 中声明，提供 Docker-in-Docker、Go 与 Python 工具链。',
      },
    },
    {
      component: 'orca-ide / orcad',
      location: '/opt/orca-server -> /usr/local/bin/orca-ide',
      details: {
        en: 'stablyai/orca Linux server release (SHA-256 verified, ORCA_VERSION=latest, cache-busted via ADD).',
        'zh-cn': 'stablyai/orca Linux 服务端发行版（SHA-256 校验，通过 ADD 自动感知最新校验和失效缓存）。',
      },
    },
    {
      component: 'Terminal & TUI tools',
      location: 'gh, tmux, gum, glow, fzf, qrencode',
      details: {
        en: 'Installed from the official GitHub CLI, Charm, and Debian apt repositories.',
        'zh-cn': '来自 GitHub CLI 官方源、Charm Debian 源与系统 apt 仓库。',
      },
    },
    {
      component: 'Tailscale mesh',
      location: 'tailscale, tailscaled',
      details: {
        en: 'Tailscale Debian Trixie package running in --tun=userspace-networking mode at container start.',
        'zh-cn': 'Tailscale Debian Trixie 官方包，容器启动时以 --tun=userspace-networking 模式运行。',
      },
    },
    {
      component: 'Agent CLIs',
      location: 'pi (/usr/local/bin/pi), agy (/usr/local/bin/agy)',
      details: {
        en: 'Installed as node (~/.pi/agent/bin/pi and ~/.local/bin/agy) and symlinked onto global PATH.',
        'zh-cn': '以 node 用户安装于 ~/.pi/agent/bin/pi 与 ~/.local/bin/agy，并软链至全局 PATH。',
      },
    },
    {
      component: 'Oxlint anti-slop linter',
      location: 'oxlint@1.97.0 (/usr/local/bin/oxlint)',
      details: {
        en: 'Pinned standalone AST linter (ARG OXLINT_VERSION=1.97.0) installed globally via npm and symlinked to /usr/local/bin/oxlint; checks tools/kb/ and tools/quota/ .mjs files via root .oxlintrc.json with zero repo runtime npm dependencies.',
        'zh-cn': '固定版本独立 AST 静态检查器（ARG OXLINT_VERSION=1.97.0），通过 npm 全局安装并软链至 /usr/local/bin/oxlint；依据仓库根 .oxlintrc.json 检查 tools/kb/ 与 tools/quota/ 下的 .mjs 文件，保持零仓库运行时 npm 依赖。',
      },
    },
    {
      component: 'Workspace CLIs',
      location: 'proj (/usr/local/bin/proj), kb (/usr/local/bin/kb), quota (/usr/local/bin/quota)',
      details: {
        en: 'Symlinked directly to /workspaces/orca/tools/proj/proj, /workspaces/orca/tools/kb/kb, and /workspaces/orca/tools/quota/quota.',
        'zh-cn': '直接软链至 /workspaces/orca/tools/proj/proj、/workspaces/orca/tools/kb/kb 与 /workspaces/orca/tools/quota/quota。',
      },
    },
  ] satisfies readonly ToolchainComponent[],
};

export const PORTS: readonly PortSpec[] = [
  {
    port: 6768,
    id: 'orcad',
    service: 'orca-ide serve',
    bind: 'forwardPorts: [6768]',
    envVar: 'ORCA_SERVE_PORT',
    logPath: '~/.orca-server/orca-serve.log',
    protocol: 'WebSocket / Orca Pairing (orca://)',
    summary: {
      en: 'Fixed Orca daemon port forwarded to the Docker host; retries up to 10 times during rebuild lock handoff.',
      'zh-cn': '固定转发至 Docker 宿主机的 Orca 守护端口；容器重建切换期间最多重试 10 次以等待单实例锁释放。',
    },
  },
  {
    port: 6770,
    id: 'kb-mcp',
    service: 'kb serve',
    bind: '0.0.0.0:6770 (proj web ensure)',
    envVar: 'KB_PORT',
    logPath: '~/.config/proj/web-logs/kb-mcp.log',
    protocol: 'Streamable HTTP POST /mcp + Web Reader GET /',
    summary: {
      en: 'Managed by proj web ensure kb-mcp 6770 --respect-stopped behind web-supervisor.py (teardown-immune + .stopped tracking, matching quota-mcp). Read-only HTTP MCP (4 read tools) & Knowledge Reader by default; Bearer KB_MCP_TOKEN unlocks all 8 tools including write & YouTube ingestion tools, with unauthenticated write-fence isolation checked via one-shot POST /mcp tools/list probes in proj web doctor Check C (kb_mcp_write_fence) at startup or on demand (does not verify authenticated tool sets).',
      'zh-cn': '由 proj web ensure kb-mcp 6770 --respect-stopped 交由 web-supervisor.py 监督托管（具备会话退出免疫与 .stopped 意图持久化，与 quota-mcp 一致）。默认提供只读 HTTP MCP（4 个只读工具）与 Web 知识阅读器；配置 Bearer KB_MCP_TOKEN 后解锁全部 8 个工具（含写入与 YouTube 视频摄取），启动或按需运行 proj web doctor Check C（kb_mcp_write_fence）时以单次未鉴权 POST /mcp tools/list 探针校验只读写入围栏（不校验已鉴权工具集）。',
    },
  },
  {
    port: 6771,
    id: 'quota-mcp',
    service: 'quota serve',
    bind: '127.0.0.1:6771 (proj web ensure)',
    envVar: 'QUOTA_PORT',
    logPath: '~/.config/proj/web-logs/quota-mcp.log',
    protocol: 'EduView v8.4 Bento UI GET / (+ Token Sign-In) + Streamable HTTP POST /mcp + POST /statusline/claude',
    summary: {
      en: 'Loopback-only default supervised via proj web ensure behind web-supervisor.py; serves the read-only v8.4 EduView Bento dashboard (with Token Sign-In / SIGN OUT when HTTP auth is enabled), Streamable HTTP /mcp, and passive Claude statusLine receiver. Non-loopback binds require QUOTA_HTTP_TOKEN or --auth-token (>=16 chars), loopback QUOTA_ALLOWED_HOSTS entries are honored only when HTTP auth is configured (403 otherwise), quota setup persists valid auth/hosts into 0600 $QUOTA_STATE/http.env, and proj web doctor Check B (quota_allowed_host) checks Host-header acceptance.',
      'zh-cn': '默认仅监听回环地址并经由 proj web ensure 托管在 web-supervisor.py 之下，提供只读 v8.4 EduView Bento 面板（启用 HTTP 鉴权时提供 Token Sign-In / SIGN OUT）、Streamable HTTP /mcp 与被动 Claude statusLine 接收端点；绑定非回环地址时强制要求 QUOTA_HTTP_TOKEN 或 --auth-token（>=16 字符），回环监听仅在同时配置 HTTP 鉴权时才放行 QUOTA_ALLOWED_HOSTS（否则 fail-closed 返回 403），quota setup 会将合法鉴权与主机白名单原子持久化至 0600 权限的 $QUOTA_STATE/http.env，并由 proj web doctor Check B（quota_allowed_host）校验允许主机头回归。',
    },
  },
  {
    port: 16768,
    id: 'tailnet-health',
    service: 'tailscale-healthcheck.py',
    bind: '0.0.0.0:16768 (6768 + 10000)',
    envVar: '—',
    logPath: '~/.tailscale-healthcheck.log',
    protocol: 'HTTP HTML Status (Tailnet-only)',
    summary: {
      en: 'Zero-dependency Python health endpoint printing container time, tailscale ip -4, and tailscale status.',
      'zh-cn': '零依赖 Python 健康检查端点，输出容器时间、tailscale ip -4 与实时 tailscale status 状态。',
    },
  },
];

const PORT_BY_ID = Object.fromEntries(PORTS.map((p) => [p.id, p])) as Record<PortSpec['id'], PortSpec>;

export const VOLUMES: readonly VolumeSpec[] = [
  {
    order: 1,
    name: 'orca-node-home',
    mountPath: '/home/node',
    layer: 'parent',
    stateDirNote: {
      en: 'Mounted first as the parent home volume',
      'zh-cn': '最先挂载为宿主级 home 父卷',
    },
    persistedContents: {
      en: '~/.claude, ~/.codex, ~/.ssh, ~/.gitconfig, ~/.gemini/antigravity-cli, ~/.local/share/tailscale, ~/.config/proj, ~/.config/quota, ~/.agents/skills, dotfiles & shell history',
      'zh-cn': '~/.claude、~/.codex、~/.ssh、~/.gitconfig、~/.gemini/antigravity-cli、~/.local/share/tailscale、~/.config/proj、~/.config/quota、~/.agents/skills、dotfiles 与 Shell 历史',
    },
    rebuildNote: {
      en: 'Preserves Tailscale node key, agent OAuth tokens, proj manifests, SQLite Quota ledger, and shell history across rebuilds.',
      'zh-cn': '跨容器重建保留 Tailscale 节点密钥、Agent OAuth 凭据、proj 清单、SQLite Quota 账本与 Shell 历史记录。',
    },
  },
  {
    order: 2,
    name: 'orca-pi-home',
    mountPath: '/home/node/.pi',
    layer: 'child',
    parentPath: '/home/node',
    stateDirNote: {
      en: 'Nested child volume mounted over /home/node',
      'zh-cn': '叠加挂载在 /home/node 之上的子卷',
    },
    persistedContents: {
      en: 'Pi binary (~/.pi/agent/bin/pi), auth credentials, settings, agent sessions, and Pi-local user skills',
      'zh-cn': 'Pi 二进制 (~/.pi/agent/bin/pi)、认证凭据、设置、会话记录及 Pi 本地技能',
    },
    rebuildNote: {
      en: 'Fresh volume seeds from the Dockerfile image; existing volume keeps its own Pi binary until updated inside the container.',
      'zh-cn': '首次创建时从镜像内容初始化；已有卷在重建后保留自身 Pi 版本，需在容器内重新运行安装脚本更新。',
    },
  },
  {
    order: 3,
    name: 'orca-server-data',
    mountPath: '/home/node/.config/orca',
    layer: 'child',
    parentPath: '/home/node',
    stateDirNote: {
      en: 'Nested child volume mounted over /home/node',
      'zh-cn': '叠加挂载在 /home/node 之上的子卷',
    },
    persistedContents: {
      en: 'Orca server identity, pairing keys, paired client records, and single-instance runtime lock',
      'zh-cn': 'Orca Server 节点身份、配对密钥、已配对客户端记录以及单实例锁文件',
    },
    rebuildNote: {
      en: 'Keeps mobile and desktop Orca pairings valid across rebuilds without re-pairing.',
      'zh-cn': '保证手机与桌面端的 Orca 配对关系在重建容器后继续有效，无需重新配对。',
    },
  },
  {
    order: 4,
    name: 'orca-workspaces',
    mountPath: '/workspaces',
    layer: 'parent',
    stateDirNote: {
      en: 'Parent workspace volume; host repo bind-mounts at /workspaces/orca on top',
      'zh-cn': '工作区父卷；宿主机仓库通过 bind mount 覆盖挂载于 /workspaces/orca',
    },
    persistedContents: {
      en: '/workspaces/projects/CATEGORY/REPO_NAME cloned repositories and /workspaces/projects/personal/knowledge vault',
      'zh-cn': '/workspaces/projects/CATEGORY/REPO_NAME 克隆仓库与 /workspaces/projects/personal/knowledge 知识库',
    },
    rebuildNote: {
      en: 'All proj-managed clones and the Git-backed Knowledge Vault survive container deletion and rebuilds.',
      'zh-cn': '所有通过 proj 管理的项目克隆及 Git 知识库在容器删除和重建后完整保留。',
    },
  },
];

const VOLUME_BY_NAME = Object.fromEntries(VOLUMES.map((v) => [v.name, v])) as Record<
  VolumeSpec['name'],
  VolumeSpec
>;

export const PROJ_CATEGORIES: readonly CategorySpec[] = [
  {
    name: 'experiments',
    isDefault: true,
    description: {
      en: 'spikes, prototypes, throwaway code',
      'zh-cn': '技术验证、原型与一次性实验代码（默认分类）',
    },
  },
  {
    name: 'learning',
    description: {
      en: 'tutorials, courses, katas, reference clones',
      'zh-cn': '教程、课程练习、编码 Kata 与参考源码克隆',
    },
  },
  {
    name: 'oss',
    description: {
      en: 'open-source projects you contribute to',
      'zh-cn': '参与贡献的上游开源项目',
    },
  },
  {
    name: 'personal',
    description: {
      en: 'your own serious side projects (hosts default knowledge vault)',
      'zh-cn': '个人主力独立项目（默认存放 knowledge 知识库）',
    },
  },
  {
    name: 'tools',
    description: {
      en: 'personal tooling, scripts, dotfiles',
      'zh-cn': '个人效率工具、自动化脚本与 dotfiles',
    },
  },
  {
    name: 'work',
    description: {
      en: 'professional or client repositories',
      'zh-cn': '工作或客户项目仓库',
    },
  },
];

export const PROJ_ROOT_CATEGORY: CategorySpec = {
  name: 'root',
  description: {
    en: 'top-level repositories placed directly at /workspaces/projects/REPO_NAME (no category subfolder)',
    'zh-cn': '虚拟分类：直接克隆在 /workspaces/projects/REPO_NAME 顶层（无分类子目录）的仓库',
  },
};

export const ENV_VARS: readonly EnvVarSpec[] = [
  {
    name: 'GH_TOKEN',
    defaultValue: '(empty in .env.example)',
    requiredInEnvFile: true,
    sourceFile: '.devcontainer/.env.example',
    description: {
      en: 'GitHub CLI authentication token used by gh, proj project clone, and private KB_REMOTE clones.',
      'zh-cn': 'GitHub CLI 认证令牌，供 gh、proj project clone 及私有 KB_REMOTE 仓库克隆使用。',
    },
  },
  {
    name: 'ORCA_PAIRING_ADDRESS',
    defaultValue: '127.0.0.1 (pinned by devcontainer.json remoteEnv)',
    requiredInEnvFile: false,
    sourceFile: '.devcontainer/devcontainer.json remoteEnv & .env.example',
    description: {
      en: 'Address advertised in pairing links. Because devcontainer.json remoteEnv pins this to 127.0.0.1 for lifecycle hooks, it overrides .devcontainer/.env at startup in start-orca-server.sh. Run proj server pair-url YOUR_HOST_ADDRESS for zero-rebuild one-off pairing; for a permanent startup change, edit/remove remoteEnv in .devcontainer/devcontainer.json (and update .devcontainer/.env if desired) then rebuild/reopen the Dev Container so the new environment takes effect. proj server restart --yes runs start-orca-server.sh in the invoking shell environment without reloading devcontainer.json or .devcontainer/.env.',
      'zh-cn': '写入配对链接的宿主机地址。由于 devcontainer.json 的 remoteEnv 默认将其固定为 127.0.0.1，容器启动时执行 start-orca-server.sh 会优先采用 remoteEnv 而非 .devcontainer/.env。临时跨设备配对请运行 proj server pair-url YOUR_HOST_ADDRESS；如需永久修改启动默认地址，请调整或移除 .devcontainer/devcontainer.json 中的 remoteEnv（并在需要时更新 .devcontainer/.env）后重建/重新打开 Dev Container 以重新应用容器环境。注意 proj server restart --yes 仅在当前调用 Shell 的环境中执行 start-orca-server.sh，不会重新加载 devcontainer.json 或 .devcontainer/.env。',
    },
  },
  {
    name: 'KB_REMOTE',
    defaultValue: '(optional, unset)',
    requiredInEnvFile: false,
    sourceFile: '.devcontainer/.env.example & tools/kb/lib/setup.mjs',
    description: {
      en: `Optional Git URL or owner/repo (e.g. ${PLACEHOLDERS.kbRemoteShorthand}) cloned into $KB_ROOT on a fresh volume before initVault runs.`,
      'zh-cn': `可选 Git 远端地址或 owner/repo（例如 ${PLACEHOLDERS.kbRemoteShorthand}）；在空卷首次初始化时由 kb setup 先克隆至 $KB_ROOT。`,
    },
  },
  {
    name: 'ORCA_SERVE_PORT',
    defaultValue: String(PORT_BY_ID.orcad.port),
    requiredInEnvFile: false,
    sourceFile: '.devcontainer/start-orca-server.sh',
    description: {
      en: `Port bound by orca-ide serve; defaults to ${PORT_BY_ID.orcad.port} matching forwardPorts.`,
      'zh-cn': `orca-ide serve 监听端口，默认 ${PORT_BY_ID.orcad.port}，与 forwardPorts 一致。`,
    },
  },
  {
    name: 'KB_PORT / KB_ROOT',
    defaultValue: `${PORT_BY_ID['kb-mcp'].port} / /workspaces/projects/personal/knowledge`,
    requiredInEnvFile: false,
    sourceFile: 'tools/kb/lib/store.mjs & http.mjs',
    description: {
      en: 'Overrides the Knowledge Vault HTTP/MCP port and vault root path.',
      'zh-cn': '覆盖 Knowledge Vault HTTP/MCP 服务端口与知识库根目录路径。',
    },
  },
  {
    name: 'KB_MCP_TOKEN',
    defaultValue: '(unset — HTTP MCP is read-only)',
    requiredInEnvFile: false,
    sourceFile: 'tools/kb/lib/http.mjs & mcp.mjs',
    description: {
      en: 'Optional Bearer token enabling the 4 canWrite-gated MCP tools (kb_save_draft, kb_promote, kb_delete_draft, kb_ingest_youtube) on POST /mcp (hidden from tools/list and rejected with -32001 when unset or mismatched). Authenticated callers invoking kb_ingest_youtube also receive matching local vault metadata (including staged draft titles and summaries via includeDrafts: true) in relatedKbMatches.',
      'zh-cn': '可选 Bearer Token，用于在 POST /mcp 启用 4 个 canWrite 受控 MCP 工具（kb_save_draft、kb_promote、kb_delete_draft、kb_ingest_youtube）；未设置或校验失败时从 tools/list 隐藏并以 JSON-RPC -32001 拒绝。携带有效令牌调用 kb_ingest_youtube 时，响应中的 relatedKbMatches 会返回匹配的本地知识库记录（含暂存草稿标题与摘要，includeDrafts: true）。',
    },
  },
  {
    name: 'GEMINI_API_KEY / GOOGLE_API_KEY',
    defaultValue: '(optional in .env; resolved key required for ingestion)',
    requiredInEnvFile: false,
    sourceFile: '.devcontainer/.env.example & tools/kb/lib/youtube.mjs',
    description: {
      en: 'Gemini API key required to execute kb ingest-youtube and kb_ingest_youtube Two-Pass Zoom-In (the .env entry is optional when supplied via GOOGLE_API_KEY or pi auth login google --api-key; resolution order: GEMINI_API_KEY -> GOOGLE_API_KEY -> pi auth print-api-key --provider google, disable pi fallback with KB_DISABLE_PI_AUTH=1; zero-auth oEmbed is a Pass 0 metadata fallback only). Sent via x-goog-api-key header with redirect: error; Pass 1 sends canonical public YouTube URL, schema prompt, and optional <=500-char public focus, while Pass 2 also sends each window target reason (which may include Pass 1 reasons). Local relatedKbMatches (including draft titles/summaries) are never uploaded to Gemini though returned to the CLI/MCP caller.',
      'zh-cn': '运行 kb ingest-youtube 与 kb_ingest_youtube 双阶段变焦摄取所必需的 Gemini API 密钥（若改由 GOOGLE_API_KEY 或 pi auth login google --api-key 提供，则 .devcontainer/.env 中可留空不配；解析顺序：GEMINI_API_KEY -> GOOGLE_API_KEY -> pi auth print-api-key --provider google，设 KB_DISABLE_PI_AUTH=1 可禁用 pi 回退；零鉴权 oEmbed 仅作 Pass 0 元数据降级）。经 x-goog-api-key 请求头传输且 redirect: error；Pass 1 仅传规范公开 YouTube URL、Schema 提示词与可选 <=500 字符公开 focus，Pass 2 额外发送窗口目标 reason（可能包含 Pass 1 生成原因）。本地 relatedKbMatches（含草稿标题与摘要）绝不上传至 Gemini，但会随响应返回给 CLI/MCP 调用方。',
    },
  },
  {
    name: 'YOUTUBE_API_KEY / KB_YOUTUBE_GEMINI_MODEL / KB_PUBLIC_FOCUS_DIR',
    defaultValue: '(unset -> Gemini key / oEmbed) / gemini-flash-latest / $TMPDIR/kb-public-focus',
    requiredInEnvFile: false,
    sourceFile: '.devcontainer/.env.example & tools/kb/lib/youtube.mjs',
    description: {
      en: 'Optional YouTube Data API v3 key (falls back to resolved Gemini key, then zero-auth oEmbed without durationSec, chapters, or outboundLinks), Gemini model override (default gemini-flash-latest, regex [A-Za-z0-9._-]{1,128}), and dedicated non-workspace/non-vault/non-Git directory for --focus-file (.txt/.md <=2048 bytes and <=500 trimmed chars, default ${TMPDIR:-/tmp}/kb-public-focus).',
      'zh-cn': '可选 YouTube Data API v3 密钥（未设时回退至已解析 Gemini 密钥，不可用时自动降级为零鉴权 oEmbed 且缺失 durationSec、chapters 与 outboundLinks）、Gemini 模型覆盖（默认 gemini-flash-latest，正则 [A-Za-z0-9._-]{1,128}），以及 --focus-file 专用非工作区/非知识库/非 Git 目录（仅限 <=2048 字节且裁剪后 <=500 字符的 .txt/.md，默认 ${TMPDIR:-/tmp}/kb-public-focus）。',
    },
  },
  {
    name: 'QUOTA_STATE / QUOTA_PORT / QUOTA_HOST',
    defaultValue: '$HOME/.config/quota / 6771 / 127.0.0.1',
    requiredInEnvFile: false,
    sourceFile: '.devcontainer/.env.example & tools/quota/bin/quota.mjs, lib/store.mjs, lib/http.mjs, lib/http-env.mjs',
    description: {
      en: 'Overrides the Quota SQLite WAL state directory (quota.sqlite, config.json, claude-statusline.json, and 0600 http.env), HTTP/MCP server port, and bind host (non-loopback QUOTA_HOST requires QUOTA_HTTP_TOKEN or --auth-token).',
      'zh-cn': '覆盖 Quota SQLite WAL 状态目录（含 quota.sqlite、config.json、claude-statusline.json 与 0600 权限的 http.env）、HTTP/MCP 服务端口与监听地址（绑定非回环 QUOTA_HOST 时强制要求 QUOTA_HTTP_TOKEN 或 --auth-token）。',
    },
  },
  {
    name: 'QUOTA_HTTP_TOKEN / QUOTA_ALLOWED_HOSTS',
    defaultValue: '(unset — loopback only)',
    requiredInEnvFile: false,
    sourceFile: '.devcontainer/.env.example & tools/quota/lib/http.mjs, lib/http-env.mjs, lib/setup.mjs',
    description: {
      en: 'Optional >=16-char non-whitespace secret enabling the Token Sign-In / SIGN OUT UI on / (POST /auth/login and POST /auth/logout mint/revoke an 8h HttpOnly SameSite=Strict quota_session cookie, +Secure over HTTPS), Bearer or quota_session auth on /api/state (returns 401 JSON when unauthenticated), and mandatory Authorization: Bearer auth on /mcp (rejects quota_session cookies with 401 regardless of auth config after Host/Origin 403 checks); mandatory for non-loopback binds. QUOTA_ALLOWED_HOSTS performs HTTP Host-header validation (not network isolation) and on loopback binds is honored only when HTTP auth is also configured (403 Forbidden host otherwise). quota setup validates and atomically persists non-empty values into 0600 $QUOTA_STATE/http.env (precedence: --auth-token > env > http.env, never stored in web.tsv or quota.sqlite; read-only loaded by quota serve, claude-statusline-hook.sh, and proj web doctor Check B).',
      'zh-cn': '可选 >=16 字符非空白鉴权密钥，启用后在 / 开启 Token Sign-In / SIGN OUT 界面（通过 POST /auth/login 与 POST /auth/logout 签发或撤销 8h HttpOnly SameSite=Strict quota_session Cookie，HTTPS 下附加 Secure），在 /api/state 校验 Authorization: Bearer 或 quota_session Cookie（未鉴权返回 401 JSON），并在 /mcp 强制校验 Authorization: Bearer（在 Host/Origin 403 校验之后无论鉴权配置如何均以 401 拒绝 quota_session Cookie）；绑定非回环地址时必须设置。QUOTA_ALLOWED_HOSTS 仅执行 HTTP Host 头校验（不提供网络隔离），在回环监听下仅于同时配置 HTTP 鉴权时放行（否则 fail-closed 返回 403 Forbidden host）。quota setup 会校验并将非空配置原子持久化到 0600 权限的 $QUOTA_STATE/http.env（优先级：--auth-token > 环境变量 > http.env，绝不写入 web.tsv 或 quota.sqlite；由 quota serve、claude-statusline-hook.sh 与 proj web doctor Check B 只读加载）。',
    },
  },
  {
    name: 'DEEPSEEK_API_KEY / OPENROUTER_API_KEY',
    defaultValue: '(optional, unset — 0 HTTP calls)',
    requiredInEnvFile: false,
    sourceFile: '.devcontainer/.env.example & tools/quota/lib/adapters/api-balance.mjs',
    description: {
      en: 'Opt-in pay-as-you-go API keys for prepaid balance checks projected onto a 30d USD cap (default $30). Skipped with zero HTTP requests when unset.',
      'zh-cn': '可选按量付费 API 密钥，用于查询预付余额并按月度美元上限（默认 $30）折算为 30d 窗口余量；未设置时完全跳过且不发起任何 HTTP 请求。',
    },
  },
  {
    name: 'KIMI_CODE_API_KEY / KIMI_CODE_BASE_URL',
    defaultValue: '(optional, unset — falls back to pi auth) / https://api.kimi.com/coding/v1',
    requiredInEnvFile: false,
    sourceFile: 'tools/quota/lib/adapters/kimi.mjs',
    description: {
      en: 'Optional direct Bearer credential and API base URL override for the Kimi Code (kimi:default) /usages probe. When set to a valid non-empty whitespace-free value, KIMI_CODE_API_KEY takes precedence over pi auth CLI delegation; otherwise resolveKimiCredential() falls back to bounded pi auth subprocesses and never reads ~/.pi/agent/auth.json directly. KIMI_CODE_BASE_URL receives that Authorization: Bearer credential and must point only to a trusted endpoint.',
      'zh-cn': '可选 Kimi Code（kimi:default）/usages 探测的直连 Bearer 密钥与 API 基础地址覆盖。设置有效的非空且无空白字符 KIMI_CODE_API_KEY 时，其优先级高于 pi auth CLI 委托；未设置或无效时回退至受限的 pi auth 子进程，绝不直接读取 ~/.pi/agent/auth.json。KIMI_CODE_BASE_URL 会直接接收该 Authorization: Bearer 凭据，必须仅指向可信端点。',
    },
  },
];

export const POST_CREATE_STEPS: readonly LifecycleStep[] = [
  {
    order: '01',
    scriptOrCommand: 'sudo chown -R node:node /home/node && sudo chown node:node /workspaces',
    logOrState: '/home/node, /workspaces',
    description: {
      en: 'Fixes root-owned Docker named volume permissions on first mount (covers nested ~/.pi and ~/.config/orca).',
      'zh-cn': '首次挂载时修正 Docker 命名卷的 root 属主权限（递归覆盖嵌套子卷 ~/.pi 与 ~/.config/orca）。',
    },
  },
  {
    order: '02',
    scriptOrCommand: 'bash .devcontainer/../tools/proj/proj self install-skill',
    logOrState: '~/.agents/skills/proj-cli, ~/.agents/skills/orca-bot-playbook',
    description: {
      en: 'Installs built-in self skills (proj-cli and orca-bot-playbook) into ~/.agents/skills and records their commit SHAs in ~/.config/proj/installed.tsv.',
      'zh-cn': '将内置自托管技能（proj-cli 与 orca-bot-playbook）安装至 ~/.agents/skills 并登记到 ~/.config/proj/installed.tsv 清单。',
    },
  },
  {
    order: '03',
    scriptOrCommand: 'bash .devcontainer/../tools/kb/kb setup --skip-web',
    logOrState: '$KB_ROOT, .kb/index.sqlite',
    description: {
      en: 'Clones KB_REMOTE if set, initializes the Git vault + SQLite FTS5 index, links kb, and wires MCP configs without starting HTTP yet.',
      'zh-cn': '若配置 KB_REMOTE 则优先克隆，随后初始化 Git 知识库与 SQLite FTS5 索引并注册 MCP 客户端（跳过 Web 启动）。',
    },
  },
  {
    order: '04',
    scriptOrCommand: 'bash .devcontainer/../tools/quota/quota setup --skip-web',
    logOrState: '$QUOTA_STATE/quota.sqlite, ~/.agents/skills/quota-broker',
    description: {
      en: 'Initializes the SQLite WAL Quota ledger, links quota, installs quota-broker skill, wires Antigravity/Codex/Pi stdio MCP, and installs the Claude statusLine hook without starting HTTP yet.',
      'zh-cn': '初始化 SQLite WAL Quota 账本、软链 quota 命令、安装 quota-broker 技能、配置三大 Agent stdio MCP 并写入 Claude statusLine 钩子（暂不启动 HTTP 守护）。',
    },
  },
];

export const POST_START_STEPS: readonly LifecycleStep[] = [
  {
    order: '01',
    scriptOrCommand: 'bash .devcontainer/start-orca-server.sh',
    targetPort: PORT_BY_ID.orcad.port,
    logOrState: `:${PORT_BY_ID.orcad.port} (${PORT_BY_ID.orcad.logPath})`,
    description: {
      en: `Starts orca-ide serve on :${PORT_BY_ID.orcad.port} with effective ORCA_PAIRING_ADDRESS; retries up to 10 times (5s interval) so rebuild handoff frees the single-instance lock.`,
      'zh-cn': `在 :${PORT_BY_ID.orcad.port} 启动 orca-ide serve 并写入有效 ORCA_PAIRING_ADDRESS；重建切换期最多重试 10 次（间隔 5s）等待单实例锁释放。`,
    },
  },
  {
    order: '02',
    scriptOrCommand: 'bash .devcontainer/start-agy-remote-control.sh',
    logOrState: '~/.agy-remote-control.log',
    description: {
      en: 'Launches agy remote-control serve directly (PID 1 is docker-init, no systemd) using persisted OAuth tokens in ~/.gemini/antigravity-cli/.',
      'zh-cn': '因容器 PID 1 为 docker-init 且无 systemd，直接启动 agy remote-control serve，复用 home 卷中的 OAuth 凭据。',
    },
  },
  {
    order: '03',
    scriptOrCommand: 'bash .devcontainer/start-tailscaled.sh',
    logOrState: '~/.tailscaled.log',
    description: {
      en: 'Starts tailscaled with --tun=userspace-networking and state in ~/.local/share/tailscale, then runs tailscale up --hostname=orca-devcontainer.',
      'zh-cn': '以 --tun=userspace-networking 启动 tailscaled（状态存入 ~/.local/share/tailscale），并执行 tailscale up --hostname=orca-devcontainer。',
    },
  },
  {
    order: '04',
    scriptOrCommand: 'bash .devcontainer/start-tailscale-healthcheck.sh',
    targetPort: PORT_BY_ID['tailnet-health'].port,
    logOrState: `:${PORT_BY_ID['tailnet-health'].port} (${PORT_BY_ID['tailnet-health'].logPath})`,
    description: {
      en: `Starts tailscale-healthcheck.py on :${PORT_BY_ID['tailnet-health'].port} serving live tailscale ip -4 and tailscale status output.`,
      'zh-cn': `在 :${PORT_BY_ID['tailnet-health'].port} 启动 tailscale-healthcheck.py，提供实时 tailscale ip -4 与 tailscale status 检查页。`,
    },
  },
  {
    order: '05',
    scriptOrCommand: 'bash tools/proj/proj web autostart',
    logOrState: '~/.config/proj/web.tsv, ~/.config/proj/web-run/',
    description: {
      en: 'Replays registered Managed services in ~/.config/proj/web.tsv under $PROJ_STATE/web.lock, honors .stopped markers, and transitions legacy/unsupervised daemons to web-supervisor.py (exits 0 when healthy, 2 on port-conflict only as a warning so steps 06-08 run, and 1 on hard errors).',
      'zh-cn': '在 $PROJ_STATE/web.lock 锁保护下重放 ~/.config/proj/web.tsv 中的受管服务，尊重 .stopped 标记并将 legacy/unsupervised 进程过渡至 web-supervisor.py（全部就绪返回 0，仅端口冲突返回 2 并记录警告使后续 06-08 步继续运行，硬错误返回 1）。',
    },
  },
  {
    order: '06',
    scriptOrCommand: 'bash tools/proj/proj self install-skill',
    logOrState: '~/.agents/skills/proj-cli, ~/.agents/skills/orca-bot-playbook',
    description: {
      en: 'Refreshes ~/.agents/skills/proj-cli (tools/proj/proj-cli/) and ~/.agents/skills/orca-bot-playbook (tools/proj/skills/orca-bot-playbook/) on every container start.',
      'zh-cn': '每次容器启动时刷新 ~/.agents/skills/proj-cli 与 ~/.agents/skills/orca-bot-playbook，使其与仓库内定义保持同步。',
    },
  },
  {
    order: '07',
    scriptOrCommand: 'bash tools/kb/kb setup',
    targetPort: PORT_BY_ID['kb-mcp'].port,
    logOrState: `:${PORT_BY_ID['kb-mcp'].port} (${PORT_BY_ID['kb-mcp'].logPath})`,
    description: {
      en: `Ensures vault + researcher skill + Antigravity/Codex/Pi MCP entries and supervises kb-mcp on :${PORT_BY_ID['kb-mcp'].port} via proj web ensure kb-mcp ${PORT_BY_ID['kb-mcp'].port} --respect-stopped --json (verifying /proc listener ownership and GET /health).`,
      'zh-cn': `确保知识库、researcher 技能与三大 Agent MCP 注册就绪，并通过 proj web ensure kb-mcp ${PORT_BY_ID['kb-mcp'].port} --respect-stopped --json 托管运行在 :${PORT_BY_ID['kb-mcp'].port} 的 kb-mcp 守护进程（校验 /proc 监听归属与 GET /health）。`,
    },
  },
  {
    order: '08',
    scriptOrCommand: 'bash tools/quota/quota setup',
    targetPort: PORT_BY_ID['quota-mcp'].port,
    logOrState: `:${PORT_BY_ID['quota-mcp'].port} (${PORT_BY_ID['quota-mcp'].logPath})`,
    description: {
      en: `Ensures Quota ledger, quota-broker skill, agent MCP entries, passive Claude statusLine hook, and 0600 $QUOTA_STATE/http.env persistence/reload state, and supervises quota-mcp on 127.0.0.1:${PORT_BY_ID['quota-mcp'].port} via proj web ensure quota-mcp ${PORT_BY_ID['quota-mcp'].port} --respect-stopped --json [--reload] (verified via /proc loopback ownership and classifyHttpLiveness()).`,
      'zh-cn': `确保 Quota 账本、quota-broker 技能、Agent MCP 注册、Claude statusLine 钩子与 0600 $QUOTA_STATE/http.env 持久化/重载标记就绪，并通过 proj web ensure quota-mcp ${PORT_BY_ID['quota-mcp'].port} --respect-stopped --json [--reload] 托管运行 127.0.0.1:${PORT_BY_ID['quota-mcp'].port} 的 quota-mcp（校验 /proc 回环监听归属与 classifyHttpLiveness()）。`,
    },
  },
  {
    order: '09',
    scriptOrCommand: 'bash tools/proj/proj web doctor',
    logOrState: '~/.config/proj/web.tsv, :6770, :6771',
    description: {
      en: 'Final read-only runtime smoke gate (<2s; mutates no $PROJ_STATE, supervisor registry/process state, or KB notes — though probing quota-mcp /health opens quota.sqlite, which can initialize or migrate an uninitialized ledger): verifies active (non-.stopped) supervised Managed services own their TCP listeners and return HTTP 200 on /health, reads and validates persisted $QUOTA_STATE/http.env before skipping on a failed service to probe quota-mcp allowed-host Host header when configured, and runs a one-shot unauthenticated POST /mcp tools/list write-fence probe on :6770 — exiting 0 when no check fails (skip/stopped permitted; inspect per-check status) and turning any unresolved autostart port-conflict into a non-zero post-start.sh exit.',
      'zh-cn': '最终只读运行时冒烟门禁（<2s；不修改 $PROJ_STATE、监督注册表/进程状态或知识库笔记——注意探测 quota-mcp /health 会打开 quota.sqlite，若账本尚未初始化则会创建或迁移表结构）：校验所有未标记 .stopped 的受管服务由 web-supervisor.py 监督、拥有 TCP 监听套接字且 /health 返回 HTTP 200；在因 Check A 失败跳过前先读取并校验持久化 $QUOTA_STATE/http.env（配置完整时探测 quota-mcp 允许主机头）；并向 :6770 发送单次未鉴权 POST /mcp tools/list 探针校验写入围栏——无 fail 即退出 0（允许 skip/stopped，请逐项检查 status），并将 autostart 遗留的未解决端口冲突转为 post-start.sh 非零退出码。',
    },
  },
];

export const CLI_CONTRACTS = {
  projProject: [
    {
      command: 'proj project list [--json]',
      description: {
        en: 'List repos under $PROJ_ROOT with name, category, branch, dirty count, upstream sync, last commit, and remote URL.',
        'zh-cn': '列出 $PROJ_ROOT 下所有仓库的名称、分类、分支、未提交变更数、上下游同步状态、最近提交时间及远端地址。',
      },
    },
    {
      command: 'proj project categories [--json]',
      description: {
        en: 'Print all category names and descriptions.',
        'zh-cn': '输出全部项目分类名称与说明。',
      },
    },
    {
      command: 'proj project clone CATEGORY REPO_OWNER_OR_URL',
      description: {
        en: 'Clone into CATEGORY (routes GitHub repos through gh using GH_TOKEN; non-GitHub hosts set GIT_TERMINAL_PROMPT=0).',
        'zh-cn': '克隆至指定分类（GitHub 仓库走 gh 鉴权，其余仓库以 GIT_TERMINAL_PROMPT=0 快速失败）。',
      },
    },
    {
      command: 'proj project move CATEGORY/REPO_NAME TARGET_CATEGORY',
      description: {
        en: 'Move a repo between categories (or root), leaving a compat symlink and updating project-scope skill manifest paths.',
        'zh-cn': '在分类或 root 间迁移仓库，保留兼容软链并自动更新 installed.tsv 中的项目级技能路径。',
      },
    },
    {
      command: 'proj project fetch-all',
      description: {
        en: 'Quietly fetch all remotes across $PROJ_ROOT (GIT_TERMINAL_PROMPT=0, 30s timeout per repo).',
        'zh-cn': '静默抓取 $PROJ_ROOT 下所有仓库远端更新（关闭交互提示，单库 30s 超时）。',
      },
    },
    {
      command: 'proj project delete CATEGORY/REPO_NAME --yes',
      description: {
        en: 'Destructive: requires --yes; refuses paths outside $PROJ_ROOT and removes compat symlinks safely.',
        'zh-cn': '危险操作：必须传 --yes；禁止越界删除并安全清理兼容软链而不误删目标目录。',
      },
    },
  ],
  projSkill: [
    {
      command: 'proj skill sources [--json]',
      description: {
        en: 'List configured skill source repositories from ~/.config/proj/sources.tsv (fresh init seeds mattpocock, pstack, and humanlayer at https://github.com/humanlayer/skills.git).',
        'zh-cn': '列出 ~/.config/proj/sources.tsv 中已配置的技能源仓库（空库首次初始化预置 mattpocock、pstack 与 humanlayer：https://github.com/humanlayer/skills.git）。',
      },
    },
    {
      command: 'proj skill sync SOURCE',
      description: {
        en: 'Clone or fast-forward the cached source repository under ~/.cache/proj/sources/SOURCE.',
        'zh-cn': '克隆或 fast-forward 同步缓存技能源仓库。',
      },
    },
    {
      command: 'proj skill list SOURCE [--json]',
      description: {
        en: 'Recursively discover skills in a synced source (including nested plugins/PLUGIN/skills/SKILL/SKILL.md layouts) using unified YAML frontmatter parsing (path, category, skill, installed status, description).',
        'zh-cn': '递归扫描已同步技能源（含 plugins/PLUGIN/skills/SKILL/SKILL.md 嵌套结构），通过统一 YAML frontmatter 解析输出路径、分类、名称、安装状态与简介。',
      },
    },
    {
      command: 'proj skill preset SOURCE',
      description: {
        en: 'Print recommended starter skills from ~/.config/proj/presets/SOURCE.txt.',
        'zh-cn': '输出 ~/.config/proj/presets/SOURCE.txt 中的推荐预设技能列表。',
      },
    },
    {
      command: 'proj skill install SOURCE SKILL [--scope user|project] [--project CATEGORY/REPO_NAME]',
      description: {
        en: 'Install a skill (resolving directory basename first, then YAML frontmatter name fallback) into ~/.agents/skills (user) or project .agents/skills and record its source commit SHA.',
        'zh-cn': '按目录名优先、YAML frontmatter name 回退定位并安装技能至用户或项目目录，并在 manifest 中记录对应源目录的最近提交 SHA。',
      },
    },
    {
      command: 'proj skill install-preset SOURCE [--scope user|project] [--project CATEGORY/REPO_NAME]',
      description: {
        en: 'Plain-text headless command (does not support --json): non-interactively install every non-comment skill in ~/.config/proj/presets/SOURCE.txt via skill_install (defaults to --scope user; --scope project requires --project CATEGORY/REPO_NAME; exits 2 on unknown standalone flags such as standalone --json, missing option values, or wrong positional count; exits 1 on invalid option values such as --scope bogus or --scope --json, invalid/missing --project, unknown source, missing/empty/symlinked preset, or failed install).',
        'zh-cn': '纯文本无头命令（不支持 --json）：非交互安装 ~/.config/proj/presets/SOURCE.txt 中的全部非注释预设技能（默认 --scope user；--scope project 需传 --project CATEGORY/REPO_NAME；未知独立标志如独立 --json、缺少选项取值或位置参数个数错误退出 2；无效选项取值如 --scope bogus 或 --scope --json、无效/缺失 --project、未知源、预设缺失/为空/软链或安装失败退出 1）。',
      },
    },
    {
      command: 'proj skill installed [--json]',
      description: {
        en: 'Inspect installed skills and staleness status (current, outdated, gone-from-source, or unknown).',
        'zh-cn': '检查已安装技能及其更新状态（current、outdated、gone-from-source、unknown）。',
      },
    },
    {
      command: 'proj skill upgrade',
      description: {
        en: 'Reinstall outdated or SHA-less legacy skills from their synced sources.',
        'zh-cn': '从已同步源重新安装过时或缺失 SHA 记录的技能。',
      },
    },
    {
      command: 'proj skill doctor [--json]',
      description: {
        en: 'Report missing-files, untracked skills (including origin-aware proj-cli, orca-bot-playbook, and orca-bundled checks), compat-link symlinks, and category-skill-warning rows.',
        'zh-cn': '巡检 missing-files、untracked（含来源感知的 proj-cli、orca-bot-playbook 与 orca-bundled 校验）、compat-link 软链及 category-skill-warning 告警。',
      },
    },
    {
      command: 'proj skill remove SKILL --yes',
      description: {
        en: 'Destructive: uninstall a skill directory and prune its installed.tsv row (requires --yes).',
        'zh-cn': '危险操作：移除已安装技能目录并清理清单记录（必须传 --yes）。',
      },
    },
    {
      command: 'proj skill source-add SOURCE GIT_URL',
      description: {
        en: 'Plain-text headless command (does not support --json): register a skill source in ~/.config/proj/sources.tsv after validating ^[A-Za-z0-9][A-Za-z0-9._-]*$ (starts with ASCII letter/digit), rejecting HTTP(S)/file userinfo and SSH passwords while allowing passwordless SSH usernames (e.g. ssh://git@example.org/demo.git), rejecting tokens/traversal/query/fragment, and refusing duplicates (checks argument count, not flag names: exits 2 on missing/extra args including appended --json; exits 1 on invalid operands including --json in an operand slot, malformed name, rejected URL, or duplicate source; run proj skill sync SOURCE afterward).',
        'zh-cn': '纯文本无头命令（不支持 --json）：向 ~/.config/proj/sources.tsv 注册新技能源，校验名称符合 ^[A-Za-z0-9][A-Za-z0-9._-]*$（ASCII 字母或数字开头），拒绝 HTTP(S)/file userinfo 与 SSH 密码而允许无密码 SSH 用户名（如 ssh://git@example.org/demo.git），拒绝令牌/路径穿越/查询串/片段与重名覆盖（按参数数量而非标志名校验：缺参/多参含附加 --json 退出 2；无效位置参数含参数槽位中的 --json、非法名称、被拒 URL 或重名退出 1；随后执行 proj skill sync SOURCE）。',
      },
    },
    {
      command: 'proj skill source-remove SOURCE --yes',
      description: {
        en: 'Destructive: verify exact column-1 membership in sources.tsv and canonical realpath containment under $PROJ_CACHE/sources/ before removing the row and cached clone (requires --yes).',
        'zh-cn': '危险操作：校验 sources.tsv 第一列精确匹配与 $PROJ_CACHE/sources/ 规范路径 containment 后移除条目并删除本地缓存仓库（必须传 --yes）。',
      },
    },
  ],
  projWebDiscovery: [
    {
      command: 'proj web list [--json]',
      description: {
        en: 'Discover listening TCP sockets (filtering out tailscaled, agy, and vscode-server internals) with local and Tailnet URLs.',
        'zh-cn': '探测容器监听端口（自动过滤 tailscaled、agy 与 vscode-server 内部套接字）并生成本地及 Tailnet 地址。',
      },
    },
    {
      command: 'proj web url PORT [--local|--tailnet]',
      description: {
        en: `Print the service URL for PORT (default --tailnet -> http://${PLACEHOLDERS.tailnetHost}:PORT).`,
        'zh-cn': `输出指定端口的访问地址（默认 --tailnet -> http://${PLACEHOLDERS.tailnetHost}:PORT）。`,
      },
    },
    {
      command: 'proj web qr PORT [--png OUTPUT_PNG_PATH]',
      description: {
        en: 'Render an ANSI terminal QR code of the Tailnet URL or write a PNG file with qrencode.',
        'zh-cn': '在终端绘制 Tailnet URL 的 ANSI 二维码，或使用 --png 导出图片文件。',
      },
    },
  ],
  projWebManaged: [
    {
      command: 'proj web registered [--json]',
      description: {
        en: 'List managed daemons from ~/.config/proj/web.tsv with live status (running, restarting, stopping, legacy, unsupervised, stopped, port-conflict, or unverifiable) and PID.',
        'zh-cn': '列出 ~/.config/proj/web.tsv 中登记的受管服务及实时状态（running、restarting、stopping、legacy、unsupervised、stopped、port-conflict 或 unverifiable）与 PID。',
      },
    },
    {
      command: 'proj web status [SERVICE_NAME] [--json]',
      description: {
        en: 'Inspect all registered services or one SERVICE_NAME (only single-service proj web status SERVICE_NAME --json includes supervised, stopped_intentionally, starttime, child_pid, child_starttime, restarts, supervisor_state, last_exit_code, and last_exit_signal).',
        'zh-cn': '查看全部或单个 SERVICE_NAME 的受管服务状态（仅单服务 proj web status SERVICE_NAME --json 额外返回 supervised、stopped_intentionally、starttime、child_pid、child_starttime、restarts、supervisor_state、last_exit_code 与 last_exit_signal）。',
      },
    },
    {
      command: 'proj web start SERVICE_NAME PORT -- COMMAND_ARGS',
      description: {
        en: 'Register COMMAND_ARGS in web.tsv and launch behind tools/proj/web-supervisor.py (logs at ~/.config/proj/web-logs/SERVICE_NAME.log); verifies socket-inode ownership (PROJ_WEB_START_WAIT_MS default 2000) and replays at boot without preserving cwd.',
        'zh-cn': '将 COMMAND_ARGS 注册到 web.tsv 并在 tools/proj/web-supervisor.py 监督下后台启动（日志位于 ~/.config/proj/web-logs/SERVICE_NAME.log）；校验套接字 inode 归属（PROJ_WEB_START_WAIT_MS 默认 2000），容器开机重放时不保留原工作目录。',
      },
    },
    {
      command: 'proj web ensure SERVICE_NAME PORT [--reload] [--respect-stopped] [--json] -- COMMAND_ARGS',
      description: {
        en: 'Atomic single-owner start, reload (--reload), or legacy/unsupervised upgrade under $PROJ_STATE/web.lock; --respect-stopped preserves $PROJ_WEB_RUN/SERVICE_NAME.stopped across setups (--json emits {name, port, action, status, pid}; exits 0 ok, 2 port-conflict/usage, 1 hard error).',
        'zh-cn': '在 $PROJ_STATE/web.lock 下原子单属主拉起、重载（--reload）或升级 legacy/unsupervised 进程；传 --respect-stopped 时保留 $PROJ_WEB_RUN/SERVICE_NAME.stopped 意图停止状态（--json 返回 {name, port, action, status, pid}；退出码 0 正常，2 端口冲突/用法错误，1 硬错误）。',
      },
    },
    {
      command: 'proj web stop SERVICE_NAME | proj web restart SERVICE_NAME',
      description: {
        en: 'Verify process identity via kernel pidfd before signaling; stop records $PROJ_WEB_RUN/SERVICE_NAME.stopped while retaining the web.tsv row (inspects orphaned metadata too), and restart clears .stopped and relaunches.',
        'zh-cn': '发送信号前先经内核 pidfd 核验身份；stop 写入 $PROJ_WEB_RUN/SERVICE_NAME.stopped 并保留 web.tsv 注册行（同时安全回收孤立元数据），restart 清除 .stopped 后重新拉起。',
      },
    },
    {
      command: 'proj web logs SERVICE_NAME',
      description: {
        en: 'Print ~/.config/proj/web-logs/SERVICE_NAME.log (refuses symlinks and non-regular files via O_NOFOLLOW).',
        'zh-cn': '打印 ~/.config/proj/web-logs/SERVICE_NAME.log（通过 O_NOFOLLOW 拒绝符号链接与非常规文件）。',
      },
    },
    {
      command: 'proj web rm SERVICE_NAME --yes',
      description: {
        en: 'Confirm stop via pidfd before deleting metadata/.stopped and removing the web.tsv row (fails closed preserving state on unverifiable rc=3; requires --yes).',
        'zh-cn': '经 pidfd 确认进程停止后清理元数据与 .stopped 并注销 web.tsv 行（不可校验 rc=3 时 fail-closed 保留元数据；必须传 --yes）。',
      },
    },
    {
      command: 'proj web autostart',
      description: {
        en: 'Replay web.tsv under $PROJ_STATE/web.lock, honoring .stopped and upgrading legacy/unsupervised processes (exits 0 ok, 2 port-conflict only, 1 hard error).',
        'zh-cn': '在 $PROJ_STATE/web.lock 下重放 web.tsv，尊重 .stopped 并将 legacy/unsupervised 升级为受监督实例（退出码 0 成功，2 仅端口冲突，1 硬错误）。',
      },
    },
    {
      command: 'proj web doctor [--json]',
      description: {
        en: 'Runtime smoke probes (<2s shared wall-clock deadline, zero LLM calls, zero $PROJ_STATE/supervisor/KB mutations; quota-mcp /health opens quota.sqlite which can initialize/migrate an uninitialized store): checks supervisor/child identity, listener ownership & GET /health HTTP 200 (Check A), validates persisted $QUOTA_STATE/http.env before skipping on Check A failure and probes quota-mcp Host header when configured (Check B), and runs a one-shot unauthenticated :6770/mcp tools/list write-fence probe (Check C); exits 0 when no check fails (skip/stopped allowed; inspect per-check status), 1 on fail, 2 on bad flag.',
        'zh-cn': '运行时冒烟巡检（共享 <2s 墙钟截止时间，零上游 LLM 调用且不修改 $PROJ_STATE/监督状态/KB；注意 quota-mcp /health 会打开 quota.sqlite，若未初始化可能建表/迁移）：检查受管服务身份、监听归属与 /health HTTP 200（Check A），在因 Check A 失败跳过前先校验持久化 $QUOTA_STATE/http.env 并在配置完整时探测 quota-mcp 主机头（Check B），以及单次未鉴权 :6770/mcp tools/list 写入围栏探测（Check C）；无 fail 即退出 0（允许 skip/stopped，需检查各项 status），失败退出 1，参数错误退出 2。',
      },
    },
  ],
  projPrAudit: [
    {
      command: 'proj pr-audit [--repo DIR] [--base REF] [--head REF] [--pr-body PR_BODY_FILE] [--require-pr-body] [--json]',
      description: {
        en: 'Classify deterministic LOW | MEDIUM | HIGH diff blast-radius risk from merge-base(base, head)..head and run rollback_plan, public_safety, head-commit skill_parity, and standalone oxlint checks (validates --head .oxlintrc.json first, then checks PATH so skipped_missing_binary wins before target-emptiness/materialization while no_mjs_targets and 4 MiB per-blob materialization apply only when oxlint is present to run --disable-nested-config --deny-warnings over committed tools/kb/ and tools/quota/ .mjs blobs; advisory <= 25-line ## Structural Sketch guidance for MEDIUM/HIGH PRs; exits 0 ok, 1 check failed, 2 CLI/Git/unsafe-path error).',
        'zh-cn': '基于 merge-base(base, head)..head 确定性判定 LOW | MEDIUM | HIGH 爆炸半径风险等级，并执行 rollback_plan、public_safety、基于 --head 的 skill_parity 与独立 oxlint 静态检查（先校验 --head .oxlintrc.json，再检查 PATH 使 skipped_missing_binary 优先于空目标判定与落盘；仅当 oxlint 存在时才适用 no_mjs_targets 并在落盘阶段强制 4 MiB 上限后以 --disable-nested-config --deny-warnings 扫描 tools/kb/ 与 tools/quota/ .mjs Blob；MEDIUM/HIGH PR 建议附带 <= 25 行 ## Structural Sketch；退出码 0 通过，1 检查失败，2 参数/Git/非法路径错误）。',
      },
    },
  ],
  projBotTeam: [
    {
      command: 'proj bot-team list [--json]',
      description: {
        en: 'Inspect all 5 canonical universal topologies (a through e) with bot count, ownership track (environment vs repo-managed), hops per PR, and summary without touching $PROJ_STATE (exits 0 ok/help, 2 unknown flag or unexpected arg).',
        'zh-cn': '只读查看全部 5 种通用拓扑模式（a 至 e）的 Bot 数量、所有权轨道（environment 与 repo-managed）、跳数与摘要，且不触碰 $PROJ_STATE（成功或帮助退出 0，未知标志或多余参数退出 2）。',
      },
    },
    {
      command: 'proj bot-team render --pattern a|b|c|d|e --repo OWNER_REPO_OR_CAT_NAME --out OUT_DIR [--builder-agent AGENT_ID] [--auditor-agent AGENT_ID] [--fence-a PATHS] [--fence-b PATHS] [--allow-same-engine] [--dry-run] [--json]',
      description: {
        en: 'Render a deterministic Bot team bundle (charters + offer-bots.sh + labels.sh + 0-token --precheck automations.sh) to a fresh non-existent OUT_DIR (checked via dir_fd + O_NOFOLLOW | O_DIRECTORY | O_CLOEXEC and published atomically via renameat2 RENAME_NOREPLACE, rejecting existing paths even under --dry-run). Defaults: --builder-agent antigravity, --auditor-agent pi, --fence-a src/,tools/, --fence-b site/,docs/. Patterns b and c refuse identical builder/auditor engines unless --allow-same-engine is passed; local CATEGORY/REPO_NAME clones resolve github.com origins only. Exits 0 ok/help; exits 2 on missing/unknown verb, unknown flag, extra positional arg, missing/empty flag value, missing required --pattern/--repo/--out, or --pattern outside lowercase a..e; exits 1 on invalid ID/fence/repo/same-engine/symlink/existing --out/publish errors.',
        'zh-cn': '向尚不存在的全新 OUT_DIR 渲染确定性 Bot 小队产物包（含章程、offer-bots.sh、labels.sh 与 0-Token --precheck automations.sh；经 dir_fd + O_NOFOLLOW | O_DIRECTORY | O_CLOEXEC 校验并通过 renameat2 RENAME_NOREPLACE 原子发布，即便传入 --dry-run 也拒绝已存在目录）。默认值：--builder-agent antigravity、--auditor-agent pi、--fence-a src/,tools/、--fence-b site/,docs/。模式 b 与 c 默认拒绝同引擎，除非传 --allow-same-engine；本地 CATEGORY/REPO_NAME 克隆仅接受 github.com 远端。退出码：0 正常/帮助；2 缺少/未知子动词、未知标志、多余位置参数、空选项值、缺少必填项或 --pattern 非小写 a..e；1 非法 ID/围栏/仓库/同引擎冲突/软链/目标已存在或发布失败。',
      },
    },
    {
      command: 'proj bot-sync [apply|export] DIR [--bots CSV_BOTS] [--exclude CSV_GLOBS] [--mode apply|export] [--adopt] [--dry-run] [--json]',
      description: {
        en: 'Hydrate or back up SOUL.md and skills/ solely for declared Environment bots (.env-bot-managed, env-bot-managed SOUL comment marker, or bots.tsv); fail-closed refuses Repo-managed bots (Pattern c docs/factory/bots/ with .repo-managed and repo-managed SOUL comment marker) even with --adopt. Without --dry-run, --adopt stamps .env-bot-managed on both live and backup bot dirs.',
        'zh-cn': '仅针对显式声明的环境级 Bot（.env-bot-managed、env-bot-managed 注释标记或 bots.tsv）双向同步 SOUL.md 与 skills/；即便传入 --adopt 也对仓库托管 Bot（模式 c docs/factory/bots/ 含 .repo-managed 与 repo-managed 注释标记）fail-closed 拒绝。未传 --dry-run 时，--adopt 会在实时与备份目录两侧写入 .env-bot-managed。',
      },
    },
  ],
  projServer: [
    {
      command: 'proj server status [--json]',
      description: {
        en: `Check running state, advertised ws:// endpoint (:${PORT_BY_ID.orcad.port}), and latest pairing URL.`,
        'zh-cn': `查询运行状态、对外宣告的 ws:// 端点（:${PORT_BY_ID.orcad.port}）及最新配对链接。`,
      },
    },
    {
      command: `proj server pair-url [${PLACEHOLDERS.hostAddress}]`,
      description: {
        en: 'Ask the running server for a fresh revocable pairing link without restarting; pass YOUR_HOST_ADDRESS to override loopback remoteEnv on demand.',
        'zh-cn': '向运行中服务端签发新的可撤销配对链接而不中断会话；传入 YOUR_HOST_ADDRESS 可按需覆盖默认 loopback remoteEnv。',
      },
    },
    {
      command: 'proj server restart --yes',
      description: {
        en: 'Restart orca-ide serve via start-orca-server.sh using the invoking shell environment (does not reload devcontainer.json or .devcontainer/.env; briefly disconnects paired clients; requires --yes).',
        'zh-cn': '在当前 Shell 环境中通过 start-orca-server.sh 重启服务端（不会重新加载 devcontainer.json 或 .devcontainer/.env；已配对客户端会短暂断开；必须传 --yes）。',
      },
    },
    {
      command: 'proj self install-skill',
      description: {
        en: 'Install and refresh both built-in skills (tools/proj/proj-cli and tools/proj/skills/orca-bot-playbook including references/) into ~/.agents/skills/ under source=self, scope=user.',
        'zh-cn': '将全部内置技能（tools/proj/proj-cli 与含 references/ 的 tools/proj/skills/orca-bot-playbook）以 source=self、scope=user 安装并刷新至 ~/.agents/skills/。',
      },
    },
    {
      command: 'proj self update',
      description: {
        en: 'Fast-forward pull the devcontainer repo and refresh both built-in skills (proj-cli and orca-bot-playbook).',
        'zh-cn': '执行 git pull --ff-only 更新 devcontainer 仓库并同步刷新全部内置技能（proj-cli 与 orca-bot-playbook）。',
      },
    },
  ],
  kb: [
    {
      command: 'kb init',
      description: {
        en: 'Initialize $KB_ROOT directories, .gitignore, INDEX.md, Git repo, and SQLite schema.',
        'zh-cn': '初始化 $KB_ROOT 目录、.gitignore、INDEX.md、Git 仓库与 SQLite 表结构。',
      },
    },
    {
      command: 'kb status [--json]',
      description: {
        en: 'Show vault path, canonical/stale/draft counts, Git branch/HEAD, and remote URL.',
        'zh-cn': '输出知识库路径、规范笔记/过期/草稿数量、Git 状态与远端仓库地址。',
      },
    },
    {
      command: 'kb search "SEARCH_QUERY" [--domain DOMAIN] [--tag TAG] [--drafts] [--stale] [--limit N] [--json]',
      description: {
        en: 'Full-text search across canonical notes (plus staging drafts with --drafts) using SQLite FTS5.',
        'zh-cn': '基于 SQLite FTS5 执行全文检索（传 --drafts 可包含暂存草稿）。',
      },
    },
    {
      command: 'kb get NOTE_ID [--json]',
      description: {
        en: 'Read a note by DOMAIN/SLUG, unique SLUG, or draft:SLUG with staleness warnings.',
        'zh-cn': '按 DOMAIN/SLUG、唯一 SLUG 或 draft:SLUG 读取完整笔记与过期提醒。',
      },
    },
    {
      command: 'kb topics [--domain DOMAIN] [--tag TAG] [--stale] [--json]',
      description: {
        en: 'List all canonical topic notes, domains, and tag counts.',
        'zh-cn': '列出全部规范主题笔记、领域分类与标签计数。',
      },
    },
    {
      command: 'kb drafts [--json]',
      description: {
        en: 'List unpromoted research drafts under drafts/.',
        'zh-cn': '列出 drafts/ 目录下尚未入库的调研草稿。',
      },
    },
    {
      command: 'kb save-draft NOTE_SLUG [--stdin | --title TITLE --domain DOMAIN --summary SUMMARY --body BODY --source URL ...] [--json]',
      description: {
        en: 'Create or update drafts/NOTE_SLUG.md; repeat --tag, --source, --related, and --question as needed.',
        'zh-cn': '写入或更新 drafts/NOTE_SLUG.md；可重复传入 --tag、--source、--related 与 --question。',
      },
    },
    {
      command: 'kb promote NOTE_SLUG [--domain DOMAIN] [--into TARGET_SLUG] [--note "CHANGELOG_NOTE"] [--json]',
      description: {
        en: 'Promote draft to notes/DOMAIN/SLUG.md, rebuild INDEX.md + FTS5, and commit only [relPath, "INDEX.md"].',
        'zh-cn': '将草稿晋升为规范笔记，重建索引并仅按路径提交该笔记与 INDEX.md。',
      },
    },
    {
      command: 'kb delete-draft NOTE_SLUG [--json]',
      description: {
        en: 'Delete an abandoned draft from drafts/.',
        'zh-cn': '删除 drafts/ 下已废弃的草稿。',
      },
    },
    {
      command: 'kb ingest-youtube YOUTUBE_URL [--focus "PUBLIC_FOCUS"] [--focus-file FOCUS_FILE_PATH] [--clip START_END] [--max-zooms N] [--model MODEL_NAME] [--json]',
      description: {
        en: 'Zero-scrape Two-Pass Zoom-In for public YouTube videos (Pass 0 Data API v3 / oEmbed + local vault dedupe, Pass 1 0.5fps low-res index auto-chunked >120m, Pass 2 sequential 1.0fps high-res OCR up to maxZooms default 4, max 12). Never saves drafts or canonical notes (though Pass 0 searchNotes() may initialize vault scaffolding or sync the local SQLite FTS5 index), and rejects --api-key/--gemini-api-key/--youtube-api-key flags.',
        'zh-cn': '面向公开 YouTube 视频的零抓取双阶段变焦摄取（Pass 0 Data API v3 / oEmbed 与本地知识库去重、Pass 1 0.5fps 低清全局索引且 >120m 自动分片、Pass 2 串行 1.0fps 高清 OCR 最多 maxZooms 个窗口，默认 4、上限 12）。绝不保存草稿或规范笔记（Pass 0 的 searchNotes() 可能会初始化缺失目录或同步本地 SQLite FTS5 索引），并强制拒绝 --api-key/--gemini-api-key/--youtube-api-key 参数。',
      },
    },
    {
      command: 'kb reindex [--json]',
      description: {
        en: 'Rebuild INDEX.md and .kb/index.sqlite from canonical Markdown files.',
        'zh-cn': '从 Markdown 规范笔记重新构建 INDEX.md 与 SQLite FTS5 索引。',
      },
    },
    {
      command: 'kb remote set REMOTE_URL | kb remote create-github [REPO_NAME] | kb remote push',
      description: {
        en: 'Configure an optional Git backup remote, create a private GitHub repo, or push commits.',
        'zh-cn': '配置可选 Git 远端备份、创建私有 GitHub 仓库或推送提交。',
      },
    },
    {
      command: `kb setup [--skip-web] [--port ${PORT_BY_ID['kb-mcp'].port}] [--json]`,
      description: {
        en: `Idempotently clone KB_REMOTE if set, init vault, symlink kb, install researcher skill, register MCP clients, and supervise kb-mcp on :${PORT_BY_ID['kb-mcp'].port} via proj web ensure kb-mcp ${PORT_BY_ID['kb-mcp'].port} --respect-stopped --json (verifying /proc listener ownership and GET /health).`,
        'zh-cn': `幂等克隆 KB_REMOTE（若设置）、初始化库、安装 researcher 技能、配置各 Agent MCP，并通过 proj web ensure kb-mcp ${PORT_BY_ID['kb-mcp'].port} --respect-stopped --json 在 :${PORT_BY_ID['kb-mcp'].port} 监督运行 kb-mcp（校验 /proc 监听归属与 GET /health）。`,
      },
    },
    {
      command: 'kb mcp',
      description: {
        en: 'Run the stdio JSON-RPC 2.0 MCP server (all 8 tools: 4 read + 4 canWrite-gated, serialized through a sequential async promise queue).',
        'zh-cn': '启动 stdio JSON-RPC 2.0 MCP 服务（全部 8 个工具：4 只读 + 4 个 canWrite 受控工具，经串行异步 Promise 队列保序执行）。',
      },
    },
    {
      command: `kb serve [--port ${PORT_BY_ID['kb-mcp'].port}] [--host 0.0.0.0]`,
      description: {
        en: `Run Streamable HTTP MCP (/mcp) + read-only Web Knowledge Reader (/) on :${PORT_BY_ID['kb-mcp'].port}.`,
        'zh-cn': `在 :${PORT_BY_ID['kb-mcp'].port} 运行 Streamable HTTP MCP (/mcp) 与只读 Web 阅读器 (/)。`,
      },
    },
  ],
  quota: [
    {
      command: 'quota status [--fresh] [--provider PROVIDER] [--json]',
      description: {
        en: 'Inspect normalized 5h/7d/30d remaining percentages, source tiers, and reset/cooldown timers across all 7 providers (antigravity, claude, codex, copilot, deepseek, kimi, openrouter) under a kernel flock(2) lock and 60s TTL cache; triggers automatic 15s throttled session-log sync (bypassed on --fresh) and overlays active SQLite exhaustion latches (latched (WINDOW: REASON)).',
        'zh-cn': '查看全部 7 个 Provider（antigravity、claude、codex、copilot、deepseek、kimi、openrouter）归一化后的 5h/7d/30d 剩余配额百分比、来源层级与重置/冷却倒计时（带内核 flock(2) 单飞锁与 60s TTL 缓存）；同步触发 15s 节流自动会话日志同步（--fresh 可绕过节流），并在采集后叠加生效的 SQLite 耗尽锁存状态（latched (WINDOW: REASON)）。',
      },
    },
    {
      command: 'quota sync-logs [--json]',
      description: {
        en: 'Incrementally scan local Pi, Codex, and Claude JSONL session logs with symlink-safe containment (O_NOFOLLOW, realpathSync); atomically commits numeric token/turn/USD counters in session_telemetry, output_tokens > 0 recovery timestamps in pool_activity, passive allowlisted exhaustion latches in pool_latches, and log_cursors in one SQLite transaction under canonical allowlists with zero prompt or raw error text stored (also runs automatically every 15s inside collectQuota(), bypassed on --fresh).',
        'zh-cn': '以防符号链接越界校验（O_NOFOLLOW、realpathSync）按字节游标增量扫描本地 Pi、Codex 与 Claude JSONL 会话日志；在单个 SQLite 事务内原子写入数值型 Token/轮次/美元计数（session_telemetry）、output_tokens > 0 成功推理恢复时间戳（pool_activity）、白名单被动耗尽锁存记录（pool_latches）与 log_cursors，遵循严格规范白名单且绝不留存任何提示词或原始报错文本（collectQuota() 内亦自动每 15s 节流执行，--fresh 可绕过）。',
      },
    },
    {
      command: 'quota latch list [--json]',
      description: {
        en: 'List persisted SQLite exhaustion latches from pool_latches ordered by pool and widest window (w30 > w7 > w5) with effective_reset_at_ms countdowns (direct SQL SELECT; expiry/auto-clear runs during collection).',
        'zh-cn': '列出 pool_latches 中持久化的耗尽锁存记录，按配额池与最宽窗口（w30 > w7 > w5）排序并附 effective_reset_at_ms 倒计时（直接执行 SQL SELECT；过期与自动清除在采集阶段评估）。',
      },
    },
    {
      command: 'quota latch clear POOL_ID [--window 5h|7d|30d] [--json]',
      description: {
        en: 'Manually clear persisted exhaustion latch(es) for canonical POOL_ID (clears all windows when --window is omitted; --window also accepts canonical aliases w5|w7|w30).',
        'zh-cn': '手动清除规范 POOL_ID 的持久化耗尽锁存记录（省略 --window 时清除该池全部窗口；--window 同时接受 w5|w7|w30 规范别名）。',
      },
    },
    {
      command: 'quota recommend --size S|M|L|XL --role coding|reasoning|audit|design|fast [--preferred-agent AGENT_ID] [--allow-degrade] [--caller BOT_ID] [--fresh] [--json]',
      description: {
        en: 'Run P75 empirical shrinkage calibration, Gate 1 Hard Headroom check (raw_status !== "ok" rejects as unavailable before latch checks; raw_status: "ok" latched pools fail as quota_latched), Gate 2 expiry-aware anti-waste scoring, and 3-level degradation.',
        'zh-cn': '执行 P75 经验收缩校准、Gate 1 硬余量门控（raw_status !== "ok" 先于锁存检查直接拦截为 unavailable；raw_status: "ok" 且持锁池拦截为 quota_latched）、Gate 2 过期感知防浪费评分及 3 级降级决策。',
      },
    },
    {
      command: 'quota record start --run-id RUN_ID --size S|M|L|XL --role ROLE --pool POOL_ID --model MODEL_ID [--effort EFFORT_LEVEL] [--caller BOT_ID] [--json]',
      description: {
        en: 'Capture a raw unlatched pre-run snapshot (fresh: false, applyLatches: false; reuses TTL-valid cached snapshots or falls back to latest stored snapshots) and insert an open task_runs row into $QUOTA_STATE/quota.sqlite.',
        'zh-cn': '采集未叠加锁存的原生任务前快照（fresh: false、applyLatches: false；优先复用 TTL 内缓存或回退至最近已落盘快照），并在 $QUOTA_STATE/quota.sqlite 的 task_runs 表写入开始记录。',
      },
    },
    {
      command: 'quota record finish --run-id RUN_ID --outcome success|usage_limited|failed [--total-tokens N] [--window 5h|7d|30d] [--reset-at ISO_OR_EPOCH_MS] [--json]',
      description: {
        en: 'Capture raw unlatched post-run snapshot (applyLatches: false), compute window burn deltas, and mark window_crossed=1 on reset crossings; on usage_limited, upserts a task_run exhaustion latch (defaulting to w30 when native 5h/7d report > 0%, or honoring optional --window 5h|7d|30d|w5|w7|w30 and ISO-8601/epoch-ms --reset-at); on success (when total_tokens is unset or > 0), updates pool_activity.last_success_at_ms and clears active pool latches.',
        'zh-cn': '采集未叠加锁存的原生任务后快照（applyLatches: false）并计算消耗差值，跨重置边界时标记 window_crossed=1；当 outcome 为 usage_limited 时写入 task_run 耗尽锁存（原生 5h/7d 仍大于 0% 时默认锁存 w30，亦可通过 --window 5h|7d|30d|w5|w7|w30 与 ISO-8601/毫秒时间戳 --reset-at 显式指定）；当 outcome 为 success 且 total_tokens 未设或大于 0 时更新 pool_activity.last_success_at_ms 并清除该池激活锁存。',
      },
    },
    {
      command: 'quota history [--days 30] [--group-by model|task_size|day] [--json]',
      description: {
        en: 'Aggregate calibrated P75/average deltas, run outcomes, and incremental session telemetry spend over the lookback window (1-365 days).',
        'zh-cn': '按模型、任务规格或日期聚合历史任务消耗 P75/均值、运行结局分布及本地会话遥测估算开销（支持 1-365 天）。',
      },
    },
    {
      command: 'quota config get [CONFIG_KEY] [--json] | quota config set CONFIG_KEY CONFIG_VALUE [--json]',
      description: {
        en: 'Read or update allowlisted settings in $QUOTA_STATE/config.json; rejects secret-named keys and token-shaped values.',
        'zh-cn': '读取或修改 $QUOTA_STATE/config.json 中的白名单配置项；拒绝任何密钥命名字段或令牌格式取值。',
      },
    },
    {
      command: 'quota mcp',
      description: {
        en: 'Start the bounded newline-delimited JSON-RPC 2.0 stdio MCP server exposing all 4 quota_* tools.',
        'zh-cn': '启动带缓冲区背压保护的 stdio JSON-RPC 2.0 MCP 服务，暴露全部 4 个 quota_* 工具。',
      },
    },
    {
      command: `quota serve [--port ${PORT_BY_ID['quota-mcp'].port}] [--host 127.0.0.1] [--auth-token YOUR_HTTP_TOKEN]`,
      description: {
        en: `Serve the v8.4 EduView Bento dashboard (GET /), GET /health, GET /api/state, POST /auth/login & POST /auth/logout (Token Sign-In / SIGN OUT when auth is enabled), POST /mcp, and POST /statusline/claude on :${PORT_BY_ID['quota-mcp'].port}.`,
        'zh-cn': `在 :${PORT_BY_ID['quota-mcp'].port} 启动 v8.4 EduView Bento 面板（GET /）、GET /health、GET /api/state、POST /auth/login 与 POST /auth/logout（启用鉴权时提供 Token Sign-In / SIGN OUT）、POST /mcp 与 POST /statusline/claude。`,
      },
    },
    {
      command: `quota setup [--skip-web] [--port ${PORT_BY_ID['quota-mcp'].port}] [--json]`,
      description: {
        en: `Idempotently initialize SQLite ledger, 0600 $QUOTA_STATE/http.env persistence/reload marker, PATH links, quota-broker skill, agent MCP configs, Claude statusLine hook, and supervised quota-mcp on 127.0.0.1:${PORT_BY_ID['quota-mcp'].port} via proj web ensure quota-mcp ${PORT_BY_ID['quota-mcp'].port} --respect-stopped --json [--reload].`,
        'zh-cn': `幂等初始化 SQLite 账本、0600 $QUOTA_STATE/http.env 持久化与重载标记、命令软链、quota-broker 技能、各 Agent MCP 配置、Claude statusLine 钩子，并通过 proj web ensure quota-mcp ${PORT_BY_ID['quota-mcp'].port} --respect-stopped --json [--reload] 在 127.0.0.1:${PORT_BY_ID['quota-mcp'].port} 监督运行 quota-mcp。`,
      },
    },
    {
      command: 'proj quota SUBCOMMAND [ARGS...]',
      description: {
        en: 'Convenience wrapper in tools/proj/proj delegating directly to tools/quota/quota.',
        'zh-cn': 'tools/proj/proj 内置透传入口，直接将子命令与参数转发给 tools/quota/quota。',
      },
    },
  ],
  remotePreview: [
    {
      command: `cd /workspaces/orca/site && npm ci && BASE_PATH=/ npm run check`,
      description: {
        en: `Build ${PLACEHOLDERS.previewDir} for root-path serving (/) before starting http.server. The default BASE_PATH=/orca-devcontainer targets GitHub Pages subpath hosting and causes /orca-devcontainer/... assets to 404 when served at /.`,
        'zh-cn': `启动 http.server 前先以根路径（BASE_PATH=/）构建 ${PLACEHOLDERS.previewDir}。默认的 BASE_PATH=/orca-devcontainer 面向 GitHub Pages 子路径部署，直接挂载在 / 预览会导致 /orca-devcontainer/... 资源返回 404。`,
      },
    },
    {
      command: `proj web start docs-preview 3000 -- python3 -m http.server 3000 --directory ${PLACEHOLDERS.previewDir}`,
      description: {
        en: `Register a persistent preview daemon serving ONLY the root-built static output under ${PLACEHOLDERS.previewDir} at / (never the repo root).`,
        'zh-cn': `注册持久化预览守护进程，仅在 / 暴露 ${PLACEHOLDERS.previewDir} 下的根路径构建产物（切勿指向仓库根目录）。`,
      },
    },
    {
      command: 'proj web list --json && proj web url 3000 --tailnet',
      description: {
        en: `Confirm the listening port and print http://${PLACEHOLDERS.tailnetHost}:3000.`,
        'zh-cn': `校验端口监听状态并打印 http://${PLACEHOLDERS.tailnetHost}:3000。`,
      },
    },
    {
      command: `proj web qr 3000 && proj web qr ${PORT_BY_ID['tailnet-health'].port}`,
      description: {
        en: `Render terminal ANSI QR codes for the preview service and the :${PORT_BY_ID['tailnet-health'].port} live tailnet healthcheck.`,
        'zh-cn': `在终端绘制预览服务与 :${PORT_BY_ID['tailnet-health'].port} 健康检查页的扫码二维码。`,
      },
    },
  ],
  tailscale: [
    {
      command: 'tailscale status && tailscale ip -4',
      description: {
        en: 'Inspect tailnet peer connectivity and assigned node IPv4 address.',
        'zh-cn': '查看 tailnet 节点联机状态与分配的节点 IPv4 地址。',
      },
    },
    {
      command: 'proj web doctor --json',
      description: {
        en: 'Fast (<2s) runtime smoke check inspecting supervised Managed services (:6770, :6771), persisted $QUOTA_STATE/http.env Host-header acceptance on :6771, and one-shot unauthenticated :6770/mcp write-fence isolation. Exit 0 (ok: true) permits skip checks; inspect each check status (pass vs skip).',
        'zh-cn': '快速（<2s）运行时冒烟检查：校验受管服务（:6770、:6771）监督与健康状态、持久化 $QUOTA_STATE/http.env 对 :6771 Tailnet MagicDNS Host 头的放行情况，以及单次未鉴权 :6770/mcp 写入隔离探测。退出码 0（ok: true）允许存在 skip 项，请逐项核对 status（pass 与 skip）。',
      },
    },
    {
      command: 'pkill -x tailscaled && bash .devcontainer/start-tailscaled.sh',
      description: {
        en: 'Cleanly restart userspace tailscaled while preserving ~/.local/share/tailscale.',
        'zh-cn': '平滑重启用户态 tailscaled，同时保留 ~/.local/share/tailscale 登录状态。',
      },
    },
    {
      command: 'tailscale up --hostname=orca-devcontainer',
      description: {
        en: 'Re-authenticate the node if Tailscale key expiry occurs.',
        'zh-cn': '在节点密钥过期时重新拉起认证链接。',
      },
    },
  ],
} as const satisfies Record<string, readonly CliCommandSpec[]>;

export const KB_VAULT_PATHS: readonly KbPathSpec[] = [
  {
    pathPattern: 'notes/DOMAIN/SLUG.md',
    gitStatus: { en: 'Tracked in Git', 'zh-cn': '纳入 Git 追踪' },
    purpose: {
      en: 'Canonical, citation-backed living topic notes (verified_at, optional review_after, confidence, sources).',
      'zh-cn': '规范化的主题调研笔记，携带 verified_at、可选 review_after、confidence 与 sources 引用。',
    },
  },
  {
    pathPattern: 'INDEX.md',
    gitStatus: { en: 'Tracked in Git', 'zh-cn': '纳入 Git 追踪' },
    purpose: {
      en: 'Auto-generated catalog of canonical notes, rebuilt automatically on kb promote and kb reindex.',
      'zh-cn': '自动生成的全库主题索引目录，每次 kb promote 或 kb reindex 自动刷新。',
    },
  },
  {
    pathPattern: 'drafts/NOTE_SLUG.md',
    gitStatus: { en: 'Gitignored', 'zh-cn': '.gitignore 忽略' },
    purpose: {
      en: 'In-progress iterative drafts staged via kb save-draft; excluded from default search until promoted.',
      'zh-cn': '多轮调研期间由 kb save-draft 暂存的草稿，在正式晋升前默认不进入搜索结果。',
    },
  },
  {
    pathPattern: '.kb/index.sqlite',
    gitStatus: { en: 'Gitignored', 'zh-cn': '.gitignore 忽略' },
    purpose: {
      en: 'Disposable SQLite WAL database (notes, notes_fts using porter unicode61, plus reserved note_embeddings table).',
      'zh-cn': '可随时重建的 SQLite WAL 搜索库（含 notes、porter unicode61 分词 notes_fts 及预留 note_embeddings 表）。',
    },
  },
];

export const KB_HTTP_ENDPOINTS: readonly KbEndpointSpec[] = [
  {
    endpoint: 'POST /mcp',
    access: {
      en: 'Unauthenticated = 4 read tools only; Authorization: Bearer KB_MCP_TOKEN = all 8 tools (4 read + 4 canWrite-gated)',
      'zh-cn': '无鉴权 = 仅 4 个只读工具；携带 Authorization: Bearer KB_MCP_TOKEN = 全部 8 个工具（4 只读 + 4 个 canWrite 受控工具）',
    },
    behavior: {
      en: 'Streamable HTTP JSON-RPC 2.0 MCP (initialize, ping, tools/list, tools/call, resources/list, resources/read, prompts/list); hides kb_save_draft, kb_promote, kb_delete_draft, and kb_ingest_youtube and rejects calls with -32001 when unauthenticated.',
      'zh-cn': 'Streamable HTTP JSON-RPC 2.0 MCP（支持 initialize、ping、tools/list、tools/call、resources/list、resources/read、prompts/list）；未鉴权时隐藏 kb_save_draft、kb_promote、kb_delete_draft 与 kb_ingest_youtube，直接调用返回 -32001。',
    },
  },
  {
    endpoint: 'DELETE /mcp',
    access: { en: 'Open', 'zh-cn': '开放' },
    behavior: {
      en: 'Session close confirmation ({ ok: true }).',
      'zh-cn': '返回会话关闭确认（{ ok: true }）。',
    },
  },
  {
    endpoint: 'GET /',
    access: { en: 'Read-only (drafts/ excluded)', 'zh-cn': '只读（屏蔽 drafts/）' },
    behavior: {
      en: 'Web Knowledge Reader UI with domain/tag filters, [STALE] badges, and instant FTS5 search.',
      'zh-cn': 'Web 知识阅读器界面，支持按领域/标签过滤、过期提醒标识与实时 FTS5 检索。',
    },
  },
  {
    endpoint: 'GET /health',
    access: { en: 'Read-only', 'zh-cn': '只读' },
    behavior: {
      en: 'Returns { ok: true, ...status } from getStatus(kbRoot).',
      'zh-cn': '返回 { ok: true, ...status } 状态对象。',
    },
  },
  {
    endpoint: 'GET /api/notes',
    access: { en: 'Read-only (includeDrafts: false)', 'zh-cn': '只读（includeDrafts: false）' },
    behavior: {
      en: 'Query params q, domain, tag, stale (1/true), limit.',
      'zh-cn': '支持 q、domain、tag、stale（1/true）与 limit 查询参数。',
    },
  },
  {
    endpoint: 'GET /api/notes/DOMAIN/NOTE_SLUG',
    access: { en: 'Read-only', 'zh-cn': '只读' },
    behavior: {
      en: 'Returns validated canonical note JSON (400 on invalid slug, 404 if missing).',
      'zh-cn': '返回经过校验的规范笔记 JSON（非法 slug 返回 400，不存在返回 404）。',
    },
  },
];

export const QUOTA_COLLECTORS: readonly QuotaCollectorSpec[] = [
  {
    provider: 'Antigravity',
    method: 'agy usage --json (min v1.1.11)',
    tierAndPrecision: {
      en: 'tier1_native / exact',
      'zh-cn': 'tier1_native / exact（官方原生精确）',
    },
    windowsAndPools: {
      en: 'antigravity:gemini, antigravity:claude_gpt (5h; standby 100% + epoch-0 sets win_5h_inactive=1)',
      'zh-cn': 'antigravity:gemini、antigravity:claude_gpt（5h；待命 100% 且 epoch-0 标记 win_5h_inactive=1）',
    },
    notes: {
      en: 'Invokes agy without --disable-slash-commands so /usage never triggers a billed model turn.',
      'zh-cn': '严禁传入 --disable-slash-commands，避免 /usage 误触发计费模型对话轮次。',
    },
  },
  {
    provider: 'Codex',
    method: 'codex app-server stdio JSON-RPC (account/rateLimits/read)',
    tierAndPrecision: {
      en: 'tier1_native / exact',
      'zh-cn': 'tier1_native / exact（官方原生精确）',
    },
    windowsAndPools: {
      en: 'codex:default (5h primary + 7d secondary + reset credits)',
      'zh-cn': 'codex:default（5h 主窗口 + 7d 次窗口 + 重置额度信息）',
    },
    notes: {
      en: 'Handshakes initialize -> initialized -> account/rateLimits/read; API-key-only auth degrades cleanly without failing other collectors.',
      'zh-cn': '通过 initialize -> initialized -> account/rateLimits/read 握手指引读取；纯 API Key 登录状态会优雅降级而不影响其余采集器。',
    },
  },
  {
    provider: 'Kimi Code',
    method: 'KIMI_CODE_API_KEY (env first) or fallback pi auth check --provider kimi-coding --json + pi auth print-bearer-token --provider kimi-coding --min-expiry 1m / print-api-key -> GET https://api.kimi.com/coding/v1/usages',
    tierAndPrecision: {
      en: 'tier1_native / exact',
      'zh-cn': 'tier1_native / exact（官方原生精确）',
    },
    windowsAndPools: {
      en: 'kimi:default (5h + 7d + optional 30d limit_month_total / limit_month_code; untouched 5h sets win_5h_inactive=1)',
      'zh-cn': 'kimi:default（5h + 7d + 可选 30d limit_month_total / limit_month_code；未触及的 5h 标记 win_5h_inactive=1）',
    },
    notes: {
      en: 'Prioritizes a valid non-empty whitespace-free KIMI_CODE_API_KEY env var before falling back to bounded pi auth subprocesses (--min-expiry 1m prevents spurious refreshes caused by 15m OAuth TTL vs pi 30m default); KIMI_CODE_BASE_URL receives Authorization: Bearer and must point only to a trusted endpoint. Marks untouched 5h windows (rem_pct=100, used=0/absent, used_ratio=0/absent) as win_5h_inactive=1 (reset_at_ms=null), exposes strictly boolean extra.has_positive_booster (which never clears an exhaustion latch alone), strips booster_wallet/account IDs, never reads ~/.pi/agent/auth.json directly, and relies on the Dual-Source Exhaustion Latch for goods_version: 1 monthly blind spots where /usages omits monthly fields while 429 exceeded_current_quota_error rejects inference.',
      'zh-cn': '优先使用有效的非空且无空白字符环境变量 KIMI_CODE_API_KEY，仅在其未设置或无效时回退至受限 pi auth 子进程（--min-expiry 1m 可避免 15m OAuth TTL 与 pi 默认 30m 阈值冲突引发误刷新）；KIMI_CODE_BASE_URL 会直接接收 Authorization: Bearer，必须仅指向可信端点。未触及的 5h 窗口（rem_pct=100、used=0/缺失、used_ratio=0/缺失）标记 win_5h_inactive=1（reset_at_ms=null），仅暴露布尔值 extra.has_positive_booster（不能单独解除耗尽锁存），严格剥离 booster_wallet 及用户/订阅 ID，绝不直接读取 ~/.pi/agent/auth.json；针对 goods_version: 1 下 /usages 省略月度字段而推理返回 429 exceeded_current_quota_error 的盲区场景，由双源耗尽锁存持续拦截。',
    },
  },
  {
    provider: 'Copilot',
    method: 'gh api --hostname github.com /copilot_internal/user',
    tierAndPrecision: {
      en: 'tier1_native / exact',
      'zh-cn': 'tier1_native / exact（官方原生精确）',
    },
    windowsAndPools: {
      en: 'copilot:premium (30d monthly premium_interactions entitlement)',
      'zh-cn': 'copilot:premium（30d 月度高级请求额度）',
    },
    notes: {
      en: 'Delegates auth entirely to gh CLI; surfaces Retry-After HTTP 429/401/403 cooldowns in collector_state, while cleanly classifying access_type_sku: "subscription_ended" (or missing quota_snapshots with valid login + copilot_plan/SKU metadata) as unavailable (noCooldown: true) with consecutive_failures = 0 and zero retry cooldown escalation.',
      'zh-cn': '认证完全委托给 gh CLI；遇 HTTP 429/401/403 时解析 Retry-After 并在 collector_state 记录冷却期，同时将 access_type_sku: "subscription_ended"（或具备有效 login 与 copilot_plan/SKU 元数据但缺失 quota_snapshots 的响应）干净归类为 unavailable（noCooldown: true），保持 consecutive_failures = 0 且不触发重试冷却退避。',
    },
  },
  {
    provider: 'Claude Code',
    method: 'Passive statusLine hook -> POST /statusline/claude -> claude-statusline.json',
    tierAndPrecision: {
      en: 'tier2_telemetry / exact (optional tier3_oauth_optin disabled by default)',
      'zh-cn': 'tier2_telemetry / exact（可选 tier3_oauth_optin 默认关闭）',
    },
    windowsAndPools: {
      en: 'claude:default (5h + 7d + optional Fable weekly & extra spend)',
      'zh-cn': 'claude:default（5h + 7d + 可选 Fable 周限与额外消费字段）',
    },
    notes: {
      en: '15s flock-throttled local POST with 60m staleness TTL. Tier-3 OAuth probe requires enable_claude_oauth_probe=true + explicit CLAUDE_OAUTH_ACCESS_TOKEN (never reads ~/.claude/.credentials.json).',
      'zh-cn': '15s flock 节流本地推送，60m 过期保护；Tier-3 OAuth 探测仅在显式开启配置并提供 CLAUDE_OAUTH_ACCESS_TOKEN 时启用，绝不读取 ~/.claude/.credentials.json。',
    },
  },
  {
    provider: 'DeepSeek / OpenRouter',
    method: 'GET api.deepseek.com/user/balance · openrouter.ai/api/v1/credits',
    tierAndPrecision: {
      en: 'manual_budget / exact balance + estimated 30d cap projection',
      'zh-cn': 'manual_budget / 精确余额 + 30d 上限估算折算',
    },
    windowsAndPools: {
      en: 'deepseek:api, openrouter:api (projected onto 30d UTC monthly cap, default $30)',
      'zh-cn': 'deepseek:api、openrouter:api（按 UTC 自然月预算上限折算为 30d 窗口，默认 $30）',
    },
    notes: {
      en: 'Skipped with zero HTTP requests when DEEPSEEK_API_KEY / OPENROUTER_API_KEY is unset.',
      'zh-cn': '对应 API Key 未设置时直接跳过，不发起任何 HTTP 请求。',
    },
  },
  {
    provider: 'Session Telemetry',
    method: 'quota sync-logs + auto throttled syncSessionLogs() in collectQuota() (15s via quota_meta.last_log_sync_ms, bypassed on --fresh)',
    tierAndPrecision: {
      en: 'telemetry_only / estimated',
      'zh-cn': 'telemetry_only / estimated（纯遥测估算）',
    },
    windowsAndPools: {
      en: 'Scans ~/.pi/agent/sessions, ~/.codex/sessions, ~/.claude/projects -> session_telemetry, log_cursors, pool_latches, pool_activity (atomic SQLite tx)',
      'zh-cn': '增量扫描 ~/.pi/agent/sessions、~/.codex/sessions 与 ~/.claude/projects 原子写入 session_telemetry、log_cursors、pool_latches 与 pool_activity',
    },
    notes: {
      en: 'Runs automatically inside collectQuota() under collect.lock (15s throttle via quota_meta.last_log_sync_ms, bypassed on --fresh) and manually via quota sync-logs, failing closed on empty/nullish homeDir or env without HOME and enforcing symlink-safe path containment (O_NOFOLLOW, realpathSync). Atomically commits session_telemetry counters, pool_activity (output_tokens > 0 recovery), pool_latches (in-memory allowlisted quota-exhaustion classification ignoring transient 5xx/network/timeout blips), and log_cursors with zero prompt text, zero raw error strings, and zero zero-token error rows. Both session-logs.mjs and store.mjs enforce canonical allowlists (canonicalizeTelemetrySource/Provider/Model/PoolId + v2->v3 migration): recognized canonical provider aliases (e.g., kimi/kimi-coding/kimi-code/moonshot/moonshotai -> kimi, or openrouter) take precedence over model inference; when provider is absent or unrecognized, canonical Kimi models (kimi-*, /^k[23](?:[.-]|$)/, moonshot-*) infer kimi:default, while unrecognized providers/models normalize to unknown.',
      'zh-cn': '既在 collectQuota() 持有 collect.lock 期间自动执行（由 quota_meta.last_log_sync_ms 控制 15s 节流，传 --fresh 时绕过），也可通过 quota sync-logs 手动运行；对空/无效 homeDir 或缺少 HOME 的 env 执行 fail-closed，并全程验证防符号链接越界（O_NOFOLLOW、realpathSync）。在单个 SQLite 事务内原子提交 session_telemetry 数值计数、pool_activity（output_tokens > 0 恢复时间戳）、pool_latches（内存白名单耗尽分类，忽略瞬态 5xx/网络/超时抖动）与 log_cursors，绝不留存提示词、原始报错文本或零 Token 错误行。session-logs.mjs 与 store.mjs 双端执行规范白名单（canonicalizeTelemetrySource/Provider/Model/PoolId 及 v2->v3 迁移规范化）：可识别的规范 Provider 别名（如 kimi/kimi-coding/kimi-code/moonshot/moonshotai -> kimi 或 openrouter）优先于模型推断；当 provider 缺失或不可识别时，规范 Kimi 模型（kimi-*、/^k[23](?:[.-]|$)/、moonshot-*）推断为 kimi:default，未收录的 provider 或模型统一归一化为 unknown。',
    },
  },
];

export const QUOTA_PRIORS: readonly QuotaPriorSpec[] = [
  {
    size: 'S',
    w5Prior: '2.0%',
    w7Prior: '0.5%',
    w30Prior: '1.0%',
    gate1Multipliers: '5h 1.25x · 7d 1.25x · 30d 1.15x',
    profile: {
      en: 'Quick lookup or single-file edit; Gate 2 applies a -0.20 capability_fit guard on scarce 7d frontier pools unless preferred or 7d pressure >= 0.6.',
      'zh-cn': '快速检索或单文件微调；除非显式指定或 7d 过期压力 >= 0.6，否则 Gate 2 对稀缺 7d 前沿模型池施加 -0.20 保护降权。',
    },
  },
  {
    size: 'M',
    w5Prior: '8.0%',
    w7Prior: '2.0%',
    w30Prior: '3.5%',
    gate1Multipliers: '5h 1.25x · 7d 1.25x · 30d 1.15x',
    profile: {
      en: 'Multi-file feature work with tests; default baseline size used by the web dashboard.',
      'zh-cn': '多文件功能开发与单元测试；也是 Web 仪表盘启动时的默认任务规格。',
    },
  },
  {
    size: 'L',
    w5Prior: '20.0%',
    w7Prior: '6.0%',
    w30Prior: '9.5%',
    gate1Multipliers: '5h 1.35x · 7d 1.25x · 30d 1.15x',
    profile: {
      en: 'Cross-module refactor and verification; tightens 5h headroom safety multiplier to 1.35x.',
      'zh-cn': '跨模块重构与集成验证；将 5h 硬余量安全乘数收紧至 1.35x。',
    },
  },
  {
    size: 'XL',
    w5Prior: '40.0%',
    w7Prior: '12.0%',
    w30Prior: '18.0%',
    gate1Multipliers: '5h 1.35x · 7d 1.25x · 30d 1.15x',
    profile: {
      en: 'Full subsystem implementation or overnight run; rejects thin windows before mid-run truncation.',
      'zh-cn': '大型子系统实现或长程无人值守任务；严格拦截薄弱窗口，防止运行中途触发限流。',
    },
  },
];

export const QUOTA_HTTP_ENDPOINTS: readonly QuotaEndpointSpec[] = [
  {
    endpoint: 'GET /',
    access: {
      en: 'Read-only; precedence: Host check (403) -> GET-only (405) -> Origin check (403) -> ?token=... rejected with 401 regardless of auth config -> when HTTP auth is enabled (QUOTA_HTTP_TOKEN or --auth-token), requires Authorization: Bearer or a valid quota_session cookie (a valid Bearer request mints an 8h HttpOnly SameSite=Strict cookie, adding Secure over HTTPS; unauthenticated Accept: text/html returns 401 Token Sign-In HTML, non-HTML returns 401 JSON)',
      'zh-cn': '只读访问；校验顺序：Host（403）-> 仅限 GET（405）-> Origin（403）-> 无论鉴权配置如何均以 401 拒绝 ?token=... 查询参数 -> 启用 HTTP 鉴权（QUOTA_HTTP_TOKEN 或 --auth-token）时需携带 Authorization: Bearer 或有效 quota_session Cookie（合法 Bearer 请求签发 8h HttpOnly SameSite=Strict Cookie，HTTPS 下附加 Secure；未鉴权 Accept: text/html 返回 401 Token Sign-In 页面，非 HTML 返回 401 JSON）',
    },
    behavior: {
      en: 'Serves the self-contained v8.4 EduView Tactile Bento HTML dashboard (?size=S|M|L|XL&role=...) with strict inline CSP, embedded #ev-boot-json, and a conditional SIGN OUT header button when HTTP auth is enabled (or Token Sign-In form on 401).',
      'zh-cn': '返回零外部 CDN 的单页 v8.4 EduView Tactile Bento 仪表盘（支持 ?size=S|M|L|XL&role=...），内置严格 CSP、#ev-boot-json 初始快照与启用鉴权时显示的 SIGN OUT 页眉按钮（未鉴权 401 时渲染 Token Sign-In 表单）。',
    },
  },
  {
    endpoint: 'POST /auth/login',
    access: {
      en: 'Active only when HTTP auth is enabled (404 otherwise); POST-only (405); Host-validated; enforces auth CSRF policy (Sec-Fetch-Site: same-origin if present, canonical Origin if present, canonical Referer when Origin absent; CLI omitting all three permitted)',
      'zh-cn': '仅在启用 HTTP 鉴权时激活（未启用返回 404）；仅允许 POST（405）；校验 Host 与鉴权端点 CSRF 策略（存在 Sec-Fetch-Site 时必须为 same-origin，存在 Origin 时须匹配规范源，无 Origin 时若存在 Referer 须同源；三者均省略的 CLI 请求放行）',
    },
    behavior: {
      en: 'Accepts <= 4 KiB application/json or application/x-www-form-urlencoded token payload, enforces 5-failure/60s rate limit (429 + Retry-After), verifies via SHA-256 timingSafeEqual, and mints an 8h HttpOnly SameSite=Strict quota_session cookie (+Secure over HTTPS; 200 { ok: true } or 303 -> /).',
      'zh-cn': '接收 <= 4 KiB 的 application/json 或 application/x-www-form-urlencoded 令牌请求，执行 5 次/60s 暴力破解限流（429 + Retry-After），以 SHA-256 timingSafeEqual 校验后签发 8h HttpOnly SameSite=Strict quota_session Cookie（HTTPS 下附加 Secure；返回 200 { ok: true } 或表单 303 -> /）。',
    },
  },
  {
    endpoint: 'POST /auth/logout',
    access: {
      en: 'Active only when HTTP auth is enabled (404 otherwise); POST-only (405); Host-validated; enforces same auth CSRF policy as POST /auth/login',
      'zh-cn': '仅在启用 HTTP 鉴权时激活（未启用返回 404）；仅允许 POST（405）；校验 Host 与 POST /auth/login 相同的 CSRF 策略',
    },
    behavior: {
      en: 'Revokes the server-side session entry, clears quota_session (Max-Age=0), and returns 200 { ok: true } (or 303 -> / for form posts); invoked by the dashboard SIGN OUT button.',
      'zh-cn': '删除服务端会话记录并清除 quota_session Cookie（Max-Age=0），返回 200 { ok: true }（表单提交返回 303 -> /）；由仪表盘 SIGN OUT 按钮触发。',
    },
  },
  {
    endpoint: 'GET /health',
    access: {
      en: 'Host-validated healthcheck (no Bearer required)',
      'zh-cn': '仅校验 Host 头（无需 Bearer Token）',
    },
    behavior: {
      en: 'Returns { ok: true, http_live: true, ledger_ok: true|false, service: "quota-mcp", version: "0.3.0", pools: N } used by quota setup (classifyHttpLiveness()) and proj web doctor (status-line-only read).',
      'zh-cn': '返回 { ok: true, http_live: true, ledger_ok: true|false, service: "quota-mcp", version: "0.3.0", pools: N }，供 quota setup（classifyHttpLiveness()）与 proj web doctor（仅读取状态行）做就绪与冒烟校验。',
    },
  },
  {
    endpoint: 'GET /api/state',
    access: {
      en: 'Read-only JSON; precedence: Host check (403; loopback QUOTA_ALLOWED_HOSTS fail-closed without HTTP auth) -> GET-only (405) -> Origin check (403) -> ?token=... rejected with 401 regardless of auth config -> requires Authorization: Bearer or valid quota_session cookie when HTTP auth is enabled (QUOTA_HTTP_TOKEN or --auth-token; 401 JSON otherwise)',
      'zh-cn': '只读 JSON；校验顺序：Host（403；未配置 HTTP 鉴权时回环 QUOTA_ALLOWED_HOSTS fail-closed）-> 仅限 GET（405）-> Origin（403）-> 无论鉴权配置如何均以 401 拒绝 ?token=... -> 启用 HTTP 鉴权（QUOTA_HTTP_TOKEN 或 --auth-token）时需 Bearer 或有效 quota_session Cookie（否则返回 401 JSON）',
    },
    behavior: {
      en: 'Returns sanitized pools[] (including allowlist-validated exhaustion_latch metadata attached even on non-ok snapshots, with window_kind, reason_code, source, timestamps, effective_reset_at_ms, max_effective_reset_at_ms, active_latches[], and preserved native_windows), provider-keyed collectors object, P75 calibrations, active recommendation / recommendations_matrix (rejected[] marks non-ok pools unavailable before latch checks and marks raw_status: "ok" latched pools gate1_status: "quota_latched" with static reasons and exhaustion_latch), and 30d ledger summary (?fresh=1&size=...&role=...).',
      'zh-cn': '返回脱敏后的 pools[]（含经白名单校验的 exhaustion_latch 元数据，即使非 ok 快照也会附带：window_kind、reason_code、source、时间戳、effective_reset_at_ms、max_effective_reset_at_ms、active_latches[] 与保留的 native_windows）、按 provider 键索引的 collectors 对象、P75 校准值、推荐决策与 recommendations_matrix（rejected[] 中非 ok 池先于锁存检查标记为 unavailable，仅 raw_status: "ok" 且持锁池标记 gate1_status: "quota_latched" 并附静态原因及 exhaustion_latch）与 30 天账本汇总（支持 ?fresh=1&size=...&role=...）。',
    },
  },
  {
    endpoint: 'POST /mcp | DELETE /mcp',
    access: {
      en: 'Precedence: Host check (403) -> Origin check (403) -> quota_session cookies rejected with 401 regardless of auth config (even alongside Bearer) -> Authorization: Bearer required whenever HTTP auth is configured (QUOTA_HTTP_TOKEN or --auth-token, 401) -> method check (DELETE 200, non-POST 405)',
      'zh-cn': '校验顺序：Host（403）-> Origin（403）-> 无论鉴权配置如何均以 401 拒绝 quota_session Cookie（即使同时携带 Bearer）-> 配置 HTTP 鉴权（QUOTA_HTTP_TOKEN 或 --auth-token）时强制校验 Authorization: Bearer（401）-> 方法校验（DELETE 返回 200，非 POST 返回 405）',
    },
    behavior: {
      en: 'Streamable HTTP JSON-RPC 2.0 MCP (application/json, 1 MiB body cap, max 32 batch, 15s HTTP request-body read timeout — not tool execution timeout) with allowlist payload sanitization across quota_status, quota_recommend, quota_record_run, and quota_history (forwarding validated exhaustion_latch / latch / latches_cleared metadata with static formatLatchStaticReason strings and zero raw error text); DELETE /mcp returns { ok: true } as a stateless no-op without terminating any server-side MCP session.',
      'zh-cn': 'Streamable HTTP JSON-RPC 2.0 MCP（限制 application/json、1 MiB 体积、32 条批处理与 15s HTTP 请求体读取超时，而非工具执行超时），对 quota_status、quota_recommend、quota_record_run 与 quota_history 执行白名单脱敏（仅透传经校验的 exhaustion_latch / latch / latches_cleared 元数据与静态 formatLatchStaticReason 文本，零原始错误外泄）；DELETE /mcp 为无状态空操作，直接返回 { ok: true } 而不会终止任何服务端跟踪的 MCP 会话。',
    },
  },
  {
    endpoint: 'POST /statusline/claude',
    access: {
      en: 'Precedence: Host check (403) -> rejects EVERY request carrying any browser Origin header (including same-origin requests, not only cross-origin requests) with 403 -> quota_session cookies rejected with 401 regardless of auth config (even with Bearer) -> when HTTP auth is configured, requires Authorization: Bearer if either peer remoteAddress or Host header is non-loopback (401) -> POST-only (405) (claude-statusline-hook.sh attaches QUOTA_HTTP_TOKEN from process env or falls back read-only to 0600/0400 $QUOTA_STATE/http.env; keep :6771 private-Tailnet-only and block/auth this path at any 127.0.0.1 L7 reverse proxy)',
      'zh-cn': '校验顺序：Host（403）-> 拒绝所有携带任意浏览器 Origin 请求头的请求（包括同源请求，而非仅跨域请求，返回 403）-> 无论鉴权配置如何均以 401 拒绝 quota_session Cookie（即使携带 Bearer）-> 启用 HTTP 鉴权后，只要对端 remoteAddress 或 Host 头任一为非回环即强制要求 Authorization: Bearer（401）-> 仅限 POST（405）（claude-statusline-hook.sh 优先从进程环境读取 QUOTA_HTTP_TOKEN，未设置时只读回退至 0600/0400 的 $QUOTA_STATE/http.env；务必保持 :6771 仅限私有 Tailnet 访问，并在任何 127.0.0.1 L7 反向代理拦截或鉴权该路径）',
    },
    behavior: {
      en: 'Ingests throttled 64 KiB JSON from claude-statusline-hook.sh, strips all fields outside numeric windows/spend/plan_tier, and writes claude-statusline.json + tier2_telemetry SQLite snapshot.',
      'zh-cn': '接收 claude-statusline-hook.sh 推送的 64 KiB 以内 JSON，剥离除数值窗口/花费/plan_tier 外全部字段后原子写入 claude-statusline.json 与 tier2_telemetry SQLite 快照。',
    },
  },
];

export const QUOTA_MCP_TOOLS: readonly QuotaMcpToolSpec[] = [
  {
    name: 'quota_status',
    parameters: 'fresh?: boolean, provider?: antigravity|claude|codex|copilot|deepseek|kimi|openrouter',
    returns: {
      en: 'collected_at_ms, state_dir (omitted on HTTP), ttl_ms, fresh, normalized pools[] (rem_pct, reset_at_ms, precision, source_tier, win_5h_inactive, raw_status, optional exhaustion_latch with active_latches[], effective_reset_at_ms, max_effective_reset_at_ms, native_windows), and collectors (object keyed by provider) backoff/cooldown state.',
      'zh-cn': '返回 collected_at_ms、state_dir（HTTP 响应中脱敏省略）、ttl_ms、fresh、归一化 pools[]（含剩余百分比、重置时间戳、精度等级、待命标志、状态及可选 exhaustion_latch 含 active_latches[]、effective_reset_at_ms、max_effective_reset_at_ms、native_windows）及 collectors（按 provider 键索引的对象）冷却记录。',
    },
  },
  {
    name: 'quota_recommend',
    parameters: 'task_size: S|M|L|XL (req), task_role: coding|reasoning|audit|design|fast (req), preferred_agent?: string, allow_degrade?: boolean, caller?: string',
    returns: {
      en: 'action (proceed|downgrade|overflow_api|defer), degrade_level (0-3), selected candidate (pool_id, model, effort, score, waste_urgency, capability_fit, headroom_margin, est_delta, required_pct, borderline_near_reset), ranked candidates[], rejected[] (raw_status !== "ok" rejects as gate1_status: "unavailable" before latch checks; only raw_status: "ok" latched pools fail with gate1_status: "quota_latched", static reason, and sanitized exhaustion_latch), and next_safe_at_ms/next_safe_at_iso/delay_minutes on defer (accounting for surviving latch expiries, independently failing native windows, and cooldown retry_at_ms, or null when unknown).',
      'zh-cn': '返回 action（proceed|downgrade|overflow_api|defer）、degrade_level（0-3）、selected 推荐方案（含模型、推理强度、三维评分与 Gate 1 阈值；若启用 preferred_agent 且通过 Gate 1 可优先于最高分池）、candidates[]、rejected[]（raw_status !== "ok" 在检查锁存前即标记 gate1_status: "unavailable"；仅 raw_status: "ok" 的持锁池失败并标记 gate1_status: "quota_latched"、静态原因及脱敏 exhaustion_latch）以及延后时的最早安全恢复时间（综合存活锁存到期、独立未达标原生窗口与冷却 retry_at_ms，未知时为 null）。',
    },
  },
  {
    name: 'quota_record_run',
    parameters: 'phase: start|finish (req), run_id: string (req); start: task_size, task_role, pool_id, model_id, effort?, caller?; finish: outcome (success|usage_limited|failed), total_tokens?, window_kind? (5h|7d|30d|w5|w7|w30), reset_at?: string, reset_at_ms?: integer',
    returns: {
      en: 'phase, snapshot_captured (using raw unlatched applyLatches: false snapshots for calibration), snapshot_status, window_crossed (0|1 on finish), optional latch (on usage_limited) or latches_cleared (when > 0 on success), and persisted task_runs row (HTTP hashes task_id as run_HASH12).',
      'zh-cn': '返回 phase、snapshot_captured（校准采集使用未叠加锁存的原生快照 applyLatches: false）、snapshot_status、window_crossed（finish 阶段标记 0|1 是否跨重置边界）、可选 latch（usage_limited 时）或 latches_cleared（success 清除数量 > 0 时）以及包含任务前后余量与消耗差值的 task_runs 记录（HTTP 传输将 task_id 哈希脱敏为 run_HASH12）。',
    },
  },
  {
    name: 'quota_history',
    parameters: 'days?: integer (1-365, default 30), group_by?: model|task_size|day (default model)',
    returns: {
      en: 'totals (runs, completed_runs, crossed_runs, telemetry_rows, telemetry_tokens, estimated_usd), per-group P75 and average deltas (groups[]), and up to 20 recent_runs[].',
      'zh-cn': '返回 totals 汇总、按维度聚合的 groups[]（含各窗口 P75 与平均消耗差值、遥测 Token 与估算美元开销）及最多 20 条 recent_runs[]。',
    },
  },
];

const orcadPort = PORT_BY_ID.orcad;
const kbPort = PORT_BY_ID['kb-mcp'];
const quotaPort = PORT_BY_ID['quota-mcp'];
const tailnetPort = PORT_BY_ID['tailnet-health'];
const homeVol = VOLUME_BY_NAME['orca-node-home'];
const piVol = VOLUME_BY_NAME['orca-pi-home'];
const serverVol = VOLUME_BY_NAME['orca-server-data'];
const workspaceVol = VOLUME_BY_NAME['orca-workspaces'];
const categoryNamesSummary = PROJ_CATEGORIES.map((c) => c.name).join(' · ');

export const MONOLITH_PILLARS: readonly MonolithPillar[] = [
  {
    id: orcadPort.id,
    indexLabel: '01',
    codeLabel: `01 // ORCAD :${orcadPort.port}`,
    shortTitle: {
      en: 'Orca Server',
      'zh-cn': 'Orca 服务端',
    },
    accent: '#38bdf8',
    accentSoft: 'rgba(56, 189, 248, 0.24)',
    route: '/quickstart/',
    ctaLabel: {
      en: 'Quickstart & Pairing →',
      'zh-cn': '前往快速开始与配对 →',
    },
    command: CLI_CONTRACTS.projServer[0].command.replace(' [--json]', ' --json'),
    summary: {
      en: `Headless ${orcadPort.service} runtime on port ${orcadPort.port} with single-instance lock retry across container rebuild swaps.`,
      'zh-cn': `运行于 ${orcadPort.port} 端口的无头 ${orcadPort.service} 运行时，重建切换期间自动重试释放单实例锁。`,
    },
    telemetry: [
      { label: { en: 'ENDPOINT PORT', 'zh-cn': '监听端口' }, value: `:${orcadPort.port} (${orcadPort.bind})` },
      { label: { en: 'PAIRING ENV', 'zh-cn': '配对地址变量' }, value: `${ENV_VARS[1].name} (remoteEnv)` },
      { label: { en: 'STATE VOLUME', 'zh-cn': '状态持久化卷' }, value: `${serverVol.name} (${serverVol.mountPath})` },
    ],
    prism: {
      x: 240,
      baseY: 292,
      height: 186,
      halfWidth: 46,
      depthY: 24,
    },
  },
  {
    id: 'proj',
    indexLabel: '02',
    codeLabel: '02 // PROJ CLI',
    shortTitle: {
      en: 'Workspace & Skills',
      'zh-cn': '项目与技能 CLI',
    },
    accent: '#4f8ff7',
    accentSoft: 'rgba(79, 143, 247, 0.24)',
    route: '/proj-cli/',
    ctaLabel: {
      en: 'Explore proj CLI →',
      'zh-cn': '查看 proj CLI 手册 →',
    },
    command: CLI_CONTRACTS.projProject[0].command.replace(' [--json]', ' --json'),
    summary: {
      en: `Interactive TUI and headless --json CLI managing ${PROJ_CATEGORIES.length} project categories, skill manifests, and persistent web daemons.`,
      'zh-cn': `兼顾终端 TUI 与无头 --json 自动化接口，统一管理 ${PROJ_CATEGORIES.length} 类仓库目录、Agent 技能清单与守护进程。`,
    },
    telemetry: [
      { label: { en: 'CATEGORIES', 'zh-cn': '项目分类' }, value: categoryNamesSummary },
      { label: { en: 'SKILL SCOPES', 'zh-cn': '技能作用域' }, value: 'user (~/.agents/skills) · project' },
      { label: { en: 'WEB DAEMONS', 'zh-cn': '服务注册表' }, value: POST_START_STEPS[4].logOrState },
    ],
    prism: {
      x: 410,
      baseY: 292,
      height: 158,
      halfWidth: 46,
      depthY: 24,
    },
  },
  {
    id: kbPort.id,
    indexLabel: '03',
    codeLabel: `03 // KB VAULT :${kbPort.port}`,
    shortTitle: {
      en: 'Knowledge Vault',
      'zh-cn': '知识库与双传输 MCP',
    },
    accent: '#6366f1',
    accentSoft: 'rgba(99, 102, 241, 0.24)',
    route: '/kb-vault/',
    ctaLabel: {
      en: 'Inspect kb Vault →',
      'zh-cn': '查阅 kb 知识库架构 →',
    },
    command: CLI_CONTRACTS.kb[1].command.replace(' [--json]', ' --json'),
    summary: {
      en: `Git-backed Markdown vault with SQLite FTS5 indexing, 8 MCP tools over stdio + :${kbPort.port} HTTP /mcp, zero-scrape YouTube Zoom-In, and Web Reader.`,
      'zh-cn': `基于 Git 与 SQLite FTS5 的 Markdown 知识库，提供 stdio 与 :${kbPort.port} HTTP /mcp 共 8 个 MCP 工具、零抓取 YouTube 变焦摄取与 Web 阅读器。`,
    },
    telemetry: [
      { label: { en: 'HTTP / MCP PORT', 'zh-cn': 'HTTP / MCP 端口' }, value: `:${kbPort.port} (POST /mcp · GET /)` },
      { label: { en: 'INDEX ENGINE', 'zh-cn': '索引引擎' }, value: 'SQLite FTS5 (porter unicode61)' },
      { label: { en: 'VAULT PATH', 'zh-cn': '默认仓库路径' }, value: '/workspaces/projects/personal/knowledge' },
    ],
    prism: {
      x: 580,
      baseY: 292,
      height: 214,
      halfWidth: 46,
      depthY: 24,
    },
  },
  {
    id: 'tailnet',
    indexLabel: '04',
    codeLabel: `04 // TAILNET :${tailnetPort.port}`,
    shortTitle: {
      en: 'Userspace Mesh',
      'zh-cn': '用户态 Tailnet 组网',
    },
    accent: '#c86382',
    accentSoft: 'rgba(200, 99, 130, 0.24)',
    route: '/remote-access/',
    ctaLabel: {
      en: 'Tailnet Remote Access →',
      'zh-cn': '查看远程访问指南 →',
    },
    command: `proj web qr ${tailnetPort.port}`,
    summary: {
      en: 'Userspace tailscaled mesh reaching container localhost services from mobile devices with zero host port exposure.',
      'zh-cn': '以 userspace-networking 模式运行 tailscaled，无需宿主机开端口即可让手机通过加密网格访问容器服务。',
    },
    telemetry: [
      { label: { en: 'HEALTHCHECK', 'zh-cn': '健康检查端口' }, value: `:${tailnetPort.port} (6768 + 10000)` },
      { label: { en: 'NETWORK MODE', 'zh-cn': '网络模式' }, value: '--tun=userspace-networking' },
      { label: { en: 'NODE STATE', 'zh-cn': '节点密钥卷' }, value: `${homeVol.name} (~/.local/share/tailscale)` },
    ],
    prism: {
      x: 750,
      baseY: 292,
      height: 170,
      halfWidth: 46,
      depthY: 24,
    },
  },
  {
    id: 'volumes',
    indexLabel: '05',
    codeLabel: `05 // ${VOLUMES.length} VOLUMES`,
    shortTitle: {
      en: 'Volume Layering',
      'zh-cn': '四卷持久化分层',
    },
    accent: '#ff6b35',
    accentSoft: 'rgba(255, 107, 53, 0.24)',
    route: '/architecture/',
    ctaLabel: {
      en: 'View Volume Topology →',
      'zh-cn': '查看四卷拓扑结构 →',
    },
    command: 'docker volume ls --filter name=orca-',
    summary: {
      en: `Parent-before-child named volumes (${VOLUMES.map((v) => v.name).join(', ')}) preserve home, Pi, Orca pairings, and /workspaces across rebuilds.`,
      'zh-cn': `父卷先于子卷挂载的 ${VOLUMES.length} 重持久化卷拓扑，跨容器重建完整保留家目录、Pi 运行时、配对状态与工作区。`,
    },
    telemetry: [
      { label: { en: 'HOME + CHILDREN', 'zh-cn': '家目录与嵌套子卷' }, value: `${homeVol.name} -> ${piVol.name} · ${serverVol.name}` },
      { label: { en: 'WORKSPACES', 'zh-cn': '工作区持久化' }, value: `${workspaceVol.name} (${workspaceVol.mountPath})` },
      { label: { en: 'HOST OVERLAY', 'zh-cn': '宿主机挂载层' }, value: '/workspaces/orca (bind mount)' },
    ],
    prism: {
      x: 920,
      baseY: 292,
      height: 196,
      halfWidth: 46,
      depthY: 24,
    },
  },
];

export const EDITORIAL_INDEX: readonly EditorialIndexItem[] = [
  {
    numeral: '01',
    slugLabel: 'QUICKSTART & .ENV',
    route: '/quickstart/',
    meta: `.devcontainer/.env.example · :${orcadPort.port}`,
    title: {
      en: 'Quickstart, remoteEnv Precedence & First Pairing',
      'zh-cn': '快速开始、环境变量优先级与首次配对',
    },
    summary: {
      en: `Prepare .devcontainer/.env (${ENV_VARS[0].name}, optional ${ENV_VARS[2].name}), understand remoteEnv ${ENV_VARS[1].name} precedence, and pair safely.`,
      'zh-cn': `基于 .env.example 创建 .devcontainer/.env（${ENV_VARS[0].name}、可选 ${ENV_VARS[2].name}），厘清 remoteEnv 与 .env 优先级并完成安全配对。`,
    },
  },
  {
    numeral: '02',
    slugLabel: 'VOLUME TOPOLOGY',
    route: '/architecture/',
    meta: `${VOLUMES.length} NAMED VOLUMES · TRIXIE BASE`,
    title: {
      en: `Architecture & ${VOLUMES.length} Persistent Named Volumes`,
      'zh-cn': `系统架构与 ${VOLUMES.length} 个持久化命名卷分层`,
    },
    summary: {
      en: `Parent-before-child Docker mount ordering across ${VOLUMES.map((v) => v.name).join(', ')}.`,
      'zh-cn': `剖析 ${VOLUMES.map((v) => v.name).join('、')} 的父子叠加顺序与重建安全保证。`,
    },
  },
  {
    numeral: '03',
    slugLabel: 'LIFECYCLE HOOKS',
    route: '/architecture/#lifecycle-hooks',
    meta: `postCreate (${POST_CREATE_STEPS.length}) · postStart (${POST_START_STEPS.length})`,
    title: {
      en: 'Container Creation & Idempotent Startup Hooks',
      'zh-cn': '容器初始化与幂等启动生命周期钩子',
    },
    summary: {
      en: `Step-by-step trace of postCreateCommand ownership fixes and postStartCommand ${POST_START_STEPS.length}-step daemon orchestration.`,
      'zh-cn': `逐步拆解 postCreateCommand 权限修正与 postStartCommand ${POST_START_STEPS.length} 步后台守护进程编排链路。`,
    },
  },
  {
    numeral: '04',
    slugLabel: 'PROJ CLI',
    route: '/proj-cli/',
    meta: `${PROJ_CATEGORIES.length} CATEGORIES · WEB DOCTOR · PR AUDIT`,
    title: {
      en: 'proj CLI, Supervised Web Daemons, Web Doctor & PR Risk Tiers',
      'zh-cn': 'proj CLI：受监督 Web 服务、Web Doctor 与 PR 风险分级',
    },
    summary: {
      en: `Headless CLI (--json where supported), ${PROJ_CATEGORIES.length} /workspaces/projects categories (${categoryNamesSummary}), curated skill sources (mattpocock, pstack, humanlayer) with headless source-add / install-preset, supervised web daemons with proj web doctor, and proj pr-audit with Oxlint.`,
      'zh-cn': `覆盖无头 CLI（支持子命令提供 --json）、${PROJ_CATEGORIES.length} 个项目分类目录、精选技能源（mattpocock、pstack、humanlayer）及无头注册/预设安装、含 proj web doctor 冒烟巡检的受监督 Web 服务，以及集成 Oxlint 的 proj pr-audit 风险分级。`,
    },
  },
  {
    numeral: '05',
    slugLabel: `KB VAULT :${kbPort.port}`,
    route: '/kb-vault/',
    meta: 'SQLITE FTS5 · STDIO + HTTP /mcp',
    title: {
      en: 'kb Knowledge Vault, Dual MCP Server & Researcher Loop',
      'zh-cn': 'kb 知识库、双传输 MCP 服务与调研闭环',
    },
    summary: {
      en: `Markdown canonical notes, gitignored drafts/, porter unicode61 FTS5 search, 8 MCP tools (4 Bearer-gated), zero-scrape YouTube Zoom-In, and :${kbPort.port} Web Reader.`,
      'zh-cn': `规范笔记与草稿隔离工作流、FTS5 全文检索、8 个 MCP 工具（4 个 Bearer 鉴权）、零抓取 YouTube 双阶段变焦摄取与 :${kbPort.port} 只读 Web 阅读器详解。`,
    },
  },
  {
    numeral: '06',
    slugLabel: `QUOTA BROKER :${quotaPort.port}`,
    route: '/quota-broker/',
    meta: 'P75 ROUTER · STDIO + HTTP /mcp',
    title: {
      en: 'Quota Broker, P75 Calibration, Dual MCP & Bento UI',
      'zh-cn': 'Quota Broker：P75 校准、双传输 MCP 与 Bento 面板',
    },
    summary: {
      en: `Multi-provider quota ledger, P75 shrinkage & Gate 1/Gate 2 anti-waste routing, 4 MCP tools, and loopback-default :${quotaPort.port} EduView dashboard.`,
      'zh-cn': `多 Provider 配额账本、P75 经验校准与防浪费双门控调度、4 个 MCP 工具以及默认回环监听 :${quotaPort.port} 的 EduView Bento 仪表盘。`,
    },
  },
  {
    numeral: '07',
    slugLabel: 'BOT PLAYBOOK',
    route: '/bot-playbook/',
    meta: '5 TOPOLOGIES · G1-G10 · 0-TOKEN PRECHECK',
    title: {
      en: 'Orca Bots Playbook, Topologies & Software Factory Guardrails',
      'zh-cn': 'Orca Bot 编排实战指南、五种通用拓扑与十大护栏',
    },
    summary: {
      en: 'Expected Pain sizing, interactive Style C orbital constellations (a-e), 4-step HITL onboarding, dual-track charters, G1-G10 guardrails, and 9 anti-patterns.',
      'zh-cn': 'Expected Pain 定容评估、交互式 Style C 星座拓扑图（a–e）、4 步 HITL 上线工作流、双轨所有权、G1–G10 护栏与 9 大反模式。',
    },
  },
  {
    numeral: '08',
    slugLabel: `TAILNET :${tailnetPort.port}`,
    route: '/remote-access/',
    meta: 'USERSPACE MESH · WIREGUARD + DERP',
    title: {
      en: 'Tailscale Userspace Mesh & Zero-Host-Port Mobile Preview',
      'zh-cn': 'Tailscale 用户态网格与零端口暴露移动预览',
    },
    summary: {
      en: `Userspace tailscaled setup, :${tailnetPort.port} live healthcheck, explicit --directory QR preview workflow, and macOS/iOS operational constraints.`,
      'zh-cn': `用户态 tailscaled 工作原理、:${tailnetPort.port} 实时检查、显式 --directory 二维码预览流以及 macOS/iOS 约束说明。`,
    },
  },
];
