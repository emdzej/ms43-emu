import type { Machine } from "./machine.js";

/**
 * Stand-in for the external supervision module (the SPI master that interrogates the ECU).
 * Evidence (stock 430069): the firmware's job at 0x6B1D6 puts its SSC in slave mode (SSCCON.MS = 0,
 * P3.8/MRST driven) and arms PEC channels 2 and 3 for a 9-byte full-duplex frame: ECU transmit
 * buffer FC30..FC38, receive buffer FC27..FC2F. Frame = 8 bytes + XOR checksum; the ECU frame types
 * run 0x12 -> 0xCF -> 0xAD -> 0x3B. The module's real behaviour is NOT known; `respond` is the
 * pluggable policy and the default is a minimal "everything fine" guess.
 */
export type ModuleResponder = (ecuFrame: number[], history: number[][], peek: (addr: number) => number) => number[];

export const xor8 = (b: number[]) => b.slice(0, 8).reduce((a, x) => a ^ x, 0);

/** Type of an ECU frame. The slave-mode shift register makes the first byte stale (0xFF) in some frames. */
export const frameType = (ecu: number[]): number => ((ecu[0] ?? 0xff) === 0xff ? ecu[1] ?? 0x12 : ecu[0]!);

/**
 * Derived from the ECU's parser (0x060BF6-0x060EDA), see DESIGN.md "Injection gate":
 *  - the reply type must equal the type of the ECU frame sent in the SAME exchange (it is queued in
 *    FC30..FC38, so the module answers with that type);
 *  - type 0x12 needs byte 2 = 0x32; byte 1 is a question index (low 6 bits, < 0x28), bit 7 = "your last
 *    answer was wrong"; byte 3 is a rolling field that must differ between frames 29 and 30 of a block
 *    (non-zero also skips the strict "index = previous + 1" test);
 *  - every 8th exchange byte 2 must flip bits 1..5 compared with the value 8 exchanges earlier
 *    (ECU counters E020 / E01F);
 *  - the module must NOT send type 0x3B in normal operation: the 0x3B handler sets FD7E.13, which
 *    latches the cut flags. The ECU's own frames settle at 0x3B only after errors.
 * The real module verifies the ECU's answers (B2 38 xx); this stand-in accepts them.
 */
export function makeResponder(): ModuleResponder & { reset(): void } {
  let ads = 0;
  const fn: ModuleResponder & { reset(): void } = (pending, _h, peek) => {
    const type = pending.length ? frameType(pending) : 0x12;
    if (type === 0x12) ads = 0;
    const f = [type, 0x00, 0x32, 0, 0, 0, 0, 0, 0];
    if (type === 0xad) {
      ads++;
      // every 8th exchange byte 2 (FC29) must flip bits 1..5 against the value stored 8 exchanges ago (E01F)
      if (peek(0xe020) === 7) f[2] = (peek(0xe01f) & 0x3e) ^ 0x3e;
      f[3] = ads & 0xff || 1;
    }
    f[8] = xor8(f);
    return f;
  };
  fn.reset = () => { ads = 0; };
  return fn;
}

export class SupervisionModule {
  respond: ModuleResponder = makeResponder();
  /** Time between frames and between bytes within a frame (virtual µs). */
  framePeriodUs = 10_000;
  byteGapUs = 40;
  readonly history: number[][] = [];
  frames = 0;
  private nextFrameUs = 0;
  private cur: { reply: number[]; i: number; ecu: number[]; at: number } | null = null;
  onFrame?: (ecu: number[], reply: number[]) => void;

  constructor(private readonly m: Machine) {
    m.bus.tickers.push(this);
  }

  reset(): void { (this.respond as { reset?: () => void }).reset?.(); this.cur = null; this.nextFrameUs = 0; this.frames = 0; this.history.length = 0; }

  tick(): void {
    const now = this.m.micros();
    if (this.cur) {
      if (now < this.cur.at) return;
      const c = this.cur;
      if (!this.m.ssc.slaveMode()) { this.cur = null; return; }
      // The reply for this frame depends on what the ECU shifts out, which we only learn byte by
      // byte; the module answers from the previous ECU frame (full-duplex lag), like a real master.
      c.ecu.push(this.m.ssc.masterByte(c.reply[c.i]!));
      c.i++;
      c.at = now + this.byteGapUs;
      if (c.i === 9) {
        this.history.push(c.ecu);
        if (this.history.length > 64) this.history.shift();
        this.frames++;
        this.onFrame?.(c.ecu, c.reply);
        this.cur = null;
        // frames start on an exact period: the ECU task runs every 10 ms and counts a miss when no fresh frame arrived
      }
      return;
    }
    if (this.nextFrameUs !== 0 && now < this.nextFrameUs) return;
    if (!this.m.ssc.slaveMode()) return;
    this.nextFrameUs = this.nextFrameUs === 0 ? now + this.framePeriodUs : this.nextFrameUs + this.framePeriodUs;
    if (this.nextFrameUs < now) this.nextFrameUs = now + this.framePeriodUs; // fell behind (reset, paused)
    const pending = Array.from({ length: 9 }, (_, i) => this.m.bus.read8(0xfc30 + i));
    this.cur = { reply: this.respond(pending, this.history, (a) => this.m.bus.read8(a)), i: 0, ecu: [], at: now };
  }
}
