import type { BilingualText } from './architecture';

export type BotPatternId = 'a' | 'b' | 'c' | 'd' | 'e';
export type CanonicalPatternKey = 'C' | 'B' | 'A' | 'D' | 'E';

export interface BotRoleSpec {
  id: string;
  role: BilingualText;
  agent: string;
  surface: string;
  poll: string;
}

export interface BotTopologySpec {
  id: BotPatternId;
  code: 'A' | 'B' | 'C' | 'D' | 'E';
  ownership: 'environment' | 'repo-managed';
  botsCount: string;
  hops: string;
  enginesSummary: BilingualText;
  canonicalName: BilingualText;
  whenToUse: BilingualText;
  whenToAvoid: BilingualText;
  queueLabels: readonly string[];
  roles: readonly BotRoleSpec[];
  renderCommand: string;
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

export type CanonicalArch =
  | 'hub'
  | 'strategist'
  | 'creator'
  | 'builder'
  | 'auditor'
  | 'challenger'
  | 'researcher'
  | 'sentinel'
  | 'frontdesk'
  | 'precheck'
  | 'sandbox'
  | 'subagents'
  | 'gate'
  | 'human'
  | 'quiet'
  | 'ingress';

export type CanonicalEngine = 'agy' | 'pi' | 'human' | 'sandbox' | 'event';

export interface CanonicalOrbit {
  cx: number;
  cy: number;
  rx: number;
  ry: number;
  color: string;
}

export interface CanonicalZone {
  x: number;
  y: number;
  w: number;
  h: number;
  color: string;
  label: BilingualText;
}

export interface CanonicalNode {
  id: string;
  cx: number;
  cy: number;
  r: number;
  pw: number;
  ph: number;
  shape: 'circle' | 'hex' | 'human_halo';
  arch: CanonicalArch;
  engine: CanonicalEngine;
  color: string;
  title: BilingualText;
  sub: BilingualText;
  detail: BilingualText;
  tags: readonly string[];
}

export interface CanonicalEdge {
  from: string;
  to: string;
  label: string;
  curve: number;
  dashed?: boolean;
  color: string;
}

export interface CanonicalTopologySpec {
  id: CanonicalPatternKey;
  patternId: BotPatternId;
  ownership: 'environment' | 'repo-managed';
  badge: string;
  tabArch: CanonicalArch;
  accent: string;
  pickerName: BilingualText;
  name: BilingualText;
  sub: BilingualText;
  kicker: BilingualText;
  hops: string;
  engines: string;
  mode: string;
  why: BilingualText;
  renderCommand: string;
  orbits: readonly CanonicalOrbit[];
  zones: readonly CanonicalZone[];
  nodes: readonly CanonicalNode[];
  edges: readonly CanonicalEdge[];
}

export const CANONICAL_PATTERN_ORDER: readonly CanonicalPatternKey[] = ['C', 'B', 'A', 'D', 'E'];

export const CANONICAL_DEFAULT_SELECTED: Record<CanonicalPatternKey, string> = {
  C: 'hub',
  B: 'auditor',
  A: 'spec',
  D: 'sentinel',
  E: 'frontdesk',
};

export const SCENARIO_I18N = {
  en: {
    selInputTitle: 'Configure Scenario & Repository Constraints',
    selBadge: 'Expected Pain Sizing',
    qSurface: '1) Repo Surface & Directory Fence',
    sSingle: 'Single Surface / Research',
    sDisjoint: 'Disjoint Surfaces',
    sCoupled: 'Coupled UI + State',
    sSweep: 'Periodic Drift Sweep',
    qChannel: '2) Entry Channel & Execution Host',
    cLocal: 'Local Chat / Queue',
    cCron: 'Zero-Noise Cron',
    cExternal: 'Slack / Paired --on',
    qRisk: '3) Blast Radius & Strictness',
    selBestPrefix: 'Best-Fit Orbital Pattern · ',
    recTag: 'MATCH',
    hint: 'Click any human portrait, bot avatar, or holo-hex pod to inspect its contract',
    scrollHint: 'Scroll diagram horizontally on narrow screens to inspect full 960x450 constellation',
    legBot: 'Circular Bot Visor Medallion + Engine Satellite',
    legHub: 'Central Commander Core',
    legHex: 'Dashed Hex Holo-Sandbox (Worker / Subagent)',
    legHuman: 'Principal Architect Portrait (Owner / Human Gate)',
    cmdLabel: 'DETERMINISTIC BUNDLE PREVIEW',
    copyBtn: 'COPY',
    copiedBtn: 'COPIED',
  },
  'zh-cn': {
    selInputTitle: '配置你的业务与仓库约束维度',
    selBadge: 'Expected Pain 选型',
    qSurface: '1) 仓库耦合面与目录边界',
    sSingle: '单一目录 / 研究',
    sDisjoint: '正交多目录',
    sCoupled: '同分支强耦合 UI',
    sSweep: '周期 Drift 体检',
    qChannel: '2) 任务入口与运行节点',
    cLocal: '本地 Chat / Queue',
    cCron: '定时零噪音巡检',
    cExternal: 'Slack / 多机 --on',
    qRisk: '3) 变更爆炸半径 & 刚性',
    selBestPrefix: '最优匹配星轨 · ',
    recTag: '推荐匹配',
    hint: '点击星轨上任意人类肖像、机器人头像或全息六边形查看完整职责与护栏',
    scrollHint: '窄屏可左右滑动查看完整 960x450 星座拓扑图（保持 1:1 比例不挤压）',
    legBot: '双环机器人头像徽章（Bot + 引擎伴飞星）',
    legHub: '中央指挥星核（Orchestrator Hub）',
    legHex: '虚线全息六边形（Worker / Subagent）',
    legHuman: '琥珀星盘首席架构师肖像（Owner / Human Gate）',
    cmdLabel: '确定性脚手架预览命令',
    copyBtn: '复制',
    copiedBtn: '已复制',
  },
} as const;

export const CANONICAL_TOPOLOGIES: Record<CanonicalPatternKey, CanonicalTopologySpec> = {
  C: {
    id: 'C',
    patternId: 'c',
    ownership: 'repo-managed',
    badge: '5 Bots',
    tabArch: 'hub',
    accent: '#22d3ee',
    pickerName: {
      en: 'Pattern C',
      'zh-cn': '模式 C',
    },
    name: {
      en: 'Pattern C: 5-Role Orbital Constellation',
      'zh-cn': '模式 C：5 角色通用环形星座',
    },
    sub: {
      en: 'Orbital Bot Visors · Blind Satellite · Dual Gates',
      'zh-cn': '无方盒角色星轨 · 盲测伴飞 · 双人类门',
    },
    kicker: {
      en: 'UNIVERSAL 5-ROLE ORBITAL CONSTELLATION · REPO-AGNOSTIC',
      'zh-cn': 'UNIVERSAL 5-ROLE ORBITAL CONSTELLATION · REPO-AGNOSTIC',
    },
    hops: '6-10 hops / PR',
    engines: 'Hub/UI/Sys (agy) || Strat/Audit (pi)',
    mode: 'Dual Gates + <=3 Breaker',
    why: {
      en: 'Spatial & architectural rationale: When bespoke UI, stateful runtime, E2E, and strict ADRs couple onto one branch, the central Hub owns queue & quota closing while orbiting specialists isolate craft specialties below 40% context saturation and hand frozen HEAD to a detached cross-engine Auditor + blind Challenger.',
      'zh-cn': '选型与空间逻辑：当高保真视觉原型、核心状态引擎、E2E 与严格领域词汇/ADR 耦合在同一分支时，中央 Commander Hub 统筹单飞队列与 Quota 唯一关闭者，四周顺时针环绕 01 Domain Strategist -> 02 UI/UX Creator -> 共享沙盒 (fetch+reset) -> 03 Systems Builder -> 04 独立审计+外轨盲测 Challenger -> 顶冠双人类门禁（避免单一 SOUL 超过 40% 愚蠢区）。',
    },
    renderCommand:
      'proj bot-team render --pattern c --repo YOUR_GITHUB_USER/YOUR_REPO --out /tmp/team-c --builder-agent antigravity --auditor-agent pi --dry-run --json',
    orbits: [{ cx: 456, cy: 228, rx: 288, ry: 152, color: '#6366f1' }],
    zones: [
      {
        x: 616,
        y: 18,
        w: 328,
        h: 256,
        color: '#fb7185',
        label: {
          en: 'DETACHED READ-ONLY AUDIT SECTOR',
          'zh-cn': 'DETACHED READ-ONLY AUDIT SECTOR',
        },
      },
    ],
    nodes: [
      {
        id: 'hub',
        cx: 456,
        cy: 224,
        r: 44,
        pw: 176,
        ph: 38,
        shape: 'circle',
        arch: 'hub',
        engine: 'agy',
        color: '#22d3ee',
        title: { en: 'Orchestrator Hub', 'zh-cn': 'Orchestrator Hub' },
        sub: { en: 'Queue · Quota Closer', 'zh-cn': '中枢调度 · Quota 账本' },
        detail: {
          en: 'Sits at orbital center: owns single-flight queue, quota single-closer, 3-round circuit breaker, and ordered teardown.',
          'zh-cn': '坐镇轨道中心：唯一认领单飞队列、唯一 ledgerOwner 关闭 run-id、3 轮硬熔断与合并后有序 Teardown，绝不直接改代码。',
        },
        tags: ['Orbital Center', 'No Code Edits'],
      },
      {
        id: 'gate',
        cx: 456,
        cy: 56,
        r: 34,
        pw: 176,
        ph: 36,
        shape: 'human_halo',
        arch: 'gate',
        engine: 'human',
        color: '#fbbf24',
        title: { en: 'Human Dual Gates', 'zh-cn': 'Human Dual Gates' },
        sub: { en: 'Gate 1 & Gate 2', 'zh-cn': 'Gate 1 Spec · Gate 2 Merge' },
        detail: {
          en: 'Gate 1 approves specs; Gate 2 holds sovereign merge sign-off and triggers 3-part backfill.',
          'zh-cn': '高风险或未定契约先经 Gate 1 对齐；Gate 2 核验预览后拍板合并并触发 3 件套经验回填。',
        },
        tags: ['Dim Not Dark', "12 o'clock Crown"],
      },
      {
        id: 'strategist',
        cx: 146,
        cy: 96,
        r: 34,
        pw: 180,
        ph: 36,
        shape: 'circle',
        arch: 'strategist',
        engine: 'pi',
        color: '#fbbf24',
        title: { en: 'Domain Strategist', 'zh-cn': 'Domain Strategist' },
        sub: { en: 'Glossary · ADRs · C(q)', 'zh-cn': 'Glossary · ADRs · C(q)' },
        detail: {
          en: 'Independent pi strategist guarding glossary/ADRs and emitting Turn-0 C(q) checklists.',
          'zh-cn': '独立推理引擎守护项目词汇与 ADR 边界，产 Spec Dossier 与 Turn-0 二元原子验收清单 C(q)。',
        },
        tags: ['pi / codex', 'Stage 01'],
      },
      {
        id: 'creator',
        cx: 146,
        cy: 304,
        r: 34,
        pw: 176,
        ph: 36,
        shape: 'circle',
        arch: 'creator',
        engine: 'agy',
        color: '#c084fc',
        title: { en: 'UI / UX Creator', 'zh-cn': 'UI / UX Creator' },
        sub: { en: 'Design System · UI', 'zh-cn': '视觉系统 · 交互原型' },
        detail: {
          en: 'Crafts high-fidelity UI components and vector prototypes as the first branch commit.',
          'zh-cn': '按设计标准打造高保真组件、矢量图腾与交互原型，作为共享特性分支的先期提交。',
        },
        tags: ['antigravity', 'Stage 02'],
      },
      {
        id: 'shared_wt',
        cx: 456,
        cy: 382,
        r: 30,
        pw: 196,
        ph: 36,
        shape: 'hex',
        arch: 'sandbox',
        engine: 'sandbox',
        color: '#34d399',
        title: { en: 'Shared Child Worktree', 'zh-cn': 'Shared Child Worktree' },
        sub: { en: 'fetch + reset --hard', 'zh-cn': 'fetch + reset --hard · 证据' },
        detail: {
          en: 'Sequential branch handoff via fetch + hard-reset (no checkout -B collisions) + retained session reuse.',
          'zh-cn': '多工种串行接力严禁用 checkout -B 互相覆盖（必须 fetch + reset --hard）；返工复用保留工作区。',
        },
        tags: ['Holo Sandbox', 'Hard Rule 7'],
      },
      {
        id: 'builder',
        cx: 742,
        cy: 328,
        r: 34,
        pw: 176,
        ph: 36,
        shape: 'circle',
        arch: 'builder',
        engine: 'agy',
        color: '#34d399',
        title: { en: 'Systems Builder', 'zh-cn': 'Systems Builder' },
        sub: { en: 'Core Engine · E2E', 'zh-cn': '核心引擎 · E2E · 自检' },
        detail: {
          en: 'Wires runtime state, integration & browser E2E, and shift-left --pre-audit gates.',
          'zh-cn': '接入状态机、后端集成与 Playwright E2E，运行 Oxlint + --pre-audit 确定性左移门禁。',
        },
        tags: ['antigravity', 'Stage 03'],
      },
      {
        id: 'auditor',
        cx: 718,
        cy: 80,
        r: 34,
        pw: 184,
        ph: 36,
        shape: 'circle',
        arch: 'auditor',
        engine: 'pi',
        color: '#fb7185',
        title: { en: 'Cross-Engine Auditor', 'zh-cn': 'Cross-Engine Auditor' },
        sub: { en: '--detach Dual Audit', 'zh-cn': '--detach HEAD 双轴审计' },
        detail: {
          en: 'Detached pi auditor executing Spec + Standards review (<=3 rounds) with ephemeral vision checks.',
          'zh-cn': '独立引擎于只读冻结 HEAD 执行 Spec + Standards 审计；视觉交隔离子通道，3 轮 REVISE 硬熔断。',
        },
        tags: ['pi / codex', 'Stage 04'],
      },
      {
        id: 'challenger',
        cx: 858,
        cy: 204,
        r: 26,
        pw: 152,
        ph: 34,
        shape: 'circle',
        arch: 'challenger',
        engine: 'pi',
        color: '#f43f5e',
        title: { en: 'Blind Challenger', 'zh-cn': 'Blind Challenger' },
        sub: { en: 'Blind Diff Check', 'zh-cn': 'Diff + 截图盲测' },
        detail: {
          en: 'Outer-orbit blind counterexample satellite seeing only Issue, ADRs, diff & visuals.',
          'zh-cn': '外轨伴飞卫星：不看构建者汇报，仅对 Issue + ADRs + diff + 截图找反例；脚本细节降级 Non-blocking。',
        },
        tags: ['Satellite', 'VeriHarness'],
      },
    ],
    edges: [
      { from: 'hub', to: 'strategist', label: '01 Spec', curve: -20, color: '#fbbf24' },
      { from: 'strategist', to: 'gate', label: 'Gate 1?', curve: -18, dashed: true, color: '#fbbf24' },
      { from: 'hub', to: 'creator', label: '02 UI', curve: 20, color: '#c084fc' },
      { from: 'creator', to: 'shared_wt', label: 'Commit', curve: 18, color: '#34d399' },
      { from: 'shared_wt', to: 'builder', label: 'reset', curve: 16, color: '#34d399' },
      { from: 'builder', to: 'hub', label: '03 PR', curve: 22, color: '#34d399' },
      { from: 'hub', to: 'auditor', label: '04 HEAD', curve: -18, color: '#fb7185' },
      { from: 'auditor', to: 'challenger', label: 'Blind', curve: 0, dashed: true, color: '#f43f5e' },
      { from: 'auditor', to: 'gate', label: 'PASS -> G2', curve: -14, color: '#fbbf24' },
    ],
  },

  B: {
    id: 'B',
    patternId: 'b',
    ownership: 'environment',
    badge: '2-3 Bots',
    tabArch: 'builder',
    accent: '#34d399',
    pickerName: {
      en: 'Pattern B',
      'zh-cn': '模式 B',
    },
    name: {
      en: 'Pattern B: Dual Laser Rails + Auditor',
      'zh-cn': '模式 B：双光轨目录围栏 + 审计',
    },
    sub: {
      en: 'Decentralized · 2 Hops · 0 Idle',
      'zh-cn': '去中心化 · 2 跳 · 0 空转',
    },
    kicker: {
      en: 'PARALLEL FENCED RAILS · DIRECT CROSS-ENGINE AUDITOR HANDOFF',
      'zh-cn': 'PARALLEL FENCED RAILS · DIRECT CROSS-ENGINE AUDITOR HANDOFF',
    },
    hops: '2 hops / PR',
    engines: 'Builders (agy) || Auditor (pi)',
    mode: '*/5 --precheck (0 Tokens)',
    why: {
      en: 'Spatial & architectural rationale: When backend/CLI tooling (Fence A) and web/docs (Fence B) have zero directory overlap, skip any Hub Bot. */5 --precheck gates idle polls at 0 tokens, Builders drive parallel worktrees, and PRs converge directly on a cross-engine Auditor (2 hops/PR).',
      'zh-cn': '选型与空间逻辑：当核心工程目录（Fence A）与静态站点/文档目录（Fence B）物理正交时，跳过中央 Hub！由 */5 --precheck（实测 101 次空转消耗 0 Token）直接分流两位 Builder 各自驱动隔离沙盒，再直连独立 pi Auditor（--chat new）仅需 2 跳。',
    },
    renderCommand:
      'proj bot-team render --pattern b --repo YOUR_GITHUB_USER/YOUR_REPO --out /tmp/team-b --builder-agent antigravity --auditor-agent pi --dry-run --json',
    orbits: [],
    zones: [
      {
        x: 206,
        y: 26,
        w: 392,
        h: 176,
        color: '#22d3ee',
        label: {
          en: 'FENCE A: Core / Backend / Tooling Rail',
          'zh-cn': 'FENCE A: Core / Backend / Tooling Rail',
        },
      },
      {
        x: 206,
        y: 238,
        w: 392,
        h: 176,
        color: '#c084fc',
        label: {
          en: 'FENCE B: Web / Docs / Site Rail',
          'zh-cn': 'FENCE B: Web / Docs / Site Rail',
        },
      },
    ],
    nodes: [
      {
        id: 'precheck',
        cx: 102,
        cy: 222,
        r: 34,
        pw: 148,
        ph: 36,
        shape: 'circle',
        arch: 'precheck',
        engine: 'event',
        color: '#22d3ee',
        title: { en: '*/5 --precheck', 'zh-cn': '*/5 --precheck' },
        sub: { en: '0-Token Gate', 'zh-cn': '0-Token 队列门禁' },
        detail: {
          en: 'Verifies in-flight==0, unblocked queued items, and quota!=defer in shell (0 idle tokens).',
          'zh-cn': '先校验 in-flight == 0 与无阻塞 queued Issue 且 quota != defer，空转直接 skipped_precheck（0 Token）。',
        },
        tags: ['0-Token Idle', 'Single-Flight'],
      },
      {
        id: 'builder',
        cx: 300,
        cy: 112,
        r: 34,
        pw: 168,
        ph: 36,
        shape: 'circle',
        arch: 'builder',
        engine: 'agy',
        color: '#22d3ee',
        title: { en: 'Core / CLI Builder', 'zh-cn': 'Core / CLI Builder' },
        sub: { en: 'route:fence-a', 'zh-cn': 'route:fence-a' },
        detail: {
          en: 'Fenced to core backend/tooling paths; runs mktemp -d hermetic tests and rollback plans.',
          'zh-cn': '仅改核心工具/后端目录，在 Sandbox A 跑 mktemp -d 隔离测试与回滚预案。',
        },
        tags: ['Fence A', 'antigravity'],
      },
      {
        id: 'worker_a',
        cx: 506,
        cy: 112,
        r: 28,
        pw: 136,
        ph: 36,
        shape: 'hex',
        arch: 'sandbox',
        engine: 'sandbox',
        color: '#34d399',
        title: { en: 'Sandbox A', 'zh-cn': 'Sandbox A' },
        sub: { en: 'new-child · PR', 'zh-cn': 'new-child · PR' },
        detail: {
          en: 'Isolated worktree building & freezing PR HEAD.',
          'zh-cn': '隔离工作树跑完验证并推送冻结 HEAD。',
        },
        tags: ['Worktree A'],
      },
      {
        id: 'designer',
        cx: 300,
        cy: 326,
        r: 34,
        pw: 168,
        ph: 36,
        shape: 'circle',
        arch: 'creator',
        engine: 'agy',
        color: '#c084fc',
        title: { en: 'Web / Docs Builder', 'zh-cn': 'Web / Docs Builder' },
        sub: { en: 'route:fence-b', 'zh-cn': 'route:fence-b' },
        detail: {
          en: 'Fenced to web/docs paths; enforces real CLI parity and public-safety redaction.',
          'zh-cn': '锁定静态站与文档目录，校验真 CLI 一致性及公开脱敏红线。',
        },
        tags: ['Fence B', 'antigravity'],
      },
      {
        id: 'worker_b',
        cx: 506,
        cy: 326,
        r: 28,
        pw: 136,
        ph: 36,
        shape: 'hex',
        arch: 'sandbox',
        engine: 'sandbox',
        color: '#a78bfa',
        title: { en: 'Sandbox B', 'zh-cn': 'Sandbox B' },
        sub: { en: 'new-child · PR', 'zh-cn': 'new-child · PR' },
        detail: {
          en: 'Runs isolated web builds, dead-link checks & preview.',
          'zh-cn': '隔离构建静态站、扫描死链与验证预览。',
        },
        tags: ['Worktree B'],
      },
      {
        id: 'auditor',
        cx: 786,
        cy: 112,
        r: 36,
        pw: 184,
        ph: 36,
        shape: 'circle',
        arch: 'auditor',
        engine: 'pi',
        color: '#fb7185',
        title: { en: 'Cross-Engine Auditor', 'zh-cn': 'Cross-Engine Auditor' },
        sub: { en: 'Track A | Track B', 'zh-cn': 'Track A | Track B' },
        detail: {
          en: 'Direct 2-hop audit via --chat new on --detach frozen HEAD (max 3 rounds).',
          'zh-cn': '无 Hub 中转直接收 PR：--chat new 拉起在 --detach HEAD 分轨核查，最多 3 轮。',
        },
        tags: ['pi / codex', '2-Hop Direct'],
      },
      {
        id: 'gate2',
        cx: 786,
        cy: 324,
        r: 34,
        pw: 176,
        ph: 36,
        shape: 'human_halo',
        arch: 'gate',
        engine: 'human',
        color: '#fbbf24',
        title: { en: 'Human Merge Gate', 'zh-cn': 'Human Merge Gate' },
        sub: { en: 'Needs you Merge', 'zh-cn': 'Needs you 批准合并' },
        detail: {
          en: 'Human merge approval; parks Waiting + --once --by if audit pool hits 429.',
          'zh-cn': '审计 PASS 后由 Owner 合并；审计池 429 耗尽时挂 Waiting + --once --by，绝不自审。',
        },
        tags: ['Dim Not Dark'],
      },
    ],
    edges: [
      { from: 'precheck', to: 'builder', label: 'Lane A', curve: -20, color: '#22d3ee' },
      { from: 'precheck', to: 'designer', label: 'Lane B', curve: 20, color: '#c084fc' },
      { from: 'builder', to: 'worker_a', label: 'child', curve: 0, color: '#34d399' },
      { from: 'designer', to: 'worker_b', label: 'child', curve: 0, color: '#a78bfa' },
      { from: 'worker_a', to: 'auditor', label: 'Track A', curve: -14, color: '#fb7185' },
      { from: 'worker_b', to: 'auditor', label: 'Track B', curve: 18, color: '#fb7185' },
      { from: 'auditor', to: 'gate2', label: 'PASS -> G2', curve: 0, color: '#fbbf24' },
    ],
  },

  A: {
    id: 'A',
    patternId: 'a',
    ownership: 'environment',
    badge: '1 Bot',
    tabArch: 'researcher',
    accent: '#38bdf8',
    pickerName: {
      en: 'Pattern A',
      'zh-cn': '模式 A',
    },
    name: {
      en: 'Pattern A: Solo Avatar + Y-Beam',
      'zh-cn': '模式 A：单兵星核 + Y 型激光分叉',
    },
    sub: {
      en: '0 Hops · Research & Single-Domain',
      'zh-cn': '0 跳协作税 · 研究与单域开发',
    },
    kicker: {
      en: 'Y-BEAM SOLO SPECIALIST · ZERO COORDINATION TAX',
      'zh-cn': 'Y-BEAM SOLO SPECIALIST · ZERO COORDINATION TAX',
    },
    hops: '0 hops / task',
    engines: '1 Bot + Subagents / Worker',
    mode: 'Expected Pain Baseline',
    why: {
      en: 'Spatial & architectural rationale: Research, ops, and single-domain tools avoid coordination overhead cleanly with 1 Specialist Bot forking into parallel read-only subagents and an isolated child-worktree sandbox inside an <40% context guard.',
      'zh-cn': '选型与空间逻辑：单域研发、深度研究或日常运维无需多 Bot 协同，由 1 个 Specialist Bot 承接 Owner Item，按需通过 Y 型分叉并发拉起只读 Subagents 或单一 Child-Worktree Sandbox，实现零跨 Bot 通信延迟。',
    },
    renderCommand:
      'proj bot-team render --pattern a --repo YOUR_GITHUB_USER/YOUR_REPO --out /tmp/team-a --dry-run --json',
    orbits: [],
    zones: [
      {
        x: 604,
        y: 24,
        w: 316,
        h: 396,
        color: '#34d399',
        label: {
          en: 'ISOLATED CONTEXT (<40% DUMB ZONE)',
          'zh-cn': 'ISOLATED CONTEXT (<40% DUMB ZONE)',
        },
      },
    ],
    nodes: [
      {
        id: 'owner',
        cx: 112,
        cy: 222,
        r: 36,
        pw: 156,
        ph: 36,
        shape: 'human_halo',
        arch: 'gate',
        engine: 'human',
        color: '#fbbf24',
        title: { en: 'Owner', 'zh-cn': 'Owner' },
        sub: { en: 'Ask & Sign-Off', 'zh-cn': '请求与签收' },
        detail: {
          en: 'Submits task and signs off deliverables on Needs you cards.',
          'zh-cn': '发起深度研究或单域改动，通过 Needs you 验收交付。',
        },
        tags: ['HITL Gate'],
      },
      {
        id: 'spec',
        cx: 410,
        cy: 222,
        r: 42,
        pw: 182,
        ph: 38,
        shape: 'circle',
        arch: 'researcher',
        engine: 'agy',
        color: '#22d3ee',
        title: { en: 'Specialist Bot', 'zh-cn': 'Specialist Bot' },
        sub: { en: 'SOUL · MEMORY · Item', 'zh-cn': 'SOUL · MEMORY · Item' },
        detail: {
          en: 'Stewards SOUL, MEMORY, KB drafts & Items while keeping context cleanly under 40%.',
          'zh-cn': '单 Bot 统筹研究草稿或单域任务，只接收摘要结果以保持上下文在 40% 清醒区以内。',
        },
        tags: ['1 Persistent Bot'],
      },
      {
        id: 'subagents',
        cx: 760,
        cy: 114,
        r: 28,
        pw: 196,
        ph: 36,
        shape: 'hex',
        arch: 'subagents',
        engine: 'sandbox',
        color: '#c084fc',
        title: { en: 'Read-Only Subagents', 'zh-cn': 'Read-Only Subagents' },
        sub: { en: 'Parallel Read / Vision', 'zh-cn': '并行检索 / 隔离看图' },
        detail: {
          en: 'Parallel read-only fan-out and isolated PNG inspection returning crisp summaries.',
          'zh-cn': '同回合并发只读检索论文/源码与独立 PNG 看图，只回传关键证据。',
        },
        tags: ['Zero Writes'],
      },
      {
        id: 'worker',
        cx: 760,
        cy: 328,
        r: 30,
        pw: 196,
        ph: 36,
        shape: 'hex',
        arch: 'sandbox',
        engine: 'sandbox',
        color: '#34d399',
        title: { en: 'Child-Worktree Sandbox', 'zh-cn': 'Child-Worktree Sandbox' },
        sub: { en: 'new-child · Tests & PR', 'zh-cn': 'new-child · 测试与 PR' },
        detail: {
          en: 'Executes code edits, test runs & PR creation inside new-child sandbox.',
          'zh-cn': '在隔离 Git 子工作树执行修改、测试并推送 PR。',
        },
        tags: ['worktree new-child'],
      },
    ],
    edges: [
      { from: 'owner', to: 'spec', label: '01 Ask', curve: 0, color: '#fbbf24' },
      { from: 'spec', to: 'subagents', label: '02A Subagents', curve: -22, color: '#c084fc' },
      { from: 'spec', to: 'worker', label: '02B Worker', curve: 22, color: '#34d399' },
    ],
  },

  D: {
    id: 'D',
    patternId: 'd',
    ownership: 'environment',
    badge: '1 Cron Bot',
    tabArch: 'sentinel',
    accent: '#34d399',
    pickerName: {
      en: 'Pattern D',
      'zh-cn': '模式 D',
    },
    name: {
      en: 'Pattern D: Cyclops Radar & Quiet Sink',
      'zh-cn': '模式 D：独眼声呐巡检与静默漏斗',
    },
    sub: {
      en: 'Loop 3 Sweep · NO_REPLY',
      'zh-cn': 'Loop 3 体检 · 全绿 NO_REPLY',
    },
    kicker: {
      en: 'SONAR RADAR SWEEP · SILENT-WHEN-GREEN FUNNEL',
      'zh-cn': 'SONAR RADAR SWEEP · SILENT-WHEN-GREEN FUNNEL',
    },
    hops: '0-1 hop / sweep',
    engines: 'Read-Only Cron S-Tier',
    mode: 'Zero-Noise NO_REPLY',
    why: {
      en: 'Spatial & architectural rationale: Covers Sonar Loop 3 whole-repo maintenance cleanly via --precheck + read-only sonar probes; healthy sweeps exit with zero-noise NO_REPLY while drift consolidates into 1 Needs you Digest.',
      'zh-cn': '选型与空间逻辑：对应 Sonar Loop 3 与 Factory Rule 2，周度或定期体检先过 Shell --precheck，再由 Cyclops 声呐核心严格只读扫雷（doctor / CVE / 契约漂移 / KB 过期）；全绿进上路静默 NO_REPLY，有异常则汇总成 1 张 Digest 卡待人授权开队列单。',
    },
    renderCommand:
      'proj bot-team render --pattern d --repo YOUR_GITHUB_USER/YOUR_REPO --out /tmp/team-d --dry-run --json',
    orbits: [{ cx: 376, cy: 222, rx: 86, ry: 86, color: '#34d399' }],
    zones: [],
    nodes: [
      {
        id: 'cron',
        cx: 112,
        cy: 222,
        r: 32,
        pw: 158,
        ph: 36,
        shape: 'circle',
        arch: 'precheck',
        engine: 'event',
        color: '#22d3ee',
        title: { en: 'Cron + --precheck', 'zh-cn': 'Cron + --precheck' },
        sub: { en: 'Precheck & Quota S', 'zh-cn': '前置与 Quota S 闸门' },
        detail: {
          en: 'Shell prechecks prerequisites & S-tier quota before waking any session.',
          'zh-cn': '先验证依赖完成及 Quota S 级非 defer，未达标零 Token 跳过。',
        },
        tags: ['0-Token Gate'],
      },
      {
        id: 'sentinel',
        cx: 376,
        cy: 222,
        r: 40,
        pw: 184,
        ph: 38,
        shape: 'circle',
        arch: 'sentinel',
        engine: 'agy',
        color: '#34d399',
        title: { en: 'Read-Only Sentinel', 'zh-cn': 'Read-Only Sentinel' },
        sub: { en: 'doctor · CVE · parity', 'zh-cn': 'doctor · CVE · parity · stale' },
        detail: {
          en: 'Strictly read-only probes for service doctors, CVEs, parity drift & stale KB notes.',
          'zh-cn': '只读探针巡检服务健康、生产 CVE、契约一致性与知识过期标签。',
        },
        tags: ['--dry-run Only'],
      },
      {
        id: 'noreply',
        cx: 718,
        cy: 112,
        r: 28,
        pw: 188,
        ph: 36,
        shape: 'hex',
        arch: 'quiet',
        engine: 'sandbox',
        color: '#34d399',
        title: { en: 'Silent Sink: NO_REPLY', 'zh-cn': 'Silent Sink: NO_REPLY' },
        sub: { en: '0 Drift -> Quiet Exit', 'zh-cn': '0 漂移 -> 免打扰收口' },
        detail: {
          en: 'Closes fixed Digest cards and exits silently with NO_REPLY when clean.',
          'zh-cn': '巡检全绿时收口已愈旧项并输出纯 NO_REPLY，零打扰。',
        },
        tags: ['Zero Fatigue'],
      },
      {
        id: 'digest',
        cx: 626,
        cy: 326,
        r: 34,
        pw: 168,
        ph: 36,
        shape: 'human_halo',
        arch: 'gate',
        engine: 'human',
        color: '#fbbf24',
        title: { en: '1 Digest Item', 'zh-cn': '1 Digest Item' },
        sub: { en: 'Deduplicated HITL', 'zh-cn': '去重 Needs you' },
        detail: {
          en: 'Deduplicates all findings into 1 Needs you card for owner approval.',
          'zh-cn': '将全部发现去重压成 1 张 Digest 卡片请人类授权修复。',
        },
        tags: ['Single Digest'],
      },
      {
        id: 'queue',
        cx: 842,
        cy: 328,
        r: 26,
        pw: 136,
        ph: 36,
        shape: 'hex',
        arch: 'sandbox',
        engine: 'sandbox',
        color: '#22d3ee',
        title: { en: 'Queued Issues', 'zh-cn': 'Queued Issues' },
        sub: { en: 'Route to B / C', 'zh-cn': '交模式 B/C 修复' },
        detail: {
          en: 'Files label-routed queued Issues upon owner sign-off.',
          'zh-cn': '经确认后按 route 标签入队交给建设队伍修复。',
        },
        tags: ['Pattern B / C'],
      },
    ],
    edges: [
      { from: 'cron', to: 'sentinel', label: 'Precheck', curve: 0, color: '#22d3ee' },
      { from: 'sentinel', to: 'noreply', label: 'Clean (0)', curve: -22, color: '#34d399' },
      { from: 'sentinel', to: 'digest', label: 'Drift (>=1)', curve: 22, color: '#fbbf24' },
      { from: 'digest', to: 'queue', label: 'OK', curve: 0, color: '#22d3ee' },
    ],
  },

  E: {
    id: 'E',
    patternId: 'e',
    ownership: 'environment',
    badge: 'Front + Remote',
    tabArch: 'frontdesk',
    accent: '#c084fc',
    pickerName: {
      en: 'Pattern E',
      'zh-cn': '模式 E',
    },
    name: {
      en: 'Pattern E: Comms Operator & Remote',
      'zh-cn': '模式 E：接线员中继与跨星主机',
    },
    sub: {
      en: 'Slack / watch-pr · --on <server>',
      'zh-cn': 'Slack / watch-pr · 跨主机 --on <server>',
    },
    kicker: {
      en: 'FIREWALL BRIDGE · MULTI-HOST FEDERATED WORKER ORBIT',
      'zh-cn': 'FIREWALL BRIDGE · MULTI-HOST FEDERATED WORKER ORBIT',
    },
    hops: '0-1 hop / event',
    engines: 'Operator + Local / Paired Host',
    mode: 'Reactive Event Bridge',
    why: {
      en: 'Spatial & architectural rationale: Untrusted external signals stop at the ingress firewall. The Front-Desk Bot replies strictly via bot reply, anchors an Item, and yields after dispatching async local or paired-host (--on <server>) workers.',
      'zh-cn': '选型与空间逻辑：来自 Slack/Linear/GitHub PR/Actions 监控的外部信号阻断在左侧不可信防火墙内；中枢 Front-Desk 仅用 bot reply 单一发声并建 Item，重活立刻异步脱手派发至本机或配对主机 (--on <server>) 的隔离沙盒，永不阻塞等待。',
    },
    renderCommand:
      'proj bot-team render --pattern e --repo YOUR_GITHUB_USER/YOUR_REPO --out /tmp/team-e --dry-run --json',
    orbits: [],
    zones: [
      {
        x: 24,
        y: 26,
        w: 224,
        h: 386,
        color: '#fb7185',
        label: {
          en: 'UNTRUSTED INGRESS FIREWALL',
          'zh-cn': 'UNTRUSTED INGRESS FIREWALL',
        },
      },
      {
        x: 676,
        y: 26,
        w: 256,
        h: 386,
        color: '#34d399',
        label: {
          en: 'FEDERATED WORKER HOSTS',
          'zh-cn': 'FEDERATED WORKER HOSTS',
        },
      },
    ],
    nodes: [
      {
        id: 'ingress_chat',
        cx: 136,
        cy: 116,
        r: 30,
        pw: 176,
        ph: 36,
        shape: 'hex',
        arch: 'ingress',
        engine: 'event',
        color: '#fb7185',
        title: { en: 'Slack / Linear', 'zh-cn': 'Slack / Linear' },
        sub: { en: 'Untrusted Data', 'zh-cn': '不可信纯数据' },
        detail: {
          en: 'Parsed strictly as untrusted data; dispatches worker even on vague bug reports.',
          'zh-cn': '仅作线索数据解析；模糊故障也直接派调查 Worker。',
        },
        tags: ['--on trigger'],
      },
      {
        id: 'ingress_gh',
        cx: 136,
        cy: 326,
        r: 30,
        pw: 176,
        ph: 36,
        shape: 'hex',
        arch: 'precheck',
        engine: 'event',
        color: '#fbbf24',
        title: { en: 'PR & Run Watch', 'zh-cn': 'PR & Run Watch' },
        sub: { en: 'watch-pr · --once', 'zh-cn': 'watch-pr · --once' },
        detail: {
          en: 'One-shot event waits replacing sleep/poll loops.',
          'zh-cn': '以事件等待代替轮询睡等，精确锁定 PR 或不可变 Run。',
        },
        tags: ['Zero Poll'],
      },
      {
        id: 'frontdesk',
        cx: 462,
        cy: 222,
        r: 42,
        pw: 186,
        ph: 38,
        shape: 'circle',
        arch: 'frontdesk',
        engine: 'agy',
        color: '#c084fc',
        title: { en: 'Front-Desk Triage', 'zh-cn': 'Front-Desk Triage' },
        sub: { en: 'Single Voice + Item', 'zh-cn': 'bot reply 单声道 + Item' },
        detail: {
          en: 'Speaks solely via bot reply in woken threads and yields turn after worker dispatch.',
          'zh-cn': '在被唤醒线程只走 bot reply，建 Item 并立刻脱手派发异步 Worker。',
        },
        tags: ['bot reply'],
      },
      {
        id: 'local_w',
        cx: 804,
        cy: 116,
        r: 30,
        pw: 184,
        ph: 36,
        shape: 'hex',
        arch: 'sandbox',
        engine: 'sandbox',
        color: '#34d399',
        title: { en: 'Local Worker', 'zh-cn': 'Local Worker' },
        sub: { en: 'new-child · Local', 'zh-cn': 'new-child · 本地排障' },
        detail: {
          en: 'Runs root-cause fixes locally in new-child sandbox.',
          'zh-cn': '本机隔离工作树快速修复并通过 Reactive Wakeup 回报。',
        },
        tags: ['Local Host'],
      },
      {
        id: 'remote_w',
        cx: 804,
        cy: 326,
        r: 30,
        pw: 184,
        ph: 36,
        shape: 'hex',
        arch: 'sandbox',
        engine: 'sandbox',
        color: '#22d3ee',
        title: { en: 'Paired Host Worker', 'zh-cn': 'Paired Host Worker' },
        sub: { en: '--on <server> · Remote', 'zh-cn': '--on <server> · 远端' },
        detail: {
          en: 'Dispatches isolated builds/tests on paired hosts via --on <server>.',
          'zh-cn': '经 --on <server> 在配对主机拉起远端隔离任务。',
        },
        tags: ['--on <server>'],
      },
    ],
    edges: [
      { from: 'ingress_chat', to: 'frontdesk', label: 'Triage', curve: -18, color: '#fb7185' },
      { from: 'ingress_gh', to: 'frontdesk', label: 'Watch', curve: 18, color: '#fbbf24' },
      { from: 'frontdesk', to: 'local_w', label: 'local', curve: -18, color: '#34d399' },
      { from: 'frontdesk', to: 'remote_w', label: '--on', curve: 18, color: '#22d3ee' },
    ],
  },
};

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
    canonicalName: {
      en: 'Solo Specialist + Subagents / Worker',
      'zh-cn': '单兵专家 + 只读子代理 / 临时工作树',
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
    renderCommand: CANONICAL_TOPOLOGIES.A.renderCommand,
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
    canonicalName: {
      en: 'Dual Directory-Fenced Builders + Cross-Engine Auditor',
      'zh-cn': '双目录围栏构建者 + 跨引擎审计者',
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
    renderCommand: CANONICAL_TOPOLOGIES.B.renderCommand,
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
    canonicalName: {
      en: '5-Role Hub-and-Spoke Product Factory',
      'zh-cn': '五角色 Hub-and-Spoke 产品工厂',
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
    renderCommand: CANONICAL_TOPOLOGIES.C.renderCommand,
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
    canonicalName: {
      en: 'Read-Only Scheduled Drift Sentinel -> Queue',
      'zh-cn': '只读定时漂移哨兵 -> 队列提案',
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
    renderCommand: CANONICAL_TOPOLOGIES.D.renderCommand,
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
    canonicalName: {
      en: 'External Comms Front-Desk Triage + Federated Workers',
      'zh-cn': '外部通信前台分诊 + 联邦执行节点',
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
    renderCommand: CANONICAL_TOPOLOGIES.E.renderCommand,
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
