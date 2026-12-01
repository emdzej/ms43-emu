import { describe, expect, it } from "vitest";
import { Bus } from "../src/bus.js";
import { InterruptController } from "../src/interrupts.js";
import { Pwm, PWMIC } from "../src/pwm.js";

function mk() {
  const bus = new Bus();
  const irq = new InterruptController(bus);
  const pwm = new Pwm(bus, irq);
  return { bus, pwm };
}

describe("PWM module", () => {
  it("sets PIR when the compare/period interrupt is enabled and raises PWMIC", () => {
    const { bus, pwm } = mk();
    bus.write16(0xf03c, 1000); // PP2
    bus.write16(0xff30, 0x0404); // PTR2 + PIE2 (compare at PW2 == 0, i.e. at the wrap)
    pwm.tick(999);
    expect(bus.read16(0xff30) & 0x4000).toBe(0);
    pwm.tick(2);
    expect(bus.read16(0xff30) & 0x4000).toBe(0x4000);
    expect(bus.esfr[(PWMIC - 0xf000) >> 1]! & 0x80).toBe(0x80);
  });

  it("does not count while the timer is stopped and honours the /64 prescaler", () => {
    const { bus, pwm } = mk();
    bus.write16(0xf038, 10);
    pwm.tick(1000);
    expect(bus.read16(0xf030)).toBe(0);
    bus.write16(0xff32, 0x40); // PS0: fCPU/64 for channel 0
    bus.write16(0xff30, 0x0001);
    pwm.tick(64 * 5);
    expect(bus.read16(0xf030)).toBe(5);
  });
});
