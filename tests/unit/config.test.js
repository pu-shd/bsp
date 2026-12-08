const path = require('path');
const { spawnSync } = require('child_process');
const { validateConfig } = require('../../src/config');

const ROOT = path.join(__dirname, '..', '..');

describe('validateConfig', () => {
  test('accepts an https BASE_URL', () => {
    expect(validateConfig({ BASE_URL: 'https://site.princeton.edu' })).toEqual([]);
  });

  test('accepts an optional http(s) DEFAULT_LOGIN_URL', () => {
    expect(
      validateConfig({
        BASE_URL: 'https://site.princeton.edu',
        DEFAULT_LOGIN_URL: 'https://site.princeton.edu/user/login',
      }),
    ).toEqual([]);
  });

  test.each([
    ['missing', {}],
    ['blank', { BASE_URL: '   ' }],
  ])('rejects a %s BASE_URL and points at example.env', (_label, env) => {
    const errors = validateConfig(env);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/BASE_URL is required/);
    expect(errors[0]).toMatch(/cp example\.env \.env/);
  });

  test.each(['not a url', 'ftp://site.princeton.edu', 'site.princeton.edu'])(
    'rejects BASE_URL=%s as not an http(s) URL',
    (value) => {
      const errors = validateConfig({ BASE_URL: value });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/BASE_URL must be an http\(s\) URL/);
    },
  );

  test('rejects the unedited template placeholder', () => {
    const errors = validateConfig({ BASE_URL: 'https://your-drupal-site.com' });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/placeholder/);
  });

  test('rejects an invalid DEFAULT_LOGIN_URL', () => {
    const errors = validateConfig({
      BASE_URL: 'https://site.princeton.edu',
      DEFAULT_LOGIN_URL: 'login',
    });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/DEFAULT_LOGIN_URL must be an http\(s\) URL/);
  });

  test('accepts valid session settings', () => {
    expect(validateConfig({
      BASE_URL: 'https://orfe.princeton.edu', SSO_LOGIN_PATH: '/cas', KEEPALIVE_PATH: '/admin/content',
      SSO_REFRESH_MINUTES: '0', KEEPALIVE_INTERVAL_MINUTES: '20',
      SSO_COOKIE_DOMAINS: 'fed.princeton.edu,*.duosecurity.com', SSO_IDP_HOSTS: 'fed.princeton.edu'
    })).toEqual([]);
  });

  test.each([
    [{ SSO_LOGIN_PATH: 'cas' }, /SSO_LOGIN_PATH must be a site path/],
    [{ SSO_LOGIN_PATH: '//evil.example/cas' }, /SSO_LOGIN_PATH must be a site path/],
    [{ KEEPALIVE_PATH: 'https://x/admin' }, /KEEPALIVE_PATH must be a site path/],
    [{ SSO_REFRESH_MINUTES: 'hourly' }, /SSO_REFRESH_MINUTES must be a whole number from 0 to 1440/],
    [{ SSO_REFRESH_MINUTES: '-5' }, /SSO_REFRESH_MINUTES must be a whole number from 0 to 1440/],
    [{ KEEPALIVE_INTERVAL_MINUTES: 'often' }, /KEEPALIVE_INTERVAL_MINUTES must be a whole number/],
    [{ SSO_COOKIE_DOMAINS: 'fed.princeton.edu, ,x' }, /SSO_COOKIE_DOMAINS must be a comma-separated list of host names/],
    [{ SSO_IDP_HOSTS: 'https://fed.princeton.edu' }, /SSO_IDP_HOSTS must be a comma-separated list of host names/],
    [{ SSO_COOKIE_DOMAINS: '*' }, /SSO_COOKIE_DOMAINS must be a comma-separated list of host names/]
  ])('rejects %j', (extra, message) => {
    const errors = validateConfig({ BASE_URL: 'https://orfe.princeton.edu', ...extra });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(message);
  });

  test('reports every problem at once', () => {
    expect(validateConfig({ DEFAULT_LOGIN_URL: 'login' })).toHaveLength(2);
  });
});

describe('server startup', () => {
  function startServer(env) {
    const childEnv = { PATH: process.env.PATH, NODE_ENV: 'production', PORT: '0', ...env };
    return spawnSync(process.execPath, ['server.js'], {
      cwd: ROOT,
      env: childEnv,
      encoding: 'utf8',
      // A server that accepted the config would keep running; the timeout
      // turns that into a visible failure instead of a hang.
      timeout: 15000,
    });
  }

  test('exits non-zero with a clear message when BASE_URL is missing', () => {
    const result = startServer({});
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/BASE_URL is required/);
    expect(result.stdout).not.toMatch(/Server running on port/);
  });

  test('exits non-zero when BASE_URL is the template placeholder', () => {
    const result = startServer({ BASE_URL: 'https://your-drupal-site.com' });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/placeholder/);
  });
});
