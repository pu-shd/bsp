/**
 * setup-windows.cmd changes as little as possible on a user's machine. These
 * checks run everywhere; the Windows CI job runs the script for real, from
 * the zip download.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const read = (file) => fs.readFileSync(path.join(ROOT, file), 'utf8');
const script = read('setup-windows.cmd');
const code = script.split(/\r?\n/).filter((line) => !/^\s*rem\b/i.test(line) && !/^\s*echo\b/i.test(line.trim())).join('\n');
const setting = (name) => (script.match(new RegExp(`set "${name}=([^"]*)"`)) || [])[1];

describe('setup-windows.cmd', () => {
  test('pins the Node major version the project needs', () => {
    expect(setting('NODE_VERSION')).toMatch(/^\d+\.\d+\.\d+$/);
    expect(setting('NODE_VERSION').split('.')[0]).toBe(read('.nvmrc').trim());
    expect(code).toContain("process.versions.node.split('.')[0]==='" + read('.nvmrc').trim() + "'");
  });

  test('checks the download against pinned SHA-256 sums', () => {
    expect(setting('NODE_SHA256_X64')).toMatch(/^[0-9a-f]{64}$/);
    expect(setting('NODE_SHA256_ARM64')).toMatch(/^[0-9a-f]{64}$/);
    expect(setting('NODE_SHA256_X64')).not.toBe(setting('NODE_SHA256_ARM64'));
    expect(code).toMatch(/certutil -hashfile "%ZIP%" SHA256/);
    expect(setting('NODE_URL')).toBe('https://nodejs.org/dist/v%NODE_VERSION%/%NODE_NAME%.zip');
  });

  test('changes nothing outside its folder but the plugin list: no PowerShell, PATH, registry or admin', () => {
    expect(code).not.toMatch(/powershell|pwsh|\bsetx\b|\breg\s+(add|delete)\b|runas|msiexec|winget\s+install/i);
  });

  test('installs only runtime packages, without Playwright browsers', () => {
    expect(code).toContain('set "PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1"');
    expect(code).toMatch(/call "%NPM%" ci --omit=dev/);
  });

  test('keeps a --dry-run that downloads and writes nothing', () => {
    expect(code).toMatch(/if \/i "%~1"=="--dry-run" set "DRY=1"/);
    // Every write is after the dry-run exit, or in an else branch of "if defined DRY"
    const dryBranch = code.slice(code.indexOf('if defined DRY (\n  echo would download'), code.indexOf('goto :packages', code.indexOf('echo would download')));
    expect(dryBranch).not.toMatch(/curl|mkdir|tar\.exe|move /);
  });

  test('never installs a browser', () => {
    expect(code).not.toMatch(/npx playwright install|chrome.*\.msi|MicrosoftEdge.*\.exe"? *\/install/i);
  });
});

describe('Windows packaging', () => {
  const attributes = read('.gitattributes');

  test('batch files keep CRLF line endings, in clones and in the zip download', () => {
    expect(attributes).toMatch(/^\*\.cmd text eol=crlf$/m);
  });

  test('the zip download leaves out the skill links, which Windows cannot extract without admin', () => {
    expect(attributes).toMatch(/^\.agents\/skills\/bsp export-ignore$/m);
    expect(attributes).toMatch(/^\.claude\/skills\/bsp export-ignore$/m);
  });

  test('the portable Node stays out of git and the Docker build', () => {
    expect(read('.gitignore')).toMatch(/^\/node\/$/m);
    expect(read('.dockerignore')).toMatch(/^node\/$/m);
  });

  test('scripts\\bsp-site.cmd prefers the portable Node and passes every argument', () => {
    const wrapper = read('scripts/bsp-site.cmd');
    expect(wrapper).toContain('%~dp0..\\node\\node.exe');
    expect(wrapper).toContain('"%NODE%" "%~dp0bsp-site.js" %*');
  });
});
