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

## Signals and WebSocket (protocol v1, JSON)

Every input/output is a named signal (`hello` lists them, with units, ranges and `bound` = whether a
peripheral model really uses it). Server -> client: `hello`, `update` (coalesced), `events` (every
change with a virtual-time stamp), `kline` (hex bytes from the ECU), `error`, `ack`. Client -> server:
`set {id,value}` (override an input until `release {id}`), `subscribe {ids|"*", events?, minIntervalMs?}`,
`kline {data: hex}` (bytes toward the ECU, e.g. `12040016` = DS2 IDENT), `control {pause|resume|reset}`.
Ignition coils appear as `ign_1`..`ign_6` (1 = dwell, falling edge = spark); raw port pins as `pin.P2.6`
etc. Drive `engine_rpm` (and `cam_phase_deg`, default 258) to turn the engine; `inj_1`..`inj_6` are the injectors (1 = open, active low on `P2.0`..`P2.5`, firing order 1-5-3-6-2-4). Sensor values are filtered by the firmware, so allow a few
seconds for a changed temperature to settle.

## License

MIT, see [LICENSE](LICENSE). No firmware is included or licensed by this project.
