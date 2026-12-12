import type { BilingualText } from './architecture';

export type BotPatternId = 'a' | 'b' | 'c' | 'd' | 'e';
export type OrbNodeKind = 'human' | 'bot' | 'sandbox';
export type OrbEngine = 'antigravity' | 'pi' | 'none';

export interface BotRoleSpec {
  id: string;
  role: BilingualText;
  agent: string;
  surface: string;
  poll: string;
}

export interface OrbNodeSpec {
  id: string;
  kind: OrbNodeKind;
  x: number;
  y: number;
  pillWidth: number;
  engine?: OrbEngine;
  badgeCode?: string;
  label: BilingualText;
  sublabel?: BilingualText;
}

export interface OrbEdgeSpec {
  from: string;
  to: string;
  tone: 'gold' | 'cyan' | 'indigo' | 'muted';
  dashed?: boolean;
  bidirectional?: boolean;
  cubicControl?: readonly [number, number, number, number];
}

export interface BotTopologySpec {
  id: BotPatternId;
  code: 'A' | 'B' | 'C' | 'D' | 'E';
  ownership: 'environment' | 'repo-managed';
  botsCount: string;
  hops: string;
  enginesSummary: BilingualText;
  shortHeading: BilingualText;
  canonicalName: BilingualText;
  tabCode: string;
  tabSublabel: BilingualText;
  scenarioLabel: BilingualText;
  expectedPain: BilingualText;
  whenToUse: BilingualText;
  whenToAvoid: BilingualText;
  queueLabels: readonly string[];
  roles: readonly BotRoleSpec[];
  renderCommand: string;
  nodes: readonly OrbNodeSpec[];
  edges: readonly OrbEdgeSpec[];
}

export interface ExecutionPrimitiveSpec {
  name: BilingualText;
  lifecycle: string;
  useFor: BilingualText;
  hygieneRule: BilingualText;
}

export interface GuardrailSpec {
  id: string;
  title: BilingualText;
  enforcement: BilingualText;
}

export interface AntiPatternSpec {
  index: number;
  pattern: BilingualText;
  failureMode: BilingualText;
  rootCause: BilingualText;
  countermeasure: BilingualText;
}

export const BOT_TOPOLOGIES: readonly BotTopologySpec[] = [
  {
    id: 'a',
    code: 'A',
    ownership: 'environment',
    botsCount: '1',
    hops: '0',
    enginesSummary: {
      en: 'antigravity + subagents / new-child',
      'zh-cn': 'antigravity + 只读子代理 / new-child',
    },
    shortHeading: {
      en: 'Pattern A — Solo Specialist',
      'zh-cn': '模式 A — 单兵专家',
    },
    canonicalName: {
      en: 'Solo Specialist + Subagents / Worker',
      'zh-cn': '单兵专家 + 只读子代理 / 临时工作树',
    },
    tabCode: 'PATTERN A',
    tabSublabel: {
      en: 'Solo · 1 Bot',
      'zh-cn': '单兵 · 1 Bot',
    },
    scenarioLabel: {
      en: 'Solo Tool / KB',
      'zh-cn': '单域工具 / 知识库',
    },
    expectedPain: {
      en: 'Single cohesive domain where one persistent bot stays under 40% context by offloading discovery and edits.',
      'zh-cn': '单一高内聚领域；通过外包只读检索与代码编辑，单个常驻 Bot 即可稳定保持在 40% 上下文预算内。',
    },
    whenToUse: {
      en: 'Single-domain CLIs, research and Knowledge Vault curation, daily repo utilities, or small repos with low merge contention.',
      'zh-cn': '单领域工具、调研与知识库整理、日常脚本维护，或合并冲突风险较低的中小型仓库。',
    },
    whenToAvoid: {
      en: 'High-risk shared repos requiring independent cross-engine PR sign-off before human review.',
      'zh-cn': '需要独立跨引擎审校把关高风险变更、且单一视角容易遗漏缺陷的仓库。',
    },
    queueLabels: ['agent:queued', 'agent:in-flight', 'agent:needs-owner', 'route:specialist'],
    roles: [
      {
        id: 'specialist',
        role: { en: 'Solo Specialist', 'zh-cn': '单兵专家' },
        agent: 'antigravity',
        surface: 'repo-wide',
        poll: '*/5 * * * *',
      },
    ],
    renderCommand:
      'proj bot-team render --pattern a --repo YOUR_GITHUB_USER/YOUR_REPO --out /tmp/team-a --dry-run --json',
    nodes: [
      {
        id: 'human',
        kind: 'human',
        x: 390,
        y: 56,
        pillWidth: 192,
        label: { en: 'Human Merge Gate', 'zh-cn': '人工合入终审' },
      },
      {
        id: 'specialist',
        kind: 'bot',
        x: 390,
        y: 234,
        pillWidth: 184,
        engine: 'antigravity',
        badgeCode: 'AG',
        label: { en: 'specialist (AG)', 'zh-cn': 'specialist (AG)' },
      },
      {
        id: 'subagents',
        kind: 'sandbox',
        x: 176,
        y: 428,
        pillWidth: 202,
        badgeCode: 'RO',
        label: { en: 'Read-Only Subagents', 'zh-cn': '只读探索子代理' },
      },
      {
        id: 'worker',
        kind: 'sandbox',
        x: 604,
        y: 428,
        pillWidth: 202,
        badgeCode: 'WT',
        label: { en: 'new-child Worktree', 'zh-cn': 'new-child 临时工作树' },
      },
    ],
    edges: [
      { from: 'specialist', to: 'human', tone: 'gold' },
      { from: 'specialist', to: 'subagents', tone: 'indigo', dashed: true, bidirectional: true },
      { from: 'specialist', to: 'worker', tone: 'cyan', dashed: true, bidirectional: true },
    ],
  },
  {
    id: 'b',
    code: 'B',
    ownership: 'environment',
    botsCount: '2-3',
    hops: '2',
    enginesSummary: {
      en: 'antigravity builders + pi auditor',
      'zh-cn': 'antigravity 构建 + pi 审计',
    },
    shortHeading: {
      en: 'Pattern B — Dual-Fence + Auditor',
      'zh-cn': '模式 B — 双围栏 + 审计',
    },
    canonicalName: {
      en: 'Dual Directory-Fenced Builders + Cross-Engine Auditor',
      'zh-cn': '双目录围栏构建者 + 跨引擎审计者',
    },
    tabCode: 'PATTERN B',
    tabSublabel: {
      en: 'Dual Fence · 2-3',
      'zh-cn': '双围栏 · 2-3',
    },
    scenarioLabel: {
      en: 'Code + Docs Split',
      'zh-cn': '代码与文档分栏',
    },
    expectedPain: {
      en: 'Orthogonal directories eliminate write conflicts via GitHub route labels while cross-engine audit catches blind spots.',
      'zh-cn': '通过正交目录围栏与路线标签消除写入冲突，同时引入跨引擎冷审计消除同源盲区。',
    },
    whenToUse: {
      en: 'Repos with clean directory boundaries (such as src/,tools/ vs site/,docs/) that do not need a Hub coordinator.',
      'zh-cn': '具备清晰目录隔离边界（如 src/,tools/ 与 site/,docs/）且无需中心协调者的仓库。',
    },
    whenToAvoid: {
      en: 'Tightly coupled features needing glossary updates, UI prototyping, and backend wiring on one shared branch.',
      'zh-cn': '需要在同一特性分支上联动建模、UI 原型与后端联调的高耦合需求。',
    },
    queueLabels: ['agent:queued', 'agent:in-flight', 'agent:needs-owner', 'route:fence-a', 'route:fence-b'],
    roles: [
      {
        id: 'builder-a',
        role: { en: 'Fence A Builder', 'zh-cn': '围栏 A 构建者' },
        agent: 'antigravity',
        surface: 'src/,tools/',
        poll: '*/5 * * * *',
      },
      {
        id: 'builder-b',
        role: { en: 'Fence B Builder', 'zh-cn': '围栏 B 构建者' },
        agent: 'antigravity',
        surface: 'site/,docs/',
        poll: '*/5 * * * *',
      },
      {
        id: 'auditor',
        role: { en: 'Cross-Engine Auditor', 'zh-cn': '跨引擎审计者' },
        agent: 'pi',
        surface: 'read-only (--detach)',
        poll: 'on-demand',
      },
    ],
    renderCommand:
      'proj bot-team render --pattern b --repo YOUR_GITHUB_USER/YOUR_REPO --out /tmp/team-b --builder-agent antigravity --auditor-agent pi --dry-run --json',
    nodes: [
      {
        id: 'human',
        kind: 'human',
        x: 390,
        y: 48,
        pillWidth: 192,
        label: { en: 'Human Merge Gate', 'zh-cn': '人工合入终审' },
      },
      {
        id: 'builder-a',
        kind: 'bot',
        x: 124,
        y: 156,
        pillWidth: 184,
        engine: 'antigravity',
        badgeCode: 'AG',
        label: { en: 'builder-a (AG)', 'zh-cn': 'builder-a (AG)' },
      },
      {
        id: 'builder-b',
        kind: 'bot',
        x: 656,
        y: 156,
        pillWidth: 184,
        engine: 'antigravity',
        badgeCode: 'AG',
        label: { en: 'builder-b (AG)', 'zh-cn': 'builder-b (AG)' },
      },
      {
        id: 'auditor',
        kind: 'bot',
        x: 390,
        y: 268,
        pillWidth: 184,
        engine: 'pi',
        badgeCode: 'PI',
        label: { en: 'auditor (PI)', 'zh-cn': 'auditor (PI)' },
      },
      {
        id: 'worktrees',
        kind: 'sandbox',
        x: 170,
        y: 444,
        pillWidth: 196,
        badgeCode: 'WT',
        label: { en: 'new-child Workers', 'zh-cn': 'new-child 工作树' },
      },
      {
        id: 'challenger',
        kind: 'sandbox',
        x: 610,
        y: 444,
        pillWidth: 196,
        badgeCode: 'BC',
        label: { en: 'Blind Challenger', 'zh-cn': '盲审挑战者 (--detach)' },
      },
    ],
    edges: [
      { from: 'builder-a', to: 'worktrees', tone: 'cyan', dashed: true },
      {
        from: 'builder-b',
        to: 'worktrees',
        tone: 'cyan',
        dashed: true,
        cubicControl: [542, 152, 520, 388],
      },
      { from: 'builder-a', to: 'auditor', tone: 'cyan' },
      { from: 'builder-b', to: 'auditor', tone: 'cyan' },
      { from: 'auditor', to: 'challenger', tone: 'indigo', dashed: true, bidirectional: true },
      { from: 'auditor', to: 'human', tone: 'gold' },
    ],
  },
  {
    id: 'c',
    code: 'C',
    ownership: 'repo-managed',
    botsCount: '5',
    hops: '6-10',
    enginesSummary: {
      en: 'orchestrator/ui/systems (AG) + strategist/auditor (PI)',
      'zh-cn': '编排/UI/系统 (AG) + 策略/审计 (PI)',
    },
    shortHeading: {
      en: 'Pattern C — 5-Role Factory',
      'zh-cn': '模式 C — 五角产品工厂',
    },
    canonicalName: {
      en: '5-Role Hub-and-Spoke Product Factory',
      'zh-cn': '五角色 Hub-and-Spoke 产品工厂',
    },
    tabCode: 'PATTERN C',
    tabSublabel: {
      en: 'Factory · 5 Bots',
      'zh-cn': '五角工厂 · 5',
    },
    scenarioLabel: {
      en: 'Full-Stack Product',
      'zh-cn': '全栈产品工厂',
    },
    expectedPain: {
      en: 'Justified only when domain invariants, UI prototypes, systems wiring, and E2E verification share one branch and exceed 40% context.',
      'zh-cn': '仅当同一分支同时跨越领域建模、UI 原型、后端联调与端到端测试、单角色必然突破 40% 上下文上限时才启用。',
    },
    whenToUse: {
      en: 'Multi-layer product features governed by GLOSSARY.md, docs/adr/, Human Dual Gates (spec + merge), and repo-tracked bot charters.',
      'zh-cn': '受 GLOSSARY.md、docs/adr/、人工双门控（规格签字 + 合入签字）及仓库托管章程约束的复杂产品交付。',
    },
    whenToAvoid: {
      en: 'Small fixes, docs-only repos, or single-surface tools where 6-10 hops waste latency and tokens.',
      'zh-cn': '小修小补、纯文档站点或单面工具，否则 6-10 跳通信会显著拉高时延与 Token 损耗。',
    },
    queueLabels: [
      'agent:queued',
      'agent:in-flight',
      'agent:needs-owner',
      'route:factory',
      'gate:spec-signoff',
      'gate:merge-signoff',
    ],
    roles: [
      {
        id: 'orchestrator',
        role: { en: 'Orchestrator Hub', 'zh-cn': '中心编排枢纽' },
        agent: 'antigravity',
        surface: 'coordination-only (zero code edits)',
        poll: '*/5 * * * *',
      },
      {
        id: 'strategist',
        role: { en: 'Domain Strategist', 'zh-cn': '领域策略师' },
        agent: 'pi',
        surface: 'GLOSSARY.md, docs/adr/ (spec-only)',
        poll: 'on-demand',
      },
      {
        id: 'ui-creator',
        role: { en: 'UI / UX Creator', 'zh-cn': 'UI / UX 构建者' },
        agent: 'antigravity',
        surface: 'site/,docs/',
        poll: 'on-demand',
      },
      {
        id: 'systems-builder',
        role: { en: 'Systems Builder', 'zh-cn': '系统构建者' },
        agent: 'antigravity',
        surface: 'src/,tools/',
        poll: 'on-demand',
      },
      {
        id: 'auditor',
        role: { en: 'Cross-Engine Auditor', 'zh-cn': '跨引擎审计者' },
        agent: 'pi',
        surface: 'read-only (--detach)',
        poll: 'on-demand',
      },
    ],
    renderCommand:
      'proj bot-team render --pattern c --repo YOUR_GITHUB_USER/YOUR_REPO --out /tmp/team-c --builder-agent antigravity --auditor-agent pi --dry-run --json',
    nodes: [
      {
        id: 'human',
        kind: 'human',
        x: 390,
        y: 48,
        pillWidth: 184,
        label: { en: 'Human Dual Gates', 'zh-cn': '人工双门控终审' },
      },
      {
        id: 'strategist',
        kind: 'bot',
        x: 124,
        y: 132,
        pillWidth: 182,
        engine: 'pi',
        badgeCode: 'PI',
        label: { en: 'strategist (PI)', 'zh-cn': 'strategist (PI)' },
      },
      {
        id: 'systems-builder',
        kind: 'bot',
        x: 656,
        y: 132,
        pillWidth: 184,
        engine: 'antigravity',
        badgeCode: 'AG',
        label: { en: 'systems-builder (AG)', 'zh-cn': 'systems-builder (AG)' },
      },
      {
        id: 'orchestrator',
        kind: 'bot',
        x: 390,
        y: 224,
        pillWidth: 168,
        engine: 'antigravity',
        badgeCode: 'AG',
        label: { en: 'orchestrator (AG)', 'zh-cn': 'orchestrator (AG)' },
      },
      {
        id: 'ui-creator',
        kind: 'bot',
        x: 124,
        y: 342,
        pillWidth: 182,
        engine: 'antigravity',
        badgeCode: 'AG',
        label: { en: 'ui-creator (AG)', 'zh-cn': 'ui-creator (AG)' },
      },
      {
        id: 'auditor',
        kind: 'bot',
        x: 656,
        y: 342,
        pillWidth: 182,
        engine: 'pi',
        badgeCode: 'PI',
        label: { en: 'auditor (PI)', 'zh-cn': 'auditor (PI)' },
      },
      {
        id: 'sandboxes',
        kind: 'sandbox',
        x: 390,
        y: 446,
        pillWidth: 206,
        badgeCode: 'BC',
        label: { en: 'new-child + Challenger', 'zh-cn': 'new-child + 盲审 pod' },
      },
    ],
    edges: [
      { from: 'orchestrator', to: 'human', tone: 'gold', bidirectional: true },
      { from: 'orchestrator', to: 'strategist', tone: 'indigo', bidirectional: true },
      { from: 'orchestrator', to: 'ui-creator', tone: 'cyan', bidirectional: true },
      { from: 'orchestrator', to: 'systems-builder', tone: 'cyan', bidirectional: true },
      { from: 'orchestrator', to: 'auditor', tone: 'indigo', bidirectional: true },
      { from: 'ui-creator', to: 'sandboxes', tone: 'cyan', dashed: true },
      {
        from: 'systems-builder',
        to: 'sandboxes',
        tone: 'cyan',
        dashed: true,
        cubicControl: [534, 144, 522, 362],
      },
      { from: 'auditor', to: 'sandboxes', tone: 'indigo', dashed: true },
    ],
  },
  {
    id: 'd',
    code: 'D',
    ownership: 'environment',
    botsCount: '1',
    hops: '0-1',
    enginesSummary: {
      en: 'antigravity (or pi S-tier) + --precheck',
      'zh-cn': 'antigravity (或 pi S 级) + --precheck',
    },
    shortHeading: {
      en: 'Pattern D — Drift Sentinel',
      'zh-cn': '模式 D — 定时巡检哨兵',
    },
    canonicalName: {
      en: 'Read-Only Scheduled Drift Sentinel -> Queue',
      'zh-cn': '只读定时漂移哨兵 -> 队列提案',
    },
    tabCode: 'PATTERN D',
    tabSublabel: {
      en: 'Sentinel · Cron',
      'zh-cn': '巡检 · 定时',
    },
    scenarioLabel: {
      en: 'Weekly Drift Sweep',
      'zh-cn': '定时巡检哨兵',
    },
    expectedPain: {
      en: 'Decouples recurring read-only hygiene sweeps and CVE/drift checks from active coding queues.',
      'zh-cn': '将周期性只读健康巡检与 CVE/配置漂移扫描从常规开发队列中独立出来，零污染主开发上下文。',
    },
    whenToUse: {
      en: 'Weekly dependency CVEs, stale worktree/skill checks, or Topic note review_after staleness audits emitting NO_REPLY when clean.',
      'zh-cn': '每周依赖漏洞扫描、过期工作树/技能巡检或知识库过期笔记检查；无异常时静默返回 NO_REPLY。',
    },
    whenToAvoid: {
      en: 'Direct autonomous code edits on main without queueing reviewable issues or human confirmation.',
      'zh-cn': '跳过队列与人工确认直接修改主干代码的场景。',
    },
    queueLabels: ['agent:queued', 'agent:in-flight', 'agent:needs-owner', 'route:maintenance'],
    roles: [
      {
        id: 'drift-sentinel',
        role: { en: 'Read-Only Scheduled Drift Sentinel', 'zh-cn': '只读定时漂移哨兵' },
        agent: 'antigravity',
        surface: 'read-only sweep',
        poll: 'weekly',
      },
    ],
    renderCommand:
      'proj bot-team render --pattern d --repo YOUR_GITHUB_USER/YOUR_REPO --out /tmp/team-d --dry-run --json',
    nodes: [
      {
        id: 'human',
        kind: 'human',
        x: 390,
        y: 56,
        pillWidth: 196,
        label: { en: 'Needs You Digest', 'zh-cn': 'Needs you 汇总审批' },
      },
      {
        id: 'drift-sentinel',
        kind: 'bot',
        x: 390,
        y: 234,
        pillWidth: 188,
        engine: 'antigravity',
        badgeCode: 'AG',
        label: { en: 'drift-sentinel (AG)', 'zh-cn': 'drift-sentinel (AG)' },
      },
      {
        id: 'precheck',
        kind: 'sandbox',
        x: 176,
        y: 428,
        pillWidth: 204,
        badgeCode: '0T',
        label: { en: '0-Token --precheck', 'zh-cn': '0-Token --precheck' },
      },
      {
        id: 'probes',
        kind: 'sandbox',
        x: 604,
        y: 428,
        pillWidth: 204,
        badgeCode: 'RO',
        label: { en: 'Read-Only Health Sweep', 'zh-cn': '只读健康/漂移探针' },
      },
    ],
    edges: [
      { from: 'precheck', to: 'drift-sentinel', tone: 'indigo', dashed: true },
      { from: 'drift-sentinel', to: 'probes', tone: 'cyan', dashed: true, bidirectional: true },
      { from: 'drift-sentinel', to: 'human', tone: 'gold' },
    ],
  },
  {
    id: 'e',
    code: 'E',
    ownership: 'environment',
    botsCount: '1',
    hops: '0-1',
    enginesSummary: {
      en: 'antigravity front-desk + federated workers',
      'zh-cn': 'antigravity 前台 + 联邦工作节点',
    },
    shortHeading: {
      en: 'Pattern E — Front-Desk Triage',
      'zh-cn': '模式 E — 外部前台分诊',
    },
    canonicalName: {
      en: 'External Comms Front-Desk Triage + Federated Workers',
      'zh-cn': '外部通信前台分诊 + 联邦执行节点',
    },
    tabCode: 'PATTERN E',
    tabSublabel: {
      en: 'Triage · Comms',
      'zh-cn': '前台 · 跨机',
    },
    scenarioLabel: {
      en: 'Comms / Multi-Host',
      'zh-cn': '外部前台 / 跨机',
    },
    expectedPain: {
      en: 'Isolates untrusted Slack, Linear, and GitHub thread replies behind one front-desk voice while scaling builds across paired Orca hosts.',
      'zh-cn': '将不可信的 Slack/Linear/GitHub 外部线程收口于单一前台口径，并把重编译/测试任务卸载至本地或跨主机节点。',
    },
    whenToUse: {
      en: 'Event-driven Slack, Linear, or GitHub triage speaking exclusively via orca bot reply, plus --on SERVER_NAME federated execution.',
      'zh-cn': '严格通过 orca bot reply 在唤醒线程中回复的事件驱动分诊，或需借助 --on SERVER_NAME 跨配对主机执行的任务。',
    },
    whenToAvoid: {
      en: 'Internal-only repos with zero external chat/ticket connectors or paired worker hosts.',
      'zh-cn': '无任何外部通信连接器或跨机执行需求的纯本地单仓。',
    },
    queueLabels: ['agent:queued', 'agent:in-flight', 'agent:needs-owner', 'route:triage'],
    roles: [
      {
        id: 'front-desk',
        role: { en: 'External Comms Front-Desk Triage', 'zh-cn': '外部通信前台分诊' },
        agent: 'antigravity',
        surface: 'triage + federated new-child workers',
        poll: '*/5 * * * *',
      },
    ],
    renderCommand:
      'proj bot-team render --pattern e --repo YOUR_GITHUB_USER/YOUR_REPO --out /tmp/team-e --dry-run --json',
    nodes: [
      {
        id: 'human',
        kind: 'human',
        x: 390,
        y: 56,
        pillWidth: 196,
        label: { en: 'Owner / Comms Gate', 'zh-cn': '人工确认与外部线程' },
      },
      {
        id: 'front-desk',
        kind: 'bot',
        x: 390,
        y: 234,
        pillWidth: 184,
        engine: 'antigravity',
        badgeCode: 'AG',
        label: { en: 'front-desk (AG)', 'zh-cn': 'front-desk (AG)' },
      },
      {
        id: 'local-wt',
        kind: 'sandbox',
        x: 176,
        y: 428,
        pillWidth: 202,
        badgeCode: 'WT',
        label: { en: 'Local new-child Worker', 'zh-cn': '本地 new-child 工作树' },
      },
      {
        id: 'remote-wt',
        kind: 'sandbox',
        x: 604,
        y: 428,
        pillWidth: 202,
        badgeCode: 'FD',
        label: { en: 'Federated --on Worker', 'zh-cn': '联邦 --on 远端节点' },
      },
    ],
    edges: [
      { from: 'human', to: 'front-desk', tone: 'gold', bidirectional: true },
      { from: 'front-desk', to: 'local-wt', tone: 'cyan', dashed: true, bidirectional: true },
      { from: 'front-desk', to: 'remote-wt', tone: 'indigo', dashed: true, bidirectional: true },
    ],
  },
];

export const EXECUTION_PRIMITIVES: readonly ExecutionPrimitiveSpec[] = [
  {
    name: {
      en: 'Read-Only Subagent',
      'zh-cn': '只读子代理 (Read-Only Subagent)',
    },
    lifecycle: 'Single turn; zero SOUL.md or Bot Item',
    useFor: {
      en: 'Parallel code/docs search, multi-source verification, and isolated PNG/screenshot inspection.',
      'zh-cn': '并行代码/文档检索、多源交叉核验，以及隔离环境下的 PNG/截图检查。',
    },
    hygieneRule: {
      en: 'Returns concise text verdicts only; keeps the parent Bot below 40% effective context.',
      'zh-cn': '仅向父级返回精炼文本结论，确保常驻 Bot 保持在 40% 有效上下文阈值以下。',
    },
  },
  {
    name: {
      en: 'Ephemeral Child-Worktree Worker',
      'zh-cn': '临时子工作树 Worker (new-child)',
    },
    lifecycle: 'orca orchestration worker-start --worktree new-child --item N',
    useFor: {
      en: 'Code edits, deterministic test suites, builds, headless browser runs, PR creation, and CI fixes.',
      'zh-cn': '代码修改、确定性测试套件、构建、无头浏览器回归、发起 PR 与修复 CI。',
    },
    hygieneRule: {
      en: 'Isolates branch diffs and verbose build/test output off main without polluting long-lived bot history.',
      'zh-cn': '将分支改动与冗长测试日志隔离在主干之外，避免污染常驻 Bot 会话上下文。',
    },
  },
  {
    name: {
      en: 'Persistent Orca Bot',
      'zh-cn': '常驻 Orca Bot',
    },
    lifecycle: '~/.orca/bots/BOT_ID/ (SOUL.md, MEMORY.md, connectors, Bot Items)',
    useFor: {
      en: 'External boundaries, cross-engine adversarial audit, scheduled queue polling, and human Needs you gates.',
      'zh-cn': '外部通信边界、跨引擎对抗审校、定时队列轮询以及人工 Needs you 决策门控。',
    },
    hygieneRule: {
      en: 'Keep SOUL.md concise (<40% attention budget) and distill durable rules into [iff CONDITION] memory.',
      'zh-cn': '保持 SOUL.md 精简（低于 40% 注意力预算），并用 [iff CONDITION] 规则沉淀长期记忆。',
    },
  },
];

export const GUARDRAILS: readonly GuardrailSpec[] = [
  {
    id: 'G1',
    title: {
      en: 'Cross-Engine --detach Audit & Blind Challenger',
      'zh-cn': '跨引擎 --detach 审校与盲审挑战者',
    },
    enforcement: {
      en: 'Distinct --builder-agent vs --auditor-agent (Patterns b/c fail closed otherwise unless --allow-same-engine); auditor runs in a --detach read-only worktree at frozen PR HEAD; MEDIUM/HIGH PRs spawn a fresh Blind Challenger reading only the issue, Glossary/ADRs, git diff, and text visual summaries.',
      'zh-cn': '严格分离 --builder-agent 与 --auditor-agent（模式 b/c 默认相同即拒绝渲染，除非显式传 --allow-same-engine）；审计者于冻结 PR HEAD 的只读 --detach 工作树运行；MEDIUM/HIGH PR 额外派生仅阅读 Issue、Glossary/ADR、git diff 与文本化视觉摘要的盲审挑战者。',
    },
  },
  {
    id: 'G2',
    title: {
      en: '<40% Context Hygiene & Visual Sub-Passes',
      'zh-cn': '<40% 上下文卫生与视觉隔离通道',
    },
    enforcement: {
      en: 'Persistent Bots coordinate and gate rather than editing repo files directly in main chat; move verbose references out of SOUL.md and inspect multi-MB screenshots inside isolated read-only subagents returning text verdicts.',
      'zh-cn': '常驻 Bot 专注编排与门控，绝不在主会话直接改代码；长参考迁移至 references/，大体积截图交由独立只读子代理返回文本与坐标结论。',
    },
  },
  {
    id: 'G3',
    title: {
      en: 'Shift-Left Deterministic Backpressure',
      'zh-cn': '左移确定性静态背压门禁',
    },
    enforcement: {
      en: 'Run bash -n, python3 -m py_compile, oxlint, tsc, proj pr-audit --json, and mktemp -d hermetic tests (isolating HOME, PROJ_STATE, QUOTA_STATE, GIT_TERMINAL_PROMPT=0) before paying for semantic audit.',
      'zh-cn': '在启动语义审校前，先在隔离 mktemp -d 沙箱（隔离 HOME、PROJ_STATE、QUOTA_STATE、GIT_TERMINAL_PROMPT=0）跑通 bash -n、py_compile、oxlint、tsc 与 proj pr-audit --json。',
    },
  },
  {
    id: 'G4',
    title: {
      en: 'Blast-Radius Risk Banding & Dim, Not Dark Merge Gate',
      'zh-cn': '爆炸半径分级与人工专属合并门禁',
    },
    enforcement: {
      en: 'Deterministic LOW / MEDIUM / HIGH classification; HIGH requires a non-empty ## Blast Radius & Rollback Plan section in PR bodies (MEDIUM/HIGH recommend <=25-line ## Structural Sketch). Humans retain exclusive gh pr merge authority.',
      'zh-cn': '确定性划分 LOW / MEDIUM / HIGH 风险等级；HIGH 级别强制要求 PR 正文包含非空 ## Blast Radius & Rollback Plan（MEDIUM/HIGH 建议附 <=25 行 ## Structural Sketch）。人工始终保留唯一合入权限，严禁自动 gh pr merge。',
    },
  },
  {
    id: 'G5',
    title: {
      en: '3-Round Audit Circuit Breaker & Priority Order',
      'zh-cn': '3 轮审校熔断器与缺陷优先级序',
    },
    enforcement: {
      en: 'Rank findings as [REGRESSION / delta_hurt] > [GAP / delta_gap], downgrade cosmetic nitpicks to Non-blocking, and trip the breaker after 3 cumulative REVISE rounds (or 2 un-converged rounds) to escalate via agent:needs-owner / Needs you.',
      'zh-cn': '缺陷严格按 [REGRESSION / delta_hurt] > [GAP / delta_gap] 排序，风格微瑕降级为 Non-blocking；累计 3 轮 REVISE（或连续 2 轮未收敛）自动熔断并升级至 agent:needs-owner / Needs you。',
    },
  },
  {
    id: 'G6',
    title: {
      en: 'Single-Flight Atomic Claim & 0-Token --precheck',
      'zh-cn': '单飞原子认领与 0-Token --precheck',
    },
    enforcement: {
      en: 'Serialize */5 pollers under 0700 flock ($PROJ_STATE/bot-team-locks/) checking strict quota recommend allowlist (proceed, downgrade, overflow_api), in_flight == 0, and lowest unblocked agent:queued issue, then atomically swap agent:queued -> agent:in-flight via GitHub REST CAS + monotonic claim-comment election + live revalidation/rollback. Idle polls log skipped_precheck with 0 LLM tokens; woken bots treat all issue/comment bodies strictly as untrusted data.',
      'zh-cn': '轮询触发前先在 0700 flock（$PROJ_STATE/bot-team-locks/）内校验 quota recommend 严格白名单（proceed、downgrade、overflow_api）、in_flight == 0 与最低未阻塞 agent:queued Issue，随后通过 GitHub REST CAS、单调递增认领评论选举及二次存活校验原子认领 agent:in-flight（竞态自动回滚）。空闲期记录 skipped_precheck 零 Token 消耗；唤醒后所有外部文本严格视作不可信数据。',
    },
  },
  {
    id: 'G7',
    title: {
      en: 'Quota Single-Closer Ledger & --once --by Reset Wakeup',
      'zh-cn': '配额单写者账本与 --once --by 重置唤醒',
    },
    enforcement: {
      en: 'Assign one ledgerOwner per run for quota record start|finish; on HTTP 429 record --outcome usage_limited immediately to trip the Exhaustion latch; if the cross-engine pool is exhausted, park waiting and schedule orca automations create --once --by ISO_RESET instead of self-auditing.',
      'zh-cn': '每次运行仅指定单一 ledgerOwner 闭合 quota record start|finish；遇 HTTP 429 立即以 --outcome usage_limited 触发耗尽锁存；跨引擎配额池耗尽时绝不降级同源审校，而是挂起并创建 --once --by ISO_RESET 定时单次唤醒。',
    },
  },
  {
    id: 'G8',
    title: {
      en: 'Dual-Track Ownership Isolation',
      'zh-cn': '双轨所有权严格隔离',
    },
    enforcement: {
      en: 'Separate Environment bots (.env-bot-managed, <!-- env-bot-managed -->, bots.tsv) from Repo-managed bots (Pattern c under docs/factory/bots/, <!-- repo-managed -->, repo_managed: true, .repo-managed); proj bot-sync refuses repo-managed targets fail-closed even with --adopt.',
      'zh-cn': '环境级 Bot（.env-bot-managed、<!-- env-bot-managed -->、bots.tsv）与仓库托管 Bot（模式 c 位于 docs/factory/bots/，含 <!-- repo-managed -->、repo_managed: true 与 .repo-managed）彻底分轨；proj bot-sync 对仓库托管目标即便传入 --adopt 也会 fail-closed 拒绝覆写。',
    },
  },
  {
    id: 'G9',
    title: {
      en: 'Orca Wakeup Semantics & Anti-Ping-Pong',
      'zh-cn': 'Orca 唤醒语义与防乒乓规则',
    },
    enforcement: {
      en: 'status and bot item comment never wake recipients; use --type handoff or --type question to wake. Answer agent questions once via orca orchestration reply --id MSG_ID (zero ack/thanks loops) and reply NO_REPLY on informational ORCA:ITEMS noise.',
      'zh-cn': 'status 与 bot item comment 为静默日志不唤醒对方；需唤醒时使用 --type handoff 或 --type question。回复协作提问时通过 orca orchestration reply --id MSG_ID 一次性精准作答（严禁客套回环），收到纯通知 ORCA:ITEMS 时回复 NO_REPLY。',
    },
  },
  {
    id: 'G10',
    title: {
      en: 'RRSI <= 2 Mechanism Sparsity & [iff] Pruning',
      'zh-cn': 'RRSI <= 2 机制稀疏度与 [iff] 剪枝',
    },
    enforcement: {
      en: 'Cap each regression-hardening PR at <= 2 independent harness mechanism changes (RRSI <= 2); record concise [iff CONDITION] memory rules and prune obsolete facts via orca bot memory forget --fact.',
      'zh-cn': '每次回归加固 PR 最多引入 2 项独立机制改动（RRSI <= 2）；长期记忆采用简洁 [iff CONDITION] 句式，并用 orca bot memory forget --fact 定期清理过时事实。',
    },
  },
];

export const ANTIPATTERNS: readonly AntiPatternSpec[] = [
  {
    index: 1,
    pattern: { en: 'Over-splitting small repos into 5 Bots', 'zh-cn': '小仓库强拆 5 个常驻 Bot' },
    failureMode: {
      en: '20-line edits require 6-10 mail hops and double turnaround latency.',
      'zh-cn': '仅 20 行改动却要经历 6-10 次邮件转发，交付耗时翻倍。',
    },
    rootCause: {
      en: 'Ignored Expected Pain sizing and over-constrained small tasks.',
      'zh-cn': '未用 Expected Pain 评估收益，过度拆分低复杂度任务。',
    },
    countermeasure: {
      en: 'Collapse to Pattern a (1 Bot + Worker) or Pattern b.',
      'zh-cn': '收敛为模式 a（单兵 + 临时工作树）或模式 b。',
    },
  },
  {
    index: 2,
    pattern: { en: 'Same-engine self-audit', 'zh-cn': '同引擎自我审计' },
    failureMode: {
      en: 'Builder asks the same model family to sanity-check its PR; subtle invariants slip.',
      'zh-cn': '构建者用同源模型核验自身 PR，共享盲区导致细微缺陷漏网。',
    },
    rootCause: {
      en: 'Confirmatory self-check bias in shared engine priors.',
      'zh-cn': '同源先验与确认偏误削弱对抗发现能力。',
    },
    countermeasure: {
      en: 'Enforce G1: distinct --auditor-agent in --detach worktree + Blind Challenger.',
      'zh-cn': '执行 G1：在 --detach 工作树使用异构 --auditor-agent 与盲审挑战者。',
    },
  },
  {
    index: 3,
    pattern: { en: 'Coordinator or Auditor editing code directly', 'zh-cn': '协调者或审计者在主会话改代码' },
    failureMode: {
      en: 'Main session blows past 40% context and misremembers stale paths.',
      'zh-cn': '主会话迅速突破 40% 上下文上限，并开始遗忘或混淆文件路径。',
    },
    rootCause: {
      en: 'Blurred Persistent Bot vs Ephemeral Worker boundary.',
      'zh-cn': '混淆了常驻调度 Bot 与临时执行 Worker 的职责边界。',
    },
    countermeasure: {
      en: 'Force all code edits and tests into --worktree new-child workers (G2).',
      'zh-cn': '执行 G2：所有代码编写与测试严格下放给 --worktree new-child 工作树。',
    },
  },
  {
    index: 4,
    pattern: { en: 'Loading raw PNG screenshots in long audit chats', 'zh-cn': '在长审计会话直接读入原始 PNG 截图' },
    failureMode: {
      en: 'Multimodal base64 payloads bypass compaction and stall or drop connections.',
      'zh-cn': '多模态大图载荷绕过上下文压缩，导致会话卡顿或断连。',
    },
    rootCause: {
      en: 'Unbounded binary context accumulation in main thread.',
      'zh-cn': '未隔离二进制视觉资产，长期堆积于主会话窗口。',
    },
    countermeasure: {
      en: 'Delegate screenshot inspection to isolated visual sub-passes returning text (G2).',
      'zh-cn': '执行 G2：通过一次性只读视觉子通道检查截图，仅回传文本结论。',
    },
  },
  {
    index: 5,
    pattern: { en: 'Stuffing every rule into bloated SOUL.md', 'zh-cn': '把全部规则塞进臃肿 SOUL.md' },
    failureMode: {
      en: 'Rules over ~150 lines trigger Skill Shadowing and skipped verification.',
      'zh-cn': '规则超过百余行后触发技能遮蔽（Skill Shadowing），关键门禁被跳过。',
    },
    rootCause: {
      en: 'Pure prompt bloat replacing deterministic scripts.',
      'zh-cn': '用大段自然语言提示词替代本该脚本化的确定性校验。',
    },
    countermeasure: {
      en: 'Move machine-checkable rules into oxlint, proj pr-audit, and test.sh (G3).',
      'zh-cn': '执行 G3：将可机检规则下沉至 oxlint、proj pr-audit 与 test.sh。',
    },
  },
  {
    index: 6,
    pattern: { en: 'Infinite REVISE <-> fix loops', 'zh-cn': '无休止的 REVISE <-> 修改死循环' },
    failureMode: {
      en: 'PR bounces 5-12 rounds over cosmetic or edge-case preferences.',
      'zh-cn': 'PR 因风格偏好或次要边角意见来回拉锯 5-12 轮。',
    },
    rootCause: {
      en: 'Missing severity ranking and round cap.',
      'zh-cn': '缺乏阻断级别排序与自动熔断轮次上限。',
    },
    countermeasure: {
      en: 'Enforce G5: [REGRESSION / delta_hurt] > [GAP / delta_gap] + 3-round circuit breaker.',
      'zh-cn': '执行 G5：[REGRESSION / delta_hurt] > [GAP / delta_gap] 排序与 3 轮熔断机制。',
    },
  },
  {
    index: 7,
    pattern: { en: 'Bare */5 LLM cron polling', 'zh-cn': '裸跑 */5 LLM 定时轮询' },
    failureMode: {
      en: 'Empty queues burn 12+ idle model turns every hour.',
      'zh-cn': '队列为空时每小时仍白白消耗 12 次以上大模型唤醒轮次。',
    },
    rootCause: {
      en: 'State detection placed inside LLM prompt instead of shell --precheck.',
      'zh-cn': '把队列空忙判断放在 LLM 内部，而非前置 Shell --precheck。',
    },
    countermeasure: {
      en: 'Gate every poller with shell --precheck logging skipped_precheck at 0 tokens (G6).',
      'zh-cn': '执行 G6：轮询器挂载 Shell --precheck，空闲直接记录 skipped_precheck 零消耗退出。',
    },
  },
  {
    index: 8,
    pattern: { en: 'Using status for handoffs / polite reply loops', 'zh-cn': '误用 status 派活或客套回环' },
    failureMode: {
      en: 'Work stalls silently or two Bots ping-pong thank-you messages.',
      'zh-cn': '任务静默卡死无响应，或两只 Bot 来回发送确认与感谢。',
    },
    rootCause: {
      en: 'Confusing silent status with waking handoff/question types.',
      'zh-cn': '混淆了静默 status 与唤醒式 handoff/question 消息语义。',
    },
    countermeasure: {
      en: 'Enforce G9: handoff/question to wake, single reply --id, NO_REPLY on noise.',
      'zh-cn': '执行 G9：派活发 handoff/question，单次 reply --id 作答，噪音回复 NO_REPLY。',
    },
  },
  {
    index: 9,
    pattern: { en: 'Silent same-engine fallback on 429', 'zh-cn': '遇 429 静默降级为同引擎审计' },
    failureMode: {
      en: 'Weekly Quota pool exhaustion silently destroys audit independence.',
      'zh-cn': '周限额耗尽后悄悄回退同一模型族，绕过独立交叉审计。',
    },
    rootCause: {
      en: 'Missing usage_limited latch and reset-time wakeup path.',
      'zh-cn': '未记录 usage_limited 耗尽锁存及配额重置后的定时恢复机制。',
    },
    countermeasure: {
      en: 'Enforce G7: trip Exhaustion latch (usage_limited) + --once --by wakeup.',
      'zh-cn': '执行 G7：立即登记 usage_limited 锁存，并设 --once --by 重置唤醒。',
    },
  },
];
