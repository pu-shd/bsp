/**
 * PlaywrightManager.loadAuthenticatedContext keeps a saved session when the
 * first page load is slow. Dropping it for a fresh, signed-out context would
 * lose the sign-in, and the next save would overwrite the file with nothing.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const PlaywrightManager = require('../../src/playwrightManager');

let dir;
let manager;
let newContext;
let goto;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-load-session-'));
  manager = new PlaywrightManager();
  manager.storageStatePath = path.join(dir, 'storageState.json');
  manager.ensureStorageDir = async () => {};
  goto = vi.fn();
  newContext = vi.fn(async () => ({ newPage: async () => ({ goto }) }));
  manager.launchBrowser = async () => ({ newContext });
  manager.createInteractiveContext = vi.fn(async () => ({ context: 'fresh', page: 'fresh' }));
  process.env.BASE_URL = 'https://site.example.edu';
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  delete process.env.BASE_URL;
});

describe('loadAuthenticatedContext', () => {
  test('keeps the saved session when the first page load times out', async () => {
    fs.writeFileSync(manager.storageStatePath, JSON.stringify({ cookies: [{ name: 'SSESS1', value: 'v' }], origins: [] }));
    goto.mockRejectedValue(new Error('page.goto: Timeout 30000ms exceeded.'));
    const result = await manager.loadAuthenticatedContext();
    expect(manager.createInteractiveContext).not.toHaveBeenCalled();
    expect(newContext.mock.calls[0][0].storageState.cookies[0].name).toBe('SSESS1');
    expect(result.context).toBe(manager.context);
    expect(result.context).not.toBe('fresh');
  });

  test('starts a fresh context when there is no saved session', async () => {
    const result = await manager.loadAuthenticatedContext();
    expect(manager.createInteractiveContext).toHaveBeenCalledTimes(1);
    expect(result.context).toBe('fresh');
  });

  test('starts a fresh context when the browser rejects the saved session', async () => {
    fs.writeFileSync(manager.storageStatePath, JSON.stringify({ cookies: 'bad' }));
    newContext.mockRejectedValue(new Error('storageState.cookies: expected array'));
    const result = await manager.loadAuthenticatedContext();
    expect(result.context).toBe('fresh');
  });

  test('starts a fresh context when the saved session is not valid JSON', async () => {
    fs.writeFileSync(manager.storageStatePath, '{not json');
    await manager.loadAuthenticatedContext();
    expect(manager.createInteractiveContext).toHaveBeenCalledTimes(1);
    expect(newContext).not.toHaveBeenCalled();
  });
});
