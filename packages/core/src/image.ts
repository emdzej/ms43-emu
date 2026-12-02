/**
 * MS43 512 KB flash image <-> ECU bus address mapping.
 * Source: ms43-wiki docs/layout/memory-map.md [verified].
 *   file 0x00000-0x0BFFF -> bus 0x00000-0x0BFFF (boot; bus 0x0C000-0x0FFFF is the RAM/SFR window)
 *   file 0x10000-0x6FFFF -> bus 0x90000-0xEFFFF (program, +0x80000)
 *   file 0x70000-0x7FFFF -> bus 0x70000-0x7FFFF (calibration)
 */
export const IMAGE_SIZE = 0x80000;

export interface Region {
  name: string;
  busStart: number;
  busEnd: number; // inclusive
  fileStart: number;
}

export const REGIONS: readonly Region[] = [
  { name: "boot", busStart: 0x00000, busEnd: 0x0bfff, fileStart: 0x00000 },
  { name: "calibration", busStart: 0x70000, busEnd: 0x7ffff, fileStart: 0x70000 },
  { name: "program", busStart: 0x90000, busEnd: 0xeffff, fileStart: 0x10000 },
];

/** Bus address -> file offset, or undefined if not flash-backed. */
export function busToFile(bus: number): number | undefined {
  for (const r of REGIONS) {
    if (bus >= r.busStart && bus <= r.busEnd) return r.fileStart + (bus - r.busStart);
  }
  return undefined;
}

/** File offset -> bus address. */
export function fileToBus(file: number): number {
  if (file < 0 || file >= IMAGE_SIZE) throw new RangeError(`file offset out of range: ${file}`);
  return file >= 0x10000 && file < 0x70000 ? file + 0x80000 : file;
}

/** The calibration region (file offsets 0x70000..0x7FFFF). */
export const CAL_START = 0x70000;
export const CAL_SIZE = 0x10000;

/** Accepts a 64 KB calibration dump or a full 512 KB image (its calibration region is taken). */
export function extractCalibration(bytes: Uint8Array): Uint8Array {
  if (bytes.length === CAL_SIZE) return bytes;
  if (bytes.length === IMAGE_SIZE) return bytes.slice(CAL_START, CAL_START + CAL_SIZE);
  throw new Error(`calibration must be ${CAL_SIZE} bytes (64 KB) or a full ${IMAGE_SIZE}-byte image, got ${bytes.length}`);
}

export class Ms43Image {
  readonly data: Uint8Array;
  constructor(data: Uint8Array) {
    if (data.length !== IMAGE_SIZE) {
      throw new Error(`expected a ${IMAGE_SIZE}-byte full flash image, got ${data.length}`);
    }
    this.data = data;
  }
  /** Replace the calibration region in place; the running firmware sees the new data on its next read. */
  loadCalibration(cal: Uint8Array): void {
    this.data.set(extractCalibration(cal), CAL_START);
  }
  /** Read a byte at an ECU bus address; undefined when not flash-backed. */
  readBus8(bus: number): number | undefined {
    const f = busToFile(bus);
    return f === undefined ? undefined : this.data[f];
  }
}
