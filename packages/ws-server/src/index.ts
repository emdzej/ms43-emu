import { WebSocketServer, type WebSocket } from "ws";
import {
  PROTOCOL_VERSION, fromHex, toHex,
  type ClientMessage, type ServerMessage, type SignalEvent, type SignalHub,
} from "@ms43-emu/core";

export interface MachineControl {
  pause(): void;
  resume(): void;
  reset(): void;
  isRunning(): boolean;
  /** Current virtual time in µs. */
  now(): number;
}

export interface ServeOptions {
  port: number;
  host?: string;
  /** Default flush interval for coalesced updates. */
  flushMs?: number;
  /** Signal id used for the K-line streams. */
  klineRx?: string;
  klineTx?: string;
}

interface Client {
  ws: WebSocket;
  ids: Set<string> | "*" | null;
  events: boolean;
  intervalMs: number;
  lastFlush: number;
  dirty: Map<string, number>; // coalesced
  queue: SignalEvent[]; // events mode
}

const MAX_QUEUE = 100_000;

/**
 * Expose a SignalHub (and the K-line byte streams) over WebSocket.
 * Binds to 127.0.0.1 by default: the ECU emulator has no authentication.
 */
export async function serveHub(hub: SignalHub, ctl: MachineControl, opts: ServeOptions) {
  const rx = opts.klineRx ?? "kline_rx";
  const tx = opts.klineTx ?? "kline_tx";
  const wss = new WebSocketServer({ port: opts.port, host: opts.host ?? "127.0.0.1" });
  const clients = new Set<Client>();
  const send = (c: Client, m: ServerMessage) => {
    if (c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(m));
  };

  const matches = (c: Client, id: string) => c.ids === "*" || (c.ids?.has(id) ?? false);

  const offChange = hub.onChange((ev) => {
    for (const c of clients) {
      if (!c.ids || !matches(c, ev.id)) continue;
      if (c.events) {
        if (c.queue.length < MAX_QUEUE) c.queue.push(ev);
      } else c.dirty.set(ev.id, ev.value);
    }
  });
  const offTx = hub.onBytes(tx, (data) => {
    for (const c of clients) send(c, { type: "kline", data: toHex(data) });
  });

  const flush = () => {
    const nowMs = Date.now();
    for (const c of clients) {
      if (nowMs - c.lastFlush < c.intervalMs) continue;
      c.lastFlush = nowMs;
      if (c.events && c.queue.length) {
        send(c, { type: "events", events: c.queue.splice(0) });
      } else if (!c.events && c.dirty.size) {
        send(c, { type: "update", t: ctl.now(), values: Object.fromEntries(c.dirty) });
        c.dirty.clear();
      }
    }
  };
  const timer = setInterval(flush, Math.min(opts.flushMs ?? 20, 20));

  wss.on("connection", (ws) => {
    const c: Client = {
      ws, ids: null, events: false, intervalMs: opts.flushMs ?? 20,
      lastFlush: 0, dirty: new Map(), queue: [],
    };
    clients.add(c);
    send(c, {
      type: "hello", version: PROTOCOL_VERSION, signals: hub.list(),
      values: hub.snapshot(), t: ctl.now(), running: ctl.isRunning(),
    });
    ws.on("close", () => clients.delete(c));
    ws.on("message", (raw) => {
      let m: ClientMessage;
      try {
        m = JSON.parse(raw.toString()) as ClientMessage;
      } catch {
        send(c, { type: "error", message: "invalid JSON" });
        return;
      }
      try {
        switch (m.type) {
          case "set": {
            if (typeof m.value !== "number" || !Number.isFinite(m.value)) throw new Error("value must be a finite number");
            hub.set(m.id, m.value, "ext");
            send(c, { type: "ack", id: m.reqId });
            break;
          }
          case "release": hub.release(m.id); break;
          case "subscribe": {
            if (m.ids !== "*") for (const id of m.ids) if (!hub.def(id)) throw new Error(`unknown signal ${id}`);
            c.ids = m.ids === "*" ? "*" : new Set(m.ids);
            c.events = !!m.events;
            c.intervalMs = Math.max(0, m.minIntervalMs ?? opts.flushMs ?? 20);
            c.dirty.clear(); c.queue.length = 0;
            // send current values of the subscribed signals immediately
            const vals: Record<string, number> = {};
            for (const d of hub.list()) if (d.kind !== "bytes" && matches(c, d.id)) vals[d.id] = hub.value(d.id);
            send(c, { type: "update", t: ctl.now(), values: vals });
            break;
          }
          case "unsubscribe": c.ids = null; break;
          case "kline": hub.sendBytes(rx, fromHex(m.data)); break;
          case "control":
            if (m.cmd === "pause") ctl.pause();
            else if (m.cmd === "resume") ctl.resume();
            else if (m.cmd === "reset") ctl.reset();
            else throw new Error(`unknown control ${(m as { cmd: string }).cmd}`);
            break;
          default: throw new Error(`unknown message type`);
        }
      } catch (e) {
        send(c, { type: "error", message: (e as Error).message });
      }
    });
  });

  await new Promise<void>((res) => wss.once("listening", () => res()));
  return {
    wss,
    port: () => (wss.address() as { port: number }).port,
    close: () =>
      new Promise<void>((res) => {
        clearInterval(timer); offChange(); offTx();
        for (const c of clients) c.ws.terminate();
        wss.close(() => res());
      }),
  };
}
