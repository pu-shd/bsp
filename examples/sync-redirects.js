#!/usr/bin/env node

/**
 * Create or update Drupal URL redirects (Redirect module) from a CSV of old
 * URLs and their new destinations, and report what happened to each row.
 *
 * Old URLs that differ only in encoding ("~" and "%7E", "%20" and a space),
 * letter case or a trailing slash are one redirect on the site, so rows are
 * grouped by the path Drupal matches. Rows that give one path two different
 * destinations fail instead of guessing.
 *
 * For each path: if no redirect exists, one is created; if one exists, it is
 * pointed at the new destination, unless its destination starts with a
 * --keep-existing-to prefix (left alone and reported as "kept").
 *
 * Every old URL is then requested (HEAD, following same-site hops such as
 * http -> https) to confirm it lands on its destination.
 *
 * Runs as a DRY RUN by default. Pass --execute to change the site.
 *
 * Usage:
 *   node examples/sync-redirects.js --map redirect-map.csv
 *   node examples/sync-redirects.js --map redirect-map.csv --execute --limit 1
 *   node examples/sync-redirects.js --map redirect-map.csv --execute --resume
 *
 * Prerequisites:
 *   1. Docker container running with BASE_URL set to the site: docker-compose up -d
 *   2. Authenticated session saved via /login/interactive + /login/save
 */

const fs = require('fs');
const path = require('path');

const { parseCSV, formatCSV } = require('../src/csv');
const {
  DEFAULT_STATUS_CODE,
  STATUS_CODES,
  destinationKey,
  normalizeSourcePath,
  sourceKey,
  validateDestination
} = require('../src/redirects');
const { DEFAULT_API_BASE, apiRequest, ensureAuthenticated, sleep } = require('../src/apiClient');
const { extraHeaders } = require('./upload-documents');

const DEFAULT_DELAY_MS = 1000;
const DEFAULT_REPORT = 'redirect-report.csv';
const MAX_VERIFY_HOPS = 5;
// Network errors on a check are retried: long runs see the odd dropped
// connection, which says nothing about the redirect
const VERIFY_ATTEMPTS = 3;
const VERIFY_RETRY_DELAY_MS = 1000;
const REPORT_COLUMNS = [
  'old_url', 'source_path', 'new_url', 'status', 'redirect_id', 'previous_destination', 'verified', 'note'
];
// Statuses an earlier run settled; --resume does not send these again
const SETTLED = new Set(['created', 'updated', 'unchanged', 'kept', 'unverified']);

// --- argument parsing ---

function parseArgs(argv) {
  const options = {
    map: null,
    site: null,
    fromColumn: 'old_url',
    toColumn: 'new_url',
    statusColumn: 'status',
    only: [],
    keep: [],
    statusCode: DEFAULT_STATUS_CODE,
    execute: false,
    limit: null,
    resume: false,
    delayMs: DEFAULT_DELAY_MS,
    report: DEFAULT_REPORT,
    verify: true,
    verifyOnly: false,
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
      case '--map': options.map = next(); break;
      case '--site': options.site = next().toLowerCase(); break;
      case '--from-column': options.fromColumn = next(); break;
      case '--to-column': options.toColumn = next(); break;
      case '--status-column': options.statusColumn = next(); break;
      case '--only': options.only.push(next()); break;
      case '--keep-existing-to': {
        const prefix = next();
        const invalid = validateDestination(prefix);
        if (invalid) throw new Error(`--keep-existing-to: ${invalid}`);
        options.keep.push(prefix);
        break;
      }
      case '--status-code':
        options.statusCode = parseInt(next(), 10);
        if (!STATUS_CODES.includes(options.statusCode)) {
          throw new Error(`--status-code must be one of ${STATUS_CODES.join(', ')}`);
        }
        break;
      case '--execute': options.execute = true; break;
      case '--dry-run': options.execute = false; break;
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
      case '--verify-only': options.verifyOnly = true; break;
      case '--api': options.apiBase = next().replace(/\/$/, ''); break;
      case '--help':
      case '-h': options.help = true; break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return options;
}

/**
 * Host the redirects belong to: --site, else the host of BASE_URL.
 */
function resolveSite(options, baseUrl = process.env.BASE_URL) {
  if (options.site) return options.site;
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    throw new Error('BASE_URL is missing or invalid; set it in .env or pass --site <host>');
  }
}

/**
 * Read the map and group its rows by the source path Drupal matches.
 *
 * @returns {{rows: Object[], groups: Array<{key, path, destination, rows: Object[]}>}}
 *   rows are report rows in input order; groups hold the ones to send.
 */
function planRedirects(csvText, options, site) {
  const { headers, rows: input } = parseCSV(csvText);
  for (const column of [options.fromColumn, options.toColumn]) {
    if (!headers.includes(column)) {
      throw new Error(`The map needs a "${column}" column (has: ${headers.join(', ')})`);
    }
  }
  const useStatus = headers.includes(options.statusColumn);
  const only = options.only.length > 0 ? options.only : (useStatus ? ['redirect'] : []);
  if (only.length > 0 && !useStatus) {
    throw new Error(`--only needs a "${options.statusColumn}" column in the map`);
  }

  const rows = [];
  const groups = new Map();

  for (const record of input) {
    const oldUrl = (record[options.fromColumn] || '').trim();
    const newUrl = (record[options.toColumn] || '').trim();
    if (!oldUrl && !newUrl) continue;

    const row = {
      old_url: oldUrl, source_path: '', new_url: newUrl, status: '',
      redirect_id: '', previous_destination: '', verified: '', note: ''
    };
    rows.push(row);

    if (only.length > 0 && !only.includes(record[options.statusColumn])) {
      row.status = 'skipped';
      row.note = [record[options.statusColumn] || 'no status', record.note].filter(Boolean).join(': ');
      continue;
    }

    const normalized = normalizeSourcePath(oldUrl, site);
    if (normalized.error) {
      row.status = normalized.error.startsWith('source is on ') ? 'skipped' : 'failed';
      row.note = normalized.error;
      continue;
    }
    row.source_path = `/${normalized.path}`;

    const invalid = validateDestination(newUrl);
    if (invalid) {
      row.status = 'failed';
      row.note = invalid;
      continue;
    }

    const key = sourceKey(normalized.path);
    if (!groups.has(key)) {
      groups.set(key, { key, path: normalized.path, destination: newUrl, rows: [] });
    }
    groups.get(key).rows.push(row);
  }

  const sendable = [];
  for (const group of groups.values()) {
    const destinations = new Set(group.rows.map(row => destinationKey(row.new_url)));
    if (destinations.size > 1) {
      for (const row of group.rows) {
        row.status = 'failed';
        row.note = `conflicting destinations for ${row.source_path}: ${[...destinations].join(' | ')}`;
      }
      continue;
    }
    sendable.push(group);
  }

  return { rows, groups: sendable };
}

/**
 * Send one redirect to the BSP API.
 */
async function sendRedirect(apiBase, { path: sourcePath, destination }, options) {
  const { body } = await apiRequest(apiBase, '/redirects', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      source: `/${sourcePath}`,
      destination,
      statusCode: options.statusCode,
      keep: options.keep
    })
  });
  return body;
}

/**
 * Apply an API result to every row of a group.
 */
function applyResult(group, result) {
  for (const row of group.rows) {
    if (result && result.success) {
      row.status = result.action;
      row.redirect_id = result.id === null || result.id === undefined ? '' : String(result.id);
      row.previous_destination = result.previousDestination || '';
      row.note = (result.notes || []).join('; ');
    } else if (result && result.possiblySaved) {
      row.status = 'unverified';
      row.note = result.error;
    } else {
      row.status = 'failed';
      row.note = (result && result.error) || 'unknown error';
    }
  }
}

/**
 * Request an old URL and follow same-site redirects (http -> https, trailing
 * slash) until it leaves the site or reaches `expected`.
 *
 * @returns {Promise<string>} '' when it lands on expected, else what happened
 */
async function verifyRedirect(oldUrl, expected, headers = extraHeaders(), fetchImpl = fetch,
  { attempts = VERIFY_ATTEMPTS, retryDelayMs = VERIFY_RETRY_DELAY_MS } = {}) {
  let url;
  try {
    url = new URL(oldUrl);
  } catch {
    return `not a URL: ${oldUrl}`;
  }
  const site = url.hostname;
  // Drupal reads "+" in a request path as a space, so old URLs that differ
  // only by "+" and space share one redirect, and its destination may be
  // spelled with either ("%2B" or "%20"). Count those spellings as one.
  // decodeURI leaves "%2B" alone (reserved), so map it by hand.
  const plusAsSpace = value => destinationKey(value).replace(/%2B/gi, '+').replace(/\+/g, ' ');
  const target = plusAsSpace(expected);

  for (let hop = 0; hop < MAX_VERIFY_HOPS; hop++) {
    let response;
    for (let attempt = 1; !response; attempt++) {
      try {
        response = await fetchImpl(url.href, { method: 'HEAD', headers, redirect: 'manual' });
      } catch (error) {
        if (attempt < attempts) {
          await sleep(retryDelayMs * attempt);
          continue;
        }
        const cause = error.cause
          ? ` (${[error.cause.code, error.cause.message].filter(Boolean).join(': ')})`
          : '';
        return `check failed: ${error.message}${cause}`;
      }
    }
    const location = response.headers.get('location');
    if (response.status < 300 || response.status >= 400 || !location) {
      return `HTTP ${response.status} at ${url.href}`;
    }
    const next = new URL(location, url);
    if (plusAsSpace(next.href) === target || plusAsSpace(location) === target) return '';
    if (next.hostname !== site) return `redirects to ${next.href}`;
    url = next;
  }
  return `more than ${MAX_VERIFY_HOPS} redirects`;
}

// Statuses whose old URL should now redirect
const REDIRECTING = new Set(['created', 'updated', 'unchanged', 'kept']);

/**
 * Check every redirecting row of a report again, in place. A kept redirect is
 * checked against its existing destination. Earlier check notes are replaced.
 *
 * @returns {Promise<number>} rows that do not land on their destination
 */
async function reverifyRows(rows, verify = verifyRedirect) {
  let failing = 0;
  for (const row of rows) {
    if (!REDIRECTING.has(row.status)) continue;
    const expected = row.status === 'kept' ? row.previous_destination : row.new_url;
    const problem = await verify(row.old_url, expected);
    const notes = (row.note || '').split('; ').filter(note => note && !note.startsWith('check: '));
    if (problem) {
      notes.push(`check: ${problem}`);
      failing++;
    }
    row.verified = problem ? 'no' : 'yes';
    row.note = notes.join('; ');
  }
  return failing;
}

/**
 * Report rows an earlier run settled, keyed by old URL, for --resume.
 */
function readSettledRows(reportPath) {
  if (!fs.existsSync(reportPath)) return new Map();
  const { rows } = parseCSV(fs.readFileSync(reportPath, 'utf8'));
  return new Map(rows.filter(row => SETTLED.has(row.status)).map(row => [row.old_url, row]));
}

function writeReport(reportPath, rows) {
  const tmp = `${reportPath}.tmp`;
  fs.writeFileSync(tmp, formatCSV(REPORT_COLUMNS, rows));
  fs.renameSync(tmp, reportPath);
}

function countBy(rows) {
  const counts = {};
  for (const row of rows) counts[row.status] = (counts[row.status] || 0) + 1;
  return counts;
}

// --- main ---

const USAGE = `Create or update Drupal redirects from a CSV of old and new URLs.

Usage:
  node examples/sync-redirects.js --map <csv> [--execute]

Options:
  --map <csv>              CSV of redirects (required)
  --site <host>            Site the old URLs belong to (default: BASE_URL host).
                           Rows for other hosts are skipped.
  --from-column <name>     Old URL column (default: old_url)
  --to-column <name>       Destination column (default: new_url)
  --status-column <name>   Column used by --only (default: status)
  --only <value>           Send only rows with this status (repeatable;
                           default: redirect, when the column exists)
  --keep-existing-to <url> Leave an existing redirect alone when its
                           destination starts with this (repeatable)
  --status-code <n>        Redirect status (default: ${DEFAULT_STATUS_CODE})
  --execute                Change the site (default is a dry run)
  --limit <n>              Only the first n paths that need sending (canary)
  --resume                 Skip rows the report already lists as settled
  --delay <ms>             Delay between redirects (default: ${DEFAULT_DELAY_MS})
  --report <path>          CSV report (default: ${DEFAULT_REPORT})
  --no-verify              Skip requesting each old URL afterwards
  --verify-only            Only check the report's old URLs again (no --map
                           needed; changes nothing on the site). Use after a
                           cached 404 expires.
  --api <url>              API base URL (default: ${DEFAULT_API_BASE})
  -h, --help               Show this help`;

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

  if (options.verifyOnly) {
    const reportPath = path.resolve(options.report);
    if (!fs.existsSync(reportPath)) throw new Error(`No report at ${reportPath}`);
    const { rows } = parseCSV(fs.readFileSync(reportPath, 'utf8'));
    console.log(`Checking the redirecting rows of ${reportPath} (the site is not changed)...`);
    const failing = await reverifyRows(rows);
    writeReport(reportPath, rows);
    console.log(`not landing on destination: ${failing}`);
    if (failing) process.exit(1);
    return;
  }

  if (!options.map) throw new Error('--map is required');

  const site = resolveSite(options);
  const mapPath = path.resolve(options.map);
  const reportPath = path.resolve(options.report);
  const { rows, groups } = planRedirects(fs.readFileSync(mapPath, 'utf8'), options, site);
  const previous = options.resume ? readSettledRows(reportPath) : new Map();

  console.log('Sync redirects');
  console.log('==============');
  console.log(`API:     ${options.apiBase}`);
  console.log(`Site:    ${site}`);
  console.log(`Map:     ${mapPath} (${rows.length} rows, ${groups.length} paths to send)`);
  if (options.keep.length) console.log(`Keep:    existing redirects to ${options.keep.join(', ')}`);
  console.log(`Mode:    ${options.execute ? 'EXECUTE (the site will change)' : 'DRY RUN (nothing sent)'}`);
  console.log(`Report:  ${reportPath}`);
  console.log('');

  if (options.execute) {
    await ensureAuthenticated(options.apiBase);
    console.log('Session authenticated.\n');
  }

  let attempted = 0;
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    const label = `[${i + 1}/${groups.length}] /${group.path}`;

    if (group.rows.every(row => previous.has(row.old_url))) {
      for (const row of group.rows) Object.assign(row, previous.get(row.old_url));
      console.log(`${label} ... already ${group.rows[0].status}`);
      continue;
    }

    if (options.limit !== null && attempted >= options.limit) {
      for (const row of group.rows) {
        row.status = 'skipped';
        row.note = `not attempted (--limit ${options.limit})`;
      }
      continue;
    }
    attempted++;

    if (!options.execute) {
      for (const row of group.rows) row.status = 'planned';
      console.log(`${label} -> ${group.destination}`);
      writeReport(reportPath, rows);
      continue;
    }

    process.stdout.write(`${label} ... `);
    let result;
    try {
      result = await sendRedirect(options.apiBase, group, options);
    } catch (error) {
      result = { success: false, error: error.message };
    }
    applyResult(group, result);

    if (options.verify && result && result.success) {
      const expected = result.action === 'kept' ? result.previousDestination : group.destination;
      for (const row of group.rows) {
        const problem = await verifyRedirect(row.old_url, expected);
        row.verified = problem ? 'no' : 'yes';
        if (problem) row.note = [row.note, `check: ${problem}`].filter(Boolean).join('; ');
      }
    }

    const first = group.rows[0];
    const unverifiedCount = group.rows.filter(row => row.verified === 'no').length;
    console.log(`${first.status.toUpperCase()}${first.redirect_id ? ` (id ${first.redirect_id})` : ''}` +
      (unverifiedCount ? ` - ${unverifiedCount} URL(s) did not land on the destination` : '') +
      (first.status === 'failed' || first.status === 'unverified' ? `: ${first.note}` : ''));
    writeReport(reportPath, rows);

    if (options.delayMs > 0 && i < groups.length - 1) await sleep(options.delayMs);
  }

  writeReport(reportPath, rows);

  const counts = countBy(rows);
  const notLanding = rows.filter(row => row.verified === 'no').length;
  console.log('');
  for (const [status, count] of Object.entries(counts).sort()) {
    console.log(`${status.padEnd(10)} ${count}`);
  }
  if (options.verify && options.execute) console.log(`not landing on destination: ${notLanding}`);
  console.log(`\nReport written to ${reportPath}`);
  if (!options.execute) console.log('Dry run complete - nothing sent. Re-run with --execute to change the site.');

  if (counts.failed || counts.unverified || notLanding) process.exit(1);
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
  resolveSite,
  planRedirects,
  sendRedirect,
  applyResult,
  verifyRedirect,
  reverifyRows,
  readSettledRows,
  writeReport
};
