/**
 * bsp-site with BSP_RUNTIME=native: the instance is a Node process on this
 * computer, not a container. Process start and stop are injected, except in
 * the tests at the end, which start and stop a real process. Runs on Windows.
 */

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { main } = require('../../scripts/bsp-site.js');
const { loadSite, SiteManager, startDetached, stopProcess } = require('../../src/sites');

let root;
let server;
let port;
let healthPid;
let started;
let stopped;
let alive;

function nativeEnv(apiPort, extra = []) {
  return ['BASE_URL=https://kornhauser.princeton.edu', 'BSP_RUNTIME=native', `BSP_API_PORT=${apiPort}`,
    'BSP_STORAGE_DIR=./storage/k', ...extra].join('\n');
}

function manager(options = {}) {
  return new SiteManager({
    root,
    log: () => {},
    healthWaitMs: 300,
    healthPollMs: 10,
    start: async (spec) => { started.push(spec); healthPid = 4242; return 4242; },
    stop: async (pid) => { stopped.push(pid); healthPid = null; },
    alive: () => alive,
    ...options
  });
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-native-'));
  fs.mkdirSync(path.join(root, 'node_modules', 'playwright'), { recursive: true });
  healthPid = null;
  started = [];
  stopped = [];
  alive = true;
  server = http.createServer((req, res) => {
    if (req.url === '/health') {
      if (healthPid === null) return res.writeHead(503).end('{}');
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ status: 'healthy', pid: healthPid }));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"success":true,"state":"authenticated"}');
  });
  await new Promise((resolve) => server.listen(0, resolve));
  port = server.address().port;
  fs.writeFileSync(path.join(root, '.env.k'), `${nativeEnv(port)}\n`);
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
  // Windows cannot remove a folder while a just-ended child still holds it
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

async function waitForExit(pid) {
  for (let i = 0; i < 100; i += 1) {
    try { process.kill(pid, 0); } catch { return true; }
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

describe('loadSite with BSP_RUNTIME=native', () => {
  test('needs no VNC ports and picks the platform browser', () => {
    const info = loadSite(root, 'k');
    expect(info.runtime).toBe('native');
    expect(info.channel).toBe(process.platform === 'win32' ? 'msedge' : 'chrome');
    expect(info.novncPort).toBeNull();
  });

  test('takes BSP_BROWSER_CHANNEL and rejects anything else', () => {
    fs.writeFileSync(path.join(root, '.env.k'), nativeEnv(port, ['BSP_BROWSER_CHANNEL=msedge']));
    expect(loadSite(root, 'k').channel).toBe('msedge');
    fs.writeFileSync(path.join(root, '.env.k'), nativeEnv(port, ['BSP_BROWSER_CHANNEL=firefox']));
    expect(() => loadSite(root, 'k')).toThrow(/BSP_BROWSER_CHANNEL must be chrome or msedge/);
  });

  test('rejects an unknown runtime', () => {
    fs.writeFileSync(path.join(root, '.env.k'), nativeEnv(port).replace('native', 'podman'));
    expect(() => loadSite(root, 'k')).toThrow(/BSP_RUNTIME must be docker or native/);
  });

  test('Docker sites still need their VNC ports', () => {
    fs.writeFileSync(path.join(root, '.env.k'), nativeEnv(port).replace('BSP_RUNTIME=native\n', ''));
    expect(() => loadSite(root, 'k')).toThrow(/BSP_NOVNC_PORT/);
  });
});

describe('native up and down', () => {
  test('up starts server.js with this Node, private to this computer, then signs in', async () => {
    const m = manager({ nodePath: '/opt/node26/bin/node' });
    const result = await m.up('k');
    expect(started).toHaveLength(1);
    const [spec] = started;
    expect(spec.command).toBe('/opt/node26/bin/node');
    expect(spec.args).toEqual([path.join(root, 'server.js')]);
    expect(spec.cwd).toBe(root);
    expect(spec.logFile).toBe(path.join(root, 'storage', 'k', 'bsp.log'));
    expect(spec.env).toMatchObject({
      BASE_URL: 'https://kornhauser.princeton.edu',
      PORT: String(port),
      BSP_LISTEN_HOST: '127.0.0.1',
      BSP_STORAGE_PATH: path.join(root, 'storage', 'k'),
      BSP_SHARED_PATH: path.join(root, 'storage', 'shared'),
      BSP_TMP_PATH: path.join(root, 'storage', 'k', 'tmp')
    });
    expect(['chrome', 'msedge']).toContain(spec.env.BSP_BROWSER_CHANNEL);
    expect(fs.readFileSync(path.join(root, 'storage', 'k', 'bsp.pid'), 'utf8').trim()).toBe('4242');
    expect(result.sso.body.state).toBe('authenticated');
  });

  test('up leaves a running instance alone, so it is safe to rerun', async () => {
    healthPid = 777;
    await manager().up('k');
    expect(started).toHaveLength(0);
  });

  test('up says how to install dependencies when they are missing', async () => {
    fs.rmSync(path.join(root, 'node_modules'), { recursive: true });
    await expect(manager().up('k')).rejects.toThrow(/npm ci.*PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1/s);
  });

  test('up fails at once, with the log, when the server exits while starting', async () => {
    const m = manager({
      start: async ({ logFile }) => { fs.writeFileSync(logFile, 'Configuration error: BASE_URL is required\n'); return 99; }
    });
    alive = false;
    await expect(m.up('k')).rejects.toThrow(/stopped while starting[\s\S]*BASE_URL is required/);
  });

  test('down stops the process it started and removes the PID file', async () => {
    const m = manager();
    await m.up('k');
    await m.down('k');
    expect(stopped).toEqual([4242]);
    expect(fs.existsSync(path.join(root, 'storage', 'k', 'bsp.pid'))).toBe(false);
  });

  test('down never stops a process it did not start', async () => {
    const m = manager();
    await m.up('k');
    healthPid = 5555; // a different program now answers on the port
    await expect(m.down('k')).rejects.toThrow(/answered by process 5555, not 4242/);
    expect(stopped).toEqual([]);
  });

  test('down with a stale PID file and nothing running cleans up and stops nothing', async () => {
    fs.mkdirSync(path.join(root, 'storage', 'k'), { recursive: true });
    fs.writeFileSync(path.join(root, 'storage', 'k', 'bsp.pid'), '31337\n');
    await manager().down('k');
    expect(stopped).toEqual([]);
    expect(fs.existsSync(path.join(root, 'storage', 'k', 'bsp.pid'))).toBe(false);
  });

  test('--dry-run starts and stops nothing and writes nothing', async () => {
    const lines = [];
    const run = (argv) => main(argv, { root, log: (l) => lines.push(l), env: {} });
    await run(['--dry-run', 'up', 'k']);
    await run(['--dry-run', 'down', 'k']);
    expect(lines.join('\n')).toMatch(/would start: .*server\.js/);
    expect(lines.join('\n')).toMatch(/would stop the process/);
    expect(fs.existsSync(path.join(root, 'storage'))).toBe(false);
  });

  test('login points at the window on this computer, not noVNC', async () => {
    const lines = [];
    healthPid = 1;
    await main(['login', 'k'], { root, log: (l) => lines.push(l), env: {} });
    expect(lines.join('\n')).toMatch(/in the browser window that opened/);
    expect(lines.join('\n')).not.toMatch(/vnc/i);
  });
});

describe('real processes', () => {
  test('startDetached runs a program in the background with its output in a log', async () => {
    const logFile = path.join(root, 'child.log');
    const pid = await startDetached({
      command: process.execPath,
      args: ['-e', 'console.log("hello " + process.env.BSP_MARK)'],
      env: { ...process.env, BSP_MARK: 'from-test' },
      cwd: root,
      logFile
    });
    expect(Number.isInteger(pid)).toBe(true);
    for (let i = 0; i < 100 && !fs.readFileSync(logFile, 'utf8').includes('hello'); i += 1) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(fs.readFileSync(logFile, 'utf8')).toContain('hello from-test');
    expect(await waitForExit(pid)).toBe(true);
  });

  test('stopProcess ends a running process', async () => {
    const pid = await startDetached({
      command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'], env: process.env, cwd: root,
      logFile: path.join(root, 'idle.log')
    });
    await stopProcess(pid);
    expect(await waitForExit(pid)).toBe(true);
  });

  test('on Windows, stopProcess ends the whole tree with taskkill and no shell', async () => {
    const calls = [];
    await stopProcess(1234, { platform: 'win32', exec: async (cmd, args, opts) => { calls.push({ cmd, args, opts }); return 0; } });
    expect(calls).toEqual([{ cmd: 'taskkill', args: ['/PID', '1234', '/T', '/F'], opts: { stdio: 'ignore' } }]);
  });

  test('stopProcess refuses anything but a positive process id', async () => {
    await expect(stopProcess(0)).rejects.toThrow(/not a process id/);
    await expect(stopProcess('12; rm -rf /')).rejects.toThrow(/not a process id/);
  });
});
