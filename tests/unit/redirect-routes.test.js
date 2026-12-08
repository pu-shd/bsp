/**
 * GET/PUT /redirects - request validation and hand-off to the manager.
 * The Playwright manager is replaced so no browser starts.
 */

const path = require('path');
const request = require('supertest');
const { mockModule } = require('../helpers/mock-module');

const manager = {
  isReady: vi.fn(),
  findRedirects: vi.fn(),
  saveRedirect: vi.fn()
};
mockModule(path.join(__dirname, '..', '..', 'src', 'playwrightManager.js'), function MockManager() {
  return manager;
});

const app = require('../../server');

const put = body => request(app).put('/redirects').send(body);

describe('PUT /redirects', () => {
  beforeEach(() => {
    manager.isReady.mockReset().mockReturnValue(true);
    manager.saveRedirect.mockReset().mockResolvedValue({ success: true, action: 'created', id: 5 });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  test('passes the request to the manager with defaults', async () => {
    const res = await put({ source: '/~a/b.pdf', destination: 'https://x.edu/b.pdf' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, action: 'created', id: 5 });
    expect(manager.saveRedirect).toHaveBeenCalledWith({
      source: '/~a/b.pdf', destination: 'https://x.edu/b.pdf', statusCode: 301, enabled: true, keep: []
    });
  });

  test('passes status code, enabled and keep prefixes through', async () => {
    await put({ source: '/a', destination: '/node/1', statusCode: 302, enabled: false, keep: ['https://k.edu'] });
    expect(manager.saveRedirect).toHaveBeenCalledWith({
      source: '/a', destination: '/node/1', statusCode: 302, enabled: false, keep: ['https://k.edu']
    });
  });

  test('reports a failed save as 422', async () => {
    manager.saveRedirect.mockResolvedValue({ success: false, error: 'Save failed: x' });
    const res = await put({ source: '/a', destination: '/b' });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('Save failed: x');
  });

  test.each([
    [{}, /source must be a non-empty string/],
    [{ source: ['/a'], destination: '/b' }, /source must be a non-empty string/],
    [{ source: '/a?x=1', destination: '/b' }, /query string/],
    [{ source: '/a', destination: 'javascript:alert(1)' }, /http or https/],
    [{ source: '/a', destination: { href: '/b' } }, /destination must be a non-empty string/],
    [{ source: '/a', destination: '/b', statusCode: '301' }, /statusCode must be one of/],
    [{ source: '/a', destination: '/b', enabled: 'yes' }, /enabled must be true or false/],
    [{ source: '/a', destination: '/b', keep: 'https://k.edu' }, /keep must be a list/],
    [{ source: '/a', destination: '/b', keep: [''] }, /keep must be a list/],
    [{ source: '/a', destination: '/b', keep: Array(21).fill('x') }, /keep must be a list/]
  ])('rejects %j with 400', async (body, message) => {
    const res = await put(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
    expect(manager.saveRedirect).not.toHaveBeenCalled();
  });

  test('rejects a JSON array body', async () => {
    const res = await put([{ source: '/a', destination: '/b' }]);
    expect(res.status).toBe(400);
    expect(manager.saveRedirect).not.toHaveBeenCalled();
  });

  test('needs a browser session', async () => {
    manager.isReady.mockReturnValue(false);
    const res = await put({ source: '/a', destination: '/b' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/No active browser session/);
  });

  test('turns a thrown error into 500', async () => {
    manager.saveRedirect.mockRejectedValue(new Error('browser crashed'));
    const res = await put({ source: '/a', destination: '/b' });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('browser crashed');
  });
});

describe('GET /redirects', () => {
  beforeEach(() => {
    manager.isReady.mockReset().mockReturnValue(true);
    manager.findRedirects.mockReset().mockResolvedValue({ source: '~a/b c', matches: [{ id: 3 }] });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  test('looks up one source', async () => {
    const res = await request(app).get('/redirects').query({ source: '/~a/b%20c' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, source: '~a/b c', matches: [{ id: 3 }] });
    expect(manager.findRedirects).toHaveBeenCalledWith('/~a/b%20c');
  });

  test.each([
    ['', /single value/],
    ['?source=/a&source=/b', /single value/],
    ['?source=/a%3Fx%3D1', /query string/]
  ])('rejects %s with 400', async (query, message) => {
    const res = await request(app).get(`/redirects${query}`);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
    expect(manager.findRedirects).not.toHaveBeenCalled();
  });
});
