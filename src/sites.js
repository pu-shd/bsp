/**
 * One BSP instance per Drupal site, managed from Node so it runs the same on
 * macOS, Linux and Windows (PowerShell, no bash).
 *
 * Each site has an env file, .env.<site>, and runs as its own Compose project,
 * bsp-<site>. Env files are parsed as KEY=value text and never executed.
 * docker-compose is started without a shell, so no value reaches one.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const SITE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const REQUIRED_KEYS = ['BASE_URL', 'BSP_API_PORT', 'BSP_NOVNC_PORT', 'BSP_VNC_PORT', 'BSP_STORAGE_DIR'];
const PORT_KEYS = ['BSP_API_PORT', 'BSP_NOVNC_PORT', 'BSP_VNC_PORT'];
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
  for (const key of REQUIRED_KEYS) {
    if (!env[key]) throw new SiteError(`${file} must set ${key} (each site needs its own ports and storage)`);
  }
  for (const key of PORT_KEYS) {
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
    novncPort: Number(env.BSP_NOVNC_PORT),
    storageDir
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
    healthPollMs = 2000
  }) {
    Object.assign(this, { root, dryRun, log, exec, fetchImpl, sleep, healthWaitMs, healthPollMs });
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

  async waitHealthy(info) {
    if (this.dryRun) {
      this.log(`would wait for http://localhost:${info.apiPort}/health`);
      return;
    }
    const deadline = Date.now() + this.healthWaitMs;
    for (;;) {
      if (await this.isHealthy(info)) return;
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
    await this.compose(info, 'up', '-d', '--build');
    await this.waitHealthy(info);
    const results = {};
    if (fs.existsSync(path.join(info.storageDir, 'storageState.json'))) {
      results.load = await this.api(info, 'POST', '/login/load');
    }
    results.sso = await this.api(info, 'POST', '/login/sso');
    return { info, ...results };
  }

  async down(site) {
    const info = loadSite(this.root, site);
    await this.compose(info, 'down');
    return { info };
  }

  async post(site, endpoint) {
    const info = loadSite(this.root, site);
    return { info, result: await this.api(info, 'POST', endpoint) };
  }

  /** Open the login page in the instance's browser; a person finishes in noVNC. */
  async login(site) {
    const info = loadSite(this.root, site);
    const interactive = await this.api(info, 'POST', '/login/interactive');
    const navigate = await this.api(info, 'POST', '/login/navigate');
    return { info, interactive, navigate, novncUrl: `http://localhost:${info.novncPort}/vnc.html` };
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

module.exports = { SiteManager, SiteError, parseEnvFile, loadSite, listSites, composeArgs, runProgram, SITE_NAME };
