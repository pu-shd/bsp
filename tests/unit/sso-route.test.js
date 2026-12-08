/**
 * POST /login/sso - sign this site instance in from the provider cookies
 * other instances share. The Playwright manager is replaced.
 */

const path = require('path');
const request = require('supertest');
const { mockModule } = require('../helpers/mock-module');

const manager = {
  isReady: vi.fn(),
  signInFromSharedSso: vi.fn(),
  startKeepalive: vi.fn(),
  getKeepaliveStatus: vi.fn(() => ({ running: true }))
};
mockModule(path.join(__dirname, '..', '..', 'src', 'playwrightManager.js'), function MockManager() {
  return manager;
});

const app = require('../../server');

describe('POST /login/sso', () => {
  beforeEach(() => {
    manager.signInFromSharedSso.mockReset();
    manager.startKeepalive.mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => vi.restoreAllMocks());

  test('signs in, starts the keepalive and returns 200', async () => {
    manager.signInFromSharedSso.mockResolvedValue({ state: 'authenticated', step: 'signed in', importedSharedCookies: true });
    const res = await request(app).post('/login/sso');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, state: 'authenticated', importedSharedCookies: true, keepalive: { running: true } });
    expect(manager.startKeepalive).toHaveBeenCalledTimes(1);
  });

  test('returns 409 with instructions when a person has to sign in', async () => {
    manager.signInFromSharedSso.mockResolvedValue({ state: 'needs-login', step: 'sign-in', importedSharedCookies: false });
    const res = await request(app).post('/login/sso');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ success: false, state: 'needs-login', step: 'sign-in' });
    expect(res.body.instructions).toMatch(/noVNC/);
    expect(manager.startKeepalive).not.toHaveBeenCalled();
  });

  test('returns 503 when the outcome is uncertain', async () => {
    manager.signInFromSharedSso.mockResolvedValue({ state: 'uncertain', step: 'probe failed', error: 'ECONNREFUSED' });
    const res = await request(app).post('/login/sso');
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ success: false, state: 'uncertain' });
  });

  test('turns a thrown error into 500', async () => {
    manager.signInFromSharedSso.mockRejectedValue(new Error('no browser'));
    const res = await request(app).post('/login/sso');
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('no browser');
  });
});
