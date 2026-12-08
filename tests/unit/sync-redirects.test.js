const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  REPORT_COLUMNS,
  parseArgs,
  resolveSite,
  planRedirects,
  sendRedirect,
  applyResult,
  verifyRedirect,
  reverifyRows,
  readSettledRows,
  writeReport
} = require('../../examples/sync-redirects');
const { parseCSV } = require('../../src/csv');

const SITE = 'orfe.example.edu';
const NEW = 'https://k.example.edu/files';

const MAP = [
  'old_url,new_url,status,note',
  `http://${SITE}/~a/x.pdf,${NEW}/x.pdf,redirect,`,
  `http://${SITE}/%7Ea/x.pdf,${NEW}/x.pdf,redirect,`,
  `https://${SITE}/~a/Dir/,${NEW}/dir.zip,redirect,`,
  `http://${SITE}/~a/big.mp4,,oversized,1.4 GB even zipped`,
  `http://${SITE}/~a/gone.pdf,,no capture,`,
  `http://other.example.edu/~a/y.pdf,${NEW}/y.pdf,redirect,`,
  `http://${SITE}/~a/bad.pdf,not a url,redirect,`,
  `http://${SITE}/~a/c.pdf,${NEW}/c1.pdf,redirect,`,
  `http://${SITE}/~A/C.pdf,${NEW}/c2.pdf,redirect,`,
  ','
].join('\n');

let tmp;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-redirects-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

describe('sync-redirects - parseArgs', () => {
  test('defaults to a dry run with 301s', () => {
    const options = parseArgs(['--map', 'm.csv']);
    expect(options).toMatchObject({
      map: 'm.csv', execute: false, statusCode: 301, keep: [], only: [], verify: true, report: 'redirect-report.csv'
    });
  });

  test('reads every option', () => {
    const options = parseArgs([
      '--map', 'm.csv', '--site', 'ORFE.example.edu', '--from-column', 'a', '--to-column', 'b',
      '--status-column', 's', '--only', 'redirect', '--only', 'moved', '--keep-existing-to', 'https://k.edu',
      '--status-code', '302', '--execute', '--limit', '3', '--resume', '--delay', '0', '--report', 'r.csv',
      '--no-verify', '--api', 'http://localhost:9/'
    ]);
    expect(options).toMatchObject({
      site: 'orfe.example.edu', fromColumn: 'a', toColumn: 'b', statusColumn: 's', only: ['redirect', 'moved'],
      keep: ['https://k.edu'], statusCode: 302, execute: true, limit: 3, resume: true, delayMs: 0,
      report: 'r.csv', verify: false, apiBase: 'http://localhost:9'
    });
  });

  test.each([
    [['--status-code', '306'], /--status-code must be one of/],
    [['--limit', '0'], /--limit must be a positive integer/],
    [['--delay', '-1'], /--delay must be >= 0/],
    [['--keep-existing-to', 'javascript:x'], /--keep-existing-to/],
    [['--map'], /Missing value for --map/],
    [['m.csv'], /Unknown argument/]
  ])('rejects %j', (argv, message) => {
    expect(() => parseArgs(argv)).toThrow(message);
  });
});

describe('sync-redirects - resolveSite', () => {
  test('uses --site, then the BASE_URL host', () => {
    expect(resolveSite({ site: 'a.edu' }, 'https://b.edu')).toBe('a.edu');
    expect(resolveSite({ site: null }, 'https://B.edu/')).toBe('b.edu');
    expect(() => resolveSite({ site: null }, '')).toThrow(/BASE_URL/);
  });
});

describe('sync-redirects - planRedirects', () => {
  const plan = (text = MAP, extra = {}) => planRedirects(text, { ...parseArgs([]), ...extra }, SITE);

  test('groups spellings of one path and keeps every row for the report', () => {
    const { rows, groups } = plan();
    expect(rows).toHaveLength(9); // the blank last line is dropped

    expect(groups.map(g => [g.path, g.destination, g.rows.length])).toEqual([
      ['~a/x.pdf', `${NEW}/x.pdf`, 2],
      ['~a/Dir/', `${NEW}/dir.zip`, 1]
    ]);
    expect(rows[0].source_path).toBe('/~a/x.pdf');
    expect(rows[1].source_path).toBe('/~a/x.pdf');
  });

  test('skips rows whose status is not sent, with the reason', () => {
    const { rows } = plan();
    expect(rows[3]).toMatchObject({ status: 'skipped', note: 'oversized: 1.4 GB even zipped' });
    expect(rows[4]).toMatchObject({ status: 'skipped', note: 'no capture' });
  });

  test('skips other hosts and fails bad destinations', () => {
    const { rows } = plan();
    expect(rows[5]).toMatchObject({ status: 'skipped', note: expect.stringMatching(/not orfe\.example\.edu/) });
    expect(rows[6]).toMatchObject({ status: 'failed', note: expect.stringMatching(/http\(s\) URL/) });
  });

  test('fails both rows when one path has two destinations', () => {
    const { rows, groups } = plan();
    expect(rows[7]).toMatchObject({ status: 'failed', note: expect.stringMatching(/conflicting destinations/) });
    expect(rows[8]).toMatchObject({ status: 'failed' });
    expect(groups.some(g => g.path.toLowerCase() === '~a/c.pdf')).toBe(false);
  });

  test('--only picks other statuses', () => {
    const { groups, rows } = plan(MAP, { only: ['oversized'] });
    expect(groups).toHaveLength(0);
    expect(rows[3]).toMatchObject({ status: 'failed', note: expect.stringMatching(/non-empty/) });
  });

  test('sends every row when the map has no status column', () => {
    const { groups } = plan(`from,to\n/~a/x.pdf,${NEW}/x.pdf\n`, { fromColumn: 'from', toColumn: 'to' });
    expect(groups).toHaveLength(1);
  });

  test('needs its columns', () => {
    expect(() => plan('a,b\n1,2\n')).toThrow(/needs a "old_url" column/);
    expect(() => plan('old_url,new_url\n/a,/b\n', { only: ['redirect'] })).toThrow(/--only needs a "status" column/);
  });
});

describe('sync-redirects - sendRedirect', () => {
  test('PUTs the path with options', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true, action: 'created' })));
    vi.stubGlobal('fetch', fetchMock);

    const result = await sendRedirect('http://api', { path: '~a/x y.pdf', destination: `${NEW}/x.pdf` },
      { statusCode: 301, keep: ['https://k.edu'] });

    expect(result).toEqual({ success: true, action: 'created' });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api/redirects');
    expect(init.method).toBe('PUT');
    expect(JSON.parse(init.body)).toEqual({
      source: '/~a/x y.pdf', destination: `${NEW}/x.pdf`, statusCode: 301, keep: ['https://k.edu']
    });
  });
});

describe('sync-redirects - applyResult', () => {
  const group = () => ({ rows: [{ status: 'planned' }, { status: 'planned' }] });

  test('copies a success onto every row', () => {
    const g = group();
    applyResult(g, { success: true, action: 'updated', id: 391, previousDestination: 'https://dropbox/x', notes: ['n'] });
    expect(g.rows).toEqual([
      { status: 'updated', redirect_id: '391', previous_destination: 'https://dropbox/x', note: 'n' },
      { status: 'updated', redirect_id: '391', previous_destination: 'https://dropbox/x', note: 'n' }
    ]);
  });

  test('marks a possibly-saved failure unverified and others failed', () => {
    const a = group();
    applyResult(a, { success: false, possiblySaved: true, error: 'timeout. may have been saved' });
    expect(a.rows[0]).toMatchObject({ status: 'unverified', note: 'timeout. may have been saved' });

    const b = group();
    applyResult(b, { success: false, error: 'Save failed: x' });
    expect(b.rows[1]).toMatchObject({ status: 'failed', note: 'Save failed: x' });

    const c = group();
    applyResult(c, undefined);
    expect(c.rows[0]).toMatchObject({ status: 'failed', note: 'unknown error' });
  });
});

describe('sync-redirects - verifyRedirect', () => {
  const reply = (status, location) => new Response(null, { status, headers: location ? { location } : {} });

  test('follows http -> https on the site and matches the destination decoded', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(reply(301, `https://${SITE}/~a/x%20y.pdf`))
      .mockResolvedValueOnce(reply(301, `${NEW}/x%20y%26z.pdf`));

    expect(await verifyRedirect(`http://${SITE}/~a/x%20y.pdf`, `${NEW}/x%20y%26z.pdf`, { h: '1' }, fetchMock)).toBe('');
    expect(fetchMock.mock.calls[0][1]).toEqual({ method: 'HEAD', headers: { h: '1' }, redirect: 'manual' });
    expect(fetchMock.mock.calls[1][0]).toBe(`https://${SITE}/~a/x%20y.pdf`);
  });

  test('accepts a Location where Drupal turned a plus into a space', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(301, `${NEW}/DOT%20AV%20Policy.pdf`));
    expect(await verifyRedirect(`https://${SITE}/~a/DOT+AV+Policy.pdf`, `${NEW}/DOT%2BAV%2BPolicy.pdf`, {}, fetchMock)).toBe('');
  });

  test('still tells other characters apart', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(301, `${NEW}/DOT-AV-Policy.pdf`));
    expect(await verifyRedirect(`https://${SITE}/a`, `${NEW}/DOT%2BAV%2BPolicy.pdf`, {}, fetchMock))
      .toBe(`redirects to ${NEW}/DOT-AV-Policy.pdf`);
  });

  test('reports the wrong destination', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(301, 'https://www.dropbox.com/x'));
    expect(await verifyRedirect(`https://${SITE}/a`, `${NEW}/a`, {}, fetchMock)).toBe('redirects to https://www.dropbox.com/x');
  });

  test('reports a page that does not redirect', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(404));
    expect(await verifyRedirect(`https://${SITE}/a`, `${NEW}/a`, {}, fetchMock)).toBe(`HTTP 404 at https://${SITE}/a`);
  });

  test('gives up on a loop', async () => {
    const fetchMock = vi.fn().mockResolvedValue(reply(301, `https://${SITE}/loop`));
    expect(await verifyRedirect(`https://${SITE}/a`, `${NEW}/a`, {}, fetchMock)).toMatch(/more than 5 redirects/);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  test('retries a network error before reporting it, with its cause', async () => {
    const error = new TypeError('fetch failed', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
    const fetchMock = vi.fn().mockRejectedValue(error);
    expect(await verifyRedirect(`https://${SITE}/a`, `${NEW}/a`, {}, fetchMock, { retryDelayMs: 0 }))
      .toBe('check failed: fetch failed (UND_ERR_SOCKET: other side closed)');
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(await verifyRedirect('/relative', `${NEW}/a`, {}, fetchMock)).toBe('not a URL: /relative');
  });

  test('passes when a retry after a network error succeeds', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed'))
      .mockResolvedValueOnce(reply(301, `${NEW}/a`));
    expect(await verifyRedirect(`https://${SITE}/a`, `${NEW}/a`, {}, fetchMock, { retryDelayMs: 0 })).toBe('');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('sync-redirects - reverifyRows', () => {
  test('rechecks redirecting rows, replacing earlier check notes', async () => {
    const rows = [
      { old_url: 'u1', new_url: 'n1', status: 'created', verified: 'no', note: 'check: HTTP 404 at u1' },
      { old_url: 'u2', new_url: 'n2', status: 'kept', previous_destination: 'p2', verified: 'yes', note: 'kept; check: old' },
      { old_url: 'u3', new_url: 'n3', status: 'updated', verified: 'yes', note: '' },
      { old_url: 'u4', new_url: '', status: 'skipped', verified: '', note: 'oversized' }
    ];
    const verify = vi.fn(async (url, expected) => (url === 'u3' ? `redirects to elsewhere, not ${expected}` : ''));

    expect(await reverifyRows(rows, verify)).toBe(1);
    expect(verify.mock.calls).toEqual([['u1', 'n1'], ['u2', 'p2'], ['u3', 'n3']]);
    expect(rows[0]).toMatchObject({ verified: 'yes', note: '' });
    expect(rows[1]).toMatchObject({ verified: 'yes', note: 'kept' });
    expect(rows[2]).toMatchObject({ verified: 'no', note: 'check: redirects to elsewhere, not n3' });
    expect(rows[3]).toMatchObject({ verified: '', note: 'oversized' });
  });

  test('parseArgs accepts --verify-only', () => {
    expect(parseArgs(['--verify-only', '--report', 'r.csv'])).toMatchObject({ verifyOnly: true, report: 'r.csv' });
  });
});

describe('sync-redirects - report', () => {
  test('writes the report atomically and reads settled rows back for --resume', () => {
    const report = path.join(tmp, 'r.csv');
    const row = (old_url, status) => ({ old_url, source_path: '/a', new_url: '/b', status, redirect_id: '1',
      previous_destination: '', verified: 'yes', note: 'with, comma' });
    writeReport(report, [
      row('u1', 'created'), row('u2', 'updated'), row('u3', 'unchanged'), row('u4', 'kept'),
      row('u5', 'unverified'), row('u6', 'failed'), row('u7', 'skipped'), row('u8', 'planned')
    ]);

    expect(fs.existsSync(`${report}.tmp`)).toBe(false);
    expect(parseCSV(fs.readFileSync(report, 'utf8')).headers).toEqual(REPORT_COLUMNS);
    const settled = readSettledRows(report);
    expect([...settled.keys()]).toEqual(['u1', 'u2', 'u3', 'u4', 'u5']);
    expect(settled.get('u1').note).toBe('with, comma');
    expect(readSettledRows(path.join(tmp, 'missing.csv')).size).toBe(0);
  });
});
