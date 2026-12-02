import type { Machine } from "./machine.js";

/**
 * Input binding: hub signals (engineering units) -> ADC pin voltages.
 *
 * Hardware channel map, established by running the stock 430069 firmware and reading the
 * raw-ADC DS2 job (`0B 02 0E 00 00 <logical>`) while driving distinct voltages per channel:
 *   hw0  MAF voltage          hw1  battery (behind ignition)   hw2/hw3 lambda pre-cat 1/2
 *   hw7/hw8 lambda post-cat 2/1   hw10/hw6 pedal pot 1/2       hw12/hw11 throttle pot 1/2
 *   hw13 shared NTC input, selected by the external latch (0x80000) bits 2:0:
 *        0 = radiator outlet, 1 = intake air, 2 = oil, 3 = coolant
 *   hw14 ZSI (ignition sense, behaviour not yet understood)
 * Voltages are what the ADC pin sees; sensor curves come from the loaded image's own
 * calibration tables so edited curves stay self-consistent with the firmware's decoding.
 */

export interface CurveSpec {
  /** file offset of the 16 values and of the 16 voltage breakpoints */
  valAddr: number; valBits: 8 | 16; valScale: number; valOffset: number;
  axisAddr: number; axisBits: 8 | 16; axisScale: number; axisOffset: number;
}

/** Calibration layout of the verified stock 430069 image (addresses from the XDF). */
export const LAYOUT_430069 = {
  coolant: { valAddr: 0x78471, valBits: 8, valScale: 0.75, valOffset: -48, axisAddr: 0x75652, axisBits: 16, axisScale: 0.0048828203, axisOffset: -0.00012512413 },
  intake: { valAddr: 0x78fae, valBits: 8, valScale: 0.75, valOffset: -48, axisAddr: 0x74995, axisBits: 8, axisScale: 0.01955336, axisOffset: -0.00010671937 },
  oil: { valAddr: 0x7902a, valBits: 8, valScale: 0.79607843, valOffset: -48, axisAddr: 0x749bc, axisBits: 8, axisScale: 0.019607843, axisOffset: 0 },
  /** HFM linearisation: 256 x u16, kg/h = 0.015625 * X, index = ADC raw / 4 */
  mafAddr: 0x70ec6,
} as const;

/** Battery voltage divider ratio at the ADC (measured against the firmware's VB_IGK reading). */
export const BATTERY_DIVIDER = 5.13;

const rdN = (d: Uint8Array, a: number, bits: 8 | 16) => (bits === 8 ? d[a]! : d[a]! | (d[a + 1]! << 8));

/** Read a curve as (volts, value) pairs sorted by volts, dropping unused (zero-axis) tail entries. */
export function readCurve(image: Uint8Array, c: CurveSpec): [number, number][] {
  const pts: [number, number][] = [];
  const step = c.axisBits === 8 ? 1 : 2, vstep = c.valBits === 8 ? 1 : 2;
  for (let i = 0; i < 16; i++) {
    const v = rdN(image, c.axisAddr + i * step, c.axisBits) * c.axisScale + c.axisOffset;
    const y = rdN(image, c.valAddr + i * vstep, c.valBits) * c.valScale + c.valOffset;
    pts.push([v, y]);
  }
  pts.sort((a, b) => a[0] - b[0]);
  // axes are padded with repeats of the last breakpoint
  return pts.filter((p, i) => i === 0 || p[0] > pts[i - 1]![0] + 1e-9);
}

/** Inverse of a monotonic curve: value -> volts by linear interpolation, clamped to the table. */
export function invertCurve(pts: [number, number][], y: number): number {
  const asc = pts[pts.length - 1]![1] >= pts[0]![1];
  const lo = asc ? pts[0]![1] : pts[pts.length - 1]![1];
  const hi = asc ? pts[pts.length - 1]![1] : pts[0]![1];
  const yc = Math.min(hi, Math.max(lo, y));
  for (let i = 1; i < pts.length; i++) {
    const [v0, y0] = pts[i - 1]!, [v1, y1] = pts[i]!;
    if ((yc - y0) * (yc - y1) <= 0 && y0 !== y1) return v0 + ((yc - y0) / (y1 - y0)) * (v1 - v0);
  }
  return asc ? pts[0]![0] : pts[pts.length - 1]![0];
}

export interface InputOptions {
  layout?: typeof LAYOUT_430069;
}

/** Wire the hub's input signals into the machine's ADC sources. Returns an unbind function. */
export function bindInputs(m: Machine, opts: InputOptions = {}): { reload(): void } {
  const L = opts.layout ?? LAYOUT_430069;
  const img = m.image.data;
  let coolant: [number, number][] = [], intake: [number, number][] = [], oil: [number, number][] = [];
  const maf: number[] = [];
  /** Re-read the sensor curves from the image (call after the calibration changed at runtime). */
  const reload = () => {
    coolant = readCurve(img, L.coolant);
    intake = readCurve(img, L.intake);
    oil = readCurve(img, L.oil);
    for (let i = 0; i < 256; i++) maf[i] = (img[L.mafAddr + 2 * i]! | (img[L.mafAddr + 2 * i + 1]! << 8)) * 0.015625;
  };
  reload();

  const h = m.hub;
  const bind = (id: string) => h.bind(id);
  for (const id of [
    "battery_v", "terminal15", "coolant_temp_c", "intake_temp_c", "airflow_kgh", "throttle_pct",
    "pedal_pct", "lambda_pre_b1_v", "lambda_pre_b2_v", "lambda_post_b1_v", "lambda_post_b2_v",
    "brake_switch", "brake_test_switch",
  ]) bind(id);

  const src = m.adc.sources;
  // MAF: find the table index whose kg/h is closest to the request; raw = index*4+2
  src[0] = () => {
    const q = h.get("airflow_kgh");
    let best = 0, bd = Infinity;
    for (let i = 0; i < 256; i++) { const d = Math.abs(maf[i]! - q); if (d < bd) { bd = d; best = i; } }
    return ((best * 4 + 2) / 1023) * 5;
  };
  src[1] = () => (h.get("terminal15") ? h.get("battery_v") / BATTERY_DIVIDER : 0.1);
  src[2] = () => h.get("lambda_pre_b1_v");
  src[3] = () => h.get("lambda_pre_b2_v");
  src[8] = () => h.get("lambda_post_b1_v");
  src[7] = () => h.get("lambda_post_b2_v");
  // pedal potentiometers: linear placeholders (see DESIGN.md, calibration TODO)
  src[10] = () => 0.5 + 0.04 * h.get("pedal_pct");
  src[6] = () => 0.25 + 0.02 * h.get("pedal_pct");
  // throttle (EDK) tracks are complementary (sum = 5 V). Closed position = the firmware's learned reference
  // E172/E174 = ADC 0x98 / 0x36C (0.74 V / 4.26 V); the start-up logic compares against it.
  src[12] = () => 0.742 + 0.0409 * h.get("throttle_pct");
  src[11] = () => 5 - (0.742 + 0.0409 * h.get("throttle_pct"));
  src[14] = () => (h.get("terminal15") ? h.get("battery_v") / BATTERY_DIVIDER : 0);
  // shared NTC input: the external latch selects which sensor is connected
  src[13] = () => {
    switch (m.extLatch & 7) {
      case 0: return invertCurve(coolant, h.get("coolant_temp_c")); // radiator outlet: coolant curve [approx]
      case 1: return invertCurve(intake, h.get("intake_temp_c"));
      case 2: return invertCurve(oil, h.get("coolant_temp_c") - 5); // oil follows coolant (no oil signal yet)
      case 3: return invertCurve(coolant, h.get("coolant_temp_c"));
      default: return 2.5;
    }
  };
  // Switches, found by flipping each input and reading STATUS_DIGITAL (12 05 0B 04) back [verified]:
  // brake light switch P3.1 (byte 0 bit 3), brake light test switch P3.5 (bit 2), both active high.
  // ADC channel 4 is NOT the clutch switch: driving it to 0 V raises faults 146/147 (pot supply) and 197
  // (ambient pressure), so it stays at its neutral 2.5 V default until its meaning is known.
  m.ports.setPinSource("P3", 1, () => h.get("brake_switch"));
  m.ports.setPinSource("P3", 5, () => h.get("brake_test_switch"));
  for (const k of [4, 5, 9, 15]) src[k] ??= () => 2.5;
  return { reload };
}
