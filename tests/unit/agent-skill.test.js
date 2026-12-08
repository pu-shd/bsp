/**
 * The BSP agent skill (plugins/bsp/skills/bsp): spec-valid frontmatter, links each
 * assistant discovers, the Claude Code marketplace manifest, references that
 * still match the code, and the upload zip.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { readZipEntries } = require('../../src/unzip');
const {
  parseFrontmatter, validateSkill, skillEntries, parseArgs, main, SKILL_DIR
} = require('../../scripts/package-skill');

const ROOT = path.join(__dirname, '..', '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let tmp;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bsp-skill-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

/** A minimal skill folder in tmp, with SKILL.md overrides. */
function makeSkill({ dirName = 'demo', frontmatter, body = 'See `references/a.md`.\n', files = { 'references/a.md': '# A\n' } } = {}) {
  const dir = path.join(tmp, dirName);
  fs.mkdirSync(dir, { recursive: true });
  const fm = frontmatter ?? `name: ${dirName}\ndescription: Does a thing. Use when testing.`;
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\n${fm}\n---\n\n${body}`);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}

describe('plugins/bsp/skills/bsp', () => {
  test('passes the Agent Skills checks', () => {
    const { name, files } = validateSkill();
    expect(name).toBe('bsp');
    expect(files).toContain('SKILL.md');
    expect(files.filter((f) => f.startsWith('references/')).length).toBeGreaterThanOrEqual(4);
  });

  test('tells the agent a sandbox can make a running BSP look unreachable', () => {
    const text = read('plugins/bsp/skills/bsp/SKILL.md');
    expect(text).toMatch(/exit[s]? with code 7/);
    expect(text).toMatch(/no BSP instance answered/);
    expect(text).toMatch(/Do not restart BSP/);
  });

  test('frontmatter uses only portable keys, with a Codex short description', () => {
    const { data } = parseFrontmatter(read('plugins/bsp/skills/bsp/SKILL.md'));
    expect(Object.keys(data).sort()).toEqual(['compatibility', 'description', 'license', 'metadata', 'name']);
    expect(data.metadata['short-description'].length).toBeLessThanOrEqual(80);
  });

  test.each(['.agents/skills/bsp', '.claude/skills/bsp'])('%s links to the one copy in plugins/bsp/skills/bsp', (rel) => {
    const link = path.join(ROOT, rel);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(link)).toBe('../../plugins/bsp/skills/bsp');
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(SKILL_DIR));
  });

  test('every example script and helper the skill names exists', () => {
    const text = ['SKILL.md', ...fs.readdirSync(path.join(SKILL_DIR, 'references')).map((f) => `references/${f}`)]
      .map((rel) => fs.readFileSync(path.join(SKILL_DIR, rel), 'utf8')).join('\n');
    const paths = new Set([...text.matchAll(/\b((?:examples|scripts)\/[A-Za-z0-9_.-]+)/g)].map((m) => m[1]));
    expect(paths.size).toBeGreaterThan(5);
    for (const rel of paths) expect(fs.existsSync(path.join(ROOT, rel)), rel).toBe(true);
  });

  test('every endpoint in the API reference is a route in server.js', () => {
    const server = read('server.js');
    const routes = new Set([...server.matchAll(/app\.(get|post|put|delete)\('([^']+)'/g)]
      .map((m) => `${m[1].toUpperCase()} ${m[2]}`));
    const rows = [...read('plugins/bsp/skills/bsp/references/api.md').matchAll(/^\| `(\/[^`?]*)[^`]*` \| ([A-Z /]+) \|/gm)];
    expect(rows.length).toBeGreaterThan(20);
    for (const [, route, methods] of rows) {
      for (const method of methods.split('/').map((m) => m.trim())) {
        expect(routes.has(`${method} ${route}`), `${method} ${route}`).toBe(true);
      }
    }
  });

  test('every bulk-script option the references name is one the script accepts', () => {
    const text = read('plugins/bsp/skills/bsp/references/bulk-jobs.md');
    const sections = text.split(/^## /m).slice(1);
    let checked = 0;
    for (const section of sections) {
      const script = /`examples\/([a-z-]+\.js)/.exec(section);
      if (!script) continue;
      const source = read(`examples/${script[1]}`);
      for (const [, flag] of section.matchAll(/`[^`]*?(--[a-z][a-z-]+)/g)) {
        expect(source.includes(`'${flag}'`), `${script[1]} ${flag}`).toBe(true);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(10);
  });
});

describe('validateSkill', () => {
  test('accepts a minimal skill', () => {
    expect(validateSkill(makeSkill()).name).toBe('demo');
  });

  test.each([
    ['an uppercase name', { frontmatter: 'name: Demo\ndescription: x' }, /lowercase/],
    ['a double hyphen', { dirName: 'a--b', frontmatter: 'name: a--b\ndescription: x' }, /lowercase/],
    ['a name that is not the folder', { frontmatter: 'name: other\ndescription: x' }, /must match the folder/],
    ['a missing description', { frontmatter: 'name: demo' }, /description/],
    ['a description over 1024 characters', { frontmatter: `name: demo\ndescription: ${'x'.repeat(1025)}` }, /description/],
    ['allowed-tools', { frontmatter: 'name: demo\ndescription: x\nallowed-tools: Read' }, /allowed-tools/],
    ['an unknown key', { frontmatter: 'name: demo\ndescription: x\nversion: 1' }, /unknown frontmatter key: version/],
    ['a reference SKILL.md never names', { files: { 'references/a.md': '', 'references/b.md': '' } }, /references\/b.md is not mentioned/],
    ['a reference that does not exist', { files: {} }, /names a missing file: references\/a.md/],
    ['a SKILL.md of 500 lines or more', { body: `See \`references/a.md\`.\n${'line\n'.repeat(500)}` }, /under 500 lines/]
  ])('rejects %s', (_label, options, message) => {
    expect(() => validateSkill(makeSkill(options))).toThrow(message);
  });

  test('rejects a symlink inside the skill, which uploads would not carry', () => {
    const dir = makeSkill();
    fs.symlinkSync('a.md', path.join(dir, 'references', 'link.md'));
    expect(() => validateSkill(dir)).toThrow(/must not be symlinks/);
  });
});

describe('parseFrontmatter', () => {
  test('reads top-level and metadata pairs, unquoting values', () => {
    const { data, body } = parseFrontmatter('---\nname: x\ndescription: "a: b"\nmetadata:\n  k: v\n---\nBody\n');
    expect(data).toEqual({ name: 'x', description: 'a: b', metadata: { k: 'v' } });
    expect(body).toBe('Body\n');
  });

  test('reads a SKILL.md with Windows line endings', () => {
    const { data, body } = parseFrontmatter('---\r\nname: x\r\ndescription: y\r\nmetadata:\r\n  k: v\r\n---\r\nBody\r\n');
    expect(data).toEqual({ name: 'x', description: 'y', metadata: { k: 'v' } });
    expect(body).toBe('Body\n');
  });

  test.each([
    ['no frontmatter', '# Title\n', /must start with/],
    ['a block scalar', '---\ndescription: >\n  text\n---\n', /Block scalars/],
    ['a list', '---\ntags:\n- a\n---\n', /unsupported syntax/],
    ['a repeated key', '---\nname: a\nname: b\n---\n', /appears twice/]
  ])('rejects %s', (_label, text, message) => {
    expect(() => parseFrontmatter(text)).toThrow(message);
  });
});

describe('.claude-plugin/marketplace.json', () => {
  const manifest = JSON.parse(read('.claude-plugin/marketplace.json'));

  test('lists plugins/bsp as the bsp plugin, whose skills/ holds the skill', () => {
    expect(manifest.name).toMatch(/^[a-z0-9][a-z0-9.-]*$/);
    expect(manifest.owner.name).toBeTruthy();
    expect(manifest.plugins).toHaveLength(1);
    const [plugin] = manifest.plugins;
    expect(plugin).toMatchObject({ name: 'bsp', source: './plugins/bsp' });
    expect(plugin.name).not.toMatch(/^(claude-|anthropic-|anthropics-|cc-plugin-)/);
    expect(fs.existsSync(path.join(ROOT, 'plugins', 'bsp', 'skills', 'bsp', 'SKILL.md'))).toBe(true);
    // No plugin.json: the marketplace entry is the manifest, so strict mode can't conflict.
    expect(fs.existsSync(path.join(ROOT, '.claude-plugin', 'plugin.json'))).toBe(false);
  });
});

describe('scripts/package-skill.js', () => {
  const quiet = () => {};
  const ENABLED = { BSP_SKILL_ZIP: 'enabled' };

  test.each([[[]], [['--dry-run']], [['--out', 'x.zip']]])('refuses to build a zip by default (%j)', (args) => {
    const out = path.join(tmp, 'never', 'bsp-skill.zip');
    const argv = args.map((a) => (a === 'x.zip' ? out : a));
    expect(() => main(argv, quiet, {})).toThrow(/disabled.*--check.*BSP_SKILL_ZIP=enabled/);
    expect(() => main(argv, quiet, { BSP_SKILL_ZIP: 'yes' })).toThrow(/disabled/);
    expect(fs.existsSync(path.dirname(out))).toBe(false);
    expect(fs.existsSync(path.join(ROOT, 'dist'))).toBe(false);
  });

  test('writes one top-level bsp/ folder with exactly one SKILL.md and every file', () => {
    const out = path.join(tmp, 'out', 'bsp-skill.zip');
    expect(main(['--out', out], quiet, ENABLED)).toBe(0);
    const zip = fs.readFileSync(out);
    const entries = readZipEntries(zip);
    const names = [...entries.keys()];
    expect(names.every((n) => n.startsWith('bsp/'))).toBe(true);
    expect(names.filter((n) => n.endsWith('SKILL.md'))).toEqual(['bsp/SKILL.md']);
    expect(names).toEqual(validateSkill().files.map((f) => `bsp/${f}`));
    expect(entries.get('bsp/SKILL.md')().toString('utf8')).toBe(read('plugins/bsp/skills/bsp/SKILL.md'));
    expect(fs.existsSync(`${out}.tmp`)).toBe(false);
  });

  test('stores no Unix permission bits, so uploads unpack readable', () => {
    const zip = Buffer.from(require('../../src/zip').createZip(skillEntries()));
    let offset = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    expect(offset).toBeGreaterThan(0);
    while (offset >= 0) {
      expect(zip.readUInt16LE(offset + 4) >> 8).toBe(0); // made by MS-DOS: no Unix mode
      expect(zip.readUInt32LE(offset + 38)).toBe(0); // external attributes
      offset = zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), offset + 4);
    }
  });

  test('a rerun overwrites with identical bytes', () => {
    const out = path.join(tmp, 'bsp-skill.zip');
    main(['--out', out], quiet, ENABLED);
    const first = fs.readFileSync(out);
    main(['--out', out], quiet, ENABLED);
    expect(fs.readFileSync(out).equals(first)).toBe(true);
  });

  test.each([['--dry-run'], ['--check']])('%s writes nothing', (flag) => {
    const out = path.join(tmp, 'never', 'bsp-skill.zip');
    const lines = [];
    expect(main([flag, '--out', out], (line) => lines.push(line), ENABLED)).toBe(0);
    expect(fs.existsSync(path.dirname(out))).toBe(false);
    expect(lines.join('\n')).toMatch(flag === '--dry-run' ? /would add: bsp\/SKILL.md/ : /is valid/);
  });

  test('rejects unknown options and a missing --out value', () => {
    expect(() => parseArgs(['--zip'])).toThrow(/Unknown option/);
    expect(() => parseArgs(['--out'])).toThrow(/needs a path/);
    expect(() => parseArgs(['--out', '--dry-run'])).toThrow(/needs a path/);
  });
});

describe('README', () => {
  test('tells people how to use the skill in each assistant', () => {
    const readme = read('README.md');
    const section = readme.slice(readme.indexOf('## 🤖 Use with an AI assistant'));
    expect(section.length).toBeGreaterThan(100);
    const end = section.indexOf('\n## ', 5);
    const own = end > 0 ? section.slice(0, end) : section;
    for (const text of ['plugins/bsp/skills/bsp', '/plugin marketplace add pu-shd/bsp', '.agents/skills',
      'gemini skills install', 'package-skill.js --check', 'ChatGPT desktop app (Windows and macOS)',
      'node scripts/install-chatgpt-plugin.js', 'codex plugin add bsp@bsp-local',
      '--agent codex --scope user', 'network_access = true']) {
      expect(own).toContain(text);
    }
    // The upload zip is disabled, so the README must not offer it.
    expect(own).not.toMatch(/bsp-skill\.zip|upload .*as a skill/);
  });
});
