/**
 * src/runtime.js: where BSP keeps its files and how it reaches a browser,
 * in Docker (the default) or natively with the installed Chrome or Edge.
 */

const os = require('os');
const path = require('path');
const { defaultChannel, runtimeSettings, runtimeErrors } = require('../../src/runtime');
const { validateConfig } = require('../../src/config');

const CWD = path.resolve('/srv/bsp');
const ABS = path.resolve('/data/bsp');

describe('runtimeSettings', () => {
  test('without a browser channel it keeps the Docker layout', () => {
    expect(runtimeSettings({}, CWD)).toEqual({
      native: false,
      channel: null,
      listenHost: '0.0.0.0',
      storageDir: path.join(CWD, 'storage'),
      sharedDir: path.join(CWD, 'shared'),
      tmpDir: os.tmpdir()
    });
  });

  test('a browser channel turns on native mode, which listens on this computer only', () => {
    const settings = runtimeSettings({ BSP_BROWSER_CHANNEL: 'msedge' }, CWD);
    expect(settings.native).toBe(true);
    expect(settings.channel).toBe('msedge');
    expect(settings.listenHost).toBe('127.0.0.1');
  });

  test('paths and the listen address can be set', () => {
    const settings = runtimeSettings({
      BSP_BROWSER_CHANNEL: 'chrome',
      BSP_LISTEN_HOST: '::1',
      BSP_STORAGE_PATH: path.join(ABS, 's'),
      BSP_SHARED_PATH: path.join(ABS, 'shared'),
      BSP_TMP_PATH: path.join(ABS, 'tmp')
    }, CWD);
    expect(settings).toMatchObject({
      listenHost: '::1',
      storageDir: path.join(ABS, 's'),
      sharedDir: path.join(ABS, 'shared'),
      tmpDir: path.join(ABS, 'tmp')
    });
  });
});

describe('defaultChannel', () => {
  test('is Edge on Windows, where it is always installed, and Chrome elsewhere', () => {
    expect(defaultChannel('win32')).toBe('msedge');
    expect(defaultChannel('darwin')).toBe('chrome');
    expect(defaultChannel('linux')).toBe('chrome');
  });
});

describe('runtimeErrors', () => {
  test('accepts no settings, blank settings and valid settings', () => {
    expect(runtimeErrors({})).toEqual([]);
    expect(runtimeErrors({ BSP_BROWSER_CHANNEL: '', BSP_LISTEN_HOST: '', BSP_TMP_PATH: '' })).toEqual([]);
    expect(runtimeErrors({ BSP_BROWSER_CHANNEL: 'chrome', BSP_LISTEN_HOST: 'localhost', BSP_TMP_PATH: ABS })).toEqual([]);
  });

  test.each([
    [{ BSP_BROWSER_CHANNEL: 'firefox' }, /BSP_BROWSER_CHANNEL/],
    [{ BSP_LISTEN_HOST: '192.168.1.5' }, /BSP_LISTEN_HOST/],
    [{ BSP_STORAGE_PATH: 'relative/storage' }, /BSP_STORAGE_PATH/],
    [{ BSP_SHARED_PATH: './shared' }, /BSP_SHARED_PATH/],
    [{ BSP_TMP_PATH: 'tmp' }, /BSP_TMP_PATH/]
  ])('rejects %j', (env, pattern) => {
    const errors = runtimeErrors(env);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(pattern);
  });

  test('startup validation reports them', () => {
    const errors = validateConfig({ BASE_URL: 'https://site.princeton.edu', BSP_BROWSER_CHANNEL: 'safari' });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/BSP_BROWSER_CHANNEL/);
  });
});
