import type { SignalDef } from '@ms43-emu/core';
import type { FromWorker, OutEvent, ToWorker } from './protocol';
import EmuWorker from './worker?worker';

/** Virtual time of event history kept for the scope, in µs (the widest window the scope offers is 400 ms). */
export const SCOPE_KEEP_US = 600_000;

class Emu {
  phase = $state<'off' | 'loading' | 'on'>('off');
  fileName = $state('');
  calName = $state('');
  /** Script playback position (s) and length, or null when no script runs. */
  script = $state<{ pos: number; total: number } | null>(null);
  /** Number of input changes recorded so far, or null when not recording. */
  recording = $state<number | null>(null);
  /** Called with every chunk of bytes the ECU transmits on the K-line (Web Serial bridge). */
  onEcuBytes: ((d: Uint8Array) => void) | null = null;
  link = $state<{ state: 'off' | 'connecting' | 'open' | 'closed'; url: string; note?: string }>({ state: 'off', url: '' });
  calLoads = $state(0);
  /** Scope window in µs. */
  scopeUs = $state(400_000);
  patchApplied = $state<string | null>(null);
  error = $state<string | null>(null);
  defs = $state.raw<SignalDef[]>([]);
  snap = $state.raw<Record<string, number>>({});
  vt = $state(0);
  ratio = $state(1);
  paused = $state(false);
  /** Inputs the user has taken over from the plant model. */
  overridden = $state<Record<string, boolean>>({});
  klineLog = $state<{ dir: 'tx' | 'rx'; hex: string }[]>([]);
  /** Output edges of the last SCOPE_US of virtual time (not reactive; the scope redraws on `vt`). */
  events: OutEvent[] = [];
  private worker: Worker | null = null;

  private send(m: ToWorker) { this.worker?.postMessage(m); }

  load(file: File, buf: ArrayBuffer, patch: boolean, cal?: { name: string; buf: ArrayBuffer }) {
    this.stop();
    this.error = null;
    this.phase = 'loading';
    this.fileName = file.name;
    this.calName = cal?.name ?? '';
    const w = (this.worker = new EmuWorker());
    w.onmessage = (ev: MessageEvent<FromWorker>) => {
      const m = ev.data;
      if (m.t === 'ready') { this.defs = m.defs; this.patchApplied = m.patchApplied; this.phase = 'on'; }
      else if (m.t === 'frame') {
        this.snap = m.snap; this.vt = m.vt; this.ratio = m.ratio; this.script = m.script; this.recording = m.recording;
        if (m.events.length) this.events = [...this.events, ...m.events];
        const cut = m.vt - SCOPE_KEEP_US;
        if (this.events.length > 0 && this.events[0]!.t < cut) this.events = this.events.filter((e) => e.t >= cut);
      } else if (m.t === 'kline') { this.rx(m.data); this.onEcuBytes?.(m.data); }
      else if (m.t === 'recorded') download('ms43-emu-inputs.csv', m.csv);
      else if (m.t === 'link') this.link = { state: m.state, url: m.url, note: m.note };
      else if (m.t === 'calibration') { this.calLoads++; if (m.reset) this.events = []; }
      else if (m.t === 'error') { this.error = m.message; if (this.phase === 'loading') this.phase = 'off'; }
    };
    w.onerror = (e) => { this.error = e.message || 'worker failed'; this.phase = 'off'; };
    this.send({ t: 'load', image: buf, calibration: cal?.buf, patch });
  }

  private lastRx = 0;
  /** The ECU answers byte by byte: bytes within 60 ms of each other form one line. */
  private rx(d: Uint8Array) {
    const now = performance.now();
    const last = this.klineLog[this.klineLog.length - 1];
    if (last?.dir === 'rx' && now - this.lastRx < 60) this.klineLog = [...this.klineLog.slice(0, -1), { dir: 'rx', hex: `${last.hex} ${hex(d)}` }];
    else this.klineLog = [...this.klineLog.slice(-200), { dir: 'rx', hex: hex(d) }];
    this.lastRx = now;
  }

  stop() {
    this.worker?.terminate();
    this.worker = null;
    this.phase = 'off';
    this.snap = {}; this.vt = 0; this.events = []; this.overridden = {}; this.klineLog = []; this.link = { state: 'off', url: '' }; this.script = null; this.recording = null; this.paused = false;
  }

  /** Swap the calibration region while the ECU runs; `reset` additionally restarts the ECU. */
  loadCalibration(name: string, buf: ArrayBuffer, reset: boolean) { this.calName = name; this.send({ t: 'calibration', data: buf, reset }); }
  playScript(csv: string, loop: boolean) { this.send({ t: 'script', csv, loop }); }
  stopScript() { this.send({ t: 'scriptStop' }); this.script = null; }
  record(on: boolean) { this.send({ t: 'record', on }); if (!on) this.recording = null; }
  connect(url: string) { this.send({ t: 'connect', url }); }
  disconnect() { this.send({ t: 'disconnect' }); this.link = { state: 'off', url: '' }; }
  set(id: string, value: number) { this.overridden[id] = true; this.send({ t: 'set', id, value }); }
  release(id: string) { delete this.overridden[id]; this.send({ t: 'release', id }); }
  start() { this.overridden['engine_rpm'] = true; this.send({ t: 'start' }); }
  reset() { this.events = []; this.send({ t: 'reset' }); }
  pause(p: boolean) { this.paused = p; this.send({ t: 'pause', paused: p }); }
  speed(s: number) { this.send({ t: 'speed', speed: s }); }
  kline(bytes: number[], log = true) {
    if (log) this.klineLog = [...this.klineLog.slice(-200), { dir: 'tx', hex: hex(Uint8Array.from(bytes)) }];
    this.send({ t: 'kline', data: Uint8Array.from(bytes) });
  }
}

function download(name: string, text: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/csv' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export const hex = (d: Uint8Array) => Array.from(d, (b) => b.toString(16).padStart(2, '0')).join(' ');
export const emu = new Emu();
