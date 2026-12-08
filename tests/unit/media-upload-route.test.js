/**
 * POST /media/:mediaType - request validation and hand-off to the manager.
 * The Playwright manager is replaced so no browser starts.
 */

const path = require('path');
const request = require('supertest');
const { mockModule } = require('../helpers/mock-module');

const manager = {
  isReady: vi.fn(),
  uploadMedia: vi.fn()
};
mockModule(path.join(__dirname, '..', '..', 'src', 'playwrightManager.js'), function MockManager() {
  return manager;
});

const app = require('../../server');

const pdf = Buffer.from('%PDF-1.7 test');

function upload(query, body = pdf, type = 'application/octet-stream') {
  return request(app)
    .post(`/media/document${query}`)
    .set('Content-Type', type)
    .send(body);
}

describe('POST /media/:mediaType', () => {
  beforeEach(() => {
    manager.isReady.mockReset().mockReturnValue(true);
    manager.uploadMedia.mockReset().mockResolvedValue({
      success: true, mediaId: 12, fileUrl: 'https://example.com/files/a.pdf'
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  test('passes the bytes, file name, media name and status to the manager', async () => {
    const res = await upload('?filename=Annual%20Report.pdf&name=Annual%20Report&published=false');
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ success: true, mediaId: 12 });

    const [mediaType, file] = manager.uploadMedia.mock.calls[0];
    expect(mediaType).toBe('document');
    expect(file.filename).toBe('Annual Report.pdf');
    expect(file.name).toBe('Annual Report');
    expect(file.published).toBe(false);
    expect(Buffer.isBuffer(file.buffer) && file.buffer.equals(pdf)).toBe(true);
  });

  test('leaves published undefined when not given', async () => {
    await upload('?filename=a.pdf');
    expect(manager.uploadMedia.mock.calls[0][1].published).toBeUndefined();
  });

  test('reports a failed upload as 422 with the manager error', async () => {
    manager.uploadMedia.mockResolvedValue({ success: false, error: 'Upload rejected: bad type' });
    const res = await upload('?filename=a.pdf');
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('Upload rejected: bad type');
  });

  test.each([
    ['', /filename is required/],
    ['?filename=..%2Fetc%2Fpasswd', /path separator/],
    ['?filename=a.pdf&published=yes', /published must be true or false/],
    ['?filename=a.pdf&filename=b.pdf', /filename must be given once/],
    ['?filename=a.pdf&name=x&name=y', /name must be given once/]
  ])('rejects the query %s', async (query, message) => {
    const res = await upload(query);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(message);
    expect(manager.uploadMedia).not.toHaveBeenCalled();
  });

  test('rejects a media type that is not a machine name', async () => {
    const res = await request(app).post('/media/Bad-Type?filename=a.pdf')
      .set('Content-Type', 'application/octet-stream').send(pdf);
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/machine name/);
  });

  test('rejects an empty body or a non-binary content type', async () => {
    expect((await upload('?filename=a.pdf', Buffer.alloc(0))).status).toBe(400);
    const res = await upload('?filename=a.pdf', '{"a":1}', 'application/json');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/application\/octet-stream/);
  });

  test('needs a browser session', async () => {
    manager.isReady.mockReturnValue(false);
    const res = await upload('?filename=a.pdf');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/No active browser session/);
  });

  test('refuses bodies over the request limit with 413', async () => {
    const res = await upload('?filename=a.pdf', Buffer.alloc(50 * 1024 * 1024 + 1));
    expect(res.status).toBe(413);
    expect(manager.uploadMedia).not.toHaveBeenCalled();
  });
});
