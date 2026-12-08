/**
 * The session keepalive end to end in real Chromium, against two local
 * stand-ins on different hosts (so they have separate cookie jars, as the
 * real sites do):
 *   site (127.0.0.1): a Drupal site behind CAS. /admin/content needs a
 *     session; without one it redirects to /cas, which sends the browser to
 *     the provider; /casservice turns a ticket into a session.
 *   provider (localhost): CAS. With a valid TGC cookie it issues a ticket at
 *     once; without one it shows a sign-in form. Optionally shows Microsoft's
 *     "Stay signed in?" page first.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { chromium } = require('playwright');

vi.setConfig({ testTimeout: 90000, hookTimeout: 60000 });

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const cookiesOf = req => Object.fromEntries((req.headers.cookie || '').split(/;\s*/).filter(Boolean)
  .map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)]));

async function startStandIns() {
  const state = {
    sessions: new Set(), tickets: new Set(), tgcs: new Set(),
    providerHits: 0, formShown: 0, posts: 0, kmsi: false, kmsiAnswered: 0, ambiguousPrompt: false, nextId: 1
  };
  let siteBase;
  let idpBase;

  const site = await listen((req, res) => {
    const url = new URL(req.url, siteBase);
    if (req.method === 'POST') state.posts++;
    const redirect = location => { res.writeHead(302, { Location: location }); res.end(); };
    if (url.pathname === '/admin/content') {
      if (state.sessions.has(cookiesOf(req).SSESSsite)) {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        return res.end('<html><body class="user-logged-in"><h1>Content</h1></body></html>');
      }
      return redirect(`/cas?destination=${encodeURIComponent(url.pathname)}`);
    }
    if (url.pathname === '/cas') {
      const service = `${siteBase}/casservice?destination=${encodeURIComponent(url.searchParams.get('destination') || '/')}`;
      return redirect(`${idpBase}/cas/login?service=${encodeURIComponent(service)}`);
    }
    if (url.pathname === '/casservice') {
      const ticket = url.searchParams.get('ticket');
      if (!state.tickets.delete(ticket)) { res.writeHead(403); return res.end('bad ticket'); }
      const id = `s${state.nextId++}`;
      state.sessions.add(id);
      // Like Drupal: only a local path is followed as the destination
      const destination = url.searchParams.get('destination') || '/';
      const local = /^\/(?!\/)/.test(destination) ? new URL(destination, siteBase).pathname : '/';
      res.writeHead(302, { 'Set-Cookie': `SSESSsite=${id}; Path=/; HttpOnly`, Location: local });
      return res.end();
    }
    if (url.pathname === '/work') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<html><body>working page</body></html>');
    }
    res.writeHead(404);
    res.end();
  });
  siteBase = `http://127.0.0.1:${site.address().port}`;

  const idp = await listen((req, res) => {
    const url = new URL(req.url, idpBase);
    const html = markup => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end(markup); };
    if (req.method === 'POST') state.posts++;
    const issue = service => {
      // Like CAS: only a registered service (the stand-in site) gets a ticket
      let target;
      try {
        target = new URL(service);
      } catch {
        target = null;
      }
      if (!target || target.origin !== new URL(siteBase).origin) {
        res.writeHead(400);
        return res.end('unknown service');
      }
      const ticket = `ST-${state.nextId++}`;
      state.tickets.add(ticket);
      target.searchParams.set('ticket', ticket);
      res.writeHead(302, { Location: new URL(`${target.pathname}${target.search}`, siteBase).href });
      res.end();
    };
    if (url.pathname === '/cas/login') {
      state.providerHits++;
      const service = url.searchParams.get('service');
      if (state.ambiguousPrompt) {
        // Microsoft's account page: the same primary button says "Next"
        return html(`<html><body><input name="loginfmt" type="email">
          <input type="submit" id="idSIButton9" value="Next"
            onclick="location='/kmsi-yes?service=${encodeURIComponent(service)}'"></body></html>`);
      }
      if (!state.tgcs.has(cookiesOf(req).TGC)) {
        state.formShown++;
        return html(`<html><body><form method="post" action="/cas/login">
          <input id="username" name="username"><input id="password" name="password" type="password">
          <button id="submitBtn">Log in</button></form></body></html>`);
      }
      if (state.kmsi) {
        return html(`<html><body><div>Stay signed in?</div>
          <input type="checkbox" id="KmsijCheckbox">
          <input type="button" id="idBtn_Back" value="No">
          <input type="submit" id="idSIButton9" value="Yes"
            onclick="location='/kmsi-yes?service=${encodeURIComponent(service)}'"></body></html>`);
      }
      return issue(service);
    }
    if (url.pathname === '/kmsi-yes') {
      state.kmsiAnswered++;
      return issue(url.searchParams.get('service'));
    }
    res.writeHead(404);
    res.end();
  });
  idpBase = `http://localhost:${idp.address().port}`;

  return { state, site, idp, siteBase, idpBase };
}

describe('session keepalive in Chromium', () => {
  let fake;
  let browser;
  let manager;
  let tmp;
  let PlaywrightManager;

  beforeAll(async () => {
    fake = await startStandIns();
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise(resolve => fake.site.close(resolve));
    await new Promise(resolve => fake.idp.close(resolve));
  });

  beforeEach(async () => {
    Object.assign(fake.state, {
      sessions: new Set(), tickets: new Set(), tgcs: new Set(['tgc-good']),
      providerHits: 0, formShown: 0, posts: 0, kmsi: false, kmsiAnswered: 0, ambiguousPrompt: false
    });
    process.env.BASE_URL = fake.siteBase;
    process.env.SSO_IDP_HOSTS = 'localhost';
    process.env.SSO_COOKIE_DOMAINS = 'localhost';
    vi.resetModules();
    PlaywrightManager = require('../../src/playwrightManager');

    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-session-'));
    manager = new PlaywrightManager();
    manager.storageDir = tmp;
    manager.storageStatePath = path.join(tmp, 'storageState.json');
    manager.sharedSsoPath = path.join(tmp, 'shared', 'sso-cookies.json');
    manager.browser = browser;
    manager.context = await browser.newContext();
    manager.page = await manager.context.newPage();
    await manager.page.goto(`${fake.siteBase}/work`);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    await manager.context?.close().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
    delete process.env.SSO_IDP_HOSTS;
    delete process.env.SSO_COOKIE_DOMAINS;
    vi.restoreAllMocks();
  });

  const giveProviderLogin = (value = 'tgc-good') => manager.context.addCookies([
    { name: 'TGC', value, domain: 'localhost', path: '/', httpOnly: true }
  ]);

  test('signs in silently through the provider, saves privately, and shares only provider cookies', async () => {
    await giveProviderLogin();

    expect(await manager.performKeepaliveRefresh()).toBe(true);

    expect(manager.sessionState).toMatchObject({ state: 'authenticated' });
    expect(fake.state.providerHits).toBe(1);
    expect(fake.state.posts).toBe(0);
    expect(manager.page.url()).toBe(`${fake.siteBase}/work`); // working page untouched

    const saved = JSON.parse(fs.readFileSync(manager.storageStatePath, 'utf8'));
    expect(saved.cookies.map(c => c.name).sort()).toEqual(['SSESSsite', 'TGC']);
    expect(fs.statSync(manager.storageStatePath).mode & 0o777).toBe(0o600);

    const shared = JSON.parse(fs.readFileSync(manager.sharedSsoPath, 'utf8'));
    expect(shared.cookies.map(c => c.name)).toEqual(['TGC']);
    expect(fs.statSync(manager.sharedSsoPath).mode & 0o777).toBe(0o600);
  });

  test('confirms a live session with one request, without visiting the provider', async () => {
    await giveProviderLogin();
    await manager.performKeepaliveRefresh();
    const hits = fake.state.providerHits;

    expect(await manager.performKeepaliveRefresh()).toBe(true);
    expect(fake.state.providerHits).toBe(hits);
    expect(manager.page.url()).toBe(`${fake.siteBase}/work`);
  });

  test('signs in again silently when the site session lapses', async () => {
    await giveProviderLogin();
    await manager.performKeepaliveRefresh();
    fake.state.sessions.clear();

    expect(await manager.performKeepaliveRefresh()).toBe(true);
    expect(manager.sessionState.state).toBe('authenticated');
    expect(fake.state.sessions.size).toBe(1);
  });

  test('refreshes the provider login on schedule even while the site session is good', async () => {
    await giveProviderLogin();
    await manager.performKeepaliveRefresh();
    const hits = fake.state.providerHits;
    manager.sessionState.lastProviderRefreshAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();

    expect(await manager.performKeepaliveRefresh()).toBe(true);
    expect(fake.state.providerHits).toBe(hits + 1);
    expect(Date.parse(manager.sessionState.lastProviderRefreshAt)).toBeGreaterThan(Date.now() - 60000);
  });

  test('stops at a sign-in form without filling it, and leaves no sign-in page open', async () => {
    fs.writeFileSync(manager.storageStatePath, '{"cookies":[],"origins":[]}');

    expect(await manager.performKeepaliveRefresh()).toBe(false);

    expect(manager.sessionState).toMatchObject({ state: 'needs-login', step: 'sign-in' });
    expect(fake.state.formShown).toBe(1);
    expect(fake.state.posts).toBe(0);
    expect(manager.context.pages()).toHaveLength(1); // the sign-in page was closed
    expect(fs.existsSync(manager.storageStatePath)).toBe(true); // nothing thrown away
    expect(manager.keepaliveCircuitOpen).toBe(false); // waiting for a person is not a failure
  });

  test('recovers from newer provider cookies another site instance shared, ignoring site cookies', async () => {
    expect(await manager.performKeepaliveRefresh()).toBe(false);

    fs.mkdirSync(path.dirname(manager.sharedSsoPath), { recursive: true });
    fs.writeFileSync(manager.sharedSsoPath, JSON.stringify({
      cookies: [
        { name: 'TGC', value: 'tgc-good', domain: 'localhost', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' },
        { name: 'SSESSplanted', value: 'x', domain: '127.0.0.1', path: '/', expires: -1, httpOnly: true, secure: false, sameSite: 'Lax' }
      ]
    }));
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(manager.sharedSsoPath, future, future);

    expect(await manager.performKeepaliveRefresh()).toBe(true);
    const siteCookies = await manager.context.cookies(fake.siteBase);
    expect(siteCookies.map(c => c.name)).toEqual(['SSESSsite']);
  });

  test('treats an unreachable site as uncertain, keeps the session, and backs off', async () => {
    fs.writeFileSync(manager.storageStatePath, '{"cookies":[],"origins":[]}');
    process.env.BASE_URL = 'http://127.0.0.1:9';
    manager.keepaliveMaxFailures = 2;

    expect(await manager.performKeepaliveRefresh()).toBe(false);
    expect(manager.sessionState).toMatchObject({ state: 'uncertain', step: 'probe failed' });
    expect(manager.keepaliveCircuitOpen).toBe(false);

    expect(await manager.performKeepaliveRefresh()).toBe(false);
    expect(manager.keepaliveCircuitOpen).toBe(true);
    expect(fs.existsSync(manager.storageStatePath)).toBe(true);

    // Backing off does not stop checking: the next pass that works recovers
    process.env.BASE_URL = fake.siteBase;
    await giveProviderLogin();
    expect(await manager.performKeepaliveRefresh()).toBe(true);
    expect(manager.keepaliveCircuitOpen).toBe(false);
    expect(manager.keepaliveConsecutiveFailures).toBe(0);
  });

  test('answers a positively identified "Stay signed in?" prompt', async () => {
    await giveProviderLogin();
    fake.state.kmsi = true;

    expect(await manager.performKeepaliveRefresh()).toBe(true);
    expect(fake.state.kmsiAnswered).toBe(1);
  });

  test('does not click the shared primary button when it is not a stay-signed-in prompt', async () => {
    await giveProviderLogin();
    fake.state.ambiguousPrompt = true;

    expect(await manager.performKeepaliveRefresh()).toBe(false);
    expect(manager.sessionState).toMatchObject({ state: 'needs-login', step: 'sign-in' });
    expect(fake.state.kmsiAnswered).toBe(0);
  });

  test('checkAuthentication asks the server, whatever the working page shows', async () => {
    await giveProviderLogin();
    await manager.performKeepaliveRefresh();
    await manager.page.goto('about:blank');

    expect(await manager.checkAuthentication()).toEqual({ authenticated: true, adminAccess: true });

    fake.state.sessions.clear();
    expect(await manager.checkAuthentication()).toMatchObject({ authenticated: false, reason: expect.stringMatching(/sign-in needed/) });
  });

  test('relaunches from the saved session when the browser page is gone', async () => {
    await giveProviderLogin();
    await manager.performKeepaliveRefresh();
    const launched = await chromium.launch({ headless: true });
    manager.launchBrowser = vi.fn(async () => { manager.browser = launched; return launched; });
    manager.browser = { isConnected: () => false, close: async () => {} };

    try {
      expect(await manager.performKeepaliveRefresh()).toBe(true);
      expect(manager.launchBrowser).toHaveBeenCalledTimes(1);
      expect(manager.browser).toBe(launched);
    } finally {
      await launched.close();
    }
  });
});
