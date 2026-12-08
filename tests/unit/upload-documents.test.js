const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const {
  REPORT_COLUMNS,
  parseArgs,
  loadSchema,
  listFiles,
  mediaNameFor,
  prepareFile,
  uploadFile,
  extraHeaders,
  verifyUrl,
  rowFromResult,
  readUploadedRows,
  writeReport,
  readColumnMap,
  isExcluded,
  chooseName
} = require('../../examples/upload-documents');
const { uploadRules } = require('../../src/upload');
const { parseCSV } = require('../../src/csv');

const SCHEMA = {
  contentType: 'document',
  entityType: 'media',
  site: 'kornhauser.princeton.edu',
  addPath: 'media/add/document',
  upload: { maxBytes: 1000, allowedExtensions: ['pdf', 'docx', 'zip'], zipFallback: true },
  fields: { file: { selector: 'input[type="file"]', type: 'file', required: true } }
};

let tmp;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-upload-'));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

describe('upload-documents - parseArgs', () => {
  test('defaults to a recursive dry run of document media with a CSV report', () => {
    const options = parseArgs([]);
    expect(options).toMatchObject({
      execute: false, mediaType: 'document', recursive: true, report: 'upload-report.csv',
      verify: true, nameFrom: 'content', published: null, resume: false
    });
  });

  test('reads flags and a bare folder path', () => {
    const options = parseArgs(['docs', '--execute', '--unpublished', '--no-recursive', '--limit', '2', '--resume', '--no-verify', '--no-name']);
    expect(options).toMatchObject({
      dir: 'docs', execute: true, published: false, recursive: false, limit: 2, resume: true, verify: false, nameFrom: 'none'
    });
  });

  test('validates values', () => {
    expect(() => parseArgs(['--limit', '0'])).toThrow(/positive integer/);
    expect(() => parseArgs(['--type', '../x'])).toThrow(/machine name/);
    expect(() => parseArgs(['--bogus'])).toThrow(/Unknown argument/);
    expect(() => parseArgs(['--dir'])).toThrow(/Missing value/);
  });
});

describe('upload-documents - loadSchema', () => {
  test('finds the site schema from BASE_URL', () => {
    const dir = path.join(tmp, 'sites', 'kornhauser.princeton.edu');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'document.json'), JSON.stringify(SCHEMA));

    const { schemaPath, rules } = loadSchema({ mediaType: 'document' }, 'https://kornhauser.princeton.edu', tmp);
    expect(schemaPath).toBe(path.join(dir, 'document.json'));
    expect(rules.maxBytes).toBe(1000);
    expect(rules.zipFallback).toBe(true);
  });

  test('explains how to get a missing site schema', () => {
    expect(() => loadSchema({ mediaType: 'document' }, 'https://kornhauser.princeton.edu', tmp))
      .toThrow(/git submodule update --init/);
  });

  test('requires BASE_URL unless --schema is given', () => {
    expect(() => loadSchema({ mediaType: 'document' }, '', tmp)).toThrow(/BASE_URL/);
    const file = path.join(tmp, 'custom.json');
    fs.writeFileSync(file, JSON.stringify(SCHEMA));
    expect(loadSchema({ mediaType: 'document', schema: file }, undefined).rules.maxBytes).toBe(1000);
  });
});

describe('upload-documents - listFiles', () => {
  beforeEach(() => {
    fs.mkdirSync(path.join(tmp, 'sub'));
    fs.mkdirSync(path.join(tmp, '.git'));
    fs.writeFileSync(path.join(tmp, 'b.pdf'), 'b');
    fs.writeFileSync(path.join(tmp, 'a.docx'), 'a');
    fs.writeFileSync(path.join(tmp, 'sub', 'c.pdf'), 'c');
    fs.writeFileSync(path.join(tmp, '.git', 'HEAD'), 'x');
    fs.symlinkSync(path.join(tmp, 'b.pdf'), path.join(tmp, 'link.pdf'));
  });

  test('lists files recursively in a stable order, skipping hidden folders and symlinks', () => {
    expect(listFiles(tmp)).toEqual(['a.docx', 'b.pdf', path.join('sub', 'c.pdf')]);
  });

  test('stays in the top folder with recursive off', () => {
    expect(listFiles(tmp, false)).toEqual(['a.docx', 'b.pdf']);
  });
});

describe('upload-documents - prepareFile', () => {
  const rules = uploadRules(SCHEMA.upload);
  const write = (name, data) => {
    const file = path.join(tmp, name);
    fs.writeFileSync(file, data);
    return file;
  };

  test('sends an allowed small file unchanged', () => {
    const file = write('a.pdf', 'pdf bytes');
    const prepared = prepareFile(file, 9, rules);
    expect(prepared).toMatchObject({ status: 'ready', uploadName: 'a.pdf', note: '' });
    expect(prepared.data.toString()).toBe('pdf bytes');
  });

  test('zips a disallowed type into <name>.zip', () => {
    const file = write('data.sav', 'x'.repeat(500));
    const prepared = prepareFile(file, 500, rules);
    expect(prepared.status).toBe('ready');
    expect(prepared.uploadName).toBe('data.sav.zip');
    expect(prepared.note).toBe('zipped: type .sav is not allowed');
    expect(prepared.data.readUInt32LE(0)).toBe(0x04034b50);
  });

  test('zips an oversized file that compresses under the limit', () => {
    const file = write('big.pdf', 'a'.repeat(5000));
    const prepared = prepareFile(file, 5000, rules);
    expect(prepared.uploadName).toBe('big.pdf.zip');
    expect(prepared.data.length).toBeLessThanOrEqual(1000);
    // The archive really holds the original bytes
    const nameLength = prepared.data.readUInt16LE(26);
    const size = prepared.data.readUInt32LE(18);
    const body = prepared.data.subarray(30 + nameLength, 30 + nameLength + size);
    expect(zlib.inflateRawSync(body).toString()).toBe('a'.repeat(5000));
  });

  test('fails a file that is still too big after zipping', () => {
    const file = write('noise.pdf', require('crypto').randomBytes(3000));
    const prepared = prepareFile(file, 3000, rules);
    expect(prepared.status).toBe('failed');
    expect(prepared.note).toMatch(/still .* after zipping/);
  });

  test('skips system files without reading them', () => {
    expect(prepareFile(path.join(tmp, '.DS_Store'), 10, rules)).toEqual({ status: 'skipped', note: 'hidden or system file' });
  });
});

describe('upload-documents - uploadFile', () => {
  test('posts raw bytes with the file name, media name and status in the query', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);

    const data = Buffer.from('bytes');
    await uploadFile('http://localhost:3000', 'document', {
      uploadName: 'Report & Plan.pdf', data, name: 'Report & Plan', published: false
    });

    const [url, init] = fetchMock.mock.calls[0];
    const parsed = new URL(url);
    expect(parsed.pathname).toBe('/media/document');
    expect(parsed.searchParams.get('filename')).toBe('Report & Plan.pdf');
    expect(parsed.searchParams.get('name')).toBe('Report & Plan');
    expect(parsed.searchParams.get('published')).toBe('false');
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/octet-stream');
    expect(init.body).toBe(data);
  });

  test('leaves name and status out when not set', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('{}'));
    vi.stubGlobal('fetch', fetchMock);
    await uploadFile('http://x', 'document', { uploadName: 'a.pdf', data: Buffer.from('a'), name: null, published: null });
    const params = new URL(fetchMock.mock.calls[0][0]).searchParams;
    expect(params.has('name')).toBe(false);
    expect(params.has('published')).toBe(false);
  });
});

describe('upload-documents - verifyUrl', () => {
  test('sends EXTRA_HTTP_HEADERS and returns no note for a 200', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await verifyUrl('https://site/files/a.pdf', extraHeaders('{"x-bypass":"1"}'))).toBe('');
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'HEAD', headers: { 'x-bypass': '1' } });
  });

  test('notes a non-2xx answer or a network error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 404 })));
    expect(await verifyUrl('https://site/a.pdf', {})).toBe('URL check returned HTTP 404');
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('ENOTFOUND')));
    expect(await verifyUrl('https://site/a.pdf', {})).toBe('URL check failed: ENOTFOUND');
  });

  test('extraHeaders ignores invalid JSON', () => {
    expect(extraHeaders('{bad')).toEqual({});
    expect(extraHeaders('[1]')).toEqual({});
    expect(extraHeaders(undefined)).toEqual({});
  });
});

describe('upload-documents - report rows', () => {
  const base = { file: 'a.sav', size_bytes: '5', uploaded_as: 'a.sav.zip', status: '', url: '', media_id: '', note: '' };
  const prepared = { note: 'zipped: type .sav is not allowed' };

  test('records the URL and media ID of an upload, keeping the zip note', () => {
    const row = rowFromResult(base, {
      success: true, fileUrl: 'https://k.princeton.edu/files/a.sav.zip', mediaId: 7, skippedFields: []
    }, prepared);
    expect(row).toMatchObject({
      status: 'uploaded', url: 'https://k.princeton.edu/files/a.sav.zip', media_id: '7',
      note: 'zipped: type .sav is not allowed'
    });
  });

  test('records the reason for a failure', () => {
    const row = rowFromResult(base, { success: false, error: 'Upload rejected: too big' }, { note: '' });
    expect(row).toMatchObject({ status: 'failed', note: 'Upload rejected: too big', url: '' });
  });

  test('records a save whose result was lost as unverified, not failed', () => {
    const row = rowFromResult(base, {
      success: false, possiblySaved: true, error: 'Execution context was destroyed. The media may have been saved; check the site before retrying.'
    }, { note: '' });
    expect(row.status).toBe('unverified');
    expect(row.note).toMatch(/may have been saved/);
  });

  test('notes fields that were not set and a missing URL', () => {
    const row = rowFromResult(base, {
      success: true, fileUrl: null, mediaId: 9, mediaUrl: 'https://k/media/9',
      skippedFields: [{ field: 'name', reason: 'Field not found' }]
    }, { note: '' });
    expect(row.status).toBe('uploaded');
    expect(row.note).toBe('fields not set: name (Field not found); file URL not found; see https://k/media/9');
  });

  test('a written report reads back, and --resume keeps only uploaded rows', () => {
    const file = path.join(tmp, 'upload-report.csv');
    writeReport(file, [
      { ...base, file: 'a, "quoted".pdf', status: 'uploaded', url: 'https://k/a.pdf', media_id: '1' },
      { ...base, file: 'b.pdf', status: 'failed', note: 'line one\nline two' },
      { ...base, file: 'c.pdf', status: 'unverified', note: 'may have been saved' }
    ]);

    const { headers, rows } = parseCSV(fs.readFileSync(file, 'utf8'));
    expect(headers).toEqual(REPORT_COLUMNS);
    expect(rows).toHaveLength(3);
    expect(fs.existsSync(`${file}.tmp`)).toBe(false);

    const uploaded = readUploadedRows(file);
    // Unverified rows are kept too, so --resume never re-sends a possible save
    expect([...uploaded.keys()]).toEqual(['a, "quoted".pdf', 'c.pdf']);
    expect(readUploadedRows(path.join(tmp, 'missing.csv')).size).toBe(0);
  });

  test('mediaNameFor drops the extension and folders', () => {
    expect(mediaNameFor(path.join('sub', 'Annual Report.v2.pdf'))).toBe('Annual Report.v2');
    expect(mediaNameFor('README')).toBe('README');
  });
});

describe('upload-documents - names, sources and excludes', () => {
  test('--name-from and --names are parsed and validated', () => {
    expect(parseArgs(['--name-from', 'filename']).nameFrom).toBe('filename');
    expect(() => parseArgs(['--name-from', 'title'])).toThrow(/content, filename or none/);
    const options = parseArgs(['--names', 'n.csv', '--sources', 's.csv', '--exclude', 'a.txt', '--exclude', 'b/c.pdf']);
    expect(options).toMatchObject({ names: 'n.csv', sources: 's.csv', exclude: ['a.txt', 'b/c.pdf'] });
  });

  test('chooseName prefers an override, then content, and honours filename/none', async () => {
    const extract = vi.fn().mockResolvedValue({ title: 'New Jersey’s area-wide aTaxi system', source: 'first slide title' });
    const overrides = new Map([['b.pdf', 'Hand-written name']]);
    const content = { nameFrom: 'content' };

    expect(await chooseName('b.pdf', '/d/b.pdf', content, overrides, extract)).toEqual({ name: 'Hand-written name', source: 'override' });
    expect(await chooseName('aTaxi Presentation.pptx', '/d/a.pptx', content, overrides, extract))
      .toEqual({ name: 'New Jersey’s area-wide aTaxi system', source: 'first slide title' });
    expect(await chooseName('sub/aTaxi Presentation.pptx', '/d/a', { nameFrom: 'filename' }, overrides, extract))
      .toEqual({ name: 'aTaxi Presentation', source: 'file name' });
    expect((await chooseName('a.pdf', '/d/a', { nameFrom: 'none' }, overrides, extract)).name).toBe('');
    expect(extract).toHaveBeenCalledTimes(1);
  });

  test('chooseName passes on extraction warnings', async () => {
    const extract = vi.fn().mockResolvedValue({ title: 'a', source: 'file name', warning: 'install poppler' });
    expect(await chooseName('a.pdf', '/d/a.pdf', { nameFrom: 'content' }, new Map(), extract))
      .toMatchObject({ warning: 'install poppler' });
  });

  test('readColumnMap reads an edited report and ignores blank names', () => {
    const file = path.join(tmp, 'edited.csv');
    fs.writeFileSync(file, 'file,status,name\na.pdf,planned,Better Name\nb.pdf,planned,\n');
    expect([...readColumnMap(file, 'name')]).toEqual([['a.pdf', 'Better Name']]);
    expect(() => readColumnMap(file, 'original_url')).toThrow(/needs "file" and "original_url"/);
  });

  test('isExcluded matches a relative path or a base name', () => {
    expect(isExcluded('recovery-index.txt', ['recovery-index.txt'])).toBe(true);
    expect(isExcluded(path.join('sub', 'a.pdf'), ['sub/a.pdf'])).toBe(true);
    expect(isExcluded(path.join('sub', 'a.pdf'), ['a.pdf'])).toBe(true);
    expect(isExcluded(path.join('sub', 'a.pdf'), ['other/a.pdf'])).toBe(false);
  });
});
