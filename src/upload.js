/**
 * Shared rules for uploading files as Drupal media.
 *
 * Used by the server (POST /media/:mediaType) and by
 * examples/upload-documents.js, so both agree on what a valid file name is,
 * which site schema applies, and when a file must be zipped first.
 */

const fs = require('fs');
const path = require('path');

const SCHEMAS_ROOT = path.join(__dirname, '..', 'schemas');

// Playwright's setInputFiles() takes in-memory buffers up to 50 MB.
const MAX_REQUEST_BYTES = 50 * 1024 * 1024;

// Files are zipped in memory. Anything bigger is refused rather than risk
// exhausting memory; no site cap is anywhere near this.
const MAX_ZIP_INPUT_BYTES = 1024 * 1024 * 1024;

const MEDIA_TYPE = /^[a-z0-9_]+$/;
const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;

const MIME_TYPES = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  odg: 'application/vnd.oasis.opendocument.graphics',
  rtf: 'application/rtf',
  txt: 'text/plain',
  csv: 'text/csv',
  zip: 'application/zip',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif'
};

// OS and editor droppings that are never meant to be uploaded
const IGNORED_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', 'icon\r']);

/**
 * Lowercase extension without the dot, or '' when there is none.
 */
function extensionOf(filename) {
  const ext = path.extname(String(filename));
  return ext ? ext.slice(1).toLowerCase() : '';
}

function mimeTypeFor(filename) {
  return MIME_TYPES[extensionOf(filename)] || 'application/octet-stream';
}

/**
 * True for hidden files, macOS resource forks, Office lock files and the like.
 */
function isIgnoredFile(filename) {
  const name = path.basename(String(filename));
  return name.startsWith('.') || name.startsWith('~$') || IGNORED_NAMES.has(name.toLowerCase());
}

/**
 * Validate a client-supplied upload file name. It becomes the file name Drupal
 * stores, so it must be a bare name: no directories, no control characters.
 *
 * @returns {string|null} An error message, or null when valid.
 */
function validateUploadFilename(filename) {
  if (typeof filename !== 'string' || filename.trim() === '') {
    return 'filename is required';
  }
  if (Buffer.byteLength(filename, 'utf8') > 240) {
    return 'filename must be at most 240 bytes';
  }
  if (/[\\/]/.test(filename)) {
    return 'filename must not contain a path separator';
  }
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(filename)) {
    return 'filename must not contain control characters';
  }
  if (filename === '.' || filename === '..') {
    return 'filename is not a file name';
  }
  return null;
}

function validateMediaType(mediaType) {
  if (typeof mediaType !== 'string' || !MEDIA_TYPE.test(mediaType)) {
    return 'mediaType must be a Drupal machine name (lowercase letters, digits, underscores)';
  }
  return null;
}

/**
 * Hostname of a base URL, lowercased, or null if it is not a usable http(s) URL.
 */
function siteHost(baseUrl) {
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const host = url.hostname.toLowerCase();
    return HOSTNAME.test(host) ? host : null;
  } catch {
    return null;
  }
}

/**
 * Path of the site schema for a media type: schemas/sites/<host>/<type>.json.
 */
function siteSchemaPath(baseUrl, mediaType, root = SCHEMAS_ROOT) {
  const host = siteHost(baseUrl);
  if (!host || validateMediaType(mediaType)) return null;
  const sitesRoot = path.resolve(root, 'sites');
  const schemaPath = path.resolve(sitesRoot, host, `${mediaType}.json`);
  // Belt and braces: host and type are validated, but never leave schemas/sites
  return schemaPath.startsWith(sitesRoot + path.sep) ? schemaPath : null;
}

/**
 * Load the site schema for a media type, or null when the site has none.
 *
 * @throws {Error} when the file exists but is not valid JSON
 */
function loadSiteSchema(baseUrl, mediaType, root = SCHEMAS_ROOT) {
  const schemaPath = siteSchemaPath(baseUrl, mediaType, root);
  if (!schemaPath) return null;

  let text;
  try {
    text = fs.readFileSync(schemaPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }

  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`Site schema ${schemaPath} is not valid JSON: ${error.message}`);
  }
}

/**
 * Normalise a schema's upload block into rules planUpload() can use.
 *
 * @param {Object} upload - schema.upload
 * @returns {{maxBytes: number, allowedExtensions: Set<string>, zipFallback: boolean}}
 */
function uploadRules(upload) {
  if (!upload || typeof upload !== 'object') {
    throw new Error('Schema has no upload block (maxBytes, allowedExtensions)');
  }
  const { maxBytes, allowedExtensions, zipFallback = false } = upload;
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    throw new Error('upload.maxBytes must be a positive integer');
  }
  if (!Array.isArray(allowedExtensions) || allowedExtensions.length === 0) {
    throw new Error('upload.allowedExtensions must be a non-empty array');
  }
  const extensions = new Set(allowedExtensions.map(ext => String(ext).toLowerCase().replace(/^\./, '')));
  if (zipFallback && !extensions.has('zip')) {
    throw new Error('upload.zipFallback needs "zip" in upload.allowedExtensions');
  }
  return { maxBytes, allowedExtensions: extensions, zipFallback: Boolean(zipFallback) };
}

/**
 * Decide what to do with one file before anything is uploaded.
 *
 * @param {{name: string, size: number}} file
 * @param {ReturnType<typeof uploadRules>} rules
 * @returns {{action: 'upload'|'zip'|'skip'|'fail', reason: string}}
 */
function planUpload(file, rules) {
  if (isIgnoredFile(file.name)) {
    return { action: 'skip', reason: 'hidden or system file' };
  }

  const ext = extensionOf(file.name);
  const typeAllowed = ext !== '' && rules.allowedExtensions.has(ext);
  const fits = file.size <= rules.maxBytes;

  if (typeAllowed && fits) {
    return { action: 'upload', reason: '' };
  }

  const problems = [];
  if (!typeAllowed) problems.push(ext ? `type .${ext} is not allowed` : 'file has no extension');
  if (!fits) problems.push(`${formatBytes(file.size)} is over the ${formatBytes(rules.maxBytes)} limit`);
  const reason = problems.join('; ');

  if (!rules.zipFallback) {
    return { action: 'fail', reason };
  }
  if (file.size > MAX_ZIP_INPUT_BYTES) {
    return { action: 'fail', reason: `${reason}; too large to zip (over ${formatBytes(MAX_ZIP_INPUT_BYTES)})` };
  }
  return { action: 'zip', reason };
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

module.exports = {
  MAX_REQUEST_BYTES,
  MAX_ZIP_INPUT_BYTES,
  SCHEMAS_ROOT,
  extensionOf,
  mimeTypeFor,
  isIgnoredFile,
  validateUploadFilename,
  validateMediaType,
  siteHost,
  siteSchemaPath,
  loadSiteSchema,
  uploadRules,
  planUpload,
  formatBytes
};
