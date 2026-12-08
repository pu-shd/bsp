#!/usr/bin/env node

/**
 * Bulk-upload a folder of files (docx, pdf, ...) as Drupal media and write a
 * report with each file's public URL, or the reason it failed.
 *
 * Each media item is named for its content: a deck's first slide title, a
 * PDF's largest first-page text, and so on (see src/titles.js), falling back
 * to the file name without its extension. Override any name with --names.
 *
 * The site schema (schemas/sites/<host>/<type>.json, host from BASE_URL) sets
 * the upload rules: the size cap, the allowed extensions, and whether files
 * that break them are zipped first. A zip that is still over the cap fails.
 *
 * Runs as a DRY RUN by default: it plans every file (including zipping, so the
 * sizes are real) and writes the report, but uploads nothing. Pass --execute.
 *
 * Usage:
 *   node examples/upload-documents.js --dir ~/Documents/to-upload
 *   node examples/upload-documents.js --dir <dir> --execute --limit 1
 *   node examples/upload-documents.js --dir <dir> --execute --resume
 *   node examples/upload-documents.js --dir <dir> --names edited-report.csv --sources sources.csv
 *
 * Prerequisites:
 *   1. Docker container running: docker-compose up -d
 *   2. Authenticated session saved via /login/interactive + /login/save
 */

const fs = require('fs');
const path = require('path');

const { parseCSV, formatCSV } = require('../src/csv');
const { extractTitle, fileNameTitle } = require('../src/titles');
const { createZip } = require('../src/zip');
const {
  SCHEMAS_ROOT,
  formatBytes,
  loadSiteSchema,
  planUpload,
  siteHost,
  siteSchemaPath,
  uploadRules,
  validateMediaType
} = require('../src/upload');
const { DEFAULT_API_BASE, apiRequest, ensureAuthenticated, sleep } = require('../src/apiClient');

const DEFAULT_TYPE = 'document';
const DEFAULT_DELAY_MS = 1500;
const DEFAULT_REPORT = 'upload-report.csv';
const REPORT_COLUMNS = [
  'file', 'original_url', 'status', 'url', 'name', 'name_source', 'media_id', 'uploaded_as', 'size_bytes', 'note'
];
const NAME_SOURCES = new Set(['content', 'filename', 'none']);

// --- argument parsing ---

function parseArgs(argv) {
  const options = {
    dir: null,
    mediaType: DEFAULT_TYPE,
    schema: null,
    recursive: true,
    execute: false,
    published: null,
    nameFrom: 'content',
    names: null,
    sources: null,
    exclude: [],
    limit: null,
    resume: false,
    delayMs: DEFAULT_DELAY_MS,
    report: DEFAULT_REPORT,
    verify: true,
    apiBase: DEFAULT_API_BASE,
    help: false
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`Missing value for ${arg}`);
      return value;
    };

    switch (arg) {
      case '--dir': options.dir = next(); break;
      case '--type': options.mediaType = next(); break;
      case '--schema': options.schema = next(); break;
      case '--no-recursive': options.recursive = false; break;
      case '--execute': options.execute = true; break;
      case '--dry-run': options.execute = false; break;
      case '--published': options.published = true; break;
      case '--unpublished': options.published = false; break;
      case '--no-name': options.nameFrom = 'none'; break;
      case '--name-from':
        options.nameFrom = next();
        if (!NAME_SOURCES.has(options.nameFrom)) {
          throw new Error('--name-from must be content, filename or none');
        }
        break;
      case '--names': options.names = next(); break;
      case '--sources': options.sources = next(); break;
      case '--exclude': options.exclude.push(next()); break;
      case '--limit':
        options.limit = parseInt(next(), 10);
        if (!Number.isInteger(options.limit) || options.limit < 1) {
          throw new Error('--limit must be a positive integer');
        }
        break;
      case '--resume': options.resume = true; break;
      case '--delay':
        options.delayMs = parseInt(next(), 10);
        if (!Number.isInteger(options.delayMs) || options.delayMs < 0) {
          throw new Error('--delay must be >= 0');
        }
        break;
      case '--report': options.report = next(); break;
      case '--no-verify': options.verify = false; break;
      case '--api': options.apiBase = next().replace(/\/$/, ''); break;
      case '--help':
      case '-h': options.help = true; break;
      default:
        if (!arg.startsWith('--')) { options.dir = arg; break; }
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const invalidType = validateMediaType(options.mediaType);
  if (invalidType) throw new Error(`--type: ${invalidType}`);

  return options;
}

/**
 * Load the schema that sets the upload rules.
 *
 * @returns {{schema: Object, schemaPath: string, rules: Object}}
 */
function loadSchema(options, baseUrl = process.env.BASE_URL, root = SCHEMAS_ROOT) {
  let schema;
  let schemaPath;

  if (options.schema) {
    schemaPath = path.resolve(options.schema);
    schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
  } else {
    if (!siteHost(baseUrl)) {
      throw new Error('BASE_URL is missing or invalid; set it in .env or pass --schema <path>');
    }
    schemaPath = siteSchemaPath(baseUrl, options.mediaType, root);
    schema = loadSiteSchema(baseUrl, options.mediaType, root);
    if (!schema) {
      throw new Error(
        `No site schema at ${schemaPath}. Run "git submodule update --init" ` +
        'or pass --schema <path>.'
      );
    }
  }

  return { schema, schemaPath, rules: uploadRules(schema.upload) };
}

/**
 * Every regular file under dir, as paths relative to it, in a stable order.
 * Symlinks are not followed.
 */
function listFiles(dir, recursive = true) {
  const results = [];

  const walk = relative => {
    const entries = fs.readdirSync(path.join(dir, relative), { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = relative ? path.join(relative, entry.name) : entry.name;
      if (entry.isDirectory()) {
        if (recursive && !entry.name.startsWith('.')) walk(rel);
      } else if (entry.isFile()) {
        results.push(rel);
      }
    }
  };

  walk('');
  return results;
}

/**
 * Media name for a file: its name without the extension.
 */
function mediaNameFor(file) {
  return fileNameTitle(file);
}

/**
 * Read a CSV with a "file" column into a Map of file -> value of `column`.
 * Blank values are left out, so an edited report can override only some names.
 */
function readColumnMap(csvPath, column) {
  const { headers, rows } = parseCSV(fs.readFileSync(csvPath, 'utf8'));
  if (!headers.includes('file') || !headers.includes(column)) {
    throw new Error(`${csvPath} needs "file" and "${column}" columns (has: ${headers.join(', ')})`);
  }
  return new Map(rows.filter(row => row.file && row[column]).map(row => [row.file, row[column]]));
}

/**
 * True when a file matches an --exclude entry, by relative path or base name.
 */
function isExcluded(rel, excludes) {
  const normalized = rel.split(path.sep).join('/');
  return excludes.some(entry => entry === normalized || entry === path.basename(rel));
}

/**
 * Choose the media name for a file.
 *
 * @returns {Promise<{name: string, source: string, warning?: string}>}
 */
async function chooseName(rel, absPath, options, overrides, extract = extractTitle) {
  if (overrides.has(rel)) return { name: overrides.get(rel), source: 'override' };
  if (options.nameFrom === 'none') return { name: '', source: 'Drupal default' };
  if (options.nameFrom === 'filename') return { name: fileNameTitle(rel), source: 'file name' };
  const found = await extract(absPath);
  return { name: found.title, source: found.source, ...(found.warning ? { warning: found.warning } : {}) };
}

/**
 * Work out exactly what will be sent for one file, zipping when the rules say so.
 *
 * @returns {{status: string, uploadName?: string, data?: Buffer, note: string}}
 *   status is 'ready', 'skipped' or 'failed'.
 */
function prepareFile(absPath, size, rules) {
  const name = path.basename(absPath);
  const plan = planUpload({ name, size }, rules);

  if (plan.action === 'skip') return { status: 'skipped', note: plan.reason };
  if (plan.action === 'fail') return { status: 'failed', note: plan.reason };

  const data = fs.readFileSync(absPath);
  if (plan.action === 'upload') {
    return { status: 'ready', uploadName: name, data, note: '' };
  }

  const zipName = `${name}.zip`;
  const zipped = createZip([{ name, data, mtime: fs.statSync(absPath).mtime }]);
  if (zipped.length > rules.maxBytes) {
    return {
      status: 'failed',
      note: `${plan.reason}; still ${formatBytes(zipped.length)} after zipping`
    };
  }
  return { status: 'ready', uploadName: zipName, data: zipped, note: `zipped: ${plan.reason}` };
}

/**
 * Upload one prepared file through the BSP API.
 */
async function uploadFile(apiBase, mediaType, { uploadName, data, name, published }) {
  const query = new URLSearchParams({ filename: uploadName });
  if (name) query.set('name', name);
  if (published !== null && published !== undefined) query.set('published', String(published));

  const { body } = await apiRequest(apiBase, `/media/${mediaType}?${query}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: data
  });
  return body;
}

/**
 * Headers the site needs from automation (e.g. the Cloudflare bypass), from
 * EXTRA_HTTP_HEADERS. Invalid JSON is ignored, as the server does.
 */
function extraHeaders(raw = process.env.EXTRA_HTTP_HEADERS) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Check that an uploaded file's URL answers. Returns a note, '' when fine.
 */
async function verifyUrl(url, headers = extraHeaders()) {
  try {
    const response = await fetch(url, { method: 'HEAD', headers, redirect: 'follow' });
    return response.ok ? '' : `URL check returned HTTP ${response.status}`;
  } catch (error) {
    return `URL check failed: ${error.message}`;
  }
}

/**
 * Turn an API response into a report row.
 */
function rowFromResult(base, result, prepared) {
  const notes = prepared.note ? [prepared.note] : [];

  if (result && result.possiblySaved) {
    // Save was sent but the result could not be read: never retry blindly
    notes.push(result.error);
    return { ...base, status: 'unverified', note: notes.join('; ') };
  }

  if (!result || !result.success) {
    notes.push((result && result.error) || 'unknown error');
    return { ...base, status: 'failed', note: notes.join('; ') };
  }

  const skipped = result.skippedFields || [];
  if (skipped.length > 0) {
    notes.push(`fields not set: ${skipped.map(field => `${field.field} (${field.reason})`).join(', ')}`);
  }
  if (!result.fileUrl) {
    notes.push(`file URL not found${result.mediaUrl ? `; see ${result.mediaUrl}` : ''}`);
  }

  return {
    ...base,
    status: 'uploaded',
    url: result.fileUrl || '',
    media_id: result.mediaId === null || result.mediaId === undefined ? '' : String(result.mediaId),
    note: notes.join('; ')
  };
}

/**
 * Rows an earlier run already settled, keyed by file, for --resume: uploads,
 * and "unverified" saves that must be checked by hand rather than re-sent.
 */
function readUploadedRows(reportPath) {
  if (!fs.existsSync(reportPath)) return new Map();
  const { rows } = parseCSV(fs.readFileSync(reportPath, 'utf8'));
  return new Map(rows
    .filter(row => row.status === 'uploaded' || row.status === 'unverified')
    .map(row => [row.file, row]));
}

function writeReport(reportPath, rows) {
  const tmp = `${reportPath}.tmp`;
  fs.writeFileSync(tmp, formatCSV(REPORT_COLUMNS, rows));
  fs.renameSync(tmp, reportPath);
}

// --- main ---

const USAGE = `Bulk-upload a folder of files as Drupal media and report each URL.

Usage:
  node examples/upload-documents.js --dir <folder> [--execute]

Options:
  --dir <path>       Folder to upload (required)
  --type <name>      Media type (default: ${DEFAULT_TYPE})
  --schema <path>    Schema to read upload rules from
                     (default: schemas/sites/<BASE_URL host>/<type>.json)
  --no-recursive     Only the folder itself, not its subfolders
  --execute          Upload (default is a dry run)
  --published        Publish the new media
  --unpublished      Leave the new media unpublished
  --name-from <x>    content (default): title from the file's content, falling
                     back to the file name; filename: file name without
                     extension; none: let Drupal name it
  --no-name          Same as --name-from none
  --names <csv>      Name overrides: a CSV with file and name columns, such as
                     an edited copy of the report. Blank names are ignored.
  --sources <csv>    CSV with file and original_url columns, copied into the
                     report (for building redirects)
  --exclude <path>   Leave out a file, by relative path or base name (repeatable)
  --limit <n>        Only the first n files that need uploading (canary)
  --resume           Skip files the report already lists as uploaded
  --delay <ms>       Delay between uploads (default: ${DEFAULT_DELAY_MS})
  --report <path>    CSV report (default: ${DEFAULT_REPORT})
  --no-verify        Skip the HEAD check on each uploaded URL
  --api <url>        API base URL (default: ${DEFAULT_API_BASE})
  -h, --help         Show this help`;

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error.message}`);
    console.error('Run with --help for usage.');
    process.exit(1);
  }

  if (options.help) { console.log(USAGE); return; }
  if (!options.dir) throw new Error('--dir is required');

  const dir = path.resolve(options.dir);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error(`Not a folder: ${dir}`);
  }

  const { schemaPath, rules } = loadSchema(options);
  const reportPath = path.resolve(options.report);
  const previous = options.resume ? readUploadedRows(reportPath) : new Map();
  const overrides = options.names ? readColumnMap(path.resolve(options.names), 'name') : new Map();
  const sources = options.sources ? readColumnMap(path.resolve(options.sources), 'original_url') : new Map();
  const files = listFiles(dir, options.recursive).filter(rel => !isExcluded(rel, options.exclude));

  console.log('Upload documents');
  console.log('================');
  console.log(`API:     ${options.apiBase}`);
  console.log(`Folder:  ${dir}`);
  console.log(`Type:    ${options.mediaType}`);
  console.log(`Schema:  ${schemaPath}`);
  console.log(`Limit:   ${formatBytes(rules.maxBytes)}; types: ${[...rules.allowedExtensions].join(' ')}`);
  console.log(`Zip:     ${rules.zipFallback ? 'files over the limit or of other types are zipped' : 'off'}`);
  console.log(`Names:   ${options.nameFrom}${overrides.size ? ` (${overrides.size} overrides)` : ''}`);
  if (sources.size) console.log(`Sources: ${sources.size} original URLs`);
  console.log(`Mode:    ${options.execute ? 'EXECUTE (files will be uploaded)' : 'DRY RUN (nothing uploaded)'}`);
  console.log(`Files:   ${files.length}${previous.size ? ` (${previous.size} already uploaded, resuming)` : ''}`);
  console.log(`Report:  ${reportPath}`);
  console.log('');

  if (options.execute) {
    await ensureAuthenticated(options.apiBase);
    console.log('Session authenticated.\n');
  }

  const rows = [];
  const counts = { uploaded: 0, planned: 0, failed: 0, skipped: 0, unverified: 0, resumed: 0 };
  let attempted = 0;

  for (let i = 0; i < files.length; i++) {
    const rel = files[i];
    const absPath = path.join(dir, rel);
    const size = fs.statSync(absPath).size;
    const label = `[${i + 1}/${files.length}] ${rel}`;

    if (previous.has(rel)) {
      const earlier = previous.get(rel);
      rows.push(earlier);
      if (earlier.status === 'unverified') {
        counts.unverified++;
        console.log(`${label} ... UNVERIFIED in the earlier run; check the site, then fix the report row`);
      } else {
        counts.resumed++;
        console.log(`${label} ... already uploaded`);
      }
      continue;
    }

    const base = {
      file: rel, original_url: sources.get(rel.split(path.sep).join('/')) || sources.get(rel) || '',
      status: '', url: '', name: '', name_source: '', media_id: '', uploaded_as: '', size_bytes: String(size), note: ''
    };

    if (options.limit !== null && attempted >= options.limit) {
      rows.push({ ...base, status: 'skipped', note: `not attempted (--limit ${options.limit})` });
      counts.skipped++;
      continue;
    }

    let prepared;
    try {
      prepared = prepareFile(absPath, size, rules);
    } catch (error) {
      prepared = { status: 'failed', note: `could not read file: ${error.message}` };
    }

    if (prepared.status !== 'skipped') {
      const chosen = await chooseName(rel, absPath, options, overrides);
      base.name = chosen.name;
      base.name_source = chosen.source;
      if (chosen.warning) prepared.note = [prepared.note, chosen.warning].filter(Boolean).join('; ');
    }

    if (prepared.status !== 'ready') {
      rows.push({ ...base, status: prepared.status, note: prepared.note });
      counts[prepared.status]++;
      console.log(`${label} ... ${prepared.status.toUpperCase()} (${prepared.note})`);
      writeReport(reportPath, rows);
      continue;
    }

    base.uploaded_as = prepared.uploadName;
    attempted++;

    if (!options.execute) {
      rows.push({ ...base, status: 'planned', note: prepared.note });
      counts.planned++;
      console.log(`${label} ... would upload ${prepared.uploadName} (${formatBytes(prepared.data.length)}) as "${base.name}"` +
        (prepared.note ? ` - ${prepared.note}` : ''));
      writeReport(reportPath, rows);
      continue;
    }

    process.stdout.write(`${label} ... `);
    let row;
    try {
      const result = await uploadFile(options.apiBase, options.mediaType, {
        uploadName: prepared.uploadName,
        data: prepared.data,
        name: base.name || null,
        published: options.published
      });
      row = rowFromResult(base, result, prepared);
      if (row.status === 'uploaded' && row.url && options.verify) {
        const check = await verifyUrl(row.url);
        if (check) row.note = [row.note, check].filter(Boolean).join('; ');
      }
    } catch (error) {
      row = { ...base, status: 'failed', note: [prepared.note, error.message].filter(Boolean).join('; ') };
    }

    rows.push(row);
    counts[row.status]++;
    console.log(row.status === 'uploaded'
      ? (row.url || `media ${row.media_id}`)
      : `${row.status.toUpperCase()} (${row.note})`);
    writeReport(reportPath, rows);

    if (options.delayMs > 0 && i < files.length - 1) await sleep(options.delayMs);
  }

  writeReport(reportPath, rows);

  console.log('');
  if (options.execute) console.log(`Uploaded: ${counts.uploaded}`);
  else console.log(`Would upload: ${counts.planned}`);
  if (counts.resumed) console.log(`Already uploaded: ${counts.resumed}`);
  console.log(`Failed:   ${counts.failed}`);
  if (counts.unverified) console.log(`Unverified (may have saved; check before retrying): ${counts.unverified}`);
  console.log(`Skipped:  ${counts.skipped}`);
  console.log(`\nReport written to ${reportPath}`);
  if (!options.execute) console.log('Dry run complete - nothing uploaded. Re-run with --execute to upload.');

  if (counts.failed > 0 || counts.unverified > 0) process.exit(1);
}

if (require.main === module) {
  main().catch(error => {
    console.error(`\nError: ${error.message}`);
    process.exit(1);
  });
}

module.exports = {
  REPORT_COLUMNS,
  parseArgs,
  loadSchema,
  listFiles,
  mediaNameFor,
  readColumnMap,
  isExcluded,
  chooseName,
  prepareFile,
  uploadFile,
  extraHeaders,
  verifyUrl,
  rowFromResult,
  readUploadedRows,
  writeReport
};
