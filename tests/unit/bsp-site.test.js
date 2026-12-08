/**
 * scripts/bsp-site.js (and the bash wrapper scripts/bsp-site), run against a
 * stand-in BSP API on localhost and a recorded docker-compose. Each test uses
 * a throwaway project folder for env files and storage. Everything except the
 * bash wrapper test runs on Windows too.
 */

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { main } = require('../../scripts/bsp-site.js');
const { parseEnvFile, loadSite, SiteManager } = require('../../src/sites');

const WRAPPER = path.join(__dirname, '..', '..', 'scripts', 'bsp-site');

let root;
let server;
let port;
let requests;
let health;
let replies;
let exec;
let execCalls;

function siteEnv(apiPort, host = 'orfe.princeton.edu', storage = './storage/orfe') {
  return [
    `BASE_URL=https://${host}`,
    `BSP_API_PORT=${apiPort}`, 'BSP_NOVNC_PORT=8081', 'BSP_VNC_PORT=5901',
    `BSP_STORAGE_DIR=${storage}`, 'BSP_TMP_DIR=./tmp/orfe'
  ].join('\n');
}

async function run(args, { env = {} } = {}) {
  const lines = [];
  let code;
  let error;
  try {
    code = await main(args, {
      root,
      log: (line) => lines.push(line),
      env: { BSP_SITE_HEALTH_WAIT_MS: '300', BSP_SITE_HEALTH_POLL_MS: '20', ...env },
      exec
    });
  } catch (err) {
    error = err;
  }
  return { code, error, out: lines.join('\n'), execCalls };
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-site-'));
  fs.writeFileSync(path.join(root, 'docker-compose.yml'), 'services: {}\n');
  requests = [];
  health = true;
  replies = {};
  execCalls = [];
  exec = async (command, args, options) => {
    execCalls.push({ command, args, envFile: options.env.BSP_ENV_FILE });
    return 0;
  };
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/health') {
        res.writeHead(health ? 200 : 503).end('{}');
        return;
      }
      requests.push({ method: req.method, url: req.url, body, type: req.headers['content-type'] });
      const [status, reply] = replies[`${req.method} ${req.url}`] || [200, { success: true }];
      res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply));
    });
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  fs.writeFileSync(path.join(root, '.env.orfe'), `${siteEnv(port)}\n`);
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});

describe('bsp-site', () => {
  test('up starts the site as its own Compose project and signs in from shared cookies', async () => {
    const result = await run(['up', 'orfe']);
    expect(result.error).toBeUndefined();
    expect(result.code).toBe(0);
    expect(execCalls).toEqual([{
      command: 'docker-compose',
      args: ['-p', 'bsp-orfe', '--env-file', path.join(root, '.env.orfe'), '-f', path.join(root, 'docker-compose.yml'), 'up', '-d', '--build'],
      envFile: path.join(root, '.env.orfe')
    }]);
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual(['POST /login/sso']);
    expect(fs.existsSync(path.join(root, 'storage', 'orfe'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'storage', 'shared'))).toBe(true);
  });

  test('up loads a saved session first, and is safe to run again', async () => {
    fs.mkdirSync(path.join(root, 'storage', 'orfe'), { recursive: true });
    fs.writeFileSync(path.join(root, 'storage', 'orfe', 'storageState.json'), '{}');
    expect((await run(['up', 'orfe'])).code).toBe(0);
    expect((await run(['up', 'orfe'])).code).toBe(0);
    expect(requests.map((r) => r.url)).toEqual(['/login/load', '/login/sso', '/login/load', '/login/sso']);
    expect(execCalls).toHaveLength(2);
  });

  test('up tells the user when a person must sign in', async () => {
    replies['POST /login/sso'] = [409, { success: false, session: { state: 'needs-login' } }];
    const result = await run(['up', 'orfe']);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/needs-login/);
    expect(result.out).toMatch(/A person needs to sign in: node scripts\/bsp-site\.js login orfe/);
  });

  test('--dry-run prints the commands and changes nothing', async () => {
    const result = await run(['--dry-run', 'up', 'orfe']);
    expect(result.code).toBe(0);
    expect(execCalls).toEqual([]);
    expect(requests).toEqual([]);
    expect(result.out).toMatch(/would run: docker-compose -p bsp-orfe/);
    expect(result.out).toMatch(/would call: POST http:\/\/localhost:\d+\/login\/sso/);
    expect(fs.existsSync(path.join(root, 'storage'))).toBe(false);
  });

  test('--dry-run call sends nothing', async () => {
    const result = await run(['--dry-run', 'call', 'orfe', 'PUT', '/redirects', '{"source":"/a","destination":"/b"}']);
    expect(result.code).toBe(0);
    expect(requests).toEqual([]);
    expect(result.out).toMatch(/would call: PUT http:\/\/localhost:\d+\/redirects \{"source":"\/a","destination":"\/b"\}/);
  });

  test('down stops only that site', async () => {
    expect((await run(['down', 'orfe'])).code).toBe(0);
    expect(execCalls.map((c) => c.args.slice(0, 2).concat(c.args.slice(-1)))).toEqual([['-p', 'bsp-orfe', 'down']]);
  });

  test('a failing docker-compose fails the command', async () => {
    exec = async () => 3;
    const result = await run(['up', 'orfe']);
    expect(result.error.message).toMatch(/docker-compose up -d --build failed for orfe \(exit 3\)/);
    expect(requests).toEqual([]);
  });

  test('sso, save and login call the site instance', async () => {
    await run(['sso', 'orfe']);
    await run(['save', 'orfe']);
    const login = await run(['login', 'orfe']);
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      'POST /login/sso', 'POST /login/save', 'POST /login/interactive', 'POST /login/navigate'
    ]);
    expect(login.out).toMatch(/localhost:8081\/vnc\.html/);
  });

  test('call sends JSON and exits 1 on an HTTP error', async () => {
    replies['PUT /redirects'] = [422, { success: false, error: 'Path is required' }];
    const ok = await run(['call', 'orfe', 'get', '/content?limit=5']);
    expect(ok.code).toBe(0);
    const bad = await run(['call', 'orfe', 'PUT', '/redirects', '{"source":"/a"}']);
    expect(bad.code).toBe(1);
    expect(bad.out).toMatch(/Path is required/);
    expect(requests).toEqual([
      { method: 'GET', url: '/content?limit=5', body: '', type: undefined },
      { method: 'PUT', url: '/redirects', body: '{"source":"/a"}', type: 'application/json' }
    ]);
  });

  test('call reads the body from a file, which avoids shell quoting on Windows', async () => {
    const file = path.join(root, 'body.json');
    fs.writeFileSync(file, '{"title": "It\'s \\"quoted\\""}');
    expect((await run(['call', 'orfe', 'PUT', '/content/12', '--body-file', file])).code).toBe(0);
    expect(JSON.parse(requests[0].body)).toEqual({ title: 'It\'s "quoted"' });
  });

  test('list and status cover every site env file', async () => {
    fs.writeFileSync(path.join(root, '.env.kornhauser'), siteEnv(1, 'kornhauser.princeton.edu', './storage/kornhauser'));
    fs.writeFileSync(path.join(root, '.env'), 'BASE_URL=https://ignored.example\n');
    fs.writeFileSync(path.join(root, '.env.Bad_Name'), siteEnv(2));
    replies['GET /session/keepalive/status'] = [200, { session: { state: 'authenticated', step: 'probe HTTP 200' } }];
    const list = await run(['list']);
    expect(list.out.split('\n').map((line) => line.split(/\s+/)[0])).toEqual(['kornhauser', 'orfe']);

    const status = await run(['status']);
    expect(status.code).toBe(0);
    expect(status.out).toMatch(/kornhauser: not running/);
    expect(status.out).toMatch(/orfe: authenticated \(probe HTTP 200\)/);
  });

  test('a call to a stopped instance says how to start it', async () => {
    fs.writeFileSync(path.join(root, '.env.orfe'), siteEnv(1));
    const result = await run(['call', 'orfe', 'GET', '/health']);
    expect(result.error.message).toMatch(/no BSP instance answered on port 1.*bsp-site\.js up orfe.*sandbox/);
  });

  test.each([
    [['up', 'Bad_Name'], /lowercase letters, digits and dashes/],
    [['up', '../etc'], /lowercase letters, digits and dashes/],
    [['up', 'missing'], /no env file for "missing"/],
    [['up'], /usage: bsp-site up <site>/],
    [['status', 'a', 'b'], /usage: bsp-site status/],
    [['call', 'orfe', 'PATCH', '/x'], /method must be one of/],
    [['call', 'orfe', 'GET', 'http://evil.example/'], /path must start with a single \//],
    [['call', 'orfe', 'GET', '//evil.example/'], /path must start with a single \//],
    [['call', 'orfe', 'PUT', '/x', '{not json'], /not valid JSON/],
    [['call', 'orfe', 'PUT', '/x', '{}', 'extra'], /one argument, or use --body-file/],
    [['frobnicate'], /unknown command/]
  ])('%j fails clearly', async (args, message) => {
    const result = await run(args);
    expect(result.error.message).toMatch(message);
    expect(execCalls).toEqual([]);
    expect(requests).toEqual([]);
  });

  test('refuses a site file without its own ports and storage', async () => {
    fs.writeFileSync(path.join(root, '.env.orfe'), 'BASE_URL=https://orfe.princeton.edu\nBSP_API_PORT=3001\n');
    const result = await run(['up', 'orfe']);
    expect(result.error.message).toMatch(/must set BSP_NOVNC_PORT/);
    expect(execCalls).toEqual([]);
  });

  test('refuses a non-numeric port', async () => {
    fs.writeFileSync(path.join(root, '.env.orfe'), siteEnv('30a1'));
    expect((await run(['up', 'orfe'])).error.message).toMatch(/needs a numeric BSP_API_PORT/);
  });

  test('fails when the instance never becomes healthy', async () => {
    health = false;
    const result = await run(['up', 'orfe']);
    expect(result.error.message).toMatch(/did not become healthy/);
  });

  test('rejects an invalid health wait setting', async () => {
    const result = await run(['list'], { env: { BSP_SITE_HEALTH_WAIT_MS: 'soon' } });
    expect(result.error.message).toMatch(/BSP_SITE_HEALTH_WAIT_MS must be a positive whole number/);
  });

  test('--help prints the usage', async () => {
    const result = await run(['--help']);
    expect(result.out).toMatch(/^Usage: node scripts\/bsp-site\.js/);
    expect(result.out).toMatch(/call <site> <METHOD> <path>/);
  });

  test.skipIf(process.platform === 'win32')('the bash wrapper runs the Node script with its arguments', () => {
    const result = spawnSync(WRAPPER, ['--dry-run', 'down', 'orfe'], { encoding: 'utf8', cwd: root });
    // The wrapper runs the repo's own script, so it uses the repo's env files; a
    // missing one still proves the arguments reached the Node script.
    expect(`${result.stdout}${result.stderr}`).toMatch(/would run: docker-compose -p bsp-orfe .* down|no env file for "orfe"/);
    const help = spawnSync(WRAPPER, ['--help'], { encoding: 'utf8' });
    expect(help.status).toBe(0);
    expect(help.stdout).toMatch(/^Usage: node scripts\/bsp-site\.js/);
  });
});

describe('parseEnvFile and loadSite', () => {
  test('reads KEY=value text without running it, including Windows line endings', () => {
    expect(parseEnvFile('# note\r\nA=1\r\nB="two words"\r\nC=\'x=y\'\r\n$(rm -rf /)\r\nA=ignored\r\n')).toEqual({
      A: '1', B: 'two words', C: 'x=y'
    });
  });

  test('resolves storage relative to the project folder', () => {
    const info = loadSite(root, 'orfe');
    expect(info.storageDir).toBe(path.join(root, 'storage', 'orfe'));
    expect(info.apiPort).toBe(port);
  });
});

describe('SiteManager', () => {
  test('passes each argument to docker-compose separately, without a shell', async () => {
    fs.writeFileSync(path.join(root, '.env.orfe'), siteEnv(port, 'orfe.princeton.edu', './storage/a b;echo x'));
    const calls = [];
    const manager = new SiteManager({ root, exec: async (cmd, args) => { calls.push(args); return 0; }, log: () => {}, healthPollMs: 1 });
    await manager.up('orfe');
    expect(fs.existsSync(path.join(root, 'storage', 'a b;echo x'))).toBe(true);
    expect(calls[0]).toContain(path.join(root, '.env.orfe'));
  });
});
