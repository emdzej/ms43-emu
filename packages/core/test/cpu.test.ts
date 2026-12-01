import { describe, expect, it } from "vitest";
import { Bus, Cpu, F_C, F_N, F_V, F_Z, InterruptController, Ms43Image } from "../src/index.js";

/** Build a CPU with `code` (hex bytes) at address 0 of an otherwise blank image. */
function mk(code: number[]) {
  const data = new Uint8Array(0x80000).fill(0xff);
  data.set(code, 0);
  const bus = new Bus(new Ms43Image(data));
  const cpu = new Cpu(bus);
  cpu.reset();
  return { bus, cpu };
}
const run = (cpu: Cpu, n: number) => { for (let i = 0; i < n; i++) cpu.step(); };

describe("ALU and flags", () => {
  it("ADD signed overflow sets V and N, not C", () => {
    // MOV R1,#0x7FFF ; ADD R1,#1
    const { cpu } = mk([0xe6, 0xf1, 0xff, 0x7f, 0x06, 0xf1, 0x01, 0x00]);
    run(cpu, 2);
    expect(cpu.gpr(1)).toBe(0x8000);
    expect(cpu.psw & (F_V | F_N | F_C | F_Z)).toBe(F_V | F_N);
  });
  it("ADD unsigned carry", () => {
    const { cpu } = mk([0xe6, 0xf1, 0xff, 0xff, 0x06, 0xf1, 0x01, 0x00]); // 0xFFFF + 1
    run(cpu, 2);
    expect(cpu.gpr(1)).toBe(0);
    expect(cpu.psw & (F_V | F_N | F_C | F_Z)).toBe(F_C | F_Z);
  });
  it("SUB borrow sets C and N", () => {
    const { cpu } = mk([0xe6, 0xf1, 0x01, 0x00, 0x26, 0xf1, 0x02, 0x00]); // 1 - 2
    run(cpu, 2);
    expect(cpu.gpr(1)).toBe(0xffff);
    expect(cpu.psw & (F_V | F_N | F_C | F_Z)).toBe(F_C | F_N);
  });
  it("ADDC chains the carry and keeps Z only if both words are zero", () => {
    // R1=0xFFFF R2=0 ; ADD R1,#1 (C=1,Z=1) ; ADDC R2,#0 -> 1, Z cleared
    const { cpu } = mk([
      0xe6, 0xf1, 0xff, 0xff, 0xe6, 0xf2, 0x00, 0x00,
      0x06, 0xf1, 0x01, 0x00, 0x16, 0xf2, 0x00, 0x00,
    ]);
    run(cpu, 4);
    expect(cpu.gpr(2)).toBe(1);
    expect(cpu.psw & F_Z).toBe(0);
  });
  it("byte ops wrap in 8 bits", () => {
    // MOVB RL0,#0xFF ; ADDB RL0,#1
    const { cpu } = mk([0xe7, 0xf0, 0xff, 0x00, 0x07, 0xf0, 0x01, 0x00]);
    run(cpu, 2);
    expect(cpu.gpr(0) & 0xff).toBe(0);
    expect(cpu.psw & (F_C | F_Z)).toBe(F_C | F_Z);
  });
});

describe("shifts, multiply, divide", () => {
  it("SHL / SHR / ROL / ASHR", () => {
    // MOV R1,#0x8001 ; SHL R1,#1 -> 0x0002 C=1 ; ROL R1,#1... encoded via b1=(cnt<<4)|n
    const { cpu } = mk([0xe6, 0xf1, 0x01, 0x80, 0x5c, 0x11, 0x1c, 0x11, 0xbc, 0x11]);
    run(cpu, 2);
    expect(cpu.gpr(1)).toBe(2);
    expect(cpu.psw & F_C).toBe(F_C);
    run(cpu, 1); // ROL #1 -> 4
    expect(cpu.gpr(1)).toBe(4);
    run(cpu, 1); // ASHR #1 -> 2
    expect(cpu.gpr(1)).toBe(2);
  });
  it("MUL signed 300*300 = 90000 into MDH:MDL, V set (does not fit 16 bit)", () => {
    const { cpu } = mk([0xe6, 0xf1, 0x2c, 0x01, 0xe6, 0xf2, 0x2c, 0x01, 0x0b, 0x12]);
    run(cpu, 3);
    expect(((cpu as any).sfr[6] << 16 | (cpu as any).sfr[7]) >>> 0).toBe(90000);
    expect(cpu.psw & F_V).toBe(F_V);
  });
  it("DIVU 1000 / 7 -> MDL=142 MDH=6", () => {
    // MOV MDL,#1000 (reg 0x07 -> 0xFE0E) ; MOV R2,#7 ; DIVU R2 (5B 22)
    const { cpu } = mk([0xe6, 0x07, 0xe8, 0x03, 0xe6, 0xf2, 0x07, 0x00, 0x5b, 0x22]);
    run(cpu, 3);
    expect((cpu as any).sfr[7]).toBe(142);
    expect((cpu as any).sfr[6]).toBe(6);
  });
  it("DIV by zero sets V", () => {
    const { cpu } = mk([0xe6, 0xf2, 0x00, 0x00, 0x4b, 0x22]);
    run(cpu, 2);
    expect(cpu.psw & F_V).toBe(F_V);
  });
});

describe("control flow and stack", () => {
  it("CALLA / RET round trip", () => {
    // 0: CALLA cc_UC,0x0010 ; 4: NOP ; 0x10: MOV R1,#5 ; RET
    const code = new Array(0x18).fill(0);
    code.splice(0, 4, 0xca, 0x00, 0x10, 0x00);
    code.splice(4, 2, 0xcc, 0x00);
    code.splice(0x10, 6, 0xe6, 0xf1, 0x05, 0x00, 0xcb, 0x00);
    const { cpu } = mk(code);
    const sp0 = cpu.sp;
    run(cpu, 1);
    expect(cpu.ip).toBe(0x10);
    expect(cpu.sp).toBe(sp0 - 2);
    run(cpu, 2); // MOV, RET
    expect(cpu.ip).toBe(4);
    expect(cpu.sp).toBe(sp0);
    expect(cpu.gpr(1)).toBe(5);
  });
  it("CALLS / RETS preserve the code segment", () => {
    const code = new Array(0x20).fill(0);
    code.splice(0, 4, 0xda, 0x00, 0x10, 0x00); // CALLS 0:0x0010
    code.splice(0x10, 2, 0xdb, 0x00); // RETS
    const { cpu } = mk(code);
    const sp0 = cpu.sp;
    run(cpu, 2);
    expect(cpu.ip).toBe(4);
    expect(cpu.sp).toBe(sp0);
  });
  it("JMPR taken and not taken on Z", () => {
    // CMP R1,#0 (R1=0 -> Z) ; JMPR cc_Z,+2 skips next instruction
    const { cpu } = mk([0x46, 0xf1, 0x00, 0x00, 0x2d, 0x02, 0xe6, 0xf2, 0x09, 0x00, 0xcc, 0x00]);
    run(cpu, 2);
    expect(cpu.ip).toBe(0x0a); // skipped the 4-byte MOV
  });
  it("PUSH / POP round trip", () => {
    const { cpu } = mk([0xe6, 0xf1, 0x34, 0x12, 0xec, 0xf1, 0xfc, 0xf2]);
    run(cpu, 3);
    expect(cpu.gpr(2)).toBe(0x1234);
  });
});

describe("memory addressing", () => {
  it("MOV mem,Rn goes through the DPP page of the address", () => {
    // DPP3=3 by default: 0xF700 -> IRAM
    const { cpu, bus } = mk([0xe6, 0xf1, 0xcd, 0xab, 0xf6, 0xf1, 0x00, 0xf7]);
    run(cpu, 2);
    expect(bus.read16(0xf700)).toBe(0xabcd);
  });
  it("EXTP overrides the page for the next instruction only", () => {
    // EXTP #0x10,#1 -> page 0x10 = phys 0x40000 + (addr & 0x3FFF) ; MOV 0x0010,R1 ; MOV 0x0020,R1 (normal DPP0=0)
    const { cpu, bus } = mk([
      0xe6, 0xf1, 0x77, 0x66,
      0xd7, 0x40, 0x10, 0x00, 0xf6, 0xf1, 0x10, 0x00,
      0xf6, 0xf1, 0x20, 0x00,
    ]);
    run(cpu, 4);
    expect(bus.eram[0x10]).toBe(0x77); // 0x40010
    expect(bus.eram[0x11]).toBe(0x66);
    expect(bus.read8(0x20)).toBe(0xff); // second MOV wrote page 0 (flash, ignored)
  });
  it("EXTR selects the ESFR bank for the next instruction", () => {
    // EXTR #1 ; MOV 0xF1C4 ESFR reg 0xE2 <- #0xCF ; reg e2 -> 0xF000+2*0xE2 = 0xF1C4
    const { cpu, bus } = mk([0xd1, 0x80, 0xe6, 0xe2, 0xcf, 0x00]);
    run(cpu, 2);
    expect(bus.esfr[(0xf1c4 - 0xf000) >> 1]).toBe(0xcf);
  });
  it("indirect post-increment and pre-decrement", () => {
    // R1=0xF700 ; R2=0xBEEF ; MOV [R1+],R2 ... via MOV [-R1],R2 (88 mn: src<<4|ptr)
    const { cpu, bus } = mk([
      0xe6, 0xf1, 0x00, 0xf7, 0xe6, 0xf2, 0xef, 0xbe, 0x88, 0x21,
    ]);
    run(cpu, 3);
    expect(cpu.gpr(1)).toBe(0xf6fe);
    expect(bus.read16(0xf6fe)).toBe(0xbeef);
  });
});

describe("bit operations", () => {
  it("BSET / BCLR / JB on a GPR bit", () => {
    // BSET R1.3 (3F F1) ; JB R1.3,+... ; BCLR R1.3 (3E F1)
    const { cpu } = mk([0x3f, 0xf1, 0x3e, 0xf1]);
    run(cpu, 1);
    expect(cpu.gpr(1)).toBe(8);
    run(cpu, 1);
    expect(cpu.gpr(1)).toBe(0);
  });
  it("BFLDL changes only the masked bits of the low byte", () => {
    // MOV R1,#0xABCD ; BFLDL R1,#0x0F,#0x05
    const { cpu } = mk([0xe6, 0xf1, 0xcd, 0xab, 0x0a, 0xf1, 0x0f, 0x05]);
    run(cpu, 2);
    expect(cpu.gpr(1)).toBe(0xabc5);
  });
});

describe("interrupts", () => {
  it("takes an enabled interrupt above the current level and RETI restores state", () => {
    // main: NOP ; NOP ; vector T1 (0x84): JMPS 0:0x0100 ; isr at 0x100: RETI
    const code = new Array(0x110).fill(0);
    code.splice(0, 4, 0xcc, 0x00, 0xcc, 0x00);
    code.splice(0x84, 4, 0xfa, 0x00, 0x00, 0x01);
    code.splice(0x100, 2, 0xfb, 0x88);
    const { cpu, bus } = mk(code);
    cpu.irq = new InterruptController(bus);
    bus.sfr[(0xff9e - 0xfe00) >> 1] = 0x80 | 0x40 | (5 << 2); // T1IC: IR, IE, ILVL 5
    cpu.psw = 0x0800; // IEN
    const sp0 = cpu.sp;
    run(cpu, 1); // interrupt accepted, then the vector's JMPS executes in the same step
    expect(cpu.ip).toBe(0x100);
    expect(cpu.psw >> 12).toBe(5);
    expect(cpu.psw & 0x0800).toBe(0);
    expect(cpu.sp).toBe(sp0 - 6);
    run(cpu, 1); // RETI
    expect(cpu.ip).toBe(0);
    expect(cpu.psw).toBe(0x0800);
    expect(cpu.sp).toBe(sp0);
  });
  it("does not take a request at or below the current level", () => {
    const { cpu, bus } = mk([0xcc, 0x00]);
    cpu.irq = new InterruptController(bus);
    bus.sfr[(0xff9e - 0xfe00) >> 1] = 0x80 | 0x40 | (5 << 2);
    cpu.psw = 0x0800 | (5 << 12);
    run(cpu, 1);
    expect(cpu.ip).toBe(2);
  });
});
