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
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.setContent('<title>bsp native</title><p id="ua"></p><script>ua.textContent = navigator.userAgent</script>');
    expect(await page.title()).toBe('bsp native');
    const ua = await page.textContent('#ua');
    expect(ua).toMatch(CHANNEL === 'msedge' ? /Edg\// : /Chrome\//);
    await context.close();
  }, 60000);
});
