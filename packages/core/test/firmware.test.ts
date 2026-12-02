/**
 * End-to-end tests against the real firmware. Need MS43_IMAGE=<stock 430069 image>; skipped otherwise.
 * The firmware is the oracle: inputs go in as engineering units, DS2 reads back what the firmware decoded.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { Machine, Ms43Image, PATCH_IMMOBILIZER_BYPASS_430069, applyPatch, bindInputs, verifyChecksums } from "../src/index.js";

const path = process.env.MS43_IMAGE;
const image = path ? new Ms43Image(new Uint8Array(readFileSync(path))) : undefined;

function boot(setup?: (m: Machine) => void) {
  const m = new Machine(image!);
  bindInputs(m);
  m.hub.set("terminal15", 1, "ext");
  setup?.(m);
  let rx: number[] = [];
  m.hub.onBytes("kline_tx", (d) => rx.push(...d));
  m.runFor(4_500_000);
  const ds2 = (req: number[]) => {
    const f = [...req, req.reduce((a, b) => a ^ b, 0)];
    rx = [];
    m.hub.sendBytes("kline_rx", Uint8Array.from(f));
    m.runFor(500_000);
    return rx.slice();
  };
  return { m, ds2 };
}

describe.skipIf(!image)("stock 430069 firmware on the emulated ECU", () => {
  it("boots, settles after the initial resets, and answers DS2 IDENT", () => {
    const { m, ds2 } = boot();
    expect(m.resets).toBeLessThanOrEqual(10); // initial resets only, no reset loop
    const r = ds2([0x12, 0x04, 0x00]);
    expect(r[0]).toBe(0x12);
    expect(r[1]).toBe(r.length); // LEN covers the whole frame
    expect(r[2]).toBe(0xa0); // OKAY
    expect(r.reduce((a, b) => a ^ b, 0)).toBe(0); // XOR checksum valid
    // payload starts with the ECU hardware number; the wiki lists 7551615 for 430069
    expect(Buffer.from(r.slice(3, 10)).toString()).toBe("7551615");
  }, 90_000);

  it("decodes engineering-unit sensor inputs the way we drive them (live data block)", () => {
    const { ds2 } = boot((m) => {
      m.hub.set("coolant_temp_c", 80, "ext");
      m.hub.set("intake_temp_c", 35, "ext");
      m.hub.set("battery_v", 13.8, "ext");
    });
    const b = ds2([0x12, 0x05, 0x0b, 0x03]);
    expect(b.length).toBe(45);
    expect(b[13]! * 0.75 - 48).toBeCloseTo(80, 0); // TCO
    expect(b[12]! * 0.75 - 48).toBeCloseTo(35, 0); // TIA
    expect(b[25]! * 0.10156).toBeCloseTo(13.8, 0); // VB_IGK
  }, 90_000);

  it("reads the brake and brake-test switches back through STATUS_DIGITAL", () => {
    const status = (m: Machine) => {
      const rx: number[] = [];
      const off = m.hub.onBytes("kline_tx", (d) => rx.push(...d));
      const f = [0x12, 0x05, 0x0b, 0x04]; f.push(f.reduce((a, b) => a ^ b, 0));
      m.hub.sendBytes("kline_rx", Uint8Array.from(f));
      m.runFor(500_000);
      void off;
      return rx[3]!; // first data byte: 0x08 BLS, 0x04 BLTS
    };
    const m = new Machine(image!);
    bindInputs(m);
    m.hub.set("terminal15", 1, "ext");
    m.runFor(2_500_000);
    expect(status(m) & 0x1c).toBe(0);
    m.hub.set("brake_switch", 1, "ext"); m.hub.set("brake_test_switch", 1, "ext");
    m.runFor(300_000);
    expect(status(m) & 0x1c).toBe(0x0c);
  }, 120_000);

  it("reads raw ADC channels back through the firmware (hardware channel map)", () => {
    const { m, ds2 } = boot();
    // logical channel -> hardware channel, established by the perturbation experiment
    const map: [number, number][] = [[6, 0], [7, 1], [1, 2], [2, 3], [0x19, 8], [0x1a, 7]];
    for (const [, hw] of map) m.adc.sources[hw] = () => 0.1 + hw * 0.3;
    m.runFor(300_000);
    for (const [logical, hw] of map) {
      const r = ds2([0x12, 0x09, 0x0b, 0x02, 0x0e, 0x00, 0x00, logical]);
      const raw = (r[3]! << 8) | r[4]!;
      expect(raw).toBeCloseTo(Math.round(((0.1 + hw * 0.3) / 5) * 1023), -1);
    }
  }, 90_000);
});

describe.skipIf(!image)("running engine (immobiliser-bypass patch applied)", () => {
  function run(rpm: number) {
    const patched = new Ms43Image(applyPatch(image!.data, PATCH_IMMOBILIZER_BYPASS_430069));
    const m = new Machine(patched);
    bindInputs(m);
    m.hub.set("terminal15", 1, "ext");
    const ev: { t: number; id: string; v: number }[] = [];
    m.hub.onChange((e) => { if (e.id.startsWith("ign_") || e.id.startsWith("inj_")) ev.push({ t: e.t, id: e.id, v: e.value }); });
    m.hub.set("engine_rpm", 250, "ext"); // cranking from power-on, like a real start
    m.runFor(1_500_000);
    m.hub.set("engine_rpm", rpm, "ext");
    m.runFor(3_500_000);
    ev.length = 0;
    m.runFor(1_000_000);
    let rx: number[] = [];
    m.hub.onBytes("kline_tx", (d) => rx.push(...d));
    const f = [0x12, 0x05, 0x0b, 0x03]; f.push(f.reduce((a, b) => a ^ b, 0));
    m.hub.sendBytes("kline_rx", Uint8Array.from(f));
    m.runFor(300_000);
    return { m, ev, N: (rx[3]! << 8) | rx[4]! };
  }

  it("synchronises on the 60-2 wheel and reports the driven engine speed", () => {
    for (const rpm of [400, 800, 2000]) {
      const { N } = run(rpm);
      expect(Math.abs(N - rpm)).toBeLessThanOrEqual(Math.max(3, rpm * 0.015)); // timer quantisation
    }
  }, 180_000);

  it("fires the six coils in order 1-5-3-6-2-4, one per 120 degrees, with a 2.6 ms dwell", () => {
    const { ev: all } = run(800);
    const ev = all.filter((e) => e.id.startsWith("ign_"));
    // full-length dwell pulses only (the idle multi-spark train has short pulses)
    const pulses: { id: string; start: number; width: number }[] = [];
    const open = new Map<string, number>();
    for (const e of ev) {
      if (e.v === 1) open.set(e.id, e.t);
      else if (open.has(e.id)) {
        const start = open.get(e.id)!; open.delete(e.id);
        const width = (e.t - start) / 1000;
        if (width > 2) pulses.push({ id: e.id, start, width });
      }
    }
    pulses.sort((a, b) => a.start - b.start);
    const firstPerCoil: typeof pulses = [];
    for (const p of pulses) if (!firstPerCoil.some((q) => q.id === p.id)) firstPerCoil.push(p);
    expect(firstPerCoil.length).toBe(6);
    const order = firstPerCoil.map((p) => Number(p.id.slice(4)));
    const k = order.indexOf(1);
    expect([...order.slice(k), ...order.slice(0, k)]).toEqual([1, 5, 3, 6, 2, 4]);
    for (let i = 1; i < 6; i++) expect((firstPerCoil[i]!.start - firstPerCoil[i - 1]!.start) / 1000).toBeCloseTo(25, 0); // 1/6 of 150 ms
    for (const p of firstPerCoil) { expect(p.width).toBeGreaterThan(2.3); expect(p.width).toBeLessThan(2.9); }
  }, 120_000);

  it("opens the six injectors in firing order, one per 120 degrees, active low on P2.0..P2.5", () => {
    const { ev, m } = run(800);
    const opens = ev.filter((e) => e.id.startsWith("inj_") && e.v === 1).sort((a, b) => a.t - b.t);
    const closes = ev.filter((e) => e.id.startsWith("inj_") && e.v === 0);
    expect(opens.length).toBeGreaterThanOrEqual(6);
    const order = opens.slice(0, 6).map((e) => Number(e.id.slice(4)));
    const k = order.indexOf(1);
    expect([...order.slice(k), ...order.slice(0, k)]).toEqual([1, 5, 3, 6, 2, 4]);
    for (let i = 1; i < 6; i++) expect((opens[i]!.t - opens[i - 1]!.t) / 1000).toBeCloseTo(25, 0);
    const first = opens[0]!, close = closes.find((e) => e.id === first.id && e.t > first.t)!;
    expect((close.t - first.t) / 1000).toBeGreaterThan(0.5); // a real pulse width
    expect(m.bus.read8(0x40474)).toBe(0); // start-phase injection cut released
    expect(m.bus.read8(0xfb9a)).toBe(0); // no injection inhibit cause left
  }, 120_000);

  it("has no input-model faults (pot supply, ambient pressure) once running (FS_LESEN 12 05 04 01)", () => {
    const { m } = run(800);
    const rx: number[] = [];
    m.hub.onBytes("kline_tx", (d) => rx.push(...d));
    const f = [0x12, 0x05, 0x04, 0x01]; f.push(f.reduce((a, b) => a ^ b, 0));
    m.hub.sendBytes("kline_rx", Uint8Array.from(f));
    m.runFor(900_000);
    expect(rx[2]).toBe(0xa0);
    const n = rx[3]!;
    const codes = Array.from({ length: n }, (_, i) => rx[4 + i * 10]!);
    // entries are 10 bytes each, first byte = fault code. Open (see DESIGN.md): 100 control unit,
    // 83 crank signal, 244 segment time, 115 TPS adaption (needs a throttle learn).
    for (const bad of [146, 147, 197]) expect(codes).not.toContain(bad);
  }, 120_000);

  it("keeps all coils silent without the patch (immobiliser blocks the engine)", () => {
    const m = new Machine(image!);
    bindInputs(m);
    m.hub.set("terminal15", 1, "ext");
    let edges = 0;
    m.hub.onChange((e) => { if (e.id.startsWith("ign_") || e.id.startsWith("inj_")) edges++; });
    m.hub.set("engine_rpm", 250, "ext"); m.runFor(1_500_000);
    m.hub.set("engine_rpm", 800, "ext"); m.runFor(4_000_000);
    expect(edges).toBe(0);
  }, 120_000);
});

describe.skipIf(!image)("checksums and the supervision module", () => {
  it("the stock image verifies; the patch breaks the CRCs unless re-checksummed", () => {
    expect(verifyChecksums(image!.data).every((c) => c.ok)).toBe(true);
    const raw = applyPatch(image!.data, PATCH_IMMOBILIZER_BYPASS_430069, false);
    expect(verifyChecksums(raw).filter((c) => !c.ok).map((c) => c.name)).toEqual(["Program", "Calibration"]);
    expect(verifyChecksums(applyPatch(image!.data, PATCH_IMMOBILIZER_BYPASS_430069)).every((c) => c.ok)).toBe(true);
  });

  it("completes the supervision handshake with no errors and no fuel-cut flags", () => {
    const m = new Machine(new Ms43Image(applyPatch(image!.data, PATCH_IMMOBILIZER_BYPASS_430069)));
    bindInputs(m);
    m.hub.set("terminal15", 1, "ext");
    m.hub.set("engine_rpm", 250, "ext"); m.runFor(1_500_000);
    m.hub.set("engine_rpm", 800, "ext"); m.runFor(3_000_000);
    expect(m.supervision.frames).toBeGreaterThan(100);
    expect(m.bus.read8(0xe7ea)).toBe(0); // supervision error counter
    expect(m.bus.read16(0xfd7e) & 0xe000).toBe(0); // fatal / reset-request flags
    expect(m.bus.read16(0xfd08) & 0x1e).toBe(0); // injection cut flags from the redundant-flag monitor
    expect(m.bus.read8(0xe027)).toBe(0xad); // question/answer stage, not the error state (0x3B)
  }, 120_000);
});

describe("patches", () => {
  it("refuse to apply to the wrong software", () => {
    expect(() => applyPatch(new Uint8Array(0x80000).fill(0xff), PATCH_IMMOBILIZER_BYPASS_430069)).toThrow(/base mismatch/);
  });
});

describe("calibration swap", () => {
  it("replaces only the calibration region, from a 64 KB dump or a full image", () => {
    const base = new Ms43Image(new Uint8Array(0x80000).fill(0xaa));
    const cal = new Uint8Array(0x10000).fill(0x55);
    base.loadCalibration(cal);
    expect(base.data[0x6ffff]).toBe(0xaa);
    expect(base.data[0x70000]).toBe(0x55);
    expect(base.data[0x7ffff]).toBe(0x55);
    const full = new Uint8Array(0x80000).fill(0x11);
    base.loadCalibration(full);
    expect(base.data[0x6ffff]).toBe(0xaa);
    expect(base.data[0x70000]).toBe(0x11);
    expect(() => base.loadCalibration(new Uint8Array(100))).toThrow();
  });
});

describe.skipIf(!image)("sensor observation signals", () => {
  it("publishes crank edges, cam edges and rotation while the engine turns", () => {
    const { m } = boot();
    const edges: Record<string, number> = { crank_signal: 0, cam_signal: 0, crank_angle_deg: 0 };
    m.hub.onChange((e) => { if (e.id in edges) edges[e.id]!++; });
    m.hub.set("engine_rpm", 1000, "ext");
    m.runFor(200_000); // 200 ms = 3.33 revolutions
    expect(edges.crank_signal).toBeGreaterThan(300); // 58 teeth x 2 edges x 3.3 revs
    expect(edges.cam_signal).toBeGreaterThanOrEqual(2);
    expect(edges.crank_angle_deg).toBeGreaterThan(150);
    expect(m.hub.output("crank_angle_deg")).toBeLessThan(720);
  });
});
