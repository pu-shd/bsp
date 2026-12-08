/**
 * Minimal ZIP writer for wrapping files the target site will not accept as-is.
 *
 * Uses only Node's zlib (DEFLATE + CRC-32), so BSP needs no archive dependency
 * and does not shell out to `zip` with untrusted file names. Writes classic
 * ZIP (no ZIP64), so each entry and the archive must stay under 4 GiB; callers
 * cap input size well below that.
 */

const zlib = require('zlib');

const ZIP32_LIMIT = 0xffffffff;
const FLAG_UTF8 = 0x0800; // Entry names are UTF-8 (APPNOTE bit 11)
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const VERSION = 20; // 2.0: deflate

/**
 * Encode a Date as MS-DOS time and date words. DOS dates start in 1980.
 */
function dosDateTime(date) {
  const year = Math.min(Math.max(date.getFullYear(), 1980), 2107);
  const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
  const day = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { time, day };
}

/**
 * Build a ZIP archive in memory.
 *
 * @param {Array<{name: string, data: Buffer, mtime?: Date}>} entries
 * @returns {Buffer}
 */
function createZip(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('createZip needs at least one entry');
  }
  if (entries.length > 0xffff) {
    throw new Error('createZip supports at most 65535 entries');
  }

  const locals = [];
  const centrals = [];
  let offset = 0;

  for (const entry of entries) {
    if (typeof entry.name !== 'string' || !entry.name || entry.name.includes('\0')) {
      throw new Error('Each zip entry needs a non-empty name');
    }
    // Entries are flat file names: no absolute paths or parent traversal
    if (entry.name.startsWith('/') || entry.name.split(/[\\/]/).includes('..')) {
      throw new Error(`Unsafe zip entry name: ${entry.name}`);
    }
    if (!Buffer.isBuffer(entry.data)) {
      throw new Error(`Zip entry ${entry.name} needs Buffer data`);
    }
    if (entry.data.length >= ZIP32_LIMIT) {
      throw new Error(`Zip entry ${entry.name} is too large for a classic zip`);
    }

    const name = Buffer.from(entry.name, 'utf8');
    const crc = zlib.crc32(entry.data) >>> 0;
    const deflated = zlib.deflateRawSync(entry.data, { level: 9 });
    // Already-compressed data (docx, jpg, zip) can grow; store it instead.
    const useDeflate = deflated.length < entry.data.length;
    const body = useDeflate ? deflated : entry.data;
    const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;
    const { time, day } = dosDateTime(entry.mtime instanceof Date ? entry.mtime : new Date());

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(VERSION, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(day, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(VERSION, 4);
    central.writeUInt16LE(VERSION, 6);
    central.writeUInt16LE(FLAG_UTF8, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    // extra, comment, disk start, internal attrs: 0
    central.writeUInt32LE(0, 38); // external attrs
    central.writeUInt32LE(offset, 42);

    locals.push(local, name, body);
    centrals.push(central, name);
    offset += local.length + name.length + body.length;
    if (offset >= ZIP32_LIMIT) {
      throw new Error('Archive is too large for a classic zip');
    }
  }

  const centralSize = centrals.reduce((sum, buf) => sum + buf.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);

  return Buffer.concat([...locals, ...centrals, end]);
}

module.exports = { createZip, dosDateTime };
