/* zip.js -- just enough ZIP: list an archive's entries without reading it
 * all (the game folder is hundreds of megabytes), inflate one entry with the
 * browser's own DecompressionStream, and write a stored (uncompressed) zip
 * as a Blob. ZIP64 is read, since big archives use it. */

const td = new TextDecoder();

async function bytes(file, start, length) {
  return new Uint8Array(await file.slice(start, start + length).arrayBuffer());
}

function u16(b, o) { return b[o] | b[o + 1] << 8; }
function u32(b, o) { return (b[o] | b[o + 1] << 8 | b[o + 2] << 16 | b[o + 3] << 24) >>> 0; }
function u64(b, o) { return u32(b, o) + u32(b, o + 4) * 4294967296; }

/* -> [{name, method, compressedSize, size, crc, localOffset, file}] */
export async function listZip(file) {
  const tailLen = Math.min(file.size, 65557 + 20);
  const tail = await bytes(file, file.size - tailLen, tailLen);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (u32(tail, i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('not a ZIP archive (no end of central directory)');
  let count = u16(tail, eocd + 10);
  let cdSize = u32(tail, eocd + 12);
  let cdOffset = u32(tail, eocd + 16);
  // ZIP64 end of central directory locator, just before the EOCD
  if (eocd >= 20 && u32(tail, eocd - 20) === 0x07064b50) {
    const at = u64(tail, eocd - 20 + 8);
    const z = await bytes(file, at, 56);
    if (u32(z, 0) === 0x06064b50) {
      count = u64(z, 32);
      cdSize = u64(z, 40);
      cdOffset = u64(z, 48);
    }
  }
  const cd = await bytes(file, cdOffset, cdSize);
  const entries = [];
  let p = 0;
  for (let i = 0; i < count && p + 46 <= cd.length; i++) {
    if (u32(cd, p) !== 0x02014b50) throw new Error('damaged ZIP central directory');
    const method = u16(cd, p + 10);
    const crc = u32(cd, p + 16);
    let compressedSize = u32(cd, p + 20);
    let size = u32(cd, p + 24);
    const nameLen = u16(cd, p + 28), extraLen = u16(cd, p + 30), commentLen = u16(cd, p + 32);
    let localOffset = u32(cd, p + 42);
    const name = td.decode(cd.subarray(p + 46, p + 46 + nameLen));
    // ZIP64 extra field: the 0xFFFFFFFF values, in order
    let e = p + 46 + nameLen;
    const end = e + extraLen;
    while (e + 4 <= end) {
      const id = u16(cd, e), len = u16(cd, e + 2);
      if (id === 1) {
        let q = e + 4;
        if (size === 0xFFFFFFFF) { size = u64(cd, q); q += 8; }
        if (compressedSize === 0xFFFFFFFF) { compressedSize = u64(cd, q); q += 8; }
        if (localOffset === 0xFFFFFFFF) { localOffset = u64(cd, q); q += 8; }
      }
      e += 4 + len;
    }
    entries.push({ name, method, compressedSize, size, crc, localOffset, file });
    p = end + commentLen;
  }
  return entries;
}

/* An entry's bytes, inflated. Works in workers too (the File is cloned). */
export async function readEntry(entry) {
  const head = await bytes(entry.file, entry.localOffset, 30);
  if (u32(head, 0) !== 0x04034b50) throw new Error(entry.name + ': damaged ZIP entry');
  const start = entry.localOffset + 30 + u16(head, 26) + u16(head, 28);
  const raw = entry.file.slice(start, start + entry.compressedSize);
  let data;
  if (entry.method === 0) {
    data = new Uint8Array(await raw.arrayBuffer());
  } else if (entry.method === 8) {
    const stream = raw.stream().pipeThrough(new DecompressionStream('deflate-raw'));
    data = new Uint8Array(entry.size);
    let at = 0;
    const reader = stream.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (at + value.length > data.length) throw new Error(entry.name + ': inflates past its size');
      data.set(value, at);
      at += value.length;
    }
    if (at !== data.length) throw new Error(entry.name + ': inflated ' + at + ' of ' + data.length + ' bytes');
  } else {
    throw new Error(entry.name + ': ZIP method ' + entry.method + ' is not supported (use Deflate or Store)');
  }
  if (crc32(data) !== entry.crc) throw new Error(entry.name + ': CRC error in the ZIP');
  return data;
}

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32(data, crc = 0) {
  let c = ~crc >>> 0;
  for (let i = 0; i < data.length; i++) c = TABLE[(c ^ data[i]) & 0xFF] ^ (c >>> 8);
  return ~c >>> 0;
}

export function hex32(v) { return (v >>> 0).toString(16).padStart(8, '0'); }

/* A stored zip of [{name, parts: [Uint8Array...], crc, size}] as a Blob.
 * ZIP64 is used for any file past 4 GiB (none here) - kept simple. */
export function zipStored(files) {
  const enc = new TextEncoder();
  const out = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const lh = new Uint8Array(30 + name.length);
    const dv = new DataView(lh.buffer);
    dv.setUint32(0, 0x04034b50, true);
    dv.setUint16(4, 20, true);
    dv.setUint16(8, 0, true);
    dv.setUint32(14, f.crc, true);
    dv.setUint32(18, f.size, true);
    dv.setUint32(22, f.size, true);
    dv.setUint16(26, name.length, true);
    lh.set(name, 30);
    out.push(lh, ...f.parts);
    const ch = new Uint8Array(46 + name.length);
    const cv = new DataView(ch.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint32(16, f.crc, true);
    cv.setUint32(20, f.size, true);
    cv.setUint32(24, f.size, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, offset, true);
    ch.set(name, 46);
    central.push(ch);
    offset += lh.length + f.size;
  }
  const cdSize = central.reduce((s, c) => s + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, files.length, true);
  ev.setUint16(10, files.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, offset, true);
  return new Blob([...out, ...central, end], { type: 'application/zip' });
}
