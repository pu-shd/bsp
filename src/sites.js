/**
 * One BSP instance per Drupal site, managed from Node so it runs the same on
 * macOS, Linux and Windows (PowerShell, no bash).
 *
 * Each site has an env file, .env.<site>. By default it runs as its own
 * Compose project, bsp-<site>. With BSP_RUNTIME=native it runs as a Node
 * process on this computer that drives the installed Chrome or Edge, with no
 * Docker. Env files are parsed as KEY=value text and never executed. Programs
 * are started without a shell, so no value reaches one.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { BROWSER_CHANNELS, defaultChannel } = require('./runtime');

const SITE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const RUNTIMES = ['docker', 'native'];
const REQUIRED_KEYS = {
  docker: ['BASE_URL', 'BSP_API_PORT', 'BSP_NOVNC_PORT', 'BSP_VNC_PORT', 'BSP_STORAGE_DIR'],
  native: ['BASE_URL', 'BSP_API_PORT', 'BSP_STORAGE_DIR']
};
const PORT_KEYS = {
  docker: ['BSP_API_PORT', 'BSP_NOVNC_PORT', 'BSP_VNC_PORT'],
  native: ['BSP_API_PORT']
};
const PID_FILE = 'bsp.pid';
const LOG_FILE = 'bsp.log';
const METHODS = new Set(['GET', 'POST', 'PUT', 'DELETE']);

class SiteError extends Error {}

/** Parse KEY=value lines. Comments and blank lines are skipped; one pair of matching quotes is removed. */
function parseEnvFile(text) {
  const values = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    if (!(key in values)) values[key] = value;
  }
  return values;
}

function checkSiteName(site) {
  if (typeof site !== 'string' || !SITE_NAME.test(site)) {
    throw new SiteError(`site names are lowercase letters, digits and dashes: "${site}"`);
  }
}

/** Read and check a site's env file. */
function loadSite(root, site) {
  checkSiteName(site);
  const file = path.join(root, `.env.${site}`);
  if (!fs.existsSync(file)) throw new SiteError(`no env file for "${site}" (expected ${file})`);
  const env = parseEnvFile(fs.readFileSync(file, 'utf8'));
  const runtime = env.BSP_RUNTIME || 'docker';
  if (!RUNTIMES.includes(runtime)) throw new SiteError(`${file}: BSP_RUNTIME must be ${RUNTIMES.join(' or ')}`);
  for (const key of REQUIRED_KEYS[runtime]) {
    if (!env[key]) throw new SiteError(`${file} must set ${key} (each site needs its own ports and storage)`);
  }
  const channel = env.BSP_BROWSER_CHANNEL || (runtime === 'native' ? defaultChannel() : null);
  if (channel !== null && !BROWSER_CHANNELS.includes(channel)) {
    throw new SiteError(`${file}: BSP_BROWSER_CHANNEL must be ${BROWSER_CHANNELS.join(' or ')}`);
  }
  for (const key of PORT_KEYS[runtime]) {
    const port = Number(env[key]);
    if (!/^\d+$/.test(env[key]) || port < 1 || port > 65535) {
      throw new SiteError(`${file} needs a numeric ${key}`);
    }
  }
  const storageDir = path.resolve(root, env.BSP_STORAGE_DIR);
  return {
    site,
    file,
    env,
    baseUrl: env.BASE_URL,
    apiPort: Number(env.BSP_API_PORT),
    novncPort: runtime === 'docker' ? Number(env.BSP_NOVNC_PORT) : null,
    storageDir,
    runtime,
    channel
  };
}

/** Sites with a valid-looking .env.<site> file, sorted by name. */
function listSites(root) {
  return fs.readdirSync(root)
    .filter((name) => name.startsWith('.env.') && SITE_NAME.test(name.slice(5)))
    .map((name) => {
      const env = parseEnvFile(fs.readFileSync(path.join(root, name), 'utf8'));
      return { site: name.slice(5), baseUrl: env.BASE_URL || '', apiPort: env.BSP_API_PORT || '?' };
    })
    .sort((a, b) => a.site.localeCompare(b.site));
}

function composeArgs(root, info, ...args) {
  return ['-p', `bsp-${info.site}`, '--env-file', info.file, '-f', path.join(root, 'docker-compose.yml'), ...args];
}

/**
 * Start the API server as a background process that outlives this command.
 * Output goes to logFile. Resolves with the child's PID.
 */
function startDetached({ command, args, env, cwd, logFile }) {
  return new Promise((resolve, reject) => {
    const out = fs.openSync(logFile, 'a');
    const child = spawn(command, args, {
      cwd, env, detached: true, shell: false, windowsHide: true, stdio: ['ignore', out, out]
    });
    fs.closeSync(out);
    child.on('error', reject);
    child.on('spawn', () => {
      child.unref();
      resolve(child.pid);
    });
  });
}

/**
 * Stop a native instance. POSIX: SIGTERM, which the server handles by closing
 * the browser. Windows has no SIGTERM, so taskkill ends the process tree,
 * the browser included.
 */
async function stopProcess(pid, { platform = process.platform, exec = runProgram } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) throw new SiteError(`not a process id: ${pid}`);
  if (platform === 'win32') {
    const code = await exec('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    if (code !== 0) throw new SiteError(`taskkill could not stop process ${pid} (exit ${code})`);
    return;
  }
  process.kill(pid, 'SIGTERM');
}

/** Whether a process with this id exists. EPERM means it exists but belongs to someone else. */
function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function logTail(file, lines = 20) {
  try {
    return fs.readFileSync(file, 'utf8').trimEnd().split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '(no log)';
  }
}

/** Run a program without a shell, inheriting stdio. Resolves with its exit code. */
function runProgram(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', shell: false, ...options });
    child.on('error', (error) => {
      reject(error.code === 'ENOENT' ? new SiteError(`${command} was not found; install Docker with docker-compose`) : error);
    });
    child.on('exit', (code) => resolve(code ?? 1));
  });
}

class SiteManager {
  constructor({
    root,
    dryRun = false,
    log = console.log,
    exec = runProgram,
    fetchImpl = globalThis.fetch,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    healthWaitMs = 120000,
    healthPollMs = 2000,
    start = startDetached,
    stop = (pid) => stopProcess(pid, { exec }),
    nodePath = process.execPath,
    alive = isAlive
  }) {
    Object.assign(this, { root, dryRun, log, exec, fetchImpl, sleep, healthWaitMs, healthPollMs, start, stop, nodePath, alive });
  }

  /** The environment a native instance runs with: the site's env file, then BSP's own settings. */
  nativeEnv(info) {
    return {
      ...process.env,
      ...info.env,
      PORT: String(info.apiPort),
      BSP_LISTEN_HOST: '127.0.0.1',
      BSP_BROWSER_CHANNEL: info.channel,
      BSP_STORAGE_PATH: info.storageDir,
      BSP_SHARED_PATH: path.join(this.root, 'storage', 'shared'),
      BSP_TMP_PATH: path.join(info.storageDir, 'tmp'),
      BSP_ENV_FILE: info.file,
      NODE_ENV: 'development'
    };
  }

  /** The /health reply, or null when nothing answers. */
  async health(info) {
    try {
      const response = await this.fetchImpl(`http://localhost:${info.apiPort}/health`);
      return response.ok ? await response.json() : null;
    } catch {
      return null;
    }
  }

  readPid(info) {
    try {
      const pid = Number(fs.readFileSync(path.join(info.storageDir, PID_FILE), 'utf8').trim());
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    } catch {
      return null;
    }
  }

  async startNative(info) {
    const server = path.join(this.root, 'server.js');
    const pidFile = path.join(info.storageDir, PID_FILE);
    const logFile = path.join(info.storageDir, LOG_FILE);
    if (this.dryRun) {
      this.log(`would start: ${this.nodePath} ${server} (${info.channel}, port ${info.apiPort}, log ${logFile})`);
      return null;
    }
    if (!fs.existsSync(path.join(this.root, 'node_modules', 'playwright'))) {
      throw new SiteError('dependencies are missing. In the BSP folder run: npm ci ' +
        '(set PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 first; native mode uses the installed browser)');
    }
    if (await this.health(info)) {
      this.log(`${info.site} is already running on port ${info.apiPort}`);
      return null;
    }
    fs.mkdirSync(path.join(info.storageDir, 'tmp'), { recursive: true });
    const pid = await this.start({
      command: this.nodePath, args: [server], env: this.nativeEnv(info), cwd: this.root, logFile
    });
    fs.writeFileSync(pidFile, `${pid}\n`);
    this.log(`started ${info.site} (process ${pid}, ${info.channel}); log: ${logFile}`);
    return pid;
  }

  async stopNative(info) {
    const pidFile = path.join(info.storageDir, PID_FILE);
    if (this.dryRun) {
      this.log(`would stop the process in ${pidFile}`);
      return;
    }
    const pid = this.readPid(info);
    const health = await this.health(info);
    if (pid === null) {
      if (health) throw new SiteError(`something answers on port ${info.apiPort}, but ${pidFile} is missing; stop it yourself`);
      this.log(`${info.site} is not running`);
      return;
    }
    // Only stop the process this command started: a stale PID may now belong to another program
    if (!health || health.pid !== pid) {
      fs.rmSync(pidFile, { force: true });
      if (health) {
        throw new SiteError(`port ${info.apiPort} is answered by process ${health.pid ?? 'unknown'}, not ${pid}; stop it yourself`);
      }
      this.log(`${info.site} is not running (removed a stale ${PID_FILE})`);
      return;
    }
    await this.stop(pid);
    fs.rmSync(pidFile, { force: true });
    this.log(`stopped ${info.site} (process ${pid})`);
  }

  async compose(info, ...args) {
    const argv = composeArgs(this.root, info, ...args);
    if (this.dryRun) {
      this.log(`would run: docker-compose ${argv.join(' ')}`);
      return;
    }
    const code = await this.exec('docker-compose', argv, { env: { ...process.env, BSP_ENV_FILE: info.file } });
    if (code !== 0) throw new SiteError(`docker-compose ${args.join(' ')} failed for ${info.site} (exit ${code})`);
  }

  /** Call one BSP API endpoint. Returns { status, body } with body parsed as JSON when possible. */
  async api(info, method, apiPath, body) {
    const url = `http://localhost:${info.apiPort}${apiPath}`;
    if (this.dryRun) {
      this.log(`would call: ${method} ${url}${body === undefined ? '' : ` ${JSON.stringify(body)}`}`);
      return { status: 0, body: null };
    }
    let response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
    } catch (error) {
      throw new SiteError(
        `no BSP instance answered on port ${info.apiPort} (${error.cause?.code || error.message}). ` +
        `Start it with: node scripts/bsp-site.js up ${info.site}. If it is running, your sandbox may be blocking localhost.`
      );
    }
    const text = await response.text();
    let parsed = text;
    try { parsed = JSON.parse(text); } catch { /* keep text */ }
    return { status: response.status, body: parsed };
  }

  async isHealthy(info) {
    try {
      const response = await this.fetchImpl(`http://localhost:${info.apiPort}/health`);
      return response.ok;
    } catch {
      return false;
    }
  }

  /** Wait for /health. With a pid, fail at once (showing the log's end) if that process exits. */
  async waitHealthy(info, pid = null) {
    if (this.dryRun) {
      this.log(`would wait for http://localhost:${info.apiPort}/health`);
      return;
    }
    const deadline = Date.now() + this.healthWaitMs;
    for (;;) {
      if (await this.isHealthy(info)) return;
      if (pid !== null && !this.alive(pid)) {
        throw new SiteError(`${info.site} stopped while starting. End of ${path.join(info.storageDir, LOG_FILE)}:\n` +
          logTail(path.join(info.storageDir, LOG_FILE)));
      }
      if (Date.now() >= deadline) throw new SiteError(`instance on port ${info.apiPort} did not become healthy`);
      await this.sleep(this.healthPollMs);
    }
  }

  /** Start the instance, load its saved session, then confirm or sign in from shared provider cookies. */
  async up(site) {
    const info = loadSite(this.root, site);
    const shared = path.join(this.root, 'storage', 'shared');
    if (this.dryRun) {
      this.log(`would create: ${info.storageDir}`);
      this.log(`would create: ${shared}`);
    } else {
      fs.mkdirSync(info.storageDir, { recursive: true });
      fs.mkdirSync(shared, { recursive: true });
    }
    let pid = null;
    if (info.runtime === 'native') pid = await this.startNative(info);
    else await this.compose(info, 'up', '-d', '--build');
    await this.waitHealthy(info, pid);
    const results = {};
    if (fs.existsSync(path.join(info.storageDir, 'storageState.json'))) {
      results.load = await this.api(info, 'POST', '/login/load');
    }
    results.sso = await this.api(info, 'POST', '/login/sso');
    return { info, ...results };
  }

  async down(site) {
    const info = loadSite(this.root, site);
    if (info.runtime === 'native') await this.stopNative(info);
    else await this.compose(info, 'down');
    return { info };
  }

  async post(site, endpoint) {
    const info = loadSite(this.root, site);
    return { info, result: await this.api(info, 'POST', endpoint) };
  }

  /** Open the login page in the instance's browser; a person finishes in noVNC, or in the window natively. */
  async login(site) {
    const info = loadSite(this.root, site);
    const interactive = await this.api(info, 'POST', '/login/interactive');
    const navigate = await this.api(info, 'POST', '/login/navigate');
    const novncUrl = info.runtime === 'docker' ? `http://localhost:${info.novncPort}/vnc.html` : null;
    return { info, interactive, navigate, novncUrl };
  }

  /** Keepalive status of one site, or null when the instance does not answer. */
  async status(site) {
    const info = loadSite(this.root, site);
    if (this.dryRun) return { info, result: await this.api(info, 'GET', '/session/keepalive/status') };
    try {
      return { info, result: await this.api(info, 'GET', '/session/keepalive/status') };
    } catch {
      return { info, result: null };
    }
  }

  /** Call any API path on a site's instance. */
  async call(site, method, apiPath, body) {
    const info = loadSite(this.root, site);
    const verb = String(method).toUpperCase();
    if (!METHODS.has(verb)) throw new SiteError(`method must be one of ${[...METHODS].join(', ')}: "${method}"`);
    if (typeof apiPath !== 'string' || !apiPath.startsWith('/') || apiPath.startsWith('//') || /[\s\\]/.test(apiPath)) {
      throw new SiteError(`path must start with a single / and contain no spaces or backslashes: "${apiPath}"`);
    }
    return { info, result: await this.api(info, verb, apiPath, body) };
  }
}

module.exports = {
  SiteManager, SiteError, parseEnvFile, loadSite, listSites, composeArgs, runProgram, startDetached, stopProcess, SITE_NAME
};
