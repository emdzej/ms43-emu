import type { Capcom } from "./capcom.js";
import type { Ports } from "./ports.js";
import type { Timers } from "./timers.js";
import type { SignalHub } from "./signals.js";

/**
 * Crank/cam position generator. Turns the `engine_rpm` and `cam_phase_deg` input signals into
 * edges on CAPCOM capture channels, in virtual time.
 *
 * Crank: 60-2 wheel, 6° pitch, 58 teeth, 50% duty (3° high), the 2-tooth gap spans the last 12°
 * of each revolution. Cam: one window per 720° starting at `cam_phase_deg`, `camWidthDeg` wide.
 * Channel assignments (CAPCOM CC13 = crank, CC14 = cam) are a hypothesis until confirmed
 * against the firmware (DESIGN.md section 11).
 */
export class EngineGenerator {
  /** CAPCOM channels receiving the crank and cam edges. */
  crankChannel = 13;
  camChannel = 14;
  /** Additional channels fed with the crank signal (CC15 captures falling edges of the same signal). */
  crankMirrors = [15];
  /** Extra capture channels fed with the cam signal (experiment: second VANOS cam sensor inputs). */
  camMirrors: number[] = [];
  /** Timers clocked directly by crank edges (none: the tooth counter runs off T6, see Timers). */
  crankCounters: string[] = [];
  /** Width of each crank tooth pulse in degrees (pitch is 6). */
  toothHighDeg = 3;
  camWidthDeg = 360; // [inferred] cam edges are 360 crank degrees apart (60 teeth, FBDD-FBDE = 0x3C)
  /** Crank angle in degrees within 0..720 (0 = start of the tooth pattern, cam period). */
  angle = 0;
  private lastCrank = 0;
  private lastCam = 0;

  constructor(
    private readonly hub: SignalHub,
    private readonly capcom: Capcom,
    private readonly ports: Ports,
    private readonly timers: Timers,
    private readonly fcpuHz: number,
  ) {
    hub.bind("engine_rpm");
    hub.bind("cam_phase_deg");
  }

  reset(): void {
    this.angle = 0; this.lastCrank = 0; this.lastCam = 0;
  }

  tick(cycles: number): void {
    const rpm = this.hub.get("engine_rpm");
    if (rpm <= 0) return;
    const deg = (rpm * 6 * cycles) / this.fcpuHz; // 360° per revolution, rpm/60 rev/s
    const from = this.angle;
    this.angle = (this.angle + deg) % 720;
    this.emitEdges(from, from + deg);
  }

  private crankLevel(a: number): number {
    const r = a % 360;
    const tooth = Math.floor(r / 6);
    return tooth < 58 && r - tooth * 6 < this.toothHighDeg ? 1 : 0;
  }

  private camLevel(a: number): number {
    const phase = this.hub.get("cam_phase_deg");
    const r = (((a - phase) % 720) + 720) % 720;
    return r < this.camWidthDeg ? 1 : 0;
  }

  /** Walk every tooth edge in (from, to] and apply the levels in order. */
  private emitEdges(from: number, to: number): void {
    // edges lie on a 0.5 degree grid; cam evaluated on the same grid
    const G = 0.5;
    let a = Math.floor(from / G) * G + G;
    for (; a <= to; a += G) {
      const ang = a % 720;
      const c = this.crankLevel(ang);
      if (c !== this.lastCrank) {
        this.lastCrank = c;
        const te = this.hub.now() - ((to - a) / (this.hub.get("engine_rpm") * 6)) * 1e6; // edge time, tick ends "now"
        this.hub.emit("crank_signal", c, te);
        if (c) this.hub.emit("crank_angle_deg", ang, te);
        this.ports.setInput("P2", this.crankChannel, c);
        for (const ch of this.crankMirrors) this.ports.setInput("P2", ch, c);
        this.capcom.input(this.crankChannel, c);
        for (const ch of this.crankMirrors) this.capcom.input(ch, c);
        for (const t of this.crankCounters) this.timers.ext(t, c); // counter-mode timers clocked by the crank signal

      }
      const m = this.camLevel(ang);
      if (m !== this.lastCam) {
        this.lastCam = m;
        this.hub.emit("cam_signal", m, this.hub.now() - ((to - a) / (this.hub.get("engine_rpm") * 6)) * 1e6);
        this.ports.setInput("P2", this.camChannel, m);
        this.ports.setInput("P3", 2, m); // CAPIN (GPT2 T5 capture) carries the cam signal as well
        this.capcom.input(this.camChannel, m);
        for (const ch of this.camMirrors) {
          const pin = ch >= 24 ? ["P7", ch - 24 + 0] : ch >= 16 ? ["P8", ch - 16] : ["P2", ch];
          this.ports.setInput(pin[0] as string, pin[1] as number, m);
          this.capcom.input(ch, m);
        }
        this.timers.capin(m);
      }
    }
  }
}
