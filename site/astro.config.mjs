import { defineConfig } from 'astro/config';
import starlight from '@astrojs/starlight';
import markdownExportIntegration from './src/integrations/markdown-export.mjs';

const SITE_TITLE = 'ORCA DEVCONTAINER';
const SITE_DESCRIPTION =
  'Open-source persistent devcontainer for Orca, proj workspace/skill/web runner CLI, kb FTS5/MCP Knowledge Vault, quota P75/MCP Broker, and userspace Tailscale mesh.';

function normalizeBasePath(raw) {
  if (raw === undefined) return '/orca-devcontainer';
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed === '/') return '/';
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.replace(/\/+$/, '');
}

const site = (process.env.SITE_URL || 'https://lance-r17.github.io').replace(/\/+$/, '');
const base = normalizeBasePath(process.env.BASE_PATH);

export default defineConfig({
  site,
  base,
  trailingSlash: 'always',
  integrations: [
    starlight({
      title: {
        en: SITE_TITLE,
        'zh-CN': SITE_TITLE,
      },
      description: SITE_DESCRIPTION,
      defaultLocale: 'root',
      locales: {
        root: {
          label: 'English',
          lang: 'en',
        },
        'zh-cn': {
          label: '简体中文',
          lang: 'zh-CN',
        },
      },
      social: [
        {
          icon: 'github',
          label: 'GitHub',
          href: 'https://github.com/lance-r17/orca-devcontainer',
        },
      ],
      credits: false,
      disable404Route: true,
      pagination: true,
      customCss: [
        '@fontsource-variable/space-grotesk',
        '@fontsource-variable/inter',
        '@fontsource-variable/jetbrains-mono',
        '@fontsource-variable/noto-sans-sc',
        './src/styles/void-monolith.css',
      ],
      head: [
        {
          tag: 'meta',
          attrs: { name: 'color-scheme', content: 'dark' },
        },
        {
          tag: 'meta',
          attrs: { name: 'theme-color', content: '#050507' },
        },
      ],
      expressiveCode: {
        themes: ['github-dark-default'],
        useStarlightDarkModeSwitch: false,
        useStarlightUiThemeColors: false,
        styleOverrides: {
          codeBackground: '#0b0c10',
          borderColor: 'rgba(255, 255, 255, 0.09)',
          borderWidth: '1px',
          borderRadius: '2px',
          codeFontFamily:
            "'JetBrains Mono Variable', ui-monospace, SFMono-Regular, Menlo, 'Noto Sans SC Variable', monospace",
          frames: {
            frameBoxShadowCssValue: 'none',
            editorBackground: '#0b0c10',
            editorTabBarBackground: '#08090c',
            editorTabBarBorderBottomColor: 'rgba(255, 255, 255, 0.09)',
            terminalBackground: '#0b0c10',
            terminalTitlebarBackground: '#08090c',
            terminalTitlebarBorderBottomColor: 'rgba(255, 255, 255, 0.09)',
          },
        },
      },
      components: {
        ThemeProvider: './src/components/starlight/ThemeProvider.astro',
        ThemeSelect: './src/components/starlight/EmptyThemeSelect.astro',
        LanguageSelect: './src/components/starlight/LanguageToggle.astro',
        Header: './src/components/starlight/Header.astro',
        SiteTitle: './src/components/starlight/SiteTitle.astro',
        PageTitle: './src/components/starlight/PageTitle.astro',
        Sidebar: './src/components/starlight/Sidebar.astro',
      },
      sidebar: [
        {
          label: '01 // START',
          translations: { 'zh-CN': '01 // 快速开始' },
          items: [
            {
              label: 'Quickstart & .env Setup',
              translations: { 'zh-CN': '快速开始与 .env 配置' },
              slug: 'quickstart',
            },
            {
              label: 'Architecture & 4 Volumes',
              translations: { 'zh-CN': '系统架构与 4 个命名卷' },
              slug: 'architecture',
            },
          ],
        },
        {
          label: '02 // TOOLING',
          translations: { 'zh-CN': '02 // 核心工具' },
          items: [
            {
              label: 'proj CLI & Web Runner',
              translations: { 'zh-CN': 'proj CLI 与 Web 守护管理' },
              slug: 'proj-cli',
            },
            {
              label: 'Orca Bots Playbook',
              translations: { 'zh-CN': 'Orca Bot 编排实战指南' },
              slug: 'bot-playbook',
            },
            {
              label: 'kb Vault & Dual MCP',
              translations: { 'zh-CN': 'kb 知识库与双传输 MCP' },
              slug: 'kb-vault',
            },
            {
              label: 'Quota Broker & :6771 MCP',
              translations: { 'zh-CN': 'Quota Broker 与 :6771 MCP' },
              slug: 'quota-broker',
            },
          ],
        },
        {
          label: '03 // NETWORK',
          translations: { 'zh-CN': '03 // 远程网络' },
          items: [
            {
              label: 'Tailscale Userspace Mesh',
              translations: { 'zh-CN': 'Tailscale 用户态网格访问' },
              slug: 'remote-access',
            },
          ],
        },
      ],
    }),
    markdownExportIntegration({
      siteTitle: SITE_TITLE,
      siteDescription: SITE_DESCRIPTION,
      routeOrder: [
        '/quickstart/',
        '/architecture/',
        '/proj-cli/',
        '/bot-playbook/',
        '/kb-vault/',
        '/quota-broker/',
        '/remote-access/',
      ],
    }),
  ],
});
