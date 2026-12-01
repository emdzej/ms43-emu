/**
 * C166/C167 instruction decoder.
 *
 * Written from the Infineon C166 family instruction set encoding (opcode map),
 * not derived from c166dis. c166dis is used only as an external reference in
 * the differential test (test/decode-diff.test.ts).
 *
 * decode() is a pure function of the instruction bytes; it never touches the
 * bus or CPU state. Segment prefixes (EXT*) and DPP resolution are the
 * interpreter's job.
 */

export type Operand =
  | { k: "rw"; n: number } // word GPR R0..R15
  | { k: "rb"; n: number } // byte GPR RL0,RH0,RL1,... (n = 0..15)
  | { k: "reg"; a: number; byte: boolean } // 8-bit "reg" field (SFR / GPR)
  | { k: "mem"; a: number } // 16-bit absolute address
  | { k: "imm"; v: number; hex?: true }
  | { k: "ind"; n: number; m: "" | "+" | "-" } // [Rn] [Rn+] [-Rn]
  | { k: "indoff"; n: number; off: number } // [Rn+#d16]
  | { k: "bit"; a: number; b: number } // 8-bit bitoff field + bit 0..15
  | { k: "code"; t: number } // resolved 24-bit target
  | { k: "cc"; c: number }
  | { k: "seg"; seg: number; off: number };

export interface Insn {
  pc: number;
  len: 2 | 4;
  mnem: string;
  ops: Operand[];
}

export const CC_NAMES = [
  "cc_UC", "cc_NET", "cc_Z", "cc_NZ", "cc_V", "cc_NV", "cc_N", "cc_NN",
  "cc_C", "cc_NC", "cc_SGT", "cc_SLE", "cc_SLT", "cc_SGE", "cc_UGT", "cc_ULE",
] as const;

const ARITH = ["ADD", "ADDC", "SUB", "SUBC", "CMP", "XOR", "AND", "OR"] as const;
const SHIFT: Record<number, string> = {
  0: "ROL", 1: "ROL", 2: "ROR", 3: "ROR", 4: "SHL", 5: "SHL", 6: "SHR", 7: "SHR",
  10: "ASHR", 11: "ASHR",
};
const BITOP2: Record<number, string> = {
  0x2: "BCMP", 0x3: "BMOVN", 0x4: "BMOV", 0x5: "BOR", 0x6: "BAND", 0x7: "BXOR",
};
const QUADS: Record<number, [number, string]> = {
  0x87: [0x78, "IDLE"], 0x97: [0x68, "PWRDN"], 0xa7: [0x58, "SRVWDT"],
  0xa5: [0x5a, "DISWDT"], 0xb5: [0x4a, "EINIT"], 0xb7: [0x48, "SRST"],
};

const rw = (n: number): Operand => ({ k: "rw", n });
const rb = (n: number): Operand => ({ k: "rb", n });
const reg = (a: number, byte: boolean): Operand => ({ k: "reg", a, byte });
const mem = (a: number): Operand => ({ k: "mem", a });
const imm = (v: number): Operand => ({ k: "imm", v });
const cc = (c: number): Operand => ({ k: "cc", c });
const sx8 = (v: number) => (v << 24) >> 24;

/**
 * Relative branch targets wrap within the current 64 KB code segment (IP is 16 bits).
 * Decode the instruction at `pc` (24-bit logical). `rd` returns the byte at a
 * logical address. Returns null for invalid/reserved encodings.
 */
export function decode(rd: (addr: number) => number, pc: number): Insn | null {
  const op = rd(pc);
  const b1 = rd(pc + 1);
  const hi = op >> 4;
  const lo = op & 15;
  const n = b1 >> 4; // high nibble of b1
  const m = b1 & 15; // low nibble of b1
  const w16 = () => rd(pc + 2) | (rd(pc + 3) << 8);
  const i2 = (mnem: string, ...ops: Operand[]): Insn => ({ pc, len: 2, mnem, ops });
  const i4 = (mnem: string, ...ops: Operand[]): Insn => ({ pc, len: 4, mnem, ops });
  const seg = pc & 0xff0000;

  // --- ADD/ADDC/SUB/SUBC/CMP/XOR/AND/OR (opcodes 00-79, low nibble 0-9) ---
  if (hi < 8 && lo <= 9) {
    if (hi === 4 && (lo === 4 || lo === 5)) return null; // CMP has no mem,reg form
    const byte = (lo & 1) === 1;
    const name = ARITH[hi]! + (byte ? "B" : "");
    const R = byte ? rb : rw;
    switch (lo >> 1) {
      case 0: return i2(name, R(n), R(m));
      case 1: return i4(name, reg(b1, byte), mem(w16()));
      case 2: return i4(name, mem(w16()), reg(b1, byte));
      case 3: return i4(name, reg(b1, byte), imm(byte ? rd(pc + 2) : w16()));
      default: {
        // Rw,#data3 | Rw,[Ri] | Rw,[Ri+]
        const x = m;
        const src: Operand =
          x < 8 ? imm(x) : { k: "ind", n: x & 3, m: x >= 12 ? "+" : "" };
        return i2(name, R(n), src);
      }
    }
  }

  switch (lo) {
    case 0x0:
      switch (hi) {
        case 8: return i2("CMPI1", rw(m), imm(n));
        case 9: return i2("CMPI2", rw(m), imm(n));
        case 10: return i2("CMPD1", rw(m), imm(n));
        case 11: return i2("CMPD2", rw(m), imm(n));
        case 12: return i2("MOVBZ", rw(m), rb(n));
        case 13: return i2("MOVBS", rw(m), rb(n));
        case 14: return i2("MOV", rw(m), imm(n));
        case 15: return i2("MOV", rw(n), rw(m));
      }
      return null;
    case 0x1:
      switch (hi) {
        case 8: return m === 0 ? i2("NEG", rw(n)) : null;
        case 9: return m === 0 ? i2("CPL", rw(n)) : null;
        case 10: return m === 0 ? i2("NEGB", rb(n)) : null;
        case 11: return m === 0 ? i2("CPLB", rb(n)) : null;
        case 13: {
          if (m !== 0) return null;
          const cnt = ((b1 >> 4) & 3) + 1;
          if (b1 & 0x80) return i2("EXTR", imm(cnt));
          return (b1 & 0x40) === 0 ? i2("ATOMIC", imm(cnt)) : null;
        }
        case 14: return i2("MOVB", rb(m), imm(n));
        case 15: return i2("MOVB", rb(n), rb(m));
      }
      return null;
    case 0x2:
      switch (hi) {
        case 8: return n === 15 ? i4("CMPI1", rw(m), mem(w16())) : null;
        case 9: return n === 15 ? i4("CMPI2", rw(m), mem(w16())) : null;
        case 10: return n === 15 ? i4("CMPD1", rw(m), mem(w16())) : null;
        case 11: return n === 15 ? i4("CMPD2", rw(m), mem(w16())) : null;
        case 12: return i4("MOVBZ", reg(b1, false), mem(w16()));
        case 13: return i4("MOVBS", reg(b1, false), mem(w16()));
        case 14: return i4("PCALL", reg(b1, false), { k: "code", t: seg | w16() });
        case 15: return i4("MOV", reg(b1, false), mem(w16()));
      }
      return null;
    case 0x3:
      return hi === 15 ? i4("MOVB", reg(b1, true), mem(w16())) : null;
    case 0x4:
      switch (hi) {
        case 8: return n === 0 ? i4("MOV", { k: "ind", n: m, m: "" }, mem(w16())) : null;
        case 9: return n === 0 ? i4("MOV", mem(w16()), { k: "ind", n: m, m: "" }) : null;
        case 10: return n === 0 ? i4("MOVB", { k: "ind", n: m, m: "" }, mem(w16())) : null;
        case 11: return n === 0 ? i4("MOVB", mem(w16()), { k: "ind", n: m, m: "" }) : null;
        case 12: return i4("MOV", { k: "indoff", n: m, off: w16() }, rw(n));
        case 13: return i4("MOV", rw(n), { k: "indoff", n: m, off: w16() });
        case 14: return i4("MOVB", { k: "indoff", n: m, off: w16() }, rb(n));
        case 15: return i4("MOVB", rb(n), { k: "indoff", n: m, off: w16() });
      }
      return null;
    case 0x5:
      switch (hi) {
        case 10: case 11: return quad(rd, pc, op);
        case 12: return i4("MOVBZ", mem(w16()), reg(b1, true));
        case 13: return i4("MOVBS", mem(w16()), reg(b1, true));
      }
      return null;
    case 0x6:
      switch (hi) {
        case 8: return n === 15 ? i4("CMPI1", rw(m), imm(w16())) : null;
        case 9: return n === 15 ? i4("CMPI2", rw(m), imm(w16())) : null;
        case 10: return n === 15 ? i4("CMPD1", rw(m), imm(w16())) : null;
        case 11: return n === 15 ? i4("CMPD2", rw(m), imm(w16())) : null;
        case 12: return i4("SCXT", reg(b1, false), imm(w16()));
        case 13: return i4("SCXT", reg(b1, false), mem(w16()));
        case 14: return i4("MOV", reg(b1, false), imm(w16()));
        case 15: return i4("MOV", mem(w16()), reg(b1, false));
      }
      return null;
    case 0x7:
      switch (hi) {
        case 8: case 9: case 10: case 11: return quad(rd, pc, op);
        case 13: return extLong(rd, pc, b1);
        case 14: return i4("MOVB", reg(b1, true), imm(rd(pc + 2)));
        case 15: return i4("MOVB", mem(w16()), reg(b1, true));
      }
      return null;
    case 0x8: case 0x9: {
      const byte = lo === 9;
      const R = byte ? rb : rw;
      const nm = byte ? "MOVB" : "MOV";
      const ind = (r: number, mode: "" | "+" | "-"): Operand => ({ k: "ind", n: r, m: mode });
      switch (hi) {
        case 8: return i2(nm, ind(m, "-"), R(n));
        case 9: return i2(nm, R(n), ind(m, "+"));
        case 10: return i2(nm, R(n), ind(m, ""));
        case 11: return i2(nm, ind(m, ""), R(n));
        case 12: return i2(nm, ind(n, ""), ind(m, ""));
        case 13: return i2(nm, ind(n, "+"), ind(m, ""));
        case 14: return i2(nm, ind(n, ""), ind(m, "+"));
      }
      return null;
    }
    case 0xa: {
      const bitop = (mnem: string) =>
        i4(mnem, { k: "bit", a: rd(pc + 2), b: rd(pc + 3) & 15 }, { k: "bit", a: b1, b: rd(pc + 3) >> 4 });
      const bitjump = (mnem: string) =>
        (rd(pc + 3) & 15) === 0
          ? i4(mnem, { k: "bit", a: b1, b: rd(pc + 3) >> 4 }, { k: "code", t: seg | ((pc + 4 + sx8(rd(pc + 2)) * 2) & 0xffff) })
          : null;
      switch (hi) {
        case 0: return i4("BFLDL", { k: "bit", a: b1, b: 0 }, imm(rd(pc + 2)), imm(rd(pc + 3)));
        // BFLDH has data in byte 2 and mask in byte 3 (opposite of BFLDL)
        case 1: return i4("BFLDH", { k: "bit", a: b1, b: 0 }, imm(rd(pc + 3)), imm(rd(pc + 2)));
        case 2: case 3: case 4: case 5: case 6: case 7: return bitop(BITOP2[hi]!);
        case 8: return bitjump("JB");
        case 9: return bitjump("JNB");
        case 10: return bitjump("JBC");
        case 11: return bitjump("JNBS");
        case 12: return m === 0 ? i4("CALLA", cc(n), { k: "code", t: seg | w16() }) : null;
        case 13: return i4("CALLS", { k: "seg", seg: b1, off: w16() });
        case 14: return m === 0 ? i4("JMPA", cc(n), { k: "code", t: seg | w16() }) : null;
        case 15: return i4("JMPS", { k: "seg", seg: b1, off: w16() });
      }
      return null;
    }
    case 0xb:
      switch (hi) {
        case 0: return i2("MUL", rw(n), rw(m));
        case 1: return i2("MULU", rw(n), rw(m));
        case 2: return i2("PRIOR", rw(n), rw(m));
        case 4: return n === m ? i2("DIV", rw(n)) : null;
        case 5: return n === m ? i2("DIVU", rw(n)) : null;
        case 6: return n === m ? i2("DIVL", rw(n)) : null;
        case 7: return n === m ? i2("DIVLU", rw(n)) : null;
        case 9: return (b1 & 1) === 0 ? i2("TRAP", imm(b1 >> 1)) : null;
        case 10: return i2("CALLI", cc(n), { k: "ind", n: m, m: "" });
        case 11: return i2("CALLR", { k: "code", t: seg | ((pc + 2 + sx8(b1) * 2) & 0xffff) });
        case 12: return b1 === 0 ? i2("RET") : null;
        case 13: return b1 === 0 ? i2("RETS") : null;
        case 14: return i2("RETP", reg(b1, false));
        case 15: return b1 === 0x88 ? i2("RETI") : null;
      }
      return null;
    case 0xc:
      if (hi in SHIFT) {
        const name = SHIFT[hi]!;
        return hi & 1 ? i2(name, rw(m), imm(n)) : i2(name, rw(n), rw(m));
      }
      switch (hi) {
        case 9: return i2("JMPI", cc(n), { k: "ind", n: m, m: "" });
        case 12: return b1 === 0 ? i2("NOP") : null;
        case 13: return extReg(pc, b1);
        case 14: return i2("PUSH", reg(b1, false));
        case 15: return i2("POP", reg(b1, false));
      }
      return null;
    case 0xd:
      return i2("JMPR", cc(hi), { k: "code", t: seg | ((pc + 2 + sx8(b1) * 2) & 0xffff) });
    case 0xe:
      return i2("BCLR", { k: "bit", a: b1, b: hi });
    case 0xf:
      return i2("BSET", { k: "bit", a: b1, b: hi });
  }
  return null;
}

function quad(rd: (a: number) => number, pc: number, op: number): Insn | null {
  const q = QUADS[op];
  if (!q) return null;
  return rd(pc + 1) === q[0] && rd(pc + 2) === op && rd(pc + 3) === (~q[0] & 0xff)
    ? { pc, len: 4, mnem: q[1], ops: [] }
    : null;
}

// EXTP/EXTS family with register operand (opcode DC)
function extReg(pc: number, b1: number): Insn {
  const kind = ["EXTS", "EXTP", "EXTSR", "EXTPR"][b1 >> 6]!;
  return { pc, len: 2, mnem: kind, ops: [rw(b1 & 15), imm(((b1 >> 4) & 3) + 1)] };
}

// EXTP/EXTS family with immediate operand (opcode D7)
function extLong(rd: (a: number) => number, pc: number, b1: number): Insn | null {
  if ((b1 & 15) !== 0) return null;
  const kind = ["EXTS", "EXTP", "EXTSR", "EXTPR"][b1 >> 6]!;
  const lo = rd(pc + 2);
  const hi = rd(pc + 3);
  const isPage = (b1 & 0x40) !== 0;
  if (hi & (isPage ? 0xfc : 0xff)) return null; // upper bits must be zero
  const arg = isPage ? lo | ((hi & 3) << 8) : lo; // EXTP*: 10-bit page, EXTS*: 8-bit segment
  return { pc, len: 4, mnem: kind, ops: [{ k: "imm", v: arg, hex: true }, imm(((b1 >> 4) & 3) + 1)] };
}

// ---------------------------------------------------------------------------
// Text formatting (for tracing and the differential test)
// ---------------------------------------------------------------------------

export function byteRegName(n: number): string {
  return n & 1 ? `RH${n >> 1}` : `RL${n >> 1}`;
}

/** Address a bitoff field refers to (RAM 0xFD00.., SFR 0xFF00.., GPR otherwise). */
export function bitoffAddr(a: number): number | { gpr: number } {
  if (a >= 0xf0) return { gpr: a & 15 };
  return a < 0x80 ? 0xfd00 + a * 2 : 0xff00 + (a & 0x7f) * 2;
}

const hex = (v: number, w = 0) => "0x" + v.toString(16).toUpperCase().padStart(w, "0");

export function formatOperand(o: Operand): string {
  switch (o.k) {
    case "rw": return `R${o.n}`;
    case "rb": return byteRegName(o.n);
    case "reg":
      if (o.a >= 0xf0) return o.byte ? byteRegName(o.a & 15) : `R${o.a & 15}`;
      return hex(0xfe00 + o.a * 2, 4); // SFR short address (ESFR if EXTR active)
    case "mem": return hex(o.a, 4);
    case "imm": return `#${o.v < 10 && !o.hex ? o.v : hex(o.v)}`;
    case "ind": return o.m === "-" ? `[-R${o.n}]` : `[R${o.n}${o.m}]`;
    case "indoff": return `[R${o.n}+#${hex(o.off)}]`;
    case "bit": {
      const a = bitoffAddr(o.a);
      return typeof a === "number" ? `${hex(a, 4)}.${o.b}` : `R${a.gpr}.${o.b}`;
    }
    case "code": return hex(o.t, 6);
    case "cc": return CC_NAMES[o.c]!;
    case "seg": return `${hex(o.seg, 2)}:${hex(o.off, 4)}`;
  }
}

export function formatInsn(i: Insn): string {
  return `${i.mnem}${i.ops.length ? " " + i.ops.map(formatOperand).join(", ") : ""}`;
}
