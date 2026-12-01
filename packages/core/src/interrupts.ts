import type { Bus } from "./bus.js";

/**
 * C166/C167 interrupt sources: xxIC register address -> vector address (= trap
 * number * 4). Layout of xxIC: bit7 IR, bit6 IE, bits5:2 ILVL, bits1:0 GLVL.
 * Names/addresses follow the C167 user manual; CAN/XPERIPH sources (XP0IC..)
 * are added when the CAN module is modelled.
 */
export const IR_BIT = 0x80;
export const IE_BIT = 0x40;

export const IRQ_SOURCES: readonly { name: string; ic: number; vec: number }[] = [
  ...Array.from({ length: 16 }, (_, n) => ({
    name: `CC${n}`,
    // CC0-7: FF78..FF86; CC8-15: FF88..FF96 (contiguous word SFRs), vectors 0x40..0x7C
    ic: 0xff78 + 2 * n,
    vec: 0x40 + 4 * n,
  })),
  { name: "T0", ic: 0xff9c, vec: 0x80 },
  { name: "T1", ic: 0xff9e, vec: 0x84 },
  { name: "T2", ic: 0xff60, vec: 0x88 },
  { name: "T3", ic: 0xff62, vec: 0x8c },
  { name: "T4", ic: 0xff64, vec: 0x90 },
  { name: "T5", ic: 0xff66, vec: 0x94 },
  { name: "T6", ic: 0xff68, vec: 0x98 },
  { name: "CR", ic: 0xff6a, vec: 0x9c },
  { name: "ADC", ic: 0xff98, vec: 0xa0 },
  { name: "ADE", ic: 0xff9a, vec: 0xa4 },
  { name: "S0T", ic: 0xff6c, vec: 0xa8 },
  { name: "S0R", ic: 0xff6e, vec: 0xac },
  { name: "S0E", ic: 0xff70, vec: 0xb0 },
  { name: "SSCT", ic: 0xff72, vec: 0xb4 },
  { name: "SSCR", ic: 0xff74, vec: 0xb8 },
  { name: "SSCE", ic: 0xff76, vec: 0xbc },
  // CAPCOM2 sources (ESFR area); vectors verified against the firmware's own vector table
  ...Array.from({ length: 12 }, (_, k) => ({ name: `CC${16 + k}`, ic: 0xf160 + 2 * k, vec: 0xc0 + 4 * k })),
  { name: "CC28", ic: 0xf178, vec: 0xf0 },
  { name: "T7", ic: 0xf17a, vec: 0xf4 },
  { name: "T8", ic: 0xf17c, vec: 0xf8 },
  { name: "PWM", ic: 0xf17e, vec: 0xfc },
  { name: "CC29", ic: 0xf184, vec: 0x110 },
  { name: "CC30", ic: 0xf18c, vec: 0x114 },
  { name: "CC31", ic: 0xf194, vec: 0x118 },
  // Extended-peripheral nodes live in the ESFR area (software-triggerable)
  { name: "S0TB", ic: 0xf19c, vec: 0x11c },
  { name: "XP0", ic: 0xf186, vec: 0x100 },
  { name: "XP1", ic: 0xf18e, vec: 0x104 },
  { name: "XP2", ic: 0xf196, vec: 0x108 },
  { name: "XP3", ic: 0xf19e, vec: 0x10c },
];

const icArray = (bus: Bus, ic: number) => (ic >= 0xfe00 ? bus.sfr : bus.esfr);
const icIndex = (ic: number) => (ic >= 0xfe00 ? (ic - 0xfe00) >> 1 : (ic - 0xf000) >> 1);

export interface IrqRequest {
  name: string;
  ic: number;
  vec: number;
  ilvl: number;
  glvl: number;
}

export class InterruptController {
  constructor(private readonly bus: Bus) {
    for (const s of IRQ_SOURCES) bus.knownSfr.add(s.ic);
    for (let ch = 0; ch < 8; ch++) bus.knownSfr.add(PECC(ch));
  }

  private icValue(ic: number): number {
    return icArray(this.bus, ic)[icIndex(ic)]!;
  }

  raise(ic: number): void {
    const a = icArray(this.bus, ic), i = icIndex(ic);
    a[i] = a[i]! | IR_BIT;
  }

  clear(ic: number): void {
    const a = icArray(this.bus, ic), i = icIndex(ic);
    a[i] = a[i]! & ~IR_BIT;
  }

  /** Highest-priority pending enabled request (ILVL, then GLVL, then table order). */
  highest(): IrqRequest | null {
    let best: IrqRequest | null = null;
    let bestKey = -1;
    for (const s of IRQ_SOURCES) {
      const v = this.icValue(s.ic);
      if (!(v & IR_BIT) || !(v & IE_BIT)) continue;
      const ilvl = (v >> 2) & 15;
      if (ilvl === 0) continue; // level 0 never interrupts
      const key = (ilvl << 2) | (v & 3);
      if (key > bestKey) { bestKey = key; best = { name: s.name, ic: s.ic, vec: s.vec, ilvl, glvl: v & 3 }; }
    }
    return best;
  }
}

// ---- Peripheral Event Controller -------------------------------------------------
// PECCx at 0xFEC0+2x: 7:0 COUNT, 8 BWT (1 = byte), 10:9 INC (01 = DSTP+, 10 = SRCP+).
// SRCPx/DSTPx are 16-bit pointers in internal RAM at 0xFCE0+4x / 0xFCE2+4x, addressing segment 0.
// Observed in the firmware: S0T transmit uses PEC channel 1 (SRCP1=0xFCE4, DSTP1=0xFCE6,
// PECC1=0xFEC2, 0x500|COUNT) with the node at ILVL 14 / GLVL 1.
export const PECC = (ch: number) => 0xfec0 + 2 * ch;
export const SRCP = (ch: number) => 0xfce0 + 4 * ch;
export const DSTP = (ch: number) => 0xfce2 + 4 * ch;

/**
 * Channel serving a node, or -1 if the node cannot use the PEC. [inferred] Nodes with
 * ILVL 14/15 are PEC-capable; channel = (ILVL & 1) * 4 + GLVL. Only the ILVL 14 / GLVL 1
 * -> channel 1 case is confirmed by firmware use; the rest follows the C167 convention.
 */
export function pecChannel(req: IrqRequest): number {
  return req.ilvl >= 14 ? (req.ilvl & 1) * 4 + req.glvl : -1;
}

/** Serve one PEC transfer for `ch`. Returns false if COUNT is 0 (use a normal interrupt). */
export function servePec(bus: Bus, ch: number): boolean {
  const pa = PECC(ch);
  const ctl = bus.read16(pa);
  const count = ctl & 0xff;
  if (count === 0) return false;
  const byte = !!(ctl & 0x100);
  const inc = (ctl >> 9) & 3;
  const src = bus.read16(SRCP(ch));
  const dst = bus.read16(DSTP(ch));
  if (byte) bus.write8(dst, bus.read8(src));
  else bus.write16(dst, bus.read16(src));
  const step = byte ? 1 : 2;
  if (inc === 2) bus.write16(SRCP(ch), (src + step) & 0xffff);
  else if (inc === 1) bus.write16(DSTP(ch), (dst + step) & 0xffff);
  bus.write16(pa, (ctl & 0xff00) | (count === 0xff ? 0xff : count - 1));
  return true;
}
