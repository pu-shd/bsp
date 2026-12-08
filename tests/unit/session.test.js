const {
  DEFAULT_SSO_COOKIE_DOMAINS,
  hostMatches,
  sessionSettings,
  pickSsoCookies,
  classifyPage,
  classifyProbe,
  jitteredDelay
} = require('../../src/session');

const IDP = ['fed.princeton.edu', '*.duosecurity.com', 'login.microsoftonline.com'];

describe('hostMatches', () => {
  test('exact names and *. wildcards', () => {
    expect(hostMatches('fed.princeton.edu', ['fed.princeton.edu'])).toBe(true);
    expect(hostMatches('.princeton.edu', ['princeton.edu'])).toBe(true);
    expect(hostMatches('.orfe.princeton.edu', ['princeton.edu'])).toBe(false);
    expect(hostMatches('api-dc8397fa.duosecurity.com', ['*.duosecurity.com'])).toBe(true);
    expect(hostMatches('duosecurity.com.evil.example', ['*.duosecurity.com'])).toBe(false);
    expect(hostMatches('x', [''])).toBe(false);
  });
});

describe('sessionSettings', () => {
  test('defaults to Princeton CAS', () => {
    expect(sessionSettings({})).toMatchObject({
      ssoLoginPath: '/cas', keepalivePath: '/admin/content', ssoRefreshMinutes: 60,
      ssoCookieDomains: DEFAULT_SSO_COOKIE_DOMAINS
    });
  });

  test('reads overrides and falls back on bad values', () => {
    expect(sessionSettings({
      SSO_LOGIN_PATH: '/user/login/entra', KEEPALIVE_PATH: '/admin', SSO_REFRESH_MINUTES: '0',
      SSO_COOKIE_DOMAINS: 'login.microsoftonline.com, *.duosecurity.com', SSO_IDP_HOSTS: 'login.microsoftonline.com'
    })).toEqual({
      ssoLoginPath: '/user/login/entra', keepalivePath: '/admin', ssoRefreshMinutes: 0,
      ssoCookieDomains: ['login.microsoftonline.com', '*.duosecurity.com'], idpHosts: ['login.microsoftonline.com']
    });
    expect(sessionSettings({ SSO_LOGIN_PATH: 'https://evil.example/cas', KEEPALIVE_PATH: '//x' }))
      .toMatchObject({ ssoLoginPath: '/cas', keepalivePath: '/admin/content' });
    expect(sessionSettings({ SSO_REFRESH_MINUTES: 'soon' }).ssoRefreshMinutes).toBe(60);
    expect(sessionSettings({ SSO_REFRESH_MINUTES: '99999' }).ssoRefreshMinutes).toBe(1440);
  });
});

describe('pickSsoCookies', () => {
  test('keeps provider cookies and drops every site session cookie', () => {
    const cookies = [
      { name: 'TGC', domain: '.princeton.edu' },
      { name: 'SESSION', domain: 'fed.princeton.edu' },
      { name: 'trc|x', domain: 'api-dc8397fa.duosecurity.com' },
      { name: 'ESTSAUTHPERSISTENT', domain: '.login.microsoftonline.com' },
      { name: 'SSESSabc', domain: '.orfe.princeton.edu' },
      { name: 'SSESSdef', domain: 'kornhauser.princeton.edu' }
    ];
    expect(pickSsoCookies({ cookies }, DEFAULT_SSO_COOKIE_DOMAINS).map(c => c.name))
      .toEqual(['TGC', 'SESSION', 'trc|x', 'ESTSAUTHPERSISTENT']);
    expect(pickSsoCookies(cookies, ['princeton.edu']).map(c => c.name)).toEqual(['TGC']);
    expect(pickSsoCookies(null, DEFAULT_SSO_COOKIE_DOMAINS)).toEqual([]);
  });
});

describe('classifyPage', () => {
  const site = 'orfe.princeton.edu';
  const read = (url, signals) => classifyPage({ url, siteHost: site, idpHosts: IDP, signals });

  test.each([
    ['https://orfe.princeton.edu/admin/content', { loggedIn: true }, 'authenticated', 'site'],
    ['https://orfe.princeton.edu/user/login', { siteLoginForm: true }, 'needs-login', 'site-login'],
    ['https://orfe.princeton.edu/node/1', {}, 'uncertain', 'site'],
    ['https://fed.princeton.edu/cas/login?service=x', { username: true, password: true }, 'needs-login', 'sign-in'],
    ['https://api-x.duosecurity.com/frame', {}, 'needs-login', 'mfa'],
    ['https://fed.princeton.edu/cas/login', { duo: true }, 'needs-login', 'mfa'],
    ['https://login.microsoftonline.com/common/login', { kmsi: true }, 'uncertain', 'stay-signed-in'],
    ['https://api-x.duosecurity.com/frame', { trustBrowser: true }, 'uncertain', 'trust-browser'],
    ['https://login.microsoftonline.com/x', { accountPicker: true }, 'needs-login', 'account-picker'],
    ['https://login.microsoftonline.com/x', { error: true }, 'needs-login', 'sign-in-error'],
    ['https://login.microsoftonline.com/x', {}, 'uncertain', 'identity-provider'],
    ['chrome-error://chromewebdata/', {}, 'uncertain', 'browser-error'],
    ['about:blank', {}, 'uncertain', 'blank'],
    ['https://elsewhere.example/', { loggedIn: true }, 'uncertain', 'elsewhere'],
    ['not a url', {}, 'uncertain', 'no-page']
  ])('%s %j -> %s/%s', (url, signals, state, step) => {
    expect(read(url, signals)).toEqual({ state, step });
  });

  test('credentials on the page outrank nothing else on a provider page', () => {
    expect(read('https://login.microsoftonline.com/x', { password: true, accountPicker: true }).step).toBe('sign-in');
  });
});

describe('classifyProbe', () => {
  const ctx = { siteUrl: 'https://orfe.princeton.edu', ssoLoginPath: '/cas', idpHosts: IDP };
  test.each([
    [{ status: 200 }, 'authenticated'],
    [{ status: 302, location: '/cas?destination=/admin/content' }, 'needs-login'],
    [{ status: 302, location: 'https://fed.princeton.edu/cas/login?service=x' }, 'needs-login'],
    [{ status: 302, location: '/user/login?destination=/admin/content' }, 'needs-login'],
    [{ status: 403 }, 'needs-login'],
    [{ status: 302, location: '/admin/content/' }, 'uncertain'],
    [{ status: 302, location: 'https://maintenance.example/' }, 'uncertain'],
    [{ status: 302 }, 'uncertain'],
    [{ status: 500 }, 'uncertain'],
    [{ status: 503 }, 'uncertain']
  ])('%j -> %s', (response, state) => {
    expect(classifyProbe(response, ctx)).toBe(state);
  });
});

describe('jitteredDelay', () => {
  test('stays within +-20% of the interval', () => {
    expect(jitteredDelay(1000, () => 0)).toBe(800);
    expect(jitteredDelay(1000, () => 0.5)).toBe(1000);
    expect(jitteredDelay(1000, () => 0.999999)).toBe(1200);
  });
});
