# ms43-emu: in-browser MS43 DME emulator (design)

_Draft 2026-12-01. Scope: MS43 only. MS42 and BMS46 come after, see "Reuse"._

## 1. Goal and non-goals

**Goal:** a browser page where you load *your own* MS43 `.bin`, "power on" a virtual DME, and drive it like a bench rig:

- Set sensor inputs (RPM, throttle/pedal, coolant/intake temperature, airflow, battery voltage, lambda, switches).
- See outputs (injector and ignition pulses, relays, VANOS, idle valve, fan, lambda heaters) on a scope and a pinout panel.
- Talk to it over **DS2** (K-line) with the same telegrams INPA and nfsx send, including read memory, live-data blocks, fault memory and the flash sequence.
- Watch calibration maps being read live (XDF names, hot-cell highlight).

**Non-goals (v1):** cycle-accurate timing, emulating the EWS 3 / DME handshake algorithm (it isn't documented, see risks), a full vehicle model (EGS, DSC, cluster beyond a CAN stub), flashing a real ECU from the emulator, shipping firmware.

## 2. Key decision: two engines, one shell

The wiki gives us two very different starting points. They share the same UI, DS2 transport and plant model, so we build both behind one interface.

| | **Tier 1: behavioural ECU** | **Tier 2: firmware ECU** |
|---|---|---|
| What runs | A TypeScript model of what the ECU *does* (DS2 server, fault memory, live-data blocks, simplified engine-control math using XDF maps) | The real 512 KB image on an emulated **C167** (C166 core) with peripherals |
| Needs a `.bin` | Optional (only for map values, idents, checksums) | Yes |
| Data source | `sgbd_jobs.json` (230 jobs, telegrams, result layouts), `fault_codes.json` (168), `pinout.json`, `xdf_*.json`, `ms43_checksum.py` | Above, plus `memory-map.md`, `code_refs.json`, c166dis, nfsx flash driver |
| Fidelity | Looks right, isn't the real code | The real code, so tune/patch effects show up |
| Effort / risk | Low / low | High / **peripheral semantics are not documented** |
| Value | INPA/nfsx/UI development without a car; teaching | Test a tune or patch before a car; reverse-engineering aid |

**Decision (2026-12-01): the goal is tune/patch testing, so Tier 2 (real firmware) is the product and is built from the start.** A behavioural model can't tell you what a changed map or a patched routine does, so there is no standalone "Tier 1 ECU". What remains of Tier 1 is only the scaffolding the firmware needs anyway: the virtual K-line, plant model, UI, flash model and wiki-derived assets. DS2 answers come from the firmware itself; the SGBD job table becomes a *test oracle*, not an implementation.

The cost: the wiki is explicit that no page names the C167 port or peripheral behind any pin (`pinout.md`), and the RAM layout is unmapped (only the calibration region is catalogued). Tier 2 is therefore an iterative reverse-engineering loop (section 6.3), not a build-to-spec task, and the first milestones are about getting the firmware to boot, not about UI.

### What "tune/patch testing" requires of the emulator
- **Hot-swappable calibration/program:** load a `.bin`, or apply an XDF edit / patchlist entry on top of it, and restart in <1 s. Checksums are recomputed with the `ms43_checksum.py` logic (6 checksums) or deliberately left broken to test the ECU's reaction.
- **A/B runs:** identical scenario + identical seed against baseline and modified image; diff the output traces (injection pulse width and timing per cylinder, ignition angle, idle valve duty, VANOS, fuel cut, fault set).
- **Observability of internals:** RAM watch by address (and later by name), DS2 live blocks, map-cell hit counts, so "did my edit actually get used, and where" is answerable.
- **Fidelity where it matters:** the *numbers* the firmware computes (fuel, ignition, torque, lambda trims) come for free from running its code; the emulator only has to deliver correct inputs and honest timing at the capture/compare units. Absolute plant realism matters less than closed-loop stability and repeatability.
- **Patch validation:** run patchlist items (e.g. the EWS-delete code at ECU `0xD3BF8`) and check they execute and don't trap; flag writes to unexpected regions.
- **Honest limits:** the plant is a model, not a car. Results are "what the firmware does for these inputs", not a dyno. Don't use it as the sole check before a car/dyno.

## 3. Architecture

```
┌────────────────────────────── Main thread (UI) ──────────────────────────────┐
│ Bench panel │ Pinout/IO view │ Scope │ DS2 console │ Map viewer │ Fault list │
└──────▲───────────────────────────────────────────────────▲───────────────────┘
       │ SharedArrayBuffer (inputs/outputs ring) + postMessage (control)
┌──────┴──────────────── Worker: sim core ──────────────────────────────────────┐
│  Plant model ──► Pin/ADC/capture signals ──► [ ECU engine: Tier1 | Tier2 ] │
│  (engine, sensors,                              │                              │
│   wheels, battery)       ◄── outputs (inj, ign, relays, PWM) ◄─────────────────┘
│                                                  │
│  DS2 transport (virtual K-line) ◄──► ECU UART    │  CAN stub  │  EWS stub
└──────────────────────────────────────────────────────────────────────────────┘
        ▲ optional: Web Serial / WebSocket bridge to a real K-line adapter or to nfsx
```

- **Language:** TypeScript (matches nfsx/ediabasx, so DS2 framing and the flash protocol can be shared as packages). The hot loop of the C166 interpreter may move to Rust→WASM later; start in TS and measure. A C167 at ~20 MHz is ~5–10 MIPS effective, which a TS interpreter with a decoded-instruction cache should reach in a worker.
- **Determinism:** the core advances in fixed virtual-time slices (e.g. 100 µs) from a single scheduler; wall-clock only paces it. This makes traces replayable and tests reliable.
- **Privacy/licensing:** the `.bin` stays in the browser (File API → IndexedDB), is never uploaded, and never goes into the repo (matches `*.bin` gitignore and the ISN-redaction rule). The UI masks ISN/VIN by default.

## 4. Shared components

### 4.1 Virtual DS2 / K-line
- Frame model `[ADDR=0x12][LEN][CMD…][XOR]`, 9600 8E1, half-duplex echo (the wiki notes every byte echoes), baud switch via `0x91` (19200/38400/62500/125000). Reuse nfsx's framing.
- Byte-timed UART so INPA-style timeouts (`xsetpar` 2000/100/20 ms) behave.
- Transports: in-page client (built-in console), **WebSocket** (so desktop nfsx/EDIABAS-like tools can connect), **Web Serial** pass-through (real adapter ⇄ emulator, or emulator ⇄ real ECU for comparison).
- **Golden tests** come for free: for each of the 230 jobs in `sgbd_jobs.json`, send the request telegram, check status byte and result layout.

### 4.2 Plant model (sensors → electrical signals)
Inputs the ECU needs, from `pinout.json` (X60001–X60005, 134 pins) and the map catalogue (`sensor-definitions`, `airflow-meter`, `throttle`, `crankshaft`, `coolant-temperature`, …):

| Signal | Model |
|---|---|
| Crank (60-2 wheel) + cam | Event generator driven by simulated RPM; crank-fault injection (missing tooth, noise) |
| Airflow (HFM), intake temp, coolant temp, ambient | Voltage/NTC curves **inverted from the XDF sensor-definition maps**, so the ECU decodes what we meant to feed |
| Throttle (EDK) + pedal | Dual-track redundant potentiometers (plausibility faults are testable) |
| Lambda ×4 (2 pre, 2 post) | Narrowband voltage with simple lag; heater current feedback |
| Knock sensors | Noise injection per cylinder |
| Battery / terminal 15 / 30 | Voltage source with crank sag; power-on sequencing via main relay |
| Switches | Brake, clutch, A/C, cruise (MFL), gear |
| Vehicle speed, CAN | Speed signal; PT-CAN stub for ASC/DSC torque request, EGS, cluster |
| Engine | 1-DOF inertia: torque from ECU-commanded fuel/ignition/airflow → RPM; load from throttle and a simple VE table. Closed loop with the ECU's outputs so idle control and fuel cut actually behave |

Outputs observed: 6 injectors, 6 coils, main relay, fuel pump relay, e-fan, VANOS solenoids, idle actuator (ADV), DISA, purge, secondary-air pump, lambda heaters, A/C clutch, MIL.

### 4.3 UI
- **Bench panel**: sliders/knobs/presets (cold start, idle, WOT sweep, overrun), scripted scenarios (JSON) and fault injection (open/short a pin).
- **Pinout view**: generated from `pinout.json` with variant selector (manual/auto, pre/post 2001/09), live levels and PWM duty.
- **Scope/logic analyser**: crank/cam, injector and coil traces, relative to TDC.
- **DS2 console + INPA-style status screens** driven from `sgbd_jobs.json`.
- **Map viewer**: XDF items with the ECU's current lookup cell highlighted (from lookup call-site hooks in the firmware).
- **Fault memory** from `fault_codes.json`, as reported by the firmware.

## 5. Scaffolding around the firmware (formerly "Tier 1")

No behavioural ECU. Only:
1. **Image loader/verifier:** parse idents, UIF, calibration ident, run the 6 checksums (port of `ms43_checksum.py`), compare to `dumps.json` fingerprints for known variants (430064/66/69).
2. **Flash model:** Am29F400B-class sector erase / program / poll as a bus device, so the firmware's own DS2 programming routines (or, in bootmode, nfsx's blob) write into the in-memory image. A "flash via DS2 and re-read" round trip then tests nfsx end to end for free.
3. **SGBD oracle:** the 230 jobs in `sgbd_jobs.json` replayed against the running firmware as regression tests (framing, status byte, result layout). Diffs are bugs in our peripherals, not in the DS2 layer.
4. **Fault oracle:** `fault_codes.json` maps what the firmware reports to names/conditions.
5. **Fallback stubs:** minimal canned CAN rx and EWS "accepted" responses, until real behaviour is understood.

## 6. Tier 2: C167 firmware emulation

### 6.1 CPU core
- Full C166/C167 ISA (c166dis already encodes the whole instruction set from the Infineon manual and is validated on 68 test vectors; its decoder is the reference for ours). Needs: 4 DPPs and `EXT*` prefixes, bit-field operations, `ATOMIC`, `SCXT`, system stack, register banks via CP, MDH/MDL, PSW flags, 16-bit and 24-bit segmented addressing.
- **Memory bus** from `memory-map.md`: boot `0x00000–0x0BFFF`, flash windows, calibration at `0x70000`, program at ECU `0x90000–0xEFFFF` (file + `0x80000`), internal RAM/SFR/ESFR window (the `0x0C000–0x0FFFF` region hidden behind it), external RAM, and the **calibration RAM copy at `0x50000`** (copied at init; the wiki found no reader yet).
- **Interrupt/trap controller**: vector table at 0, 128 vectors, PEC channels, priority levels, traps (watchdog, stack over/underflow, undefined opcode).

### 6.2 Peripherals (what the firmware will poke)
Minimum set for the firmware to leave init and run a main loop:

| Block | Used for | Notes |
|---|---|---|
| CAPCOM1/2 + GPT1/2 | Crank/cam capture, injector and coil compare, timebases | The heart of engine sync; the hardest to get right |
| ADC (10-bit) | All analogue sensors, battery, lambda | Channel↔pin mapping is **unknown** → discovered |
| ASC0 | K-line / DS2 | Maps to the virtual K-line |
| CAN | PT-CAN | Stub with canned rx messages first |
| SSC | SPI EEPROM | Adaptation/learned values; behavioural SPI EEPROM |
| XBUS / external flash | Am29F400B command state machine | Required for DS2 flashing of the cal region |
| Ports / PWM (PWM module or CAPCOM) | Relays, solenoids, heaters | Also unknown → discovered |
| Watchdog, PLL/clock, SYSCON/BUSCON/ADDRSEL | Init | Model as "accept and remember" |

### 6.3 Making it work without a hardware reference: trace-driven bring-up
Because peripheral semantics aren't documented, development is a loop, with tooling built first:
1. **Unmapped-access tracer**: any SFR/XBUS access not yet modelled is logged with PC, a function name from the wiki's 1,763-function set, and read/write value; reads return a configurable default.
2. **Stub-and-iterate**: run from reset vector, find the first spin-wait (e.g. PLL lock, flash ready), model that register, repeat until the main loop and DS2 handler run.
3. **Pin discovery**: wiggle one input at a time (e.g. coolant NTC) and diff the ADC channels the firmware reads and the RAM it changes; cross-check with the calibration tables (`code_refs.json` tells us which axis/table each lookup uses, so "this lookup used the coolant-temp axis" ties an ADC channel to a pin). Record results in a `pinmap.json`; this also fills the wiki's stated gap.
4. **RAM variable map**: the DS2 `0B` live-data blocks (`sgbd_jobs.json`) name values that the firmware serves from RAM, which gives anchor addresses for rpm, temps, etc.
5. **Oracle testing**: replay every DS2 job from `sgbd_jobs.json` against the running firmware and check framing/status/layout; use the firmware's own plausibility diagnostics as a consistency check (see 6.3b). No recorded bench data exists.

### 6.3b No ground truth: deriving the I/O map from the firmware (decided 2026-12-01)
There are no bench logs and no car to compare against, so the I/O map is derived from the code and validated by self-consistency, not by comparison. Five sources, in order of trust:

1. **Static analysis (c166dis walk, 1,763 functions):** find ADC result-register reads (`ADDAT`/`ADDAT2`) and channel-select writes (`ADCON`), then follow each result into the calibration lookup it feeds. `code_refs.json` already records every lookup call site with its axis/table, so "channel N → this curve in the XDF" is a graph query. Likewise, trace stores to port/PWM/CAPCOM-compare SFRs back to the control variable that drives them (injection time, dwell, VANOS duty).
2. **XDF semantics:** map titles and units (`sensor-definitions`, `coolant-temperature`, `airflow-meter`, `throttle`, …) name the physical meaning of a curve, which names the sensor, which via `pinout.json` names the pin. Chain: ADC channel → lookup → XDF title → sensor → connector pin.
3. **Dynamic perturbation:** with the emulator running, sweep one candidate channel and observe which RAM variables and DS2 live-block values move, and which faults appear at the extremes (open/short thresholds are in the calibration). A channel that trips "coolant sensor short" at ~0 V is the coolant channel.
4. **DS2 live data as an anchor:** the `0B` blocks in `sgbd_jobs.json` give named, scaled values (rpm, temps, battery, load, lambda) served from known RAM, so a perturbed channel's effect can be read directly in engineering units.
5. **Plausibility logic as a check:** the firmware's own diagnostics (range, redundancy of pedal/throttle tracks, lambda pre/post, crank vs cam sync) are a built-in oracle. If the plant feeds a consistent world and no faults set, the mapping is probably right.

Rules:
- Every mapping gets a **confidence tag** in `pinmap.json` (`static`, `xdf`, `perturbation`, `confirmed-by-diagnostics`), in the wiki's `[verified]/[inferred]` spirit, and a pointer to the evidence (PC addresses, lookup id).
- Ambiguous cases (e.g. a pair of redundant tracks, pre/post-cat lambdas, bank assignment) are resolved by perturbation and left flagged until two independent sources agree.
- **Limits to state plainly:** results are "the firmware's behaviour under a plant we believe is consistent", not validated against a real engine. Absolute fuel/timing numbers are trustworthy (they come from the real code and maps); the *plant* response (how RPM or lambda reacts) is not.
- The resulting pin map and RAM-variable names are a by-product worth contributing back to ms43-wiki (it explicitly lacks them).

### 6.4 Known unknowns / risks
| Risk | Mitigation |
|---|---|
| **EWS 3** rolling code algorithm is undocumented; the firmware may refuse to run injection without it | Use the EWS-delete patch approach from the patchlist as an *optional* image patch, or a stub that always answers "accepted"; clearly label the mode |
| Exact derivative (C167CR vs CS) and flash part are *inferred* | Make core/peripheral variants configurable; bootmode docs say BSL ID `0xC5` (CR) |
| Crank/cam capture timing fidelity | Event-driven (not cycle-accurate) capture with virtual-time scheduling; tune until sync is acquired |
| JS performance | Pre-decoded instruction cache; WASM core if needed |
| Firmware legality | User supplies image; nothing bundled |
| 430066/430069 differences | Support both; 430069 is the primary verified target, 430066 XDF is rebased and not car-verified |

## 7. Data pipeline (reusing what already exists)

Build step converts wiki data into emulator assets (no firmware):
- `pinout.json` → connector/pin definitions + variant tables
- `sgbd_jobs.json` → DS2 job table (telegram templates, result decoders)
- `fault_codes.json` → fault catalogue
- `xdf_430069.json` / `xdf_430066_map.json` / `xdf_430064.json` → map catalogue and sensor curves
- `code_refs.json`, `coverage.json` → lookup hooks for the live map viewer (Tier 2)
- `dumps.json` → expected idents/checksums for self-tests

## 8. Phased plan

Order is driven by "what blocks the firmware next". The CPU comes first, with a headless CLI harness; the UI follows once there is something to show.

| Phase | Deliverable | Exit test |
|---|---|---|
| 0. Core + harness | C166/C167 interpreter (TS), memory map, image loader, interrupt/trap controller, headless Node runner, unmapped-access tracer, instruction trace | Passes the c166dis test vectors (68) as differential tests; boots from reset vector to the first unmodelled access |
| 1. Boot | SFR/ESFR, SYSCON/BUSCON/ADDRSEL, PLL, watchdog, port, timer basics, RAM init incl. `0x50000` cal copy | Boot checksum and program checksum routines run and pass; firmware reaches its main loop |
| 2. DS2 + WebSocket | ASC0 ⇄ virtual K-line, framing, 9600 8E1, WebSocket server (headless/Node) and client (browser) relaying raw K-line bytes | Firmware answers `IDENT` (`12 04 00 16`); SGBD oracle passes the read-only jobs; an external DS2 client connects over WebSocket |
| 3. Engine sync | GPT/CAPCOM crank (60-2) + cam capture, compare outputs for injectors/coils, virtual-time scheduler | Firmware acquires sync and starts toggling injector/coil outputs at plausible angles |
| 4. Sensors + plant | ADC with discovered pin map (`pinmap.json`), EEPROM (SSC), CAN stub, EWS stub, closed-loop engine model | Cold start → idle → rev with stable idle control, no spurious faults |
| 5. Browser shell | Worker + SAB plumbing, bench panel, pinout view, scope, DS2 console, RAM watch | Same scenario runs in the browser and headless with identical traces |
| 6. Tune/patch workflow | Image hot-swap, XDF-edit and patchlist application, checksum fix-up, A/B runner and trace diff, map-cell hit view | Change one map → A/B diff shows the expected change in injection/ignition and nothing else |
| 7. Flash + tools | Flash model, nfsx flash sequence over the WebSocket bridge, Web Serial bridge | nfsx read/write/verify against the emulator |

## 9. Reuse for MS42 and BMS46
`ms42-wiki` and `bms46-wiki` have the same data shape (pinout, XDF/maps, fault codes, DS2, memory map, checksum tool). Keep per-ECU descriptors (`ecu.json`: memory map, pin table, DS2 jobs, plant wiring) separate from the engine so MS42 is mostly a new descriptor. The wiki says MS42 shares the bootmode lineage; I haven't read the MS42/BMS46 hardware pages yet, so whether the CPU core is shared (BMS46 in particular) needs checking before committing to that.

## 10. Decided / open
**Decided:** goal is tune/patch testing, so real-firmware emulation from the start (2026-12-01).

**Open:**
1. ~~Primary test image~~: **resolved.** Stock 430069 (E46 M54B25 EU4 LHD): `~/Downloads/myecu/ms43/Siemens_MS43_MS430069_E46_M54B25_EU4_LHD.bin`, MD5 `7e9a0bd8f8bd0b0e49607afff90f8e04`, all 6 checksums verified with `ms43_checksum.py`. Matching XDF: `Siemens_MS43_430069_512K.xdf` (same dir; the wiki's `data/xdf_430069.json` is derived from it). The path is local-only config (env var `MS43_IMAGE`); the `.bin` is never copied into the repo. Private 430066 images sit in the same dir for later variant tests.
2. ~~Bench logs / bench ECU for ground truth~~: **none available.** I/O is mapped from the firmware itself, see 6.3b. If a live-data capture from a car ever becomes available, it becomes a validation set for the plant (section 6.3b, "limits").

**Also decided (2026-12-01):**
- **New repo** (`ms43-emu`), not inside the `nfsx` monorepo. DS2 framing and flash-protocol code is consumed from nfsx as a published/linked package, or copied with attribution if it isn't published. The emulator core is written independently from the Infineon manual and uses c166dis only as a test reference, so the emulator doesn't force publishing c166dis.
- **WebSocket bridge is in v1.** It moves to phase 2 (right after the firmware answers DS2), so nfsx/INPA-style clients can talk to the virtual K-line from the start. The bridge relays raw K-line bytes with echo, so clients see the same half-duplex behaviour as on a real line. Web Serial pass-through stays in phase 7.

## 11. Bring-up log (430069 stock image)

Status 2026-12-01. **Working:** the real firmware boots on the emulated C167, runs its scheduler, answers DS2 over a virtual K-line, decodes sensor inputs we drive in engineering units, **synchronises on a driven 60-2 crank + cam signal, computes engine speed correctly and fires the six ignition coils in order 1-5-3-6-2-4 with a 2.6 ms dwell** (needs the community immobiliser-bypass patch, applied to an in-memory copy). Every input/output is a named signal on one hub, exposed over WebSocket (protocol v1). **Injectors now fire** (`inj_1..6`, active low on `P2.0..P2.5`, order 1-5-3-6-2-4), after the missing PWM module was added (see "Injection gate"). Tags: *verified* = confirmed by running the firmware (usually with the firmware itself as oracle), *inferred* = consistent evidence, *hypothesis* = a guess.

### What the emulator models
CPU (full ISA, decoder diffed against c166dis on all 185,895 instructions), bus with IRAM/XRAM/external RAM, SFR/ESFR register files, interrupt controller incl. CAPCOM2 and XP nodes, **PEC**, timers T0-T8 (up/down), watchdog with warm reset (RAM kept), SSC master + Microwire-style EEPROM, ASC0 (K-line), 10-bit ADC (single/scan), ports with raw pin signals, CAPCOM compare + capture, GPT2 CAPREL capture, a crank/cam generator, an external latch at `0x80000`, and the signal hub.

### Findings
| Finding | Evidence | Tag |
|---|---|---|
| fCPU = 12 MHz (`S0BG=0x4D` at 9600 baud, 16x oversampling) | firmware init `0DFE2C` | inferred |
| `S0CON=0x80F7`: 8 data + parity, even, receiver/parity/framing/overrun checks on = DS2 8E1 | init code | verified |
| WDTCON: WDTIN is **bit 0**, reset flags bits 5:1; boot sets WDTREL=0x92, WDTIN=1 (~300 ms window); the firmware forces a watchdog reset itself after 200 failed ADC channel checks | boot RAM test needs 258k instructions between SRVWDT | verified |
| Boot RAM test covers IRAM, XRAM `E000-E7D6`, external RAM `0x40000-0x5FFFF`; `0xE800-0xEFFF` also behaves as RAM | `002E94-002EEE` | inferred |
| System tick = T4, **counting down** (`T4UD`), re-armed by `ADD T4,#0xBB8` (3000 counts = 2 ms); every 5th tick sets `FD84.9` (10 ms task gate) | T4 ISR `0EB58C` | verified |
| EEPROM job engine: XP0 software interrupt (ESFR `F186`) starts SSC transfers; SSC traffic is 8-bit frames (`A6 20 44 96 FF...`), repeating every 250 ms. **Not** a Microwire 93Cxx as first guessed; device unidentified | EEPROM ISR `0EB076`, SSC trace | verified (traffic) / unknown (device) |
| **PEC** transmits DS2 replies: S0T node ILVL 14/GLVL 1 -> PEC channel 1, `SRCP1=FCE4`, `DSTP1=FCE6`, `PECC1=FEC2` (`0x500|count`: byte, source+) | `01FCAE` | verified |
| DS2 receive: first byte must be `0x12` after >= 0x19 idle ticks (F902); frame is accepted by length+XOR, then processed in the main loop after another idle gap | `0E509E`, `01FAAE` | verified |
| **ADC channel map** (hardware channel -> meaning), by driving unique voltages and reading raw-ADC DS2 jobs: hw0 MAF, hw1 battery (behind ignition, divider ~5.13), hw2/3 lambda pre-cat 1/2, hw7/8 lambda post-cat 2/1, hw10/6 pedal pots 1/2, hw12/11 throttle pots 1/2, hw13 shared NTC, hw14 ZSI | `/tmp` experiments, now `firmware.test.ts` | verified |
| NTC mux: external latch `0x80000` (word, RAM mirror `FDCA`) bits 2:0 select the sensor on hw13: 0 radiator outlet, 1 intake air, 2 oil, 3 coolant | same | verified |
| Sensor curves live in calibration: coolant `0x78471` (+axis `0x75652`), intake `0x78FAE` (+`0x74995`), oil `0x7902A` (+`0x749BC`), HFM `0x70EC6` (256 x u16). Inverting the image's own tables makes inputs self-consistent with tunes | XDF + oracle (coolant 20/80/-10/110 -> 20.3/80.3/-9.8/110.3 C) | verified |
| ADC scan groups (`FD78.0-3`, state bytes `FBC0/C4/C8/CC`) are requested by per-cylinder, crank-synchronous code, so most measurements need engine sync | `037380-0374xx` | inferred |
| Crank ISR (CC13, vector `0x74`) samples pin **P2.13** itself to learn the edge; uses CC15 (falling captures) for tooth timing. It runs on every emulated edge | `0DFE42` | verified |
| The CAPREL ISR (CRIC, vector `0x9C`) and T5/CAPREL timing (T5CON=`0xA002`: capture on falling CAPIN) feed the tooth-period / gap logic | `0DFEDA`, `064BAE` | inferred |
| Reset: vector 0 -> `2D06`; `CP=F600`, `DPP0=1C`, `DPP1=3B`, `DPP2=10`, `DPP3=3` | boot code | verified |
| Terminal 15 is not a digital pin: `STATUS_KL15` reads `VB_IGK` (ADC based) | SGBD | verified (job), mechanism unknown |

### Engine sync (solved) and the facts behind it
| Finding | Evidence | Tag |
|---|---|---|
| Crank = 60-2 wheel, 6 degree pitch, on CC13 (both edges), P2.13 (read as a pin by the ISR) and CC15 (falling edges); cam on CC14/P2.14 and CAPIN (P3.2) | traced ISRs `0DFE42`, `0E3918`, `0DFEDA`; sync works | verified |
| Cam signal has edges **360 crank degrees apart** (tooth 43 rising, tooth 103 falling: FBDD=0x67, FBDE=0x2B); rising edge at 258 deg | `FBDD-FBDE = 0x3C` in the acquisition maths; sync only succeeds with a 360 deg window | verified |
| Timer clock is **24 MHz** (T1 = fCPU/128): with the wheel pitch fixed by hardware the firmware reads exactly 2x the driven rpm at 12 MHz, linear 400-3000 rpm; at 24 MHz it reads the driven rpm to within 1 | `N = 801` at 800 rpm | inferred (strong) |
| ASC0 then needs an extra divide-by-2 so that `S0BG=0x4D` still gives 9600 baud (modelled as 32 x (BG+1) cycles per bit) | DS2 works | inferred |
| After sync the firmware starts **T6 as an interpolated tooth clock** (reload from CAPREL) and counts its underflows in **T0 and T7** (counter mode, TxI = 000 = T6 overflow). CAPCOM compares against T0 give angle-based scheduling, then a second compare against T1 gives the time-based pulse | `0E3C90-0E3D20`, CCM1 = `0x6666` | verified (behaviour) |
| **PEC channel = (ILVL & 1) * 4 + GLVL** for ILVL 14/15 nodes: S0T -> ch 1, SSC rx -> ch 2, SSC tx -> ch 3, T6 -> ch 5, all matching the firmware's own PECCn set-up | four independent matches | verified |
| `FD7C.1` = crank/cam sync valid; needs 4 consecutive plausible cam periods (`FBEA`) | `0E3C34-0E3C4E` | verified |
| **Ignition coils: cylinder n on P2.(5+n)**, firing order 1-5-3-6-2-4 (25 ms apart at 800 rpm), constant 2.62 ms dwell at 13.8 V independent of load, multi-spark pulse train at idle that thins out as rpm/load rise | pin waveforms | verified (order, dwell); coil = inferred from load-independence |
| **Immobiliser**: without the community bypass patch (`0x600D8`, `0x53BF8`, `0x70A6E`) no coil ever fires; the patch is applied to an in-memory copy with a base-bytes check | A/B run | verified |

### Injection gate (solved)
Chain traced to the end, with what is now solved:
1. **Supervision module = SPI master.** The firmware's job at `0x6B1D6` puts its SSC in *slave* mode (`SSCCON.MS = 0`, P3.8/MRST driven, P3.13 input) and arms PEC channels 2 and 3 for a 9-byte full-duplex frame every 10 ms: ECU transmit buffer `FC30..FC38`, receive buffer `FC27..FC2F` (type byte, 7 data bytes, XOR checksum). The SSC model now supports slave mode (`Ssc.masterByte`) and `SupervisionModule` masters the exchange. **verified**
2. **Frame protocol** (parser `0x0609D2-0x061140`, handlers `0x060A32 / 0x060B0A / 0x060BF6 / 0x060EEE`): ECU frame types run `0x12 -> 0xCF -> 0xAD` (challenge/answer, repeating); the reply type must equal the type of the ECU frame in the same exchange (so the module answers according to the queued transmit buffer); type `0x12` needs byte 2 = `0x32`; every 8th exchange byte 2 must flip bits 1..5 against the value 8 exchanges earlier (`E01F`); byte 3 is a rolling counter; the module must **not** reply `0x3B` (that handler sets `FD7E.13`, which latches the fuel cut). Frames must arrive on an exact 10 ms period or the ECU counts a miss and restarts. **verified** (stable run: `E7EA = 0`, `FD7E = 0`, `FD08 = 0`, ECU stays in the `0xAD` stage)
3. **Error latching:** every supervision error before `E7EA > 7` triggers a **software reset** and increments `E7EA` (kept in RAM across resets). That is the "seven resets" seen in every earlier run. After 8 errors it sets `FD7E.13` and `E027 = 0x3B` for good. **verified**
4. **Checksums:** the firmware self-tests its flash checksum about every 550 ms. A patched image must be re-checksummed (`fixChecksums`, port of the wiki tool, applied by `applyPatch` by default), otherwise it faults and resets. **verified**
5. The community "DTC fix" (`0x2E2F0`) is now part of the `immo-bypass` patch and clears fault 128. **verified**

**Resolved (2026-12-01): the missing piece was the PWM module.** The start-phase machine (`0x19896`, state `E17A`) is not driven by the main loop at all. It is driven by the 5 ms control task `ECU 0xD8B00` (`0x58B00`: `CALLS 0x19102` then `0x2229A`), which `0x19102` runs the plausibility checks on the pot ADC values `E536/E534` and calls the state machine at `0x19A86`. That task is not in the time-sliced queue table; it is **event 15** of the event-flag dispatcher at `0x608F2` (`PRIOR` on `FDEE`, pointer table `0x6E4BE`: bit 15 -> `D:8B00`, 14 -> `B:F044`, 13 -> `B:F290`, 12 -> `E:1B7C`, 11 -> `C:6BEC`). Bit 15 is posted by the PWM interrupt service routine at `0xEBB2A` (vector `0xFC`): on PWM channel 2 request (`PIR2`, `PWMCON0.14`) it toggles `FD82.12` and, on the high phase, copies `FDF0.15 -> FDEE.15`. `FDF0.15` is set by the PWM init at `0x5F830`. The firmware programs PWM2 with `PP2 = 0xEA5F` (60000 counts = 2.5 ms at fCPU = 24 MHz) and `PWMCON0 = PTR2 | PIE2`, so the event repeats every 5 ms. **verified**

The emulator had no PWM at all, so the task never ran: `E17A` stayed 1, `8474` stayed `0x3F` and `FB9A` kept the fuel cut. The new `Pwm` module (`pwm.ts`: four counters PT0-3 / period PP0-3 / compare PW0-3, `PWMCON0` run/enable/request bits, `PWMCON1` prescaler select, one node `PWMIC` at `ESFR F17E`, vector `0xFC`) fixes it without any other change:

- `E17A` walks 1 -> 2 -> ... -> 7 while `FB4C` counts down; at `0x1A360` the start cut mask `8474` is cleared and `FB9A = 0`. Without cranking this takes about a second; with cranking, injection is enabled as soon as the engine-mode machine reaches state 2.
- **Injectors now fire.** Pins `P2.0..P2.5` pulse **active low**, one per 120 deg (25 ms at 800 rpm), in the order `P2.0, P2.4, P2.2, P2.5, P2.1, P2.3`, i.e. cylinders 1-5-3-6-2-4 with cylinder n on `P2.(n-1)`. They are exposed as `inj_1..inj_6` (1 = open = pin low). Pulse width at 800 rpm warm idle is about 2.5 ms. **verified** (the cylinder-number identity is the natural reading; only the cyclic order is proven by the firmware)
- The earlier hypotheses (crank-fault 83/244 blocking injection, battery sag, hw5, pin inputs) were all dead ends: the fuel cut simply never got released.

Regression tests: `firmware.test.ts` ("opens the six injectors in firing order"), `pwm.test.ts`; the no-patch test now also asserts that no injector pin moves.

**Faults (corrected):** an earlier note here claimed the fault memory was empty after the PWM fix. That was a misreading of the `FS_LESEN` header (`12 05 04 00`), whose first data byte is the *number* of stored faults, not a status. Reading the entries (`12 05 04 01`, 10 bytes each, first byte = code) after a start shows **100** (control unit), **83** (crank signal), **244** (segment time) and **115** (TPS adaption, needs a throttle learn). Driving ADC channel 4 to 0 V adds 146/147 (pot supply) and 197 (ambient pressure), so that channel feeds those checks and is left at its neutral default. Open: why 100/83/244 persist although sync is valid.

**Fault 100 trace (block 74, status `0x20 -> 0x31` at 78 ms by the generic fault routine `0xAB26E`, caller chain `0xAB662 <- 0x242BE <- task wrapper at 0xD82DC`).** The reporter at `0x2428C` is a debounce: when `FD84.1` is set it runs the saturating counter `8480` (step cal `0A5E`, limit cal `0AA9`) and, once over the limit, raises error bit `0x400` in `883C` and reports. `FD84.1` is set by the interrupt-level self-test at `0x5E796` when any of `FDE8.5/6/7/14/15` is set or the handshake byte `FC1D` is not `0xA6`. That test (`0x5E68A-0x5E850`) compares interleaved bit pairs of the bytes `FC1E..FC26` (written over the same PEC/SPI path as the supervision frames) and drives `FC22` through `0x69 / 0x96`, `FC1D` through `0x59 / 0xA6`, via the software-triggered XP0 node (`CC7IC` after `EXTR`). **hypothesis:** this is a second hardware check (redundant-flag / ASIC comparison) whose peer, like the supervision module, is not modelled; fault 100 will persist until the peer's bytes in `FC1E..FC26` are supplied. Next: trace who writes `FC1E..FC26` (PEC channel setup) and what the stock peer would return.

**PWM outputs (done):** the module publishes the duty of each channel as `pwm_0..3` (PW/(PP+1), pins P7.0-3). Channel 3 (PP 4799, 5 kHz) is the idle-speed actuator, published as `idle_valve` **inferred**: its duty follows engine speed in closed loop (32 % cranking, 11 % at 800 rpm warm, 7 % at 1400 rpm). Channels 0 and 1 (PP 1874, 12.8 kHz) hold a fixed 12 % (PW 227): function unknown. Channel 2 is the 2.5 ms tick, not an output.

**Switch inputs (partly mapped):** flipping each candidate input and reading `STATUS_DIGITAL` (`12 05 0B 04`) back shows brake light switch = `P3.1` (byte 0 bit 3), brake light test switch = `P3.5` (bit 2). **verified** by firmware readback (`firmware.test.ts`). ADC channel 4 at 5 V also sets bit 4 (`STAT_S_KUP`) but it feeds the pot-supply and ambient-pressure checks, so it is not simply the clutch switch. Not found yet: clutch, A/C request (`STAT_S_AC`) and compressor (`STAT_S_KO`); none of the scanned port pins (P3/P4/P6/P7/P8) or ADC channels 5, 9, 15 moves them, so they probably arrive over CAN or another pin. `P8.6` moves `STAT_R_EKP` (fuel pump relay feedback).

**Next steps:** (a) done; (b) done; (c) ADC channel hw4 and the VANOS exhaust-cam inputs (CC19/22/28/30); (d) injection pulse-width calibration check against the fuel map (`ti`).

### Decoder learnings
Arithmetic `+2/+4/+6` = reg,mem / mem,reg / reg,#imm; `MOVBZ/MOVBS Rw,Rb` byte source is the high nibble; `BFLDL` = mask,data but `BFLDH` = data,mask; relative branches wrap inside the 64 KB code segment; `IDLE/PWRDN/SRVWDT/DISWDT/EINIT/SRST` end in the complement byte. c166dis's names ignore `EXTR`, so `CC7IC` there is `XP0IC` after `EXTR`.

### Not modelled yet
PWM pin waveforms (only the duty is published), CAN, the flash command state machine, lambda/knock paths, EWS, throttle/pedal pot calibration (placeholders in `inputs.ts`), wait states (cycle counts are one state per 2 bytes), misaligned-access traps. Flag details marked "approx" in `cpu.ts` have no independent reference.
