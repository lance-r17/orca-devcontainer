import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SITE_DIR = path.resolve(SCRIPT_DIR, '..');
const REPO_ROOT = path.resolve(SITE_DIR, '..');
const DIST_DIR = path.join(SITE_DIR, 'dist');

const EXPECTED_SUBROUTES = [
  '/',
  '/quickstart/',
  '/architecture/',
  '/proj-cli/',
  '/kb-vault/',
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

function checkDist() {
  if (!fs.existsSync(DIST_DIR)) {
    throw new Error(`Missing build output directory: ${DIST_DIR}`);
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
    if (route === '/404.html' || route === '/404/') continue;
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

  // Crawl links, assets, anchors, and language switcher parity across every HTML file
  for (const htmlFile of htmlFiles) {
    const route = distFileToSiteRelRoute(htmlFile);
    if (route === '/404.html' || route === '/404/') continue;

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
      const isZh = route === '/zh-cn/' || route.startsWith('/zh-cn/');
      const sub = isZh ? (route === '/zh-cn/' ? '/' : `/${route.slice('/zh-cn/'.length)}`) : route;
      const expectedEn = `${BASE_PREFIX}${sub}`;
      const expectedZh = `${BASE_PREFIX}${sub === '/' ? '/zh-cn/' : `/zh-cn${sub}`}`;
      if (enLink !== expectedEn) {
        errors.push(`Invalid EN switcher link on ${route}: got "${enLink}", expected "${expectedEn}"`);
      }
      if (zhLink !== expectedZh) {
        errors.push(`Invalid zh-cn switcher link on ${route}: got "${zhLink}", expected "${expectedZh}"`);
      }
    }

    // Prevent duplicated leading section numerals in page headers or hero kickers (e.g. "02 02 // ...")
    for (const blockMatch of html.matchAll(/<div\b[^>]*class="[^"]*\b(?:vm-page-index|vm-kicker-line)\b[^"]*"[^>]*>[\s\S]*?<\/div>/gi)) {
      const text = blockMatch[0].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (/^(\d{2})\s+\1\b/.test(text)) {
        errors.push(`Duplicated leading numeral in header/kicker on ${route}: "${text}"`);
      }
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

function checkPublicSafety() {
  const scanTargets = [
    ...walkFiles(SITE_DIR, new Set(['node_modules', 'dist', '.astro', 'package-lock.json'])),
    ...walkFiles(path.join(REPO_ROOT, 'docs')),
    path.join(REPO_ROOT, '.github', 'workflows', 'pages.yml'),
    path.join(REPO_ROOT, 'README.md'),
  ].filter((f) => fs.existsSync(f) && fs.statSync(f).isFile());

  const forbidden = [
    {
      label: 'Real *.ts.net tailnet domain',
      test: (text) => {
        const matches = text.match(/[a-z0-9.<>*-]+\.ts\.net\b/gi) || [];
        return matches.filter(
          (m) =>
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
  ];

  const violations = [];

  for (const file of scanTargets) {
    const rel = toPosix(path.relative(REPO_ROOT, file));
    const text = fs.readFileSync(file, 'utf8');
    for (const rule of forbidden) {
      if (rule.test) {
        const hits = rule.test(text);
        if (hits.length > 0) {
          violations.push(`${rel}: ${rule.label} (${hits.join(', ')})`);
        }
      } else if (rule.re && rule.re.test(text)) {
        violations.push(`${rel}: ${rule.label}`);
      }
    }
  }

  if (violations.length > 0) {
    throw new Error(`Public-safety check failed:\n- ${violations.join('\n- ')}`);
  }

  return scanTargets.length;
}

if (!NO_BUILD) {
  console.log(`==> Running Astro build (SITE_URL=${SITE_URL}, BASE_PATH=${BASE_PATH})`);
  runBuild();
}

const distStats = checkDist();
console.log(
  `==> Dist check passed: ${distStats.routesCount} routes, ${distStats.htmlCount} HTML pages, ${distStats.cssCount} CSS assets (BASE_PATH=${BASE_PATH})`,
);

checkAntiAiSlop();
console.log('==> Anti-AI-Slop CSS & layout check passed');

const scannedFiles = checkPublicSafety();
console.log(`==> Public-safety check passed (${scannedFiles} files scanned, 0 leaks)`);
