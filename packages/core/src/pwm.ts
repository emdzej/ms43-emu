import type { Bus } from "./bus.js";
import type { InterruptController } from "./interrupts.js";
import type { SignalHub } from "./signals.js";

// C167 PWM module: four 16-bit up-counters PTx (ESFR F030..F036) with period PPx (F038..F03E,
// reloaded at the period wrap) and compare PWx (SFR FE30..FE36). PWMCON0 (FF30): 3:0 PTR (run),
// 7:4 PTI (timer-period interrupt enable), 11:8 PIE (compare interrupt enable), 15:12 PIR (request
// flags, cleared by software). PWMCON1 (FF32): 3:0 PEN, 6 PS0, 7 PS1 (clock fCPU/64 instead of fCPU).
// One interrupt node PWMIC (F17E, vector 0xFC) serves all channels. [inferred from the C167 manual
// and the firmware's own use: PWM2 (PP2=0xEA5F, PIE2) is the 2.5 ms tick that posts the 5 ms event
// task (ECU 0xD8B00 -> 0x99102 -> start-phase state machine)]
export const PWMIC = 0xf17e;
const PT = (n: number) => 0xf030 + 2 * n, PP = (n: number) => 0xf038 + 2 * n, PW = (n: number) => 0xfe30 + 2 * n;
const PWMCON0 = 0xff30, PWMCON1 = 0xff32;

export class Pwm {
  private readonly pt = [0, 0, 0, 0];
  private readonly pp = [0, 0, 0, 0];
  private readonly ppShadow = [0, 0, 0, 0];
  private readonly pw = [0, 0, 0, 0];
  private readonly acc = [0, 0, 0, 0];
  private con0 = 0;
  private con1 = 0;

  constructor(private readonly bus: Bus, private readonly irq: InterruptController, private readonly hub?: SignalHub) {
    for (let n = 0; n < 4; n++) {
      bus.hooks.set(PT(n), { read: () => this.pt[n]!, write: (v) => { this.pt[n] = v; } });
      bus.hooks.set(PP(n), { read: () => this.ppShadow[n]!, write: (v) => { this.ppShadow[n] = v; if (!(this.con0 & (1 << n))) this.pp[n] = v; this.publish(n); } });
      bus.hooks.set(PW(n), { read: () => this.pw[n]!, write: (v) => { this.pw[n] = v; this.publish(n); } });
      bus.knownSfr.add(PT(n)); bus.knownSfr.add(PP(n)); bus.knownSfr.add(PW(n));
    }
    bus.hooks.set(PWMCON0, { read: () => this.con0, write: (v) => { this.con0 = v & 0xffff; this.publishAll(); } });
    bus.hooks.set(PWMCON1, { read: () => this.con1, write: (v) => { this.con1 = v & 0xffff; this.publishAll(); } });
    bus.knownSfr.add(PWMCON0); bus.knownSfr.add(PWMCON1);
    for (const id of ["pwm_0", "pwm_1", "pwm_2", "pwm_3", "idle_valve"]) hub?.bind(id);
    bus.tickers.push(this);
  }

  /**
   * Duty cycle of channel n as hub output `pwm_n` (pin P7.n): PW/(PP+1) while the channel runs and is
   * enabled. The firmware's idle-speed controller moves channel 3 (11 % at 800 rpm warm, 7 % at
   * 1400 rpm, 32 % while cranking), so it is also published as `idle_valve` [inferred]; channels 0
   * and 1 sit at a fixed 12 % [function unknown].
   */
  private publish(n: number): void {
    if (!this.hub) return;
    const on = (this.con0 & (1 << n)) && (this.con1 & (1 << n));
    const duty = on ? Math.min(100, (this.pw[n]! / (this.ppShadow[n]! + 1)) * 100) : 0;
    const v = Math.round(duty * 10) / 10;
    this.hub.emit(`pwm_${n}`, v);
    if (n === 3) this.hub.emit("idle_valve", v);
  }
  private publishAll(): void { for (let n = 0; n < 4; n++) this.publish(n); }

  reset(): void {
    this.pt.fill(0); this.pp.fill(0); this.ppShadow.fill(0); this.pw.fill(0); this.acc.fill(0);
    this.con0 = 0; this.con1 = 0;
    this.publishAll();
  }

  private request(n: number): void {
    this.con0 |= 0x1000 << n;
    this.irq.raise(PWMIC);
  }

  tick(cycles: number): void {
    for (let n = 0; n < 4; n++) {
      if (!(this.con0 & (1 << n))) continue;
      const div = this.con1 & (n & 1 ? 0x80 : 0x40) ? 64 : 1;
      let steps = cycles;
      if (div > 1) { this.acc[n]! += cycles; steps = Math.floor(this.acc[n]! / div); this.acc[n]! -= steps * div; }
      while (steps > 0) {
        const pp = this.pp[n]!, pw = this.pw[n]!, pt = this.pt[n]!;
        let d = Math.max(1, pp - pt);
        if (pw > pt && pw - pt < d) d = pw - pt;
        if (steps < d) { this.pt[n] = pt + steps; break; }
        steps -= d;
        const now = pt + d;
        this.pt[n] = now;
        if (now === pw && pw !== 0 && (this.con0 & (0x100 << n))) this.request(n);
        if (now >= pp) {
          this.pt[n] = 0;
          this.pp[n] = this.ppShadow[n]!;
          if (this.con0 & (0x10 << n)) this.request(n);
          if (this.pw[n] === 0 && (this.con0 & (0x100 << n))) this.request(n);
        }
      }
    }
  }
}
