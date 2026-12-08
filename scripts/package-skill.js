#!/usr/bin/env node
/**
 * Validate the BSP agent skill (plugins/bsp/skills/bsp) and package it as a zip for
 * assistants that take skill uploads (ChatGPT, claude.ai).
 *
 * Usage: node scripts/package-skill.js --check
 *        BSP_SKILL_ZIP=enabled node scripts/package-skill.js [--out <zip>] [--dry-run]
 *   --check       Validate only (always available)
 *   --out <zip>   Where to write (default: dist/bsp-skill.zip)
 *   --dry-run     Validate and list the entries; write nothing
 *
 * Building the zip is disabled for now: it exists only for uploading the
 * skill to a hosted assistant, which the project does not do yet. Set
 * BSP_SKILL_ZIP=enabled to build one anyway.
 *
 * The zip holds one top-level folder named after the skill, with exactly one
 * SKILL.md. Entries carry no Unix permission bits, so the files unpack with
 * the uploader's default permissions. The output is byte-for-byte the same
 * on every run for the same files.
 */

const fs = require('fs');
const path = require('path');
const { createZip } = require('../src/zip');

const ROOT = path.join(__dirname, '..');
const SKILL_DIR = path.join(ROOT, 'plugins', 'bsp', 'skills', 'bsp');
const DEFAULT_OUT = path.join(ROOT, 'dist', 'bsp-skill.zip');
// Fixed timestamp so repeat runs produce identical archives.
const FIXED_MTIME = new Date(2026, 0, 1, 0, 0, 0);

// Agent Skills specification limits (agentskills.io/specification).
const NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_NAME = 64;
const MAX_DESCRIPTION = 1024;
const MAX_COMPATIBILITY = 500;
const MAX_SKILL_LINES = 500;
const KNOWN_KEYS = new Set(['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools']);

/**
 * Parse SKILL.md frontmatter. Supports the subset the skill uses: top-level
 * `key: value` pairs and one level of `metadata` string pairs. Anything else
 * is an error, so an unsupported construct can't slip through unvalidated.
 */
function parseFrontmatter(raw) {
  // Windows checkouts may have CRLF line endings
  const text = raw.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) throw new Error('SKILL.md must start with --- frontmatter ---');
  const data = {};
  let nested = null;
  for (const [index, line] of match[1].split('\n').entries()) {
    if (!line.trim()) continue;
    const child = /^ {2}([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (child) {
      if (!nested) throw new Error(`Frontmatter line ${index + 1}: indented key outside a map`);
      data[nested][child[1]] = unquote(child[2]);
      continue;
    }
    const top = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!top) throw new Error(`Frontmatter line ${index + 1}: unsupported syntax`);
    if (top[1] in data) throw new Error(`Frontmatter key ${top[1]} appears twice`);
    if (top[2] === '') {
      data[top[1]] = {};
      nested = top[1];
    } else {
      data[top[1]] = unquote(top[2]);
      nested = null;
    }
  }
  return { data, body: text.slice(match[0].length) };
}

function unquote(value) {
  const trimmed = value.trim();
  if (/^".*"$/.test(trimmed) || /^'.*'$/.test(trimmed)) return trimmed.slice(1, -1);
  if (/^[>|]/.test(trimmed)) throw new Error('Block scalars are not supported in frontmatter');
  return trimmed;
}

/** Every file under dir, as sorted forward-slash paths relative to dir. */
function listFiles(dir, prefix = '') {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith('.'))
    .flatMap((entry) => {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`Skill files must not be symlinks: ${rel}`);
      return entry.isDirectory() ? listFiles(full, rel) : [rel];
    })
    .sort();
}

/**
 * Check a skill folder against the Agent Skills specification and the
 * folder's own cross-references. Returns { name, files }; throws a list of
 * every problem found.
 */
function validateSkill(dir = SKILL_DIR) {
  const problems = [];
  const text = fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8');
  const { data, body } = parseFrontmatter(text);

  for (const key of Object.keys(data)) {
    if (!KNOWN_KEYS.has(key)) problems.push(`unknown frontmatter key: ${key}`);
  }
  const { name, description, compatibility, metadata } = data;
  if (typeof name !== 'string' || !NAME_PATTERN.test(name) || name.length > MAX_NAME) {
    problems.push('name must be 1-64 lowercase letters, digits and single hyphens');
  } else if (name !== path.basename(dir)) {
    problems.push(`name "${name}" must match the folder name "${path.basename(dir)}"`);
  }
  if (typeof description !== 'string' || !description || description.length > MAX_DESCRIPTION) {
    problems.push(`description must be 1-${MAX_DESCRIPTION} characters`);
  }
  if (compatibility !== undefined && (typeof compatibility !== 'string' || !compatibility || compatibility.length > MAX_COMPATIBILITY)) {
    problems.push(`compatibility must be 1-${MAX_COMPATIBILITY} characters`);
  }
  if (metadata !== undefined && (typeof metadata !== 'object' || Object.values(metadata).some((v) => typeof v !== 'string'))) {
    problems.push('metadata must map strings to strings');
  }
  if (data['allowed-tools'] !== undefined) {
    problems.push('allowed-tools is experimental and not portable; leave it out');
  }
  if (text.split('\n').length > MAX_SKILL_LINES) {
    problems.push(`SKILL.md must stay under ${MAX_SKILL_LINES} lines`);
  }

  const files = listFiles(dir);
  // Every references/ file SKILL.md names must exist, and every one that
  // exists must be named, so nothing is unreachable.
  const named = new Set([...body.matchAll(/`(references\/[A-Za-z0-9_.-]+)`/g)].map((m) => m[1]));
  for (const ref of named) {
    if (!files.includes(ref)) problems.push(`SKILL.md names a missing file: ${ref}`);
  }
  for (const file of files.filter((f) => f.startsWith('references/'))) {
    if (!named.has(file)) problems.push(`${file} is not mentioned in SKILL.md`);
  }

  if (problems.length) {
    const error = new Error(`Skill ${path.basename(dir)} is invalid:\n- ${problems.join('\n- ')}`);
    error.problems = problems;
    throw error;
  }
  return { name, files };
}

/** Zip entries for the skill: one top-level folder named for the skill. */
function skillEntries(dir = SKILL_DIR) {
  const { name, files } = validateSkill(dir);
  return files.map((file) => ({
    name: `${name}/${file}`,
    data: fs.readFileSync(path.join(dir, ...file.split('/'))),
    mtime: FIXED_MTIME
  }));
}

function parseArgs(argv) {
  const options = { out: DEFAULT_OUT, dryRun: false, check: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--check') options.check = true;
    else if (arg === '--out') {
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error('--out needs a path');
      options.out = path.resolve(value);
    } else if (arg === '--help' || arg === '-h') options.help = true;
    else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

const ZIP_SWITCH = 'BSP_SKILL_ZIP';

function main(argv = process.argv.slice(2), log = console.log, env = process.env) {
  const options = parseArgs(argv);
  if (options.help) {
    log('Usage: node scripts/package-skill.js --check');
    log(`       ${ZIP_SWITCH}=enabled node scripts/package-skill.js [--out <zip>] [--dry-run]`);
    return 0;
  }
  if (!options.check && env[ZIP_SWITCH] !== 'enabled') {
    throw new Error(`Building the skill zip is disabled. Use --check to validate, or set ${ZIP_SWITCH}=enabled`);
  }
  const entries = skillEntries();
  if (options.check) {
    log(`Skill ${entries[0].name.split('/')[0]} is valid (${entries.length} files)`);
    return 0;
  }
  if (options.dryRun) {
    for (const entry of entries) log(`would add: ${entry.name}`);
    log(`would write: ${options.out}`);
    return 0;
  }
  const zip = createZip(entries);
  fs.mkdirSync(path.dirname(options.out), { recursive: true });
  const tmp = `${options.out}.tmp`;
  fs.writeFileSync(tmp, zip);
  fs.renameSync(tmp, options.out);
  log(`Wrote ${options.out} (${entries.length} files, ${zip.length} bytes)`);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`Error: ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { parseFrontmatter, validateSkill, skillEntries, parseArgs, main, SKILL_DIR, DEFAULT_OUT };
