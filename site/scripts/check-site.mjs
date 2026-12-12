import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ELEMENT_NODE, TEXT_NODE, parse as parseHtml } from 'ultrahtml';
import { querySelector, querySelectorAll } from 'ultrahtml/selector';
import { convertHtmlToMarkdown, decodeHtmlEntities } from '../src/integrations/markdown-export.mjs';

const STALE_BOT_PATTERN_ORDER_RE =
  /(?<![A-Za-z0-9_])C\s*,\s*B\s*,\s*A\s*,\s*D\s*,\s*E(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])C\s*、\s*B\s*、\s*A\s*、\s*D\s*、\s*E(?![A-Za-z0-9_])/i;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SITE_DIR = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(SITE_DIR, '..');
const DIST_DIR = process.env.SITE_DIST_DIR ? path.resolve(process.env.SITE_DIST_DIR) : path.join(SITE_DIR, 'dist');

const EXPECTED_SUBROUTES = [
  '/',
  '/quickstart/',
  '/architecture/',
  '/proj-cli/',
  '/bot-playbook/',
  '/kb-vault/',
  '/quota-broker/',
  '/remote-access/',
];

function normalizeBasePath(raw) {
  if (raw === undefined) return '/orca-devcontainer';
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed === '/') return '/';
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.replace(/\/+$/, '');
}

const SITE_URL = (process.env.SITE_URL || 'https://lance-r17.github.io').replace(/\/+$/, '');
const BASE_PATH = normalizeBasePath(process.env.BASE_PATH);
const BASE_PREFIX = BASE_PATH === '/' ? '' : BASE_PATH;
const NO_BUILD = process.argv.includes('--no-build');

function walkFiles(dir, ignoreNames = new Set()) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ignoreNames.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, ignoreNames));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function runBuild() {
  const res = spawnSync('npx', ['astro', 'build'], {
    cwd: SITE_DIR,
    env: {
      ...process.env,
      SITE_URL,
      BASE_PATH,
    },
    encoding: 'utf8',
  });

  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);

  if (res.status !== 0) {
    throw new Error(`astro build failed with exit code ${res.status}`);
  }

  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  const warningLines = combined
    .split(/\r?\n/)
    .filter((line) => /\b(WARN|WARNING)\b|\[WARN\]/i.test(line) && !/0 warnings?/i.test(line));

  if (warningLines.length > 0) {
    throw new Error(`Build emitted warnings:\n${warningLines.join('\n')}`);
  }
}

function toPosix(p) {
  return p.split(path.sep).join('/');
}

function distFileToSiteRelRoute(htmlFile) {
  const rel = toPosix(path.relative(DIST_DIR, htmlFile));
  if (rel === 'index.html') return '/';
  if (rel.endsWith('/index.html')) {
    return `/${rel.slice(0, -'index.html'.length)}`;
  }
  return `/${rel}`;
}

function resolveDistTarget(urlPath) {
  let clean = urlPath.split('#')[0].split('?')[0];
  if (!clean) return null;

  if (BASE_PREFIX) {
    if (clean === BASE_PREFIX) {
      clean = '/';
    } else if (clean.startsWith(`${BASE_PREFIX}/`)) {
      clean = clean.slice(BASE_PREFIX.length);
    } else {
      return { error: `Escapes BASE_PATH (${BASE_PATH}): ${urlPath}` };
    }
  }

  const relFromDist = clean.replace(/^\/+/, '');
  const candidate = path.join(DIST_DIR, relFromDist);
  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return { file: candidate };
  }
  const indexCandidate = path.join(candidate, 'index.html');
  if (fs.existsSync(indexCandidate) && fs.statSync(indexCandidate).isFile()) {
    return { file: indexCandidate };
  }
  const htmlCandidate = candidate.endsWith('.html') ? candidate : `${candidate}.html`;
  if (fs.existsSync(htmlCandidate) && fs.statSync(htmlCandidate).isFile()) {
    return { file: htmlCandidate };
  }
  return { error: `Missing target file for URL ${urlPath} (checked ${candidate})` };
}

function extractIds(html) {
  const ids = new Set();
  for (const m of html.matchAll(/\bid\s*=\s*["']([^"']+)["']/gi)) {
    ids.add(m[1]);
  }
  return ids;
}

function stripScriptAndStyle(html) {
  return html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '');
}

const ANGLE_PLACEHOLDER_RE = /<[A-Za-z][A-Za-z0-9_./| -]*>/g;

function checkDist() {
  if (!fs.existsSync(DIST_DIR)) {
    throw new Error(`Missing build output directory: ${DIST_DIR}`);
  }

  const top404Path = path.join(DIST_DIR, '404.html');
  if (!fs.existsSync(top404Path)) {
    throw new Error(`Missing top-level GitHub Pages fallback file: ${top404Path}`);
  }

  const allDistFiles = walkFiles(DIST_DIR);
  const htmlFiles = allDistFiles.filter((f) => f.endsWith('.html'));
  const cssFiles = allDistFiles.filter((f) => f.endsWith('.css'));

  const htmlIdsCache = new Map();
  for (const htmlFile of htmlFiles) {
    htmlIdsCache.set(htmlFile, extractIds(fs.readFileSync(htmlFile, 'utf8')));
  }

  // Verify 1:1 EN <-> zh-cn parity and required routes
  const builtRoutes = new Set(htmlFiles.map(distFileToSiteRelRoute));
  const errors = [];

  if (!builtRoutes.has('/404.html')) {
    errors.push('Missing top-level /404.html route');
  }
  if (!builtRoutes.has('/zh-cn/404/')) {
    errors.push('Missing localized /zh-cn/404/ route');
  }

  for (const sub of EXPECTED_SUBROUTES) {
    const enRoute = sub;
    const zhRoute = sub === '/' ? '/zh-cn/' : `/zh-cn${sub}`;
    if (!builtRoutes.has(enRoute)) {
      errors.push(`Missing required EN route: ${enRoute}`);
    }
    if (!builtRoutes.has(zhRoute)) {
      errors.push(`Missing required zh-cn route: ${zhRoute}`);
    }
  }

  for (const route of builtRoutes) {
    if (route === '/404.html' || route === '/zh-cn/404/') continue;
    if (route.startsWith('/zh-cn/')) {
      const enCounterpart = route === '/zh-cn/' ? '/' : `/${route.slice('/zh-cn/'.length)}`;
      if (!builtRoutes.has(enCounterpart)) {
        errors.push(`zh-cn route has no EN counterpart: ${route}`);
      }
    } else {
      const zhCounterpart = route === '/' ? '/zh-cn/' : `/zh-cn${route}`;
      if (!builtRoutes.has(zhCounterpart)) {
        errors.push(`EN route has no zh-cn counterpart: ${route}`);
      }
    }
  }

  // Crawl links, assets, anchors, language switcher parity, numerals, and rendered shell placeholders
  for (const htmlFile of htmlFiles) {
    const route = distFileToSiteRelRoute(htmlFile);
    const rawHtml = fs.readFileSync(htmlFile, 'utf8');
    const html = stripScriptAndStyle(rawHtml);
    const basePageUrl = `https://example.test${BASE_PREFIX}${route}`;

    // Verify EN / 中文 switcher presence and targets
    const switcherMatch = html.match(/<nav\b[^>]*data-vm-lang-switcher[^>]*>[\s\S]*?<\/nav>/i);
    if (!switcherMatch) {
      errors.push(`Missing [data-vm-lang-switcher] on route ${route}`);
    } else {
      const switcherHtml = switcherMatch[0];
      const enTag = switcherHtml.match(/<a\b[^>]*data-lang-target="en"[^>]*>/i)?.[0] || '';
      const zhTag = switcherHtml.match(/<a\b[^>]*data-lang-target="zh-cn"[^>]*>/i)?.[0] || '';
      const enLink = enTag.match(/\bhref="([^"]+)"/i)?.[1];
      const zhLink = zhTag.match(/\bhref="([^"]+)"/i)?.[1];

      let expectedEn;
      let expectedZh;
      if (route === '/404.html') {
        expectedEn = `${BASE_PREFIX}/`;
        expectedZh = `${BASE_PREFIX}/zh-cn/`;
      } else if (route === '/zh-cn/404/') {
        expectedEn = `${BASE_PREFIX}/404.html`;
        expectedZh = `${BASE_PREFIX}/zh-cn/404/`;
      } else {
        const isZh = route === '/zh-cn/' || route.startsWith('/zh-cn/');
        const sub = isZh ? (route === '/zh-cn/' ? '/' : `/${route.slice('/zh-cn/'.length)}`) : route;
        expectedEn = `${BASE_PREFIX}${sub}`;
        expectedZh = `${BASE_PREFIX}${sub === '/' ? '/zh-cn/' : `/zh-cn${sub}`}`;
      }

      if (enLink !== expectedEn) {
        errors.push(`Invalid EN switcher link on ${route}: got "${enLink}", expected "${expectedEn}"`);
      }
      if (zhLink !== expectedZh) {
        errors.push(`Invalid zh-cn switcher link on ${route}: got "${zhLink}", expected "${expectedZh}"`);
      }
    }

    // Prevent duplicated leading section numerals in page headers or hero kickers
    for (const blockMatch of html.matchAll(/<div\b[^>]*class="[^"]*\b(?:vm-page-index|vm-kicker-line)\b[^"]*"[^>]*>[\s\S]*?<\/div>/gi)) {
      const text = blockMatch[0].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (/^(\d{2})\s+\1\b/.test(text)) {
        errors.push(`Duplicated leading numeral in header/kicker on ${route}: "${text}"`);
      }
    }

    // Prevent unquoted angle-bracket placeholders inside rendered code blocks or copyable hero commands
    for (const blockMatch of html.matchAll(/(?:<pre\b[^>]*>[\s\S]*?<\/pre>|<code\b[^>]*id="vm-[^"]+"[^>]*>[\s\S]*?<\/code>)/gi)) {
      const text = blockMatch[0]
        .replace(/<[^>]+>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&amp;/g, '&');
      const hits = text.match(ANGLE_PLACEHOLDER_RE);
      if (hits && hits.length > 0) {
        errors.push(`Unsafe angle-bracket placeholder in rendered code on ${route}: ${hits.join(', ')}`);
      }
    }

    if (/\bv8\.3\b/i.test(html)) {
      errors.push(`Stale v8.3 reference found in rendered HTML on ${route}`);
    }

    if (route === '/quota-broker/' || route === '/zh-cn/quota-broker/') {
      for (const requiredToken of [
        'v8.4',
        'kimi:default',
        'kimi-coding',
        'Token Sign-In',
        'SIGN OUT',
        'quota latch list',
        'quota latch clear',
        'pool_latches',
        'pool_activity',
        'quota_latched',
        'subscription_ended',
        'last_log_sync_ms',
        'proj web ensure',
        '--respect-stopped',
        'http.env',
        'http_env_reload_pending',
        'web-supervisor.py',
        'proj web doctor',
      ]) {
        if (!html.includes(requiredToken)) {
          errors.push(`Rendered HTML on ${route} missing required v8.4/Kimi/Latch token "${requiredToken}"`);
        }
      }
    }

    if (route === '/kb-vault/' || route === '/zh-cn/kb-vault/') {
      for (const requiredToken of [
        'kb ingest-youtube',
        'kb_ingest_youtube',
        '0.5fps',
        '1.0fps',
        'MEDIA_RESOLUTION_LOW',
        'MEDIA_RESOLUTION_HIGH',
        'gemini-flash-latest',
        'GEMINI_API_KEY',
        'YOUTUBE_API_KEY',
        'KB_YOUTUBE_GEMINI_MODEL',
        'KB_PUBLIC_FOCUS_DIR',
        'pi auth login google --api-key',
        '-32001',
        'partial_quota_limited',
        'x-goog-api-key',
        'relatedKbMatches',
        'includeDrafts: true',
        'startSec',
        'proj web ensure',
        '--respect-stopped',
        'web-supervisor.py',
        'proj web doctor',
        'kb_mcp_write_fence',
      ]) {
        if (!html.includes(requiredToken)) {
          errors.push(`Rendered HTML on ${route} missing required KB YouTube/Supervision token "${requiredToken}"`);
        }
      }
    }

    if (route === '/proj-cli/' || route === '/zh-cn/proj-cli/') {
      for (const requiredToken of [
        'proj web doctor',
        'proj web ensure',
        '--respect-stopped',
        'web-supervisor.py',
        'quota_allowed_host',
        'kb_mcp_write_fence',
        'openQuotaStore()',
        'skip',
        'pass',
        'proj pr-audit',
        '--require-pr-body',
        'rollback_plan',
        'public_safety',
        'skill_parity',
        'humanlayer',
        'https://github.com/humanlayer/skills.git',
        'show-me',
        'rpi',
        'visual-pr',
        'improve-claude-md',
        'narrow-react-prop-types',
        'design-control-loop',
        'build-iterated-agentic-loop',
        'proj skill source-add',
        'proj skill install-preset',
        'proj bot-team list',
        'proj bot-team render',
        'orca-bot-playbook',
        '--allow-same-engine',
        'renameat2',
        'RENAME_NOREPLACE',
        '.env-bot-managed',
        '.repo-managed',
        'proj bot-sync',
        'oxlint',
        '.oxlintrc.json',
        'skipped_missing_binary',
        'unsafe_oxlint_config',
        '--disable-nested-config',
        'Structural Sketch',
        '^[A-Za-z0-9][A-Za-z0-9._-]*$',
        'ssh://git@example.org/demo.git',
        'no_mjs_targets',
        '4 MiB',
      ]) {
        if (!html.includes(requiredToken)) {
          errors.push(`Rendered HTML on ${route} missing required Web Doctor / Skill Source / PR Audit token "${requiredToken}"`);
        }
      }
    }

    if (route === '/bot-playbook/' || route === '/zh-cn/bot-playbook/') {
      for (const requiredToken of [
        'orca-bot-playbook',
        'Expected Pain',
        'proj bot-team list',
        'proj bot-team render',
        'proj bot-sync apply',
        'skipped_precheck',
        '--once --by',
        'G1',
        'G10',
        'NO_REPLY',
        '.env-bot-managed',
        '.repo-managed',
        'renameat2',
        'RENAME_NOREPLACE',
        'vm-bot-explorer',
        'viewBox="0 0 960 450"',
        'sc-stage',
        'sc-picker',
        'sc-spotlight',
        'sc-legend',
        'sc-grid-3',
        'DETACHED READ-ONLY AUDIT SECTOR',
        'Shared Child Worktree',
        'Blind Challenger',
        'role="tablist"',
        'role="tab"',
        'role="tabpanel"',
        'aria-controls=',
        'aria-selected=',
        'aria-labelledby=',
      ]) {
        if (!html.includes(requiredToken)) {
          errors.push(`Rendered HTML on ${route} missing required Bot Playbook token "${requiredToken}"`);
        }
      }
      const expectedOrderSummary = route === '/zh-cn/bot-playbook/' ? '模式 A、B、C、D、E' : 'Patterns A, B, C, D, E';
      const ast = parseHtml(html);
      const explorer = querySelector(ast, 'section[data-bot-explorer]');
      if (!explorer) {
        errors.push(`Rendered HTML on ${route} missing section[data-bot-explorer]`);
      } else {
        if (explorer.attributes?.['data-active-pattern'] !== 'C') {
          errors.push(
            `Rendered HTML on ${route} must keep data-active-pattern="C" (got "${explorer.attributes?.['data-active-pattern'] || ''}")`,
          );
        }
        const mdSummaryAttr = decodeHtmlEntities(explorer.attributes?.['data-md-summary'] || '');
        if (!mdSummaryAttr.includes(expectedOrderSummary)) {
          errors.push(`Rendered HTML on ${route} data-md-summary missing "${expectedOrderSummary}"`);
        }
        if (STALE_BOT_PATTERN_ORDER_RE.test(mdSummaryAttr)) {
          errors.push(`Rendered HTML on ${route} data-md-summary contains stale C, B, A, D, E sequence`);
        }

        const picker = querySelector(explorer, '.sc-picker[data-sc-picker][role="tablist"]');
        if (!picker) {
          errors.push(
            `Rendered HTML on ${route} missing .sc-picker[data-sc-picker][role="tablist"] inside section[data-bot-explorer]`,
          );
        } else {
          const tabs = querySelectorAll(picker, '[role="tab"]');
          const tabKeys = tabs.map((tab) => tab.attributes?.['data-t'] || '');
          if (tabs.length !== 5 || tabKeys.join(',') !== 'A,B,C,D,E') {
            errors.push(
              `Rendered HTML on ${route} .sc-picker must render 5 [role="tab"] elements in A,B,C,D,E order (found ${tabs.length}: [${tabKeys.join(', ')}])`,
            );
          } else {
            for (const tab of tabs) {
              const key = tab.attributes?.['data-t'] || '';
              const expectedSelected = key === 'C' ? 'true' : 'false';
              const expectedTabIndex = key === 'C' ? '0' : '-1';
              if (tab.name !== 'button') {
                errors.push(`Rendered HTML on ${route} .sc-picker tab "${key}" must be a <button> (found <${tab.name}>)`);
              }
              if (tab.attributes?.['aria-selected'] !== expectedSelected) {
                errors.push(
                  `Rendered HTML on ${route} .sc-picker tab "${key}" expected aria-selected="${expectedSelected}", got "${tab.attributes?.['aria-selected'] || ''}"`,
                );
              }
              if (tab.attributes?.tabindex !== expectedTabIndex) {
                errors.push(
                  `Rendered HTML on ${route} .sc-picker tab "${key}" expected tabindex="${expectedTabIndex}", got "${tab.attributes?.tabindex || ''}"`,
                );
              }
            }
          }
        }
      }

      const decodedHtmlText = decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '));
      if (STALE_BOT_PATTERN_ORDER_RE.test(decodedHtmlText)) {
        errors.push(`Rendered HTML on ${route} contains stale C, B, A, D, E pattern order sequence`);
      }
      const plainCheck = html.replace(/<[^>]+>/g, ' ');
      if (/[\u{1F000}-\u{1FAFF}]|\p{Emoji_Presentation}|\p{Emoji}\uFE0F/u.test(plainCheck)) {
        errors.push(`Rendered HTML on ${route} contains disallowed emoji glyph`);
      }
    }

    if (route === '/architecture/' || route === '/zh-cn/architecture/') {
      for (const requiredToken of [
        'proj web doctor',
        'proj pr-audit',
        'tools/quota/bin/claude-statusline-hook.sh',
        'Dockerfile.*',
        'quota.sqlite',
        'HIGH',
        'MEDIUM',
        'LOW',
        'oxlint@1.97.0',
        '.oxlintrc.json',
        'oxc/no-accumulating-spread',
        '--disable-nested-config',
        'skipped_missing_binary',
        'unsafe_oxlint_config',
        'Structural Sketch',
        'tools/kb',
        'tools/quota',
        'no_mjs_targets',
        '4 MiB',
      ]) {
        if (!html.includes(requiredToken)) {
          errors.push(`Rendered HTML on ${route} missing required Architecture / Oxlint / PR Risk token "${requiredToken}"`);
        }
      }
    }

    if (route === '/remote-access/' || route === '/zh-cn/remote-access/') {
      for (const requiredToken of [
        'proj web doctor',
        'http.env',
        'http_env_reload_pending',
        'quota_allowed_host',
        'kb_mcp_write_fence',
        'skip',
        'pass',
      ]) {
        if (!html.includes(requiredToken)) {
          errors.push(`Rendered HTML on ${route} missing required Remote Access / Web Doctor token "${requiredToken}"`);
        }
      }
    }

    if (/verified continuously by proj web doctor|Dockerfile\*/.test(html)) {
      errors.push(`Stale Round-1 audit phrase found in rendered HTML on ${route}`);
    }
    const htmlPlain = html.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ');
    if (/every operation below works headlessly with|所有子命令均支持无头自动化执行与/.test(htmlPlain)) {
      errors.push(`Stale blanket --json promise found in rendered HTML on ${route}`);
    }
    if (/rejects --json with exit 2|exit 2 if passed|do not accept --json and exit 2|传 --json 退出 2|传入时以退出码 2 拒绝/.test(htmlPlain)) {
      errors.push(`Overbroad --json exit-2 claim found in rendered HTML on ${route}`);
    }
    if (/placed in a positional operand or option-value slot fails validation with exit 1|置于位置参数或选项取值槽位则因校验失败返回退出码 1/.test(htmlPlain)) {
      errors.push(`Overbroad intro --json positional exit-1 claim found in rendered HTML on ${route}`);
    }

    if (route === '/proj-cli/' || route === '/zh-cn/proj-cli/') {
      const isZhRoute = route === '/zh-cn/proj-cli/';
      const tableRows = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) || [];
      const rowTexts = tableRows.map((row) => row.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim());
      const sourceAddRow = rowTexts.find((txt) => txt.includes('proj skill source-add SOURCE GIT_URL'));
      const installPresetRow = rowTexts.find((txt) => txt.includes('proj skill install-preset SOURCE'));

      const sourceAddTokens = isZhRoute
        ? ['不支持 --json', '参数数量', '附加 --json', '退出 2', '参数槽位', '退出 1']
        : ['does not support --json', 'argument count', 'appended --json', 'exits 2', 'operand slot', 'exits 1'];
      if (!sourceAddRow) {
        errors.push(`Rendered HTML on ${route} missing proj skill source-add table row`);
      } else {
        for (const tok of sourceAddTokens) {
          if (!sourceAddRow.includes(tok)) {
            errors.push(`Rendered HTML source-add row on ${route} missing "${tok}"`);
          }
        }
      }

      const installPresetTokens = isZhRoute
        ? ['不支持 --json', '独立 --json', '退出 2', '--scope --json', '退出 1']
        : ['does not support --json', 'standalone --json', 'exits 2', '--scope --json', 'exits 1'];
      if (!installPresetRow) {
        errors.push(`Rendered HTML on ${route} missing proj skill install-preset table row`);
      } else {
        for (const tok of installPresetTokens) {
          if (!installPresetRow.includes(tok)) {
            errors.push(`Rendered HTML install-preset row on ${route} missing "${tok}"`);
          }
        }
      }

      const proseJsonTokens = isZhRoute
        ? ['不支持 --json', '详见下方对应命令条目的退出码说明', '位置参数槽位', '独立传入 --json', '--scope --json']
        : ['does not support --json', 'see their command entries below for exact exit codes', 'operand slot', 'standalone --json', '--scope --json'];
      for (const tok of proseJsonTokens) {
        if (!htmlPlain.includes(tok)) {
          errors.push(`Rendered HTML prose on ${route} missing "${tok}"`);
        }
      }
    }

    const mainMatch = html.match(/<main\b[^>]*>[\s\S]*?<\/main>/i);
    const proseScope = mainMatch ? mainMatch[0] : html;
    const proseOnly = proseScope
      .replace(/<pre\b[^>]*>[\s\S]*?<\/pre>/gi, '')
      .replace(/<code\b[^>]*>[\s\S]*?<\/code>/gi, '')
      .replace(/<[^>]+>/g, ' ');
    if (/\*\*/.test(proseOnly)) {
      errors.push(`Unparsed Markdown bold delimiter ("**") found in rendered HTML prose on ${route}`);
    }

    // Check href / src attributes
    for (const match of html.matchAll(/\b(href|src)\s*=\s*["']([^"']+)["']/gi)) {
      const attr = match[1].toLowerCase();
      const ref = match[2].trim();
      if (
        !ref ||
        ref.startsWith('http://') ||
        ref.startsWith('https://') ||
        ref.startsWith('mailto:') ||
        ref.startsWith('tel:') ||
        ref.startsWith('data:') ||
        ref.startsWith('blob:') ||
        ref.startsWith('javascript:')
      ) {
        continue;
      }

      const resolvedUrl = new URL(ref, basePageUrl);
      const urlPath = resolvedUrl.pathname;
      const hash = resolvedUrl.hash ? decodeURIComponent(resolvedUrl.hash.slice(1)) : '';

      const target = resolveDistTarget(urlPath);
      if (!target || target.error) {
        errors.push(`Broken ${attr} on ${route}: "${ref}" -> ${target?.error || 'unresolved'}`);
        continue;
      }

      if (hash && target.file.endsWith('.html')) {
        const ids = htmlIdsCache.get(target.file);
        if (!ids || !ids.has(hash)) {
          errors.push(`Broken anchor #${hash} on ${route} -> "${ref}"`);
        }
      }
    }
  }

  // Crawl CSS url(...) references (fonts, images, etc.)
  for (const cssFile of cssFiles) {
    const css = fs.readFileSync(cssFile, 'utf8');
    const relCssDir = toPosix(path.relative(DIST_DIR, path.dirname(cssFile)));
    const cssBaseUrl = `https://example.test${BASE_PREFIX}/${relCssDir ? `${relCssDir}/` : ''}`;

    for (const match of css.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi)) {
      const ref = match[2].trim();
      if (!ref || ref.startsWith('data:') || ref.startsWith('http://') || ref.startsWith('https://') || ref.startsWith('#')) {
        continue;
      }
      const resolvedUrl = new URL(ref, cssBaseUrl);
      const target = resolveDistTarget(resolvedUrl.pathname);
      if (!target || target.error) {
        errors.push(`Broken CSS url() in ${toPosix(path.relative(SITE_DIR, cssFile))}: "${ref}" -> ${target?.error}`);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Dist crawl verification failed (${errors.length} issue(s)):\n- ${errors.join('\n- ')}`);
  }

  return { htmlCount: htmlFiles.length, cssCount: cssFiles.length, routesCount: builtRoutes.size };
}

function getMonolithPillarPainterColors() {
  const archPath = path.join(SITE_DIR, 'src', 'data', 'architecture.ts');
  const archText = fs.readFileSync(archPath, 'utf8');
  const pillarsBlock = archText.match(/export\s+const\s+MONOLITH_PILLARS\b[\s\S]*?\n\];/);
  if (!pillarsBlock) {
    throw new Error('Could not locate MONOLITH_PILLARS declaration in site/src/data/architecture.ts');
  }
  const topToBottom = [...pillarsBlock[0].matchAll(/accent:\s*'(#[\da-fA-F]{6})'/g)].map((m) =>
    m[1].toLowerCase(),
  );
  if (topToBottom.length !== 5) {
    throw new Error(`Expected 5 MONOLITH_PILLARS accent colors, found ${topToBottom.length}`);
  }
  return [...topToBottom].reverse();
}

function assertPainterOrderHexColors(sourceLower, painterOrderHex, contextLabel, errors) {
  let prevIdx = -1;
  for (const hex of painterOrderHex) {
    const idx = sourceLower.indexOf(hex);
    if (idx === -1) {
      errors.push(`${contextLabel} missing MONOLITH_PILLARS color ${hex}`);
      return;
    }
    if (idx <= prevIdx) {
      errors.push(`${contextLabel} color ${hex} is out of bottom-to-top painter order`);
    }
    prevIdx = idx;
  }
  if (!sourceLower.includes('#ffffff')) {
    errors.push(`${contextLabel} missing crisp white (#ffffff) top-slab highlight rim`);
  }
}

function findMatchingBrace(text, openBraceIndex) {
  let depth = 0;
  for (let i = openBraceIndex; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractBalancedBlocks(css, headerRe) {
  const blocks = [];
  const flags = headerRe.flags.includes('g') ? headerRe.flags : `${headerRe.flags}g`;
  const re = new RegExp(headerRe.source, flags);
  let match;
  while ((match = re.exec(css)) !== null) {
    const openIdx = match.index + match[0].length - 1;
    if (css[openIdx] !== '{') continue;
    const closeIdx = findMatchingBrace(css, openIdx);
    if (closeIdx !== -1) {
      blocks.push(css.slice(openIdx + 1, closeIdx));
    }
  }
  return blocks;
}

function parseFlatCssRules(cssText) {
  const clean = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [];
  let i = 0;
  while (i < clean.length) {
    const openIdx = clean.indexOf('{', i);
    if (openIdx === -1) break;
    const lastSemi = clean.lastIndexOf(';', openIdx);
    const selectorStart = lastSemi >= i ? lastSemi + 1 : i;
    const selector = clean.slice(selectorStart, openIdx).trim();
    const closeIdx = findMatchingBrace(clean, openIdx);
    if (closeIdx === -1) break;
    const body = clean.slice(openIdx + 1, closeIdx);
    if (selector.startsWith('@')) {
      if (/^@layer\b/i.test(selector)) {
        rules.push(...parseFlatCssRules(body));
      }
    } else {
      rules.push({ selector, body });
    }
    i = closeIdx + 1;
  }
  return rules;
}

function checkBrandMarkAndFavicon() {
  const errors = [];
  const painterOrderHex = getMonolithPillarPainterColors();

  // 1. Verify dist/favicon.svg matches Concept B 64x64 static 5-layer isometric stack
  const distFaviconPath = path.join(DIST_DIR, 'favicon.svg');
  if (!fs.existsSync(distFaviconPath)) {
    errors.push(`Missing built favicon: ${distFaviconPath}`);
  } else {
    const faviconSvg = fs.readFileSync(distFaviconPath, 'utf8');
    const faviconLower = faviconSvg.toLowerCase();

    if (/<script\b|<animate(?:transform|motion|color)?\b|<set\b|@keyframes\b|\banimation(?:-name|-duration)?\s*:/i.test(faviconSvg)) {
      errors.push('dist/favicon.svg must be strictly static (found script or animation directive)');
    }
    if (!/\bviewBox\s*=\s*["']0 0 64 64["']/i.test(faviconSvg)) {
      errors.push('dist/favicon.svg missing viewBox="0 0 64 64"');
    }
    const rectMatch = faviconSvg.match(/<rect\b[^>]*>/i);
    if (
      !rectMatch ||
      !/\bwidth\s*=\s*["']64["']/i.test(rectMatch[0]) ||
      !/\bheight\s*=\s*["']64["']/i.test(rectMatch[0]) ||
      !/\brx\s*=\s*["']8["']/i.test(rectMatch[0]) ||
      !/\bfill\s*=\s*["']#050507["']/i.test(rectMatch[0])
    ) {
      errors.push('dist/favicon.svg missing <rect width="64" height="64" rx="8" fill="#050507" />');
    }
    const faviconPolygons = faviconSvg.match(/<polygon\b/gi) || [];
    if (faviconPolygons.length !== 5) {
      errors.push(`dist/favicon.svg expected exactly 5 <polygon> layers, found ${faviconPolygons.length}`);
    }
    if (/<polyline\b/i.test(faviconSvg)) {
      errors.push('dist/favicon.svg must not contain stray <polyline> elements');
    }
    assertPainterOrderHexColors(faviconLower, painterOrderHex, 'dist/favicon.svg', errors);
    for (const strokeHex of ['#60a5fa', '#818cf8']) {
      if (!faviconLower.includes(strokeHex)) {
        errors.push(`dist/favicon.svg missing highlight stroke ${strokeHex}`);
      }
    }
  }

  // 2. Verify favicon link resolution, Concept B BrandMark SVG, and no legacy single-cube SVG
  const allHtmlFiles = walkFiles(DIST_DIR).filter((f) => f.endsWith('.html'));
  for (const htmlFile of allHtmlFiles) {
    const rel = toPosix(path.relative(DIST_DIR, htmlFile));
    const html = fs.readFileSync(htmlFile, 'utf8');
    if (html.includes('points="12,2 21,7 12,12 3,7"')) {
      errors.push(`Legacy single-cube SVG polygon still present in dist/${rel}`);
    }
  }

  const keyHtmlRelPaths = ['index.html', 'zh-cn/index.html', '404.html'];
  const expectedFaviconHref = `${BASE_PREFIX}/favicon.svg`;
  const inlineCssParts = [];

  for (const rel of keyHtmlRelPaths) {
    const fullPath = path.join(DIST_DIR, rel);
    if (!fs.existsSync(fullPath)) {
      errors.push(`Missing built HTML page for brand check: dist/${rel}`);
      continue;
    }
    const html = fs.readFileSync(fullPath, 'utf8');

    // Favicon <link> check
    const iconLinks = [...html.matchAll(/<link\b[^>]*\brel\s*=\s*["'][^"']*\bicon\b[^"']*["'][^>]*>/gi)].map(
      (m) => m[0],
    );
    const hasExpectedIconHref = iconLinks.some((tag) => {
      const href = tag.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
      return href === expectedFaviconHref;
    });
    if (!hasExpectedIconHref) {
      errors.push(`dist/${rel} missing <link rel="...icon..."> with href="${expectedFaviconHref}"`);
    }

    // Inline brand mark SVG check
    const markMatch = html.match(/<svg\b[^>]*\bclass\s*=\s*["'][^"']*\bvm-site-mark\b[^"']*["'][^>]*>[\s\S]*?<\/svg>/i);
    if (!markMatch) {
      errors.push(`dist/${rel} missing .vm-site-mark inline SVG`);
    } else {
      const markSvg = markMatch[0];
      const openSvgTag = markSvg.match(/^<svg\b[^>]*>/i)?.[0] || '';
      if (!/\bviewBox\s*=\s*["']0 0 64 64["']/i.test(openSvgTag)) {
        errors.push(`dist/${rel} .vm-site-mark missing viewBox="0 0 64 64"`);
      }
      if (!/\bshape-rendering\s*=\s*["']geometricPrecision["']/i.test(openSvgTag)) {
        errors.push(`dist/${rel} .vm-site-mark missing shape-rendering="geometricPrecision"`);
      }
      if (!/\bfill\s*=\s*["']none["']/i.test(openSvgTag)) {
        errors.push(`dist/${rel} .vm-site-mark missing fill="none"`);
      }
      if (!/\bwidth\s*=\s*["']36["']/i.test(openSvgTag) || !/\bheight\s*=\s*["']36["']/i.test(openSvgTag)) {
        errors.push(`dist/${rel} .vm-site-mark expected desktop 36x36 width/height attributes`);
      }
      if (!/\baria-hidden\s*=\s*["']true["']/i.test(openSvgTag)) {
        errors.push(`dist/${rel} .vm-site-mark missing aria-hidden="true"`);
      }
      if (!/\bfocusable\s*=\s*["']false["']/i.test(openSvgTag)) {
        errors.push(`dist/${rel} .vm-site-mark missing focusable="false"`);
      }
      if (/<script\b/i.test(markSvg)) {
        errors.push(`dist/${rel} .vm-site-mark must not contain <script>`);
      }

      const fanGroups = markSvg.match(/<g\b[^>]*\bvm-slab-fan\b[^>]*>/gi) || [];
      const breatheGroups = markSvg.match(/<g\b[^>]*\bvm-slab-breathe\b[^>]*>/gi) || [];
      const polygons = markSvg.match(/<polygon\b/gi) || [];
      const leftBevels = markSvg.match(/\bvm-slab-bevel-left\b/gi) || [];
      const rightBevels = markSvg.match(/\bvm-slab-bevel-right\b/gi) || [];
      const topFaces = markSvg.match(/\bvm-slab-face\b/gi) || [];

      if (fanGroups.length !== 5) {
        errors.push(`dist/${rel} .vm-site-mark expected 5 .vm-slab-fan groups, found ${fanGroups.length}`);
      }
      if (breatheGroups.length !== 5) {
        errors.push(`dist/${rel} .vm-site-mark expected 5 .vm-slab-breathe groups, found ${breatheGroups.length}`);
      }
      if (polygons.length !== 15 || leftBevels.length !== 5 || rightBevels.length !== 5 || topFaces.length !== 5) {
        errors.push(
          `dist/${rel} .vm-site-mark expected 15 polygons (5 faces + 5 left bevels + 5 right bevels), found ${polygons.length} polygons`,
        );
      }
      if (/<polyline\b/i.test(markSvg)) {
        errors.push(`dist/${rel} .vm-site-mark must not contain <polyline>`);
      }

      const actualDelays = breatheGroups.map(
        (tag) => tag.match(/--slab-delay\s*:\s*([^;"']+)/i)?.[1]?.trim() || '',
      );
      const expectedDelays = ['0s', '-0.6s', '-1.2s', '-1.8s', '-2.4s'];
      if (actualDelays.join(',') !== expectedDelays.join(',')) {
        errors.push(
          `dist/${rel} .vm-site-mark delays [${actualDelays.join(', ')}] do not match [${expectedDelays.join(', ')}]`,
        );
      }

      const actualFans = fanGroups.map(
        (tag) => tag.match(/--slab-fan-y\s*:\s*([^;"']+)/i)?.[1]?.trim() || '',
      );
      const expectedFans = ['4.5px', '2.2px', '0px', '-2.2px', '-4.5px'];
      if (actualFans.join(',') !== expectedFans.join(',')) {
        errors.push(
          `dist/${rel} .vm-site-mark fan offsets [${actualFans.join(', ')}] do not match [${expectedFans.join(', ')}]`,
        );
      }

      const markLower = markSvg.toLowerCase();
      assertPainterOrderHexColors(markLower, painterOrderHex, `dist/${rel} .vm-site-mark`, errors);
      for (const strokeHex of ['#60a5fa', '#818cf8']) {
        if (!markLower.includes(strokeHex)) {
          errors.push(`dist/${rel} .vm-site-mark missing highlight stroke ${strokeHex}`);
        }
      }
    }

    for (const styleMatch of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gi)) {
      inlineCssParts.push(styleMatch[1]);
    }
  }

  // 3. Verify Concept B pulse keyframes, hover fan-out, responsive 28x28 sizing, and scoped reduced-motion rules in built CSS
  const distCssFiles = walkFiles(DIST_DIR).filter((f) => f.endsWith('.css'));
  const combinedCss = [
    ...distCssFiles.map((f) => fs.readFileSync(f, 'utf8')),
    ...inlineCssParts,
  ].join('\n');

  const topRules = parseFlatCssRules(combinedCss);

  const hasMarkOverflowVisible = topRules.some(
    (r) => /\.vm-site-mark\b/i.test(r.selector) && /\boverflow\s*:\s*visible\b/i.test(r.body),
  );
  if (!hasMarkOverflowVisible) {
    errors.push('Built CSS missing overflow: visible on .vm-site-mark');
  }

  const requiredProperties = [
    {
      name: '--vm-breathe-y',
      syntaxRe: /\bsyntax\s*:\s*["']<length>["']/i,
      initialRe: /\binitial-value\s*:\s*0(?:px)?\b/i,
    },
    {
      name: '--vm-breathe-opacity',
      syntaxRe: /\bsyntax\s*:\s*["']<number>["']/i,
      initialRe: /\binitial-value\s*:\s*0?\.54\b/i,
    },
    {
      name: '--vm-pulse-mix',
      syntaxRe: /\bsyntax\s*:\s*["']<number>["']/i,
      initialRe: /\binitial-value\s*:\s*1(?:\.0+)?\b/i,
    },
  ];

  for (const prop of requiredProperties) {
    const propBlocks = extractBalancedBlocks(combinedCss, new RegExp(`@property\\s+${prop.name}\\s*\\{`, 'gi'));
    const valid = propBlocks.some(
      (b) => prop.syntaxRe.test(b) && /\binherits\s*:\s*false\b/i.test(b) && prop.initialRe.test(b),
    );
    if (!valid) {
      errors.push(`Built CSS missing valid @property ${prop.name} declaration`);
    }
  }

  const hasPulseBaseRule = topRules.some(
    (r) =>
      /\.vm-slab-breathe\b/i.test(r.selector) &&
      !/hover|focus-visible/i.test(r.selector) &&
      /\banimation(?:-name|-duration)?\s*:[^;]*(?:4\.5s[^;]*vm-slab-breathe|vm-slab-breathe[^;]*4\.5s)/i.test(r.body) &&
      /--vm-pulse-mix\s*:\s*1\b/i.test(r.body) &&
      /\btransform\s*:\s*translateY\(\s*calc\(\s*var\(\s*--vm-breathe-y\s*\)\s*\*\s*var\(\s*--vm-pulse-mix\s*\)\s*\)\s*\)/i.test(
        r.body,
      ) &&
      /\bopacity\s*:\s*calc\([^;]*--vm-breathe-opacity[^;]*--vm-pulse-mix/i.test(r.body) &&
      /\btransition\s*:[^;]*--vm-pulse-mix\s+(?:300ms|0?\.3s)\s+cubic-bezier\(\s*0?\.22\s*,\s*1\s*,\s*0?\.36\s*,\s*1\s*\)/i.test(
        r.body,
      ),
  );
  if (!hasPulseBaseRule) {
    errors.push(
      'Built CSS missing .vm-slab-breathe base pulse + --vm-pulse-mix calc/transition rules (4.5s + 300ms cubic-bezier(0.22, 1, 0.36, 1))',
    );
  }

  const keyframeBlocks = extractBalancedBlocks(combinedCss, /@keyframes\s+vm-slab-breathe\s*\{/gi);
  if (keyframeBlocks.length === 0) {
    errors.push('Built CSS missing @keyframes vm-slab-breathe asymmetric pulse animation');
  } else {
    const kfRules = keyframeBlocks.flatMap(parseFlatCssRules);
    const hasStartRest = kfRules.some(
      (r) =>
        /(?:^|,)\s*(?:0%|from)\s*(?:,|$)/i.test(r.selector) &&
        /--vm-breathe-y\s*:\s*0(?:px)?\b/i.test(r.body) &&
        /--vm-breathe-opacity\s*:\s*0?\.54\b/i.test(r.body),
    );
    const hasEndRest = kfRules.some(
      (r) =>
        /(?:^|,)\s*(?:100%|to)\s*(?:,|$)/i.test(r.selector) &&
        /--vm-breathe-y\s*:\s*0(?:px)?\b/i.test(r.body) &&
        /--vm-breathe-opacity\s*:\s*0?\.54\b/i.test(r.body),
    );
    const hasPeak26 = kfRules.some(
      (r) =>
        /(?:^|,)\s*26%\s*(?:,|$)/i.test(r.selector) &&
        /--vm-breathe-y\s*:\s*-2\.4px\b/i.test(r.body) &&
        /--vm-breathe-opacity\s*:\s*1(?:\.0+)?\b/i.test(r.body),
    );
    const hasReturn52 = kfRules.some(
      (r) =>
        /(?:^|,)\s*52%\s*(?:,|$)/i.test(r.selector) &&
        /--vm-breathe-y\s*:\s*0(?:px)?\b/i.test(r.body) &&
        /--vm-breathe-opacity\s*:\s*0?\.62\b/i.test(r.body),
    );
    if (!hasStartRest || !hasEndRest || !hasPeak26 || !hasReturn52) {
      errors.push(
        'Built @keyframes vm-slab-breathe missing asymmetric custom-property pulse stops (0%/100% 0px/0.54, 26% -2.4px/1, 52% 0px/0.62)',
      );
    }
  }

  const hasFanTransition = topRules.some(
    (r) =>
      /\.vm-slab-fan\b/i.test(r.selector) &&
      !/hover|focus-visible/i.test(r.selector) &&
      /\btransition\s*:[^;]*(?:300ms|0?\.3s)[^;]*cubic-bezier\(\s*0?\.22\s*,\s*1\s*,\s*0?\.36\s*,\s*1\s*\)/i.test(
        r.body,
      ),
  );
  if (!hasFanTransition) {
    errors.push('Built CSS missing 300ms cubic-bezier(0.22, 1, 0.36, 1) fan transition on .vm-slab-fan');
  }

  const hasHoverFanRule = topRules.some(
    (r) =>
      /:hover[^,]*\.vm-slab-fan\b/i.test(r.selector) &&
      /:focus-visible[^,]*\.vm-slab-fan\b/i.test(r.selector) &&
      /translateY\(\s*var\(\s*--slab-fan-y/i.test(r.body),
  );
  if (!hasHoverFanRule) {
    errors.push('Built CSS missing :hover/:focus-visible --slab-fan-y fan transform rule');
  }

  const hasHoverSettleRule = topRules.some(
    (r) =>
      /:hover[^,]*\.vm-slab-breathe\b/i.test(r.selector) &&
      /:focus-visible[^,]*\.vm-slab-breathe\b/i.test(r.selector) &&
      /\banimation-play-state\s*:\s*paused\b/i.test(r.body) &&
      /--vm-pulse-mix\s*:\s*0\b/i.test(r.body),
  );
  if (!hasHoverSettleRule) {
    errors.push(
      'Built CSS missing :hover/:focus-visible animation-play-state: paused + --vm-pulse-mix: 0 settle rule on .vm-slab-breathe',
    );
  }

  const hasSnapAnimationNoneOnHover = topRules.some(
    (r) =>
      /(?:hover|focus-visible)[^,]*\.vm-slab-breathe\b/i.test(r.selector) &&
      /\banimation(?:-name)?\s*:\s*none\b/i.test(r.body),
  );
  if (hasSnapAnimationNoneOnHover) {
    errors.push('Built CSS must not snap .vm-slab-breathe with animation: none on :hover/:focus-visible outside reduced motion');
  }

  const reducedMotionBlocks = extractBalancedBlocks(
    combinedCss,
    /@media\s*\(\s*prefers-reduced-motion\s*:\s*reduce\s*\)\s*\{/gi,
  );
  const reducedRules = reducedMotionBlocks.flatMap(parseFlatCssRules);
  const hasScopedReducedBreathe = reducedRules.some(
    (r) =>
      /\.vm-slab-breathe\b/i.test(r.selector) &&
      /:hover/i.test(r.selector) &&
      /:focus-visible/i.test(r.selector) &&
      /\banimation\s*:\s*none\b/i.test(r.body) &&
      /\btransition\s*:\s*none\b/i.test(r.body) &&
      /\btransform\s*:\s*none\b/i.test(r.body) &&
      /\bopacity\s*:\s*0?\.92\b/i.test(r.body),
  );
  const hasScopedReducedFan = reducedRules.some(
    (r) =>
      /\.vm-slab-fan\b/i.test(r.selector) &&
      /:hover/i.test(r.selector) &&
      /:focus-visible/i.test(r.selector) &&
      /\btransition\s*:\s*none\b/i.test(r.body) &&
      /\btransform\s*:\s*none\b/i.test(r.body),
  );
  if (!hasScopedReducedBreathe || !hasScopedReducedFan) {
    errors.push(
      'Built CSS missing strictly scoped @media (prefers-reduced-motion: reduce) rules (animation: none, transition: none, transform: none, opacity: 0.92 even on hover/focus-visible)',
    );
  }

  const mobileBlocks = extractBalancedBlocks(
    combinedCss,
    /@media\s*\(\s*(?:max-width\s*:\s*28rem|width\s*<=\s*28rem)\s*\)\s*\{/gi,
  );
  const mobileRules = mobileBlocks.flatMap(parseFlatCssRules);
  const hasMobile28Size = mobileRules.some(
    (r) =>
      /\.vm-site-mark\b/i.test(r.selector) &&
      /\bwidth\s*:\s*28px\b/i.test(r.body) &&
      /\bheight\s*:\s*28px\b/i.test(r.body),
  );
  if (!hasMobile28Size) {
    errors.push('Built CSS missing 28x28 mobile sizing for .vm-site-mark under @media (max-width: 28rem)');
  }

  if (errors.length > 0) {
    throw new Error(`Brand mark & favicon verification failed (${errors.length} issue(s)):\n- ${errors.join('\n- ')}`);
  }

  return painterOrderHex.length;
}

function checkShellSafeSourceSpecs() {
  const errors = [];
  const mdTargets = [
    ...walkFiles(path.join(SITE_DIR, 'src', 'content', 'docs')).filter((f) => /\.(md|mdx)$/.test(f)),
    path.join(REPO_ROOT, 'README.md'),
  ].filter((f) => fs.existsSync(f));

  for (const file of mdTargets) {
    const rel = toPosix(path.relative(REPO_ROOT, file));
    const text = fs.readFileSync(file, 'utf8');
    if (/\bv8\.3\b/i.test(text)) {
      errors.push(`${rel} contains stale v8.3 reference`);
    }
    for (const fence of text.matchAll(/```(?:bash|sh|shell|zsh|dotenv|env)\b[^\n]*\n([\s\S]*?)```/gi)) {
      const hits = fence[1].match(ANGLE_PLACEHOLDER_RE);
      if (hits && hits.length > 0) {
        errors.push(`${rel} fenced shell/env block contains angle-bracket placeholder: ${hits.join(', ')}`);
      }
    }
  }

  for (const dataRel of ['architecture.ts', 'bot-playbook.ts']) {
    const dataPath = path.join(SITE_DIR, 'src', 'data', dataRel);
    const dataText = fs.readFileSync(dataPath, 'utf8');
    for (const strMatch of dataText.matchAll(/(["'`])((?:\\.|(?!\1)[^\\\r\n])*)\1/g)) {
      const val = strMatch[2];
      const hits = val.match(ANGLE_PLACEHOLDER_RE);
      if (hits && hits.length > 0) {
        errors.push(`site/src/data/${dataRel} contains angle-bracket placeholder: ${hits.join(', ')}`);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Shell-safe placeholder check failed:\n- ${errors.join('\n- ')}`);
  }
}

function checkArchitectureExportsConsumed() {
  const dataSpecs = ['architecture.ts', 'bot-playbook.ts'].map((rel) => {
    const fullPath = path.join(SITE_DIR, 'src', 'data', rel);
    const text = fs.readFileSync(fullPath, 'utf8');
    const exports = [...text.matchAll(/^export\s+const\s+([A-Z0-9_]+)\b/gm)].map((m) => m[1]);
    if (exports.length === 0) {
      throw new Error(`No export const declarations found in site/src/data/${rel}`);
    }
    return { rel, exports };
  });

  const consumerDirs = [
    path.join(SITE_DIR, 'src', 'components'),
    path.join(SITE_DIR, 'src', 'lib'),
    path.join(SITE_DIR, 'src', 'pages'),
    path.join(SITE_DIR, 'src', 'content', 'docs'),
  ];
  const consumerFiles = consumerDirs.flatMap((d) => walkFiles(d));
  const combinedSource = consumerFiles
    .filter((f) => /\.(astro|ts|tsx|js|mjs|mdx|md)$/.test(f))
    .map((f) => fs.readFileSync(f, 'utf8'))
    .join('\n');

  let totalConsumed = 0;
  for (const spec of dataSpecs) {
    const unconsumed = spec.exports.filter((name) => !new RegExp(`\\b${name}\\b`).test(combinedSource));
    if (unconsumed.length > 0) {
      throw new Error(
        `Orphaned canonical exports in site/src/data/${spec.rel} not consumed by components/lib/pages/docs: ${unconsumed.join(', ')}`,
      );
    }
    totalConsumed += spec.exports.length;
  }

  return totalConsumed;
}

function checkAntiAiSlop() {
  const srcDir = path.join(SITE_DIR, 'src');
  const srcFiles = walkFiles(srcDir);
  const errors = [];

  for (const file of srcFiles) {
    const rel = toPosix(path.relative(SITE_DIR, file));
    const content = fs.readFileSync(file, 'utf8');

    if (/repeat\(\s*3\s*,\s*(?:1fr|minmax)/i.test(content)) {
      errors.push(`Forbidden 3-column SaaS card grid in ${rel}`);
    }
    if (/<CardGrid\b/.test(content)) {
      errors.push(`Forbidden Starlight <CardGrid> in ${rel}`);
    }
    if (/border-(?:left|inline-start)\s*:\s*(?:\d+px|0\.\d+rem)\s+solid/i.test(content)) {
      errors.push(`Forbidden colored left-border stripe in ${rel}`);
    }
  }

  const voidCssPath = path.join(srcDir, 'styles', 'void-monolith.css');
  const voidCss = fs.readFileSync(voidCssPath, 'utf8');
  for (const requiredOverride of ['.starlight-aside', 'blockquote', '.sidebar-content a']) {
    if (!voidCss.includes(requiredOverride)) {
      errors.push(`void-monolith.css missing explicit anti-stripe override for ${requiredOverride}`);
    }
  }
  if (!voidCss.includes('border-inline-start: none !important')) {
    errors.push('void-monolith.css must explicitly declare border-inline-start: none !important');
  }

  if (errors.length > 0) {
    throw new Error(`Anti-AI-Slop verification failed:\n- ${errors.join('\n- ')}`);
  }
}

const BASE_PUBLIC_SAFETY_RULES = [
  {
    label: 'Real *.ts.net tailnet domain',
    test: (text) => {
      const matches = text.match(/[a-z0-9_.<>*-]+\.ts\.net\b/gi) || [];
      return matches.filter(
        (m) =>
          !/^orca-devcontainer\.YOUR_TAILNET\.ts\.net$/i.test(m) &&
          !/^YOUR_TAILNET\.ts\.net$/i.test(m) &&
          !/^orca-devcontainer\.<tailnet>\.ts\.net$/i.test(m) &&
          !/^<tailnet>\.ts\.net$/i.test(m) &&
          !/^\*\.ts\.net$/i.test(m),
      );
    },
  },
  {
    label: 'Private knowledge repo identifier',
    re: new RegExp(`lance-r17${'/'}knowledge`, 'i'),
  },
  {
    label: 'Literal pairing URL scheme',
    re: new RegExp(`orca:${'//'}pair\\?`, 'i'),
  },
  {
    label: 'Numeric CGNAT Tailscale IP',
    re: /\b100\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/,
  },
  {
    label: 'Private key material',
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  },
  {
    label: 'API / GitHub / Tailscale auth token',
    re: new RegExp(`\\b(${'ghp_'}[A-Za-z0-9]{10,}|${'github_pat_'}[A-Za-z0-9_]{10,}|${'tskey-'}[A-Za-z0-9-]+|${'sk-'}[A-Za-z0-9]{20,})\\b`),
  },
  {
    label: 'Google API key',
    re: new RegExp(`\\b${'AIza'}[0-9A-Za-z_-]{20,}\\b`),
  },
];

const GENERATED_OUTPUT_PRIVACY_RULES = [
  ...BASE_PUBLIC_SAFETY_RULES,
  {
    label: 'Private RFC1918 IPv4 address',
    re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3})\b/,
  },
  {
    label: 'Personal email address',
    test: (text) => {
      const matches = text.match(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g) || [];
      return matches.filter(
        (m) => !/^git@github\.com$/i.test(m) && !/@example\./i.test(m),
      );
    },
  },
];

function scanTextForPublicSafety(text, relLabel, rules, violations) {
  for (const rule of rules) {
    if (rule.test) {
      const hits = rule.test(text);
      if (hits.length > 0) {
        violations.push(
          `${relLabel}: ${rule.label} (${hits.length} match${hits.length === 1 ? '' : 'es'})`,
        );
      }
    } else if (rule.re) {
      const flags = rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`;
      const matches = text.match(new RegExp(rule.re.source, flags)) || [];
      if (matches.length > 0) {
        violations.push(
          `${relLabel}: ${rule.label} (${matches.length} match${matches.length === 1 ? '' : 'es'})`,
        );
      }
    }
  }
}

function checkPublicSafety() {
  const scanTargets = [
    ...walkFiles(SITE_DIR, new Set(['node_modules', 'dist', '.astro', 'package-lock.json'])),
    ...walkFiles(path.join(REPO_ROOT, 'docs')),
    path.join(REPO_ROOT, '.github', 'workflows', 'pages.yml'),
    path.join(REPO_ROOT, 'README.md'),
  ].filter((f) => fs.existsSync(f) && fs.statSync(f).isFile());

  const violations = [];

  for (const file of scanTargets) {
    const rel = toPosix(path.relative(REPO_ROOT, file));
    const text = fs.readFileSync(file, 'utf8');
    scanTextForPublicSafety(text, rel, BASE_PUBLIC_SAFETY_RULES, violations);
  }

  if (violations.length > 0) {
    throw new Error(`Public-safety check failed:\n- ${violations.join('\n- ')}`);
  }

  return scanTargets.length;
}

function stripFencedCodeBlocks(markdown) {
  const lines = markdown.split(/\r?\n/);
  const kept = [];
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  for (const line of lines) {
    const openMatch = line.match(/^\s*(`{3,}|~{3,})/);
    if (!inFence && openMatch) {
      inFence = true;
      fenceChar = openMatch[1][0];
      fenceLen = openMatch[1].length;
      continue;
    }
    if (inFence) {
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    kept.push(line);
  }

  return kept.join('\n');
}

function countTableColumns(rowLine) {
  const unescaped = rowLine.trim().replace(/\\\|/g, 'ESCAPED_PIPE');
  const trimmed = unescaped.replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').length;
}

function validateGfmTables(markdownNoFences, relLabel, errors) {
  const lines = markdownNoFences.split(/\r?\n/);
  const blocks = [];
  let current = [];

  for (const line of lines) {
    if (line.trim().startsWith('|')) {
      current.push(line.trim());
    } else if (current.length > 0) {
      blocks.push(current);
      current = [];
    }
  }
  if (current.length > 0) {
    blocks.push(current);
  }

  if (blocks.length === 0) {
    errors.push(`${relLabel}: expected at least 1 expanded GFM table`);
    return 0;
  }

  for (let b = 0; b < blocks.length; b++) {
    const rows = blocks[b];
    if (rows.length < 2) {
      errors.push(`${relLabel}: GFM table #${b + 1} has fewer than 2 rows`);
      continue;
    }
    if (!/^\|\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|$/.test(rows[1])) {
      errors.push(`${relLabel}: GFM table #${b + 1} row 2 is not a valid GFM separator row`);
      continue;
    }
    const headerCols = countTableColumns(rows[0]);
    for (let r = 1; r < rows.length; r++) {
      const cols = countTableColumns(rows[r]);
      if (cols !== headerCols) {
        errors.push(
          `${relLabel}: GFM table #${b + 1} row ${r + 1} has ${cols} columns, expected ${headerCols}`,
        );
      }
    }
  }

  return blocks.length;
}

function checkMarkdownAndLlms() {
  const NON_DOC_ROUTES = new Set(['/', '/zh-cn/', '/404.html', '/zh-cn/404/']);
  const EXPECTED_SUBROUTE_SNIPPETS = {
    '/quickstart/': ['GH_TOKEN', 'ORCA_PAIRING_ADDRESS', 'GEMINI_API_KEY', 'YOUTUBE_API_KEY', '> [!CAUTION]', '> [!NOTE]', '```bash', '```dotenv'],
    '/architecture/': [
      'orca-node-home',
      'orca-pi-home',
      'orca-server-data',
      'orca-workspaces',
      'postCreateCommand',
      ':6768',
      ':6771',
      'proj web doctor',
      'proj pr-audit',
      'Blast Radius & Rollback Plan',
      'tools/quota/bin/claude-statusline-hook.sh',
      'Dockerfile.*',
      'quota.sqlite',
      'HIGH',
      'MEDIUM',
      'LOW',
      'oxlint@1.97.0',
      '.oxlintrc.json',
      'oxc/no-accumulating-spread',
      '--disable-nested-config',
      'skipped_missing_binary',
      'unsafe_oxlint_config',
      'Structural Sketch',
      'tools/kb',
      'tools/quota',
      'no_mjs_targets',
      '4 MiB',
      '> [!TIP]',
    ],
    '/proj-cli/': [
      'proj project list',
      'proj web start',
      'proj web ensure',
      '--respect-stopped',
      'proj web doctor',
      'web-supervisor.py',
      'quota_allowed_host',
      'kb_mcp_write_fence',
      'openQuotaStore()',
      'skip',
      'pass',
      'proj pr-audit',
      '--require-pr-body',
      'Blast Radius & Rollback Plan',
      'public_safety',
      'skill_parity',
      'humanlayer',
      'https://github.com/humanlayer/skills.git',
      'show-me',
      'rpi',
      'visual-pr',
      'improve-claude-md',
      'narrow-react-prop-types',
      'design-control-loop',
      'build-iterated-agentic-loop',
      'proj skill source-add',
      'proj skill install-preset',
      'proj bot-team list',
      'proj bot-team render',
      'orca-bot-playbook',
      '--allow-same-engine',
      'renameat2',
      'RENAME_NOREPLACE',
      '.env-bot-managed',
      '.repo-managed',
      'proj bot-sync',
      'oxlint',
      '.oxlintrc.json',
      'skipped_missing_binary',
      'unsafe_oxlint_config',
      '--disable-nested-config',
      'Structural Sketch',
      '^[A-Za-z0-9][A-Za-z0-9._-]*$',
      'ssh://git@example.org/demo.git',
      'no_mjs_targets',
      '4 MiB',
      'proj server status',
      'proj web stop SERVICE_NAME \\| proj web restart SERVICE_NAME',
      '> [!NOTE]',
      '> [!TIP]',
    ],
    '/bot-playbook/': [
      'orca-bot-playbook',
      'Expected Pain',
      'proj bot-team list',
      'proj bot-team render',
      'proj bot-sync apply',
      'skipped_precheck',
      '--once --by',
      'G1',
      'G10',
      'NO_REPLY',
      '.env-bot-managed',
      '.repo-managed',
      '> [!CAUTION]',
    ],
    '/kb-vault/': [
      'notes/DOMAIN/SLUG.md',
      'POST /mcp',
      'kb promote',
      'kb ingest-youtube',
      'kb_ingest_youtube',
      '--focus-file',
      '--max-zooms',
      '0.5fps',
      '1.0fps',
      'MEDIA_RESOLUTION_LOW',
      'MEDIA_RESOLUTION_HIGH',
      'gemini-flash-latest',
      'GEMINI_API_KEY',
      'YOUTUBE_API_KEY',
      'KB_YOUTUBE_GEMINI_MODEL',
      'KB_PUBLIC_FOCUS_DIR',
      'pi auth login google --api-key',
      '-32001',
      'partial_quota_limited',
      'x-goog-api-key',
      'relatedKbMatches',
      'includeDrafts: true',
      'startSec',
      'proj web ensure',
      '--respect-stopped',
      'web-supervisor.py',
      'proj web doctor',
      'kb_mcp_write_fence',
      '> [!CAUTION]',
    ],
    '/quota-broker/': [
      'quota.sqlite',
      ':6771',
      'v8.4',
      'kimi:default',
      'kimi-coding',
      'KIMI_CODE_BASE_URL',
      '--min-expiry 1m',
      'booster_wallet',
      'tier1_native',
      'tier2_telemetry',
      'proceed',
      'POST /auth/login',
      'POST /auth/logout',
      'Token Sign-In',
      'SIGN OUT',
      'POST /mcp',
      'POST /statusline/claude',
      'proj web restart quota-mcp',
      'proj web ensure',
      '--respect-stopped',
      'http.env',
      'http_env_reload_pending',
      'web-supervisor.py',
      'proj web doctor',
      'quota_status',
      'quota_recommend',
      'quota_record_run',
      'quota_history',
      'quota latch list',
      'quota latch clear',
      'pool_latches',
      'pool_activity',
      'quota_latched',
      'exceeded_current_quota_error',
      'has_positive_booster',
      'subscription_ended',
      'last_log_sync_ms',
      'window_kind',
      'reset_at_ms',
      'native_windows',
      '.ev-cap-pill',
      '.ev-cap-head',
      '.ev-cal-tile.is-blk',
      '.ev-curtain',
      '.ev-poster.sand',
      '.ev-poster.sky',
      '> [!NOTE]',
      '> [!CAUTION]',
    ],
    '/remote-access/': [
      'tailscale status',
      'proj web qr',
      'proj web doctor',
      'http.env',
      'http_env_reload_pending',
      'quota_allowed_host',
      'kb_mcp_write_fence',
      'skip',
      'pass',
      '> [!NOTE]',
      '> [!CAUTION]',
    ],
  };
  const FORBIDDEN_UI_CHROME = [
    'COPY MD',
    '复制 MD',
    'RAW ↗',
    '原文 ↗',
    'Section titled',
    'Copy to clipboard',
    'Terminal window',
    'vm-page-index',
    'vm-page-numeral',
    'vm-md-actions',
    'vm-sidebar-c-bar',
    'vm-sidebar-open-pill',
    'INDEX // 07',
  ];
  const FORBIDDEN_JSX_TAGS = [
    '<CliReferenceTable',
    '<PortsTable',
    '<VolumesTable',
    '<EnvVarsTable',
    '<KbSpecTable',
    '<QuotaSpecTable',
    '<LifecycleTable',
    '<ToolchainTable',
    '<CategoriesTable',
    '<VolumeTopologyDiagram',
    '<BotTopologyExplorer',
    '<BotPlaybookTables',
    '<Aside',
  ];

  const errors = [];
  const allHtmlFiles = walkFiles(DIST_DIR).filter((f) => f.endsWith('.html'));
  const routeToHtmlFile = new Map(allHtmlFiles.map((f) => [distFileToSiteRelRoute(f), f]));
  const docRoutes = [...routeToHtmlFile.keys()].filter((r) => !NON_DOC_ROUTES.has(r)).sort();

  for (const excludedMdRel of ['index.md', 'zh-cn/index.md', 'zh-cn/404/index.md']) {
    const excludedPath = path.join(DIST_DIR, excludedMdRel);
    if (fs.existsSync(excludedPath)) {
      errors.push(`Non-doc route must not emit Markdown endpoint: dist/${excludedMdRel}`);
    }
  }

  let tableCountTotal = 0;

  for (const route of docRoutes) {
    const relDir = route.replace(/^\/+/, '');
    const mdFile = path.join(DIST_DIR, relDir, 'index.md');
    const relMd = `dist/${toPosix(path.relative(DIST_DIR, mdFile))}`;

    if (!fs.existsSync(mdFile)) {
      errors.push(`Missing generated Markdown endpoint for doc route ${route}: ${relMd}`);
    } else {
      const md = fs.readFileSync(mdFile, 'utf8');
      if (md.trim().length < 100) {
        errors.push(`${relMd} is unexpectedly empty or too short (${md.trim().length} chars)`);
      }
      const firstLine = md.split(/\r?\n/)[0] || '';
      if (!/^# \S+/.test(firstLine)) {
        errors.push(`${relMd} line 1 must begin with a Markdown H1 heading ("# <Title>")`);
      }
      if (/\bv8\.3\b/i.test(md)) {
        errors.push(`${relMd} contains stale v8.3 reference`);
      }
      if (/verified continuously by proj web doctor|Dockerfile\*/.test(md)) {
        errors.push(`${relMd} contains stale Round-1 audit phrase`);
      }
      const mdPlain = md.replace(/`/g, '').replace(/\s+/g, ' ');
      if (/every operation below works headlessly with|所有子命令均支持无头自动化执行与/.test(mdPlain)) {
        errors.push(`${relMd} contains stale blanket --json promise`);
      }
      if (/rejects --json with exit 2|exit 2 if passed|do not accept --json and exit 2|传 --json 退出 2|传入时以退出码 2 拒绝/.test(mdPlain)) {
        errors.push(`${relMd} contains overbroad --json exit-2 claim`);
      }
      if (/placed in a positional operand or option-value slot fails validation with exit 1|置于位置参数或选项取值槽位则因校验失败返回退出码 1/.test(mdPlain)) {
        errors.push(`${relMd} contains overbroad intro --json positional exit-1 claim`);
      }

      if (route === '/proj-cli/' || route === '/zh-cn/proj-cli/') {
        const isZhRoute = route === '/zh-cn/proj-cli/';
        const mdLines = md.split(/\r?\n/).map((ln) => ln.replace(/`/g, ''));
        const sourceAddMdRow = mdLines.find((ln) => ln.startsWith('|') && ln.includes('proj skill source-add SOURCE GIT_URL'));
        const installPresetMdRow = mdLines.find((ln) => ln.startsWith('|') && ln.includes('proj skill install-preset SOURCE'));

        const sourceAddTokens = isZhRoute
          ? ['不支持 --json', '参数数量', '附加 --json', '退出 2', '参数槽位', '退出 1']
          : ['does not support --json', 'argument count', 'appended --json', 'exits 2', 'operand slot', 'exits 1'];
        if (!sourceAddMdRow) {
          errors.push(`${relMd} missing proj skill source-add GFM table row`);
        } else {
          for (const tok of sourceAddTokens) {
            if (!sourceAddMdRow.includes(tok)) {
              errors.push(`${relMd} source-add row missing "${tok}"`);
            }
          }
        }

        const installPresetTokens = isZhRoute
          ? ['不支持 --json', '独立 --json', '退出 2', '--scope --json', '退出 1']
          : ['does not support --json', 'standalone --json', 'exits 2', '--scope --json', 'exits 1'];
        if (!installPresetMdRow) {
          errors.push(`${relMd} missing proj skill install-preset GFM table row`);
        } else {
          for (const tok of installPresetTokens) {
            if (!installPresetMdRow.includes(tok)) {
              errors.push(`${relMd} install-preset row missing "${tok}"`);
            }
          }
        }

        const mdProseTokens = isZhRoute
          ? ['不支持 --json', '详见下方对应命令条目的退出码说明', '位置参数槽位', '独立传入 --json', '--scope --json']
          : ['does not support --json', 'see their command entries below for exact exit codes', 'operand slot', 'standalone --json', '--scope --json'];
        for (const tok of mdProseTokens) {
          if (!mdPlain.includes(tok)) {
            errors.push(`${relMd} missing "${tok}"`);
          }
        }
      }

      for (const chrome of FORBIDDEN_UI_CHROME) {
        if (md.includes(chrome)) {
          errors.push(`${relMd} leaked UI chrome token "${chrome}"`);
        }
      }
      for (const jsxTag of FORBIDDEN_JSX_TAGS) {
        if (md.includes(jsxTag)) {
          errors.push(`${relMd} leaked raw MDX/JSX tag "${jsxTag}"`);
        }
      }

      const mdNoFences = stripFencedCodeBlocks(md);
      const mdNoCode = mdNoFences.replace(/(`+)([\s\S]*?)\1/g, '');
      if (/^import\s+.+\s+from\s+['"]/m.test(mdNoFences)) {
        errors.push(`${relMd} leaked raw MDX import statement`);
      }
      if (/<(?:div|table|thead|tbody|tr|th|td|aside|figure|svg|script|style|button|span)\b/i.test(mdNoFences)) {
        errors.push(`${relMd} leaked raw HTML block/chrome tag outside fenced code`);
      }
      if (/<!--/.test(mdNoCode)) {
        errors.push(`${relMd} leaked unescaped HTML comment ("<!--") outside code spans/fences`);
      }
      if (/^[ \t]*(?:HIDE|收起|INDEX|目录)[ \t]*$/m.test(mdNoFences)) {
        errors.push(`${relMd} leaked standalone sidebar button label outside fenced code`);
      }

      tableCountTotal += validateGfmTables(mdNoFences, relMd, errors);

      const subroute = route.startsWith('/zh-cn/') ? `/${route.slice('/zh-cn/'.length)}` : route;
      for (const required of EXPECTED_SUBROUTE_SNIPPETS[subroute] || []) {
        if (!md.includes(required)) {
          errors.push(`${relMd} missing expected expanded snippet "${required}"`);
        }
      }

      if (route === '/bot-playbook/' || route === '/zh-cn/bot-playbook/') {
        const expectedOrderSummary = route === '/zh-cn/bot-playbook/' ? '模式 A、B、C、D、E' : 'Patterns A, B, C, D, E';
        if (!md.includes(expectedOrderSummary)) {
          errors.push(`${relMd} missing sequential pattern summary "${expectedOrderSummary}"`);
        }
        if (STALE_BOT_PATTERN_ORDER_RE.test(md)) {
          errors.push(`${relMd} contains stale C, B, A, D, E pattern order sequence`);
        }
      }

      scanTextForPublicSafety(md, relMd, GENERATED_OUTPUT_PRIVACY_RULES, errors);
    }

    // Verify rendered HTML Copy Markdown + RAW controls
    const htmlFile = routeToHtmlFile.get(route);
    const html = stripScriptAndStyle(fs.readFileSync(htmlFile, 'utf8'));
    const isZh = route.startsWith('/zh-cn/');
    const expectedCopyLabel = isZh ? '复制 MD' : 'COPY MD';
    const expectedRawLabel = isZh ? '原文 ↗' : 'RAW ↗';
    const expectedCopyAria = isZh ? '复制 MD — 复制本页 Markdown' : 'COPY MD — copy page as Markdown';
    const expectedRawAria = isZh ? '原文 — 查看本页原始 Markdown 文件' : 'RAW — open raw Markdown file';
    const expectedMdHref = `${BASE_PREFIX}${route}index.md`;
    const expectedQuotaSidebarHref = isZh
      ? `${BASE_PREFIX}/zh-cn/quota-broker/`
      : `${BASE_PREFIX}/quota-broker/`;
    const expectedPlaybookSidebarHref = isZh
      ? `${BASE_PREFIX}/zh-cn/bot-playbook/`
      : `${BASE_PREFIX}/bot-playbook/`;

    if (!html.includes(`href="${expectedQuotaSidebarHref}"`)) {
      errors.push(`Doc page ${route} HTML missing Quota Broker sidebar link href="${expectedQuotaSidebarHref}"`);
    }
    if (!html.includes(`href="${expectedPlaybookSidebarHref}"`)) {
      errors.push(`Doc page ${route} HTML missing Bot Playbook sidebar link href="${expectedPlaybookSidebarHref}"`);
    }

    if (!html.includes('data-vm-md-actions')) {
      errors.push(`Doc page ${route} HTML missing [data-vm-md-actions]`);
    }
    if (!html.includes(`data-md-url="${expectedMdHref}"`)) {
      errors.push(`Doc page ${route} HTML missing data-md-url="${expectedMdHref}"`);
    }
    if (!html.includes('data-vm-md-copy') || !html.includes(expectedCopyLabel)) {
      errors.push(`Doc page ${route} HTML missing Copy Markdown button "${expectedCopyLabel}"`);
    }
    if (!html.includes(`aria-label="${expectedCopyAria}"`)) {
      errors.push(`Doc page ${route} HTML missing WCAG Copy Markdown aria-label "${expectedCopyAria}"`);
    }
    if (!html.includes('data-vm-md-raw') || !html.includes(`href="${expectedMdHref}"`) || !html.includes(expectedRawLabel)) {
      errors.push(`Doc page ${route} HTML missing raw link "${expectedRawLabel}" -> "${expectedMdHref}"`);
    }
    if (!html.includes(`aria-label="${expectedRawAria}"`)) {
      errors.push(`Doc page ${route} HTML missing WCAG raw link aria-label "${expectedRawAria}"`);
    }
    if (!/aria-live\s*=\s*["']polite["']/i.test(html)) {
      errors.push(`Doc page ${route} HTML missing aria-live="polite" status region`);
    }
    const target = resolveDistTarget(expectedMdHref);
    if (!target || target.error) {
      errors.push(`Doc page ${route} raw link target missing on disk: ${expectedMdHref}`);
    }
  }

  // Ensure landing and 404 pages never render Copy Markdown controls
  for (const nonDocRoute of NON_DOC_ROUTES) {
    const htmlFile = routeToHtmlFile.get(nonDocRoute);
    if (!htmlFile) continue;
    const html = stripScriptAndStyle(fs.readFileSync(htmlFile, 'utf8'));
    for (const forbiddenMarkup of [
      'data-vm-md-actions',
      'data-vm-md-copy',
      'data-vm-md-raw',
      'vm-md-copy-btn',
      'vm-md-raw-link',
      'COPY MD',
      '复制 MD',
      'RAW ↗',
      '原文 ↗',
    ]) {
      if (html.includes(forbiddenMarkup)) {
        errors.push(`Non-doc page ${nonDocRoute} must NOT render Copy Markdown markup (${forbiddenMarkup})`);
      }
    }
  }

  // Verify root llms.txt
  const llmsPath = path.join(DIST_DIR, 'llms.txt');
  const expectedPrefix = `${SITE_URL}${BASE_PREFIX}/`;
  let llmsLinkCount = 0;

  if (!fs.existsSync(llmsPath)) {
    errors.push(`Missing root llms.txt at ${llmsPath}`);
  } else {
    const llmsText = fs.readFileSync(llmsPath, 'utf8');
    if (!llmsText.startsWith('# ORCA DEVCONTAINER')) {
      errors.push('dist/llms.txt must start with "# ORCA DEVCONTAINER"');
    }
    if (!llmsText.includes('\n> ') || !llmsText.includes('## Documentation (English)') || !llmsText.includes('## 文档 (简体中文)')) {
      errors.push('dist/llms.txt missing summary blockquote or bilingual Documentation sections');
    }

    const referencedRoutes = new Map();
    const llmsLines = llmsText.split(/\r?\n/);
    for (let idx = 0; idx < llmsLines.length; idx++) {
      const lineNum = idx + 1;
      const line = llmsLines[idx];
      if (!line.startsWith('- [')) continue;
      const m = line.match(/^- \[([^\]]+)\]\(([^)]+)\):\s+(.+)$/);
      if (!m) {
        errors.push(`dist/llms.txt line ${lineNum} has a malformed Markdown list entry`);
        continue;
      }
      const urlStr = m[2].trim();
      llmsLinkCount++;

      if (!urlStr.startsWith(expectedPrefix) || !urlStr.endsWith('/index.md')) {
        errors.push(
          `dist/llms.txt line ${lineNum} URL does not honor SITE_URL/BASE_PATH (${expectedPrefix}.../index.md)`,
        );
        continue;
      }
      if (urlStr.replace(/^https?:\/\//, '').includes('//')) {
        errors.push(`dist/llms.txt line ${lineNum} URL contains a double slash`);
      }

      let parsedUrl;
      try {
        parsedUrl = new URL(urlStr);
      } catch {
        errors.push(`dist/llms.txt line ${lineNum} contains an invalid URL`);
        continue;
      }

      const target = resolveDistTarget(parsedUrl.pathname);
      if (!target || target.error) {
        errors.push(`dist/llms.txt line ${lineNum} references a missing target on disk`);
      }

      const relToPrefix = urlStr.slice(`${SITE_URL}${BASE_PREFIX}`.length);
      const route = relToPrefix.replace(/index\.md$/, '');
      if (!referencedRoutes.has(route)) {
        referencedRoutes.set(route, lineNum);
      }
    }

    for (const docRoute of docRoutes) {
      if (!referencedRoutes.has(docRoute)) {
        errors.push(`dist/llms.txt missing doc route: ${docRoute}`);
      }
    }
    for (const [refRoute, lineNum] of referencedRoutes) {
      if (!docRoutes.includes(refRoute)) {
        errors.push(`dist/llms.txt line ${lineNum} references an unexpected non-doc route`);
      }
    }

    if (/\bv8\.3\b/i.test(llmsText)) {
      errors.push('dist/llms.txt contains stale v8.3 reference');
    }

    scanTextForPublicSafety(llmsText, 'dist/llms.txt', GENERATED_OUTPUT_PRIVACY_RULES, errors);
  }

  if (errors.length > 0) {
    throw new Error(`Markdown & llms.txt verification failed (${errors.length} issue(s)):\n- ${errors.join('\n- ')}`);
  }

  return {
    docCount: docRoutes.length,
    tableCountTotal,
    llmsLinkCount,
  };
}

function checkPrivacyRedaction() {
  const syntheticFixtures = [
    {
      name: 'tailnet domain',
      value: ['synthetic-node', 'ts', 'net'].join('.'),
      marker: 'synthetic-node',
    },
    {
      name: 'private repo identifier',
      value: ['lance-r17', 'knowledge'].join('/'),
      marker: 'lance-r17',
    },
    {
      name: 'pairing URL',
      value: ['orca:', '//', 'pair', '?token=synthetic123'].join(''),
      marker: 'synthetic123',
    },
    {
      name: 'CGNAT IP',
      value: ['100', '64', '12', '34'].join('.'),
      marker: '100.64',
    },
    {
      name: 'RFC1918 IP',
      value: ['10', '24', '36', '48'].join('.'),
      marker: '10.24',
    },
    {
      name: 'personal email',
      value: ['synthetic-user', 'personal-mail.invalid'].join('@'),
      marker: 'personal-mail.invalid',
    },
    {
      name: 'auth token',
      value: ['ghp', '_SyntheticTestToken123456'].join(''),
      marker: 'SyntheticTestToken123456',
    },
    {
      name: 'Google API key',
      value: ['AIza', 'SyntheticTestKey1234567890'].join(''),
      marker: 'SyntheticTestKey1234567890',
    },
    {
      name: 'private key header',
      value: ['-----BEGIN ', 'RSA PRIVATE KEY', '-----'].join(''),
      marker: 'RSA PRIVATE KEY',
    },
  ];

  for (const fixture of syntheticFixtures) {
    const violations = [];
    scanTextForPublicSafety(
      `prefix ${fixture.value} suffix`,
      'synthetic/fixture.md',
      GENERATED_OUTPUT_PRIVACY_RULES,
      violations,
    );
    if (violations.length === 0) {
      throw new Error(`Privacy redaction regression test failed: ${fixture.name} did not trigger`);
    }
    const combined = violations.join('\n');
    if (combined.includes(fixture.value) || combined.includes(fixture.marker)) {
      throw new Error(
        `Privacy redaction regression test failed: violation leaked synthetic ${fixture.name}`,
      );
    }
  }

  const combinedPayload = syntheticFixtures.map((f) => f.value).join('\n');
  const combinedViolations = [];
  scanTextForPublicSafety(
    combinedPayload,
    'synthetic/combined.md',
    GENERATED_OUTPUT_PRIVACY_RULES,
    combinedViolations,
  );
  if (combinedViolations.length < syntheticFixtures.length) {
    throw new Error(
      `Privacy redaction regression test failed: expected >= ${syntheticFixtures.length} violations, got ${combinedViolations.length}`,
    );
  }
  const thrownLikeMessage = `Public-safety check failed:\n- ${combinedViolations.join('\n- ')}`;
  for (const fixture of syntheticFixtures) {
    if (thrownLikeMessage.includes(fixture.value) || thrownLikeMessage.includes(fixture.marker)) {
      throw new Error(
        `Privacy redaction regression test failed: combined diagnostic leaked synthetic ${fixture.name}`,
      );
    }
  }

  // Also ensure validateGfmTables redacts raw malformed row lines
  const badTableErrors = [];
  const tableMarker = ['RAW', 'SEP', 'SECRET', 'MARKER'].join('_');
  validateGfmTables(`| Col A | Col B |\n| ${tableMarker} | invalid |`, 'synthetic/table.md', badTableErrors);
  if (badTableErrors.length === 0) {
    throw new Error('Table diagnostic test failed: invalid separator row was not flagged');
  }
  if (badTableErrors.join('\n').includes(tableMarker)) {
    throw new Error('Table diagnostic test failed: invalid separator error echoed raw row text');
  }

  return syntheticFixtures.length;
}

function checkMarkdownPreservation() {
  const fixtureHtml = `<!doctype html>
<html>
  <head><meta name="description" content="Fallback description"></head>
  <body>
    <main>
      <div class="vm-page-header">
        <div class="vm-page-index"><span class="vm-page-meta"><button type="button" class="vm-sidebar-pill vm-sidebar-open-pill" data-vm-sidebar-open><span>INDEX</span></button><span class="vm-page-numeral">01</span><span class="vm-page-code">FIXTURE</span></span></div>
        <h1 class="vm-page-title">Preservation Fixture &amp; Checks</h1>
        <p class="vm-page-subtitle">Subtitle &amp; summary</p>
      </div>
      <div class="sl-markdown-content">
        <div class="vm-sidebar-c-bar"><span class="vm-sidebar-c-label">INDEX // 07</span><button type="button" class="vm-sidebar-pill vm-sidebar-close-pill" data-vm-sidebar-close><span>HIDE</span></button></div>
        <span data-vm-sidebar-close>收起</span>
        <span class="vm-sidebar-open-pill"><span>INDEX</span></span>
        <span data-vm-sidebar-open>目录</span>
        <div class="sl-heading-wrapper level-h2">
          <h2 id="sec">Heading &amp; <code>Anchor</code></h2>
          <a class="sl-anchor-link" href="#sec"><span class="sr-only">Section titled “Heading &amp; Anchor”</span></a>
        </div>
        <aside class="starlight-aside starlight-aside--warning">
          <p class="starlight-aside__title" aria-hidden="true"><svg></svg>Custom Warning</p>
          <div class="starlight-aside__content"><p>Check <a href="../target/">Target</a>.</p></div>
        </aside>
        <div class="expressive-code">
          <figure class="frame not-content">
            <figcaption class="header"><span class="title"></span><span class="sr-only">Terminal window</span></figcaption>
            <pre data-language="text"><code><div class="ec-line"><div class="code">alpha</div></div><div class="ec-line"><div class="code">\n</div></div></code></pre>
            <div class="copy"><button title="Copy to clipboard"></button></div>
          </figure>
        </div>
        <div class="expressive-code">
          <pre data-language="plaintext"><code><div class="ec-line"><div class="code">beta</div></div></code></pre>
        </div>
        <div class="expressive-code">
          <pre data-language="markdown"><code><div class="ec-line"><div class="code">\`\`\`bash</div></div><div class="ec-line"><div class="code">echo hi</div></div><div class="ec-line"><div class="code">\`\`\`</div></div></code></pre>
        </div>
        <pre><code class="language-plaintext">first\n\n</code></pre>
        <table>
          <thead><tr><th>Cmd</th><th>Desc</th></tr></thead>
          <tbody><tr><td><code>a | b</code></td><td>left | right</td></tr></tbody>
        </table>
      </div>
    </main>
  </body>
</html>`;

  const result = convertHtmlToMarkdown(fixtureHtml, {
    pageCanonicalUrl: 'https://example.test/docs/sample/',
  });

  if (!result || !result.markdown) {
    throw new Error('Markdown preservation fixture failed: convertHtmlToMarkdown returned empty output');
  }

  const md = result.markdown;
  const assertions = [
    ['H1 title decoded', md.startsWith('# Preservation Fixture & Checks\n')],
    ['Subtitle blockquote decoded', md.includes('\n> Subtitle & summary\n')],
    ['Heading anchor & sr-only stripped', md.includes('\n## Heading & `Anchor`\n') && !md.includes('Section titled')],
    ['Aside converted to WARNING alert', md.includes('> [!WARNING]\n> **Custom Warning**\n>\n> Check [Target](https://example.test/docs/target/).')],
    ['Expressive Code preserves text label + trailing blank line', md.includes('```text\nalpha\n\n```')],
    ['Expressive Code preserves plaintext info string', md.includes('```plaintext\nbeta\n```')],
    ['Expressive Code expands to 4-backtick fence when content has triple backticks', md.includes('````markdown\n```bash\necho hi\n```\n````')],
    ['Plain pre preserves plaintext label + intentional extra trailing blank line', md.includes('```plaintext\nfirst\n\n```')],
    ['GFM table escapes inner pipes in code and prose', md.includes('| `a \\| b` | left \\| right |')],
    ['Expressive Code UI chrome stripped', !md.includes('Terminal window') && !md.includes('Copy to clipboard')],
    [
      'Sidebar toggle chrome stripped',
      !['INDEX // 07', 'HIDE', '收起', 'INDEX', '目录', 'vm-sidebar-c-bar', 'vm-sidebar-open-pill'].some((tok) =>
        md.includes(tok),
      ),
    ],
  ];

  const failures = assertions.filter(([, ok]) => !ok).map(([name]) => name);
  if (failures.length > 0) {
    throw new Error(`Markdown preservation test failed:\n- ${failures.join('\n- ')}`);
  }

  return assertions.length;
}

function extractAstText(node) {
  if (!node) return '';
  if (node.type === TEXT_NODE) return decodeHtmlEntities(node.value);
  if (node.type !== ELEMENT_NODE) return '';
  return (node.children || []).map(extractAstText).join('');
}

function getAstClassList(node) {
  const cls = node?.attributes?.class || '';
  return String(cls).trim().split(/\s+/).filter(Boolean);
}

function stripJsComments(code) {
  return code.replace(
    /(['"`])(?:\\.|(?!\1)[^\\\r\n])*\1|\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g,
    (match, quote) => (quote ? match : ''),
  );
}

function checkSidebarCollapseChrome() {
  const NON_DOC_ROUTES = new Set(['/', '/zh-cn/', '/404.html', '/zh-cn/404/']);
  const errors = [];
  const allHtmlFiles = walkFiles(DIST_DIR).filter((f) => f.endsWith('.html'));
  const routeToHtmlFile = new Map(allHtmlFiles.map((f) => [distFileToSiteRelRoute(f), f]));
  const docRoutes = [...routeToHtmlFile.keys()].filter((r) => !NON_DOC_ROUTES.has(r)).sort();

  for (const route of docRoutes) {
    const htmlFile = routeToHtmlFile.get(route);
    const rawHtml = fs.readFileSync(htmlFile, 'utf8');
    const headMatch = rawHtml.match(/<head\b[^>]*>[\s\S]*?<\/head>/i);
    const headHtml = headMatch ? headMatch[0] : '';
    const headInlineScripts = [];
    for (const scriptMatch of headHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (/\bsrc\s*=/i.test(scriptMatch[1] || '')) continue;
      headInlineScripts.push(stripJsComments(scriptMatch[2] || ''));
    }
    const hasExecutableRestoreScript = headInlineScripts.some(
      (code) =>
        /localStorage\.getItem\(\s*['"]vm-sidebar-collapsed['"]\s*\)/.test(code) &&
        /hasAttribute\(\s*['"]data-has-sidebar['"]\s*\)/.test(code) &&
        /dataset\.vmSidebarCollapsed\s*=\s*['"]true['"]/.test(code),
    );
    if (!hasExecutableRestoreScript) {
      errors.push(`Doc page ${route} <head> missing executable zero-FOUC vm-sidebar-collapsed inline restore script`);
    }

    const html = stripScriptAndStyle(rawHtml);
    const ast = parseHtml(html);
    const htmlEl = querySelector(ast, 'html');
    if (!htmlEl || !Object.hasOwn(htmlEl.attributes || {}, 'data-has-sidebar')) {
      errors.push(`Doc page ${route} <html> missing data-has-sidebar attribute`);
    }
    const isZh = route.startsWith('/zh-cn/');
    const expectedCloseLabel = isZh ? '收起' : 'HIDE';
    const expectedOpenLabel = isZh ? '目录' : 'INDEX';

    const sidebar = querySelector(ast, '#starlight__sidebar');
    if (!sidebar) {
      errors.push(`Doc page ${route} AST missing #starlight__sidebar`);
    } else {
      const cBar = querySelector(sidebar, '.vm-sidebar-c-bar');
      if (!cBar) {
        errors.push(`Doc page ${route} AST missing .vm-sidebar-c-bar inside #starlight__sidebar`);
      } else {
        const labelEl = querySelector(cBar, '.vm-sidebar-c-label');
        const labelText = labelEl ? extractAstText(labelEl).replace(/\s+/g, ' ').trim() : '';
        if (labelText !== 'INDEX // 07') {
          errors.push(`Doc page ${route} .vm-sidebar-c-label expected "INDEX // 07", got "${labelText}"`);
        }

        const closeBtn = querySelector(cBar, 'button[data-vm-sidebar-close]');
        if (!closeBtn) {
          errors.push(`Doc page ${route} AST missing button[data-vm-sidebar-close] inside .vm-sidebar-c-bar`);
        } else {
          const attrs = closeBtn.attributes || {};
          const classes = getAstClassList(closeBtn);
          if (attrs.type !== 'button') {
            errors.push(`Doc page ${route} [data-vm-sidebar-close] expected type="button", got "${attrs.type || ''}"`);
          }
          if (!classes.includes('vm-sidebar-pill') || !classes.includes('vm-sidebar-close-pill')) {
            errors.push(`Doc page ${route} [data-vm-sidebar-close] missing vm-sidebar-pill/vm-sidebar-close-pill classes`);
          }
          if (attrs['aria-expanded'] !== 'true') {
            errors.push(
              `Doc page ${route} [data-vm-sidebar-close] expected aria-expanded="true", got "${attrs['aria-expanded'] || ''}"`,
            );
          }
          if (attrs['aria-controls'] !== 'starlight__sidebar') {
            errors.push(
              `Doc page ${route} [data-vm-sidebar-close] expected aria-controls="starlight__sidebar", got "${attrs['aria-controls'] || ''}"`,
            );
          }
          if (!Object.hasOwn(attrs, 'data-pagefind-ignore')) {
            errors.push(`Doc page ${route} [data-vm-sidebar-close] missing data-pagefind-ignore`);
          }
          const svgEl = querySelector(closeBtn, 'svg');
          const pathEl = svgEl ? querySelector(svgEl, 'path') : null;
          if (
            !svgEl ||
            svgEl.attributes?.viewBox !== '0 0 16 16' ||
            svgEl.attributes?.width !== '11' ||
            svgEl.attributes?.height !== '11' ||
            pathEl?.attributes?.d !== 'M10.5 3.5L6 8l4.5 4.5M4 3.5v9'
          ) {
            errors.push(`Doc page ${route} [data-vm-sidebar-close] SVG does not match expected 11x11 collapse-left glyph`);
          }
          const spanEl = querySelector(closeBtn, 'span');
          const btnText = spanEl ? extractAstText(spanEl).replace(/\s+/g, ' ').trim() : '';
          if (btnText !== expectedCloseLabel) {
            errors.push(
              `Doc page ${route} [data-vm-sidebar-close] label expected "${expectedCloseLabel}", got "${btnText}"`,
            );
          }
        }
      }
    }

    const pageIndex = querySelector(ast, '.vm-page-index');
    if (!pageIndex) {
      errors.push(`Doc page ${route} AST missing .vm-page-index`);
    } else {
      const nestedDivs = querySelectorAll(pageIndex, 'div').filter((node) => node !== pageIndex);
      if (nestedDivs.length > 0) {
        errors.push(`Doc page ${route} .vm-page-index must contain zero nested <div> elements (found ${nestedDivs.length})`);
      }

      const pageMeta = querySelector(pageIndex, '.vm-page-meta');
      if (!pageMeta) {
        errors.push(`Doc page ${route} AST missing .vm-page-meta inside .vm-page-index`);
      } else {
        if (pageMeta.attributes?.['aria-hidden'] === 'true') {
          errors.push(`Doc page ${route} .vm-page-meta must not set aria-hidden="true" around interactive open pill`);
        }

        const openBtn = querySelector(pageMeta, 'button.vm-sidebar-open-pill[data-vm-sidebar-open]');
        if (!openBtn) {
          errors.push(`Doc page ${route} AST missing button.vm-sidebar-open-pill[data-vm-sidebar-open] inside .vm-page-meta`);
        } else {
          const attrs = openBtn.attributes || {};
          const classes = getAstClassList(openBtn);
          if (attrs.type !== 'button') {
            errors.push(`Doc page ${route} [data-vm-sidebar-open] expected type="button", got "${attrs.type || ''}"`);
          }
          if (!classes.includes('vm-sidebar-pill') || !classes.includes('vm-sidebar-open-pill')) {
            errors.push(`Doc page ${route} [data-vm-sidebar-open] missing vm-sidebar-pill/vm-sidebar-open-pill classes`);
          }
          if (attrs['aria-expanded'] !== 'false') {
            errors.push(
              `Doc page ${route} [data-vm-sidebar-open] expected aria-expanded="false", got "${attrs['aria-expanded'] || ''}"`,
            );
          }
          if (attrs['aria-controls'] !== 'starlight__sidebar') {
            errors.push(
              `Doc page ${route} [data-vm-sidebar-open] expected aria-controls="starlight__sidebar", got "${attrs['aria-controls'] || ''}"`,
            );
          }
          if (!Object.hasOwn(attrs, 'data-pagefind-ignore')) {
            errors.push(`Doc page ${route} [data-vm-sidebar-open] missing data-pagefind-ignore`);
          }
          const svgEl = querySelector(openBtn, 'svg');
          const rectEl = svgEl ? querySelector(svgEl, 'rect') : null;
          const lineEl = svgEl ? querySelector(svgEl, 'line') : null;
          if (
            !svgEl ||
            svgEl.attributes?.viewBox !== '0 0 16 16' ||
            svgEl.attributes?.width !== '11' ||
            svgEl.attributes?.height !== '11' ||
            !rectEl ||
            !lineEl
          ) {
            errors.push(`Doc page ${route} [data-vm-sidebar-open] SVG does not match expected 11x11 PanelLeft glyph`);
          }
          const spanEl = querySelector(openBtn, 'span');
          const btnText = spanEl ? extractAstText(spanEl).replace(/\s+/g, ' ').trim() : '';
          if (btnText !== expectedOpenLabel) {
            errors.push(
              `Doc page ${route} [data-vm-sidebar-open] label expected "${expectedOpenLabel}", got "${btnText}"`,
            );
          }
        }

        const numeralEl = querySelector(pageMeta, '.vm-page-numeral');
        if (!numeralEl) {
          errors.push(`Doc page ${route} AST missing .vm-page-numeral inside .vm-page-meta`);
        } else if (openBtn) {
          const elemChildren = (pageMeta.children || []).filter((c) => c.type === ELEMENT_NODE);
          const openIdx = elemChildren.indexOf(openBtn);
          const numeralIdx = elemChildren.indexOf(numeralEl);
          if (openIdx === -1 || numeralIdx === -1 || openIdx + 1 !== numeralIdx) {
            errors.push(
              `Doc page ${route} [data-vm-sidebar-open] must be the immediate previous element sibling of .vm-page-numeral inside .vm-page-meta`,
            );
          }
        }
      }
    }
  }

  let nonDocChecked = 0;
  for (const nonDocRoute of NON_DOC_ROUTES) {
    const htmlFile = routeToHtmlFile.get(nonDocRoute);
    if (!htmlFile) continue;
    nonDocChecked++;
    const html = stripScriptAndStyle(fs.readFileSync(htmlFile, 'utf8'));
    const ast = parseHtml(html);
    const htmlEl = querySelector(ast, 'html');
    if (htmlEl && Object.hasOwn(htmlEl.attributes || {}, 'data-has-sidebar')) {
      errors.push(`Non-doc page ${nonDocRoute} <html> must NOT carry data-has-sidebar attribute`);
    }
    const leaked = querySelectorAll(
      ast,
      '.vm-sidebar-c-bar, .vm-sidebar-open-pill, [data-vm-sidebar-close], [data-vm-sidebar-open]',
    );
    if (leaked.length > 0) {
      errors.push(`Non-doc page ${nonDocRoute} AST must NOT contain sidebar collapse controls (found ${leaked.length})`);
    }
    for (const forbidden of ['vm-sidebar-c-bar', 'vm-sidebar-open-pill', 'data-vm-sidebar-close', 'data-vm-sidebar-open']) {
      if (html.includes(forbidden)) {
        errors.push(`Non-doc page ${nonDocRoute} HTML must NOT render ${forbidden}`);
      }
    }
  }

  if (errors.length > 0) {
    throw new Error(`Sidebar collapse chrome verification failed (${errors.length} issue(s)):\n- ${errors.join('\n- ')}`);
  }

  return { docChecked: docRoutes.length, nonDocChecked };
}

if (!NO_BUILD) {
  console.log(`==> Running Astro build (SITE_URL=${SITE_URL}, BASE_PATH=${BASE_PATH})`);
  runBuild();
}

const distStats = checkDist();
console.log(
  `==> Dist check passed: ${distStats.routesCount} routes, ${distStats.htmlCount} HTML pages, ${distStats.cssCount} CSS assets (BASE_PATH=${BASE_PATH})`,
);

const sidebarStats = checkSidebarCollapseChrome();
console.log(
  `==> Design C sidebar collapse check passed (${sidebarStats.docChecked} doc routes verified, ${sidebarStats.nonDocChecked} non-doc routes clean, BASE_PATH=${BASE_PATH})`,
);

const brandLayerCount = checkBrandMarkAndFavicon();
console.log(
  `==> Brand mark & static favicon check passed (${brandLayerCount} MONOLITH_PILLARS layers, BASE_PATH=${BASE_PATH})`,
);

checkShellSafeSourceSpecs();
console.log('==> Shell-safe placeholder check passed');

const exportedCount = checkArchitectureExportsConsumed();
console.log(`==> Single-source-of-truth export check passed (${exportedCount} exports consumed)`);

checkAntiAiSlop();
console.log('==> Anti-AI-Slop CSS & layout check passed');

const scannedFiles = checkPublicSafety();
console.log(`==> Public-safety check passed (${scannedFiles} files scanned, 0 leaks)`);

const privacyCases = checkPrivacyRedaction();
console.log(`==> Privacy diagnostic redaction check passed (${privacyCases} synthetic cases, 0 secret echoes)`);

const preservationCases = checkMarkdownPreservation();
console.log(`==> Markdown preservation check passed (${preservationCases} fixture assertions)`);

const mdStats = checkMarkdownAndLlms();
console.log(
  `==> Markdown & llms.txt check passed (${mdStats.docCount} index.md pages, ${mdStats.tableCountTotal} GFM tables, ${mdStats.llmsLinkCount} llms.txt links, BASE_PATH=${BASE_PATH})`,
);
