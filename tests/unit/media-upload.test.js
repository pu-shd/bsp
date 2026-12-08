/**
 * @vitest-environment jsdom
 *
 * PlaywrightManager.uploadMedia argument checks and the managed-file wait,
 * which reads the page through page.evaluate (run here against jsdom).
 * tests/integration/media-upload.test.js drives the full flow in Chromium.
 */

const { mockModule } = require('../helpers/mock-module');

mockModule('playwright', { chromium: { launch: vi.fn() } });

const PlaywrightManager = require('../../src/playwrightManager');

describe('PlaywrightManager - media upload', () => {
  let manager;
  let uploadButton;

  beforeEach(() => {
    process.env.BASE_URL = 'https://kornhauser.princeton.edu';
    uploadButton = {
      count: vi.fn().mockResolvedValue(1),
      isVisible: vi.fn().mockResolvedValue(true),
      click: vi.fn().mockResolvedValue(undefined)
    };
    manager = new PlaywrightManager();
    manager.page = {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn().mockReturnValue('https://kornhauser.princeton.edu/cas?destination=/media/add/document'),
      evaluate: vi.fn().mockImplementation((fn, arg) => Promise.resolve(fn(arg))),
      locator: vi.fn().mockReturnValue({ first: () => uploadButton })
    };
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.BASE_URL;
    document.body.innerHTML = '';
  });

  describe('uploadMedia argument checks', () => {
    test.each([
      ['Bad-Type', { filename: 'a.pdf', buffer: Buffer.from('x') }, /machine name/],
      ['document', { filename: 'a/b.pdf', buffer: Buffer.from('x') }, /path separator/],
      ['document', { filename: 'a.pdf', buffer: Buffer.alloc(0) }, /non-empty buffer/]
    ])('rejects %s %j', async (type, file, message) => {
      const result = await manager.uploadMedia(type, file);
      expect(result.success).toBe(false);
      expect(result.error).toMatch(message);
      expect(manager.page.goto).not.toHaveBeenCalled();
    });

    test('reports a login redirect instead of trying to upload', async () => {
      const result = await manager.uploadMedia('document', { filename: 'a.pdf', buffer: Buffer.from('x') });
      expect(manager.page.goto).toHaveBeenCalledWith(
        'https://kornhauser.princeton.edu/media/add/document', expect.any(Object)
      );
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/Could not open the document media form.*logged in/);
    });

    test('needs BASE_URL', async () => {
      delete process.env.BASE_URL;
      const result = await manager.uploadMedia('document', { filename: 'a.pdf', buffer: Buffer.from('x') });
      expect(result.error).toMatch(/BASE_URL/);
    });
  });

  describe('waitForManagedFileUpload', () => {
    test('returns the file ID and link once Drupal fills in the fids', async () => {
      document.body.innerHTML = `
        <div class="js-form-managed-file">
          <span class="file"><a href="https://kornhauser.princeton.edu/sites/g/files/x/files/2026-12/a.pdf">a.pdf</a></span>
          <input type="hidden" name="field_media_document[0][fids]" value="321">
        </div>`;
      await expect(manager.waitForManagedFileUpload(1000, 10)).resolves.toEqual({
        ok: true, fid: '321', href: 'https://kornhauser.princeton.edu/sites/g/files/x/files/2026-12/a.pdf'
      });
    });

    test('returns Drupal validation errors', async () => {
      document.body.innerHTML = `
        <div class="messages messages--error" role="alert">
          The specified file <em>a.exe</em> could not be uploaded.
          Only files with the following extensions are allowed: pdf docx.
        </div>`;
      const state = await manager.waitForManagedFileUpload(1000, 10);
      expect(state.ok).toBe(false);
      expect(state.error).toMatch(/could not be uploaded\. Only files with the following extensions/);
    });

    test('ignores empty fids and alert containers, then times out', async () => {
      document.body.innerHTML = `
        <div role="alert"> </div>
        <input type="hidden" name="field_media_document[0][fids]" value="">`;
      const state = await manager.waitForManagedFileUpload(60, 10);
      expect(state).toEqual({ ok: false, error: expect.stringMatching(/no upload result/) });
      // The grace period (3 s) is longer than this timeout, so no click
      expect(uploadButton.click).not.toHaveBeenCalled();
    });
  });
});

describe('PlaywrightManager - media save survives a late navigation', () => {
  const contextDestroyed = () =>
    new Error('page.evaluate: Execution context was destroyed, most likely because of a navigation');

  function savedPage({ failReads }) {
    let saveReads = 0;
    const button = {
      count: vi.fn().mockResolvedValue(1),
      click: vi.fn().mockResolvedValue(undefined),
      setInputFiles: vi.fn().mockResolvedValue(undefined),
      isVisible: vi.fn().mockResolvedValue(false)
    };
    let url = 'https://kornhauser.princeton.edu/media/add/document';
    return {
      goto: vi.fn().mockResolvedValue(undefined),
      url: vi.fn(() => url),
      waitForSelector: vi.fn().mockResolvedValue(undefined),
      waitForLoadState: vi.fn().mockResolvedValue(undefined),
      waitForFunction: vi.fn(async () => { url = 'https://kornhauser.princeton.edu/admin/content/media'; }),
      locator: vi.fn().mockReturnValue({ first: () => button }),
      evaluate: vi.fn(async (fn) => {
        if (fn.name === 'readManagedFileState') {
          return { ok: true, fid: '5', href: 'https://kornhauser.princeton.edu/files/documents/a.pdf' };
        }
        if (fn.name === 'readMediaSaveOutcome') {
          saveReads++;
          if (saveReads <= failReads) throw contextDestroyed();
          return { errors: [], status: 'Document a has been created.', mediaLink: 'https://kornhauser.princeton.edu/media/931/edit' };
        }
        return undefined;
      })
    };
  }

  beforeEach(() => {
    process.env.BASE_URL = 'https://kornhauser.princeton.edu';
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.BASE_URL;
  });

  test('retries reading the result page after Drupal navigates again', async () => {
    const manager = new PlaywrightManager();
    manager.page = savedPage({ failReads: 1 });
    manager.updateFormFields = vi.fn().mockResolvedValue({ updated: [], skipped: [] });

    const result = await manager.uploadMedia('document', { filename: 'a.pdf', buffer: Buffer.from('%PDF') });

    expect(result).toMatchObject({
      success: true, mediaId: 931, fileUrl: 'https://kornhauser.princeton.edu/files/documents/a.pdf'
    });
  });

  test('when the result page never settles, says the media may have been saved', async () => {
    const manager = new PlaywrightManager();
    manager.page = savedPage({ failReads: 99 });
    manager.updateFormFields = vi.fn().mockResolvedValue({ updated: [], skipped: [] });

    const result = await manager.uploadMedia('document', { filename: 'a.pdf', buffer: Buffer.from('%PDF') });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/may have been saved/);
    expect(result.possiblySaved).toBe(true);
  });
});
