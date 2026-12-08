#!/usr/bin/env node
/**
 * Run one BSP instance per Drupal site. Works on macOS, Linux and Windows.
 *
 * Usage: node scripts/bsp-site.js [--dry-run] <command> [site] [args]
 *   list                         Sites with an env file, their URL and API port
 *   up <site>                    Start the instance, then load its saved session or
 *                                sign in from the shared provider cookies
 *   sso <site>                   Sign in from the shared provider cookies (no prompt)
 *   login <site>                 Open an interactive login (finish in noVNC or the
 *                                browser window, then "save")
 *   save <site>                  Save the session after an interactive login
 *   status [site]                Keepalive and session state (all sites when omitted)
 *   down <site>                  Stop and remove the instance
 *   call <site> <METHOD> <path> [<json> | --body-file <file>]
 *                                Call one BSP API endpoint and print the JSON reply
 *
 * Each site has its own env file, .env.<site>, with BASE_URL, BSP_API_PORT,
 * BSP_NOVNC_PORT, BSP_VNC_PORT and BSP_STORAGE_DIR, and runs as its own
 * Compose project, bsp-<site>. With BSP_RUNTIME=native the site runs as a
 * Node process that drives the installed Chrome or Edge (BSP_BROWSER_CHANNEL,
 * chrome or msedge); it needs no Docker and no VNC ports.
 *
 * --dry-run prints the commands and API calls instead of running them. "call" exits 1 when the API answers with HTTP 400 or above.
 */

const fs = require('fs');
const path = require('path');
const { SiteManager, SiteError, listSites } = require('../src/sites');

const ROOT = path.join(__dirname, '..');

function usage() {
  const text = fs.readFileSync(__filename, 'utf8');
  const block = text.slice(text.indexOf(' * Usage:'), text.indexOf(' */'));
  return block.split('\n').map((line) => line.replace(/^ \* ?/, '')).join('\n').trim();
}

function positiveInt(env, name, fallback) {
  if (env[name] === undefined || env[name] === '') return fallback;
  if (!/^\d+$/.test(env[name]) || Number(env[name]) < 1) {
    throw new SiteError(`${name} must be a positive whole number of milliseconds`);
  }
  return Number(env[name]);
}

function show(value) {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2);
}

function needSite(command, args) {
  if (args.length !== 1) throw new SiteError(`usage: bsp-site ${command} <site>`);
  return args[0];
}

async function main(argv = process.argv.slice(2), { root = ROOT, log = console.log, env = process.env, fetchImpl, exec } = {}) {
  const dryRun = argv[0] === '--dry-run';
  const [command = '', ...args] = dryRun ? argv.slice(1) : argv;
  const manager = new SiteManager({
    root,
    dryRun,
    log,
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(exec ? { exec } : {}),
    healthWaitMs: positiveInt(env, 'BSP_SITE_HEALTH_WAIT_MS', 120000),
    healthPollMs: positiveInt(env, 'BSP_SITE_HEALTH_POLL_MS', 2000)
  });

  switch (command) {
    case 'list':
      for (const { site, baseUrl, apiPort } of listSites(root)) {
        log(`${site.padEnd(20)} ${baseUrl.padEnd(40)} api:${apiPort}`);
      }
      return 0;

    case 'up': {
      const { info, load, sso } = await manager.up(needSite(command, args));
      if (load && !dryRun) log(`load: ${show(load.body)}`);
      if (!dryRun) {
        log(`sso: ${show(sso.body)}`);
        if (sso.status === 409) {
          log(`A person needs to sign in: node scripts/bsp-site.js login ${info.site}`);
        }
      }
      return 0;
    }

    case 'down':
      await manager.down(needSite(command, args));
      return 0;

    case 'sso':
    case 'save': {
      const { result } = await manager.post(needSite(command, args), `/login/${command}`);
      if (!dryRun) log(show(result.body));
      return 0;
    }

    case 'login': {
      const { info, novncUrl } = await manager.login(needSite(command, args));
      const where = novncUrl ? `at ${novncUrl}` : 'in the browser window that opened';
      log(`Log in ${where}, then: node scripts/bsp-site.js save ${info.site}`);
      return 0;
    }

    case 'status': {
      if (args.length > 1) throw new SiteError('usage: bsp-site status [site]');
      const sites = args.length ? args : listSites(root).map((s) => s.site);
      for (const site of sites) {
        const { result } = await manager.status(site);
        if (dryRun) continue;
        log(`${site}: ${describeStatus(result)}`);
      }
      return 0;
    }

    case 'call': {
      const [site, method, apiPath, ...rest] = args;
      if (!site || !method || !apiPath) {
        throw new SiteError('usage: bsp-site call <site> <METHOD> <path> [<json> | --body-file <file>]');
      }
      let body;
      if (rest[0] === '--body-file') {
        if (rest.length !== 2) throw new SiteError('--body-file needs one file path');
        body = parseJson(fs.readFileSync(path.resolve(rest[1]), 'utf8'), rest[1]);
      } else if (rest.length === 1) {
        body = parseJson(rest[0], 'the request body');
      } else if (rest.length > 1) {
        throw new SiteError('give the JSON body as one argument, or use --body-file');
      }
      const { result } = await manager.call(site, method, apiPath, body);
      if (dryRun) return 0;
      log(show(result.body));
      return result.status >= 400 ? 1 : 0;
    }

    case '':
    case 'help':
    case '-h':
    case '--help':
      log(usage());
      return 0;

    default:
      throw new SiteError(`unknown command "${command}" (try --help)`);
  }
}

/** One line per site: "authenticated (probe HTTP 200)", "not running", or the raw reply. */
function describeStatus(result) {
  if (result === null) return 'not running';
  const session = result.body && result.body.session;
  if (session && session.state) return session.step ? `${session.state} (${session.step})` : session.state;
  return show(result.body);
}

function parseJson(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new SiteError(`${label} is not valid JSON: ${error.message}`);
  }
}

if (require.main === module) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => {
      console.error(`Error: ${error instanceof SiteError ? error.message : error.stack || error}`);
      process.exitCode = 1;
    }
  );
}

module.exports = { main, usage };
