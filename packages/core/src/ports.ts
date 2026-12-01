import type { Bus } from "./bus.js";
import type { SignalHub } from "./signals.js";

/** Port register addresses: [data, direction, open-drain(ESFR)] */
const PORTS: Record<string, { p: number; dp: number; odp?: number; bits: number }> = {
  P2: { p: 0xffc0, dp: 0xffc2, odp: 0xf1c2, bits: 16 },
  P3: { p: 0xffc4, dp: 0xffc6, odp: 0xf1c6, bits: 16 },
  P4: { p: 0xffc8, dp: 0xffca, bits: 8 },
  P6: { p: 0xffcc, dp: 0xffce, odp: 0xf1ce, bits: 8 },
  P7: { p: 0xffd0, dp: 0xffd2, odp: 0xf1d2, bits: 8 },
  P8: { p: 0xffd4, dp: 0xffd6, odp: 0xf1d6, bits: 8 },
};

/**
 * Generic digital ports. Every output-direction pin whose level changes is
 * published on the hub as a raw signal `pin.<P>.<bit>` (digital, 0/1) with the
 * virtual timestamp, so injector/ignition/relay outputs are externally visible
 * before their semantic function is identified. Inputs read the latch unless a
 * pin source is registered.
 */
export class Ports {
  private readonly latch = new Map<string, number>();
  private readonly dir = new Map<string, number>();
  private readonly sources = new Map<string, () => number>();
  /** External levels driven onto input-direction pins (crank/cam sensors, switches). */
  private readonly inputLevel = new Map<string, number>();
  /** Fired for every output pin change: (port, bit, level, t µs). */
  onPin?: (port: string, bit: number, level: number, t: number) => void;

  constructor(private readonly bus: Bus, private readonly hub: SignalHub) {
    for (const [name, d] of Object.entries(PORTS)) {
      this.latch.set(name, 0); this.dir.set(name, 0);
      for (let b = 0; b < d.bits; b++) {
        hub.define({ id: `pin.${name}.${b}`, dir: "out", kind: "digital", initial: 0, min: 0, max: 1, desc: `Raw port pin ${name}.${b} (output direction only)`, bound: true });
      }
      bus.hooks.set(d.p, {
        read: () => this.readPins(name),
        write: (v) => this.setLatch(name, v),
      });
      bus.hooks.set(d.dp, { read: () => this.dir.get(name)!, write: (v) => this.setDir(name, v) });
      if (d.odp) bus.knownSfr.add(d.odp);
    }
  }

  reset(): void {
    for (const n of Object.keys(PORTS)) { this.latch.set(n, 0); this.dir.set(n, 0); }
  }

  /** Drive the external level of an input pin (visible when the pin is in input direction). */
  setInput(port: string, bit: number, level: number): void {
    this.inputLevel.set(`${port}.${bit}`, level ? 1 : 0);
  }

  /** Register an external input for a pin (read when the pin is an input). */
  setPinSource(port: string, bit: number, fn: () => number): void {
    this.sources.set(`${port}.${bit}`, fn);
  }

  private level(name: string, bit: number): number {
    return (this.latch.get(name)! >> bit) & 1;
  }

  private readPins(name: string): number {
    const d = PORTS[name]!;
    let v = 0;
    const dir = this.dir.get(name)!;
    for (let b = 0; b < d.bits; b++) {
      const out = (dir >> b) & 1;
      const src = this.sources.get(`${name}.${b}`);
      const ext = this.inputLevel.get(`${name}.${b}`);
      const bit = out ? this.level(name, b) : src ? src() & 1 : ext !== undefined ? ext : this.level(name, b);
      v |= bit << b;
    }
    return v;
  }

  private publish(name: string, bit: number): void {
    if ((this.dir.get(name)! >> bit) & 1) this.hub.emit(`pin.${name}.${bit}`, this.level(name, bit));
  }

  setLatch(name: string, v: number): void {
    const old = this.latch.get(name)!;
    this.latch.set(name, v & 0xffff);
    const diff = old ^ v;
    for (let b = 0; b < PORTS[name]!.bits; b++) if ((diff >> b) & 1) this.pinChanged(name, b);
  }

  private setDir(name: string, v: number): void {
    const old = this.dir.get(name)!;
    this.dir.set(name, v & 0xffff);
    const diff = old ^ v;
    for (let b = 0; b < PORTS[name]!.bits; b++) if ((diff >> b) & 1) this.publish(name, b);
  }

  /** Force a pin level from a peripheral (CAPCOM compare output). */
  drive(name: string, bit: number, level: number): void {
    const cur = this.latch.get(name)!;
    const nv = level ? cur | (1 << bit) : cur & ~(1 << bit);
    if (nv !== cur) { this.latch.set(name, nv); this.pinChanged(name, bit); }
  }

  toggle(name: string, bit: number): void {
    this.drive(name, bit, this.level(name, bit) ^ 1);
  }

  private pinChanged(name: string, bit: number): void {
    this.publish(name, bit);
    if ((this.dir.get(name)! >> bit) & 1) this.onPin?.(name, bit, this.level(name, bit), this.hub.now());
  }

  /** Current level of a pin latch (for tests/tracing). */
  pin(name: string, bit: number): number { return this.level(name, bit); }
}
