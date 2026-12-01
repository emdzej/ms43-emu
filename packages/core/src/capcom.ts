import type { Bus } from "./bus.js";
import type { InterruptController } from "./interrupts.js";
import type { Ports } from "./ports.js";
import type { Timers, TimerTick } from "./timers.js";

// CAPCOM1: CC0-15 at FE80.., CCM0-3 at FF52..FF58, timers T0/T1
// CAPCOM2: CC16-31 at FE60.., CCM4-7 at FF22..FF28, timers T7/T8
const CC_ADDR = (n: number) => (n < 16 ? 0xfe80 + 2 * n : 0xfe60 + 2 * (n - 16));
const CCM_ADDR = (g: number) => (g < 4 ? 0xff52 + 2 * g : 0xff22 + 2 * (g - 4));
const CC_IC = (n: number) =>
  n < 16 ? 0xff78 + 2 * n : n < 28 ? 0xf160 + 2 * (n - 16) : [0xf178, 0xf184, 0xf18c, 0xf194][n - 28]!;

/** Output pin of a compare channel (CC0-15 -> P2.0-15, CC16-23 -> P8.0-7; others none known). */
function pinOf(n: number): [string, number] | null {
  if (n < 16) return ["P2", n];
  if (n < 24) return ["P8", n - 16];
  return null;
}

/**
 * CAPCOM compare units. Compare modes (CCM nibble: bit3 ACC timer select, 2:0 mode):
 *   100 mode 0  interrupt only          101 mode 1  toggle pin + interrupt
 *   110 mode 2  interrupt only (1/period)   111 mode 3  set pin, reset at timer overflow + interrupt
 * Capture modes (001-011) are driven by `capture()` for the crank/cam inputs.
 * Timer match is detected by interval: CCx in (old, new] on every timer tick, so
 * coarse ticks cannot skip a compare value.
 */
export class Capcom {
  private readonly cc = new Uint16Array(32);
  private readonly ccm = new Uint16Array(8);
  /** Called for every compare match (channel, virtual µs). */
  onCompare?: (ch: number, t: number) => void;

  constructor(
    private readonly bus: Bus,
    private readonly irq: InterruptController,
    private readonly ports: Ports,
    timers: Timers,
  ) {
    for (let n = 0; n < 32; n++) {
      bus.hooks.set(CC_ADDR(n), { read: () => this.cc[n]!, write: (v) => { this.cc[n] = v; } });
      bus.knownSfr.add(CC_IC(n));
    }
    for (let g = 0; g < 8; g++) {
      bus.hooks.set(CCM_ADDR(g), { read: () => this.ccm[g]!, write: (v) => { this.ccm[g] = v; } });
    }
    timers.listeners.push((tk) => this.onTimer(tk));
    this.timers = timers;
  }

  private readonly timers: Timers;
  private readonly level = new Uint8Array(32);
  /** Called for every capture event (channel, captured timer value). */
  onCapture?: (ch: number, value: number) => void;

  /**
   * Drive an edge-capturing input. The channel's CCM mode selects which edges latch
   * the associated timer into CCn and raise its interrupt (001 rising, 010 falling,
   * 011 both). Level changes while the channel is not in capture mode are ignored.
   */
  input(ch: number, level: number): void {
    const prev = this.level[ch]!;
    this.level[ch] = level ? 1 : 0;
    if (prev === this.level[ch]) return;
    const { mode, timer } = this.mode(ch);
    const rising = !!level;
    if (!((mode === 1 && rising) || (mode === 2 && !rising) || mode === 3)) return;
    const bank = ch < 16 ? 0 : 1;
    const tname = bank === 0 ? (timer === "hi" ? "T1" : "T0") : timer === "hi" ? "T8" : "T7";
    const v = this.timers.value(tname);
    this.cc[ch] = v;
    this.irq.raise(CC_IC(ch));
    this.onCapture?.(ch, v);
  }

  reset(): void { this.cc.fill(0); this.ccm.fill(0); this.level.fill(0); }

  private mode(n: number): { mode: number; timer: "hi" | "lo" } {
    const nib = (this.ccm[n >> 2]! >> ((n & 3) * 4)) & 15;
    return { mode: nib & 7, timer: nib & 8 ? "hi" : "lo" };
  }

  private onTimer(tk: TimerTick): void {
    const bank = tk.name === "T0" || tk.name === "T1" ? 0 : tk.name === "T7" || tk.name === "T8" ? 1 : -1;
    if (bank < 0) return;
    const isHi = tk.name === "T1" || tk.name === "T8";
    for (let n = bank * 16; n < bank * 16 + 16; n++) {
      const { mode, timer } = this.mode(n);
      if (mode < 4 || (timer === "hi") !== isHi) continue;
      const v = this.cc[n]!;
      const matched = tk.to <= 0xffff
        ? v > tk.from && v <= tk.to
        : v > tk.from || v <= (tk.to & 0xffff); // interval wrapped around 0xFFFF
      if (matched) this.match(n, mode);
      if (tk.overflowed && mode === 7) this.pinReset(n); // mode 3: reset at overflow
    }
  }

  private match(n: number, mode: number): void {
    const pin = pinOf(n);
    if (pin) {
      if (mode === 5) this.ports.toggle(pin[0], pin[1]);
      else if (mode === 7) this.ports.drive(pin[0], pin[1], 1);
    }
    this.irq.raise(CC_IC(n));
    this.onCompare?.(n, this.bus.cycles);
  }

  private pinReset(n: number): void {
    const pin = pinOf(n);
    if (pin) this.ports.drive(pin[0], pin[1], 0);
  }
}
