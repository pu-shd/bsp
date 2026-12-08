/**
 * PlaywrightManager.writePrivateJson: the atomic owner-only write used for
 * saved sessions and the shared SSO cookie file. Saves can overlap (a session
 * load and a sign-in, or two site instances writing the shared file), so each
 * write needs its own temporary file.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const PlaywrightManager = require('../../src/playwrightManager');

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-private-json-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('writePrivateJson', () => {
  test('overlapping writes to one file all succeed and leave one complete file', async () => {
    const manager = new PlaywrightManager();
    const file = path.join(dir, 'storageState.json');
    const writes = Array.from({ length: 8 }, (_, i) => manager.writePrivateJson(file, { n: i, pad: 'x'.repeat(50000) }));
    await expect(Promise.all(writes)).resolves.toBeDefined();
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(saved.n).toBeGreaterThanOrEqual(0);
    expect(fs.readdirSync(dir)).toEqual(['storageState.json']);
  });

  test.skipIf(process.platform === 'win32')('the file is readable only by its owner', async () => {
    const file = path.join(dir, 'nested', 'state.json');
    await new PlaywrightManager().writePrivateJson(file, { a: 1 });
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});
