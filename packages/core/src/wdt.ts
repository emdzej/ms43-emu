import type { Bus } from "./bus.js";

const WDT = 0xfeae, WDTCON = 0xffae;
// WDTCON layout (C167): 15:8 WDTREL, 5 PONR, 4 LHWR, 3 SHWR, 2 SWR, 1 WDTR, 0 WDTIN
export const RESET_PON = 0x20, RESET_SWR = 0x04, RESET_WDT = 0x02;

/**
 * Watchdog: 16-bit up-counter clocked at fCPU/2 (WDTIN=0) or fCPU/128 (WDTIN=1). SRVWDT reloads it
 * with WDTREL<<8, DISWDT disables it until EINIT, overflow = hardware reset.
 */
export class Watchdog {
  private counter = 0;
  private rel = 0;
  private prescale128 = false;
  private acc = 0;
  private enabled = true;
  /** WDTCON reset-cause flags (bits 5:1), survive the watchdog reset itself. */
  resetFlags = RESET_PON;
  /** Set false to run without watchdog resets (debugging). */
  active = true;
  onReset?: () => void;

  constructor(private readonly bus: Bus) {
    bus.hooks.set(WDT, { read: () => this.counter });
    bus.hooks.set(WDTCON, {
      read: () => (this.rel << 8) | (this.resetFlags & 0x3e) | (this.prescale128 ? 1 : 0),
      write: (v) => {
        this.rel = (v >> 8) & 0xff;
        this.prescale128 = !!(v & 1);
      },
    });
    bus.tickers.push(this);
  }

  /** Called after a reset: counter restarts from WDTREL=0, watchdog enabled until DISWDT/EINIT. */
  restart(): void {
    this.counter = 0; this.rel = 0; this.prescale128 = false; this.acc = 0; this.enabled = true;
  }
  service(): void { this.counter = this.rel << 8; this.acc = 0; }
  disable(): void { this.enabled = false; }
  /** EINIT: end of initialisation; WDT can no longer be disabled. */
  endInit(): void { this.enabled = true; this.resetFlags = 0; }

  tick(cycles: number): void {
    if (!this.enabled || !this.active) return;
    this.acc += cycles;
    const div = this.prescale128 ? 128 : 2;
    const inc = Math.floor(this.acc / div);
    if (!inc) return;
    this.acc -= inc * div;
    this.counter += inc;
    if (this.counter > 0xffff) {
      this.counter = 0;
      this.resetFlags = RESET_WDT;
      this.onReset?.();
    }
  }
}
