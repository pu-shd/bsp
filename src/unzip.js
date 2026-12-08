/**
 * Minimal ZIP reader, enough to pull XML parts out of .pptx and .docx files.
 *
 * Reads the central directory and inflates single entries on demand with
 * zlib. Handles stored and DEFLATE entries; anything else (ZIP64, encryption,
 * other methods) throws, and callers treat that as "no title found".
 */

const zlib = require('zlib');

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const MAX_ENTRY_BYTES = 64 * 1024 * 1024; // XML parts are far smaller; refuse zip bombs

function findEndOfCentralDirectory(buffer) {
  // The record is 22 bytes plus a comment of up to 65535 bytes
  const stop = Math.max(0, buffer.length - 22 - 0xffff);
  for (let i = buffer.length - 22; i >= stop; i--) {
    if (buffer.readUInt32LE(i) === EOCD) return i;
  }
  throw new Error('Not a zip archive (no end of central directory)');
}

/**
 * @param {Buffer} buffer - Whole archive
 * @returns {Map<string, () => Buffer>} Entry name to a function that inflates it
 */
function readZipEntries(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new Error('Not a zip archive (too short)');
  }

  const end = findEndOfCentralDirectory(buffer);
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const entries = new Map();

  for (let i = 0; i < count; i++) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL) {
      throw new Error('Corrupt zip central directory');
    }
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);

    entries.set(name, () => {
      if (flags & 0x1) throw new Error(`${name} is encrypted`);
      if (size > MAX_ENTRY_BYTES) throw new Error(`${name} is too large`);
      if (buffer.readUInt32LE(localOffset) !== LOCAL) throw new Error(`Corrupt local header for ${name}`);
      const localName = buffer.readUInt16LE(localOffset + 26);
      const localExtra = buffer.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localName + localExtra;
      const raw = buffer.subarray(start, start + compressedSize);
      if (method === 0) return Buffer.from(raw);
      if (method === 8) return zlib.inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES });
      throw new Error(`${name} uses unsupported compression method ${method}`);
    });

    offset += 46 + nameLength + extraLength + commentLength;
  }

  return entries;
}

module.exports = { readZipEntries };
