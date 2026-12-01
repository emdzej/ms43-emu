import { Bus } from "./bus.js";
import { decode, type Insn, type Operand } from "./decode.js";
import { pecChannel, servePec, type InterruptController } from "./interrupts.js";

// SFR word index (address - 0xFE00) / 2
const X_DPP0 = 0x00; // DPP0..3 = 0..3
const X_CSP = 0x04;
const X_MDH = 0x06;
const X_MDL = 0x07;
const X_CP = 0x08;
const X_SP = 0x09;
const X_STKOV = 0x0a;
const X_STKUN = 0x0b;
const X_MDC = 0x87;
const X_PSW = 0x88;
const X_SYSCON = 0x89;

// PSW bits
export const F_N = 0x01;
export const F_C = 0x02;
export const F_V = 0x04;
export const F_Z = 0x08;
export const F_E = 0x10;
export const PSW_IEN = 0x0800;
const FLAGS_MASK = 0x1f;

// Trap numbers (vector address = number * 4)
export const TRAP_NMI = 0x02;
export const TRAP_STKOF = 0x04;
export const TRAP_STKUF = 0x06;
export const TRAP_UNDOPC = 0x0a;

/**
 * Rough CPU clocks per instruction: one state per fetched byte pair (2 for a 2-byte,
 * 4 for a 4-byte instruction). No wait-state or pipeline model yet; scale with
 * `Cpu.cycleScale`. Mul/div use their documented extra states approximately.
 */
const CYCLES_PER_INSN = 2;

type ExtMode = "none" | "page" | "seg";

/**
 * C166/C167 interpreter.
 *
 * Register file, PSW, SP, CP, DPPs and MD live in the SFR array on the Bus, so
 * the firmware sees one coherent register state.
 *
 * Not modelled yet: interrupts/PEC, IDLE/power-down wake-up, misaligned-access
 * traps, MULIP/MDC details, ROM-mapping SYSCON bits. Condition-flag details marked
 * "approx" below follow my reading of the instruction manual and have no
 * independent reference to diff against.
 */
export class Cpu {
  ip = 0;
  halted: null | "idle" | "powerdown" = null;
  /** Multiplies every instruction cost (wait-state / clock tuning knob). */
  cycleScale = 1;
  /** Instructions retired since reset. */
  steps = 0;

  // prefix state
  private extMode: ExtMode = "none";
  private extVal = 0;
  private extCount = 0;
  private extrCount = 0;
  private atomicCount = 0;

  private readonly cache = new Array<Insn | null | undefined>(0x80000);
  /** Optional per-instruction trace hook. */
  onStep?: (insn: Insn, cpu: Cpu) => void;
  /** Optional interrupt controller; without it no interrupts are taken. */
  irq?: InterruptController;
  /** Called when SRST executes. */
  onSoftReset?: () => void;
  /** Called for watchdog-related instructions. */
  onWdt?: (op: "SRVWDT" | "DISWDT" | "EINIT") => void;

  constructor(readonly bus: Bus) {}

  // ---- register access -------------------------------------------------------
  private get sfr(): Uint16Array { return this.bus.sfr; }
  get csp(): number { return this.sfr[X_CSP]! & 0xff; }
  set csp(v: number) { this.sfr[X_CSP] = v & 0xff; }
  get pc(): number { return (this.csp << 16) | this.ip; }
  get psw(): number { return this.sfr[X_PSW]!; }
  set psw(v: number) { this.sfr[X_PSW] = v & 0xffff; }
  get sp(): number { return this.sfr[X_SP]!; }
  set sp(v: number) { this.sfr[X_SP] = v & 0xffff; }
  get cp(): number { return this.sfr[X_CP]!; }
  dpp(i: number): number { return this.sfr[X_DPP0 + i]!; }

  /** Word GPR value. */
  gpr(n: number): number { return this.bus.read16((this.cp + 2 * n) & 0xffff); }
  setGpr(n: number, v: number): void { this.bus.write16((this.cp + 2 * n) & 0xffff, v); }

  reset(): void {
    this.sfr.fill(0);
    this.bus.esfr.fill(0);
    this.sfr[X_DPP0] = 0; this.sfr[X_DPP0 + 1] = 1; this.sfr[X_DPP0 + 2] = 2; this.sfr[X_DPP0 + 3] = 3;
    this.sfr[X_CP] = 0xfc00;
    this.sfr[X_SP] = 0xfc00;
    this.sfr[X_STKOV] = 0xfa00;
    this.sfr[X_STKUN] = 0xfc00;
    this.ip = 0;
    this.halted = null;
    this.extMode = "none"; this.extCount = 0; this.extrCount = 0; this.atomicCount = 0;
    this.steps = 0;
    this.bus.pc = 0;
  }

  // ---- flags -----------------------------------------------------------------
  private setFlags(e: boolean, z: boolean, v: boolean, c: boolean, n: boolean): void {
    this.psw = (this.psw & ~FLAGS_MASK) | (e ? F_E : 0) | (z ? F_Z : 0) | (v ? F_V : 0) | (c ? F_C : 0) | (n ? F_N : 0);
  }
  private flag(f: number): boolean { return (this.psw & f) !== 0; }

  private cond(c: number): boolean {
    const p = this.psw;
    const z = !!(p & F_Z), n = !!(p & F_N), v = !!(p & F_V), cy = !!(p & F_C), e = !!(p & F_E);
    switch (c) {
      case 0: return true; // UC
      case 1: return !z && !e; // NET
      case 2: return z;
      case 3: return !z;
      case 4: return v;
      case 5: return !v;
      case 6: return n;
      case 7: return !n;
      case 8: return cy;
      case 9: return !cy;
      case 10: return !(z || n !== v); // SGT
      case 11: return z || n !== v; // SLE
      case 12: return n !== v; // SLT
      case 13: return n === v; // SGE
      case 14: return !(z || cy); // UGT
      default: return z || cy; // ULE
    }
  }

  // ---- address generation ------------------------------------------------------
  /** 16-bit data address -> 24-bit physical (DPP, or EXTP/EXTS override). */
  private dphys(a: number): number {
    a &= 0xffff;
    if (this.extCount > 0) {
      if (this.extMode === "page") return ((this.extVal & 0x3ff) << 14) | (a & 0x3fff);
      if (this.extMode === "seg") return ((this.extVal & 0xff) << 16) | a;
    }
    return ((this.sfr[X_DPP0 + (a >> 14)]! & 0x3ff) << 14) | (a & 0x3fff);
  }

  private regAddr(a: number, byte: boolean): number {
    if (a >= 0xf0) return (this.cp + (byte ? a & 15 : 2 * (a & 15))) & 0xffff;
    return (this.extrCount > 0 ? 0xf000 : 0xfe00) + 2 * a;
  }

  private bitAddr(a: number): number {
    if (a >= 0xf0) return (this.cp + 2 * (a & 15)) & 0xffff;
    if (a < 0x80) return 0xfd00 + 2 * a;
    return (this.extrCount > 0 ? 0xf100 : 0xff00) + 2 * (a & 0x7f);
  }

  // ---- operand access ------------------------------------------------------------
  private rd(o: Operand, byte: boolean): number {
    const bus = this.bus;
    switch (o.k) {
      case "rw": return this.gpr(o.n);
      case "rb": return bus.read8((this.cp + o.n) & 0xffff);
      case "reg": {
        const a = this.regAddr(o.a, o.byte);
        return o.byte ? bus.read8(a) : bus.read16(a);
      }
      case "mem": {
        const p = this.dphys(o.a);
        return byte ? bus.read8(p) : bus.read16(p);
      }
      case "imm": return byte ? o.v & 0xff : o.v & 0xffff;
      case "ind": {
        const size = byte ? 1 : 2;
        let a = this.gpr(o.n);
        if (o.m === "-") { a = (a - size) & 0xffff; this.setGpr(o.n, a); }
        const p = this.dphys(a);
        const v = byte ? bus.read8(p) : bus.read16(p);
        if (o.m === "+") this.setGpr(o.n, (a + size) & 0xffff);
        return v;
      }
      case "indoff": {
        const p = this.dphys(this.gpr(o.n) + o.off);
        return byte ? bus.read8(p) : bus.read16(p);
      }
      default: throw new Error(`rd: bad operand ${o.k}`);
    }
  }

  private wr(o: Operand, byte: boolean, v: number): void {
    const bus = this.bus;
    switch (o.k) {
      case "rw": this.setGpr(o.n, v); return;
      case "rb": bus.write8((this.cp + o.n) & 0xffff, v); return;
      case "reg": {
        const a = this.regAddr(o.a, o.byte);
        if (o.byte) bus.write8(a, v); else bus.write16(a, v);
        return;
      }
      case "mem": {
        const p = this.dphys(o.a);
        if (byte) bus.write8(p, v); else bus.write16(p, v);
        return;
      }
      case "ind": {
        const size = byte ? 1 : 2;
        let a = this.gpr(o.n);
        if (o.m === "-") { a = (a - size) & 0xffff; this.setGpr(o.n, a); }
        const p = this.dphys(a);
        if (byte) bus.write8(p, v); else bus.write16(p, v);
        if (o.m === "+") this.setGpr(o.n, (a + size) & 0xffff);
        return;
      }
      case "indoff": {
        const p = this.dphys(this.gpr(o.n) + o.off);
        if (byte) bus.write8(p, v); else bus.write16(p, v);
        return;
      }
      default: throw new Error(`wr: bad operand ${o.k}`);
    }
  }

  // ---- stack ---------------------------------------------------------------------
  private push(v: number): void {
    const sp = (this.sp - 2) & 0xffff;
    this.sp = sp;
    this.bus.write16(sp, v);
    if (sp < this.sfr[X_STKOV]!) this.trap(TRAP_STKOF);
  }
  private pop(): number {
    const sp = this.sp;
    const v = this.bus.read16(sp);
    this.sp = (sp + 2) & 0xffff;
    if (this.sp > this.sfr[X_STKUN]!) this.trap(TRAP_STKUF);
    return v;
  }

  /** Enter a trap/interrupt vector: push PSW, CSP, IP and jump to number*4 in segment 0. */
  trap(n: number, hardware = true): void {
    // raw pushes: a stack-fault trap must not fault again
    for (const v of [this.psw, this.csp, this.ip]) {
      this.sp = (this.sp - 2) & 0xffff;
      this.bus.write16(this.sp, v);
    }
    if (hardware) this.psw = (this.psw & ~PSW_IEN & ~0xf000) | 0xf000; // IEN=0, ILVL=15
    this.csp = 0;
    this.ip = (n * 4) & 0xffff;
    this.halted = null;
  }

  // ---- ALU helpers -----------------------------------------------------------------
  private add(a: number, b: number, cin: number, byte: boolean): number {
    const mask = byte ? 0xff : 0xffff, msb = byte ? 0x80 : 0x8000;
    const full = a + b + cin;
    const r = full & mask;
    this.setFlags(b === msb, r === 0, ((a ^ r) & (b ^ r) & msb) !== 0, full > mask, (r & msb) !== 0);
    return r;
  }
  private sub(a: number, b: number, cin: number, byte: boolean): number {
    const mask = byte ? 0xff : 0xffff, msb = byte ? 0x80 : 0x8000;
    const r = (a - b - cin) & mask;
    this.setFlags(b === msb, r === 0, ((a ^ b) & (a ^ r) & msb) !== 0, a < b + cin, (r & msb) !== 0);
    return r;
  }
  private logic(r: number, byte: boolean): number {
    this.setFlags(false, r === 0, false, false, (r & (byte ? 0x80 : 0x8000)) !== 0);
    return r;
  }
  private mov(v: number, byte: boolean): number {
    const msb = byte ? 0x80 : 0x8000;
    const p = this.psw;
    this.psw = (p & ~(F_E | F_Z | F_N)) | (v === msb ? F_E : 0) | (v === 0 ? F_Z : 0) | (v & msb ? F_N : 0);
    return v;
  }

  private shift(kind: string, a: number, cnt: number): number {
    let r = a & 0xffff, c = 0, v = 0, prevC = 0;
    cnt &= 15;
    for (let i = 0; i < cnt; i++) {
      switch (kind) {
        case "ROL": c = r >> 15; r = ((r << 1) | c) & 0xffff; break;
        case "ROR": c = r & 1; r = (r >> 1) | (c << 15); break;
        case "SHL": c = r >> 15; r = (r << 1) & 0xffff; break;
        case "SHR": c = r & 1; r >>= 1; break;
        default: c = r & 1; r = (r >> 1) | (r & 0x8000); break; // ASHR
      }
      if (i > 0 && prevC) v = 1; // a 1 was shifted out of C in an earlier cycle (approx)
      prevC = c;
    }
    if (kind === "ROL" || kind === "SHL") v = 0;
    this.setFlags(false, r === 0, v === 1, c === 1, (r & 0x8000) !== 0);
    return r;
  }

  // ---- bit helpers -------------------------------------------------------------------
  private getBit(o: Operand): number {
    if (o.k !== "bit") throw new Error("not a bit operand");
    return (this.bus.read16(this.bitAddr(o.a)) >> o.b) & 1;
  }
  private setBit(o: Operand, v: number): void {
    if (o.k !== "bit") throw new Error("not a bit operand");
    const a = this.bitAddr(o.a);
    const w = this.bus.read16(a);
    this.bus.write16(a, v ? w | (1 << o.b) : w & ~(1 << o.b));
  }
  private bitFlags(op1: number, op2: number): void {
    this.setFlags(false, !(op1 | op2), (op1 | op2) === 1, (op1 & op2) === 1, (op1 ^ op2) === 1);
  }

  // ---- execution -----------------------------------------------------------------------
  private fetch(pc: number): Insn | null {
    const off = this.bus.flashOffset(pc);
    if (off >= 0) {
      let i = this.cache[off];
      if (i === undefined) {
        i = decode((a) => this.bus.read8(a), pc);
        this.cache[off] = i;
      }
      return i;
    }
    return decode((a) => this.bus.read8(a), pc);
  }

  /** Execute one instruction. */
  step(): void {
    this.checkInterrupts();
    if (this.halted) {
      this.bus.advance(CYCLES_PER_INSN * this.cycleScale); // time passes while idle
      return;
    }
    const pc = this.pc;
    this.bus.pc = pc;
    const insn = this.fetch(pc);
    if (!insn) {
      this.trap(TRAP_UNDOPC);
      return;
    }
    this.ip = (this.ip + insn.len) & 0xffff;
    this.onStep?.(insn, this);
    this.bus.advance(insn.len * this.cycleScale + (insn.mnem[0] === "D" || insn.mnem.startsWith("MUL") ? 10 * this.cycleScale : 0));
    const prefix = this.exec(insn);
    this.steps++;
    if (!prefix) {
      if (this.extCount > 0) this.extCount--;
      if (this.extrCount > 0) this.extrCount--;
      if (this.atomicCount > 0) this.atomicCount--;
    }
  }

  /** Accept the highest pending interrupt if the CPU can take it (or wake from IDLE). */
  private checkInterrupts(): void {
    if (!this.irq) return;
    const req = this.irq.highest();
    if (!req) return;
    if (this.halted === "idle") this.halted = null; // any enabled request ends IDLE
    if (!(this.psw & PSW_IEN)) return;
    if (this.atomicCount > 0 || this.extCount > 0 || this.extrCount > 0) return;
    if (req.ilvl <= (this.psw >> 12)) return;
    const ch = pecChannel(req);
    if (ch >= 0 && servePec(this.bus, ch)) {
      // PEC transfer: no context switch. A request that exhausts COUNT stays pending
      // so the next arbitration takes it as a normal interrupt (end-of-block).
      if ((this.bus.read16(0xfec0 + 2 * ch) & 0xff) !== 0) this.irq.clear(req.ic);
      return;
    }
    this.irq.clear(req.ic);
    // raw pushes, then PSW.ILVL = request level and IEN = 0
    for (const v of [this.psw, this.csp, this.ip]) {
      this.sp = (this.sp - 2) & 0xffff;
      this.bus.write16(this.sp, v);
    }
    this.psw = (this.psw & ~PSW_IEN & 0x0fff) | (req.ilvl << 12);
    this.csp = 0;
    this.ip = req.vec;
  }

  run(maxSteps: number): number {
    let n = 0;
    while (n < maxSteps && (!this.halted || this.irq)) {
      this.step();
      n++;
    }
    return n;
  }

  /** @returns true if the instruction was a prefix (EXTP/EXTS/EXTR/ATOMIC). */
  private exec(i: Insn): boolean {
    const ops = i.ops;
    const m = i.mnem;
    const o0 = ops[0]!, o1 = ops[1]!;
    const byte = BYTE_MNEMS.has(m);

    switch (m) {
      // --- arithmetic / logic
      case "ADD": case "ADDB": this.wr(o0, byte, this.add(this.rd(o0, byte), this.rd(o1, byte), 0, byte)); break;
      case "ADDC": case "ADDCB": {
        const z = this.flag(F_Z);
        const r = this.add(this.rd(o0, byte), this.rd(o1, byte), this.flag(F_C) ? 1 : 0, byte);
        this.psw = (this.psw & ~F_Z) | (r === 0 && z ? F_Z : 0);
        this.wr(o0, byte, r);
        break;
      }
      case "SUB": case "SUBB": this.wr(o0, byte, this.sub(this.rd(o0, byte), this.rd(o1, byte), 0, byte)); break;
      case "SUBC": case "SUBCB": {
        const z = this.flag(F_Z);
        const r = this.sub(this.rd(o0, byte), this.rd(o1, byte), this.flag(F_C) ? 1 : 0, byte);
        this.psw = (this.psw & ~F_Z) | (r === 0 && z ? F_Z : 0);
        this.wr(o0, byte, r);
        break;
      }
      case "CMP": case "CMPB": this.sub(this.rd(o0, byte), this.rd(o1, byte), 0, byte); break;
      case "AND": case "ANDB": this.wr(o0, byte, this.logic(this.rd(o0, byte) & this.rd(o1, byte), byte)); break;
      case "OR": case "ORB": this.wr(o0, byte, this.logic(this.rd(o0, byte) | this.rd(o1, byte), byte)); break;
      case "XOR": case "XORB": this.wr(o0, byte, this.logic(this.rd(o0, byte) ^ this.rd(o1, byte), byte)); break;
      case "NEG": case "NEGB": { const b = m === "NEGB"; this.wr(o0, b, this.sub(0, this.rd(o0, b), 0, b)); break; }
      case "CPL": case "CPLB": { const b = m === "CPLB"; this.wr(o0, b, this.logic(~this.rd(o0, b) & (b ? 0xff : 0xffff), b)); break; }

      // --- compare-and-step
      case "CMPI1": case "CMPI2": case "CMPD1": case "CMPD2": {
        this.sub(this.rd(o0, false), this.rd(o1, false), 0, false);
        const step = m.endsWith("1") ? 1 : 2;
        const n = (o0 as { n: number }).n;
        this.setGpr(n, (this.gpr(n) + (m.startsWith("CMPI") ? step : -step)) & 0xffff);
        break;
      }

      // --- moves
      case "MOV": this.wr(o0, false, this.mov(this.rd(o1, false), false)); break;
      case "MOVB": this.wr(o0, true, this.mov(this.rd(o1, true), true)); break;
      case "MOVBZ": { const v = this.rd(o1, true); this.setFlags(false, v === 0, false, false, false); this.wr(o0, false, v); break; }
      case "MOVBS": {
        const v = this.rd(o1, true);
        const s = v & 0x80 ? v | 0xff00 : v;
        this.setFlags(false, v === 0, false, false, (v & 0x80) !== 0);
        this.wr(o0, false, s);
        break;
      }
      case "PUSH": { const v = this.rd(o0, false); this.mov(v, false); this.push(v); break; }
      case "POP": { const v = this.pop(); this.mov(v, false); this.wr(o0, false, v); break; }
      case "SCXT": { const nv = this.rd(o1, false); this.push(this.rd(o0, false)); this.wr(o0, false, nv); break; }

      // --- shifts
      case "ROL": case "ROR": case "SHL": case "SHR": case "ASHR": {
        const cnt = o1.k === "imm" ? o1.v : this.rd(o1, false);
        this.wr(o0, false, this.shift(m, this.rd(o0, false), cnt));
        break;
      }

      // --- multiply / divide
      case "MUL": case "MULU": {
        const a = this.rd(o0, false), b = this.rd(o1, false);
        const signed = m === "MUL";
        const p = signed ? BigInt(s16(a)) * BigInt(s16(b)) : BigInt(a) * BigInt(b);
        const u = Number(BigInt.asUintN(32, p));
        this.sfr[X_MDL] = u & 0xffff;
        this.sfr[X_MDH] = u >>> 16;
        const fits = signed ? p >= -32768n && p <= 32767n : p <= 0xffffn;
        this.setFlags(false, u === 0, !fits, false, (u & 0x80000000) !== 0);
        break;
      }
      case "DIV": case "DIVU": case "DIVL": case "DIVLU": {
        const d = this.rd(o0, false);
        const signed = m === "DIV" || m === "DIVL";
        const long = m === "DIVL" || m === "DIVLU";
        const md = long ? (this.sfr[X_MDH]! * 65536 + this.sfr[X_MDL]!) >>> 0 : this.sfr[X_MDL]!;
        if (d === 0) { this.setFlags(false, false, true, false, false); break; }
        let q: number, r: number, over: boolean;
        if (signed) {
          const n = long ? md | 0 : s16(md), dv = s16(d);
          q = Math.trunc(n / dv); r = n % dv;
          over = q < -32768 || q > 32767;
        } else {
          q = Math.floor(md / d); r = md % d;
          over = q > 0xffff;
        }
        if (!over) { this.sfr[X_MDL] = q & 0xffff; this.sfr[X_MDH] = r & 0xffff; }
        this.setFlags(false, (q & 0xffff) === 0, over, false, (q & 0x8000) !== 0);
        break;
      }
      case "PRIOR": {
        const v = this.rd(o1, false);
        let n = 0;
        if (v !== 0) while (!(v & (0x8000 >> n))) n++;
        this.wr(o0, false, n);
        this.setFlags(false, v === 0, false, false, false);
        break;
      }

      // --- bit operations
      case "BSET": this.bitFlagsOld(o0); this.setBit(o0, 1); break;
      case "BCLR": this.bitFlagsOld(o0); this.setBit(o0, 0); break;
      case "BMOV": case "BMOVN": {
        let b = this.getBit(o1);
        if (m === "BMOVN") b ^= 1;
        this.setFlags(false, b === 0, false, false, b === 1); // approx
        this.setBit(o0, b);
        break;
      }
      case "BAND": case "BOR": case "BXOR": case "BCMP": {
        const a = this.getBit(o0), b = this.getBit(o1);
        this.bitFlags(a, b);
        if (m === "BAND") this.setBit(o0, a & b);
        else if (m === "BOR") this.setBit(o0, a | b);
        else if (m === "BXOR") this.setBit(o0, a ^ b);
        break;
      }
      case "BFLDL": case "BFLDH": {
        if (o0.k !== "bit") throw new Error("BFLD operand");
        const addr = this.bitAddr(o0.a) + (m === "BFLDH" ? 1 : 0);
        const mask = (o1 as { v: number }).v, data = (ops[2] as { v: number }).v;
        const nv = (this.bus.read8(addr) & ~mask & 0xff) | (data & mask & 0xff);
        this.bus.write8(addr, nv);
        this.setFlags(false, nv === 0, false, false, (nv & 0x80) !== 0); // approx
        break;
      }
      case "JB": if (this.getBit(o0)) this.ip = (o1 as { t: number }).t & 0xffff; break;
      case "JNB": if (!this.getBit(o0)) this.ip = (o1 as { t: number }).t & 0xffff; break;
      case "JBC": {
        const b = this.getBit(o0);
        this.setFlags(false, b === 0, false, false, b === 1);
        if (b) { this.setBit(o0, 0); this.ip = (o1 as { t: number }).t & 0xffff; }
        break;
      }
      case "JNBS": {
        const b = this.getBit(o0);
        this.setFlags(false, b === 0, false, false, b === 1);
        if (!b) { this.setBit(o0, 1); this.ip = (o1 as { t: number }).t & 0xffff; }
        break;
      }

      // --- jumps and calls
      case "JMPR": case "JMPA":
        if (this.cond((o0 as { c: number }).c)) this.ip = (o1 as { t: number }).t & 0xffff;
        break;
      case "JMPS": { const s = o0 as { seg: number; off: number }; this.csp = s.seg; this.ip = s.off; break; }
      case "JMPI":
        if (this.cond((o0 as { c: number }).c)) this.ip = this.gpr((o1 as { n: number }).n);
        break;
      case "CALLA":
        if (this.cond((o0 as { c: number }).c)) { this.push(this.ip); this.ip = (o1 as { t: number }).t & 0xffff; }
        break;
      case "CALLI":
        if (this.cond((o0 as { c: number }).c)) { this.push(this.ip); this.ip = this.gpr((o1 as { n: number }).n); }
        break;
      case "CALLR": this.push(this.ip); this.ip = (o0 as { t: number }).t & 0xffff; break;
      case "CALLS": {
        const s = o0 as { seg: number; off: number };
        this.push(this.csp); this.push(this.ip);
        this.csp = s.seg; this.ip = s.off;
        break;
      }
      case "PCALL": { const v = this.rd(o0, false); this.push(v); this.push(this.ip); this.ip = (o1 as { t: number }).t & 0xffff; break; }
      case "RET": this.ip = this.pop(); break;
      case "RETS": this.ip = this.pop(); this.csp = this.pop(); break;
      case "RETP": { this.ip = this.pop(); const v = this.pop(); this.wr(o0, false, v); this.mov(v, false); break; }
      case "RETI": this.ip = this.pop(); this.csp = this.pop(); this.psw = this.pop(); break;
      case "TRAP": this.trap((o0 as { v: number }).v, false); break;

      // --- prefixes
      case "EXTR": this.extrCount = (o0 as { v: number }).v; return true;
      case "ATOMIC": this.atomicCount = (o0 as { v: number }).v; return true;
      case "EXTS": case "EXTSR": case "EXTP": case "EXTPR": {
        const isSeg = m.startsWith("EXTS");
        const arg = o0.k === "rw" ? this.gpr(o0.n) : (o0 as { v: number }).v;
        this.extMode = isSeg ? "seg" : "page";
        this.extVal = isSeg ? arg & 0xff : arg & 0x3ff;
        this.extCount = (o1 as { v: number }).v;
        if (m.endsWith("R")) this.extrCount = this.extCount;
        return true;
      }

      // --- system
      case "NOP": break;
      case "DISWDT": case "SRVWDT": case "EINIT": this.onWdt?.(m); break;
      case "IDLE": this.halted = "idle"; break;
      case "PWRDN": this.halted = "powerdown"; break;
      case "SRST": this.onSoftReset?.(); break;

      default:
        throw new Error(`unimplemented instruction ${m} at ${this.pc.toString(16)}`);
    }
    return false;
  }

  private bitFlagsOld(o: Operand): void {
    const b = this.getBit(o);
    this.setFlags(false, b === 0, false, false, b === 1); // approx
  }
}

const s16 = (v: number) => (v << 16) >> 16;

const BYTE_MNEMS = new Set([
  "ADDB", "ADDCB", "SUBB", "SUBCB", "CMPB", "ANDB", "ORB", "XORB", "MOVB", "NEGB", "CPLB",
]);
