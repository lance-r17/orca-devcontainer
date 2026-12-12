import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ELEMENT_NODE, TEXT_NODE, parse } from 'ultrahtml';
import { querySelector, querySelectorAll } from 'ultrahtml/selector';

const DEFAULT_SITE_URL = 'https://lance-r17.github.io';

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  rarr: '→',
  larr: '←',
  harr: '↔',
  middot: '·',
  bull: '•',
  copy: '©',
  reg: '®',
  trade: '™',
  times: '×',
  divide: '÷',
  plusmn: '±',
  deg: '°',
  sect: '§',
  laquo: '«',
  raquo: '»',
};

const SKIP_TAGS = new Set([
  'script',
  'style',
  'link',
  'svg',
  'template',
  'noscript',
  'button',
  'input',
  'nav',
  'footer',
  'iframe',
]);

const SKIP_CLASSES = new Set([
  'sr-only',
  'sl-anchor-link',
  'vm-page-index',
  'vm-sidebar-c-bar',
  'vm-sidebar-open-pill',
  'vm-sidebar-close-pill',
  'copy',
  'pagination-links',
  'right-sidebar-container',
]);

const SKIP_ATTRS = ['data-vm-sidebar-close', 'data-vm-sidebar-open'];

const ASIDE_TYPE_MAP = {
  'starlight-aside--note': 'NOTE',
  'starlight-aside--tip': 'TIP',
  'starlight-aside--caution': 'CAUTION',
  'starlight-aside--warning': 'WARNING',
  'starlight-aside--important': 'IMPORTANT',
  'starlight-aside--danger': 'CAUTION',
};

const DEFAULT_ASIDE_TITLES = new Set([
  'note',
  'tip',
  'caution',
  'warning',
  'important',
  'danger',
  '注意',
  '提示',
  '警告',
  '危险',
  '重要',
]);

const EXCLUDED_REL_HTML = new Set([
  'index.html',
  'zh-cn/index.html',
  '404.html',
  'zh-cn/404/index.html',
]);

/**
 * Normalize a BASE_PATH value into '/' or '/subpath' without trailing slashes.
 */
export function normalizeBasePath(raw) {
  if (raw === undefined) return '/orca-devcontainer';
  const trimmed = String(raw).trim();
  if (!trimmed || trimmed === '/') return '/';
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.replace(/\/+$/, '');
}

/**
 * Join SITE_URL, BASE_PATH, and a site-relative path cleanly without double slashes.
 */
export function joinCanonicalUrl(siteUrl, basePath, relPath) {
  const cleanSite = String(siteUrl || DEFAULT_SITE_URL).replace(/\/+$/, '');
  const normalizedBase = normalizeBasePath(basePath);
  const basePrefix = normalizedBase === '/' ? '' : normalizedBase;
  const cleanRel = relPath.startsWith('/') ? relPath : `/${relPath}`;
  return `${cleanSite}${basePrefix}${cleanRel}`;
}

/**
 * Decode standard named and numeric HTML entities in a single pass.
 */
export function decodeHtmlEntities(input) {
  if (!input || !input.includes('&')) return input || '';
  return input.replace(/&(?:#(\d+)|#x([0-9a-fA-F]+)|([a-zA-Z][a-zA-Z0-9]+));/g, (full, dec, hex, named) => {
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (named && Object.hasOwn(NAMED_ENTITIES, named)) {
      return NAMED_ENTITIES[named];
    }
    return full;
  });
}

function toPosix(filePath) {
  return filePath.split(path.sep).join('/');
}

function walkHtmlFiles(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkHtmlFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.html')) {
      results.push(full);
    }
  }
  return results;
}

function getClassList(node) {
  const cls = node?.attributes?.class;
  if (!cls) return [];
  return String(cls).trim().split(/\s+/).filter(Boolean);
}

function hasClass(node, className) {
  return getClassList(node).includes(className);
}

function shouldSkipNode(node) {
  if (!node || node.type !== ELEMENT_NODE) return false;
  if (SKIP_TAGS.has(node.name)) return true;
  if (node.attributes && SKIP_ATTRS.some((attr) => Object.hasOwn(node.attributes, attr))) return true;
  return getClassList(node).some((c) => SKIP_CLASSES.has(c));
}

function collectRawText(node) {
  if (!node) return '';
  if (node.type === TEXT_NODE) {
    return decodeHtmlEntities(node.value);
  }
  if (node.type !== ELEMENT_NODE || shouldSkipNode(node)) return '';
  if (node.name === 'br') return '\n';
  return (node.children || []).map(collectRawText).join('');
}

function collapseWhitespace(text) {
  return text.replace(/[ \t\r\n]+/g, ' ').trim();
}

function resolveLinkHref(rawHref, pageCanonicalUrl) {
  const href = decodeHtmlEntities(rawHref).trim();
  if (!href) return '';
  if (href.startsWith('#')) return href;
  if (/^(?:https?:|mailto:|tel:)/i.test(href)) return href;
  try {
    return new URL(href, pageCanonicalUrl).href;
  } catch {
    return href;
  }
}

function formatInlineCode(raw) {
  const normalized = raw.replace(/\r?\n+/g, ' ');
  if (!normalized) return '';
  const runs = [...normalized.matchAll(/`+/g)].map((m) => m[0].length);
  const fenceLen = Math.max(1, ...runs.map((n) => n + 1));
  const fence = '`'.repeat(fenceLen);
  const needsPad = normalized.startsWith('`') || normalized.endsWith('`');
  return needsPad ? `${fence} ${normalized} ${fence}` : `${fence}${normalized}${fence}`;
}

function wrapInlineMarker(inner, marker) {
  if (!inner) return '';
  const leading = inner.match(/^\s+/)?.[0] || '';
  const trailing = inner.match(/\s+$/)?.[0] || '';
  const core = inner.trim();
  if (!core) return leading || trailing ? ' ' : '';
  return `${leading}${marker}${core}${marker}${trailing}`;
}

function renderInlineNodes(nodes, ctx) {
  const raw = (nodes || []).map((n) => renderInlineNode(n, ctx)).join('');
  return raw.replace(/ {2,}/g, ' ');
}

function renderInlineNode(node, ctx) {
  if (!node) return '';
  if (node.type === TEXT_NODE) {
    return decodeHtmlEntities(node.value).replace(/[ \t\r\n]+/g, ' ');
  }
  if (node.type !== ELEMENT_NODE || shouldSkipNode(node)) return '';

  switch (node.name) {
    case 'br':
      return '\n';
    case 'code':
    case 'kbd':
    case 'samp':
    case 'var':
      return formatInlineCode(collectRawText(node));
    case 'strong':
    case 'b':
      return wrapInlineMarker(renderInlineNodes(node.children, ctx), '**');
    case 'em':
    case 'i':
      return wrapInlineMarker(renderInlineNodes(node.children, ctx), '*');
    case 'del':
    case 's':
      return wrapInlineMarker(renderInlineNodes(node.children, ctx), '~~');
    case 'a': {
      const text = collapseWhitespace(renderInlineNodes(node.children, ctx));
      if (!text) return '';
      const resolved = resolveLinkHref(node.attributes?.href || '', ctx.pageCanonicalUrl);
      if (!resolved) return text;
      const escapedLabel = text.replace(/([[\]])/g, '\\$1');
      return `[${escapedLabel}](${resolved})`;
    }
    case 'img': {
      const alt = decodeHtmlEntities(node.attributes?.alt || '').trim();
      const src = resolveLinkHref(node.attributes?.src || '', ctx.pageCanonicalUrl);
      if (!src) return alt;
      return `![${alt.replace(/([[\]])/g, '\\$1')}](${src})`;
    }
    default:
      return renderInlineNodes(node.children, ctx);
  }
}

function formatFencedCode(code, language = '', { stripSingleTrailingNewline = false } = {}) {
  let cleanCode = code.replace(/\r\n/g, '\n');
  if (stripSingleTrailingNewline && cleanCode.endsWith('\n')) {
    cleanCode = cleanCode.slice(0, -1);
  }
  const backtickRuns = [...cleanCode.matchAll(/`+/g)].map((m) => m[0].length);
  const fenceLen = Math.max(3, ...backtickRuns.map((n) => n + 1));
  const fence = '`'.repeat(fenceLen);
  const lang = String(language || '').trim();
  return `${fence}${lang}\n${cleanCode}\n${fence}`;
}

function renderExpressiveCode(node) {
  const pre = querySelector(node, 'pre') || node;
  const lang = decodeHtmlEntities(pre.attributes?.['data-language'] || '').trim();
  const ecLines = querySelectorAll(pre, '.ec-line');

  if (ecLines.length > 0) {
    const lines = ecLines.map((lineNode) => {
      const codeEl = querySelector(lineNode, '.code') || lineNode;
      return collectRawText(codeEl).replace(/[\r\n]+/g, '');
    });
    return formatFencedCode(lines.join('\n'), lang, { stripSingleTrailingNewline: false });
  }

  const codeEl = querySelector(pre, 'code') || pre;
  return formatFencedCode(collectRawText(codeEl), lang, { stripSingleTrailingNewline: true });
}

function renderPlainPre(node) {
  const codeEl = querySelector(node, 'code');
  const classAttr = `${node.attributes?.class || ''} ${codeEl?.attributes?.class || ''}`;
  const langMatch = classAttr.match(/\blanguage-([A-Za-z0-9_+-]+)\b/);
  const lang = decodeHtmlEntities(node.attributes?.['data-language'] || langMatch?.[1] || '').trim();
  return formatFencedCode(collectRawText(codeEl || node), lang, { stripSingleTrailingNewline: true });
}

function renderTable(node, ctx) {
  const thead = querySelector(node, 'thead');
  const tbody = querySelector(node, 'tbody');

  let headerRow = thead ? querySelector(thead, 'tr') : null;
  let bodyRowNodes = tbody ? querySelectorAll(tbody, 'tr') : [];

  if (!headerRow && bodyRowNodes.length === 0) {
    const allRows = querySelectorAll(node, 'tr');
    if (allRows.length === 0) return '';
    const firstCells = querySelectorAll(allRows[0], 'th, td');
    const allTh = firstCells.length > 0 && firstCells.every((c) => c.name === 'th');
    if (allTh) {
      headerRow = allRows[0];
      bodyRowNodes = allRows.slice(1);
    } else {
      bodyRowNodes = allRows;
    }
  }

  const formatRowCells = (tr) => {
    const cells = (tr.children || []).filter((c) => c.type === ELEMENT_NODE && (c.name === 'th' || c.name === 'td'));
    return cells.map((cell) => {
      const text = collapseWhitespace(renderInlineNodes(cell.children, ctx));
      return text.replace(/(?<!\\)\|/g, '\\|');
    });
  };

  const headerCells = headerRow ? formatRowCells(headerRow) : [];
  const bodyRows = bodyRowNodes.map(formatRowCells).filter((r) => r.length > 0);

  if (headerCells.length === 0 && bodyRows.length === 0) return '';

  const colCount = Math.max(headerCells.length, ...bodyRows.map((r) => r.length), 1);
  const padRow = (cells) => {
    const out = cells.slice(0, colCount);
    while (out.length < colCount) out.push('');
    return `| ${out.join(' | ')} |`;
  };

  const resolvedHeader = headerCells.length > 0 ? headerCells : Array(colCount).fill('');
  const separator = Array(colCount).fill('---');

  return [padRow(resolvedHeader), padRow(separator), ...bodyRows.map(padRow)].join('\n');
}

function renderAside(node, ctx) {
  const classes = getClassList(node);
  let alertType = 'NOTE';
  for (const cls of classes) {
    if (Object.hasOwn(ASIDE_TYPE_MAP, cls)) {
      alertType = ASIDE_TYPE_MAP[cls];
      break;
    }
  }

  const titleEl = querySelector(node, '.starlight-aside__title');
  const titleText = titleEl ? collapseWhitespace(renderInlineNodes(titleEl.children, ctx)) : '';
  const contentEl = querySelector(node, '.starlight-aside__content');
  const bodyNodes = contentEl
    ? contentEl.children || []
    : (node.children || []).filter((c) => c !== titleEl);

  const bodyBlocks = renderBlockNodes(bodyNodes, ctx);
  const lines = [`> [!${alertType}]`];

  if (titleText && !DEFAULT_ASIDE_TITLES.has(titleText.toLowerCase())) {
    lines.push(`> **${titleText}**`);
  }

  if (bodyBlocks.length > 0) {
    lines.push('>');
    const bodyLines = bodyBlocks.join('\n\n').split('\n');
    for (const line of bodyLines) {
      lines.push(line ? `> ${line}` : '>');
    }
  }

  return lines.join('\n');
}

function renderTopologyFigure(node, ctx) {
  const rows = querySelectorAll(node, '.vm-topology-row');
  if (rows.length > 0) {
    return rows
      .map((row, index) => {
        const nameEl = querySelector(row, '.vt-row-name');
        const mountEl = querySelector(row, '.vt-row-mount');
        const descEl = querySelector(row, '.vt-row-desc');
        const name = nameEl ? collapseWhitespace(collectRawText(nameEl)) : '';
        const mount = mountEl ? collapseWhitespace(collectRawText(mountEl)) : '';
        const desc = descEl ? collapseWhitespace(renderInlineNodes(descEl.children, ctx)) : '';
        const label = name ? `\`${name}\`` : '';
        const mountPart = mount ? ` (\`${mount}\`)` : '';
        const descPart = desc ? ` — ${desc}` : '';
        return `${index + 1}. ${label}${mountPart}${descPart}`.trim();
      })
      .filter(Boolean)
      .join('\n');
  }

  const caption = querySelector(node, 'figcaption');
  if (caption) {
    const captionText = collapseWhitespace(renderInlineNodes(caption.children, ctx));
    return captionText;
  }

  return renderBlockNodes(node.children || [], ctx).join('\n\n');
}

function renderList(node, ctx, ordered) {
  const startNum = ordered ? Number.parseInt(node.attributes?.start || '1', 10) || 1 : 1;
  const items = (node.children || []).filter((c) => c.type === ELEMENT_NODE && c.name === 'li');
  const renderedItems = [];

  for (let i = 0; i < items.length; i++) {
    const li = items[i];
    const marker = ordered ? `${startNum + i}. ` : '- ';
    const indent = ' '.repeat(marker.length);
    const hasBlockChildren = (li.children || []).some(
      (c) =>
        c.type === ELEMENT_NODE &&
        ['p', 'ul', 'ol', 'pre', 'blockquote', 'table', 'aside', 'div'].includes(c.name),
    );

    let itemText = '';
    if (hasBlockChildren) {
      itemText = renderBlockNodes(li.children || [], ctx).join('\n\n');
    } else {
      itemText = collapseWhitespace(renderInlineNodes(li.children || [], ctx));
    }

    if (!itemText) continue;
    const lines = itemText.split('\n');
    const formatted = lines.map((line, idx) => {
      if (idx === 0) return `${marker}${line}`;
      return line ? `${indent}${line}` : '';
    });
    renderedItems.push(formatted.join('\n'));
  }

  return renderedItems.join('\n');
}

function renderBlockquote(node, ctx) {
  const blocks = renderBlockNodes(node.children || [], ctx);
  if (blocks.length === 0) return '';
  return blocks
    .join('\n\n')
    .split('\n')
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
}

function renderBlockNode(node, ctx) {
  if (!node) return '';
  if (node.type === TEXT_NODE) {
    const text = collapseWhitespace(decodeHtmlEntities(node.value));
    return text;
  }
  if (node.type !== ELEMENT_NODE || shouldSkipNode(node)) return '';

  if (hasClass(node, 'expressive-code')) {
    return renderExpressiveCode(node);
  }
  if (hasClass(node, 'starlight-aside')) {
    return renderAside(node, ctx);
  }
  if (hasClass(node, 'vm-topology-figure')) {
    return renderTopologyFigure(node, ctx);
  }
  if (hasClass(node, 'vm-bot-explorer')) {
    const summary = decodeHtmlEntities(node.attributes?.['data-md-summary'] || '').trim();
    return summary || '';
  }
  if (hasClass(node, 'sl-heading-wrapper')) {
    return renderBlockNodes(node.children || [], ctx).join('\n\n');
  }

  switch (node.name) {
    case 'h1':
    case 'h2':
    case 'h3':
    case 'h4':
    case 'h5':
    case 'h6': {
      const level = Number(node.name[1]);
      const headingText = collapseWhitespace(renderInlineNodes(node.children || [], ctx));
      return headingText ? `${'#'.repeat(level)} ${headingText}` : '';
    }
    case 'p':
      return collapseWhitespace(renderInlineNodes(node.children || [], ctx));
    case 'pre':
      return renderPlainPre(node);
    case 'table':
      return renderTable(node, ctx);
    case 'ul':
      return renderList(node, ctx, false);
    case 'ol':
      return renderList(node, ctx, true);
    case 'blockquote':
      return renderBlockquote(node, ctx);
    case 'aside':
      return renderAside(node, ctx);
    case 'figure':
      return renderTopologyFigure(node, ctx);
    case 'hr':
      return '---';
    case 'details': {
      const summary = querySelector(node, 'summary');
      const summaryText = summary ? collapseWhitespace(renderInlineNodes(summary.children || [], ctx)) : '';
      const rest = (node.children || []).filter((c) => c !== summary);
      const body = renderBlockNodes(rest, ctx);
      return [summaryText ? `**${summaryText}**` : '', ...body].filter(Boolean).join('\n\n');
    }
    case 'div':
    case 'section':
    case 'article':
    case 'span':
      return renderBlockNodes(node.children || [], ctx).join('\n\n');
    default: {
      const fallback = collapseWhitespace(renderInlineNode(node, ctx));
      return fallback;
    }
  }
}

function renderBlockNodes(nodes, ctx) {
  const blocks = [];
  let inlineBuffer = [];

  const flushInline = () => {
    if (inlineBuffer.length === 0) return;
    const text = collapseWhitespace(renderInlineNodes(inlineBuffer, ctx));
    inlineBuffer = [];
    if (text) blocks.push(text);
  };

  for (const child of nodes || []) {
    if (child.type === TEXT_NODE) {
      inlineBuffer.push(child);
      continue;
    }
    if (child.type !== ELEMENT_NODE || shouldSkipNode(child)) {
      continue;
    }
    const isInline = new Set(['a', 'code', 'strong', 'b', 'em', 'i', 'del', 's', 'kbd', 'samp', 'var', 'br', 'img']).has(
      child.name,
    );
    if (isInline) {
      inlineBuffer.push(child);
      continue;
    }
    flushInline();
    const block = renderBlockNode(child, ctx);
    if (block) blocks.push(block);
  }

  flushInline();
  return blocks;
}

/**
 * Convert a built Starlight documentation page HTML document into clean GitHub Flavored Markdown.
 */
export function convertHtmlToMarkdown(html, { pageCanonicalUrl }) {
  const ast = parse(html);
  const main = querySelector(ast, 'main');
  if (!main) return null;

  const contentRoot = querySelector(main, '.sl-markdown-content');
  const titleEl = querySelector(main, 'h1.vm-page-title') || querySelector(main, 'h1');
  if (!contentRoot || !titleEl) return null;

  const title = collapseWhitespace(renderInlineNodes(titleEl.children || [], { pageCanonicalUrl }));
  if (!title) return null;

  const subtitleEl = querySelector(main, 'p.vm-page-subtitle');
  let description = subtitleEl
    ? collapseWhitespace(renderInlineNodes(subtitleEl.children || [], { pageCanonicalUrl }))
    : '';

  if (!description) {
    const metaDesc = querySelector(ast, 'meta[name="description"]');
    description = collapseWhitespace(decodeHtmlEntities(metaDesc?.attributes?.content || ''));
  }

  const ctx = { pageCanonicalUrl };
  const bodyBlocks = renderBlockNodes(contentRoot.children || [], ctx);

  const sections = [`# ${title}`];
  if (description && description !== title) {
    sections.push(`> ${description}`);
  }
  sections.push(...bodyBlocks);

  const markdown = `${sections.filter(Boolean).join('\n\n')}\n`;
  return {
    title,
    description,
    markdown,
  };
}

function getSubrouteOrderIndex(subroute, routeOrder) {
  const idx = routeOrder.indexOf(subroute);
  return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
}

function compareDocEntries(a, b, routeOrder) {
  const idxA = getSubrouteOrderIndex(a.subroute, routeOrder);
  const idxB = getSubrouteOrderIndex(b.subroute, routeOrder);
  if (idxA !== idxB) return idxA - idxB;
  return a.subroute.localeCompare(b.subroute);
}

/**
 * Format root llms.txt index following the llmstxt.org specification.
 */
export function formatLlmsTxt({ siteTitle, siteDescription, docs, routeOrder = [] }) {
  const enDocs = docs
    .filter((d) => d.locale === 'en')
    .sort((a, b) => compareDocEntries(a, b, routeOrder));
  const zhDocs = docs
    .filter((d) => d.locale === 'zh-cn')
    .sort((a, b) => compareDocEntries(a, b, routeOrder));

  const formatItem = (doc) => {
    const desc = doc.description ? `: ${doc.description}` : '';
    return `- [${doc.title}](${doc.mdUrl})${desc}`;
  };

  const lines = [
    `# ${siteTitle}`,
    '',
    `> ${siteDescription}`,
    '',
    '## Documentation (English)',
    '',
    ...enDocs.map(formatItem),
    '',
    '## 文档 (简体中文)',
    '',
    ...zhDocs.map(formatItem),
    '',
  ];

  return lines.join('\n');
}

/**
 * Astro integration emitting <route>/index.md files and root llms.txt during build.
 */
export default function markdownExportIntegration(options = {}) {
  const {
    siteTitle = 'ORCA DEVCONTAINER',
    siteDescription = '',
    routeOrder = ['/quickstart/', '/architecture/', '/proj-cli/', '/bot-playbook/', '/kb-vault/', '/quota-broker/', '/remote-access/'],
  } = options;

  let resolvedSiteUrl = (process.env.SITE_URL || DEFAULT_SITE_URL).replace(/\/+$/, '');
  let resolvedBasePath = normalizeBasePath(process.env.BASE_PATH);

  return {
    name: 'vm-markdown-export',
    hooks: {
      'astro:config:done': ({ config }) => {
        if (config?.site) {
          resolvedSiteUrl = String(config.site).replace(/\/+$/, '');
        }
        if (config?.base !== undefined) {
          resolvedBasePath = normalizeBasePath(config.base);
        }
      },
      'astro:build:done': ({ dir, logger }) => {
        const distDir = fileURLToPath(dir);
        const htmlFiles = walkHtmlFiles(distDir).sort();
        const docs = [];

        for (const htmlFile of htmlFiles) {
          const rel = toPosix(path.relative(distDir, htmlFile));
          if (EXCLUDED_REL_HTML.has(rel) || !rel.endsWith('/index.html')) {
            continue;
          }

          const html = fs.readFileSync(htmlFile, 'utf8');
          const siteRelRoute = `/${rel.slice(0, -'index.html'.length)}`;
          const pageCanonicalUrl = joinCanonicalUrl(resolvedSiteUrl, resolvedBasePath, siteRelRoute);
          const converted = convertHtmlToMarkdown(html, { pageCanonicalUrl });
          if (!converted) {
            continue;
          }

          const mdFilePath = path.join(path.dirname(htmlFile), 'index.md');
          fs.writeFileSync(mdFilePath, converted.markdown, 'utf8');

          const isZh = siteRelRoute.startsWith('/zh-cn/');
          const subroute = isZh ? `/${siteRelRoute.slice('/zh-cn/'.length)}` : siteRelRoute;
          const mdUrl = joinCanonicalUrl(resolvedSiteUrl, resolvedBasePath, `${siteRelRoute}index.md`);

          docs.push({
            locale: isZh ? 'zh-cn' : 'en',
            subroute,
            route: siteRelRoute,
            title: converted.title,
            description: converted.description,
            mdUrl,
          });
        }

        const llmsContent = formatLlmsTxt({
          siteTitle,
          siteDescription,
          docs,
          routeOrder,
        });
        fs.writeFileSync(path.join(distDir, 'llms.txt'), llmsContent, 'utf8');

        logger.info(`Generated ${docs.length} Markdown endpoint(s) and llms.txt`);
      },
    },
  };
}
