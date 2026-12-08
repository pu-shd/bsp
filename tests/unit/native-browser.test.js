/**
 * Native mode in PlaywrightManager: it drives the installed Chrome or Edge,
 * hidden, and opens a window only for an interactive sign-in. Playwright is
 * mocked, so no browser starts.
 */

const os = require('os');
const path = require('path');
const { mockModule } = require('../helpers/mock-module');

const launch = vi.fn();
mockModule('playwright', { chromium: { launch } });

const PlaywrightManager = require('../../src/playwrightManager');

const SAVED = { ...process.env };

function fakeBrowser() {
  return {
    close: vi.fn().mockResolvedValue(),
    newContext: vi.fn().mockResolvedValue({ newPage: vi.fn().mockResolvedValue({ on: vi.fn() }), close: vi.fn() }),
    isConnected: () => true,
    contexts: () => []
  };
}

beforeEach(() => {
  launch.mockReset();
  launch.mockImplementation(async () => fakeBrowser());
  process.env.BSP_BROWSER_CHANNEL = 'msedge';
  process.env.BSP_TMP_PATH = path.join(os.tmpdir(), 'bsp-native-test');
});

afterEach(() => {
  process.env = { ...SAVED };
});

describe('native browser launch', () => {
  test('launches the installed browser by channel, hidden, with a throwaway profile', async () => {
    const manager = new PlaywrightManager();
    await manager.launchBrowser();
    expect(launch).toHaveBeenCalledTimes(1);
    const options = launch.mock.calls[0][0];
    expect(options.channel).toBe('msedge');
    expect(options.headless).toBe(true);
    // launch(), not launchPersistentContext(): the user's own profile is never touched
    expect(options).not.toHaveProperty('userDataDir');
  });

  test('reuses a running hidden browser', async () => {
    const manager = new PlaywrightManager();
    const first = await manager.launchBrowser();
    expect(await manager.launchBrowser()).toBe(first);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  test('an interactive sign-in swaps the hidden browser for a visible window', async () => {
    const manager = new PlaywrightManager();
    const hidden = await manager.launchBrowser();
    await manager.launchBrowser({ visible: true });
    expect(hidden.close).toHaveBeenCalled();
    expect(launch.mock.calls[1][0].headless).toBe(false);
  });

  test('createInteractiveContext opens a visible window', async () => {
    process.env.DEFAULT_LOGIN_URL = 'about:blank';
    const manager = new PlaywrightManager();
    manager.ensureStorageDir = vi.fn().mockResolvedValue();
    await manager.createInteractiveContext().catch(() => {});
    expect(launch.mock.calls[0][0].headless).toBe(false);
  });

  test('a missing browser names it and the other channel', async () => {
    launch.mockRejectedValue(new Error('Chromium distribution \'msedge\' is not found at ...\nRun "npx playwright install msedge"'));
    const manager = new PlaywrightManager();
    await expect(manager.launchBrowser()).rejects.toThrow(/Microsoft Edge.*BSP_BROWSER_CHANNEL to chrome/);
  });

  test('without a channel the Docker launch is unchanged: bundled Chromium, no channel', async () => {
    delete process.env.BSP_BROWSER_CHANNEL;
    const manager = new PlaywrightManager();
    await manager.launchBrowser();
    expect(launch.mock.calls[0][0]).not.toHaveProperty('channel');
  });
});

describe('continueInBackground', () => {
  test('after a visible sign-in, closes the window and reloads the saved session hidden', async () => {
    const manager = new PlaywrightManager();
    const visible = await manager.launchBrowser({ visible: true });
    manager.loadAuthenticatedContext = vi.fn(async () => manager.launchBrowser());
    expect(await manager.continueInBackground()).toBe(true);
    expect(visible.close).toHaveBeenCalled();
    expect(manager.loadAuthenticatedContext).toHaveBeenCalled();
    expect(launch.mock.calls[1][0].headless).toBe(true);
  });

  test('does nothing when already hidden or in Docker', async () => {
    const manager = new PlaywrightManager();
    await manager.launchBrowser();
    manager.loadAuthenticatedContext = vi.fn();
    expect(await manager.continueInBackground()).toBe(false);

    delete process.env.BSP_BROWSER_CHANNEL;
    const docker = new PlaywrightManager();
    docker.loadAuthenticatedContext = vi.fn();
    expect(await docker.continueInBackground()).toBe(false);
    expect(manager.loadAuthenticatedContext).not.toHaveBeenCalled();
    expect(docker.loadAuthenticatedContext).not.toHaveBeenCalled();
  });
});

describe('native file locations', () => {
  test('storage, shared cookies and screenshots follow the configured paths', () => {
    const base = path.join(os.tmpdir(), 'bsp-paths');
    process.env.BSP_STORAGE_PATH = path.join(base, 'site');
    process.env.BSP_SHARED_PATH = path.join(base, 'shared');
    const manager = new PlaywrightManager();
    expect(manager.storageDir).toBe(path.join(base, 'site'));
    expect(manager.sharedSsoPath).toBe(path.join(base, 'shared', 'sso-cookies.json'));
    expect(manager.runtime.tmpDir).toBe(path.join(os.tmpdir(), 'bsp-native-test'));
  });
});
