import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { Machine, Ms43Image, PATCHES, applyPatch, bindInputs, formatInsn } from "@ms43-emu/core";
import { serveHub } from "@ms43-emu/ws-server";

const [cmd, arg] = process.argv.slice(2);
const path = process.env.MS43_IMAGE;
if (!path) {
  console.error("set MS43_IMAGE to a 512 KB MS43 image (never committed)");
  process.exit(2);
}
const buf = readFileSync(path);
let bytes: Uint8Array = new Uint8Array(buf);
// PATCHES=immo-bypass[,...] applies community patches to an in-memory copy (never to the file)
for (const id of (process.env.PATCHES ?? "").split(",").filter(Boolean)) {
  const p = PATCHES[id];
  if (!p) { console.error(`unknown patch '${id}' (known: ${Object.keys(PATCHES).join(", ")})`); process.exit(2); }
  bytes = applyPatch(bytes, p);
  console.error(`applied patch: ${p.title}`);
}
const image = new Ms43Image(bytes);
const hex = (v: number, w = 4) => v.toString(16).toUpperCase().padStart(w, "0");

if (cmd === "info") {
  console.log(`size  ${buf.length}`);
  console.log(`md5   ${createHash("md5").update(buf).digest("hex")}`);
  const head = Array.from(image.data.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join(" ");
  console.log(`reset vector bytes @0x0: ${head}`);
} else if (cmd === "run") {
  const max = Number(arg ?? 100000);
  const m = new Machine(image);
  const { bus, cpu } = m;
  if (process.env.EEPROM_TRACE) m.ssc.onTransfer = (tx, rx, bits) => console.log(`SSC ${bits}b tx=${hex(tx)} rx=${hex(rx)} t=${m.micros().toFixed(0)}us`);
  const tail: string[] = [];
  const stopOnSfr = process.env.STOP_ON_UNMODELLED === "1";
  cpu.onStep = (insn, c) => {
    tail.push(`${hex(insn.pc, 6)}  ${formatInsn(insn)}`);
    if (tail.length > 24) tail.shift();
    if (stopOnSfr && bus.unmapped.length) c.halted = "idle";
  };
  let err: unknown;
  try { cpu.run(max); } catch (e) { err = e; }
  console.log(`steps ${cpu.steps}  pc ${hex(cpu.pc, 6)}  sp ${hex(cpu.sp)}  psw ${hex(cpu.psw)}  halted ${cpu.halted}`);
  if (err) console.log(`ERROR ${(err as Error).message}`);
  console.log("--- last instructions");
  console.log(tail.join("\n"));
  console.log(`--- unmodelled accesses (${bus.unmapped.length} distinct)`);
  for (const u of bus.unmapped.slice(0, 60)) {
    console.log(`${u.kind.padEnd(5)} ${hex(u.addr, 6)} ${u.region.padEnd(10)} pc=${hex(u.pc, 6)}${u.value !== undefined ? " val=" + hex(u.value) : ""} x${bus.unmappedCount.get(`${u.kind}:0x${hex(u.addr, 6)}`)}`);
  }
} else if (cmd === "serve") {
  const port = Number(arg ?? process.env.PORT ?? 8765);
  const speed = Number(process.env.SPEED ?? 1);
  const m = new Machine(image);
  bindInputs(m);
  m.hub.set("terminal15", 1, "plant");
  m.hub.set("cam_phase_deg", 258, "plant");
  let running = true;
  let t0 = process.hrtime.bigint();
  let vstart = m.micros();
  const server = await serveHub(m.hub, {
    pause: () => { running = false; },
    resume: () => { running = true; t0 = process.hrtime.bigint(); vstart = m.micros(); },
    reset: () => { m.reset(); t0 = process.hrtime.bigint(); vstart = 0; },
    isRunning: () => running,
    now: () => m.micros(),
  }, { port });
  console.log(`ms43-emu serving on ws://127.0.0.1:${server.port()}  (virtual time x${speed})`);
  // pace virtual time against the wall clock; never run more than 20 ms of virtual time per slice
  setInterval(() => {
    if (!running) return;
    const wallUs = Number(process.hrtime.bigint() - t0) / 1000;
    const target = vstart + wallUs * speed;
    const behind = target - m.micros();
    if (behind > 0) m.runFor(Math.min(behind, 20_000));
    if (behind > 500_000) { t0 = process.hrtime.bigint(); vstart = m.micros(); } // fell too far behind: resync
  }, 5);
} else {
  console.error("usage: ms43-emu <info|run [steps]|serve [port]>");
  process.exit(2);
}
