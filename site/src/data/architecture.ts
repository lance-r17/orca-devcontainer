export interface BilingualText {
  en: string;
  'zh-cn': string;
}

export interface PortSpec {
  port: number;
  id: 'orcad' | 'kb-mcp' | 'tailnet-health';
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
      component: 'Workspace CLIs',
      location: 'proj (/usr/local/bin/proj), kb (/usr/local/bin/kb)',
      details: {
        en: 'Symlinked directly to /workspaces/orca/tools/proj/proj and /workspaces/orca/tools/kb/kb.',
        'zh-cn': '直接软链至 /workspaces/orca/tools/proj/proj 与 /workspaces/orca/tools/kb/kb。',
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
    logOrState: '/home/node, /workspaces',
    description: {
      en: 'Fixes root-owned Docker named volume permissions on first mount (covers nested ~/.pi and ~/.config/orca).',
      'zh-cn': '首次挂载时修正 Docker 命名卷的 root 属主权限（递归覆盖嵌套子卷 ~/.pi 与 ~/.config/orca）。',
    },
  },
  {
    order: '02',
    scriptOrCommand: 'bash .devcontainer/../tools/proj/proj self install-skill',
    logOrState: '~/.agents/skills/proj-cli',
    description: {
      en: 'Installs the self-hosted proj-cli skill into ~/.agents/skills and records its commit SHA in ~/.config/proj/installed.tsv.',
      'zh-cn': '将内置 proj-cli 技能安装至 ~/.agents/skills 并登记到 ~/.config/proj/installed.tsv 清单。',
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
    logOrState: '~/.config/proj/web.tsv',
    description: {
      en: 'Replays all registered daemons in ~/.config/proj/web.tsv whose ports are not yet bound.',
      'zh-cn': '自动拉起 ~/.config/proj/web.tsv 中已注册但尚未监听的持久化 Web 服务。',
    },
  },
  {
    order: '06',
    scriptOrCommand: 'bash tools/proj/proj self install-skill',
    logOrState: '~/.agents/skills/proj-cli',
    description: {
      en: 'Refreshes ~/.agents/skills/proj-cli from tools/proj/proj-cli/ on every container start.',
      'zh-cn': '每次容器启动时刷新 ~/.agents/skills/proj-cli，使其与仓库内定义保持同步。',
    },
  },
  {
    order: '07',
    scriptOrCommand: 'bash tools/kb/kb setup',
    targetPort: PORT_BY_ID['kb-mcp'].port,
    logOrState: `:${PORT_BY_ID['kb-mcp'].port} (${PORT_BY_ID['kb-mcp'].logPath})`,
    description: {
      en: `Ensures vault + researcher skill + Antigravity/Codex/Pi MCP entries and keeps kb-mcp running on :${PORT_BY_ID['kb-mcp'].port}.`,
      'zh-cn': `确保知识库、researcher 技能、三大 Agent MCP 注册及 :${PORT_BY_ID['kb-mcp'].port} 端口上的 kb-mcp 守护进程处于就绪状态。`,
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
        en: 'List configured skill source repositories from ~/.config/proj/sources.tsv.',
        'zh-cn': '列出 ~/.config/proj/sources.tsv 中已配置的技能源仓库。',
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
        en: 'List skills in a synced source (path, category, skill, installed status, description).',
        'zh-cn': '列出指定技能源中可用的技能路径、分类、名称、安装状态与简介。',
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
        en: 'Install a skill into ~/.agents/skills (user) or project .agents/skills and record its source commit SHA.',
        'zh-cn': '安装技能至用户或项目目录，并在 manifest 中记录对应源目录的最近提交 SHA。',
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
        en: 'Report missing-files, untracked skills (including proj-cli and orca-bundled checks), and compat-link symlinks.',
        'zh-cn': '巡检 missing-files、untracked（含 proj-cli 与 orca-bundled 校验）及 compat-link 软链。',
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
      command: 'proj skill source-remove SOURCE --yes',
      description: {
        en: 'Destructive: remove a source entry from sources.tsv and delete its cached clone (requires --yes).',
        'zh-cn': '危险操作：从 sources.tsv 移除技能源并删除本地缓存仓库（必须传 --yes）。',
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
        en: 'List managed daemons from ~/.config/proj/web.tsv with live running/stopped status and PID.',
        'zh-cn': '列出 ~/.config/proj/web.tsv 中登记的持久化服务及其运行状态与 PID。',
      },
    },
    {
      command: 'proj web start SERVICE_NAME PORT -- COMMAND_ARGS',
      description: {
        en: 'Register COMMAND_ARGS in web.tsv and launch in background (logs at ~/.config/proj/web-logs/SERVICE_NAME.log); replayed at boot without preserving cwd.',
        'zh-cn': '将 COMMAND_ARGS 写入 web.tsv 并后台启动（日志位于 ~/.config/proj/web-logs/SERVICE_NAME.log）；容器开机重放时不保留原工作目录。',
      },
    },
    {
      command: 'proj web stop SERVICE_NAME | proj web restart SERVICE_NAME',
      description: {
        en: 'Stop or restart a registered service while retaining its registration row.',
        'zh-cn': '停止或重启已注册服务并保留其在 web.tsv 中的注册项。',
      },
    },
    {
      command: 'proj web logs SERVICE_NAME',
      description: {
        en: 'Print ~/.config/proj/web-logs/SERVICE_NAME.log.',
        'zh-cn': '打印指定服务的日志文件。',
      },
    },
    {
      command: 'proj web rm SERVICE_NAME --yes',
      description: {
        en: 'Stop the service if running and remove its row from web.tsv (requires --yes).',
        'zh-cn': '停止运行中的服务并从 web.tsv 注销（必须传 --yes）。',
      },
    },
    {
      command: 'proj web autostart',
      description: {
        en: 'Idempotently replay unregistered-port daemons from web.tsv (invoked by postStartCommand).',
        'zh-cn': '按 web.tsv 幂等拉起尚未监听的服务（由 postStartCommand 自动调用）。',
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
        en: 'Install tools/proj/proj-cli into ~/.agents/skills/proj-cli.',
        'zh-cn': '将仓库内 tools/proj/proj-cli 安装到 ~/.agents/skills/proj-cli。',
      },
    },
    {
      command: 'proj self update',
      description: {
        en: 'Fast-forward pull the devcontainer repo and refresh the proj-cli skill.',
        'zh-cn': '执行 git pull --ff-only 更新 devcontainer 仓库并刷新技能。',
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
        en: `Idempotently clone KB_REMOTE if set, init vault, symlink kb, install researcher skill, register MCP clients, and ensure kb-mcp daemon runs on :${PORT_BY_ID['kb-mcp'].port}.`,
        'zh-cn': `幂等克隆 KB_REMOTE（若设置）、初始化库、安装 researcher 技能、配置各 Agent MCP 并启动 :${PORT_BY_ID['kb-mcp'].port} 守护进程。`,
      },
    },
    {
      command: 'kb mcp',
      description: {
        en: 'Run the stdio JSON-RPC 2.0 MCP server (full read + write tools).',
        'zh-cn': '启动 stdio JSON-RPC 2.0 MCP 服务（完整读写工具）。',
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
      en: 'Unauthenticated = read-only; Authorization: Bearer KB_MCP_TOKEN = read + write',
      'zh-cn': '无鉴权 = 仅只读；携带 Authorization: Bearer KB_MCP_TOKEN = 允许读写',
    },
    behavior: {
      en: 'Streamable HTTP JSON-RPC 2.0 MCP (initialize, ping, tools/list, tools/call, resources/list, resources/read, prompts/list).',
      'zh-cn': 'Streamable HTTP JSON-RPC 2.0 MCP（支持 initialize、ping、tools/list、tools/call、resources/list、resources/read、prompts/list）。',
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

const orcadPort = PORT_BY_ID.orcad;
const kbPort = PORT_BY_ID['kb-mcp'];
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
      en: `Git-backed Markdown vault with SQLite FTS5 indexing, dual stdio + HTTP /mcp transport on :${kbPort.port}, and Web Reader.`,
      'zh-cn': `基于 Git 与 SQLite FTS5 的 Markdown 知识库，同时提供 stdio 与 :${kbPort.port} HTTP /mcp 及 Web 阅读器。`,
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
    meta: `${PROJ_CATEGORIES.length} CATEGORIES · --json · WEB RUNNER`,
    title: {
      en: 'proj CLI, Project Categories, Skills & Web Daemons',
      'zh-cn': 'proj CLI：项目分类、技能清单与 Web 守护进程',
    },
    summary: {
      en: `Headless --json commands, ${PROJ_CATEGORIES.length} /workspaces/projects categories (${categoryNamesSummary}), skill manifests, and boot-replayed web daemons.`,
      'zh-cn': `覆盖无头 --json 命令契约、${PROJ_CATEGORIES.length} 个项目分类目录、技能源/清单同步与跨重建自启的 Web 服务管理。`,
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
      en: `Markdown canonical notes, gitignored drafts/, porter unicode61 FTS5 search, Bearer-gated HTTP writes, and :${kbPort.port} Web Reader.`,
      'zh-cn': `规范笔记与草稿隔离工作流、FTS5 全文检索引擎、Bearer 鉴权远程写入与 :${kbPort.port} 只读 Web 阅读器详解。`,
    },
  },
  {
    numeral: '06',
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
