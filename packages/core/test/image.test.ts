import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { Bus, Cpu, Ms43Image, busToFile, fileToBus } from "../src/index.js";

describe("address mapping", () => {
  it("maps program bus addresses to file offset - 0x80000", () => {
    expect(busToFile(0x90000)).toBe(0x10000);
    expect(busToFile(0xd3bf8)).toBe(0x53bf8); // EWS patch location (wiki)
    expect(busToFile(0xeffff)).toBe(0x6ffff);
  });
  it("maps boot and calibration 1:1", () => {
    expect(busToFile(0x0)).toBe(0);
    expect(busToFile(0x70000)).toBe(0x70000);
    expect(busToFile(0x7ffff)).toBe(0x7ffff);
  });
  it("leaves the SFR/RAM window and gaps unmapped", () => {
    expect(busToFile(0x0c000)).toBeUndefined();
    expect(busToFile(0x80000)).toBeUndefined();
  });
  it("round-trips file offsets", () => {
    for (const f of [0, 0xbfff, 0x10000, 0x53bf8, 0x6ffff, 0x70000, 0x7ffff]) {
      expect(busToFile(fileToBus(f))).toBe(f);
    }
  });
});

describe("bus", () => {
  it("logs unmapped accesses with PC", () => {
    const bus = new Bus(new Ms43Image(new Uint8Array(0x80000)));
    bus.pc = 0x1234;
    bus.read8(0x200000);
    expect(bus.unmapped).toEqual([{ kind: "read", addr: 0x200000, size: 1, pc: 0x1234, region: "unmapped" }]);
  });
  it("CPU resets to the reset vector", () => {
    const cpu = new Cpu(new Bus(new Ms43Image(new Uint8Array(0x80000))));
    cpu.reset();
    expect(cpu.pc).toBe(0);
  });
});

// Needs a user-supplied image; skipped otherwise. Never committed.
const img = process.env.MS43_IMAGE;
describe.skipIf(!img)("stock 430069 image", () => {
  it("has the known fingerprint", () => {
    const buf = readFileSync(img!);
    expect(createHash("md5").update(buf).digest("hex")).toBe("7e9a0bd8f8bd0b0e49607afff90f8e04");
    expect(() => new Ms43Image(new Uint8Array(buf))).not.toThrow();
  });
});
