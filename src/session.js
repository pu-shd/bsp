/**
 * Session helpers for staying logged in through a single sign-on provider
 * (Princeton CAS, or Microsoft Entra ID).
 *
 * One BSP instance serves one site. The site's own Drupal session lapses, but
 * the identity provider's cookies (CAS ticket-granting cookie, Entra's
 * stay-signed-in cookies, Duo's trusted-browser cookies) let the browser get a
 * new one without a prompt. These helpers decide what a page is showing, which
 * cookies belong to the identity provider, and how the settings are read.
 *
 * Lessons from long-running Entra/CAS keepers this follows:
 * - Check the session with a request, not by reloading the working page.
 * - Only a definite sign-in page means "logged out"; anything else is
 *   uncertain and must not throw the saved session away.
 * - Never fill or submit credentials. Click only positively identified
 *   "stay signed in" / "trust this browser" prompts; stop at anything else.
 */

const DEFAULT_SSO_LOGIN_PATH = '/cas';
const DEFAULT_KEEPALIVE_PATH = '/admin/content';
const DEFAULT_SSO_REFRESH_MINUTES = 60;

// Identity-provider cookie domains copied between site instances. A leading
// "*." matches subdomains; anything else must match exactly, so a site's own
// session cookie (".orfe.princeton.edu") is never shared.
const DEFAULT_SSO_COOKIE_DOMAINS = [
  'fed.princeton.edu',
  'princeton.edu',
  '*.duosecurity.com',
  'login.microsoftonline.com',
  'login.microsoft.com',
  'login.windows.net',
  'login.live.com'
];

// Hosts that serve sign-in pages. A page on one of these that asks for
// anything is a prompt BSP must not answer.
const DEFAULT_IDP_HOSTS = [
  'fed.princeton.edu',
  '*.duosecurity.com',
  'login.microsoftonline.com',
  'login.microsoft.com',
  'login.live.com'
];

const SESSION_STATES = {
  AUTHENTICATED: 'authenticated',
  NEEDS_LOGIN: 'needs-login',
  UNCERTAIN: 'uncertain'
};

function hostMatches(host, patterns) {
  const value = String(host || '').toLowerCase().replace(/^\./, '');
  return patterns.some(pattern => {
    const p = String(pattern).toLowerCase().trim();
    if (!p) return false;
    if (p.startsWith('*.')) {
      const base = p.slice(2);
      return value === base || value.endsWith(`.${base}`);
    }
    return value === p;
  });
}

function parseList(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return [...fallback];
  return String(raw).split(',').map(item => item.trim()).filter(Boolean);
}

function parseMinutes(raw, fallback, { min, max }) {
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

function validPath(raw, fallback) {
  const value = raw === undefined || raw === '' ? fallback : String(raw);
  return value.startsWith('/') && !value.startsWith('//') ? value : fallback;
}

/**
 * Session settings from the environment, with defaults for Princeton CAS.
 */
function sessionSettings(env = process.env) {
  return {
    ssoLoginPath: validPath(env.SSO_LOGIN_PATH, DEFAULT_SSO_LOGIN_PATH),
    keepalivePath: validPath(env.KEEPALIVE_PATH, DEFAULT_KEEPALIVE_PATH),
    ssoRefreshMinutes: parseMinutes(env.SSO_REFRESH_MINUTES, DEFAULT_SSO_REFRESH_MINUTES, { min: 0, max: 1440 }),
    ssoCookieDomains: parseList(env.SSO_COOKIE_DOMAINS, DEFAULT_SSO_COOKIE_DOMAINS),
    idpHosts: parseList(env.SSO_IDP_HOSTS, DEFAULT_IDP_HOSTS)
  };
}

function isSsoCookie(cookie, domains) {
  return Boolean(cookie && cookie.domain && hostMatches(cookie.domain, domains));
}

/**
 * The identity-provider cookies in a storage state (or cookie list).
 */
function pickSsoCookies(stateOrCookies, domains) {
  const cookies = Array.isArray(stateOrCookies) ? stateOrCookies : (stateOrCookies && stateOrCookies.cookies) || [];
  return cookies.filter(cookie => isSsoCookie(cookie, domains));
}

/**
 * Decide the session state from what a page shows.
 *
 * @param {Object} reading
 * @param {string} reading.url - Page URL
 * @param {string} reading.siteHost - The site this instance serves
 * @param {string[]} reading.idpHosts
 * @param {Object} reading.signals - From readAuthSignals()
 * @returns {{state: string, step: string}} step says what is on screen
 */
function classifyPage({ url, siteHost, idpHosts, signals = {} }) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { state: SESSION_STATES.UNCERTAIN, step: 'no-page' };
  }
  if (parsed.protocol === 'chrome-error:' || signals.chromeError) {
    return { state: SESSION_STATES.UNCERTAIN, step: 'browser-error' };
  }
  if (parsed.protocol === 'about:') return { state: SESSION_STATES.UNCERTAIN, step: 'blank' };

  const host = parsed.hostname.toLowerCase();
  const onSite = host === String(siteHost || '').toLowerCase();
  const onIdp = hostMatches(host, idpHosts);
  const onDuo = signals.duo || hostMatches(host, ['*.duosecurity.com']);

  if (onIdp || onDuo) {
    if (signals.kmsi) return { state: SESSION_STATES.UNCERTAIN, step: 'stay-signed-in' };
    if (signals.trustBrowser) return { state: SESSION_STATES.UNCERTAIN, step: 'trust-browser' };
    if (signals.password || signals.username) return { state: SESSION_STATES.NEEDS_LOGIN, step: 'sign-in' };
    if (signals.mfa || onDuo) return { state: SESSION_STATES.NEEDS_LOGIN, step: 'mfa' };
    if (signals.accountPicker) return { state: SESSION_STATES.NEEDS_LOGIN, step: 'account-picker' };
    if (signals.error) return { state: SESSION_STATES.NEEDS_LOGIN, step: 'sign-in-error' };
    return { state: SESSION_STATES.UNCERTAIN, step: 'identity-provider' };
  }

  if (onSite) {
    if (signals.loggedIn) return { state: SESSION_STATES.AUTHENTICATED, step: 'site' };
    if (signals.siteLoginForm) return { state: SESSION_STATES.NEEDS_LOGIN, step: 'site-login' };
    return { state: SESSION_STATES.UNCERTAIN, step: 'site' };
  }

  return { state: SESSION_STATES.UNCERTAIN, step: 'elsewhere' };
}

/**
 * Read a probe response: a request for the keepalive path, sent with the
 * browser's cookies and without following redirects.
 *
 * @param {{status: number, location?: string|null}} response
 * @returns {string} a SESSION_STATES value
 */
function classifyProbe({ status, location }, { siteUrl, ssoLoginPath, idpHosts }) {
  if (status >= 200 && status < 300) return SESSION_STATES.AUTHENTICATED;
  if (status >= 300 && status < 400 && location) {
    let target;
    try {
      target = new URL(location, siteUrl);
    } catch {
      return SESSION_STATES.UNCERTAIN;
    }
    const site = new URL(siteUrl);
    if (hostMatches(target.hostname, idpHosts)) return SESSION_STATES.NEEDS_LOGIN;
    if (target.hostname === site.hostname
      && (target.pathname === ssoLoginPath || target.pathname.startsWith('/user/login') || target.pathname === '/cas')) {
      return SESSION_STATES.NEEDS_LOGIN;
    }
    return SESSION_STATES.UNCERTAIN;
  }
  if (status === 401 || status === 403) return SESSION_STATES.NEEDS_LOGIN;
  return SESSION_STATES.UNCERTAIN;
}

/**
 * Delay before the next keepalive: the interval with +-20% jitter, so many
 * instances do not hit the identity provider at the same moment.
 */
function jitteredDelay(intervalMs, random = Math.random) {
  return Math.round(intervalMs * (0.8 + random() * 0.4));
}

// --- runs in the page ---

// What the page is showing, as booleans. Selectors cover Drupal, Princeton
// CAS, Duo, and Microsoft's sign-in pages.
function readAuthSignals() {
  const visible = selector => Array.from(document.querySelectorAll(selector)).some(el => {
    const style = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    return style.display !== 'none' && style.visibility !== 'hidden'
      && rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0;
  });
  const text = (document.body && document.body.innerText) || '';
  const primary = document.querySelector('#idSIButton9');
  const kmsiMarkers = [
    visible('#idBtn_Back'),
    Boolean(document.querySelector('#KmsijCheckbox')),
    Boolean(primary && /^\s*yes\s*$/i.test(primary.value || primary.textContent || '')),
    /stay signed in\?/i.test(text)
  ].filter(Boolean).length;
  const credentialInputs = visible('input[type="password"], input[name="passwd"], input[name="loginfmt"], #username, input[name="otc"]');

  return {
    loggedIn: Boolean(document.body && document.body.classList.contains('user-logged-in')),
    siteLoginForm: visible('#user-login-form, form#user-login'),
    username: visible('#username, input[name="loginfmt"], input[type="email"]'),
    password: visible('input[type="password"], input[name="passwd"]'),
    mfa: visible('input[name="otc"], #idTxtBx_SAOTCC_OTC, input[name="passcode"], #multifactor_code'),
    duo: /duosecurity\.com/.test(location.hostname)
      || Boolean(document.querySelector('iframe[src*="duosecurity.com"], #duo_iframe')),
    accountPicker: visible('#otherTileText, .tile-container, #aadTile, #msaTile'),
    kmsi: !credentialInputs && kmsiMarkers >= 2,
    trustBrowser: !credentialInputs && /trust (this )?browser|is this your device/i.test(text)
      && visible('#trust-browser-button, button'),
    error: visible('#usernameError, #passwordError, .alert-error, .errors, #msg.errors'),
    chromeError: location.protocol === 'chrome-error:'
  };
}

/**
 * An error message that is safe to log or return. Playwright appends a "Call
 * log" to request and navigation errors, and for requests it lists the
 * headers, including the Cookie header with live sign-in cookies. Keep only
 * the message before it, and redact any header or cookie that slips through.
 */
function safeErrorMessage(error) {
  const text = String(error && error.message !== undefined ? error.message : error);
  const head = text.split(/\n\s*Call log:/)[0];
  return head
    .replace(/^\s*-?\s*(cookie|set-cookie|authorization|proxy-authorization)\s*:.*$/gim, '[header redacted]')
    .replace(/\b(TGC|TGT-[\w-]+|SSESS\w*|SESS\w*|ESTSAUTH\w*|MSISAuth\w*)=[^;\s"]+/g, '$1=[redacted]')
    .trim();
}

module.exports = {
  DEFAULT_SSO_LOGIN_PATH,
  DEFAULT_KEEPALIVE_PATH,
  DEFAULT_SSO_REFRESH_MINUTES,
  DEFAULT_SSO_COOKIE_DOMAINS,
  DEFAULT_IDP_HOSTS,
  SESSION_STATES,
  hostMatches,
  sessionSettings,
  isSsoCookie,
  pickSsoCookies,
  classifyPage,
  classifyProbe,
  safeErrorMessage,
  jitteredDelay,
  readAuthSignals
};
