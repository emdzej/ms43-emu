# ms43-emu

In-browser emulator of the Siemens MS43 DME (C167 firmware emulation) for tune/patch testing.
Design: [DESIGN.md](DESIGN.md).

Status: the stock 430069 firmware boots on the emulated C167, answers DS2, decodes driven sensor
inputs, synchronises on a driven 60-2 crank + cam signal, reports engine speed correctly and fires
the six ignition coils in order 1-5-3-6-2-4 (with the community immobiliser-bypass patch applied in
memory) and the six injectors (active low on P2.0..P2.5, same order). The supervision module is
modelled as the SPI master the firmware expects, and a PWM module drives the 5 ms control task that
releases the start-up fuel cut. See [DESIGN.md](DESIGN.md) section 11.

No firmware is bundled or committed. Point `MS43_IMAGE` at your own 512 KB image:

```bash
pnpm install
pnpm build   # the CLI imports the built core
MS43_IMAGE=/path/to/430069.bin pnpm --filter @ms43-emu/cli start info
pnpm test
```

## Run it

```bash
export MS43_IMAGE=/path/to/stock-430069-512KB.bin
pnpm --filter @ms43-emu/cli start info            # fingerprint
pnpm --filter @ms43-emu/cli start run 40000000    # headless run, last instructions + unmodelled accesses
pnpm --filter @ms43-emu/cli start serve 8765      # real-time ECU + WebSocket signal hub (127.0.0.1)
PATCHES=immo-bypass pnpm --filter @ms43-emu/cli start serve   # same, with the community patch applied in memory
MS43_IMAGE=... C166DIS=../c166dis pnpm test       # unit tests + firmware end-to-end + decoder diff
```

## Feeding inputs and reading outputs

Everything the ECU senses or drives is a named **signal** with a unit and range. There are three ways in,
all on the same signal hub: the browser UI, the WebSocket server, and the TypeScript library.

### Inputs (you drive them, engineering units)

You give physical values; the emulator turns them into what the ECU pin sees (ADC voltage through the
image's own sensor curves, port levels, crank/cam edges). Values are filtered by the firmware, so allow a
few seconds for a changed temperature to settle.

| Signal | Unit | Meaning |
|---|---|---|
| `engine_rpm` | rpm | Turns the 60-2 crank wheel generator; 0 = engine stopped |
| `cam_phase_deg` | ° | Crank angle of the cam rising edge (default 258) |
| `battery_v`, `terminal15` | V, 0/1 | Supply and ignition switch |
| `coolant_temp_c`, `intake_temp_c` | °C | NTC sensors |
| `airflow_kgh` | kg/h | HFM mass air flow |
| `throttle_pct`, `pedal_pct` | % | Throttle and pedal, both tracks derived |
| `lambda_pre_b1_v` .. `lambda_post_b2_v` | V | O2 sensors, before and after cat, both banks |
| `brake_switch`, `brake_test_switch` | 0/1 | Brake light switches |

Other catalogue entries (`clutch_switch`, `ac_request`, `knock_*`, `ambient_pressure_kpa`, ...) exist but
are not wired to a peripheral yet. The `bound` flag in the signal list says which ones the emulator really
uses; the web UI dims the others. A start is: `terminal15 = 1`, `engine_rpm = 250` for about 1.5 s
(cranking), then `engine_rpm = 800`. Without the immobiliser-bypass patch the firmware keeps injection and
ignition off.

### Outputs (the ECU drives them)

| Signal | Meaning |
|---|---|
| `inj_1`..`inj_6` | Injectors, 1 = open (pins `P2.0`..`P2.5`, active low) |
| `ign_1`..`ign_6` | Ignition coils, 1 = dwell, falling edge = spark (`P2.6`..`P2.11`); firing order 1-5-3-6-2-4 |
| `crank_signal`, `cam_signal`, `crank_angle_deg` | What the sensors present to the ECU, and engine rotation (0-720°), for scopes |
| `idle_valve`, `pwm_0`..`pwm_3` | PWM module duty % |
| `main_relay`, `fuel_pump_relay`, `fan_pwm`, `vanos_*`, `purge_valve`, `mil_lamp`, `ac_clutch`, ... | Defined, bound only where the signal list says so |
| `pin.P2.6` etc. | Raw port pins |
| `kline_rx` / `kline_tx` | DS2 bytes toward / from the ECU |

Every change carries a virtual-time stamp in microseconds since ECU reset, so edges are exact regardless of
how fast the emulator runs.

### Browser

Open the app, pick a base image (and optionally a separate calibration), boot. The left column are the input
sliders and switches (the ↺ button hands a signal back to the plant model), the right shows the outputs,
a scope (crank, cam, rotation, injectors, coils) and a DS2 console. **Load calibration...** swaps the
calibration region while the ECU runs.

### WebSocket (protocol v1, JSON)

```bash
PATCHES=immo-bypass MS43_IMAGE=/path/to/430069.bin pnpm --filter @ms43-emu/cli start serve 8765   # ws://127.0.0.1:8765
```

It binds to 127.0.0.1 only: there is no authentication. Client -> server: `set {id,value}` (override an
input until `release {id}`), `subscribe {ids|"*", events?, minIntervalMs?}`, `kline {data: hex}` (bytes
toward the ECU, e.g. `12040016` = DS2 IDENT), `control {cmd: pause|resume|reset}`. Server -> client:
`hello` (every signal with units, ranges and `bound`, plus current values), `update` (coalesced latest
values), `events` (every change with its timestamp, when subscribed with `events: true`), `kline`
(hex from the ECU), `error`, `ack`.

```js
import WebSocket from "ws";   // or the browser's WebSocket
const ws = new WebSocket("ws://127.0.0.1:8765");
const send = (m) => ws.send(JSON.stringify(m));
ws.on("open", () => {
  send({ type: "subscribe", ids: ["engine_rpm", "inj_1", "ign_1", "crank_angle_deg"], events: true });
  send({ type: "set", id: "terminal15", value: 1 });
  send({ type: "set", id: "engine_rpm", value: 250 });                 // crank...
  setTimeout(() => send({ type: "set", id: "engine_rpm", value: 800 }), 1500); // ...then idle
  send({ type: "set", id: "coolant_temp_c", value: 90 });
});
ws.on("message", (d) => {
  const m = JSON.parse(d);
  if (m.type === "events") for (const e of m.events) console.log(e.t, e.id, e.value);
});
```

### Connect from the browser

The web UI can also stream its ECU to your own program: **Connect** panel, enter a URL, press Connect.
The roles are inverted compared with `serve`: your program runs the WebSocket **server**, the page
connects to it and then behaves as the ECU side of the same protocol (it sends `hello`, `update`/`events`
and `kline`, and obeys `set`, `release`, `subscribe`, `kline` and `control`). Minimal peer:

```js
import { WebSocketServer } from "ws";
new WebSocketServer({ port: 9000 }).on("connection", (ws) => {
  const send = (m) => ws.send(JSON.stringify(m));
  ws.on("message", (raw) => {
    const m = JSON.parse(raw);
    if (m.type === "hello") {                      // every signal, units, ranges, current values
      send({ type: "subscribe", ids: ["inj_1", "ign_1"], events: true });
      send({ type: "set", id: "engine_rpm", value: 800 });
      send({ type: "kline", data: "12040016" });   // DS2 IDENT
    } else if (m.type === "events") console.log(m.events);
    else if (m.type === "kline") console.log("DS2 reply", m.data);
  });
});
```

The page is served over https, so browsers only allow `ws://` to `localhost` (Safari may block even that);
any other host needs `wss://`. Drive the ECU from a script, a bench rig or a test harness this way
without running the CLI. Values you `set` show up in the UI as well.

### Real DS2 tester over a serial adapter

**Serial K-line** in the Connect section uses Web Serial (Chrome/Edge on desktop) to bridge a USB serial or
K-line adapter to the emulated ECU: 9600 baud, 8E1. Bytes from the adapter go to the ECU's K-line input,
the ECU's replies are written back, frames pass through untouched (your tool supplies its own checksum).
A real K-line is one wire, so the tester normally hears its own bytes; if your adapter does not echo,
tick "echo requests back". Everything also appears in the K-line console. Tested against a mocked port;
not yet with a physical adapter and tester.

### Scripted inputs: replay and record

**Input script** plays a CSV against the ECU's own clock, so runs are repeatable at any emulation speed:

```csv
# t = seconds of ECU time since Play; empty cell = leave the input unchanged
t,terminal15,engine_rpm,coolant_temp_c,throttle_pct
0,1,250,20,0
1.5,,800,,
6,,,,15
8,,,,0
10,,,90,
```

Columns are any input signal ids (see the table above); `loop` restarts the script when it ends.
**Record inputs** captures every input change (sliders, WebSocket `set`, scripts) with its ECU time
and downloads it in the same format: one row with all inputs at t=0, then one row per change.

### Library

```ts
import { Machine, Ms43Image, bindInputs, PATCHES, applyPatch } from "@ms43-emu/core";
const m = new Machine(new Ms43Image(applyPatch(bytes, PATCHES["immo-bypass"]!)));
const inputs = bindInputs(m);                 // wire hub signals to ADC pins and switches
m.hub.set("terminal15", 1, "ext");            // inputs
m.hub.set("engine_rpm", 800, "ext");
m.hub.onChange((e) => { if (e.id.startsWith("inj_")) console.log(e.t, e.id, e.value); }); // outputs
m.runFor(2_000_000);                          // advance 2 s of virtual time
m.hub.output("ign_1");                        // latest output value
m.hub.sendBytes("kline_rx", Uint8Array.from([0x12, 0x04, 0x00, 0x16])); // DS2 IDENT
```

`runFor` advances virtual time only; pacing against the wall clock is the host's job (the browser worker
and `serve` both do it). Calibration swap at runtime: `m.image.loadCalibration(bytes)` then
`inputs.reload()` to re-read the sensor curves.

## License

MS43-EMU is dual-licensed:

- **[GNU AGPL-3.0](LICENSE)**, free. Use, change and share it, commercially too, as long as anyone who gets a modified
  version, or uses it over a network, can get its full source under the AGPL. Keep the attribution in
  [NOTICE.md](NOTICE.md): "Based on MS43-EMU by Michał Jaskólski (https://emdzej.pl)".
- **A commercial licence** for closed-source products and services: see [COMMERCIAL.md](COMMERCIAL.md).

Contributions are accepted under the terms in [CONTRIBUTING.md](CONTRIBUTING.md). No firmware is included or licensed
by this project.
