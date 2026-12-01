import { Bus } from "./bus.js";
import { defineMs43Signals } from "./catalog.js";
import { Adc } from "./adc.js";
import { Asc0 } from "./asc.js";
import { Capcom } from "./capcom.js";
import { Cpu } from "./cpu.js";
import { EngineGenerator } from "./engine.js";
import { MicrowireEeprom } from "./eeprom.js";
import { Ms43Image } from "./image.js";
import { InterruptController } from "./interrupts.js";
import { SignalHub } from "./signals.js";
import { Ports } from "./ports.js";
import { Ssc } from "./ssc.js";
import { SupervisionModule } from "./supervision.js";
import { Timers } from "./timers.js";
import { Pwm } from "./pwm.js";
import { RESET_PON, RESET_SWR, RESET_WDT, Watchdog } from "./wdt.js";

/**
 * CPU clock for virtual time. [inferred] 24 MHz: with a 60-2 wheel (6 degree pitch) the firmware
 * reports exactly twice the driven rpm at 12 MHz, linear from 400 to 3000 rpm (T1 = fCPU/128).
 * The UART formula gives 12 MHz for S0BG=0x4D at 9600 baud, so ASC0 is modelled with an extra
 * divide-by-2 (see Asc0.frameCycles).
 */
export const DEFAULT_FCPU_HZ = 24_000_000;

const EEPROM_CS_BIT = 13; // P3.13 gates the EEPROM (observed in the EEPROM ISR)

/**
 * A complete emulated MS43: CPU + bus + peripherals + signal hub.
 * `step`/`run*` advance virtual time only; wall-clock pacing is the host's job.
 */
export class Machine {
  readonly bus: Bus;
  readonly cpu: Cpu;
  readonly irq: InterruptController;
  readonly hub: SignalHub;
  readonly timers: Timers;
  readonly ssc: Ssc;
  readonly eeprom: MicrowireEeprom;
  readonly asc0: Asc0;
  readonly adc: Adc;
  readonly ports: Ports;
  /** External output latch at 0x80000 (16 bit): bits 2:0 select the temperature-sensor analog mux. */
  extLatch = 0;
  readonly capcom: Capcom;
  readonly engine: EngineGenerator;
  readonly wdt: Watchdog;
  readonly pwm: Pwm;
  readonly supervision: SupervisionModule;
  /** Number of watchdog/soft resets since power-on. */
  resets = 0;

  constructor(readonly image: Ms43Image, readonly fcpuHz = DEFAULT_FCPU_HZ) {
    this.bus = new Bus(image);
    this.hub = new SignalHub();
    defineMs43Signals(this.hub);
    this.hub.now = () => this.micros();
    this.timers = new Timers(this.bus);
    this.bus.tickers.push(this.timers);
    this.cpu = new Cpu(this.bus);
    this.irq = this.cpu.irq = new InterruptController(this.bus);
    this.ssc = new Ssc(this.bus, this.irq);
    this.asc0 = new Asc0(this.bus, this.irq, this.hub);
    this.ports = new Ports(this.bus, this.hub);
    this.capcom = new Capcom(this.bus, this.irq, this.ports, this.timers);
    this.engine = new EngineGenerator(this.hub, this.capcom, this.ports, this.timers, this.fcpuHz);
    this.bus.tickers.push(this.engine);
    this.adc = new Adc(this.bus, this.irq);
    this.pwm = new Pwm(this.bus, this.irq, this.hub);
    this.wdt = new Watchdog(this.bus);
    this.wdt.onReset = () => this.warmReset();
    this.cpu.onWdt = (op) => {
      if (op === "SRVWDT") this.wdt.service();
      else if (op === "DISWDT") this.wdt.disable();
      else this.wdt.endInit();
    };
    this.cpu.onSoftReset = () => this.warmReset(RESET_SWR);
    this.supervision = new SupervisionModule(this);
    this.eeprom = new MicrowireEeprom();
    this.ssc.attach(this.eeprom);
    // External latch at 0x80000/0x80001 (written by the firmware, e.g. from RAM word FDCA)
    this.bus.extDevices.set(0x80000, { read: () => this.extLatch & 0xff, write: (v) => { this.extLatch = (this.extLatch & 0xff00) | v; } });
    this.bus.extDevices.set(0x80001, { read: () => this.extLatch >> 8, write: (v) => { this.extLatch = (this.extLatch & 0xff) | (v << 8); } });
    // EEPROM chip select follows port 3 bit 13 (observed in the EEPROM ISR)
    this.ports.onPin = (port, bit, level, t) => {
      if (port === "P3" && bit === EEPROM_CS_BIT) this.eeprom.setCs(!!level);
      // ignition coils: cylinder n on P2.(5+n), firing order 1-5-3-6-2-4 observed [verified]
      if (port === "P2" && bit >= 6 && bit <= 11) this.hub.emit(`ign_${bit - 5}`, level, t);
      // injectors: cylinder n on P2.(n-1), active low; pin order follows the firing order 1-5-3-6-2-4 [verified]
      if (port === "P2" && bit <= 5) this.hub.emit(`inj_${bit + 1}`, level ? 0 : 1, t);
    };
    this.resetPeripherals();
  }

  micros(): number { return (this.bus.cycles * 1_000_000) / this.fcpuHz; }

  /** Power-on reset: clears RAM and virtual time. */
  reset(): void {
    this.bus.iram.fill(0); this.bus.xram.fill(0); this.bus.eram.fill(0);
    this.bus.cycles = 0;
    this.resets = 0;
    this.wdt.resetFlags = RESET_PON;
    this.resetPeripherals();
  }

  /** Watchdog/software reset: CPU and peripherals reset, RAM contents are kept. */
  warmReset(flag = RESET_WDT): void {
    this.resets++;
    this.wdt.resetFlags = flag;
    this.resetPeripherals();
  }

  private resetPeripherals(): void {
    this.cpu.reset();
    this.supervision.reset(); this.timers.reset(); this.ports.reset(); this.capcom.reset(); this.engine.reset(); this.ssc.reset(); this.asc0.reset(); this.adc.reset(); this.pwm.reset();
    this.eeprom.setCs(false);
    this.wdt.restart();
  }

  run(steps: number): number { return this.cpu.run(steps); }

  /** Run until virtual time advances by `us` microseconds (or the CPU stops). */
  runFor(us: number): void {
    const target = this.bus.cycles + (us * this.fcpuHz) / 1_000_000;
    while (this.bus.cycles < target) this.cpu.step();
  }
}
