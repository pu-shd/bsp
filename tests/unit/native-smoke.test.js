/**
 * Starts the real installed browser named by BSP_NATIVE_SMOKE (chrome or
 * msedge) through PlaywrightManager, hidden, and renders a local page.
 * Skipped unless BSP_NATIVE_SMOKE is set: the Docker test image has no
 * Chrome or Edge. The Windows CI job sets it to msedge.
 */

const os = require('os');
const path = require('path');
const fs = require('fs');

const CHANNEL = process.env.BSP_NATIVE_SMOKE;

describe.runIf(CHANNEL)('native browser smoke', () => {
  const saved = { ...process.env };
  let manager;

  afterAll(async () => {
    if (manager) await manager.close();
    process.env = saved;
  });

  test(`drives the installed ${CHANNEL} hidden, with a throwaway profile`, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-smoke-'));
    process.env.BSP_BROWSER_CHANNEL = CHANNEL;
    process.env.BSP_TMP_PATH = tmp;
    process.env.BSP_STORAGE_PATH = tmp;
    const PlaywrightManager = require('../../src/playwrightManager');
    manager = new PlaywrightManager();
    const browser = await manager.launchBrowser();
    expect(manager.browserHeadless).toBe(true);
    // Read over CDP, so a browser that will not close can be killed
    expect(Number.isInteger(manager.browserPid) && manager.browserPid > 0).toBe(true);
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.setContent('<title>bsp native</title><p id="ua"></p><script>ua.textContent = navigator.userAgent</script>');
    expect(await page.title()).toBe('bsp native');
    const ua = await page.textContent('#ua');
    expect(ua).toMatch(CHANNEL === 'msedge' ? /Edg\// : /Chrome\//);
    await context.close();
  }, 60000);

  // Saving after an interactive sign-in closes the visible window and starts
  // a hidden browser. A close that hangs leaves the window on the user's
  // screen and stalls the save until the shutdown timeout.
  test('closes the browser promptly when switching between window and hidden', async () => {
    const browser = await manager.launchBrowser({ visible: true });
    expect(manager.browserHeadless).toBe(false);
    let closed = false;
    browser.on('disconnected', () => { closed = true; });
    const started = Date.now();
    await manager.launchBrowser();
    const elapsed = Date.now() - started;
    expect(closed).toBe(true);
    expect(manager.browserHeadless).toBe(true);
    expect(elapsed).toBeLessThan(5000);
  }, 60000);

  test('close() finishes promptly', async () => {
    const started = Date.now();
    await manager.close();
    expect(Date.now() - started).toBeLessThan(5000);
  }, 60000);
});
