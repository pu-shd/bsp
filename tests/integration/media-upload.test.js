/**
 * uploadMedia end to end in real Chromium, against a local stand-in for
 * Drupal's media add form. The stand-in mirrors what BSP relies on: a
 * managed-file widget that uploads on change and fills in [fids], Drupal's
 * error markup, and a redirect with a status message after Save.
 */

const http = require('http');
const { chromium } = require('playwright');
const PlaywrightManager = require('../../src/playwrightManager');

vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });

const ALLOWED = ['pdf', 'zip'];

const FORM = (error = '') => `<!DOCTYPE html>
<html><body>
<form id="search-block-form" action="/search" method="get">
  <input name="keys"><input type="submit" data-drupal-selector="edit-submit" value="Search">
</form>
${error ? `<div class="messages messages--error" role="alert">${error}</div>` : ''}
<form id="media-document-add-form" method="post" action="/media/add/document">
  <input name="name[0][value]" type="text">
  <div class="js-form-managed-file form-managed-file">
    <input type="file" name="files[field_media_document_0]">
    <input type="submit" name="field_media_document_0_upload_button" value="Upload" style="display:none">
    <input type="hidden" name="field_media_document[0][fids]" value="">
  </div>
  <input type="checkbox" name="status[value]" value="1" checked>
  <input type="submit" data-drupal-selector="edit-submit" value="Save">
</form>
<script>
  const input = document.querySelector('input[type=file]');
  input.addEventListener('change', async () => {
    const file = input.files[0];
    const res = await fetch('/upload?filename=' + encodeURIComponent(file.name), { method: 'POST', body: file });
    const body = await res.json();
    const widget = input.closest('.js-form-managed-file');
    if (body.error) {
      const msg = document.createElement('div');
      msg.className = 'messages messages--error file-upload-js-error';
      msg.textContent = body.error;
      widget.prepend(msg);
      return;
    }
    widget.querySelector('input[name$="[fids]"]').value = body.fid;
    const span = document.createElement('span');
    span.className = 'file';
    span.innerHTML = '<a href="' + body.url + '">' + file.name + '</a>';
    input.replaceWith(span);
  });
</script>
</body></html>`;

function startFakeDrupal() {
  const state = { files: new Map(), media: [], nextFid: 100, nextMid: 7 };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://local');
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const html = (status, markup) => {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(markup);
      };

      if (req.method === 'GET' && url.pathname === '/media/add/document') return html(200, FORM());

      if (req.method === 'POST' && url.pathname === '/upload') {
        const filename = url.searchParams.get('filename');
        const ext = filename.split('.').pop().toLowerCase();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (!ALLOWED.includes(ext)) {
          return res.end(JSON.stringify({
            error: `The specified file ${filename} could not be uploaded. Only files with the following extensions are allowed: ${ALLOWED.join(' ')}.`
          }));
        }
        const fid = String(state.nextFid++);
        state.files.set(fid, { filename, bytes: body });
        return res.end(JSON.stringify({ fid, url: `/sites/default/files/2026-12/${encodeURIComponent(filename)}` }));
      }

      if (req.method === 'POST' && url.pathname === '/media/add/document') {
        const form = new URLSearchParams(body.toString());
        const fid = form.get('field_media_document[0][fids]');
        const name = form.get('name[0][value]');
        if (name === 'FAIL') return html(200, FORM('Name field is invalid.'));
        if (!state.files.has(fid)) return html(200, FORM('Document field is required.'));
        const mid = state.nextMid++;
        state.media.push({ mid, fid, name, status: form.get('status[value]') });
        res.writeHead(303, { Location: `/admin/content/media?created=${mid}` });
        return res.end();
      }

      if (req.method === 'GET' && url.pathname === '/admin/content/media') {
        const mid = url.searchParams.get('created');
        return html(200, `<div class="messages messages--status" role="status">
          Document <a href="/media/${mid}/edit">item</a> has been created.</div>`);
      }

      html(404, 'not found');
    });
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

describe('uploadMedia in Chromium', () => {
  let fake;
  let browser;
  let manager;

  beforeAll(async () => {
    fake = await startFakeDrupal();
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise(resolve => fake.server.close(resolve));
  });

  beforeEach(async () => {
    process.env.BASE_URL = fake.base;
    manager = new PlaywrightManager();
    manager.page = await browser.newPage();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    await manager.page.close();
    vi.restoreAllMocks();
  });

  test('uploads a file, sets name and status, and returns the file URL and media ID', async () => {
    const bytes = Buffer.from('%PDF-1.7\nfake pdf body\n');
    const result = await manager.uploadMedia('document', {
      filename: 'Annual Report 2025.pdf', buffer: bytes, name: 'Annual Report 2025', published: false
    });

    expect(result).toMatchObject({
      success: true,
      mediaId: 7,
      fileUrl: `${fake.base}/sites/default/files/2026-12/Annual%20Report%202025.pdf`,
      mediaUrl: `${fake.base}/media/7`,
      skippedFields: []
    });
    expect(result.message).toMatch(/has been created/);

    const saved = fake.state.media.find(media => media.mid === 7);
    expect(saved).toMatchObject({ name: 'Annual Report 2025', status: null });
    const stored = fake.state.files.get(saved.fid);
    expect(stored.filename).toBe('Annual Report 2025.pdf');
    expect(stored.bytes.equals(bytes)).toBe(true);
  });

  test('reports the site rejecting the file type', async () => {
    const result = await manager.uploadMedia('document', { filename: 'tool.exe', buffer: Buffer.from('MZ') });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/^Upload rejected: .*Only files with the following extensions are allowed: pdf zip/);
  });

  test('reports a form that does not save', async () => {
    const result = await manager.uploadMedia('document', {
      filename: 'ok.pdf', buffer: Buffer.from('%PDF'), name: 'FAIL'
    });
    expect(result.success).toBe(false);
    expect(result.error).toBe('Save failed: Name field is invalid.');
  });
});
