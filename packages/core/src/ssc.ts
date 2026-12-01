import type { Bus } from "./bus.js";
import { IR_BIT, type InterruptController } from "./interrupts.js";

/** Anything the SSC can shift bits to/from (SPI/Microwire slave). */
export interface SscSlave {
  /** Exchange one bit (MSB first). Returns the MISO level. */
  clockBit(mosi: number): number;
}

const SSCTB = 0xf0b0, SSCRB = 0xf0b2, SSCBR = 0xf0b4;
const SSCCON = 0xffb2;
const SSCTIC = 0xff72, SSCRIC = 0xff74, SSCEIC = 0xff76;

const BSY = 0x1000;
const EN = 0x8000;
const MS = 0x4000;
const HB = 0x0010; // heading bit: 1 = MSB first

/**
 * Synchronous serial channel, master mode only. Transfers complete after
 * 2*(BR+1) CPU clocks per bit; completion latches SSCRB, clears BSY and raises
 * the receive interrupt. Slave mode, error detection and clock phase/polarity
 * effects on the bit stream are not modelled.
 */
export class Ssc {
  private con = 0;
  private br = 0;
  private tb = 0;
  private rb = 0;
  private busyLeft = 0;
  private bits = 8;
  private txBits = 0;
  private slave: SscSlave | null = null;
  /** Called with (data, bits) for every completed transfer (tracing). */
  onTransfer?: (tx: number, rx: number, bits: number) => void;

  constructor(private readonly bus: Bus, private readonly irq: InterruptController) {
    bus.hooks.set(SSCCON, {
      read: () => (this.con & ~BSY) | (this.busyLeft > 0 ? BSY : 0),
      write: (v) => { this.con = v & ~BSY; },
    });
    bus.hooks.set(SSCBR, { read: () => this.br, write: (v) => { this.br = v; } });
    bus.hooks.set(SSCRB, { read: () => this.rb });
    bus.hooks.set(SSCTB, { read: () => this.tb, write: (v) => this.start(v) });
    bus.tickers.push(this);
  }

  reset(): void {
    this.con = 0; this.br = 0; this.tb = 0; this.rb = 0; this.busyLeft = 0;
  }

  attach(slave: SscSlave): void { this.slave = slave; }

  /** True while the SSC is enabled in slave mode (an external master clocks the transfers). */
  slaveMode(): boolean {
    return !!(this.con & EN) && !(this.con & MS);
  }

  /**
   * An external master clocks one byte (slave mode): the master's byte lands in SSCRB, the byte
   * currently in SSCTB shifts out to the master, and the transmit-buffer-empty and receive
   * interrupts are raised (these drive the firmware's PEC channels for the 9-byte frame).
   * @returns the byte the ECU shifts out (0xFF if nothing was loaded)
   */
  masterByte(b: number): number {
    const out = this.tb & 0xff;
    this.rb = b & 0xff;
    this.tb = 0xff;
    this.irq.raise(SSCRIC);
    this.irq.raise(SSCTIC);
    return out;
  }

  private start(v: number): void {
    this.tb = v & 0xffff;
    if (!(this.con & EN) || !(this.con & MS)) return; // slave mode: loaded now, shifted by the master
    this.bits = (this.con & 0xf) + 1;
    this.txBits = this.tb;
    this.busyLeft = Math.max(1, this.bits * 2 * (this.br + 1));
    this.irq.raise(SSCTIC); // transmit buffer moved to the shift register
  }

  tick(cycles: number): void {
    if (this.busyLeft <= 0) return;
    this.busyLeft -= cycles;
    if (this.busyLeft > 0) return;
    this.busyLeft = 0;
    let rx = 0;
    const msbFirst = !!(this.con & HB);
    for (let i = 0; i < this.bits; i++) {
      const idx = msbFirst ? this.bits - 1 - i : i;
      const miso = this.slave?.clockBit((this.txBits >> idx) & 1) ?? 1;
      rx = msbFirst ? (rx << 1) | miso : rx | (miso << i);
    }
    this.rb = rx & ((1 << this.bits) - 1);
    this.onTransfer?.(this.txBits, this.rb, this.bits);
    this.irq.raise(SSCRIC);
  }
}

export const SSC_IC = { SSCTIC, SSCRIC, SSCEIC };
void IR_BIT;
