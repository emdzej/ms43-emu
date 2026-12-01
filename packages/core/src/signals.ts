/**
 * Signal hub: the single interface between the emulated ECU and the outside
 * world (plant model, UI, WebSocket clients, test scripts).
 *
 *  - "in" signals are sensor/switch/supply values the ECU reads. A value comes
 *    from the plant model (`plant`) unless an external client has overridden it
 *    (`set` from source "ext"), until it is released.
 *  - "out" signals are actuator/lamp/relay values the ECU drives. Peripheral
 *    models `emit` them with a virtual timestamp.
 *  - "bytes" signals carry raw byte streams (K-line / DS2).
 */
export type SignalDir = "in" | "out";
export type SignalKind = "analog" | "digital" | "pwm" | "frequency" | "angle" | "bytes";

export interface SignalDef {
  id: string;
  dir: SignalDir;
  kind: SignalKind;
  unit?: string;
  min?: number;
  max?: number;
  initial?: number;
  desc?: string;
  /** Connector pin(s) from the wiki pinout, e.g. "X60003/12". */
  pin?: string;
  /** false until a peripheral model actually reads (in) or drives (out) it. */
  bound: boolean;
}

export interface SignalEvent {
  /** Virtual time in microseconds since reset. */
  t: number;
  id: string;
  value: number;
}

export type Listener = (ev: SignalEvent) => void;

export class SignalHub {
  private readonly defs = new Map<string, SignalDef>();
  private readonly plantVal = new Map<string, number>();
  private readonly extVal = new Map<string, number>();
  private readonly outVal = new Map<string, number>();
  private readonly listeners = new Set<Listener>();
  private readonly byteListeners = new Map<string, Set<(data: Uint8Array) => void>>();
  /** Virtual-time source (µs); set by the machine. */
  now: () => number = () => 0;

  define(def: Omit<SignalDef, "bound"> & { bound?: boolean }): void {
    const d: SignalDef = { bound: false, ...def };
    this.defs.set(d.id, d);
    if (d.dir === "in") this.plantVal.set(d.id, d.initial ?? 0);
    else this.outVal.set(d.id, d.initial ?? 0);
  }

  list(): SignalDef[] {
    return [...this.defs.values()];
  }
  def(id: string): SignalDef | undefined {
    return this.defs.get(id);
  }
  /** Mark a signal as backed by a peripheral model. */
  bind(id: string): void {
    const d = this.defs.get(id);
    if (!d) throw new Error(`unknown signal ${id}`);
    d.bound = true;
  }

  // ---- inputs (ECU reads) ------------------------------------------------------
  /** Value the ECU sees: external override if present, else the plant value. */
  get(id: string): number {
    const e = this.extVal.get(id);
    if (e !== undefined) return e;
    const p = this.plantVal.get(id);
    if (p === undefined) throw new Error(`unknown input signal ${id}`);
    return p;
  }

  /** Set an input. source "plant" never overrides an active external value. */
  set(id: string, value: number, source: "plant" | "ext" = "plant"): void {
    const d = this.defs.get(id);
    if (!d || d.dir !== "in") throw new Error(`not an input signal: ${id}`);
    const before = this.get(id);
    if (source === "ext") this.extVal.set(id, value);
    else this.plantVal.set(id, value);
    const after = this.get(id);
    if (after !== before) this.fire({ t: this.now(), id, value: after });
  }

  /** Drop an external override; the plant value applies again. */
  release(id: string): void {
    if (!this.extVal.has(id)) return;
    const before = this.get(id);
    this.extVal.delete(id);
    const after = this.get(id);
    if (after !== before) this.fire({ t: this.now(), id, value: after });
  }

  isOverridden(id: string): boolean {
    return this.extVal.has(id);
  }

  // ---- outputs (ECU drives) ------------------------------------------------------
  emit(id: string, value: number, t: number = this.now()): void {
    const d = this.defs.get(id);
    if (!d || d.dir !== "out") throw new Error(`not an output signal: ${id}`);
    if (this.outVal.get(id) === value) return;
    this.outVal.set(id, value);
    this.fire({ t, id, value });
  }

  output(id: string): number {
    const v = this.outVal.get(id);
    if (v === undefined) throw new Error(`unknown output signal ${id}`);
    return v;
  }

  /** Current value of any signal (input as seen by the ECU, or output). */
  value(id: string): number {
    const d = this.defs.get(id);
    if (!d) throw new Error(`unknown signal ${id}`);
    return d.dir === "in" ? this.get(id) : this.output(id);
  }

  snapshot(): Record<string, number> {
    const o: Record<string, number> = {};
    for (const d of this.defs.values()) if (d.kind !== "bytes") o[d.id] = this.value(d.id);
    return o;
  }

  // ---- change notification -----------------------------------------------------------
  /** Subscribe to every value change (inputs and outputs). Returns unsubscribe. */
  onChange(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private fire(ev: SignalEvent): void {
    for (const l of this.listeners) l(ev);
  }

  // ---- byte streams (K-line) -----------------------------------------------------------
  /** Subscribe to bytes the ECU transmits on a "bytes" output. */
  onBytes(id: string, fn: (data: Uint8Array) => void): () => void {
    let s = this.byteListeners.get(id);
    if (!s) this.byteListeners.set(id, (s = new Set()));
    s.add(fn);
    return () => s!.delete(fn);
  }
  /** Called by a UART model when the ECU transmits. */
  emitBytes(id: string, data: Uint8Array): void {
    for (const l of this.byteListeners.get(id) ?? []) l(data);
  }
  /** Bytes pushed toward the ECU (handled by whoever registered via setByteSink). */
  private sinks = new Map<string, (data: Uint8Array) => void>();
  setByteSink(id: string, fn: (data: Uint8Array) => void): void {
    this.sinks.set(id, fn);
  }
  sendBytes(id: string, data: Uint8Array): void {
    const s = this.sinks.get(id);
    if (!s) throw new Error(`no byte sink for ${id}`);
    s(data);
  }
}
