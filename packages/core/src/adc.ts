import type { Bus } from "./bus.js";
import type { InterruptController } from "./interrupts.js";

const ADCON = 0xffa0, ADDAT = 0xfea0, ADDAT2 = 0xf0a0, ADCIC = 0xff98;

// ADCON (C167): 3:0 ADCH, 5:4 ADM, 6 ADCIE, 7 ADST, 8 ADBSY, 9 ADWR, 10 ADCRQ, 11 ADCIN
const ADST = 0x80;
const ADBSY = 0x100;

/** Volts at the ADC input for a hardware channel (0..15). */
export type ChannelSource = () => number;

export const ADC_VREF = 5.0;
export const voltsToRaw = (v: number) => Math.max(0, Math.min(1023, Math.round((v / ADC_VREF) * 1023)));

/**
 * 10-bit successive-approximation ADC. Modes: fixed channel single/continuous
 * and auto-scan single/continuous (scan runs ADCH down to channel 0).
 * Channel injection (ADCRQ/ADCIN, ADDAT2) is not modelled.
 * A conversion takes CONVERSION_CYCLES CPU clocks (not derived from ADCTC/ADSTC).
 */
export const CONVERSION_CYCLES = 300;

export class Adc {
  private con = 0;
  private dat = 0;
  private busyLeft = 0;
  private curCh = 0;
  private scanNext = -1;
  /** Hardware channel sources; unset channels read mid-scale. */
  readonly sources: (ChannelSource | undefined)[] = new Array(16).fill(undefined);
  onConversion?: (ch: number, raw: number) => void;

  constructor(private readonly bus: Bus, private readonly irq: InterruptController) {
    bus.hooks.set(ADCON, {
      read: () => (this.con & ~ADBSY & ~ADST) | (this.busyLeft > 0 ? ADBSY : 0),
      write: (v) => this.writeCon(v),
    });
    bus.hooks.set(ADDAT, { read: () => this.dat, write: (v) => { this.dat = v & 0xffff; } });
    bus.hooks.set(ADDAT2, { read: () => 0 });
    bus.knownSfr.add(ADCIC);
    bus.tickers.push(this);
  }

  reset(): void {
    this.con = 0; this.dat = 0; this.busyLeft = 0; this.scanNext = -1;
  }

  private rawFor(ch: number): number {
    const s = this.sources[ch];
    return s ? voltsToRaw(s()) : 512;
  }

  private writeCon(v: number): void {
    this.con = v & 0xffff;
    if (v & ADST) this.begin(v & 0xf);
  }

  private begin(ch: number): void {
    this.curCh = ch;
    this.busyLeft = CONVERSION_CYCLES;
    const mode = (this.con >> 4) & 3;
    this.scanNext = mode >= 2 && ch > 0 ? ch - 1 : -1;
  }

  tick(cycles: number): void {
    if (this.busyLeft <= 0) return;
    this.busyLeft -= cycles;
    if (this.busyLeft > 0) return;
    this.busyLeft = 0;
    const raw = this.rawFor(this.curCh);
    this.dat = (this.curCh << 12) | raw;
    this.onConversion?.(this.curCh, raw);
    this.irq.raise(ADCIC);
    const mode = (this.con >> 4) & 3;
    if (this.scanNext >= 0) this.begin(this.scanNext);
    else if (mode === 1) this.begin(this.con & 0xf); // fixed channel, continuous
    else if (mode === 3) this.begin(this.con & 0xf); // auto-scan continuous restarts at ADCH
  }
}
