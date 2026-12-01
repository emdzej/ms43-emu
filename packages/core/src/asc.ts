import type { Bus } from "./bus.js";
import type { InterruptController } from "./interrupts.js";
import type { SignalHub } from "./signals.js";

const S0TBUF = 0xfeb0, S0RBUF = 0xfeb2, S0BG = 0xfeb4;
const S0CON = 0xffb0;
const S0TIC = 0xff6c, S0RIC = 0xff6e, S0TBIC = 0xf19c;

// S0CON bits (C167): 2:0 S0M, 3 S0STP, 4 S0REN, 5 S0PEN, 6 S0FEN, 7 S0OEN,
// 8 S0PE, 9 S0FE, 10 S0OE, 11 S0ODD, 13 S0BRS, 14 S0LB, 15 S0R
const REN = 0x10;
const OE = 0x400;
const LB = 0x4000;
const RUN = 0x8000;

/**
 * Asynchronous serial channel 0 = the K-line / DS2 UART.
 *
 * Bytes the ECU transmits are published on the hub's `kline_tx` byte stream;
 * bytes written to `kline_rx` are delivered to S0RBUF one frame time apart.
 * Frame time = frameBits * 32 * (S0BG + 1) CPU clocks at 24 MHz, i.e. 16 * (S0BG + 1) of a 12 MHz
 * UART clock (S0BG=0x4D -> 9600 baud). [inferred] The extra divide-by-2 reconciles the UART with the
 * 24 MHz timer clock established from the crank-speed calibration. Parity
 * is neither generated nor checked; framing/parity errors are not modelled.
 */
export class Asc0 {
  private con = 0;
  private bg = 0;
  private rbuf = 0;
  private txLeft = 0;
  private txByte = 0;
  private readonly rxQueue: number[] = [];
  private rxLeft = 0;
  /** If true, the ECU also hears its own transmitted bytes (K-line transceiver echo). */
  echo = false;
  onTx?: (byte: number) => void;
  onRx?: (byte: number) => void;

  constructor(
    private readonly bus: Bus,
    private readonly irq: InterruptController,
    private readonly hub: SignalHub,
  ) {
    bus.hooks.set(S0CON, {
      read: () => this.con,
      write: (v) => { this.con = v & 0xffff; },
    });
    bus.hooks.set(S0BG, { read: () => this.bg, write: (v) => { this.bg = v & 0x1fff; } });
    bus.hooks.set(S0TBUF, { read: () => 0, write: (v) => this.transmit(v & 0xff) });
    bus.hooks.set(S0RBUF, { read: () => this.rbuf });
    bus.knownSfr.add(S0TBIC);
    hub.bind("kline_rx");
    hub.bind("kline_tx");
    hub.setByteSink("kline_rx", (d) => { for (const b of d) this.rxQueue.push(b); });
    bus.tickers.push(this);
  }

  reset(): void {
    this.con = 0; this.bg = 0; this.rbuf = 0; this.txLeft = 0; this.rxLeft = 0;
  }

  private frameCycles(): number {
    const mode = this.con & 7;
    const dataBits = mode === 1 ? 8 : mode === 3 ? 7 : mode === 4 || mode === 5 ? 9 : 8;
    const parity = mode === 3 || mode === 7 ? 1 : 0;
    const stop = this.con & 8 ? 2 : 1;
    return (1 + dataBits + parity + stop) * 32 * (this.bg + 1);
  }

  private transmit(b: number): void {
    if (!(this.con & RUN)) return;
    this.txByte = b;
    this.txLeft = this.frameCycles();
    this.irq.raise(S0TBIC); // buffer moved to the shift register
  }

  tick(cycles: number): void {
    if (this.txLeft > 0) {
      this.txLeft -= cycles;
      if (this.txLeft <= 0) {
        this.txLeft = 0;
        this.irq.raise(S0TIC);
        this.onTx?.(this.txByte);
        this.hub.emitBytes("kline_tx", Uint8Array.of(this.txByte));
        if (this.echo || this.con & LB) this.rxQueue.unshift(this.txByte);
      }
    }
    if (this.rxLeft > 0) {
      this.rxLeft -= cycles;
      if (this.rxLeft <= 0) { this.rxLeft = 0; this.deliver(); }
    } else if (this.rxQueue.length && this.txLeft === 0 && this.con & RUN && this.con & REN) {
      this.rxLeft = this.frameCycles();
    }
  }

  private pendingRx = -1;
  private deliver(): void {
    const b = this.rxQueue.shift();
    if (b === undefined) return;
    if (this.irq && (this.bus.sfr[(S0RIC - 0xfe00) >> 1]! & 0x80)) this.con |= OE; // previous byte not serviced
    this.rbuf = b;
    this.pendingRx = b;
    this.onRx?.(b);
    this.irq.raise(S0RIC);
  }
}
