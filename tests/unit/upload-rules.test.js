const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  MAX_ZIP_INPUT_BYTES,
  extensionOf,
  mimeTypeFor,
  isIgnoredFile,
  validateUploadFilename,
  validateMediaType,
  siteHost,
  siteSchemaPath,
  loadSiteSchema,
  uploadRules,
  planUpload
} = require('../../src/upload');

const MB = 1024 * 1024;
const RULES = uploadRules({ maxBytes: 30 * MB, allowedExtensions: ['pdf', 'docx', 'zip'], zipFallback: true });

describe('planUpload', () => {
  test('uploads an allowed file under the limit as-is', () => {
    expect(planUpload({ name: 'a.pdf', size: 10 * MB }, RULES)).toEqual({ action: 'upload', reason: '' });
  });

  test('a file exactly at the limit still fits', () => {
    expect(planUpload({ name: 'a.pdf', size: 30 * MB }, RULES).action).toBe('upload');
  });

  test('matches extensions case-insensitively', () => {
    expect(planUpload({ name: 'A.PDF', size: 1 }, RULES).action).toBe('upload');
  });

  test('zips a file over the limit', () => {
    const plan = planUpload({ name: 'big.pdf', size: 30 * MB + 1 }, RULES);
    expect(plan.action).toBe('zip');
    expect(plan.reason).toMatch(/over the 30\.0 MB limit/);
  });

  test('zips a disallowed type', () => {
    const plan = planUpload({ name: 'data.sav', size: 100 }, RULES);
    expect(plan).toEqual({ action: 'zip', reason: 'type .sav is not allowed' });
  });

  test('zips a file with no extension', () => {
    expect(planUpload({ name: 'README', size: 100 }, RULES).reason).toBe('file has no extension');
  });

  test('fails instead of zipping when zipFallback is off', () => {
    const strict = uploadRules({ maxBytes: 10, allowedExtensions: ['pdf'] });
    expect(planUpload({ name: 'a.exe', size: 1 }, strict)).toEqual({ action: 'fail', reason: 'type .exe is not allowed' });
  });

  test('refuses to zip files too large to hold in memory', () => {
    const plan = planUpload({ name: 'video.mov', size: MAX_ZIP_INPUT_BYTES + 1 }, RULES);
    expect(plan.action).toBe('fail');
    expect(plan.reason).toMatch(/too large to zip/);
  });

  test.each(['.DS_Store', '._report.pdf', '~$draft.docx', 'Thumbs.db', 'desktop.ini', '.hidden.pdf'])(
    'skips the system file %s',
    (name) => {
      expect(planUpload({ name, size: 1 }, RULES).action).toBe('skip');
    }
  );
});

describe('uploadRules', () => {
  test('normalises extensions to lowercase without dots', () => {
    const rules = uploadRules({ maxBytes: 1, allowedExtensions: ['.PDF', 'Docx'] });
    expect([...rules.allowedExtensions]).toEqual(['pdf', 'docx']);
    expect(rules.zipFallback).toBe(false);
  });

  test.each([
    [undefined, /no upload block/],
    [{ maxBytes: 0, allowedExtensions: ['pdf'] }, /maxBytes/],
    [{ maxBytes: 1, allowedExtensions: [] }, /allowedExtensions/],
    [{ maxBytes: 1, allowedExtensions: ['pdf'], zipFallback: true }, /needs "zip"/]
  ])('rejects %j', (upload, message) => {
    expect(() => uploadRules(upload)).toThrow(message);
  });
});

describe('validateUploadFilename', () => {
  test('accepts ordinary names, including spaces and Unicode', () => {
    expect(validateUploadFilename('Annual Report – 2025.docx')).toBeNull();
  });

  test.each([
    [undefined, /required/],
    ['   ', /required/],
    ['a/b.pdf', /path separator/],
    ['a\\b.pdf', /path separator/],
    ['..', /not a file name/],
    ['bad\nname.pdf', /control characters/],
    ['x'.repeat(241), /240 bytes/]
  ])('rejects %j', (name, message) => {
    expect(validateUploadFilename(name)).toMatch(message);
  });
});

describe('validateMediaType', () => {
  test('accepts machine names and rejects anything else', () => {
    expect(validateMediaType('document')).toBeNull();
    expect(validateMediaType('ps_file')).toBeNull();
    for (const bad of ['', 'Document', '../x', 'a-b', undefined]) {
      expect(validateMediaType(bad)).toMatch(/machine name/);
    }
  });
});

describe('site schema lookup', () => {
  let root;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-schemas-'));
    fs.mkdirSync(path.join(root, 'sites', 'kornhauser.princeton.edu'), { recursive: true });
  });

  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('siteHost lowercases and rejects non-http URLs', () => {
    expect(siteHost('https://Kornhauser.Princeton.edu/')).toBe('kornhauser.princeton.edu');
    expect(siteHost('ftp://kornhauser.princeton.edu')).toBeNull();
    expect(siteHost('not a url')).toBeNull();
    expect(siteHost(undefined)).toBeNull();
  });

  test('builds schemas/sites/<host>/<type>.json', () => {
    expect(siteSchemaPath('https://kornhauser.princeton.edu', 'document', root))
      .toBe(path.join(root, 'sites', 'kornhauser.princeton.edu', 'document.json'));
    expect(siteSchemaPath('https://kornhauser.princeton.edu', '../x', root)).toBeNull();
    // A relative root resolves, and the result stays under <root>/sites
    expect(siteSchemaPath('https://kornhauser.princeton.edu', 'document', 'rel-root'))
      .toBe(path.resolve('rel-root', 'sites', 'kornhauser.princeton.edu', 'document.json'));
  });

  test('loads the schema for the site in BASE_URL', () => {
    const file = path.join(root, 'sites', 'kornhauser.princeton.edu', 'document.json');
    fs.writeFileSync(file, JSON.stringify({ contentType: 'document' }));
    expect(loadSiteSchema('https://kornhauser.princeton.edu', 'document', root)).toEqual({ contentType: 'document' });
  });

  test('returns null when the site has no schema', () => {
    expect(loadSiteSchema('https://other.princeton.edu', 'document', root)).toBeNull();
  });

  test('throws on a schema that is not JSON', () => {
    fs.writeFileSync(path.join(root, 'sites', 'kornhauser.princeton.edu', 'document.json'), '{nope');
    expect(() => loadSiteSchema('https://kornhauser.princeton.edu', 'document', root)).toThrow(/not valid JSON/);
  });
});

describe('file helpers', () => {
  test('extensionOf and mimeTypeFor', () => {
    expect(extensionOf('a.B.DOCX')).toBe('docx');
    expect(extensionOf('README')).toBe('');
    expect(mimeTypeFor('a.pdf')).toBe('application/pdf');
    expect(mimeTypeFor('a.zip')).toBe('application/zip');
    expect(mimeTypeFor('a.weird')).toBe('application/octet-stream');
  });

  test('isIgnoredFile looks only at the base name', () => {
    expect(isIgnoredFile('sub/.DS_Store')).toBe(true);
    expect(isIgnoredFile('.git-free/report.pdf')).toBe(false);
  });
});
