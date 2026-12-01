import { afterEach, describe, expect, it } from "vitest";
import { SignalHub, defineMs43Signals } from "@ms43-emu/core";
import { serveHub } from "../src/index.js";

async function setup() {
  const hub = new SignalHub();
  defineMs43Signals(hub);
  let running = true;
  const received: Uint8Array[] = [];
  hub.setByteSink("kline_rx", (d) => received.push(d));
  const srv = await serveHub(hub, {
    pause: () => { running = false; }, resume: () => { running = true; }, reset: () => {},
    isRunning: () => running, now: () => 1234,
  }, { port: 0, flushMs: 5 });
  return { hub, srv, received, isRunning: () => running };
}

async function connect(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const msgs: any[] = [];
  const waiters: ((m: any) => boolean)[] = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    msgs.push(m);
  };
  await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error("ws error")); });
  const waitFor = async (pred: (m: any) => boolean, ms = 1000) => {
    const end = Date.now() + ms;
    for (;;) {
      const f = msgs.find(pred);
      if (f) return f;
      if (Date.now() > end) throw new Error("timeout waiting for message");
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  void waiters;
  return { ws, msgs, waitFor };
}

let open: { srv: Awaited<ReturnType<typeof setup>>["srv"] } | undefined;
afterEach(async () => { await open?.srv.close(); open = undefined; });

describe("websocket hub", () => {
  it("sends a hello with the signal catalogue and current values", async () => {
    const s = await setup(); open = s;
    const c = await connect(s.srv.port());
    const hello = await c.waitFor((m) => m.type === "hello");
    expect(hello.version).toBe(1);
    expect(hello.signals.some((d: any) => d.id === "coolant_temp_c")).toBe(true);
    expect(hello.values.battery_v).toBeCloseTo(13.8);
    c.ws.close();
  });

  it("external set overrides the plant value; release restores it", async () => {
    const s = await setup(); open = s;
    s.hub.set("coolant_temp_c", 20, "plant");
    const c = await connect(s.srv.port());
    c.ws.send(JSON.stringify({ type: "set", id: "coolant_temp_c", value: 90, reqId: 1 }));
    await c.waitFor((m) => m.type === "ack" && m.id === 1);
    expect(s.hub.get("coolant_temp_c")).toBe(90);
    s.hub.set("coolant_temp_c", 25, "plant"); // plant cannot override
    expect(s.hub.get("coolant_temp_c")).toBe(90);
    c.ws.send(JSON.stringify({ type: "release", id: "coolant_temp_c" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(s.hub.get("coolant_temp_c")).toBe(25);
    c.ws.close();
  });

  it("streams output changes (coalesced) and per-change events", async () => {
    const s = await setup(); open = s;
    const a = await connect(s.srv.port());
    const b = await connect(s.srv.port());
    a.ws.send(JSON.stringify({ type: "subscribe", ids: ["fan_pwm", "inj_1"] }));
    b.ws.send(JSON.stringify({ type: "subscribe", ids: ["inj_1"], events: true }));
    await a.waitFor((m) => m.type === "update");
    await new Promise((r) => setTimeout(r, 30));
    s.hub.emit("inj_1", 1, 100);
    s.hub.emit("inj_1", 0, 2100);
    s.hub.emit("fan_pwm", 50, 2200);
    const ev = await b.waitFor((m) => m.type === "events");
    expect(ev.events).toEqual([
      { t: 100, id: "inj_1", value: 1 },
      { t: 2100, id: "inj_1", value: 0 },
    ]);
    const up = await a.waitFor((m) => m.type === "update" && m.values.fan_pwm === 50);
    expect(up.values.fan_pwm).toBe(50);
    a.ws.close(); b.ws.close();
  });

  it("relays K-line bytes both ways and rejects bad requests", async () => {
    const s = await setup(); open = s;
    const c = await connect(s.srv.port());
    c.ws.send(JSON.stringify({ type: "kline", data: "12040016" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(Buffer.from(s.received[0]!).toString("hex")).toBe("12040016");
    s.hub.emitBytes("kline_tx", Uint8Array.from([0x12, 0x04, 0x00, 0x16]));
    const m = await c.waitFor((x) => x.type === "kline");
    expect(m.data).toBe("12040016");
    c.ws.send(JSON.stringify({ type: "set", id: "inj_1", value: 1 }));
    const err = await c.waitFor((x) => x.type === "error");
    expect(err.message).toMatch(/not an input/);
    c.ws.send(JSON.stringify({ type: "control", cmd: "pause" }));
    await new Promise((r) => setTimeout(r, 30));
    expect(s.isRunning()).toBe(false);
    c.ws.close();
  });
});
