#!/usr/bin/env node
/**
 * Make the BSP plugin (plugins/bsp) installable in the ChatGPT desktop app on
 * macOS or Windows, without publishing it anywhere.
 *
 * Adds a "bsp" entry to your personal plugin marketplace file,
 * ~/.agents/plugins/marketplace.json (%USERPROFILE%\.agents\plugins\ on
 * Windows), pointing at this clone. The app lists it in its Plugins
 * Directory; install it from there. Other entries in the file are kept.
 *
 * Usage: node scripts/install-chatgpt-plugin.js [--dry-run] [--uninstall]
 *   --dry-run     Show what would change; write nothing
 *   --uninstall   Remove the bsp entry (uninstall the plugin in the app too)
 *
 * The clone must be inside your home folder: the app reads marketplace paths
 * relative to it. Safe to run again; it rewrites the entry only if it changed.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const PLUGIN_NAME = 'bsp';
const DEFAULT_MARKETPLACE = { name: 'personal', interface: { displayName: 'Personal' }, plugins: [] };

class InstallError extends Error {}

function parseArgs(argv) {
  const options = { dryRun: false, uninstall: false, help: false };
  for (const arg of argv) {
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--uninstall') options.uninstall = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new InstallError(`Unknown option: ${arg}`);
  }
  return options;
}

/** The marketplace entry for a plugin folder, as a path relative to home. */
function pluginEntry(home, pluginDir) {
  const rel = path.relative(home, pluginDir);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new InstallError(
      `This clone (${path.dirname(path.dirname(pluginDir))}) is outside your home folder (${home}). ` +
      'The ChatGPT app only reads plugin paths inside it. Move the clone under your home folder, ' +
      'or register it with the Codex CLI: codex plugin marketplace add <clone>'
    );
  }
  return {
    name: PLUGIN_NAME,
    source: { source: 'local', path: `./${rel.split(path.sep).join('/')}` },
    policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
    category: 'Productivity'
  };
}

function readMarketplace(file) {
  if (!fs.existsSync(file)) return null;
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new InstallError(`${file} is not valid JSON (${error.message}); fix or move it, then run this again`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.name !== 'string') {
    throw new InstallError(`${file} is not a plugin marketplace (it needs a "name" and a "plugins" list)`);
  }
  if (data.plugins !== undefined && !Array.isArray(data.plugins)) {
    throw new InstallError(`${file} has a "plugins" value that is not a list`);
  }
  return data;
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

function main(argv = process.argv.slice(2), { home = os.homedir(), root = ROOT, log = console.log } = {}) {
  const options = parseArgs(argv);
  if (options.help) {
    log('Usage: node scripts/install-chatgpt-plugin.js [--dry-run] [--uninstall]');
    return 0;
  }

  const pluginDir = path.join(root, 'plugins', PLUGIN_NAME);
  if (!fs.existsSync(path.join(pluginDir, 'plugin.json'))) {
    throw new InstallError(`${pluginDir} has no plugin.json; run this from a BSP clone`);
  }
  const file = path.join(home, '.agents', 'plugins', 'marketplace.json');
  const existing = readMarketplace(file);
  const marketplace = existing ? { ...existing, plugins: [...(existing.plugins || [])] } : structuredClone(DEFAULT_MARKETPLACE);
  const others = marketplace.plugins.filter((p) => !p || p.name !== PLUGIN_NAME);
  const current = marketplace.plugins.find((p) => p && p.name === PLUGIN_NAME);
  const id = `${PLUGIN_NAME}@${marketplace.name}`;

  if (options.uninstall) {
    if (!current) {
      log(`${file} has no ${PLUGIN_NAME} entry; nothing to remove.`);
      return 0;
    }
    if (options.dryRun) {
      log(`would remove the ${PLUGIN_NAME} entry from ${file}`);
      return 0;
    }
    writeJsonAtomic(file, { ...marketplace, plugins: others });
    log(`Removed ${id} from ${file}. Uninstall it in the ChatGPT app's Plugins Directory too.`);
    return 0;
  }

  const entry = pluginEntry(home, pluginDir);
  if (current && JSON.stringify(current) === JSON.stringify(entry)) {
    log(`${id} is already listed in ${file}; nothing to change.`);
  } else if (options.dryRun) {
    log(`would ${current ? 'update' : 'add'} ${id} in ${file}:`);
    log(JSON.stringify(entry, null, 2));
    return 0;
  } else {
    writeJsonAtomic(file, { ...marketplace, plugins: [...others, entry] });
    log(`${current ? 'Updated' : 'Added'} ${id} in ${file}.`);
  }
  log('Next: restart the ChatGPT desktop app, open Plugins, and install BSP from the');
  log(`"${marketplace.interface?.displayName || marketplace.name}" marketplace. Then open this folder`);
  log(`(${root}) in a local Work session or in Codex and ask for the change.`);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`Error: ${error instanceof InstallError ? error.message : error.stack || error}`);
    process.exitCode = 1;
  }
}

module.exports = { main, pluginEntry, readMarketplace, parseArgs, InstallError };
