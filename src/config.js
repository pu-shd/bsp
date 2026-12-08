/**
 * Startup configuration checks.
 *
 * The server refuses to start on missing or invalid configuration rather than
 * failing later, mid-operation, against the wrong site.
 */

const { runtimeErrors } = require('./runtime');

// The value shipped in example.env; starting with it means .env was copied
// but never edited.
const PLACEHOLDER_HOSTS = new Set(['your-drupal-site.com']);

function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * @param {Record<string, string|undefined>} env
 * @returns {string[]} One message per problem; empty when the config is valid.
 */
function validateConfig(env) {
  const errors = [];

  const baseUrl = (env.BASE_URL || '').trim();
  if (!baseUrl) {
    errors.push('BASE_URL is required. Create .env with `cp example.env .env` and set BASE_URL to your Drupal site.');
  } else if (!isHttpUrl(baseUrl)) {
    errors.push(`BASE_URL must be an http(s) URL, got "${baseUrl}".`);
  } else if (PLACEHOLDER_HOSTS.has(new URL(baseUrl).hostname)) {
    errors.push('BASE_URL is still the example.env placeholder. Set it to your Drupal site in .env.');
  }

  const loginUrl = (env.DEFAULT_LOGIN_URL || '').trim();
  if (loginUrl && !isHttpUrl(loginUrl)) {
    errors.push(`DEFAULT_LOGIN_URL must be an http(s) URL when set, got "${loginUrl}".`);
  }

  // Session keepalive and single sign-on (see src/session.js)
  for (const name of ['SSO_LOGIN_PATH', 'KEEPALIVE_PATH']) {
    const value = (env[name] || '').trim();
    if (value && (!value.startsWith('/') || value.startsWith('//'))) {
      errors.push(`${name} must be a site path beginning with "/", got "${value}".`);
    }
  }

  const minutes = (name, min, max) => {
    const value = (env[name] || '').trim();
    if (value && !(/^\d+$/.test(value) && Number(value) >= min && Number(value) <= max)) {
      errors.push(`${name} must be a whole number from ${min} to ${max}, got "${value}".`);
    }
  };
  minutes('SSO_REFRESH_MINUTES', 0, 1440);
  minutes('KEEPALIVE_INTERVAL_MINUTES', 1, 100000); // clamped to 5-1440 at runtime, with a warning

  const HOST_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/i;
  for (const name of ['SSO_COOKIE_DOMAINS', 'SSO_IDP_HOSTS']) {
    const value = env[name];
    if (value === undefined || value.trim() === '') continue;
    const items = value.split(',').map(item => item.trim());
    if (items.some(item => !HOST_PATTERN.test(item))) {
      errors.push(`${name} must be a comma-separated list of host names (a leading "*." matches subdomains), got "${value}".`);
    }
  }

  errors.push(...runtimeErrors(env));

  return errors;
}

module.exports = { validateConfig };
