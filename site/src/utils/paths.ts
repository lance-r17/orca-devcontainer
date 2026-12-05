export type SiteLocale = 'en' | 'zh-cn';

/**
 * Normalize import.meta.env.BASE_URL into either '' (for root '/') or '/subpath' without trailing slash.
 */
export function getNormalizedBase(rawBase: string = import.meta.env.BASE_URL): string {
  const trimmed = String(rawBase || '/').trim();
  if (!trimmed || trimmed === '/') {
    return '';
  }
  const withLeading = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  return withLeading.replace(/\/+$/, '');
}

/**
 * Prefix a site-internal route (e.g. '/quickstart/' or '/zh-cn/quickstart/') with the configured BASE_URL.
 */
export function withBase(routePath: string, rawBase: string = import.meta.env.BASE_URL): string {
  const base = getNormalizedBase(rawBase);
  const hashIndex = routePath.indexOf('#');
  const pathPart = hashIndex >= 0 ? routePath.slice(0, hashIndex) : routePath;
  const hashPart = hashIndex >= 0 ? routePath.slice(hashIndex) : '';

  const normalizedPath = pathPart.startsWith('/') ? pathPart : `/${pathPart}`;
  const cleanPath = normalizedPath === '/' ? '/' : normalizedPath.replace(/\/+$/, '/');
  return `${base}${cleanPath}${hashPart}`;
}

/**
 * Prefix a static asset path (e.g. '/favicon.svg') with BASE_URL without adding a trailing slash.
 */
export function withBaseAsset(assetPath: string, rawBase: string = import.meta.env.BASE_URL): string {
  const base = getNormalizedBase(rawBase);
  const cleanAsset = assetPath.startsWith('/') ? assetPath : `/${assetPath}`;
  return `${base}${cleanAsset}`;
}

/**
 * Strip the configured BASE_URL prefix from a request pathname so route matching is base-agnostic.
 */
export function stripBase(pathname: string, rawBase: string = import.meta.env.BASE_URL): string {
  const base = getNormalizedBase(rawBase);
  let rest = pathname || '/';
  if (base && (rest === base || rest.startsWith(`${base}/`))) {
    rest = rest.slice(base.length) || '/';
  }
  if (!rest.startsWith('/')) {
    rest = `/${rest}`;
  }
  return rest;
}

export function getLocaleFromPathname(
  pathname: string,
  rawBase: string = import.meta.env.BASE_URL,
): SiteLocale {
  const rel = stripBase(pathname, rawBase);
  return rel === '/zh-cn' || rel.startsWith('/zh-cn/') ? 'zh-cn' : 'en';
}

/**
 * Preserve the current sub-route and base path when toggling between 'en' and 'zh-cn'.
 */
export function getAlternateLocalePath(
  pathname: string,
  targetLocale: SiteLocale,
  rawBase: string = import.meta.env.BASE_URL,
): string {
  const rel = stripBase(pathname, rawBase);
  let routeWithoutLocale = rel;

  if (rel === '/zh-cn' || rel === '/zh-cn/') {
    routeWithoutLocale = '/';
  } else if (rel.startsWith('/zh-cn/')) {
    routeWithoutLocale = `/${rel.slice('/zh-cn/'.length)}`;
  }

  if (routeWithoutLocale !== '/' && !routeWithoutLocale.endsWith('/')) {
    routeWithoutLocale = `${routeWithoutLocale}/`;
  }

  if (targetLocale === 'zh-cn') {
    if (routeWithoutLocale === '/404/' || routeWithoutLocale === '/404.html/') {
      return withBase('/zh-cn/404/', rawBase);
    }
    const zhRoute = routeWithoutLocale === '/' ? '/zh-cn/' : `/zh-cn${routeWithoutLocale}`;
    return withBase(zhRoute, rawBase);
  }

  if (routeWithoutLocale === '/404/' || routeWithoutLocale === '/404.html/') {
    return withBaseAsset('/404.html', rawBase);
  }

  return withBase(routeWithoutLocale, rawBase);
}
