/// <reference lib="webworker" />
import { Machine, Ms43Image, PATCHES, applyPatch, bindInputs, extractCalibration, HubSession } from '@ms43-emu/core';
import { formatScript, parseScript, type ScriptRow } from './script';
import type { FromWorker, OutEvent, ToWorker } from './protocol';

const post = (m: FromWorker) => (self as unknown as Worker).postMessage(m);

let machine: Machine | null = null;
let inputs: { reload(): void } | null = null;
let paused = false;
let speed = 1;
let wall0 = 0;
let virt0 = 0;
let events: OutEvent[] = [];
let timers: { at: number; fn: () => void }[] = [];
let lastFrame = 0;
let lastRatio = 1;
let script: { rows: ScriptRow[]; i: number; t0: number; loop: boolean } | null = null;
let rec: { t0: number; initial: Record<string, number>; changes: { t: number; id: string; v: number }[] } | null = null;
let ws: WebSocket | null = null;
let session: HubSession | null = null;

/** Apply every script row that is due; at the end either restart (loop) or finish. */
function stepScript(m: Machine) {
  const sc = script!;
  const rel = (m.micros() - sc.t0) / 1e6;
  while (sc.i < sc.rows.length && sc.rows[sc.i]!.t <= rel) {
    for (const [id, v] of sc.rows[sc.i]!.set) m.hub.set(id, v, 'ext');
    sc.i++;
  }
  if (sc.i >= sc.rows.length) { if (sc.loop && sc.rows.length) { sc.i = 0; sc.t0 = m.micros(); } else script = null; }
}

function doReset(m: Machine) {
  script = null; rec = null;
  m.reset(); m.hub.set('terminal15', 1, 'ext'); timers = []; events = []; resync();
}

/**
 * Bridge to an external program: the page opens the connection, but speaks the *server* side of the
 * WebSocket protocol (it holds the ECU), so the peer sees `hello` first and then sends set/subscribe/kline.
 */
function connect(url: string) {
  const m = machine;
  if (!m) return;
  disconnect();
  post({ t: 'link', state: 'connecting', url });
  let sock: WebSocket;
  try { sock = new WebSocket(url); } catch (e) { post({ t: 'link', state: 'closed', url, note: (e as Error).message }); return; }
  ws = sock;
  sock.onopen = () => {
    session = new HubSession(m.hub, {
      pause: () => { paused = true; },
      resume: () => { paused = false; resync(); },
      reset: () => doReset(m),
      isRunning: () => !paused,
      now: () => m.micros(),
    }, (msg) => { if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(msg)); });
    post({ t: 'link', state: 'open', url });
  };
  sock.onmessage = (ev) => { if (typeof ev.data === 'string') session?.handle(ev.data); };
  let failed = false;
  sock.onerror = () => { failed = true; };
  sock.onclose = () => {
    if (ws !== sock) return; // closed on purpose
    session?.close(); session = null; ws = null;
    post({ t: 'link', state: 'closed', url, note: failed ? 'connection failed (is the peer listening, and is the URL ws:// or wss://?)' : 'closed by peer' });
  };
}

function disconnect() {
  const s = ws;
  ws = null;
  session?.close(); session = null;
  s?.close();
}

setInterval(() => session?.flush(performance.now()), 10);

const resync = () => {
  wall0 = performance.now();
  virt0 = machine?.micros() ?? 0;
};

function load(image: ArrayBuffer, calibration: ArrayBuffer | undefined, patch: boolean) {
  let bytes: Uint8Array = new Uint8Array(image);
  let applied: string | null = null;
  if (patch) {
    const p = PATCHES['immo-bypass'];
    if (!p) throw new Error('patch not available');
    bytes = applyPatch(bytes, p);
    applied = p.title;
  }
  const img = new Ms43Image(bytes);
  if (calibration) img.loadCalibration(extractCalibration(new Uint8Array(calibration)));
  const m = new Machine(img);
  inputs = bindInputs(m);
  m.hub.set('terminal15', 1, 'ext');
  m.hub.set('cam_phase_deg', 258, 'ext');
  m.hub.onChange((e) => {
    if (m.hub.def(e.id)?.dir === 'out' && events.length < 8000) events.push({ t: e.t, id: e.id, v: e.value });
  });
  m.hub.onChange((e) => {
    if (rec && m.hub.def(e.id)?.dir === 'in' && m.hub.def(e.id)?.kind !== 'bytes') rec.changes.push({ t: (e.t - rec.t0) / 1e6, id: e.id, v: e.value });
  });
  m.hub.onBytes('kline_tx', (d) => post({ t: 'kline', data: d }));
  disconnect();
  script = null; rec = null;
  machine = m;
  timers = [];
  events = [];
  resync();
  post({ t: 'ready', defs: m.hub.list(), patchApplied: applied });
}

self.onmessage = (ev: MessageEvent<ToWorker>) => {
  const msg = ev.data;
  try {
    if (msg.t === 'load') return load(msg.image, msg.calibration, msg.patch);
    const m = machine;
    if (!m) return;
    switch (msg.t) {
      case 'calibration':
        // flash is read live from the image, so the firmware sees the new calibration on its next read;
        // a reset makes it re-initialise everything it cached in RAM from the calibration
        m.image.loadCalibration(extractCalibration(new Uint8Array(msg.data)));
        inputs?.reload();
        if (msg.reset) doReset(m);
        post({ t: 'calibration', reset: msg.reset });
        break;
      case 'set': m.hub.set(msg.id, msg.value, 'ext'); break;
      case 'release': m.hub.release(msg.id); break;
      case 'start':
        // cranking from the key-on state, then hand over to the idle speed
        m.hub.set('engine_rpm', 250, 'ext');
        timers.push({ at: m.micros() + 1_500_000, fn: () => m.hub.set('engine_rpm', 800, 'ext') });
        break;
      case 'kline': m.hub.sendBytes('kline_rx', msg.data); break;
      case 'pause': paused = msg.paused; if (!paused) resync(); break;
      case 'speed': speed = msg.speed; resync(); break;
      case 'reset': doReset(m); break;
      case 'script': {
        const rows = parseScript(msg.csv, m.hub.list());
        script = { rows, i: 0, t0: m.micros(), loop: msg.loop };
        break;
      }
      case 'scriptStop': script = null; break;
      case 'record': {
        const cols = m.hub.list().filter((d) => d.dir === 'in' && d.kind !== 'bytes').map((d) => d.id);
        if (msg.on) rec = { t0: m.micros(), initial: Object.fromEntries(cols.map((id) => [id, m.hub.value(id)])), changes: [] };
        else if (rec) {
          post({ t: 'recorded', csv: formatScript(cols, rec.initial, rec.changes), rows: rec.changes.length });
          rec = null;
        }
        break;
      }
      case 'connect': connect(msg.url); break;
      case 'disconnect': disconnect(); break;
    }
  } catch (e) {
    post({ t: 'error', message: (e as Error).message });
  }
};

// Pace virtual time against the wall clock, never spending more than ~12 ms per tick;
// if the host is too slow the ratio drops below 1 instead of the page freezing.
setInterval(() => {
  const m = machine;
  if (!m || paused) return;
  try {
    const tickStart = performance.now();
    const target = virt0 + (tickStart - wall0) * 1000 * speed;
    const vStart = m.micros();
    while (m.micros() < target && performance.now() - tickStart < 12) {
      m.runFor(1000);
      if (script) stepScript(m);
      for (let i = timers.length - 1; i >= 0; i--) if (m.micros() >= timers[i]!.at) timers.splice(i, 1)[0]!.fn();
    }
    if (target - m.micros() > 250_000) resync(); // fell behind: don't try to catch up
    const wallMs = performance.now() - tickStart;
    if (wallMs > 0) lastRatio = lastRatio * 0.9 + 0.1 * ((m.micros() - vStart) / 1000 / wallMs);
    const now = performance.now();
    if (now - lastFrame >= 33) {
      lastFrame = now;
      post({ t: 'frame', vt: m.micros(), ratio: lastRatio, snap: m.hub.snapshot(), events, script: script ? { pos: (m.micros() - script.t0) / 1e6, total: script.rows[script.rows.length - 1]?.t ?? 0 } : null, recording: rec ? rec.changes.length : null });
      events = [];
    }
  } catch (e) {
    paused = true;
    post({ t: 'error', message: `emulation stopped: ${(e as Error).message}` });
  }
}, 8);
