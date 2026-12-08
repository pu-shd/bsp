/**
 * Sign-in cookies must never reach logs or the status API. Playwright appends
 * a "Call log" with the request headers, including Cookie, to request errors.
 */

const PlaywrightManager = require('../../src/playwrightManager');

const SECRET = 'eyJhbGciOiJIUzUxMiJ9.SYNTHETIC-TGC-VALUE';
const PLAYWRIGHT_ERROR = [
  'apiRequestContext.get: Timeout 30000ms exceeded.',
  'Call log:',
  '  - → GET https://site.example.edu/admin/content',
  '    - user-agent: Mozilla/5.0',
  '    - x-wdsoit-bot-bypass: true',
  `    - cookie: _ga=GA1.1; TGC=${SECRET}; SSESSabc=SYNTHETIC-DRUPAL-SESSION`,
  '    - authorization: Bearer SYNTHETIC-TOKEN'
].join('\n');

function managerWithFailingProbe() {
  const manager = new PlaywrightManager();
  manager.context = { request: { get: async () => { throw new Error(PLAYWRIGHT_ERROR); } } };
  manager.page = {};
  return manager;
}

const leaks = (text) => /SYNTHETIC|TGC=|cookie:|authorization:/i.test(String(text));

beforeEach(() => { process.env.BASE_URL = 'https://site.example.edu'; });
afterEach(() => { delete process.env.BASE_URL; vi.restoreAllMocks(); });

describe('session errors', () => {
  test('a failed probe reports the error without its headers', async () => {
    const probe = await managerWithFailingProbe().probeSession();
    expect(probe.state).toBe('uncertain');
    expect(probe.error).toMatch(/Timeout 30000ms exceeded/);
    expect(leaks(probe.error)).toBe(false);
  });

  test('the keepalive logs and status keep cookies out', async () => {
    const manager = managerWithFailingProbe();
    manager.isReady = () => true;
    manager.recoverBrowserIfGone = async () => {};
    manager.ssoSignIn = async () => ({ state: 'uncertain', step: 'skipped' });
    const logged = [];
    for (const level of ['log', 'warn', 'error']) {
      vi.spyOn(console, level).mockImplementation((...args) => logged.push(args.join(' ')));
    }
    await manager.performKeepaliveRefresh();
    expect(logged.join('\n')).toMatch(/uncertain/i);
    expect(leaks(logged.join('\n'))).toBe(false);
    expect(leaks(JSON.stringify(manager.getKeepaliveStatus()))).toBe(false);
  });

  test('an unexpected keepalive error is also cleaned before it is stored or logged', async () => {
    const manager = new PlaywrightManager();
    manager.isReady = () => true;
    manager.recoverBrowserIfGone = async () => { throw new Error(PLAYWRIGHT_ERROR); };
    const logged = [];
    for (const level of ['log', 'warn', 'error']) {
      vi.spyOn(console, level).mockImplementation((...args) => logged.push(args.join(' ')));
    }
    await manager.performKeepaliveRefresh();
    expect(leaks(logged.join('\n'))).toBe(false);
    expect(leaks(JSON.stringify(manager.getKeepaliveStatus()))).toBe(false);
  });

  test('checkAuthentication does not return the headers either', async () => {
    const manager = managerWithFailingProbe();
    manager.page = { url: () => 'about:blank', evaluate: async () => false, title: async () => '' };
    const result = await manager.checkAuthentication().catch((error) => ({ thrown: error.message }));
    expect(leaks(JSON.stringify(result))).toBe(false);
  });
});

describe('safeErrorMessage', () => {
  const { safeErrorMessage } = require('../../src/session');

  test('keeps the message and drops the call log', () => {
    expect(safeErrorMessage(new Error(PLAYWRIGHT_ERROR))).toBe('apiRequestContext.get: Timeout 30000ms exceeded.');
  });

  test('redacts cookie headers and sign-in cookies that are not in a call log', () => {
    const text = safeErrorMessage(`failed\n  - cookie: a=b\nTGC=${SECRET}; SSESSx=1 TGT-12-abc=zz`);
    expect(text).not.toMatch(/SYNTHETIC|a=b|SSESSx=1|=zz|cookie:/);
    expect(text).toMatch(/TGC=\[redacted\]/);
  });

  test('accepts strings and non-errors', () => {
    expect(safeErrorMessage('plain')).toBe('plain');
    expect(safeErrorMessage(undefined)).toBe('undefined');
  });
});
