import { SignalHub } from "./signals.js";

/**
 * Initial MS43 signal catalogue. Semantic names; pin numbers are filled from the
 * wiki pinout where the pin is unambiguous. `bound` stays false until a
 * peripheral model reads/drives the signal (see ECU bring-up log).
 */
export function defineMs43Signals(hub: SignalHub): void {
  const A = (id: string, unit: string, min: number, max: number, initial: number, desc: string, pin?: string) =>
    hub.define({ id, dir: "in", kind: "analog", unit, min, max, initial, desc, pin });
  const D = (id: string, initial: number, desc: string, pin?: string) =>
    hub.define({ id, dir: "in", kind: "digital", min: 0, max: 1, initial, desc, pin });

  // supply / switches
  A("battery_v", "V", 0, 18, 13.8, "Battery voltage (terminal 30)", "X60001/7");
  D("terminal15", 0, "Ignition switch (terminal 15)", "X60004/26");
  D("brake_switch", 0, "Brake light switch");
  D("brake_test_switch", 0, "Brake light test switch");
  D("clutch_switch", 0, "Clutch switch");
  D("ac_request", 0, "A/C compressor request");
  // temperatures (engineering units; the ADC model applies the sensor curve)
  A("coolant_temp_c", "°C", -40, 150, 20, "Coolant temperature (NTC)");
  A("intake_temp_c", "°C", -40, 120, 20, "Intake air temperature (NTC in HFM)");
  A("ambient_pressure_kpa", "kPa", 50, 110, 101, "Ambient pressure");
  // air / throttle / pedal
  A("airflow_kgh", "kg/h", 0, 700, 8, "Mass air flow (HFM)");
  A("throttle_pct", "%", 0, 100, 0, "Throttle (EDK) position, both tracks derived");
  A("pedal_pct", "%", 0, 100, 0, "Accelerator pedal position, both tracks derived");
  // lambda / knock
  A("lambda_pre_b1_v", "V", 0, 1.1, 0.45, "O2 sensor before cat, bank 1");
  A("lambda_pre_b2_v", "V", 0, 1.1, 0.45, "O2 sensor before cat, bank 2");
  A("lambda_post_b1_v", "V", 0, 1.1, 0.6, "O2 sensor after cat, bank 1");
  A("lambda_post_b2_v", "V", 0, 1.1, 0.6, "O2 sensor after cat, bank 2");
  A("knock_a_v", "V", 0, 5, 0.1, "Knock sensor A (cyl 1-3)");
  A("knock_b_v", "V", 0, 5, 0.1, "Knock sensor B (cyl 4-6)");
  // engine position / vehicle
  hub.define({ id: "engine_rpm", dir: "in", kind: "frequency", unit: "rpm", min: 0, max: 8000, initial: 0, desc: "Crankshaft speed driving the 60-2 wheel generator" });
  hub.define({ id: "cam_phase_deg", dir: "in", kind: "angle", unit: "°", min: 0, max: 720, initial: 258, desc: "Camshaft position: crank angle of the cam rising edge (tooth 43 = 258 deg for the stock 430069 sync set-up)" });
  A("vehicle_speed_kmh", "km/h", 0, 300, 0, "Vehicle speed");
  // what the sensors present to the ECU (observation points for the scope)
  hub.define({ id: "crank_signal", dir: "out", kind: "digital", initial: 0, desc: "Crank position sensor signal (60-2 wheel) as seen by the ECU", bound: true });
  hub.define({ id: "cam_signal", dir: "out", kind: "digital", initial: 0, desc: "Camshaft position sensor signal as seen by the ECU", bound: true });
  hub.define({ id: "crank_angle_deg", dir: "out", kind: "angle", unit: "°", min: 0, max: 720, initial: 0, desc: "Engine rotation angle over the 720 degree cycle (sampled at each crank tooth)", bound: true });

  // outputs
  for (let c = 1; c <= 6; c++) {
    hub.define({ id: `inj_${c}`, dir: "out", kind: "digital", initial: 0, desc: `Injector ${c} drive (1 = open = pin P2.${c - 1} low)`, bound: true });
    // Verified on the stock 430069 firmware: coil n = port pin P2.(5+n); 1 = dwell (charging), falling edge = spark.
    hub.define({ id: `ign_${c}`, dir: "out", kind: "digital", initial: 0, desc: `Ignition coil ${c} drive (1 = charging, falling edge = spark)`, bound: true });
  }
  const O = (id: string, kind: "digital" | "pwm", desc: string) =>
    hub.define({ id, dir: "out", kind, initial: 0, min: 0, max: kind === "pwm" ? 100 : 1, desc });
  O("main_relay", "digital", "Main (DME) relay");
  O("fuel_pump_relay", "digital", "Fuel pump relay");
  O("fan_pwm", "pwm", "E-fan duty %");
  O("vanos_in", "pwm", "VANOS intake solenoid duty %");
  O("vanos_ex", "pwm", "VANOS exhaust solenoid duty %");
  O("idle_valve", "pwm", "Idle air actuator duty % (PWM channel 3, P7.3) [inferred from its speed response]");
  for (let n = 0; n < 4; n++) O(`pwm_${n}`, "pwm", `PWM module channel ${n} duty % (pin P7.${n})`);
  O("lambda_heater_pre_b1", "pwm", "O2 heater duty %, before cat bank 1");
  O("lambda_heater_pre_b2", "pwm", "O2 heater duty %, before cat bank 2");
  O("purge_valve", "pwm", "Canister purge valve duty %");
  O("mil_lamp", "digital", "Check-engine lamp");
  O("ac_clutch", "digital", "A/C compressor clutch");

  // K-line byte streams
  hub.define({ id: "kline_rx", dir: "in", kind: "bytes", desc: "Bytes toward the ECU (DS2 tester -> DME)" });
  hub.define({ id: "kline_tx", dir: "out", kind: "bytes", desc: "Bytes from the ECU (DME -> tester), echo included" });
}
