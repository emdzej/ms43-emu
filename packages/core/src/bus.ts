import { Ms43Image, REGIONS, busToFile } from "./image.js";

export type AccessKind = "read" | "write";

export interface UnmappedAccess {
  kind: AccessKind;
  addr: number;
  size: 1 | 2;
  pc: number;
  value?: number;
  /** "unmapped" = no device at all, "sfr" = SFR/ESFR with no model yet. */
  region: "unmapped" | "sfr" | "flash-write";
}

export interface SfrHook {
  read?(): number;
  write?(value: number): void;
}

// Address constants (C166/C167)
export const IRAM_START = 0xf600;
export const IRAM_END = 0xfdff;
/**
 * XRAM [inferred]: firmware variables live at 0xE356, 0xE630, ... (DPP3=3 maps 0xE000 to
 * physical 0xE000), so 0xE000-0xE7FF is plain RAM. The C167CS has a 2 KB XRAM here
 * (the wiki's CR/CS question is still open).
 */
export const XRAM_START = 0xe000;
export const XRAM_END = 0xe7ff;
/**
 * External RAM [inferred]: boot code RAM-tests 0x40000-0x41FFE through DPP2=0x10, and the
 * wiki notes a calibration copy at 0x50000, so at least 0x40000-0x5FFFF is RAM.
 */
export const ERAM_START = 0x40000;
export const ERAM_END = 0x5ffff;
export const SFR_START = 0xfe00; // SFR 0xFE00-0xFFFF
export const ESFR_START = 0xf000; // ESFR 0xF000-0xF1FF

/** SFRs owned by the CPU core: accessed without being logged as "unmodelled". */
export const CORE_SFR = new Set<number>([
  0xfe00, 0xfe02, 0xfe04, 0xfe06, // DPP0..3
  0xfe08, // CSP
  0xfe0c, 0xfe0e, // MDH MDL
  0xfe10, 0xfe12, 0xfe14, 0xfe16, // CP SP STKOV STKUN
  0xff0e, 0xff10, 0xff12, // MDC PSW SYSCON
  0xff1c, 0xff1e, // ZEROS ONES
]);

/**
 * Physical memory bus (24-bit addresses). Flash is read-only here (the flash
 * command state machine comes later). Everything not modelled is logged, never
 * silently ignored: that log drives trace-driven peripheral bring-up
 * (DESIGN.md 6.3).
 */
export class Bus {
  /** Reads of unmapped addresses that were never written return this. */
  unmappedReadValue = 0;
  /** Distinct unmapped/unmodelled accesses (first occurrence of each kind+addr). */
  readonly unmapped: UnmappedAccess[] = [];
  /** Access counts keyed "read:0x00FE40" etc. */
  readonly unmappedCount = new Map<string, number>();
  pc = 0; // set by the CPU for tracing
  /** Virtual time in CPU clocks since reset. */
  cycles = 0;
  /** Devices that need to be told about elapsed virtual time. */
  readonly tickers: { tick(cycles: number): void }[] = [];

  readonly iram = new Uint8Array(IRAM_END - IRAM_START + 1);
  readonly xram = new Uint8Array(XRAM_END - XRAM_START + 1);
  readonly eram = new Uint8Array(ERAM_END - ERAM_START + 1);
  /** SFRs a device model owns (accessed without being logged as unmodelled). */
  readonly knownSfr = new Set<number>();
  readonly sfr = new Uint16Array(256); // 0xFE00-0xFFFF
  readonly esfr = new Uint16Array(256); // 0xF000-0xF1FF
  readonly hooks = new Map<number, SfrHook>();
  /** Byte-granular devices on the external bus, keyed by 24-bit address. */
  readonly extDevices = new Map<number, SfrHook>();
  /** Sparse memory so firmware writing to an unmodelled device reads back what it wrote. */
  private readonly scratch = new Map<number, number>();

  /** 4 KB page -> file offset of the page start, or -1 (fast path for flash fetches/reads). */
  private readonly flashPage = new Int32Array(0x1000).fill(-1);
  /** CPU clocks accumulated but not yet delivered to the peripherals (see advance/sync). */
  private pending = 0;
  private static readonly BATCH = 32;

  constructor(readonly image: Ms43Image) {
    for (const r of REGIONS) {
      for (let a = r.busStart; a <= r.busEnd; a += 0x1000) this.flashPage[a >> 12] = r.fileStart + (a - r.busStart);
    }
  }

  /** File offset for a flash-backed bus address, else -1. */
  flashOffset(addr: number): number {
    const base = this.flashPage[(addr & 0xffffff) >> 12]!;
    return base < 0 ? -1 : base + (addr & 0xfff);
  }

  /**
   * Advance virtual time. Peripheral ticks are batched (they integrate elapsed cycles), and
   * flushed before any register access so timer/ADC reads always see exact time.
   */
  advance(cycles: number): void {
    this.cycles += cycles;
    this.pending += cycles;
    if (this.pending >= Bus.BATCH) this.sync();
  }

  /** Deliver pending elapsed time to every ticker. */
  sync(): void {
    const n = this.pending;
    if (n === 0) return;
    this.pending = 0;
    for (const t of this.tickers) t.tick(n);
  }

  isFlash(addr: number): boolean {
    return this.flashOffset(addr) >= 0;
  }

  private log(a: Omit<UnmappedAccess, "pc">): void {
    const key = `${a.kind}:0x${a.addr.toString(16).toUpperCase().padStart(6, "0")}`;
    const n = this.unmappedCount.get(key);
    this.unmappedCount.set(key, (n ?? 0) + 1);
    if (n === undefined) this.unmapped.push({ ...a, pc: this.pc });
  }

  // ---- word-granular SFR access -------------------------------------------------
  private sfrRead(addr: number, arr: Uint16Array, base: number): number {
    this.sync();
    const w = addr & ~1;
    const hook = this.hooks.get(w);
    if (hook?.read) return hook.read() & 0xffff;
    if (w === 0xff1e) return 0xffff; // ONES
    if (w === 0xff1c) return 0; // ZEROS
    if (!CORE_SFR.has(w) && !this.knownSfr.has(w) && !hook) this.log({ kind: "read", addr: w, size: 2, region: "sfr" });
    return arr[(w - base) >> 1]!;
  }

  private sfrWrite(addr: number, arr: Uint16Array, base: number, v: number): void {
    this.sync();
    const w = addr & ~1;
    const hook = this.hooks.get(w);
    if (hook?.write) hook.write(v & 0xffff);
    else if (!CORE_SFR.has(w) && !this.knownSfr.has(w)) this.log({ kind: "write", addr: w, size: 2, region: "sfr", value: v & 0xffff });
    if (w === 0xff1e || w === 0xff1c) return; // ONES/ZEROS read-only
    arr[(w - base) >> 1] = v & 0xffff;
  }

  // ---- public accessors ---------------------------------------------------------
  read8(addr: number): number {
    addr &= 0xffffff;
    const f = this.flashOffset(addr);
    if (f >= 0) return this.image.data[f]!;
    if (addr >= IRAM_START && addr <= IRAM_END) return this.iram[addr - IRAM_START]!;
    if (addr >= XRAM_START && addr <= XRAM_END) return this.xram[addr - XRAM_START]!;
    if (addr >= ERAM_START && addr <= ERAM_END) return this.eram[addr - ERAM_START]!;
    if (addr >= SFR_START && addr <= 0xffff) {
      const w = this.sfrRead(addr, this.sfr, SFR_START);
      return addr & 1 ? w >> 8 : w & 0xff;
    }
    if (addr >= ESFR_START && addr <= 0xf1ff) {
      const w = this.sfrRead(addr, this.esfr, ESFR_START);
      return addr & 1 ? w >> 8 : w & 0xff;
    }
    const dev = this.extDevices.get(addr);
    if (dev?.read) { this.sync(); return dev.read() & 0xff; }
    const v = this.scratch.get(addr);
    this.log({ kind: "read", addr, size: 1, region: "unmapped" });
    return v ?? this.unmappedReadValue & 0xff;
  }

  read16(addr: number): number {
    addr &= 0xffffff;
    if (!(addr & 1)) {
      if (addr >= SFR_START && addr <= 0xffff) return this.sfrRead(addr, this.sfr, SFR_START);
      if (addr >= ESFR_START && addr <= 0xf1ff) return this.sfrRead(addr, this.esfr, ESFR_START);
    }
    return this.read8(addr) | (this.read8(addr + 1) << 8);
  }

  write8(addr: number, value: number): void {
    addr &= 0xffffff;
    value &= 0xff;
    if (this.flashOffset(addr) >= 0) {
      this.log({ kind: "write", addr, size: 1, region: "flash-write", value });
      return;
    }
    if (addr >= IRAM_START && addr <= IRAM_END) { this.iram[addr - IRAM_START] = value; return; }
    if (addr >= XRAM_START && addr <= XRAM_END) { this.xram[addr - XRAM_START] = value; return; }
    if (addr >= ERAM_START && addr <= ERAM_END) { this.eram[addr - ERAM_START] = value; return; }
    const sfrArr = addr >= SFR_START && addr <= 0xffff ? this.sfr : addr >= ESFR_START && addr <= 0xf1ff ? this.esfr : null;
    if (sfrArr) {
      const base = sfrArr === this.sfr ? SFR_START : ESFR_START;
      const cur = sfrArr[((addr & ~1) - base) >> 1]!;
      const w = addr & 1 ? (cur & 0xff) | (value << 8) : (cur & 0xff00) | value;
      this.sfrWrite(addr, sfrArr, base, w);
      return;
    }
    const dev = this.extDevices.get(addr);
    if (dev?.write) { this.sync(); dev.write(value); return; }
    this.log({ kind: "write", addr, size: 1, region: "unmapped", value });
    this.scratch.set(addr, value);
  }

  write16(addr: number, value: number): void {
    addr &= 0xffffff;
    if (!(addr & 1)) {
      if (addr >= SFR_START && addr <= 0xffff) { this.sfrWrite(addr, this.sfr, SFR_START, value); return; }
      if (addr >= ESFR_START && addr <= 0xf1ff) { this.sfrWrite(addr, this.esfr, ESFR_START, value); return; }
    }
    this.write8(addr, value & 0xff);
    this.write8(addr + 1, (value >> 8) & 0xff);
  }
}
