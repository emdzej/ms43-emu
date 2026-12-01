import { describe, expect, it } from "vitest";
import { Machine, Ms43Image, SignalHub, defineMs43Signals, MicrowireEeprom, servePec, PECC, SRCP, DSTP } from "../src/index.js";

function mk(code: number[] = []) {
  const data = new Uint8Array(0x80000).fill(0xff);
  data.set(code, 0);
  return new Machine(new Ms43Image(data));
}
const clock = (m: Machine, cycles: number) => { for (let i = 0; i < cycles; i += 8) m.bus.advance(8); };

describe("signal hub", () => {
  it("external override beats the plant until released, and fires change events", () => {
    const hub = new SignalHub(); defineMs43Signals(hub);
    const seen: number[] = [];
    hub.onChange((e) => { if (e.id === "coolant_temp_c") seen.push(e.value); });
    hub.set("coolant_temp_c", 30, "plant");
    hub.set("coolant_temp_c", 90, "ext");
    hub.set("coolant_temp_c", 40, "plant");
    expect(hub.get("coolant_temp_c")).toBe(90);
    hub.release("coolant_temp_c");
    expect(hub.get("coolant_temp_c")).toBe(40);
    expect(seen).toEqual([30, 90, 40]);
  });
  it("outputs reject set(), inputs reject emit()", () => {
    const hub = new SignalHub(); defineMs43Signals(hub);
    expect(() => hub.set("inj_1", 1, "ext")).toThrow(/not an input/);
    expect(() => hub.emit("coolant_temp_c", 1)).toThrow(/not an output/);
  });
});

describe("ADC", () => {
  it("converts the selected channel and reports the channel number in ADDAT[15:12]", () => {
    const m = mk();
    m.adc.sources[5] = () => 2.5;
    m.bus.write16(0xffa0, 0x80 | 5); // ADST + channel 5
    expect(m.bus.read16(0xffa0) & 0x100).toBe(0x100); // busy
    clock(m, 400);
    expect(m.bus.read16(0xffa0) & 0x100).toBe(0); // done
    const dat = m.bus.read16(0xfea0);
    expect(dat >> 12).toBe(5);
    expect(dat & 0x3ff).toBe(Math.round((2.5 / 5) * 1023));
  });
});

describe("timers and CAPCOM", () => {
  it("GPT timer counts down with TxUD and raises IR on underflow", () => {
    const m = mk();
    m.bus.write16(0xff44, 0x00c0); // T4: run, down
    m.bus.write16(0xfe44, 2);
    clock(m, 8 * 5);
    expect(m.bus.sfr[(0xff64 - 0xfe00) >> 1]! & 0x80).toBe(0x80);
  });
  it("compare mode 1 toggles the channel pin and raises the interrupt", () => {
    const m = mk();
    m.bus.write16(0xffc2, 0xffff); // DP2 all outputs
    m.bus.write16(0xff58, 0x000d); // CC12: compare mode 1, T1
    m.bus.write16(0xfe98, 3); // CC12 = 3
    m.bus.write16(0xff50, 0x4000); // T1 run, /8 prescale
    expect(m.ports.pin("P2", 12)).toBe(0);
    clock(m, 8 * 8);
    expect(m.ports.pin("P2", 12)).toBe(1);
    expect(m.hub.output("pin.P2.12")).toBe(1);
  });
  it("capture latches the timer into CCn on the selected edge", () => {
    const m = mk();
    m.bus.write16(0xff58, 0x0b00); // CC14 nibble 0xB: capture both edges, T1 (hi)
    m.bus.write16(0xff50, 0x4000);
    clock(m, 8 * 40);
    const t = m.bus.read16(0xfe52);
    m.capcom.input(14, 1);
    expect(m.bus.read16(0xfe9c)).toBe(t); // CC14 at 0xFE80+2*14
    expect(m.bus.sfr[(0xff94 - 0xfe00) >> 1]! & 0x80).toBe(0x80);
  });
});

describe("engine generator", () => {
  it("produces 116 crank edges (58 teeth x 2) per revolution and one cam window per 2 revs", () => {
    const m = mk();
    m.wdt.active = false; // blank image never services the watchdog
    let crank = 0, cam = 0;
    m.capcom.onCapture = () => {};
    const orig = m.capcom.input.bind(m.capcom);
    m.capcom.input = (ch, lv) => { if (ch === 13) crank++; if (ch === 14) cam++; orig(ch, lv); };
    m.bus.write16(0xff58, 0xbb00); // arbitrary capture config, not needed for counting
    m.hub.set("engine_rpm", 600, "ext"); // 10 rev/s
    const cyclesPerSec = m.fcpuHz;
    clock(m, cyclesPerSec); // 1 s
    expect(crank).toBeGreaterThan(1150);
    expect(crank).toBeLessThan(1170); // 10 rev * 116
    expect(cam).toBeGreaterThanOrEqual(10); // 5 cam periods * 2 edges
    expect(cam).toBeLessThanOrEqual(12);
  });
});

describe("watchdog and warm reset", () => {
  it("overflow resets the CPU but keeps RAM", () => {
    const m = mk([0xcc, 0x00]);
    m.bus.write8(0xf800, 0x5a);
    m.wdt.restart();
    clock(m, 2 * 0x10000 + 64); // WDT period at fCPU/2 with WDTREL=0
    expect(m.resets).toBe(1);
    expect(m.bus.read8(0xf800)).toBe(0x5a);
    expect(m.bus.read16(0xffae) & 0x02).toBe(0x02); // WDTR flag
  });
});

describe("PEC", () => {
  it("moves one byte per request, advancing the source pointer, and counts down", () => {
    const m = mk();
    const { bus } = m;
    bus.write8(0xf700, 0xaa); bus.write8(0xf701, 0xbb);
    bus.write16(SRCP(1), 0xf700);
    bus.write16(DSTP(1), 0xf710);
    bus.write16(PECC(1), 0x0500 | 2); // byte, INC=10 (source), count 2
    expect(servePec(bus, 1)).toBe(true);
    expect(bus.read8(0xf710)).toBe(0xaa);
    expect(bus.read16(SRCP(1))).toBe(0xf701);
    expect(servePec(bus, 1)).toBe(true);
    expect(bus.read8(0xf710)).toBe(0xbb);
    expect(servePec(bus, 1)).toBe(false); // COUNT exhausted -> normal interrupt
  });
});

describe("Microwire EEPROM", () => {
  const send = (e: MicrowireEeprom, bits: number, n: number) => {
    let out = 0;
    for (let i = n - 1; i >= 0; i--) out = (out << 1) | e.clockBit((bits >> i) & 1);
    return out;
  };
  it("EWEN + WRITE + READ round trip", () => {
    const e = new MicrowireEeprom();
    e.setCs(true); send(e, 0b1_00_11_00000000, 13); e.setCs(false); // EWEN
    expect(e.writeEnabled).toBe(true);
    e.setCs(true); send(e, (0b101 << 10) | 0x012, 13); send(e, 0xbeef, 16); e.setCs(false); // WRITE addr 0x12
    expect(e.words[0x12]).toBe(0xbeef);
    e.setCs(true); send(e, (0b110 << 10) | 0x012, 13);
    expect(send(e, 0, 1)).toBe(0); // dummy zero
    expect(send(e, 0, 16)).toBe(0xbeef);
  });
  it("ignores writes while disabled", () => {
    const e = new MicrowireEeprom();
    e.setCs(true); send(e, (0b101 << 10) | 1, 13); send(e, 0x1234, 16);
    expect(e.words[1]).toBe(0xffff);
  });
});
