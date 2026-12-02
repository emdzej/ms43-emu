/// <reference lib="webworker" />
import { Machine, Ms43Image, PATCHES, applyPatch, bindInputs, extractCalibration, HubSession } from '@ms43-emu/core';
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
let ws: WebSocket | null = null;
let session: HubSession | null = null;

function doReset(m: Machine) {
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
  m.hub.onBytes('kline_tx', (d) => post({ t: 'kline', data: d }));
  disconnect();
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
      for (let i = timers.length - 1; i >= 0; i--) if (m.micros() >= timers[i]!.at) timers.splice(i, 1)[0]!.fn();
    }
    if (target - m.micros() > 250_000) resync(); // fell behind: don't try to catch up
    const wallMs = performance.now() - tickStart;
    if (wallMs > 0) lastRatio = lastRatio * 0.9 + 0.1 * ((m.micros() - vStart) / 1000 / wallMs);
    const now = performance.now();
    if (now - lastFrame >= 33) {
      lastFrame = now;
      post({ t: 'frame', vt: m.micros(), ratio: lastRatio, snap: m.hub.snapshot(), events });
      events = [];
    }
  } catch (e) {
    paused = true;
    post({ t: 'error', message: `emulation stopped: ${(e as Error).message}` });
  }
}, 8);
