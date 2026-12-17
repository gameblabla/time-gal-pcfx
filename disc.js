/* disc.js -- the movie track as f2track.py writes it: raw 2352-byte
 * Mode 2 Form 2 sectors (sync, BCD MSF header, mode 2, subheader 00 00 28
 * 00 twice, 2324 bytes, EDC), after a 150-sector pregap and before a
 * post-gap of at least 150 sectors (300 sectors in all, at least). The data
 * goes `copies` times back to back (MOVIE_COPIES). */

const F2 = 2324;

const EDC = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let e = i;
    for (let k = 0; k < 8; k++) e = (e >>> 1) ^ (e & 1 ? 0xD8018001 : 0);
    t[i] = e >>> 0;
  }
  return t;
})();

const bcd = (v) => ((v / 10) | 0) << 4 | v % 10;

/* Yields Uint8Array blocks of raw sectors for `payload` (a function giving
 * the 2324 bytes of payload sector i, or null for zeros). */
export function* formTwoTrack(dataSectors, sectorAt, lba, gap = 150, minTrack = 300, copies = 1) {
  const after = Math.max(gap, minTrack - dataSectors * copies);
  const total = gap + dataSectors * copies + after;
  const BLOCK = 2048;
  for (let first = 0; first < total; first += BLOCK) {
    const n = Math.min(BLOCK, total - first);
    const raw = new Uint8Array(n * 2352);
    for (let s = 0; s < n; s++) {
      const i = first + s;
      const o = s * 2352;
      raw.fill(0xFF, o + 1, o + 11);
      const a = lba + i + 150;
      raw[o + 12] = bcd((a / 4500) | 0);
      raw[o + 13] = bcd(((a % 4500) / 75) | 0);
      raw[o + 14] = bcd(a % 75);
      raw[o + 15] = 2;
      raw[o + 18] = raw[o + 22] = 0x28;
      const k = i - gap;
      if (k >= 0 && k < dataSectors * copies) raw.set(sectorAt(k % dataSectors), o + 24);
      let r = 0;
      for (let j = o + 16; j < o + 2348; j++) r = (r >>> 8) ^ EDC[(r ^ raw[j]) & 0xFF];
      raw[o + 2348] = r & 0xFF;
      raw[o + 2349] = (r >>> 8) & 0xFF;
      raw[o + 2350] = (r >>> 16) & 0xFF;
      raw[o + 2351] = (r >>> 24) & 0xFF;
    }
    yield raw;
  }
}

export { F2 };
