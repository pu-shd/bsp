/**
 * findRedirects / saveRedirect end to end in real Chromium, against a local
 * stand-in for the Redirect module's admin pages. The stand-in mirrors what
 * BSP relies on: a list filtered by a substring of the source path, add and
 * edit forms, the duplicate-source error with a link to the existing
 * redirect, and the source field's blur AJAX, which disables the field while
 * the request runs (a disabled field is not submitted).
 */

const http = require('http');
const { chromium } = require('playwright');
const PlaywrightManager = require('../../src/playwrightManager');

vi.setConfig({ testTimeout: 60000, hookTimeout: 60000 });

const PAGE_SIZE = 2;
const key = path => path.replace(/^\/+|\/+$/g, '').toLowerCase();
const escape = value => String(value)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const FORM = (action, values, error = '') => `<!DOCTYPE html>
<html><body>
<form id="search-block-form" action="/search" method="get">
  <input name="keys"><input type="submit" data-drupal-selector="edit-submit" value="Search">
</form>
${error ? `<div class="messages messages--error" role="alert">${error}</div>` : ''}
<form id="redirect-redirect-${action.includes('/edit/') ? 'edit-' : ''}form" method="post" action="${action}">
  <span class="form-item__prefix">site/</span>
  <input type="text" name="redirect_source[0][path]" value="${escape(values.source || '')}">
  <div id="redirect-link-status"></div>
  <input type="text" name="redirect_redirect[0][uri]" value="${escape(values.destination || '')}">
  <input type="checkbox" name="enabled[value]" value="1" ${values.enabled === false ? '' : 'checked'}>
  <select name="status_code">
    ${[300, 301, 302, 303, 304, 305, 307].map(code =>
      `<option value="${code}" ${code === (values.statusCode || 301) ? 'selected' : ''}>${code}</option>`).join('')}
  </select>
  <input type="submit" data-drupal-selector="edit-submit" value="Save">
</form>
<script>
  // Like Drupal.Ajax: disable the element that triggered the request until
  // the response arrives
  const source = document.querySelector('[name="redirect_source[0][path]"]');
  source.addEventListener('blur', async () => {
    source.disabled = true;
    await fetch('/ajax-status', { method: 'POST' });
    source.disabled = false;
  });
</script>
</body></html>`;

const LIST = (rows, next, message = '') => `<!DOCTYPE html>
<html><body>
${message ? `<div class="messages messages--status" role="status">${message}</div>` : ''}
<table><thead><tr><th></th><th>From</th><th>To</th><th>Status code</th><th>Operations</th></tr></thead>
<tbody>${rows.map(r => `<tr>
  <td><input type="checkbox"></td>
  <td>/${escape(r.source)}</td>
  <td><a href="${escape(r.destination)}">${escape(r.destination)}</a></td>
  <td>${r.statusCode}</td>
  <td><a href="/admin/config/search/redirect/edit/${r.id}?destination=/admin/config/search/redirect">Edit</a></td>
</tr>`).join('')}</tbody></table>
${next ? `<nav class="pager"><li class="pager__item pager__item--next"><a href="${next}">Next</a></li></nav>` : ''}
</body></html>`;

function startFakeRedirectModule() {
  const state = { redirects: [], nextId: 10, posts: 0, loggedIn: true };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://local');
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const html = (status, markup) => {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(markup);
      };
      const redirect = location => {
        res.writeHead(303, { Location: location });
        res.end();
      };
      const form = () => new URLSearchParams(Buffer.concat(chunks).toString());

      if (url.pathname.startsWith('/admin/') && !state.loggedIn) {
        return redirect(`/cas?destination=${encodeURIComponent(url.pathname)}`);
      }
      if (url.pathname === '/cas') return html(200, 'CAS login');

      if (req.method === 'POST' && url.pathname === '/ajax-status') {
        // Slow enough that an immediate Save lands while the field is disabled
        return setTimeout(() => html(200, '[]'), 700);
      }

      if (req.method === 'GET' && url.pathname === '/admin/config/search/redirect') {
        const filter = (url.searchParams.get('redirect_source__path') || '').toLowerCase();
        const page = parseInt(url.searchParams.get('page') || '0', 10);
        const matches = state.redirects.filter(r => !r.hiddenFromList && r.source.toLowerCase().includes(filter));
        const rows = matches.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
        let next = null;
        if ((page + 1) * PAGE_SIZE < matches.length) {
          const nextUrl = new URL(url.href);
          nextUrl.searchParams.set('page', String(page + 1));
          next = `${nextUrl.pathname}${nextUrl.search}`;
        }
        return html(200, LIST(rows, next, url.searchParams.get('saved') ? 'The redirect has been saved.' : ''));
      }

      if (req.method === 'GET' && url.pathname === '/admin/config/search/redirect/add') {
        return html(200, FORM('/admin/config/search/redirect/add', {}));
      }

      const editMatch = url.pathname.match(/^\/admin\/config\/search\/redirect\/edit\/(\d+)$/);
      const submitted = () => {
        const data = form();
        return {
          source: data.get('redirect_source[0][path]'),
          destination: data.get('redirect_redirect[0][uri]') || '',
          enabled: data.get('enabled[value]') === '1',
          statusCode: parseInt(data.get('status_code'), 10)
        };
      };

      if (req.method === 'POST' && url.pathname === '/admin/config/search/redirect/add') {
        state.posts++;
        const values = submitted();
        if (!values.source) return html(200, FORM(url.pathname, values, 'Path field is required.'));
        if (values.destination === 'https://example.com/FAIL') {
          return html(200, FORM(url.pathname, values, 'The To field is invalid.'));
        }
        const existing = state.redirects.find(r => key(r.source) === key(values.source));
        if (existing) {
          return html(200, FORM(url.pathname, values,
            `The source path ${escape(values.source)} is already being redirected. Do you want to ` +
            `<a href="/admin/config/search/redirect/edit/${existing.id}">edit the existing redirect</a>?`));
        }
        state.redirects.push({ id: state.nextId, ...values });
        state.nextId += 5;
        return redirect('/admin/config/search/redirect?saved=1');
      }

      if (editMatch) {
        const existing = state.redirects.find(r => r.id === parseInt(editMatch[1], 10));
        if (!existing) return html(404, 'not found');
        if (req.method === 'GET') return html(200, FORM(url.pathname, existing));
        state.posts++;
        const values = submitted();
        if (!values.source) return html(200, FORM(url.pathname, values, 'Path field is required.'));
        Object.assign(existing, values);
        return redirect('/admin/config/search/redirect?saved=1');
      }

      html(404, 'not found');
    });
  });

  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ server, state, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

describe('redirects in Chromium', () => {
  let fake;
  let browser;
  let manager;

  beforeAll(async () => {
    fake = await startFakeRedirectModule();
    browser = await chromium.launch({ headless: true });
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise(resolve => fake.server.close(resolve));
  });

  beforeEach(async () => {
    process.env.BASE_URL = fake.base;
    fake.state.redirects = [];
    fake.state.posts = 0;
    fake.state.loggedIn = true;
    manager = new PlaywrightManager();
    manager.page = await browser.newPage();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    await manager.page.close();
    vi.restoreAllMocks();
  });

  const seed = (source, destination, extra = {}) => {
    const entry = { id: fake.state.nextId, source, destination, enabled: true, statusCode: 301, ...extra };
    fake.state.nextId += 5;
    fake.state.redirects.push(entry);
    return entry;
  };

  test('creates a redirect from an encoded old URL and reads its id back', async () => {
    const result = await manager.saveRedirect({
      source: `${fake.base}/%7Euser/Orf%20467_Report&Links.pdf`,
      destination: 'https://new.example.edu/files/Orf%20467_Report%26Links.pdf'
    });

    expect(result).toMatchObject({ success: true, action: 'created', source: '~user/Orf 467_Report&Links.pdf' });
    expect(fake.state.redirects).toHaveLength(1);
    expect(fake.state.redirects[0]).toMatchObject({
      source: '~user/Orf 467_Report&Links.pdf',
      destination: 'https://new.example.edu/files/Orf%20467_Report%26Links.pdf',
      enabled: true,
      statusCode: 301
    });
    expect(result.id).toBe(fake.state.redirects[0].id);
  });

  test('points an existing redirect at the new destination, matching a trailing slash', async () => {
    const existing = seed('~user/Papers', 'https://www.dropbox.com/old');

    const result = await manager.saveRedirect({
      source: '/~user/Papers/',
      destination: 'https://new.example.edu/papers.zip',
      statusCode: 302
    });

    expect(result).toMatchObject({
      success: true, action: 'updated', id: existing.id, previousDestination: 'https://www.dropbox.com/old'
    });
    // Found by the list lookup, not by falling back to the add form's
    // duplicate error
    expect(result.notes).toEqual([]);
    expect(fake.state.posts).toBe(1);
    expect(fake.state.redirects).toHaveLength(1);
    expect(existing).toMatchObject({ source: '~user/Papers', destination: 'https://new.example.edu/papers.zip', statusCode: 302 });
  });

  test('leaves a redirect that already has the destination unchanged', async () => {
    const existing = seed('~user/a b.pdf', 'https://new.example.edu/a%20b.pdf');

    const result = await manager.saveRedirect({ source: '/~user/a%20b.pdf', destination: 'https://new.example.edu/a b.pdf' });

    expect(result).toMatchObject({ success: true, action: 'unchanged', id: existing.id });
    expect(fake.state.posts).toBe(0);
  });

  test('keeps an existing redirect whose destination matches a keep prefix', async () => {
    const existing = seed('~user/Papers/index.html', 'https://new.example.edu/papers');

    const result = await manager.saveRedirect({
      source: '/~user/Papers/index.html',
      destination: 'https://new.example.edu/files/index.html.zip',
      keep: ['https://new.example.edu/papers']
    });

    expect(result).toMatchObject({ success: true, action: 'kept', id: existing.id, previousDestination: 'https://new.example.edu/papers' });
    expect(existing.destination).toBe('https://new.example.edu/papers');
    expect(fake.state.posts).toBe(0);
  });

  test('reports a redirect already at its destination as unchanged, even under a keep prefix', async () => {
    const existing = seed('~user/done.pdf', 'https://new.example.edu/files/done.pdf');

    const result = await manager.saveRedirect({
      source: '/~user/done.pdf',
      destination: 'https://new.example.edu/files/done.pdf',
      keep: ['https://new.example.edu']
    });

    expect(result).toMatchObject({ success: true, action: 'unchanged', id: existing.id });
    expect(fake.state.posts).toBe(0);
  });

  test('stores a directory source without its trailing slash, which would never match', async () => {
    const result = await manager.saveRedirect({ source: '/~user/Folder/', destination: 'https://new.example.edu/folder.zip' });

    expect(result).toMatchObject({ success: true, action: 'created', source: '~user/Folder' });
    expect(fake.state.redirects[0].source).toBe('~user/Folder');
  });

  test('removes the trailing slash from an existing source while updating it', async () => {
    const existing = seed('~user/Folder/', 'https://new.example.edu/folder.zip');

    const result = await manager.saveRedirect({ source: '/~user/Folder/', destination: 'https://new.example.edu/folder.zip' });

    expect(result).toMatchObject({ success: true, action: 'updated', id: existing.id });
    expect(existing).toMatchObject({ source: '~user/Folder', destination: 'https://new.example.edu/folder.zip' });
  });

  test('updates the duplicate the site reports when the list does not show it', async () => {
    const hidden = seed('~User/Hidden.pdf', 'https://old.example.edu/hidden.pdf', { hiddenFromList: true });

    const result = await manager.saveRedirect({ source: '/~user/hidden.pdf', destination: 'https://new.example.edu/hidden.pdf' });

    expect(result).toMatchObject({ success: true, action: 'updated', id: hidden.id });
    expect(result.notes.join(' ')).toMatch(/existing redirect \(id \d+\)/);
    expect(fake.state.redirects).toHaveLength(1);
    expect(hidden.destination).toBe('https://new.example.edu/hidden.pdf');
  });

  test('reports a validation error as a failed save', async () => {
    const result = await manager.saveRedirect({ source: '/~user/x.pdf', destination: 'https://example.com/FAIL' });

    expect(result.success).toBe(false);
    expect(result.possiblySaved).toBeUndefined();
    expect(result.error).toMatch(/^Save failed: .*To field is invalid/);
    expect(fake.state.redirects).toHaveLength(0);
  });

  test('finds matches across list pages, ignoring case and a trailing slash', async () => {
    seed('~user/docs/a.pdf', 'https://x/1');
    seed('~user/docs', 'https://x/2');
    seed('~user/docs/b.pdf', 'https://x/3');
    seed('~user/docs/c.pdf', 'https://x/4');
    seed('~USER/Docs/', 'https://x/5');

    const found = await manager.findRedirects('/~user/docs');

    expect(found.source).toBe('~user/docs');
    expect(found.matches.map(m => m.destination).sort()).toEqual(['https://x/2', 'https://x/5']);
  });

  test('refuses an old URL on another host', async () => {
    const result = await manager.saveRedirect({ source: 'https://elsewhere.example/~user/a.pdf', destination: 'https://x/a' });
    expect(result).toMatchObject({ success: false });
    expect(result.error).toMatch(/not 127\.0\.0\.1/);
  });

  test('explains a login redirect instead of filling the wrong page', async () => {
    fake.state.loggedIn = false;
    const result = await manager.saveRedirect({ source: '/~user/a.pdf', destination: 'https://x/a' });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Could not open the redirect list .*cas\?destination=/);
  });
});
