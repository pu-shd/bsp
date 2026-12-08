/**
 * scripts/bsp-site, run against stub docker-compose and curl commands that
 * record their arguments. The script is copied into a temporary project so
 * its env files and storage folders are throwaway.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'bsp-site');

let root;
let bin;
let log;

function writeStub(name, body) {
  const file = path.join(bin, name);
  fs.writeFileSync(file, `#!/usr/bin/env bash\nprintf '%s\\n' "${name} $*" >> "${log}"\n${body}\n`, { mode: 0o755 });
}

function run(args, { curlFails = false } = {}) {
  writeStub('curl', curlFails ? 'exit 7' : 'echo \'{"success":true}\'');
  const result = spawnSync(path.join(root, 'scripts', 'bsp-site'), args, {
    encoding: 'utf8',
    env: { PATH: `${bin}:/usr/bin:/bin`, HOME: root }
  });
  return { ...result, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [] };
}

const SITE_ENV = [
  'BASE_URL=https://orfe.princeton.edu',
  'BSP_API_PORT=3001', 'BSP_NOVNC_PORT=8081', 'BSP_VNC_PORT=5901',
  'BSP_STORAGE_DIR=./storage/orfe', 'BSP_TMP_DIR=./tmp/orfe'
].join('\n');

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-site-'));
  bin = path.join(root, 'bin');
  log = path.join(root, 'calls.log');
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.mkdirSync(bin);
  fs.copyFileSync(SCRIPT, path.join(root, 'scripts', 'bsp-site'));
  fs.chmodSync(path.join(root, 'scripts', 'bsp-site'), 0o755);
  fs.writeFileSync(path.join(root, 'docker-compose.yml'), 'services: {}\n');
  fs.writeFileSync(path.join(root, '.env.orfe'), `${SITE_ENV}\n`);
  writeStub('docker-compose', 'exit 0');
  writeStub('sleep', 'exit 0');
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('bsp-site', () => {
  test('up starts the site as its own Compose project and signs in from shared cookies', () => {
    const result = run(['up', 'orfe']);
    expect(result.status).toBe(0);
    expect(result.calls[0]).toBe(
      `docker-compose -p bsp-orfe --env-file ${root}/.env.orfe -f ${root}/docker-compose.yml up -d --build`
    );
    expect(result.calls).toContain('curl -sf http://localhost:3001/health');
    expect(result.calls.at(-1)).toBe('curl -sS -X POST -H Content-Type: application/json http://localhost:3001/login/sso');
    expect(result.calls.some(call => call.includes('/login/load'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'storage', 'orfe'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'storage', 'shared'))).toBe(true);
  });

  test('up loads a saved session first, and is safe to run again', () => {
    fs.mkdirSync(path.join(root, 'storage', 'orfe'), { recursive: true });
    fs.writeFileSync(path.join(root, 'storage', 'orfe', 'storageState.json'), '{}');
    expect(run(['up', 'orfe']).status).toBe(0);
    const again = run(['up', 'orfe']);
    expect(again.status).toBe(0);
    const loads = again.calls.filter(call => call.endsWith('/login/load'));
    expect(loads).toHaveLength(2);
  });

  test('--dry-run prints the commands and changes nothing', () => {
    const result = run(['--dry-run', 'up', 'orfe']);
    expect(result.status).toBe(0);
    expect(result.calls).toEqual([]);
    expect(result.stdout).toMatch(/would run: docker-compose -p bsp-orfe/);
    expect(result.stdout).toMatch(/would run: curl .*\/login\/sso/);
    expect(fs.existsSync(path.join(root, 'storage'))).toBe(false);
  });

  test('down stops only that site', () => {
    const result = run(['down', 'orfe']);
    expect(result.status).toBe(0);
    expect(result.calls).toEqual([`docker-compose -p bsp-orfe --env-file ${root}/.env.orfe -f ${root}/docker-compose.yml down`]);
  });

  test('sso, save and login call the site instance', () => {
    expect(run(['sso', 'orfe']).calls.at(-1)).toMatch(/POST .*localhost:3001\/login\/sso$/);
    expect(run(['save', 'orfe']).calls.at(-1)).toMatch(/POST .*localhost:3001\/login\/save$/);
    const login = run(['login', 'orfe']);
    expect(login.calls.slice(-2).map(c => c.split('/').pop())).toEqual(['interactive', 'navigate']);
    expect(login.stdout).toMatch(/localhost:8081\/vnc\.html/);
  });

  test('list and status cover every site env file', () => {
    fs.writeFileSync(path.join(root, '.env.kornhauser'), SITE_ENV.replace('3001', '3002').replace('orfe.', 'kornhauser.'));
    fs.writeFileSync(path.join(root, '.env'), 'BASE_URL=https://ignored.example\n');
    const list = run(['list']);
    expect(list.stdout.trim().split('\n').map(line => line.split(/\s+/)[0])).toEqual(['kornhauser', 'orfe']);

    const status = run(['status'], { curlFails: true });
    expect(status.status).toBe(0);
    expect(status.stdout).toMatch(/kornhauser: not running/);
    expect(status.stdout).toMatch(/orfe: not running/);
  });

  test.each([
    [['up', 'Bad_Name'], /lowercase letters, digits and dashes/],
    [['up', 'missing'], /no env file for "missing"/],
    [['up'], /usage: bsp-site up <site>/],
    [['frobnicate'], /unknown command/]
  ])('%j fails clearly', (args, message) => {
    const result = run(args);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(message);
    expect(result.calls).toEqual([]);
  });

  test('refuses a site file without its own ports and storage', () => {
    fs.writeFileSync(path.join(root, '.env.orfe'), 'BASE_URL=https://orfe.princeton.edu\nBSP_API_PORT=3001\n');
    const result = run(['up', 'orfe']);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/must set BSP_NOVNC_PORT/);
    expect(result.calls).toEqual([]);
  });

  test('fails when the instance never becomes healthy', () => {
    const result = run(['up', 'orfe'], { curlFails: true });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/did not become healthy/);
  });
});
