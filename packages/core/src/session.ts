import { PROTOCOL_VERSION, fromHex, toHex, type ClientMessage, type ServerMessage } from "./protocol.js";
import type { SignalEvent, SignalHub } from "./signals.js";

/** What the host lets a remote peer do to the machine. */
export interface MachineControl {
  pause(): void;
  resume(): void;
  reset(): void;
  isRunning(): boolean;
  /** Current virtual time in µs. */
  now(): number;
}

export interface SessionOptions {
  /** Default flush interval for coalesced updates, ms. */
  flushMs?: number;
  /** Signal ids of the K-line byte streams. */
  klineRx?: string;
  klineTx?: string;
}

const MAX_QUEUE = 100_000;

/**
 * One peer's view of a SignalHub, independent of the transport (Node `ws`, browser WebSocket, ...).
 * The host feeds raw client text into `handle`, calls `flush` on a timer, and ships whatever `send` gets.
 */
export class HubSession {
  private ids: Set<string> | "*" | null = null;
  private events = false;
  private intervalMs: number;
  private lastFlush = 0;
  private dirty = new Map<string, number>();
  private queue: SignalEvent[] = [];
  private offChange: () => void;
  private offTx: () => void;
  private readonly rx: string;

  constructor(
    private readonly hub: SignalHub,
    private readonly ctl: MachineControl,
    private readonly send: (m: ServerMessage) => void,
    private readonly opts: SessionOptions = {},
  ) {
    this.rx = opts.klineRx ?? "kline_rx";
    this.intervalMs = opts.flushMs ?? 20;
    this.offChange = hub.onChange((ev) => {
      if (!this.ids || !this.matches(ev.id)) return;
      if (this.events) { if (this.queue.length < MAX_QUEUE) this.queue.push(ev); } else this.dirty.set(ev.id, ev.value);
    });
    this.offTx = hub.onBytes(opts.klineTx ?? "kline_tx", (data) => send({ type: "kline", data: toHex(data) }));
    send({ type: "hello", version: PROTOCOL_VERSION, signals: hub.list(), values: hub.snapshot(), t: ctl.now(), running: ctl.isRunning() });
  }

  private matches(id: string) { return this.ids === "*" || (this.ids?.has(id) ?? false); }

  /** Deliver pending changes if the subscription interval has elapsed (`nowMs` = any monotonic ms clock). */
  flush(nowMs: number): void {
    if (nowMs - this.lastFlush < this.intervalMs) return;
    this.lastFlush = nowMs;
    if (this.events && this.queue.length) this.send({ type: "events", events: this.queue.splice(0) });
    else if (!this.events && this.dirty.size) {
      this.send({ type: "update", t: this.ctl.now(), values: Object.fromEntries(this.dirty) });
      this.dirty.clear();
    }
  }

  handle(raw: string): void {
    let m: ClientMessage;
    try { m = JSON.parse(raw) as ClientMessage; } catch { this.send({ type: "error", message: "invalid JSON" }); return; }
    const { hub, ctl } = this;
    try {
      switch (m.type) {
        case "set":
          if (typeof m.value !== "number" || !Number.isFinite(m.value)) throw new Error("value must be a finite number");
          hub.set(m.id, m.value, "ext");
          this.send({ type: "ack", id: m.reqId });
          break;
        case "release": hub.release(m.id); break;
        case "subscribe": {
          if (m.ids !== "*") for (const id of m.ids) if (!hub.def(id)) throw new Error(`unknown signal ${id}`);
          this.ids = m.ids === "*" ? "*" : new Set(m.ids);
          this.events = !!m.events;
          this.intervalMs = Math.max(0, m.minIntervalMs ?? this.opts.flushMs ?? 20);
          this.dirty.clear(); this.queue.length = 0;
          const vals: Record<string, number> = {};
          for (const d of hub.list()) if (d.kind !== "bytes" && this.matches(d.id)) vals[d.id] = hub.value(d.id);
          this.send({ type: "update", t: ctl.now(), values: vals });
          break;
        }
        case "unsubscribe": this.ids = null; break;
        case "kline": hub.sendBytes(this.rx, fromHex(m.data)); break;
        case "control":
          if (m.cmd === "pause") ctl.pause();
          else if (m.cmd === "resume") ctl.resume();
          else if (m.cmd === "reset") ctl.reset();
          else throw new Error(`unknown control ${(m as { cmd: string }).cmd}`);
          break;
        default: throw new Error("unknown message type");
      }
    } catch (e) {
      this.send({ type: "error", message: (e as Error).message });
    }
  }

  close(): void { this.offChange(); this.offTx(); }
}
