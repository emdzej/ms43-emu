import { fixChecksums } from "./checksum.js";

/**
 * Binary patches applied to an in-memory copy of an image (never to the file on disk).
 * Entries mirror the community patchlist XDF format: address (file offset), the expected `base`
 * bytes and the replacement. A base mismatch throws, so a patch can't be applied to the wrong SW.
 */
export interface PatchEntry {
  name: string;
  address: number;
  base: string; // hex
  patch: string; // hex
}

export interface Patch {
  id: string;
  title: string;
  /** Software this patch was written for. */
  sw: string;
  entries: PatchEntry[];
}

/** MS4x community patchlist v2.9.2: "[PATCH] Immobilizer Bypass" (430069 only). */
export const PATCH_IMMOBILIZER_BYPASS_430069: Patch = {
  id: "immo-bypass",
  title: "Immobilizer Bypass + DTC 128 fix (community patchlist v2.9.2)",
  sw: "430069",
  entries: [
    { name: "Patch Jump", address: 0x600d8, base: "DA0A6CDD", patch: "DA0DF83B" },
    { name: "Patch Code", address: 0x53bf8, base: "0000FFFFFFFFFFFF", patch: "DA0AE4FC0E1ADB00" },
    { name: "c_abc_inc_tout_imob", address: 0x70a6e, base: "02", patch: "00" },
    // "[PATCH] Immobilizer Bypass DTC Fix" (same patchlist): stops DTC 128 (EWS timeout) with the bypass
    { name: "Correct_Variable_Usage", address: 0x2e2f0, base: "C2FEB90A", patch: "C2FE6E0A" },
  ],
};

export const PATCHES: Record<string, Patch> = { [PATCH_IMMOBILIZER_BYPASS_430069.id]: PATCH_IMMOBILIZER_BYPASS_430069 };

const hex = (s: string) => Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));

/**
 * Return a patched copy of `image`. Throws if any entry's base bytes don't match. The firmware
 * self-checks its checksums, so by default they are recomputed (pass fix=false to test that failure).
 */
export function applyPatch(image: Uint8Array, p: Patch, fix = true): Uint8Array {
  const out = image.slice();
  for (const e of p.entries) {
    const base = hex(e.base), rep = hex(e.patch);
    if (base.length !== rep.length) throw new Error(`${p.id}/${e.name}: base and patch lengths differ`);
    for (let i = 0; i < base.length; i++) {
      if (out[e.address + i] !== base[i]) {
        throw new Error(`${p.id}/${e.name}: base mismatch at 0x${(e.address + i).toString(16)} (wrong software version?)`);
      }
    }
    out.set(rep, e.address);
  }
  return fix ? fixChecksums(out) : out;
}
