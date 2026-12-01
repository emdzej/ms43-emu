/**
 * Differential test: decode the whole MS43 image linearly and compare with
 * c166dis (external reference, never imported). Needs:
 *   MS43_IMAGE=/path/to/430069.bin  C166DIS=/path/to/c166dis
 */
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { decode, formatOperand } from "../src/decode.js";

const image = process.env.MS43_IMAGE;
const c166dis = process.env.C166DIS;

const TOKEN = /R[LH]?\d+|0x[0-9A-Fa-f]+|cc_[A-Z]+/g;
const norm = (t: string) => (t.startsWith("0x") ? "0x" + parseInt(t, 16).toString(16) : t);
const tokens = (s: string) => (s.match(TOKEN) ?? []).map(norm);
function isSubsequence(sub: string[], full: string[]): boolean {
  let j = 0;
  for (const t of full) if (j < sub.length && sub[j] === t) j++;
  return j === sub.length;
}

describe.skipIf(!image || !c166dis)("decoder vs c166dis (linear sweep of full image)", () => {
  it("agrees on validity, length, mnemonic and operand tokens", () => {
    const data = new Uint8Array(readFileSync(image!));
    const listing = execFileSync(
      "python3",
      ["-I", "c166dis_cli.py", image!, "--linear", "0-7FFFF"],
      { cwd: c166dis!, maxBuffer: 1 << 28, encoding: "utf8" },
    );
    const rd = (a: number) => data[a] ?? 0xff;
    const problems: string[] = [];
    let total = 0;
    for (const line of listing.split("\n")) {
      const m = /^([0-9A-F]{6})\s+(\S+)\s*(.*)$/.exec(line);
      if (!m) continue;
      total++;
      const pc = parseInt(m[1]!, 16);
      const insn = decode(rd, pc);
      if (m[2] === "??") {
        if (insn) problems.push(`${line}  | mine: valid ${insn.mnem}`);
        continue;
      }
      const refLen = m[2]!.length / 2;
      const rest = m[3]!.trim().split(/\s+/);
      const refMnem = rest[0]!;
      const refOps = m[3]!.trim().slice(refMnem.length);
      if (!insn) { problems.push(`${line}  | mine: invalid`); continue; }
      const mine = insn.ops.map(formatOperand).join(", ");
      if (insn.len !== refLen || insn.mnem !== refMnem) {
        problems.push(`${line}  | mine: ${insn.mnem} len ${insn.len}`);
      } else if (!isSubsequence(tokens(refOps), tokens(mine))) {
        problems.push(`${line}  | mine ops: ${mine}`);
      }
    }
    console.log(`compared ${total} instructions, ${problems.length} problems`);
    expect(problems.slice(0, 40)).toEqual([]);
  }, 120000);
});
