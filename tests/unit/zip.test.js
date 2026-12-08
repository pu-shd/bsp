const zlib = require('zlib');
const crypto = require('crypto');
const { createZip, dosDateTime } = require('../../src/zip');

// Independent reader: walks the central directory and inflates each entry.
function readZip(buffer) {
  const endOffset = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(endOffset).toBeGreaterThanOrEqual(0);
  const count = buffer.readUInt16LE(endOffset + 10);
  let offset = buffer.readUInt32LE(endOffset + 16);
  const entries = [];

  for (let i = 0; i < count; i++) {
    expect(buffer.readUInt32LE(offset)).toBe(0x02014b50);
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const crc = buffer.readUInt32LE(offset + 16);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const size = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);

    expect(buffer.readUInt32LE(localOffset)).toBe(0x04034b50);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const dataStart = localOffset + 30 + localNameLength;
    const raw = buffer.subarray(dataStart, dataStart + compressedSize);
    const data = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);

    entries.push({ name, flags, method, crc, size, data });
    offset += 46 + nameLength;
  }
  return entries;
}

describe('createZip', () => {
  test('round-trips compressible data with DEFLATE and a matching CRC', () => {
    const data = Buffer.from('quarterly report '.repeat(5000));
    const [entry] = readZip(createZip([{ name: 'report.docx', data }]));
    expect(entry.name).toBe('report.docx');
    expect(entry.method).toBe(8);
    expect(entry.size).toBe(data.length);
    expect(entry.data.equals(data)).toBe(true);
    expect(entry.crc).toBe(zlib.crc32(data) >>> 0);
  });

  test('stores data that would not shrink', () => {
    const data = crypto.randomBytes(4096);
    const [entry] = readZip(createZip([{ name: 'random.bin', data }]));
    expect(entry.method).toBe(0);
    expect(entry.data.equals(data)).toBe(true);
  });

  test('keeps non-ASCII names and flags them as UTF-8', () => {
    const name = 'Résumé – 2025.pdf';
    const [entry] = readZip(createZip([{ name, data: Buffer.from('x') }]));
    expect(entry.name).toBe(name);
    expect(entry.flags & 0x0800).toBe(0x0800);
  });

  test('writes several entries, including an empty one', () => {
    const entries = readZip(createZip([
      { name: 'a.txt', data: Buffer.from('alpha') },
      { name: 'empty.txt', data: Buffer.alloc(0) }
    ]));
    expect(entries.map(e => e.name)).toEqual(['a.txt', 'empty.txt']);
    expect(entries[1].data.length).toBe(0);
  });

  test.each(['', '../evil.txt', '/abs.txt', 'a/../../b', 'nul\0.txt'])(
    'rejects the unsafe entry name %j',
    (name) => {
      expect(() => createZip([{ name, data: Buffer.from('x') }])).toThrow();
    }
  );

  test('rejects an empty entry list and non-Buffer data', () => {
    expect(() => createZip([])).toThrow(/at least one/);
    expect(() => createZip([{ name: 'a', data: 'text' }])).toThrow(/Buffer/);
  });
});

describe('dosDateTime', () => {
  test('encodes date and time in MS-DOS format', () => {
    const { time, day } = dosDateTime(new Date(2026, 11, 7, 13, 45, 30));
    expect(day).toBe(((2026 - 1980) << 9) | (12 << 5) | 7);
    expect(time).toBe((13 << 11) | (45 << 5) | 15);
  });

  test('clamps dates before 1980', () => {
    expect(dosDateTime(new Date(1970, 0, 1)).day >> 9).toBe(0);
  });
});
