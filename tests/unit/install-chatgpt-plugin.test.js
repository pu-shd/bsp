/**
 * scripts/install-chatgpt-plugin.js: adds the bsp entry to a throwaway
 * personal marketplace file. Runs on macOS, Linux and Windows.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { main } = require('../../scripts/install-chatgpt-plugin.js');

const REPO = path.join(__dirname, '..', '..');
let home;
let root;
let file;

function makeClone(dir) {
  fs.mkdirSync(path.join(dir, 'plugins', 'bsp'), { recursive: true });
  fs.copyFileSync(path.join(REPO, 'plugins', 'bsp', 'plugin.json'), path.join(dir, 'plugins', 'bsp', 'plugin.json'));
  return dir;
}

function run(args = [], opts = {}) {
  const lines = [];
  const code = main(args, { home, root, log: (line) => lines.push(line), ...opts });
  return { code, out: lines.join('\n') };
}

const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-home-'));
  root = makeClone(path.join(home, 'Documents', 'bsp clone'));
  file = path.join(home, '.agents', 'plugins', 'marketplace.json');
});

afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

describe('install-chatgpt-plugin', () => {
  test('creates a personal marketplace with a home-relative, forward-slash path', () => {
    const result = run();
    expect(result.code).toBe(0);
    expect(read()).toEqual({
      name: 'personal',
      interface: { displayName: 'Personal' },
      plugins: [{
        name: 'bsp',
        source: { source: 'local', path: './Documents/bsp clone/plugins/bsp' },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
        category: 'Productivity'
      }]
    });
    expect(result.out).toMatch(/Added bsp@personal/);
    expect(result.out).toMatch(/restart the ChatGPT desktop app/);
  });

  test('keeps other entries and the marketplace name, and replaces an old bsp entry', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({
      name: 'mine', extra: true,
      plugins: [{ name: 'other', source: { source: 'local', path: './x' } }, { name: 'bsp', source: { source: 'local', path: './old' } }]
    }));
    expect(run().out).toMatch(/Updated bsp@mine/);
    const data = read();
    expect(data.name).toBe('mine');
    expect(data.extra).toBe(true);
    expect(data.plugins.map((p) => p.name)).toEqual(['other', 'bsp']);
    expect(data.plugins[1].source.path).toBe('./Documents/bsp clone/plugins/bsp');
  });

  test('a rerun changes nothing', () => {
    run();
    const before = fs.readFileSync(file, 'utf8');
    const mtime = fs.statSync(file).mtimeMs;
    expect(run().out).toMatch(/already listed/);
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(fs.statSync(file).mtimeMs).toBe(mtime);
  });

  test('--dry-run writes nothing', () => {
    const result = run(['--dry-run']);
    expect(result.out).toMatch(/would add bsp@personal/);
    expect(fs.existsSync(path.join(home, '.agents'))).toBe(false);
  });

  test('--uninstall removes only the bsp entry, and is safe to repeat', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ name: 'mine', plugins: [{ name: 'other' }] }));
    run();
    expect(run(['--uninstall', '--dry-run']).out).toMatch(/would remove/);
    expect(read().plugins.map((p) => p.name)).toEqual(['other', 'bsp']);
    expect(run(['--uninstall']).out).toMatch(/Removed bsp@mine/);
    expect(read().plugins.map((p) => p.name)).toEqual(['other']);
    expect(run(['--uninstall']).out).toMatch(/nothing to remove/);
  });

  test('refuses a clone outside the home folder, and names the CLI alternative', () => {
    const outside = makeClone(fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-outside-')));
    try {
      expect(() => run([], { root: outside })).toThrow(/outside your home folder.*codex plugin marketplace add/);
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  test.each([
    ['not JSON', '{oops', /not valid JSON/],
    ['not a marketplace', '[1,2]', /not a plugin marketplace/],
    ['a plugins value that is not a list', '{"name":"m","plugins":{}}', /not a list/]
  ])('leaves a marketplace file that is %s untouched', (_label, content, message) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    expect(() => run()).toThrow(message);
    expect(fs.readFileSync(file, 'utf8')).toBe(content);
  });

  test('refuses a folder without the plugin, and unknown options', () => {
    expect(() => run([], { root: home })).toThrow(/has no plugin.json/);
    expect(() => run(['--force'])).toThrow(/Unknown option/);
  });
});

describe('plugins/bsp and .agents/plugins/marketplace.json', () => {
  const plugin = JSON.parse(fs.readFileSync(path.join(REPO, 'plugins', 'bsp', 'plugin.json'), 'utf8'));
  const repoMarketplace = JSON.parse(fs.readFileSync(path.join(REPO, '.agents', 'plugins', 'marketplace.json'), 'utf8'));

  test('plugin.json is a portable manifest for a desktop-only plugin named bsp', () => {
    expect(plugin.$schema).toBe('https://agent-plugins.org/schemas/1.0.0/plugin.schema.json');
    expect(plugin.name).toBe('bsp');
    expect(plugin.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(plugin.extensions['com.openai'].requires_local_executor).toBe(true);
  });

  test('the repo marketplace lists plugins/bsp, which holds the skill as real files', () => {
    expect(repoMarketplace.name).toBe('bsp-local');
    expect(repoMarketplace.plugins).toEqual([expect.objectContaining({
      name: 'bsp', source: { source: 'local', path: './plugins/bsp' }
    })]);
    const skill = path.join(REPO, 'plugins', 'bsp', 'skills', 'bsp');
    // Windows checkouts turn symlinks into text files, so the plugin must not rely on one.
    expect(fs.lstatSync(skill).isDirectory()).toBe(true);
    expect(fs.lstatSync(path.join(skill, 'SKILL.md')).isFile()).toBe(true);
  });

  test('.gitattributes keeps the plugin LF on Windows checkouts', () => {
    const rules = fs.readFileSync(path.join(REPO, '.gitattributes'), 'utf8').split(/\r?\n/);
    expect(rules).toContain('plugins/** text eol=lf');
    expect(rules).toContain('.agents/plugins/** text eol=lf');
  });

  test('the plugin folder holds nothing but the manifest and skills', () => {
    expect(fs.readdirSync(path.join(REPO, 'plugins', 'bsp')).sort()).toEqual(['plugin.json', 'skills']);
  });
});
