/**
 * MS43 image checksums (port of ms43-wiki tools/ms43_checksum.py, which follows the MS4x community
 * documentation). The firmware verifies these itself at run time (a ~550 ms self-test cycle), so a
 * patched or edited image MUST be re-checksummed or the ECU faults and resets.
 *
 *  Boot            CRC-16 @0x3C24   range @0x3C28/0x3C2C, seed u16 @0x3FE6
 *  Boot block add  add-32 @0x0BFF8  u16 words over [0x8000, 0xBFF8)
 *  Program         CRC-16 @0x6FDE0  inline region table, seed via pointer @0x6ED42
 *  Calibration     CRC-16 @0x73FE0  inline region table, seed via pointer @0x6ED9A (empty -> @0x7000C)
 *  Program add     add-32 @0x6FDAE  init @0x6FDB2, 2 regions @0x6FDBE
 *  Calibration add add-32 @0x72FFC  init @0x6FDB8, 2 regions @0x6FDCE
 * CRC-16 = reflected 0xA001, no final XOR, little-endian, inclusive region ends. Region addresses are
 * ECU bus addresses (0x9..0xE segment -> file - 0x80000).
 */
const TABLE = (() => {
  const t: number[] = [];
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xa001 : c >>> 1;
    t.push(c);
  }
  return t;
})();

export interface ChecksumResult {
  name: string;
  kind: "crc16" | "add32";
  at: number;
  stored: number;
  computed: number;
  ok: boolean;
}

const u16 = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const u32 = (b: Uint8Array, o: number) => (u16(b, o) | (u16(b, o + 2) << 16)) >>> 0;
const put16 = (b: Uint8Array, o: number, v: number) => { b[o] = v & 0xff; b[o + 1] = (v >> 8) & 0xff; };
const put32 = (b: Uint8Array, o: number, v: number) => { put16(b, o, v & 0xffff); put16(b, o + 2, (v >>> 16) & 0xffff); };

function crc16(b: Uint8Array, start: number, end: number, crc: number): number {
  for (let i = start; i <= end; i++) crc = (crc >>> 8) ^ TABLE[(crc ^ b[i]!) & 0xff]!;
  return crc & 0xffff;
}
function add32(b: Uint8Array, start: number, end: number, acc: number): number {
  for (let p = start; p < end - 1; p += 2) acc = (acc + u16(b, p)) >>> 0;
  return acc;
}
const eccToFile = (lo: number, hi: number) => ((hi >= 9 && hi <= 0xe ? hi - 8 : hi) << 16) | lo;
const addrAt = (b: Uint8Array, o: number) => eccToFile(u16(b, o), u16(b, o + 2));

function crcInline(b: Uint8Array, at: number, seedPtr: number, fallback: number | null) {
  const lo = u16(b, seedPtr), hi = u16(b, seedPtr + 2);
  let seedAddr: number;
  if (lo === 0xffff && hi === 0xffff) {
    if (fallback === null) throw new Error(`seed pointer @0x${seedPtr.toString(16)} empty`);
    seedAddr = fallback;
  } else seedAddr = eccToFile(lo, hi);
  const count = u16(b, at + 2);
  if (!(count > 0 && count < 16)) throw new Error(`implausible region count ${count} @0x${(at + 2).toString(16)}`);
  let crc = u16(b, seedAddr);
  for (let i = 0; i < count; i++) {
    const e = at + 4 + 8 * i;
    crc = crc16(b, addrAt(b, e), addrAt(b, e + 4), crc);
  }
  return crc;
}

interface Spec { name: string; kind: "crc16" | "add32"; at: number; compute: (b: Uint8Array) => number }

const addRegions = (b: Uint8Array, o: number): [number, number][] => [0, 1].map((i) => [addrAt(b, o + 8 * i), addrAt(b, o + 8 * i + 4)]);
const addSum = (b: Uint8Array, init: number, regions: [number, number][]) => regions.reduce((a, [s, t]) => add32(b, s, t, a), init);

const SPECS: Spec[] = [
  { name: "Boot", kind: "crc16", at: 0x3c24, compute: (b) => crc16(b, addrAt(b, 0x3c28), addrAt(b, 0x3c2c), u16(b, 0x3fe6)) },
  { name: "Boot block (add)", kind: "add32", at: 0xbff8, compute: (b) => add32(b, 0x8000, 0xbff8, 0) },
  { name: "Program", kind: "crc16", at: 0x6fde0, compute: (b) => crcInline(b, 0x6fde0, 0x6ed42, null) },
  { name: "Calibration", kind: "crc16", at: 0x73fe0, compute: (b) => crcInline(b, 0x73fe0, 0x6ed9a, 0x7000c) },
  { name: "Program (add)", kind: "add32", at: 0x6fdae, compute: (b) => addSum(b, u32(b, 0x6fdb2), addRegions(b, 0x6fdbe)) },
  { name: "Calibration (add)", kind: "add32", at: 0x72ffc, compute: (b) => addSum(b, u32(b, 0x6fdb8), addRegions(b, 0x6fdce)) },
];

/** Verify all six checksums of a 512 KB image. */
export function verifyChecksums(image: Uint8Array): ChecksumResult[] {
  if (image.length !== 0x80000) throw new Error("expected a 512 KB image");
  return SPECS.map((s) => {
    const stored = s.kind === "crc16" ? u16(image, s.at) : u32(image, s.at);
    const computed = s.compute(image);
    return { name: s.name, kind: s.kind, at: s.at, stored, computed, ok: stored === computed };
  });
}

/**
 * Recompute and store all six checksums, returning a fixed copy. Order matters: the add-32 sums
 * first (the calibration add-32 result lies inside the calibration CRC range), then the CRC-16s.
 */
export function fixChecksums(image: Uint8Array): Uint8Array {
  const out = image.slice();
  const order = ["Program (add)", "Calibration (add)", "Boot block (add)", "Boot", "Program", "Calibration"];
  for (const n of order) {
    const s = SPECS.find((x) => x.name === n)!;
    const v = s.compute(out);
    if (s.kind === "crc16") put16(out, s.at, v); else put32(out, s.at, v);
  }
  return out;
}
