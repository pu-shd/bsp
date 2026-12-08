/**
 * Where BSP runs: in its container (Xvfb, noVNC, bundled Chromium) or
 * natively on a desktop with the system's Chrome or Edge.
 *
 * Native mode is on when BSP_BROWSER_CHANNEL is set. scripts/bsp-site.js sets
 * it, with the folder variables below, when it starts a site natively.
 */

const os = require('os');
const path = require('path');

const BROWSER_CHANNELS = ['chrome', 'msedge'];

function defaultChannel(platform = process.platform) {
  return platform === 'win32' ? 'msedge' : 'chrome';
}

/**
 * @returns {{native: boolean, channel: string|null, listenHost: string,
 *   storageDir: string, sharedDir: string, tmpDir: string}}
 */
function runtimeSettings(env = process.env, cwd = process.cwd()) {
  const channel = env.BSP_BROWSER_CHANNEL || null;
  const native = channel !== null;
  return {
    native,
    channel,
    // In the container the port is published on the host's loopback by
    // docker-compose, so the server must accept the bridge network. Natively
    // nothing outside this computer may reach it.
    listenHost: env.BSP_LISTEN_HOST || (native ? '127.0.0.1' : '0.0.0.0'),
    storageDir: env.BSP_STORAGE_PATH || path.join(cwd, 'storage'),
    sharedDir: env.BSP_SHARED_PATH || path.join(cwd, 'shared'),
    tmpDir: env.BSP_TMP_PATH || os.tmpdir()
  };
}

/** Problems with the runtime settings, for config validation at startup. */
function runtimeErrors(env = process.env) {
  const errors = [];
  if (env.BSP_BROWSER_CHANNEL && !BROWSER_CHANNELS.includes(env.BSP_BROWSER_CHANNEL)) {
    errors.push(`BSP_BROWSER_CHANNEL must be one of ${BROWSER_CHANNELS.join(', ')} (got "${env.BSP_BROWSER_CHANNEL}")`);
  }
  if (env.BSP_LISTEN_HOST && !['127.0.0.1', '::1', 'localhost', '0.0.0.0'].includes(env.BSP_LISTEN_HOST)) {
    errors.push(`BSP_LISTEN_HOST must be 127.0.0.1, ::1, localhost or 0.0.0.0 (got "${env.BSP_LISTEN_HOST}")`);
  }
  for (const name of ['BSP_STORAGE_PATH', 'BSP_SHARED_PATH', 'BSP_TMP_PATH']) {
    if (env[name] && !path.isAbsolute(env[name])) {
      errors.push(`${name} must be an absolute path (got "${env[name]}")`);
    }
  }
  return errors;
}

module.exports = { BROWSER_CHANNELS, defaultChannel, runtimeSettings, runtimeErrors };
