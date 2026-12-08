/**
 * Helpers for managing Drupal URL redirects (the contrib Redirect module).
 *
 * The module's admin forms are the same on every site, so their selectors live
 * here rather than in a site schema:
 *   list: admin/config/search/redirect (filter: redirect_source__path)
 *   add:  admin/config/search/redirect/add
 *   edit: admin/config/search/redirect/edit/<id>
 */

const REDIRECT_PATHS = {
  list: 'admin/config/search/redirect',
  add: 'admin/config/search/redirect/add',
  edit: id => `admin/config/search/redirect/edit/${id}`
};

const REDIRECT_FIELDS = {
  source: '[name="redirect_source[0][path]"]',
  destination: '[name="redirect_redirect[0][uri]"]',
  enabled: '[name="enabled[value]"]',
  statusCode: 'select[name="status_code"]',
  save: 'form[id^="redirect-redirect"] [data-drupal-selector="edit-submit"]'
};

const STATUS_CODES = [300, 301, 302, 303, 304, 305, 307];
const DEFAULT_STATUS_CODE = 301;
const MAX_URL_LENGTH = 2048;
// Most list pages one lookup will read; a filter on a full path matches few rows
const MAX_LIST_PAGES = 20;

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/**
 * Turn an old URL or path into the source path the Redirect module stores:
 * percent-decoded ("+" read as a space, as Drupal does), without the leading
 * slash. Returns {path} or {error}.
 *
 * Only the path counts. A query string or fragment is refused, because the
 * module matches queries separately and none of the callers need them yet.
 *
 * @param {string} input - "https://site/~user/a%20b.pdf", "/~user/a b.pdf", ...
 * @param {string} [siteHost] - When set, an absolute URL must be on this host
 */
function normalizeSourcePath(input, siteHost) {
  if (typeof input !== 'string' || !input.trim()) {
    return { error: 'source must be a non-empty string' };
  }
  const raw = input.trim();
  if (raw.length > MAX_URL_LENGTH) return { error: `source must be at most ${MAX_URL_LENGTH} characters` };
  if (CONTROL_CHARS.test(raw)) return { error: 'source must not contain control characters' };

  let encodedPath = raw;
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    let url;
    try {
      url = new URL(raw);
    } catch {
      return { error: `source is not a valid URL: ${raw}` };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { error: 'source URL must use http or https' };
    }
    if (siteHost && url.hostname.toLowerCase() !== siteHost.toLowerCase()) {
      return { error: `source is on ${url.hostname}, not ${siteHost}` };
    }
    if (url.search || url.hash) return { error: 'source must not have a query string or fragment' };
    // URL() percent-encodes some characters; take the path as written instead
    encodedPath = raw.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, '') || '/';
  } else if (/[?#]/.test(raw)) {
    return { error: 'source must not have a query string or fragment' };
  }

  // Drupal reads a literal "+" in the request path as a space when it looks
  // up a redirect (urldecode), so a source stored with "+" never matches a
  // link written with "+". An encoded "%2B" still decodes to a real plus.
  let decoded;
  try {
    decoded = decodeURIComponent(encodedPath.replace(/\+/g, ' '));
  } catch {
    return { error: `source has invalid percent-encoding: ${raw}` };
  }
  if (CONTROL_CHARS.test(decoded)) return { error: 'source must not contain control characters' };

  const path = decoded.replace(/^\/+/, '');
  if (!path) return { error: 'source must not be the front page' };
  return { path };
}

/**
 * Comparison key for a source path. The module matches case-insensitively and
 * ignores a trailing slash, so "/A/b/" and "a/B" are the same redirect.
 */
function sourceKey(path) {
  return String(path).replace(/^\/+|\/+$/g, '').toLowerCase();
}

/**
 * Check a redirect destination: an absolute http(s) URL or a site path
 * beginning with "/". Returns an error message or null.
 */
function validateDestination(destination) {
  if (typeof destination !== 'string' || !destination.trim()) {
    return 'destination must be a non-empty string';
  }
  if (destination.length > MAX_URL_LENGTH) return `destination must be at most ${MAX_URL_LENGTH} characters`;
  if (CONTROL_CHARS.test(destination)) return 'destination must not contain control characters';
  if (destination !== destination.trim()) return 'destination must not start or end with spaces';
  if (destination.startsWith('/') && !destination.startsWith('//')) return null;
  let url;
  try {
    url = new URL(destination);
  } catch {
    return 'destination must be an http(s) URL or a path beginning with "/"';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return 'destination URL must use http or https';
  }
  return null;
}

function validateStatusCode(code) {
  return STATUS_CODES.includes(code) ? null : `statusCode must be one of ${STATUS_CODES.join(', ')}`;
}

/**
 * Comparable form of a destination: percent-decoded where possible, so
 * "a%20b" and "a b" count as the same target.
 */
function destinationKey(destination) {
  const value = String(destination || '').trim();
  try {
    return decodeURI(value);
  } catch {
    return value;
  }
}

/**
 * True when a destination starts with one of the given prefixes (compared
 * decoded). Used to leave hand-made redirects alone.
 */
function matchesPrefix(destination, prefixes = []) {
  const key = destinationKey(destination);
  return prefixes.some(prefix => prefix && key.startsWith(destinationKey(prefix)));
}

// --- functions that run in the page ---

// Rows of the redirect list: source, destination, status code, edit id.
function readRedirectRows() {
  const clean = el => (el ? el.textContent.trim().replace(/\s+/g, ' ') : '');
  const rows = Array.from(document.querySelectorAll('table tbody tr')).map(tr => {
    const editLink = Array.from(tr.querySelectorAll('a[href]'))
      .map(a => a.getAttribute('href'))
      .find(href => /\/admin\/config\/search\/redirect\/edit\/\d+/.test(href));
    if (!editLink) return null;
    const cells = tr.querySelectorAll('td');
    const toLink = cells[2] && cells[2].querySelector('a[href]');
    return {
      id: parseInt(editLink.match(/\/edit\/(\d+)/)[1], 10),
      source: clean(cells[1]),
      destination: toLink ? toLink.getAttribute('href') : clean(cells[2]),
      statusCode: parseInt(clean(cells[3]), 10) || null
    };
  }).filter(Boolean);
  const next = document.querySelector('.pager__item--next a[href], a[rel="next"][href]');
  return { rows, next: next ? next.href : null };
}

// Current values of the add/edit form.
function readRedirectForm(fields) {
  const get = selector => document.querySelector(selector);
  const source = get(fields.source);
  const destination = get(fields.destination);
  const enabled = get(fields.enabled);
  const statusCode = get(fields.statusCode);
  if (!source || !destination) return null;
  return {
    source: source.value,
    destination: destination.value,
    enabled: enabled ? enabled.checked : true,
    statusCode: statusCode ? parseInt(statusCode.value, 10) : null
  };
}

// Messages after Save, and the edit link the module offers for a duplicate.
function readRedirectSaveOutcome() {
  const clean = el => el.textContent.trim().replace(/\s+/g, ' ');
  const errorEls = Array.from(document.querySelectorAll(
    '.messages--error, .form-item--error-message, [role="alert"]'
  ));
  const errors = Array.from(new Set(errorEls.map(clean).filter(Boolean)));
  const duplicateLink = errorEls
    .flatMap(el => Array.from(el.querySelectorAll('a[href]')))
    .map(a => a.getAttribute('href'))
    .find(href => /\/admin\/config\/search\/redirect\/edit\/\d+/.test(href));
  const status = Array.from(document.querySelectorAll('.messages--status, [role="status"]'))
    .map(clean).filter(Boolean);
  return {
    errors,
    status: Array.from(new Set(status)).join(' '),
    duplicateId: duplicateLink ? parseInt(duplicateLink.match(/\/edit\/(\d+)/)[1], 10) : null
  };
}

module.exports = {
  REDIRECT_PATHS,
  REDIRECT_FIELDS,
  STATUS_CODES,
  DEFAULT_STATUS_CODE,
  MAX_URL_LENGTH,
  MAX_LIST_PAGES,
  normalizeSourcePath,
  sourceKey,
  validateDestination,
  validateStatusCode,
  destinationKey,
  matchesPrefix,
  readRedirectRows,
  readRedirectForm,
  readRedirectSaveOutcome
};
