export interface BilingualText {
  en: string;
  'zh-cn': string;
}

export interface PortSpec {
  port: number;
  id: string;
  service: string;
  bind: string;
  envVar: string;
  logPath: string;
  protocol: string;
  summary: BilingualText;
}

export interface VolumeSpec {
  order: number;
  name: string;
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
  description: BilingualText;
}

export interface EnvVarSpec {
  name: string;
  defaultValue: string;
  requiredInEnvFile: boolean;
  sourceFile: string;
  description: BilingualText;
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

export const REPO_SLUG = 'lance-r17/orca-devcontainer';
export const QUICK_CLONE_COMMAND = 'git clone https://github.com/<you>/orca-devcontainer.git';

export const BASE_IMAGE_SPEC = {
  image: 'mcr.microsoft.com/devcontainers/javascript-node:5-26-trixie',
  distro: 'Debian Trixie (glibc 2.41)',
  features: [
    'ghcr.io/devcontainers/features/docker-in-docker:4 (moby: false)',
    'ghcr.io/devcontainers/features/go:1',
    'ghcr.io/devcontainers/features/python:1',
  ],
  bakedBinaries: [
    { name: 'orca-ide / orcad', path: '/opt/orca-server -> /usr/local/bin/orca-ide', source: 'stablyai/orca releases (SHA-256 verified)' },
    { name: 'gh', path: '/usr/bin/gh', source: 'GitHub CLI apt repo' },
    { name: 'tmux, gum, glow, fzf, qrencode', path: '/usr/bin/*', source: 'Debian + Charm apt repo' },
    { name: 'tailscale / tailscaled', path: '/usr/sbin/tailscaled', source: 'Tailscale Debian Trixie repo' },
    { name: 'pi', path: '~/.pi/agent/bin/pi -> /usr/local/bin/pi', source: 'pi.dev installer (user node)' },
    { name: 'agy', path: '~/.local/bin/agy -> /usr/local/bin/agy', source: 'antigravity.google CLI installer' },
    { name: 'proj', path: '/workspaces/orca/tools/proj/proj -> /usr/local/bin/proj', source: 'Repo symlink' },
    { name: 'kb', path: '/workspaces/orca/tools/kb/kb -> /usr/local/bin/kb', source: 'Repo symlink' },
  ],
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
    bind: '0.0.0.0:6770 (proj web daemon)',
    envVar: 'KB_PORT',
    logPath: '~/.config/proj/web-logs/kb-mcp.log',
    protocol: 'Streamable HTTP POST /mcp + Web Reader GET /',
    summary: {
      en: 'Read-only HTTP MCP & Knowledge Reader by default; Bearer KB_MCP_TOKEN unlocks MCP write tools.',
      'zh-cn': '默认提供只读 HTTP MCP 与 Web 知识阅读器；配置 Bearer KB_MCP_TOKEN 后可启用远程写入工具。',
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
      en: '~/.claude, ~/.codex, ~/.ssh, ~/.gitconfig, ~/.gemini/antigravity-cli, ~/.local/share/tailscale, ~/.config/proj, ~/.agents/skills, dotfiles & shell history',
      'zh-cn': '~/.claude、~/.codex、~/.ssh、~/.gitconfig、~/.gemini/antigravity-cli、~/.local/share/tailscale、~/.config/proj、~/.agents/skills、dotfiles 与 Shell 历史',
    },
    rebuildNote: {
      en: 'Preserves Tailscale node key, agent OAuth tokens, proj manifests, and shell history across rebuilds.',
      'zh-cn': '跨容器重建保留 Tailscale 节点密钥、Agent OAuth 凭据、proj 清单与 Shell 历史记录。',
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
      en: 'Pi binary (~/.pi/agent/bin/pi), auth credentials, settings, agent sessions, and Pi-local skills',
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
      en: '/workspaces/projects/<category>/<name> cloned repositories and /workspaces/projects/personal/knowledge vault',
      'zh-cn': '/workspaces/projects/<category>/<name> 克隆仓库与 /workspaces/projects/personal/knowledge 知识库',
    },
    rebuildNote: {
      en: 'All proj-managed clones and the Git-backed Knowledge Vault survive container deletion and rebuilds.',
      'zh-cn': '所有通过 proj 管理的项目克隆及 Git 知识库在容器删除和重建后完整保留。',
    },
  },
];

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
      en: 'your own serious side projects',
      'zh-cn': '个人主力独立项目（如默认 Knowledge Vault 所在位置）',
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
    defaultValue: '127.0.0.1 (remoteEnv)',
    requiredInEnvFile: false,
    sourceFile: '.devcontainer/devcontainer.json & .env.example',
    description: {
      en: 'Host IP/address embedded in orca:// pairing links; use 127.0.0.1 for local host or 100.x.y.z / LAN IP for remote clients.',
      'zh-cn': '写入配对链接的宿主机地址；同机客户端使用 127.0.0.1，跨设备访问填宿主局域网或 Tailscale 100.x.y.z IP。',
    },
  },
  {
    name: 'KB_REMOTE',
    defaultValue: '(optional, unset)',
    requiredInEnvFile: false,
    sourceFile: '.devcontainer/.env.example & tools/kb/lib/setup.mjs',
    description: {
      en: 'Optional Git URL or owner/repo cloned into $KB_ROOT on a fresh volume before initVault runs.',
      'zh-cn': '可选 Git 远端地址或 owner/repo；在空卷首次初始化时由 kb setup 先克隆至 $KB_ROOT。',
    },
  },
  {
    name: 'ORCA_SERVE_PORT',
    defaultValue: '6768',
    requiredInEnvFile: false,
    sourceFile: '.devcontainer/start-orca-server.sh',
    description: {
      en: 'Port bound by orca-ide serve; defaults to 6768 matching forwardPorts.',
      'zh-cn': 'orca-ide serve 监听端口，默认 6768，与 forwardPorts 一致。',
    },
  },
  {
    name: 'KB_PORT / KB_ROOT',
    defaultValue: '6770 / /workspaces/projects/personal/knowledge',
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
    sourceFile: 'tools/kb/lib/http.mjs',
    description: {
      en: 'Optional Bearer token enabling write MCP tools (kb_save_draft, kb_promote, kb_delete_draft) on POST /mcp.',
      'zh-cn': '可选 Bearer Token，用于授权 POST /mcp 执行知识库写入类工具。',
    },
  },
];

export const POST_CREATE_STEPS: readonly LifecycleStep[] = [
  {
    order: '01',
    scriptOrCommand: 'sudo chown -R node:node /home/node && sudo chown node:node /workspaces',
    description: {
      en: 'Fixes root-owned Docker named volume permissions on first mount (covers nested ~/.pi and ~/.config/orca).',
      'zh-cn': '首次挂载时修正 Docker 命名卷的 root 属主权限（递归覆盖嵌套子卷 ~/.pi 与 ~/.config/orca）。',
    },
  },
  {
    order: '02',
    scriptOrCommand: 'bash .devcontainer/../tools/proj/proj self install-skill',
    description: {
      en: 'Installs the self-hosted proj-cli skill into ~/.agents/skills and records it in ~/.config/proj/installed.tsv.',
      'zh-cn': '将内置 proj-cli 技能安装至 ~/.agents/skills 并登记到 ~/.config/proj/installed.tsv 清单。',
    },
  },
  {
    order: '03',
    scriptOrCommand: 'bash .devcontainer/../tools/kb/kb setup --skip-web',
    description: {
      en: 'Clones KB_REMOTE if set, initializes the Git vault + SQLite FTS5 index, links kb, and wires MCP configs without starting HTTP yet.',
      'zh-cn': '若配置 KB_REMOTE 则优先克隆，随后初始化 Git 知识库与 SQLite FTS5 索引并注册 MCP 客户端（跳过 Web 启动）。',
    },
  },
];

export const POST_START_STEPS: readonly LifecycleStep[] = [
  {
    order: '01',
    scriptOrCommand: 'bash .devcontainer/start-orca-server.sh',
    targetPort: 6768,
    description: {
      en: 'Starts orca-ide serve on :6768 with ORCA_PAIRING_ADDRESS; retries up to 10 times so rebuild handoff frees the single-instance lock.',
      'zh-cn': '在 :6768 启动 orca-ide serve 并写入 ORCA_PAIRING_ADDRESS；重建切换时最多重试 10 次等待旧容器释放锁。',
    },
  },
  {
    order: '02',
    scriptOrCommand: 'bash .devcontainer/start-agy-remote-control.sh',
    description: {
      en: 'Launches agy remote-control serve directly (PID 1 is docker-init, no systemd) using persisted OAuth tokens in ~/.gemini/antigravity-cli/.',
      'zh-cn': '因容器 PID 1 为 docker-init 且无 systemd，直接启动 agy remote-control serve，复用 home 卷中的 OAuth 凭据。',
    },
  },
  {
    order: '03',
    scriptOrCommand: 'bash .devcontainer/start-tailscaled.sh',
    description: {
      en: 'Starts tailscaled with --tun=userspace-networking and state in ~/.local/share/tailscale, then runs tailscale up --hostname=orca-devcontainer.',
      'zh-cn': '以 --tun=userspace-networking 启动 tailscaled（状态存入 ~/.local/share/tailscale），并执行 tailscale up --hostname=orca-devcontainer。',
    },
  },
  {
    order: '04',
    scriptOrCommand: 'bash .devcontainer/start-tailscale-healthcheck.sh',
    targetPort: 16768,
    description: {
      en: 'Starts tailscale-healthcheck.py on :16768 serving live tailscale ip -4 and tailscale status output.',
      'zh-cn': '在 :16768 启动 tailscale-healthcheck.py，提供实时 tailscale ip -4 与 tailscale status 检查页。',
    },
  },
  {
    order: '05',
    scriptOrCommand: 'bash tools/proj/proj web autostart',
    description: {
      en: 'Replays all registered daemons in ~/.config/proj/web.tsv whose ports are not yet bound.',
      'zh-cn': '自动拉起 ~/.config/proj/web.tsv 中已注册但尚未监听的持久化 Web 服务。',
    },
  },
  {
    order: '06',
    scriptOrCommand: 'bash tools/proj/proj self install-skill',
    description: {
      en: 'Refreshes ~/.agents/skills/proj-cli from tools/proj/proj-cli/ on every container start.',
      'zh-cn': '每次容器启动时刷新 ~/.agents/skills/proj-cli，使其与仓库内定义保持同步。',
    },
  },
  {
    order: '07',
    scriptOrCommand: 'bash tools/kb/kb setup',
    targetPort: 6770,
    description: {
      en: 'Ensures vault + researcher skill + Antigravity/Codex/Pi MCP entries and ensures the kb-mcp daemon runs on :6770.',
      'zh-cn': '确保知识库、researcher 技能、三大 Agent MCP 注册及 :6770 端口上的 kb-mcp 守护进程处于就绪状态。',
    },
  },
];

export const CLI_CONTRACTS = {
  proj: {
    project: [
      'proj project list [--json]',
      'proj project categories [--json]',
      'proj project clone <category> <owner/repo|url>',
      'proj project move <category/name> <target-category|root>',
      'proj project fetch-all',
      'proj project delete <category/name> --yes',
    ],
    skill: [
      'proj skill sources [--json]',
      'proj skill list <source> [--json]',
      'proj skill installed [--json]',
      'proj skill preset <source>',
      'proj skill sync <source>',
      'proj skill install <source> <skill> [--scope user|project] [--project <cat/name>]',
      'proj skill upgrade',
      'proj skill doctor [--json]',
      'proj skill remove <skill> --yes',
      'proj skill source-remove <name> --yes',
    ],
    web: [
      'proj web list [--json]',
      'proj web url <port> [--local|--tailnet]',
      'proj web qr <port> [--png <path>]',
      'proj web registered [--json]',
      'proj web start <name> <port> -- <command...>',
      'proj web stop|restart <name>',
      'proj web logs <name>',
      'proj web rm <name> --yes',
      'proj web autostart',
    ],
    server: [
      'proj server status [--json]',
      'proj server pair-url [address]',
      'proj server restart --yes',
      'proj self install-skill',
      'proj self update',
    ],
  },
  kb: [
    'kb init',
    'kb status [--json]',
    'kb search <query> [--domain X] [--tag Y] [--drafts] [--stale] [--limit N] [--json]',
    'kb get <domain/slug|slug|draft:slug> [--json]',
    'kb topics [--domain X] [--tag Y] [--stale] [--json]',
    'kb drafts [--json]',
    'kb save-draft <slug> [--stdin | --title T --domain D --summary S --body B --source U ...] [--json]',
    'kb promote <slug> [--domain D] [--into <slug>] [--note "..."] [--json]',
    'kb delete-draft <slug> [--json]',
    'kb reindex [--json]',
    'kb remote <set <url> | create-github [name] | push> [--json]',
    'kb setup [--skip-web] [--port 6770] [--json]',
    'kb mcp',
    'kb serve [--port 6770] [--host 0.0.0.0]',
  ],
  tailscale: [
    'tailscale status',
    'tailscale ip -4',
    'tailscale up --hostname=orca-devcontainer --timeout=10s',
    'pkill -x tailscaled && bash .devcontainer/start-tailscaled.sh',
  ],
};

export const MONOLITH_PILLARS: readonly MonolithPillar[] = [
  {
    id: 'orcad',
    indexLabel: '01',
    codeLabel: '01 // ORCAD :6768',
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
    command: 'proj server status --json',
    summary: {
      en: 'Headless orca-ide serve runtime on port 6768 with single-instance lock retry across container rebuild swaps.',
      'zh-cn': '运行于 6768 端口的无头 orca-ide serve 运行时，重建切换期间自动重试释放单实例锁。',
    },
    telemetry: [
      { label: { en: 'ENDPOINT PORT', 'zh-cn': '监听端口' }, value: ':6768 (forwardPorts)' },
      { label: { en: 'PAIRING ENV', 'zh-cn': '配对地址变量' }, value: 'ORCA_PAIRING_ADDRESS' },
      { label: { en: 'STATE VOLUME', 'zh-cn': '状态持久化卷' }, value: '~/.config/orca' },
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
    command: 'proj project list --json',
    summary: {
      en: 'Interactive TUI and headless --json CLI managing 6 project categories, skill manifests, and persistent web daemons.',
      'zh-cn': '兼顾终端 TUI 与无头 --json 自动化接口，统一管理 6 类仓库目录、Agent 技能清单与守护进程。',
    },
    telemetry: [
      { label: { en: 'CATEGORIES', 'zh-cn': '项目分类' }, value: 'work · personal · oss · experiments · learning · tools' },
      { label: { en: 'SKILL SCOPES', 'zh-cn': '技能作用域' }, value: 'user (~/.agents/skills) · project' },
      { label: { en: 'WEB DAEMONS', 'zh-cn': '服务注册表' }, value: '~/.config/proj/web.tsv' },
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
    id: 'kb',
    indexLabel: '03',
    codeLabel: '03 // KB VAULT :6770',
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
    command: 'kb status --json',
    summary: {
      en: 'Git-backed Markdown vault with SQLite FTS5 indexing, dual stdio + HTTP /mcp transport on :6770, and Web Reader.',
      'zh-cn': '基于 Git 与 SQLite FTS5 的 Markdown 知识库，同时提供 stdio 与 :6770 HTTP /mcp 及 Web 阅读器。',
    },
    telemetry: [
      { label: { en: 'HTTP / MCP PORT', 'zh-cn': 'HTTP / MCP 端口' }, value: ':6770 (POST /mcp · GET /)' },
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
    codeLabel: '04 // TAILNET :16768',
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
    command: 'proj web qr 16768',
    summary: {
      en: 'Userspace tailscaled mesh reaching container localhost services from mobile devices with zero host port exposure.',
      'zh-cn': '以 userspace-networking 模式运行 tailscaled，无需宿主机开端口即可让手机通过加密网格访问容器服务。',
    },
    telemetry: [
      { label: { en: 'HEALTHCHECK', 'zh-cn': '健康检查端口' }, value: ':16768 (6768 + 10000)' },
      { label: { en: 'NETWORK MODE', 'zh-cn': '网络模式' }, value: '--tun=userspace-networking' },
      { label: { en: 'NODE STATE', 'zh-cn': '节点密钥卷' }, value: '~/.local/share/tailscale' },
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
    codeLabel: '05 // 4 VOLUMES',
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
      en: 'Parent-before-child named volumes preserve home state, Pi runtime, Orca pairings, and /workspaces across rebuilds.',
      'zh-cn': '父卷先于子卷挂载的四重持久化卷拓扑，跨容器重建完整保留家目录、Pi 运行时、配对状态与工作区。',
    },
    telemetry: [
      { label: { en: 'HOME + CHILDREN', 'zh-cn': '家目录与嵌套子卷' }, value: 'orca-node-home -> .pi · .config/orca' },
      { label: { en: 'WORKSPACES', 'zh-cn': '工作区持久化' }, value: 'orca-workspaces (/workspaces)' },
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
    meta: '.devcontainer/.env.example · :6768',
    title: {
      en: 'Quickstart, Environment Variables & First Pairing',
      'zh-cn': '快速开始、环境变量配置与首次配对',
    },
    summary: {
      en: 'Prepare .devcontainer/.env from .env.example (GH_TOKEN, ORCA_PAIRING_ADDRESS, KB_REMOTE), boot the container, and pair clients safely.',
      'zh-cn': '基于 .env.example 创建 .devcontainer/.env（GH_TOKEN、ORCA_PAIRING_ADDRESS、KB_REMOTE），启动容器并完成安全配对。',
    },
  },
  {
    numeral: '02',
    slugLabel: 'VOLUME TOPOLOGY',
    route: '/architecture/',
    meta: '4 NAMED VOLUMES · TRIXIE BASE',
    title: {
      en: 'Architecture & 4 Persistent Named Volumes',
      'zh-cn': '系统架构与 4 个持久化命名卷分层',
    },
    summary: {
      en: 'Parent-before-child Docker mount ordering across orca-node-home, orca-pi-home, orca-server-data, and orca-workspaces.',
      'zh-cn': '剖析 orca-node-home、orca-pi-home、orca-server-data 与 orca-workspaces 的父子叠加顺序与重建安全保证。',
    },
  },
  {
    numeral: '03',
    slugLabel: 'LIFECYCLE HOOKS',
    route: '/architecture/#lifecycle-hooks',
    meta: 'postCreate · postStart · 7 DAEMONS',
    title: {
      en: 'Container Creation & Idempotent Startup Hooks',
      'zh-cn': '容器初始化与幂等启动生命周期钩子',
    },
    summary: {
      en: 'Exact step-by-step trace of postCreateCommand ownership fixes and postStartCommand background daemon orchestration.',
      'zh-cn': '逐步拆解 postCreateCommand 权限修正与 postStartCommand 七步后台守护进程编排链路。',
    },
  },
  {
    numeral: '04',
    slugLabel: 'PROJ CLI',
    route: '/proj-cli/',
    meta: '6 CATEGORIES · --json · WEB RUNNER',
    title: {
      en: 'proj CLI, Project Categories, Skills & Web Daemons',
      'zh-cn': 'proj CLI：项目分类、技能清单与 Web 守护进程',
    },
    summary: {
      en: 'Headless --json commands, 6 /workspaces/projects categories, mattpocock & pstack skill manifests, and persistent web service lifecycle.',
      'zh-cn': '覆盖无头 --json 命令契约、6 个项目分类目录、技能源/清单同步与跨重建自启的 Web 服务管理。',
    },
  },
  {
    numeral: '05',
    slugLabel: 'KB VAULT :6770',
    route: '/kb-vault/',
    meta: 'SQLITE FTS5 · STDIO + HTTP /mcp',
    title: {
      en: 'kb Knowledge Vault, Dual MCP Server & Researcher Loop',
      'zh-cn': 'kb 知识库、双传输 MCP 服务与调研闭环',
    },
    summary: {
      en: 'Markdown canonical notes, gitignored staging drafts, porter unicode61 FTS5 search, Bearer-gated write tools, and Web Knowledge Reader.',
      'zh-cn': '规范笔记与草稿隔离工作流、FTS5 全文检索引擎、Bearer 鉴权远程写入与只读 Web 阅读器详解。',
    },
  },
  {
    numeral: '06',
    slugLabel: 'TAILNET :16768',
    route: '/remote-access/',
    meta: 'USERSPACE MESH · WIREGUARD + DERP',
    title: {
      en: 'Tailscale Userspace Mesh & Zero-Host-Port Mobile Preview',
      'zh-cn': 'Tailscale 用户态网格与零端口暴露移动预览',
    },
    summary: {
      en: 'Out-of-the-box userspace tailscaled setup, :16768 live healthcheck, QR code preview workflow, and macOS/iOS operational constraints.',
      'zh-cn': '用户态 tailscaled 工作原理、:16768 实时状态检查、二维码移动预览流以及 macOS/iOS 约束说明。',
    },
  },
];
