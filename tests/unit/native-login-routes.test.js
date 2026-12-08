/**
 * The interactive sign-in routes in native mode: the window opens on the
 * user's own screen (no noVNC), and saving closes it and carries on hidden
 * with the keepalive running. The Playwright manager is replaced.
 */

const path = require('path');
const request = require('supertest');
const { mockModule } = require('../helpers/mock-module');

process.env.BSP_BROWSER_CHANNEL = 'msedge';

const manager = {
  isReady: vi.fn(() => true),
  close: vi.fn(),
  createInteractiveContext: vi.fn(async () => ({ context: {}, page: {} })),
  saveStorageState: vi.fn(),
  continueInBackground: vi.fn(),
  startKeepalive: vi.fn()
};
mockModule(path.join(__dirname, '..', '..', 'src', 'playwrightManager.js'), function MockManager() {
  return manager;
});

const app = require('../../server');

afterAll(() => {
  delete process.env.BSP_BROWSER_CHANNEL;
});

beforeEach(() => {
  Object.values(manager).forEach((fn) => fn.mockClear());
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('native login routes', () => {
  test('POST /login/interactive says the window is on this computer, with no noVNC URL', async () => {
    const res = await request(app).post('/login/interactive');
    expect(res.status).toBe(200);
    expect(res.body.novncUrl).toBeNull();
    expect(res.body.instructions).toMatch(/Microsoft Edge window opened on this computer/);
    expect(res.body.instructions).not.toMatch(/noVNC/);
  });

  test('POST /login/save closes the window, continues hidden and starts the keepalive', async () => {
    manager.continueInBackground.mockResolvedValue(true);
    const res = await request(app).post('/login/save');
    expect(res.status).toBe(200);
    expect(manager.saveStorageState).toHaveBeenCalled();
    expect(manager.continueInBackground).toHaveBeenCalled();
    expect(manager.startKeepalive).toHaveBeenCalledTimes(1);
    expect(res.body.message).toMatch(/continuing without the window/);
  });

  test('POST /login/save leaves the keepalive alone when there was no window to close', async () => {
    manager.continueInBackground.mockResolvedValue(false);
    const res = await request(app).post('/login/save');
    expect(res.status).toBe(200);
    expect(manager.startKeepalive).not.toHaveBeenCalled();
    expect(res.body.message).toBe('Authentication state saved');
  });

  test('GET /health reports the runtime and process id, which bsp-site down checks', async () => {
    const res = await request(app).get('/health');
    expect(res.body).toMatchObject({ status: 'healthy', runtime: 'native', pid: process.pid });
  });
});
