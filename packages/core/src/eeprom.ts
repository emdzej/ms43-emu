/**
 * Microwire (93Cxx-style) serial EEPROM, x16 organisation, 10-bit address.
 * Hypothesis from the firmware's command words (start bit + 2-bit opcode +
 * 10-bit address = 13 bits, e.g. 0x1800|addr = READ): see DESIGN.md section 11.
 * Chip select is driven by the host (port pin); the model is bit-serial.
 */
export class MicrowireEeprom {
  readonly words = new Uint16Array(1024).fill(0xffff);
  writeEnabled = false;
  private csActive = false;
  private state: "start" | "op" | "addr" | "dummy" | "rdata" | "wdata" = "start";
  private cnt = 0;
  private op = 0;
  private addr = 0;
  private bitIdx = 0;
  private data = 0;
  private wrAll = false;
  /** Called after each word write/erase (for persistence/tracing). */
  onWrite?: (addr: number, value: number) => void;

  load(bytes: Uint8Array): void {
    for (let i = 0; i < this.words.length && 2 * i + 1 < bytes.length; i++) {
      this.words[i] = (bytes[2 * i]! << 8) | bytes[2 * i + 1]!; // big-endian words (MSB first on the wire)
    }
  }

  setCs(active: boolean): void {
    if (active && !this.csActive) { this.state = "start"; }
    if (!active) this.state = "start";
    this.csActive = active;
  }

  /** Clock one bit: returns the DO level. */
  clockBit(din: number): number {
    if (!this.csActive) return 1;
    switch (this.state) {
      case "start":
        if (din) { this.state = "op"; this.cnt = 0; this.op = 0; }
        return 1;
      case "op":
        this.op = (this.op << 1) | din;
        if (++this.cnt === 2) { this.state = "addr"; this.cnt = 0; this.addr = 0; }
        return 1;
      case "addr":
        this.addr = (this.addr << 1) | din;
        if (++this.cnt === 10) this.execute();
        return 1;
      case "dummy":
        this.state = "rdata"; this.bitIdx = 0;
        return 0;
      case "rdata": {
        const bit = (this.words[this.addr]! >> (15 - this.bitIdx)) & 1;
        if (++this.bitIdx === 16) { this.bitIdx = 0; this.addr = (this.addr + 1) & 0x3ff; }
        return bit;
      }
      case "wdata":
        this.data = ((this.data << 1) | din) & 0xffff;
        if (++this.cnt === 16) {
          if (this.writeEnabled) {
            if (this.wrAll) this.words.fill(this.data);
            else { this.words[this.addr] = this.data; this.onWrite?.(this.addr, this.data); }
          }
          this.state = "start";
        }
        return 1;
    }
  }

  private execute(): void {
    this.cnt = 0;
    switch (this.op) {
      case 2: this.state = "dummy"; break; // READ
      case 1: this.state = "wdata"; this.data = 0; this.wrAll = false; break; // WRITE
      case 3: // ERASE
        if (this.writeEnabled) { this.words[this.addr] = 0xffff; this.onWrite?.(this.addr, 0xffff); }
        this.state = "start";
        break;
      default: { // 00: control, selected by the top two address bits
        const sub = this.addr >> 8;
        if (sub === 3) this.writeEnabled = true; // EWEN
        else if (sub === 0) this.writeEnabled = false; // EWDS
        else if (sub === 2) { if (this.writeEnabled) this.words.fill(0xffff); } // ERAL
        else if (sub === 1) { this.state = "wdata"; this.data = 0; this.wrAll = true; break; } // WRAL
        this.state = "start";
      }
    }
  }
}
