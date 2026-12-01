import type { Bus } from "./bus.js";

/**
 * Basic timer model: CAPCOM1 T0/T1 and GPT1/GPT2 T2..T6 in plain timer mode.
 * Counts in virtual CPU clocks; overflow reloads (if configured) and sets the
 * interrupt-request flag (bit 7) of the timer's xxIC register. Interrupt
 * delivery, counter/gated/capture modes and external inputs are NOT modelled.
 *
 * Prescalers (C167 manual): CAPCOM T0/T1 and GPT1 T2-T4: fCPU/(8 << I);
 * GPT2 T5/T6: fCPU/(4 << I), I = bits 2:0 of the control field.
 */
export interface TimerTick {
  name: string;
  /** value before the tick, and the unwrapped value after (may exceed 0xFFFF on overflow). */
  from: number;
  to: number;
  overflowed: boolean;
}

interface Timer {
  name: string;
  valueAddr: number;
  relAddr?: number;
  icAddr: number;
  /** returns [prescaler base, I, run, timerMode, reloadOnOverflow] from CON */
  cfg(): { base: number; i: number; run: boolean; timerMode: boolean; reload: boolean; down?: boolean };
  cached?: ReturnType<Timer["cfg"]>;
  cachedVer: number;
  value: number;
  rel: number;
  acc: number;
}

const IR = 0x80;

export class Timers {
  private readonly con = new Map<number, number>();
  private conVersion = 1;
  private readonly timers: Timer[] = [];
  /** Observers (CAPCOM compare units) notified whenever a running timer advances. */
  readonly listeners: ((tk: TimerTick) => void)[] = [];

  constructor(private readonly bus: Bus) {
    const conAt = (a: number) => () => this.con.get(a) ?? 0;
    const mk = (
      name: string, valueAddr: number, icAddr: number, relAddr: number | undefined,
      cfg: Timer["cfg"],
    ): void => {
      const t: Timer = { name, valueAddr, icAddr, relAddr, cfg, cachedVer: 0, value: 0, rel: 0, acc: 0 };
      this.timers.push(t);
      bus.hooks.set(valueAddr, { read: () => t.value, write: (v) => { t.value = v; } });
      if (relAddr !== undefined) bus.hooks.set(relAddr, { read: () => t.rel, write: (v) => { t.rel = v; } });
    };
    const capcom = (shift: number): Timer["cfg"] => () => {
      const c = conAt(0xff50)() >> shift;
      return { base: 8, i: c & 7, timerMode: !(c & 8), run: !!(c & 0x40), reload: true };
    };
    mk("T0", 0xfe50, 0xff9c, 0xfe54, capcom(0));
    mk("T1", 0xfe52, 0xff9e, 0xfe56, capcom(8));
    bus.hooks.set(0xff50, { read: () => this.con.get(0xff50) ?? 0, write: (v) => { this.con.set(0xff50, v); this.conVersion++; } });

    const capcom2 = (shift: number): Timer["cfg"] => () => {
      const c = conAt(0xff20)() >> shift;
      return { base: 8, i: c & 7, timerMode: !(c & 8), run: !!(c & 0x40), reload: true };
    };
    mk("T7", 0xf050, 0xf17a, 0xf054, capcom2(0));
    mk("T8", 0xf052, 0xf17c, 0xf056, capcom2(8));
    bus.hooks.set(0xff20, { read: () => this.con.get(0xff20) ?? 0, write: (v) => { this.con.set(0xff20, v); this.conVersion++; } });

    const gpt = (valueAddr: number, conAddr: number, icAddr: number, name: string, base: number, relAddr?: number) => {
      mk(name, valueAddr, icAddr, relAddr, () => {
        const c = conAt(conAddr)();
        return { base, i: c & 7, timerMode: ((c >> 3) & 7) === 0, run: !!(c & 0x40), reload: false, down: !!(c & 0x80) };
      });
      bus.hooks.set(conAddr, { read: () => this.con.get(conAddr) ?? 0, write: (v) => { this.con.set(conAddr, v); this.conVersion++; } });
    };
    gpt(0xfe40, 0xff40, 0xff60, "T2", 8);
    gpt(0xfe42, 0xff42, 0xff62, "T3", 8);
    gpt(0xfe44, 0xff44, 0xff64, "T4", 8);
    gpt(0xfe46, 0xff46, 0xff66, "T5", 4);
    gpt(0xfe48, 0xff48, 0xff68, "T6", 4, 0xfe4a /* CAPREL, reload when T6SR */);
  }

  /**
   * Experiment switch: count external edges even when TxR is clear. Off: the firmware's T0/T7
   * set-up is explained by T6-overflow counting (see countT6Overflows) instead.
   */
  countWithoutRun = false;
  /**
   * [inferred] CAPCOM timers in counter mode with TxI = 000 are clocked by GPT2 T6 overflow/underflow.
   * The firmware starts T6 as an interpolated tooth clock after sync and counts it in T7 (and T0),
   * then schedules injection/ignition with compares on that count.
   */
  private countT6Overflows(): void {
    for (const name of ["T0", "T7"]) {
      const t = this.timers.find((x) => x.name === name)!;
      if (t.cachedVer !== this.conVersion) { t.cached = t.cfg(); t.cachedVer = this.conVersion; }
      const c = t.cached!;
      if (!c.run || c.timerMode || c.i !== 0) continue;
      const from = t.value;
      t.value += 1;
      const over = t.value > 0xffff;
      if (over) {
        t.value = c.reload ? t.rel : 0;
        const arr = t.icAddr >= 0xfe00 ? this.bus.sfr : this.bus.esfr;
        const ic = t.icAddr >= 0xfe00 ? (t.icAddr - 0xfe00) >> 1 : (t.icAddr - 0xf000) >> 1;
        arr[ic] = arr[ic]! | IR;
      }
      for (const l of this.listeners) l({ name, from, to: over ? 0x10000 + t.value : t.value, overflowed: over });
    }
  }

  private readonly extLevel = new Map<string, number>();
  /**
   * External input edge for a timer in counter mode (TxM=1): TxI selects which edges count
   * (001 rising, 010 falling, 011 both for CAPCOM timers). Counts like a timer overflow
   * (reload or wrap, interrupt request) so the firmware can use T0/T1/T7/T8 as tooth counters.
   */
  ext(name: string, level: number): void {
    const l = level ? 1 : 0;
    const prev = this.extLevel.get(name) ?? 0;
    if (l === prev) return;
    this.extLevel.set(name, l);
    this.bus.sync();
    const t = this.timers.find((x) => x.name === name);
    if (!t) return;
    if (t.cachedVer !== this.conVersion) { t.cached = t.cfg(); t.cachedVer = this.conVersion; }
    const c = t.cached!;
    if ((!c.run && !this.countWithoutRun) || c.timerMode) return;
    const sel = c.i & 3;
    if (!(sel === 3 || (sel === 1 && l) || (sel === 2 && !l))) return;
    t.value += 1;
    if (t.value > 0xffff) {
      t.value = c.reload ? t.rel : 0;
      const arr = t.icAddr >= 0xfe00 ? this.bus.sfr : this.bus.esfr;
      const ic = t.icAddr >= 0xfe00 ? (t.icAddr - 0xfe00) >> 1 : (t.icAddr - 0xf000) >> 1;
      arr[ic] = arr[ic]! | IR;
    }
  }

  private capinLevel = 0;
  /**
   * GPT2 capture: an edge on CAPIN (P3.2) latches T5 into CAPREL when T5CON.T5SC (bit 15) is set
   * and the edge matches T5CON.CI (bits 13:12: 01 rising, 10 falling, 11 both); the capture raises
   * the CAPREL interrupt (CRIC) and, if T5CON.T5CLR (bit 14) is set, clears T5.
   */
  capin(level: number): void {
    const l = level ? 1 : 0;
    if (l === this.capinLevel) return;
    this.capinLevel = l;
    this.bus.sync(); // bring T5 up to date before latching it
    const con = this.con.get(0xff46) ?? 0;
    if (!(con & 0x8000)) return;
    const ci = (con >> 12) & 3;
    if (!(ci === 3 || (ci === 1 && l) || (ci === 2 && !l))) return;
    const t5 = this.timers.find((x) => x.name === "T5")!;
    const t6 = this.timers.find((x) => x.name === "T6")!;
    t6.rel = t5.value; // CAPREL shares the T6 reload register
    if (con & 0x4000) t5.value = 0;
    const ic = (0xff6a - 0xfe00) >> 1;
    this.bus.sfr[ic] = this.bus.sfr[ic]! | IR;
  }

  /** Current counter value of a timer ("T0".."T8"). */
  value(name: string): number {
    const t = this.timers.find((x) => x.name === name);
    if (!t) throw new Error(`unknown timer ${name}`);
    return t.value;
  }

  reset(): void {
    this.con.clear(); this.conVersion++;
    for (const t of this.timers) { t.value = 0; t.rel = 0; t.acc = 0; }
  }

  tick(cycles: number): void {
    for (const t of this.timers) {
      if (t.cachedVer !== this.conVersion) { t.cached = t.cfg(); t.cachedVer = this.conVersion; }
      const c = t.cached!;
      if (!c.run || !c.timerMode) continue;
      const step = c.base << c.i;
      t.acc += cycles;
      if (t.acc < step) continue;
      const inc = Math.floor(t.acc / step);
      t.acc -= inc * step;
      const from = t.value;
      let v = c.down ? t.value - inc : t.value + inc;
      const to = v;
      const over = c.down ? v < 0 : v > 0xffff;
      if (over) {
        const reload = c.reload || (t.name === "T6" && !!((this.con.get(0xff48) ?? 0) & 0x8000));
        v = reload ? (t.rel + (v - 0x10000)) & 0xffff : c.down ? (v + 0x10000) & 0xffff : (v - 0x10000) & 0xffff;
        const arr = t.icAddr >= 0xfe00 ? this.bus.sfr : this.bus.esfr;
        const ic = t.icAddr >= 0xfe00 ? (t.icAddr - 0xfe00) >> 1 : (t.icAddr - 0xf000) >> 1;
        arr[ic] = arr[ic]! | IR;
      }
      t.value = v;
      for (const l of this.listeners) l({ name: t.name, from, to, overflowed: over });
      if (over && t.name === "T6") this.countT6Overflows();
    }
  }
}
