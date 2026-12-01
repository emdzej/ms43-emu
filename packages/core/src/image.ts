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

export class Ms43Image {
  readonly data: Uint8Array;
  constructor(data: Uint8Array) {
    if (data.length !== IMAGE_SIZE) {
      throw new Error(`expected a ${IMAGE_SIZE}-byte full flash image, got ${data.length}`);
    }
    this.data = data;
  }
  /** Read a byte at an ECU bus address; undefined when not flash-backed. */
  readBus8(bus: number): number | undefined {
    const f = busToFile(bus);
    return f === undefined ? undefined : this.data[f];
  }
}
