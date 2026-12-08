const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');

describe('.gitignore', () => {
  const patterns = fs
    .readFileSync(path.join(ROOT, '.gitignore'), 'utf8')
    .split('\n')
    .map((line) => line.trim());

  // Local agent settings and notes are per-developer and must not be published.
  test.each(['.claude/*', 'CLAUDE.md', 'dist/'])('ignores %s', (pattern) => {
    expect(patterns).toContain(pattern);
  });

  // .claude/skills holds the shared skill link (plugins/bsp/skills/bsp), so it is the one
  // exception. "!.claude/" must come first so a global ignore of .claude/
  // doesn't hide the directory before the exception can apply.
  test('keeps only .claude/skills, even under a global .claude/ ignore', () => {
    const reopen = patterns.indexOf('!.claude/');
    const ignoreAll = patterns.indexOf('.claude/*');
    const keepSkills = patterns.indexOf('!.claude/skills/');
    expect(reopen).toBeGreaterThanOrEqual(0);
    expect(reopen).toBeLessThan(ignoreAll);
    expect(ignoreAll).toBeLessThan(keepSkills);
    expect(patterns).not.toContain('.claude/');
  });
});
